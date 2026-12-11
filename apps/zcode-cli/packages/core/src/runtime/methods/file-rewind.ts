import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { applyPatch, type StructuredPatch } from "diff";
import {
  RewindScope,
  RewindStrategy,
  SessionEventType,
  getCurrentTraceContext,
  isFileSystemPortError,
  parseWorkspaceCheckpointArtifact,
  traceContextToLogContext,
} from "../deps.js";
import type {
  CheckpointCreatedPayload,
  MessageId,
  ToolExecutionResult,
  TraceContext,
  TurnId,
  WorkspaceCheckpointArtifact,
} from "../deps.js";
import {
  WORKSPACE_CHECKPOINT_CONTENT_TYPE,
  runKeyedBoundedIo,
  selectCheckpointForRewind,
  selectCheckpointsForMessages,
  stringifyWorkspaceCheckpointArtifact,
  throwIfTurnAborted,
} from "../helpers/index.js";
import {
  isWorkspaceFileRewindPathIgnored,
  loadWorkspaceFileRewindIgnoreRules,
} from "../helpers/workspace-ignore.js";
import type { WorkspaceFileRewindIgnoreRules } from "../helpers/workspace-ignore.js";
import type {
  WorkspaceFileRewindApplyResult,
  WorkspaceFileRewindIgnoredFile,
  WorkspaceFileRewindPreview,
  WorkspaceFileRewindSafeFile,
  WorkspaceFileRewindUnsafeFile,
  WorkspaceFileRewindUnsafeReason,
} from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";

type PlannedFileState = {
  content: string | null;
  exists: boolean;
  hash: string | null;
};

type FileCheckpointOperation = {
  action: "restore" | "delete";
  afterContent: string | null;
  artifact: WorkspaceCheckpointArtifact;
  beforeContent: string | null;
  checkpoint: CheckpointCreatedPayload;
  path: string;
  toolName: string;
};

type WorkspaceFileRewindPlan = WorkspaceFileRewindPreview & {
  operations: FileCheckpointOperation[];
};

type FileRewindJournalEntry = {
  path: string;
  state: PlannedFileState;
};

interface FileAggregate {
  action: "restore" | "delete";
  operationCount: number;
  path: string;
  toolNames: Set<string>;
  unsafe?: {
    currentHash?: string;
    expectedHash?: string;
    message?: string;
    reason: WorkspaceFileRewindUnsafeReason;
  };
}

interface IgnoredFileAggregate {
  operationCount: number;
  path: string;
  toolNames: Set<string>;
}

export async function previewWorkspaceFileRewind(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    targetCheckpointId?: string;
    targetMessageId?: MessageId;
    targetMessageIds?: MessageId[];
    targetTurnId?: TurnId;
    traceContext?: TraceContext;
  } = {},
): Promise<WorkspaceFileRewindPreview> {
  const plan = await buildWorkspaceFileRewindPlan.call(this, options);
  return toPreview(plan);
}

