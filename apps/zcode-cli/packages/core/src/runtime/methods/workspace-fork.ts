import {
  CoreErrorType,
  RewindStrategy,
  SessionEventType,
  createCoreError,
  createMessageId,
  createPartId,
  parseWorkspaceCheckpointArtifact,
} from "../deps.js";
import type { MessageId, SessionId, TraceContext, WorkspaceCheckpointArtifact } from "../deps.js";
import {
  selectCheckpointsForMessages,
  formatWorkspaceForkAtMessageNoticeBody,
  throwIfTurnAborted,
} from "../helpers/index.js";
import {
  copyGoalStateForFork,
  createForkedSession,
  forkConversationFromMessage,
} from "./session-fork.js";
import type { WorkspaceRewindRestoredFile, WorkspaceForkResult } from "../types.js";
import {
  activeBranchIdsFromOrdered,
  branchOptionsFromRevert,
  readMessagesByIdsBounded,
  requireBoundedMessageReader,
} from "../helpers/bounded-message-reads.js";
import type { AgentRuntimeInternal } from "../internal.js";

export async function restoreWorkspaceCheckpointFiles(
  runtime: AgentRuntimeInternal,
  files: WorkspaceCheckpointArtifact["files"],
  traceContext: TraceContext,
  abortSignal?: AbortSignal,
): Promise<WorkspaceRewindRestoredFile[]> {
  if (!runtime.fileSystemPort) {
    throw createCoreError(CoreErrorType.ConfigurationError, "FileSystemPort is not configured", {
      recoverable: true,
    });
  }

  const restoredFiles: WorkspaceRewindRestoredFile[] = [];
  for (const file of files) {
    throwIfTurnAborted(abortSignal);
    if (!file.existedBefore || file.beforeContent === null) {
      await runtime.fileSystemPort.removeFile(
        {
          path: file.path,
          missingOk: true,
          trace: traceContext,
        },
        { signal: abortSignal },
      );
      restoredFiles.push({
        action: "delete",
        path: file.path,
      });
      continue;
    }

    const write = await runtime.fileSystemPort.writeTextFile(
      {
        path: file.path,
        content: file.beforeContent,
        createParents: true,
        atomic: true,
        trace: traceContext,
      },
      { signal: abortSignal },
    );
    restoredFiles.push({
      action: "restore",
      bytesWritten: write.bytesWritten,
      path: file.path,
    });
  }

  return restoredFiles;
}