export async function applyWorkspaceFileRewind(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    targetCheckpointId?: string;
    targetMessageId?: MessageId;
    targetMessageIds?: MessageId[];
    targetTurnId?: TurnId;
    traceContext?: TraceContext;
    /** 覆盖模式：external_modified 冲突不阻塞；anchorMessageId 是覆盖前快照的挂载消息。 */
    conflictMode?: "block" | "overwrite";
    anchorMessageId?: MessageId;
    /** 组合 rewind 的提交闸：文件全部写成功后、workspace event 发布前提交 branch cut。 */
    commitAfterApply?: () => Promise<void>;
  } = {},
): Promise<WorkspaceFileRewindApplyResult> {
  const traceContext = options.traceContext ?? getCurrentTraceContext() ?? this.rootTraceContext;
  const plan = await buildWorkspaceFileRewindPlan.call(this, {
    ...options,
    traceContext,
  });
  if (!plan.canApply) {
    return {
      applied: false,
      preview: toPreview(plan),
      response: "File rewind was not applied because at least one file is unsafe.",
    };
  }

  if (!this.fileSystemPort) {
    return {
      applied: false,
      preview: toPreview({
        ...plan,
        canApply: false,
        unsafeFiles: [
          ...plan.unsafeFiles,
          {
            operationCount: 1,
            path: "workspace",
            reason: "file_read_failed",
            toolNames: [],
            message: "FileSystemPort is not configured.",
          },
        ],
      }),
      response: "File rewind was not applied because the file-system adapter is unavailable.",
    };
  }

  // 覆盖模式先把「回滚前的磁盘状态」持久化为 workspace checkpoint（specs/
  // message-history-edit.md 规则 29），锚在编辑目标轮 user message 上——append-only
  // branch cut 不物理删除消息，后续再次编辑同一锚点时该快照仍落在恢复范围内，
  // 覆盖动作因此可逆。快照失败则整体拒绝，不产生不可逆的覆盖。
  if (options.conflictMode === "overwrite") {
    const snapshot = await persistPreRewindSnapshot.call(this, {
      abortSignal: options.abortSignal,
      anchorMessageId: options.anchorMessageId,
      paths: [...new Set(plan.operations.map((operation) => operation.path))],
      traceContext,
    });
    if (!snapshot) {
      return {
        applied: false,
        preview: toPreview(plan),
        response:
          "File rewind was not applied because the pre-rewind snapshot could not be persisted.",
      };
    }
  }

  const restoredFiles: Array<{ action: "delete" | "restore"; path: string }> = [];
  const journal: FileRewindJournalEntry[] = [];
  try {
    for (const operation of plan.operations) {
      throwIfTurnAborted(options.abortSignal);
      const state = await readCurrentFileState.call(
        this,
        operation.path,
        traceContext,
        options.abortSignal,
      );
      if ("reason" in state) {
        throw new Error(state.message ?? `Failed to journal ${operation.path}`);
      }
      journal.push({ path: operation.path, state });
      if (operation.action === "delete" || operation.beforeContent === null) {
        await this.fileSystemPort.removeFile(
          {
            path: operation.path,
            missingOk: true,
            trace: traceContext,
          },
          { signal: options.abortSignal },
        );
        restoredFiles.push({ action: "delete", path: operation.path });
        continue;
      }

      await this.fileSystemPort.writeTextFile(
        {
          path: operation.path,
          content: operation.beforeContent,
          createParents: true,
          atomic: true,
          trace: traceContext,
        },
        { signal: options.abortSignal },
      );
      restoredFiles.push({ action: "restore", path: operation.path });
    }
    await options.commitAfterApply?.();
  } catch (error) {
    // 多文件 rewind 过去在第 N 次写失败时会留下半回滚 workspace。
    // journal 按写入逆序恢复命令执行前内容；补偿失败升级为不可恢复错误。
    try {
      await compensateFileRewindJournal.call(this, journal, traceContext);
    } catch (compensationError) {
      throw new AggregateError(
        [error, compensationError],
        "Workspace file rewind failed and compensation was incomplete",
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      applied: false,
      preview: {
        ...toPreview(plan),
        canApply: false,
        unsafeFiles: [
          ...plan.unsafeFiles,
          {
            operationCount: Math.max(1, journal.length),
            path: journal.at(-1)?.path ?? "workspace",
            reason: "file_read_failed",
            toolNames: [],
            message,
          },
        ],
      },
      response: "File rewind was not applied because the write failed; prior files were restored.",
    };
  }

  const firstOperation = plan.operations[0];
  const lastOperation = plan.operations.at(-1);
  const targetMessageId = options.targetMessageId ?? options.targetMessageIds?.[0];
  const rewindId = `rewind_${crypto.randomUUID()}`;
  const event = this.createEvent(
    SessionEventType.RewindTriggered,
    {
      rewindId,
      scope: RewindScope.Workspace,
      strategy: RewindStrategy.ActiveChain,
      targetMessageId,
      targetCheckpointId: lastOperation?.checkpoint.checkpointId,
      restoredSnapshotRef: lastOperation?.checkpoint.snapshotRef,
      reason: "file_summary_rewind",
    },
    traceContext,
  );
  await this.appendEvent(event, traceContext);

  this.logger?.info("Workspace file summary rewind applied", {
    ...traceContextToLogContext(traceContext),
    event: "rewind.file_summary.completed",
    fileCount: plan.safeFiles.length,
    module: "core.runtime",
    operationCount: plan.operations.length,
    restoredFileCount: restoredFiles.length,
    status: "completed",
    targetCheckpointId: lastOperation?.checkpoint.checkpointId,
    targetMessageId,
  });

  return {
    applied: true,
    preview: toPreview(plan),
    response: `Rewound ${plan.safeFiles.length} file${plan.safeFiles.length === 1 ? "" : "s"} from summary checkpoints.`,
  };
}

async function compensateFileRewindJournal(
  this: AgentRuntimeInternal,
  journal: FileRewindJournalEntry[],
  traceContext: TraceContext,
): Promise<void> {
  for (const entry of [...journal].reverse()) {
    if (!entry.state.exists || entry.state.content === null) {
      await this.fileSystemPort!.removeFile({
        path: entry.path,
        missingOk: true,
        trace: traceContext,
      });
      continue;
    }
    await this.fileSystemPort!.writeTextFile({
      path: entry.path,
      content: entry.state.content,
      createParents: true,
      atomic: true,
      trace: traceContext,
    });
  }
}

/**
 * 覆盖前的快照（specs/message-history-edit.md 规则 29）：把每个受影响文件的当前
 * 磁盘状态写成一条 workspace checkpoint（beforeContent=当前内容，恢复语义与工具
 * checkpoint 完全一致），挂到编辑目标轮 user message 上。append-only branch cut
 * 不物理删除该消息，因此后续再次编辑同一锚点时快照仍落在恢复范围内——覆盖可逆。
 * 任一文件读失败即返回 false，由调用方拒绝本次覆盖（快照不完整就不允许不可逆操作）。
 */
async function persistPreRewindSnapshot(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    anchorMessageId?: MessageId;
    paths: string[];
    traceContext: TraceContext;
  },
): Promise<boolean> {
  if (!this.artifactStore || !options.anchorMessageId) return false;

  for (const path of options.paths) {
    throwIfTurnAborted(options.abortSignal);
    const state = await readCurrentFileState.call(
      this,
      path,
      options.traceContext,
      options.abortSignal,
    );
    if ("reason" in state) {
      this.logger?.warn("Pre-rewind snapshot aborted: unreadable file", {
        ...traceContextToLogContext(options.traceContext),
        event: "checkpoint.pre_rewind_snapshot.unreadable",
        module: "core.runtime",
        path,
        status: "failed",
      });
      return false;
    }
    const snapshotToolCallId = `snapshot_${crypto.randomUUID()}`;
    // 仅 stringify 用到 toolCallId/toolName；其余字段是 ToolExecutionResult 的必填占位。
    const now = new Date();
    const resultStub: ToolExecutionResult = {
      completedAt: now,
      durationMs: 0,
      output: null,
      startedAt: now,
      success: true,
      toolCallId: snapshotToolCallId,
      toolName: "RewindSnapshot",
    };
    const artifact = await this.artifactStore.writeToolResultArtifact(
      {
        sessionId: this.sessionId,
        turnId: options.traceContext.turnId,
        toolCallId: snapshotToolCallId,
        toolName: resultStub.toolName,
        content: stringifyWorkspaceCheckpointArtifact(
          {
            content: undefined,
            filePath: path,
            originalFile: state.content,
            structuredPatch: [],
            type: undefined,
          },
          resultStub,
        ),
        contentType: WORKSPACE_CHECKPOINT_CONTENT_TYPE,
        retention: "session",
        trace: options.traceContext,
      },
      { signal: options.abortSignal },
    );
    const event = this.createEvent(
      SessionEventType.CheckpointCreated,
      {
        checkpointId: `checkpoint_${crypto.randomUUID()}`,
        messageId: options.anchorMessageId,
        targetMessageId: options.anchorMessageId,
        scope: RewindScope.Workspace,
        snapshotRef: artifact.uri,
        diffRef: artifact.uri,
        fileCount: 1,
      },
      options.traceContext,
    );
    await this.appendEvent(event, options.traceContext);
  }
  return true;
}