export async function forkWorkspaceAtMessage(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    forkedSessionId?: SessionId;
    targetMessageId: MessageId;
    traceContext: TraceContext;
  },
): Promise<WorkspaceForkResult> {
  if (!this.sessionStore) {
    throw createCoreError(CoreErrorType.ConfigurationError, "Fork requires a session adapter.", {
      context: {
        hasSessionStore: false,
      },
      recoverable: true,
    });
  }

  const parentSession = await this.sessionStore.getSession(this.sessionId);
  if (!parentSession) {
    throw createCoreError(CoreErrorType.SessionNotFound, `Session not found: ${this.sessionId}`, {
      context: {
        sessionId: this.sessionId,
      },
      recoverable: true,
    });
  }

  // 超大会话治理（清单 #19）：id 集定分支与目标序位，端点展开只续读尾页，
  // 历史前缀分块读；checkpoint 分界在 id 集上判，不整包读父会话。
  const reader = requireBoundedMessageReader(this.sessionStore, this.sessionId, "Fork");
  const orderedIds = (await reader.orderedMessageIds({
    sessionID: this.sessionId,
  })) as MessageId[];
  const branchIds = activeBranchIdsFromOrdered(
    orderedIds,
    branchOptionsFromRevert(parentSession.revert),
  );
  const targetIndex = branchIds.indexOf(options.targetMessageId);
  if (targetIndex < 0) {
    throw createCoreError(
      CoreErrorType.InvalidStateTransition,
      `Fork target message not found in session store: ${options.targetMessageId}`,
      {
        context: {
          messageId: options.targetMessageId,
        },
        recoverable: true,
      },
    );
  }

  const forkHistoryEndIndex = await resolveForkHistoryEndBoundedLocal(
    reader,
    branchIds,
    targetIndex,
  );
  // checkpoint 定位窄查（清单 E3）：只需 CheckpointCreated 事件集合定
  // fork 点前后归属；缺窄查能力显式报错，禁止回落全量整包。
  if (!this.eventStore.eventsByType) {
    throw new Error(
      "session event store does not implement eventsByType; refusing unbounded getEvents read",
    );
  }
  const sessionEvents = await this.eventStore.eventsByType({
    sessionID: this.sessionId,
    types: [SessionEventType.CheckpointCreated],
  });
  // fork 点之后的 checkpoint 才需要撤销。目标回合自身的 checkpoint 属于已复制的历史，
  // 必须保留其产物；一个 checkpoint 可能同时挂在 assistant / tool 消息上，凡是命中
  // 历史前缀的都按"fork 点之前"处理，避免跨界 turn 被误回退。
  const historyMessageIds = branchIds.slice(0, forkHistoryEndIndex);
  const historyCheckpointIds = new Set(
    selectCheckpointsForMessages(sessionEvents, historyMessageIds).map(
      (checkpoint) => checkpoint.checkpointId,
    ),
  );
  const laterMessageIds = branchIds.slice(forkHistoryEndIndex);
  const laterCheckpoints = selectCheckpointsForMessages(sessionEvents, laterMessageIds).filter(
    (checkpoint) => !historyCheckpointIds.has(checkpoint.checkpointId),
  );

  if (laterCheckpoints.length === 0) {
    // fork 点之后没有文件变更，工作区已经处于 fork 点状态：等价纯对话 fork，不碰任何文件。
    return await forkConversationFromMessage.call(this, {
      forkedSessionId: options.forkedSessionId,
      targetMessageId: options.targetMessageId,
      traceContext: options.traceContext,
    });
  }

  if (!this.artifactStore || !this.fileSystemPort) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "Fork requires session, artifact, and file-system adapters.",
      {
        context: {
          hasArtifactStore: Boolean(this.artifactStore),
          hasFileSystemPort: Boolean(this.fileSystemPort),
          hasSessionStore: true,
        },
        recoverable: true,
      },
    );
  }

  // 先读全所有快照、再产生任何副作用：任何一个 artifact 缺失都让 fork 整体失败，
  // 避免文件写到一半停在既不是 fork 点也不是当前态的中间状态。
  const artifacts: WorkspaceCheckpointArtifact[] = [];
  for (const checkpoint of laterCheckpoints) {
    throwIfTurnAborted(options.abortSignal);
    const read = await this.artifactStore.readToolResultArtifact(
      {
        uri: checkpoint.snapshotRef,
        trace: options.traceContext,
      },
      { signal: options.abortSignal },
    );
    artifacts.push(parseWorkspaceCheckpointArtifact(JSON.parse(read.content)));
  }

  // 文件在 fork 点时刻的状态 = fork 点之后第一次变更记录的 before 状态；
  // 同一文件多次变更时只应用最早那份，后面的都被它覆盖。
  const earliestFileByPath = new Map<string, WorkspaceCheckpointArtifact["files"][number]>();
  for (const artifact of artifacts) {
    for (const file of artifact.files) {
      if (!earliestFileByPath.has(file.path)) {
        earliestFileByPath.set(file.path, file);
      }
    }
  }

  const forkedSessionId = await createForkedSession(this, {
    forkedSessionId: options.forkedSessionId,
    parentSession,
  });
  const forkHistoryMessages = await readWorkspaceForkHistoryBounded(
    reader,
    branchIds,
    orderedIds,
    targetIndex,
    forkHistoryEndIndex,
  );
  const { copiedMessageCount, messageIdMap } = await this.copySessionMessagesForFork({
    forkedSessionId,
    messages: forkHistoryMessages,
    traceContext: options.traceContext,
  });
  await copyGoalStateForFork.call(this, {
    forkedSessionId,
    messageIdMap,
    traceContext: options.traceContext,
  });
  const restoredFiles = await restoreWorkspaceCheckpointFiles(
    this,
    Array.from(earliestFileByPath.values()),
    options.traceContext,
    options.abortSignal,
  );
  // 三路径归一：forkWorkspaceAtMessage 不能只写 synthetic notice、不写
  // session_fork timeline part（与另外两条 fork 路径不一致，冷恢复 fork 边界形态漂移）。
  const copiedTargetMessageId = messageIdMap.get(options.targetMessageId);
  const forkTimelineCreated = Date.now();
  await this.persistAssistantTimelinePartForSession({
    sessionId: forkedSessionId,
    messageID: createMessageId(),
    partID: createPartId(
      `fork_${String(this.sessionId)}_${String(options.targetMessageId)}_timeline`,
    ),
    parentID: copiedTargetMessageId,
    created: forkTimelineCreated,
    completed: forkTimelineCreated,
    finish: "completed",
    timeline: {
      timelineType: "session_fork",
      display: "separator",
      status: "completed",
      anchorMessageId: copiedTargetMessageId,
      parentSessionId: this.sessionId,
      targetMessageId: options.targetMessageId,
      restoredFileCount: restoredFiles.length,
      time: {
        start: forkTimelineCreated,
        end: forkTimelineCreated,
      },
    },
    traceContext: options.traceContext,
  });
  await this.persistSyntheticUserNoticeForSession({
    messageID: createMessageId(),
    sessionId: forkedSessionId,
    source: "fork",
    text: formatWorkspaceForkAtMessageNoticeBody({
      parentSessionId: this.sessionId,
      restoredFiles,
      targetMessageId: options.targetMessageId,
      undoneCheckpointCount: laterCheckpoints.length,
    }),
    metadata: {
      forkContext: {
        kind: "session_fork",
        parentSessionId: this.sessionId,
        targetMessageId: options.targetMessageId,
        restoredFileCount: restoredFiles.length,
      },
    },
    traceContext: options.traceContext,
  });

  const forkedEvent = this.createEvent(
    SessionEventType.SessionForked,
    {
      originalSessionId: this.sessionId,
      forkedSessionId,
      forkPoint: forkHistoryEndIndex,
      targetMessageId: options.targetMessageId,
      restoredFileCount: restoredFiles.length,
      strategy: RewindStrategy.ForkRequired,
    },
    options.traceContext,
  );
  await this.appendEvent(forkedEvent, options.traceContext);

  return {
    copiedMessageCount,
    forkedSessionId,
    parentSessionId: this.sessionId,
    targetMessageId: options.targetMessageId,
    restoredFiles,
    response: `Forked session ${forkedSessionId} from message ${options.targetMessageId}: copied ${copiedMessageCount} messages and restored ${restoredFiles.length} file${restoredFiles.length === 1 ? "" : "s"} to the fork point.`,
  };
}