async function buildWorkspaceFileRewindPlan(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    // 覆盖模式（specs/message-history-edit.md 规则 26/29）：external_modified 类
    // 冲突不阻塞回滚，按 checkpoint 链直接恢复；仅 apply 使用，preview 恒为 block。
    conflictMode?: "block" | "overwrite";
    targetCheckpointId?: string;
    targetMessageId?: MessageId;
    targetMessageIds?: MessageId[];
    targetTurnId?: TurnId;
    traceContext?: TraceContext;
  },
): Promise<WorkspaceFileRewindPlan> {
  // 文件预览有界 IO 上限（docs/specs/long-conversation-performance.md）：只改读取调度，
  // 两段读取共用同一上限；结果按原顺序回填，分类与复检语义不变。
  const FILE_REWIND_IO_CONCURRENCY = 8;
  const traceContext = options.traceContext ?? getCurrentTraceContext() ?? this.rootTraceContext;
  if (!this.artifactStore || !this.fileSystemPort) {
    return {
      canApply: false,
      ignoredFiles: [],
      operations: [],
      safeFiles: [],
      unsafeFiles: [
        {
          operationCount: 1,
          path: "workspace",
          reason: !this.artifactStore ? "checkpoint_unreadable" : "file_read_failed",
          toolNames: [],
          message: !this.artifactStore
            ? "ArtifactStore is not configured."
            : "FileSystemPort is not configured.",
        },
      ],
    };
  }

  // checkpoint 定位窄查（清单 E3）：resolveTargetCheckpoints 只消费
  // CheckpointCreated 事件；缺窄查能力显式报错，禁止回落全量整包。
  if (!this.eventStore.eventsByType) {
    throw new Error(
      "session event store does not implement eventsByType; refusing unbounded getEvents read",
    );
  }
  const events = await this.eventStore.eventsByType({
    sessionID: this.sessionId,
    types: [SessionEventType.CheckpointCreated],
  });
  const checkpoints = resolveTargetCheckpoints(events, {
    targetCheckpointId: options.targetCheckpointId,
    targetMessageId: options.targetMessageId,
    targetMessageIds: options.targetMessageIds,
  });
  if (checkpoints.length === 0) {
    return {
      canApply: false,
      ignoredFiles: [],
      operations: [],
      safeFiles: [],
      unsafeFiles: [],
    };
  }

  const artifacts: Array<{
    artifact: WorkspaceCheckpointArtifact;
    checkpoint: CheckpointCreatedPayload;
  }> = [];
  const unreadableFiles: WorkspaceFileRewindUnsafeFile[] = [];

  // checkpoint artifact 读取并行化（docs/specs/long-conversation-performance.md
  // 验收 9 判定回补）：慢 IO fixture 下串行等待占预览墙钟主导。有界并发只改
  // 读取调度：同 snapshotRef 在单次计划内只读一次，结果按 checkpoints 原顺序
  // 回填（unreadable 顺序与串行路径一致）；structuredPatch 解析仍同步按序执行。
  // 中途中止在回填循环逐项检查（worker 池内部不再逐项检查，信号经
  // readToolResultArtifact 的 signal 透传），与串行路径的逐项检查有弱化，
  // 但在途读取均受 signal 约束，不会继续占满池槽位以外的资源。
  throwIfTurnAborted(options.abortSignal);
  const artifactReadsByUri = await runKeyedBoundedIo(
    checkpoints.map((checkpoint) => checkpoint.snapshotRef),
    FILE_REWIND_IO_CONCURRENCY,
    async (uri) => {
      try {
        const read = await this.artifactStore!.readToolResultArtifact(
          { uri, trace: traceContext },
          { signal: options.abortSignal },
        );
        return { content: read.content } as { content: string } | { error: Error };
      } catch (error) {
        return { error: error instanceof Error ? error : new Error(String(error)) };
      }
    },
  );

  for (const checkpoint of checkpoints) {
    throwIfTurnAborted(options.abortSignal);
    const read = artifactReadsByUri.get(checkpoint.snapshotRef)!;
    if ("error" in read) {
      unreadableFiles.push({
        operationCount: Math.max(1, checkpoint.fileCount ?? 1),
        path: `checkpoint:${checkpoint.checkpointId}`,
        reason: "checkpoint_unreadable",
        toolNames: [],
        message: read.error.message,
      });
      continue;
    }
    try {
      artifacts.push({
        artifact: parseWorkspaceCheckpointArtifact(JSON.parse(read.content)),
        checkpoint,
      });
    } catch (error) {
      unreadableFiles.push({
        operationCount: Math.max(1, checkpoint.fileCount ?? 1),
        path: `checkpoint:${checkpoint.checkpointId}`,
        reason: "checkpoint_unreadable",
        toolNames: [],
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // 规则只在存在可读 checkpoint 候选后读取一次，整次计划共用同一快照。
  // 没有候选时不触碰规则文件，避免无关的读取失败改变 preview 结果。
  let ignoreRules: WorkspaceFileRewindIgnoreRules | null = null;
  if (artifacts.length > 0) {
    ignoreRules = await loadWorkspaceFileRewindIgnoreRules.call(
      this,
      traceContext,
      options.abortSignal,
    );
    if ("error" in ignoreRules) {
      const ignoreFailure: WorkspaceFileRewindUnsafeFile = {
        operationCount: 1,
        path: ignoreRules.error.path,
        reason: "file_read_failed",
        toolNames: [],
        message: ignoreRules.error.message,
      };
      return {
        canApply: false,
        ignoredFiles: [],
        operations: [],
        safeFiles: [],
        unsafeFiles: [...unreadableFiles, ignoreFailure].sort(compareByPath),
      };
    }
  }
  // 统一先解析为绝对路径，再对工作区内相对路径应用规则；工作区外路径不送匹配。
  const isIgnoredPath = (absolutePath: string): boolean =>
    ignoreRules !== null &&
    isWorkspaceFileRewindPathIgnored(ignoreRules, this.workspaceRoot, absolutePath);

  const ignoredByPath = new Map<string, IgnoredFileAggregate>();
  const operations: FileCheckpointOperation[] = [];
  const unsupportedByPath = new Map<string, FileAggregate>();

  for (const { artifact, checkpoint } of artifacts) {
    if (isIgnoredShellTool(artifact.toolName)) {
      for (const file of artifact.files) {
        const filePath = resolveCheckpointFilePath(this.workspaceRoot, file.path);
        if (isIgnoredPath(filePath)) continue;
        addIgnoredFile(ignoredByPath, filePath, artifact.toolName);
      }
      continue;
    }

    for (const file of artifact.files) {
      // Write/ApplyPatch checkpoint 会保留模型传入的工作区相对路径，而
      // FileSystemPort 只接受绝对路径。若不在计划阶段按 runtime workspace root
      // 解析，安全文件会被误报 file_read_failed，组合 rewind 只返回 blocked。
      const filePath = resolveCheckpointFilePath(this.workspaceRoot, file.path);
      // 规则排除必须先于 after-content 解析与磁盘读取：被忽略路径不进入三类清单，
      // 也不因缺少可恢复内容产生 unsupported 冲突。
      if (isIgnoredPath(filePath)) continue;
      const afterContent = resolveCheckpointAfterContent(file);
      if (afterContent === undefined) {
        markUnsafe(unsupportedByPath, {
          action: file.existedBefore && file.beforeContent !== null ? "restore" : "delete",
          path: filePath,
          reason: "unsupported_checkpoint",
          toolName: artifact.toolName,
        });
        continue;
      }

      operations.push({
        action: file.existedBefore && file.beforeContent !== null ? "restore" : "delete",
        afterContent,
        artifact,
        beforeContent: file.beforeContent,
        checkpoint,
        path: filePath,
        toolName: artifact.toolName,
      });
    }
  }

  const simulatedByPath = new Map<string, PlannedFileState>();
  const safeByPath = new Map<string, FileAggregate>();
  const unsafeByPath = new Map<string, FileAggregate>(unsupportedByPath);
  const applyOperations: FileCheckpointOperation[] = [];

  // 当前文件状态读取有界并发预取（与 checkpoint artifact 读取同一口径）：原主循环
  // 按逆序逐文件串行读磁盘，慢 IO 下等待占预览墙钟主导。只预取主循环真正会读的
  // 路径集合（排除已被 unsupported 标记的路径），同路径在单次计划内只读一次；
  // 主循环仍按逆序消费预取结果，simulatedByPath 与冲突判定语义不变。
  const pathsToRead = operations
    .filter((operation) => !unsupportedByPath.has(operation.path))
    .map((operation) => operation.path);
  throwIfTurnAborted(options.abortSignal);
  const currentFileStatesByPath = await runKeyedBoundedIo(
    pathsToRead,
    FILE_REWIND_IO_CONCURRENCY,
    async (path) =>
      readCurrentFileState.call(this, path, traceContext, options.abortSignal),
  );

  for (const operation of [...operations].reverse()) {
    throwIfTurnAborted(options.abortSignal);
    const aggregate = ensureFileAggregate(safeByPath, operation);
    aggregate.operationCount += 1;
    aggregate.toolNames.add(operation.toolName);
    aggregate.action = operation.action;

    if (unsafeByPath.has(operation.path)) {
      continue;
    }

    const currentState =
      simulatedByPath.get(operation.path) ??
      currentFileStatesByPath.get(operation.path) ??
      (await readCurrentFileState.call(this, operation.path, traceContext, options.abortSignal));
    if ("reason" in currentState) {
      markUnsafe(unsafeByPath, {
        action: operation.action,
        message: currentState.message,
        path: operation.path,
        reason: currentState.reason,
        toolName: operation.toolName,
      });
      continue;
    }

    const expectedHash = hashContent(operation.afterContent);
    if (currentState.hash !== expectedHash) {
      // 覆盖模式下 external_modified 不阻塞：磁盘当前状态会在 apply 写入前被
      // journal 采集并持久化为覆盖前快照，恢复值仍来自 checkpoint 链。其余
      // unsafe（unsupported/missing/unreadable）无论何种模式都保持阻塞。
      if (options.conflictMode !== "overwrite") {
        markUnsafe(unsafeByPath, {
          action: operation.action,
          currentHash: currentState.hash ?? "missing",
          expectedHash,
          path: operation.path,
          reason: "external_modified",
          toolName: operation.toolName,
        });
        continue;
      }
    }

    simulatedByPath.set(operation.path, {
      content: operation.beforeContent,
      exists: operation.beforeContent !== null,
      hash: hashContent(operation.beforeContent),
    });
    applyOperations.push(operation);
  }

  for (const [path, unsafe] of unsafeByPath) {
    safeByPath.delete(path);
    unsafe.operationCount = Math.max(
      unsafe.operationCount,
      operations.filter((operation) => operation.path === path).length,
    );
  }

  const safeFiles = Array.from(safeByPath.values()).map(toSafeFile).sort(compareByPath);
  const unsafeFiles = [
    ...unreadableFiles,
    ...Array.from(unsafeByPath.values()).map(toUnsafeFile),
  ].sort(compareByPath);
  const ignoredFiles = Array.from(ignoredByPath.values()).map(toIgnoredFile).sort(compareByPath);

  return {
    canApply: safeFiles.length > 0 && unsafeFiles.length === 0,
    ignoredFiles,
    operations: unsafeFiles.length === 0 ? applyOperations : [],
    safeFiles,
    unsafeFiles,
  };
}

function resolveCheckpointFilePath(workspaceRoot: string, path: string): string {
  return isAbsolute(path) ? path : resolve(workspaceRoot, path);
}

function resolveTargetCheckpoints(
  events: Parameters<typeof selectCheckpointForRewind>[0],
  target: {
    targetCheckpointId?: string;
    targetMessageId?: MessageId;
    targetMessageIds?: MessageId[];
    targetTurnId?: TurnId;
  },
): CheckpointCreatedPayload[] {
  const targetMessageIds =
    target.targetMessageIds && target.targetMessageIds.length > 0
      ? target.targetMessageIds
      : target.targetMessageId
        ? [target.targetMessageId]
        : [];
  if (targetMessageIds.length > 0) {
    const checkpoints = selectCheckpointsForMessages(events, targetMessageIds);
    if (checkpoints.length > 0 || !target.targetTurnId) {
      return checkpoints;
    }
  }

  if (target.targetTurnId && !String(target.targetTurnId).includes("~")) {
    // 旧 TurnStarted 没有 user messageId，无法通过 rowId->messageId
    // 找到 workspace checkpoint；普通 turn 可用事件 turnId 精确兜底。split
    // product turn 带 "~q" 后缀，不能按 runtime turnId 兜底，避免串到其他 queued turn。
    return events
      .filter((event) => event.type === SessionEventType.CheckpointCreated)
      .filter((event) => String(event.turnId ?? "") === String(target.targetTurnId))
      .map((event) => event.payload)
      .filter((payload): payload is CheckpointCreatedPayload => {
        const checkpoint = payload as Partial<CheckpointCreatedPayload>;
        return checkpoint.scope === RewindScope.Workspace || checkpoint.scope === RewindScope.Both;
      });
  }

  const checkpoint = selectCheckpointForRewind(events, target.targetCheckpointId);
  return checkpoint ? [checkpoint] : [];
}

function resolveCheckpointAfterContent(
  file: WorkspaceCheckpointArtifact["files"][number],
): string | null | undefined {
  const afterContent = (file as { afterContent?: unknown }).afterContent;
  if (typeof afterContent === "string") {
    return afterContent;
  }

  if (!file.existedBefore && file.beforeContent === null && file.structuredPatch.length === 0) {
    return undefined;
  }

  const beforeContent = file.beforeContent ?? "";
  const patch: StructuredPatch = {
    oldFileName: file.path,
    newFileName: file.path,
    oldHeader: undefined,
    newHeader: undefined,
    hunks: file.structuredPatch,
  };
  const patched = applyPatch(beforeContent, patch, {
    autoConvertLineEndings: false,
    fuzzFactor: 0,
  });
  return typeof patched === "string" ? patched : undefined;
}

async function readCurrentFileState(
  this: AgentRuntimeInternal,
  path: string,
  traceContext: TraceContext,
  abortSignal: AbortSignal | undefined,
): Promise<PlannedFileState | { message?: string; reason: "file_read_failed" }> {
  try {
    const read = await this.fileSystemPort!.readTextFile(
      {
        path,
        trace: traceContext,
      },
      { signal: abortSignal },
    );
    return {
      content: read.content,
      exists: true,
      hash: hashContent(read.content),
    };
  } catch (error) {
    if (isFileSystemPortError(error) && error.code === "not_found") {
      return {
        content: null,
        exists: false,
        hash: hashContent(null),
      };
    }
    return {
      reason: "file_read_failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

function hashContent(content: string | null): string {
  if (content === null) {
    return "missing";
  }
  return createHash("sha256").update(content).digest("hex");
}

function isIgnoredShellTool(toolName: string): boolean {
  const normalized = toolName.toLowerCase().replace(/[^a-z0-9]/g, "");
  return (
    normalized === "bash" ||
    normalized === "shell" ||
    normalized.includes("terminal") ||
    normalized.endsWith("shell")
  );
}

function ensureFileAggregate(
  aggregates: Map<string, FileAggregate>,
  operation: FileCheckpointOperation,
): FileAggregate {
  const existing = aggregates.get(operation.path);
  if (existing) {
    return existing;
  }
  const aggregate: FileAggregate = {
    action: operation.action,
    operationCount: 0,
    path: operation.path,
    toolNames: new Set(),
  };
  aggregates.set(operation.path, aggregate);
  return aggregate;
}

function markUnsafe(
  aggregates: Map<string, FileAggregate>,
  input: {
    action: "restore" | "delete";
    currentHash?: string;
    expectedHash?: string;
    message?: string;
    path: string;
    reason: WorkspaceFileRewindUnsafeReason;
    toolName: string;
  },
): void {
  const existing = aggregates.get(input.path);
  if (existing) {
    existing.operationCount += 1;
    existing.toolNames.add(input.toolName);
    existing.unsafe = {
      currentHash: input.currentHash ?? existing.unsafe?.currentHash,
      expectedHash: input.expectedHash ?? existing.unsafe?.expectedHash,
      message: input.message ?? existing.unsafe?.message,
      reason: existing.unsafe?.reason ?? input.reason,
    };
    return;
  }

  aggregates.set(input.path, {
    action: input.action,
    operationCount: 1,
    path: input.path,
    toolNames: new Set([input.toolName]),
    unsafe: {
      currentHash: input.currentHash,
      expectedHash: input.expectedHash,
      message: input.message,
      reason: input.reason,
    },
  });
}

function addIgnoredFile(
  aggregates: Map<string, IgnoredFileAggregate>,
  path: string,
  toolName: string,
): void {
  const existing = aggregates.get(path);
  if (existing) {
    existing.operationCount += 1;
    existing.toolNames.add(toolName);
    return;
  }
  aggregates.set(path, {
    operationCount: 1,
    path,
    toolNames: new Set([toolName]),
  });
}

function toSafeFile(file: FileAggregate): WorkspaceFileRewindSafeFile {
  return {
    action: file.action,
    operationCount: file.operationCount,
    path: file.path,
    toolNames: Array.from(file.toolNames).sort(),
  };
}

function toUnsafeFile(file: FileAggregate): WorkspaceFileRewindUnsafeFile {
  return {
    operationCount: file.operationCount,
    path: file.path,
    reason: file.unsafe?.reason ?? "unsupported_checkpoint",
    toolNames: Array.from(file.toolNames).sort(),
    ...(file.unsafe?.message ? { message: file.unsafe.message } : {}),
    ...(file.unsafe?.expectedHash ? { expectedHash: file.unsafe.expectedHash } : {}),
    ...(file.unsafe?.currentHash ? { currentHash: file.unsafe.currentHash } : {}),
  };
}

function toIgnoredFile(file: IgnoredFileAggregate): WorkspaceFileRewindIgnoredFile {
  return {
    operationCount: file.operationCount,
    path: file.path,
    reason: "bash_ignored",
    toolNames: Array.from(file.toolNames).sort(),
  };
}

function compareByPath<T extends { path: string }>(left: T, right: T): number {
  return left.path.localeCompare(right.path);
}

function toPreview(plan: WorkspaceFileRewindPlan): WorkspaceFileRewindPreview {
  return {
    canApply: plan.canApply,
    ignoredFiles: plan.ignoredFiles,
    safeFiles: plan.safeFiles,
    unsafeFiles: plan.unsafeFiles,
  };
}