/** 分块读端点展开（清单 #19）：只依赖目标行 parentID 与后继同 parent 行。 */
async function resolveForkHistoryEndBoundedLocal(
  reader: ReturnType<typeof requireBoundedMessageReader>,
  branchIds: readonly MessageId[],
  targetIndex: number,
): Promise<number> {
  const targetPage = await reader.messagesPage({
    sessionID: reader.sessionID,
    messageIds: branchIds.slice(targetIndex, targetIndex + 1),
    limit: 1,
  });
  const target = targetPage[0];
  if (!target || target.info.role !== "assistant") return targetIndex + 1;
  const parentId = target.info.parentID;
  let endIndex = targetIndex + 1;
  const pageSize = 32;
  for (let offset = targetIndex + 1; offset < branchIds.length; offset += pageSize) {
    const slice = branchIds.slice(offset, offset + pageSize);
    const page = await reader.messagesPage({
      sessionID: reader.sessionID,
      messageIds: slice,
      limit: slice.length,
    });
    for (const [pageOffset, message] of page.entries()) {
      if (message.info.role !== "assistant" || message.info.parentID !== parentId) {
        return offset + pageOffset;
      }
      endIndex = offset + pageOffset + 1;
    }
    if (page.length < slice.length) break;
  }
  return endIndex;
}

/** fork 历史分块组装（清单 #19）：与 session-fork 同口径，compact 补回点读。 */
async function readWorkspaceForkHistoryBounded(
  reader: ReturnType<typeof requireBoundedMessageReader>,
  branchIds: readonly MessageId[],
  orderedIds: readonly MessageId[],
  targetIndex: number,
  endIndex: number,
) {
  const prefixIds = branchIds.slice(0, endIndex);
  const forkHistoryMessages = await readMessagesByIdsBounded(reader, prefixIds);
  const target = forkHistoryMessages[targetIndex];
  if (target?.info.role !== "assistant") return forkHistoryMessages;
  const parentMessageId = target.info.parentID;
  if (!parentMessageId || prefixIds.includes(parentMessageId)) return forkHistoryMessages;
  const hasActiveCompactionBoundary = forkHistoryMessages.some((message) =>
    message.parts.some(
      (part) =>
        part.type === "compaction" && (Boolean(part.compactBoundary) || !part.timelineStatus),
    ),
  );
  if (!hasActiveCompactionBoundary) return forkHistoryMessages;
  if (!orderedIds.includes(parentMessageId)) return forkHistoryMessages;
  const parentPage = await reader.messagesPage({
    sessionID: reader.sessionID,
    messageIds: [parentMessageId],
    limit: 1,
  });
  const parentUserMessage = parentPage[0];
  if (
    !parentUserMessage ||
    parentUserMessage.info.role !== "user" ||
    parentUserMessage.info.synthetic === true ||
    parentUserMessage.info.visibility === "model-only" ||
    parentUserMessage.info.source ||
    parentUserMessage.info.summary ||
    parentUserMessage.parts.some(
      (part) =>
        part.type === "compaction" && (Boolean(part.compactBoundary) || !part.timelineStatus),
    )
  ) {
    return forkHistoryMessages;
  }
  return [parentUserMessage, ...forkHistoryMessages];
}
