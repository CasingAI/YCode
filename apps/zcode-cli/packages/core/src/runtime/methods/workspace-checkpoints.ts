import {
  CoreErrorType,
  RewindScope,
  RewindStrategy,
  SessionEventType,
  createCoreError,
  createMessageId,
  createPartId,
  getCurrentTraceContext,
  parseCheckpointCreatedPayload,
  parseWorkspaceCheckpointArtifact,
} from "../deps.js";
import type {
  MessageId,
  MessageWithParts,
  SessionId,
  TraceContext,
  WorkspaceCheckpointArtifact,
} from "../deps.js";
import {
  selectCheckpointForRewind,
  previewTextFromMessage,
  formatWorkspaceForkNoticeBody,
  cloneMessageForFork,
  clonePartForFork,
} from "../helpers/index.js";
import {
  copyGoalStateForFork,
  createForkedSession,
  resolveForkHistoryEndIndex,
} from "./session-fork.js";
import { forkWorkspaceAtMessage, restoreWorkspaceCheckpointFiles } from "./workspace-fork.js";
import type {
  WorkspaceRewindRestoredFile,
  WorkspaceForkResult,
  WorkspaceCheckpointSummary,
} from "../types.js";
import {
  activeBranchIdsFromOrdered,
  branchOptionsFromRevert,
  readMessagesByIdsBounded,
  requireBoundedMessageReader,
} from "../helpers/bounded-message-reads.js";
import type { AgentRuntimeInternal } from "../internal.js";

export async function restoreWorkspaceCheckpointArtifact(
  this: AgentRuntimeInternal,
  artifact: WorkspaceCheckpointArtifact,
  traceContext: TraceContext,
  abortSignal?: AbortSignal,
): Promise<WorkspaceRewindRestoredFile[]> {
  return await restoreWorkspaceCheckpointFiles(this, artifact.files, traceContext, abortSignal);
}

export async function copySessionMessagesForFork(
  this: AgentRuntimeInternal,
  options: {
    forkedSessionId: SessionId;
    messages: MessageWithParts[];
    traceContext: TraceContext;
  },
): Promise<{
  copiedMessageCount: number;
  messageIdMap: Map<MessageId, MessageId>;
}> {
  if (!this.sessionStore) {
    return { copiedMessageCount: 0, messageIdMap: new Map() };
  }

  const messageIdMap = new Map<MessageId, MessageId>();
  let copied = 0;
  for (const message of options.messages) {
    const nextMessageId = createMessageId();
    messageIdMap.set(message.info.id, nextMessageId);
    await this.persistMessage(
      cloneMessageForFork(message.info, {
        forkedSessionId: options.forkedSessionId,
        messageIdMap,
        nextMessageId,
      }),
      options.traceContext,
      { sessionID: message.info.sessionID, id: message.info.id },
    );

    for (const part of message.parts) {
      await this.persistPart(
        clonePartForFork(part, {
          forkedSessionId: options.forkedSessionId,
          nextMessageId,
          messageIdMap,
        }),
        options.traceContext,
        { sessionID: part.sessionID, id: part.id },
      );
    }
    copied += 1;
  }

  return { copiedMessageCount: copied, messageIdMap };
}

export async function listWorkspaceCheckpoints(
  this: AgentRuntimeInternal,
  options: { limit?: number } = {},
): Promise<WorkspaceCheckpointSummary[]> {
  // checkpoint 列表窄查（清单 E3）：只消费 CheckpointCreated 事件；缺窄查
  // 能力显式报错，禁止回落全量整包。
  if (!this.eventStore.eventsByType) {
    throw new Error(
      "session event store does not implement eventsByType; refusing unbounded getEvents read",
    );
  }
  const sessionEvents = await this.eventStore.eventsByType({
    sessionID: this.sessionId,
    types: [SessionEventType.CheckpointCreated],
  });
  const previews = await this.loadCheckpointMessagePreviews();
  const summaries = sessionEvents
    .filter((event) => event.type === SessionEventType.CheckpointCreated)
    .map((event) => {
      const checkpoint = parseCheckpointCreatedPayload(event.payload);
      return { checkpoint, timestamp: event.timestamp };
    })
    .filter(
      ({ checkpoint }) =>
        checkpoint.scope === RewindScope.Workspace || checkpoint.scope === RewindScope.Both,
    )
    .map(({ checkpoint, timestamp }) => ({
      checkpointId: checkpoint.checkpointId,
      compactBoundaryId: checkpoint.compactBoundaryId,
      coveredByCompact: checkpoint.coveredByCompact,
      createdAt: timestamp,
      diffRef: checkpoint.diffRef,
      fileCount: checkpoint.fileCount,
      messageId: checkpoint.messageId,
      targetMessageId: checkpoint.targetMessageId,
      toolMessageId: checkpoint.toolMessageId,
      preview: previews.get(checkpoint.targetMessageId ?? checkpoint.messageId),
      scope: checkpoint.scope,
      snapshotRef: checkpoint.snapshotRef,
    }))
    .reverse();

  return options.limit && options.limit > 0 ? summaries.slice(0, options.limit) : summaries;
}

export async function forkWorkspaceFromCheckpoint(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    forkedSessionId?: SessionId;
    targetCheckpointId?: string;
    targetMessageId?: MessageId;
    traceContext?: TraceContext;
  } = {},
): Promise<WorkspaceForkResult> {
  const traceContext = options.traceContext ?? getCurrentTraceContext() ?? this.rootTraceContext;

  // message 目标的 fork 语义是"历史包含目标回合，工作区停在 fork 点时刻"。
  // 恢复目标回合自身 checkpoint 的 beforeContent 会把该回合刚产出的文件回退/删除——
  // fork 与父会话共用工作区目录，父会话的产物也随之丢失（在最新回复上分叉时最明显）。
  // message fork 只撤销 fork 点之后的 checkpoint；显式 checkpoint 目标（/fork latest、
  // targetCheckpointId）仍保留"回到该 checkpoint 修改前"的 rewind 式语义。
  if (options.targetMessageId && !options.targetCheckpointId) {
    return await forkWorkspaceAtMessage.call(this, {
      abortSignal: options.abortSignal,
      forkedSessionId: options.forkedSessionId,
      targetMessageId: options.targetMessageId,
      traceContext,
    });
  }

  // checkpoint 定位窄查（清单 E3）：同上，只取 CheckpointCreated 事件；
  // 查空走既有 InvalidStateTransition，缺窄查能力显式报错。
  if (!this.eventStore.eventsByType) {
    throw new Error(
      "session event store does not implement eventsByType; refusing unbounded getEvents read",
    );
  }
  const sessionEvents = await this.eventStore.eventsByType({
    sessionID: this.sessionId,
    types: [SessionEventType.CheckpointCreated],
  });
  const checkpoint = selectCheckpointForRewind(sessionEvents, options.targetCheckpointId);

  if (!checkpoint) {
    throw createCoreError(
      CoreErrorType.InvalidStateTransition,
      options.targetCheckpointId
        ? `Checkpoint not found: ${options.targetCheckpointId}`
        : "No workspace checkpoint is available yet.",
      {
        context: {
          targetCheckpointId: options.targetCheckpointId,
          targetMessageId: options.targetMessageId,
        },
        recoverable: true,
      },
    );
  }

  if (!this.sessionStore || !this.artifactStore || !this.fileSystemPort) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "Fork requires session, artifact, and file-system adapters.",
      {
        context: {
          hasArtifactStore: Boolean(this.artifactStore),
          hasFileSystemPort: Boolean(this.fileSystemPort),
          hasSessionStore: Boolean(this.sessionStore),
        },
        recoverable: true,
      },
    );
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

  const read = await this.artifactStore.readToolResultArtifact(
    {
      uri: checkpoint.snapshotRef,
      trace: traceContext,
    },
    { signal: options.abortSignal },
  );
  const artifact = parseWorkspaceCheckpointArtifact(JSON.parse(read.content));
  // 编辑重发后 session store 会保留被 rewind 掉的旧分支。
  // fork 复制历史必须基于 active branch，否则子会话会重新带入旧 prompt 和被取消的 assistant。
  // 超大会话治理（清单 #19）：id 集定分支与目标序位，只分块读目标前缀；
  // compact 父用户补回按 parentID 定目标行后点读，不整包读父会话。
  const reader = requireBoundedMessageReader(this.sessionStore, this.sessionId, "Fork");
  const orderedIds = (await reader.orderedMessageIds({
    sessionID: this.sessionId,
  })) as MessageId[];
  const branchIds = activeBranchIdsFromOrdered(
    orderedIds,
    branchOptionsFromRevert(parentSession.revert),
  );
  const targetMessageIdResolved = checkpoint.targetMessageId ?? checkpoint.messageId;
  const targetIndex = branchIds.indexOf(targetMessageIdResolved);
  if (targetIndex < 0) {
    throw createCoreError(
      CoreErrorType.InvalidStateTransition,
      `Checkpoint message not found in session store: ${targetMessageIdResolved}`,
      {
        context: {
          checkpointId: checkpoint.checkpointId,
          messageId: targetMessageIdResolved,
        },
        recoverable: true,
      },
    );
  }

  const forkedSessionId = await createForkedSession(this, {
    forkedSessionId: options.forkedSessionId,
    parentSession,
  });

  const forkHistoryEndIndex = resolveForkHistoryEndIndex(
    branchIds.map((id) => ({ info: { id } })) as unknown as MessageWithParts[],
    targetIndex,
    false,
  );
  const forkHistoryMessages = await readCheckpointForkHistoryBounded(
    reader,
    branchIds,
    orderedIds,
    targetIndex,
    forkHistoryEndIndex,
  );
  const { copiedMessageCount, messageIdMap } = await this.copySessionMessagesForFork({
    forkedSessionId,
    messages: forkHistoryMessages,
    traceContext,
  });
  await copyGoalStateForFork.call(this, {
    forkedSessionId,
    messageIdMap,
    traceContext,
  });
  const restoredFiles = await this.restoreWorkspaceCheckpointArtifact(
    artifact,
    traceContext,
    options.abortSignal,
  );
  const copiedTargetMessageId = messageIdMap.get(targetMessageIdResolved);
  const forkTimelineCreated = Date.now();
  await this.persistAssistantTimelinePartForSession({
    sessionId: forkedSessionId,
    messageID: createMessageId(),
    partID: createPartId(
      `fork_${String(this.sessionId)}_${String(targetMessageIdResolved)}_${checkpoint.checkpointId}_timeline`,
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
      targetMessageId: targetMessageIdResolved,
      targetCheckpointId: checkpoint.checkpointId,
      restoredFileCount: restoredFiles.length,
      time: {
        start: forkTimelineCreated,
        end: forkTimelineCreated,
      },
    },
    traceContext,
  });
  await this.persistSyntheticUserNoticeForSession({
    messageID: createMessageId(),
    sessionId: forkedSessionId,
    source: "fork",
    text: formatWorkspaceForkNoticeBody({
      checkpoint,
      parentSessionId: this.sessionId,
      restoredFiles,
    }),
    metadata: {
      forkContext: {
        kind: "session_fork",
        parentSessionId: this.sessionId,
        targetMessageId: targetMessageIdResolved,
        targetCheckpointId: checkpoint.checkpointId,
        restoredFileCount: restoredFiles.length,
      },
    },
    traceContext,
  });

  const forkedEvent = this.createEvent(
    SessionEventType.SessionForked,
    {
      originalSessionId: this.sessionId,
      forkedSessionId,
      forkPoint: forkHistoryEndIndex,
      targetMessageId: targetMessageIdResolved,
      targetCheckpointId: checkpoint.checkpointId,
      restoredSnapshotRef: checkpoint.snapshotRef,
      restoredFileCount: restoredFiles.length,
      strategy: RewindStrategy.ForkRequired,
    },
    traceContext,
  );
  await this.appendEvent(forkedEvent, traceContext);

  const response = `Forked session ${forkedSessionId} from checkpoint ${checkpoint.checkpointId}: copied ${copiedMessageCount} messages and restored ${restoredFiles.length} file${restoredFiles.length === 1 ? "" : "s"}.`;
  return {
    checkpoint,
    copiedMessageCount,
    forkedSessionId,
    parentSessionId: this.sessionId,
    targetMessageId: targetMessageIdResolved,
    targetCheckpointId: checkpoint.checkpointId,
    restoredFiles,
    response,
  };
}

/**
 * checkpoint fork 历史分块组装（清单 #19）：与 session-fork 的
 * `buildForkHistoryMessagesBounded` 同口径——目标前缀分块读，compact 父用户
 * 补回点读单行并验 real visible user。expandAssistantTurn=false 时端点即
 * targetIndex+1，补回判定只需目标行 parent 与前缀内 compact boundary。
 */
async function readCheckpointForkHistoryBounded(
  reader: ReturnType<typeof requireBoundedMessageReader>,
  branchIds: readonly MessageId[],
  orderedIds: readonly MessageId[],
  targetIndex: number,
  endIndex: number,
): Promise<MessageWithParts[]> {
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

export async function loadCheckpointMessagePreviews(
  this: AgentRuntimeInternal,
): Promise<Map<MessageId, string>> {
  if (!this.sessionStore) return new Map();

  // 超大会话治理（清单 #22）：预览只需要每条消息的首文本与 assistant 的
  // parent 文本；按序分块喂入并维护 id→预览映射（assistant 的 parent 恒在
  // 其前，页内/跨页均可命中），不再整包读后建全量 Map。口径与旧整包逐字一致：
  // assistant 取 parent 的预览文本，其余自身文本；空文本不登记。
  const reader = requireBoundedMessageReader(
    this.sessionStore,
    this.sessionId,
    "Load checkpoint previews",
  );
  const orderedIds = (await reader.orderedMessageIds({
    sessionID: this.sessionId,
  })) as MessageId[];
  const previews = new Map<MessageId, string>();
  const previewById = new Map<MessageId, string>();
  const pageSize = 32;
  for (let offset = 0; offset < orderedIds.length; offset += pageSize) {
    const slice = orderedIds.slice(offset, offset + pageSize);
    const page = await reader.messagesPage({
      sessionID: this.sessionId,
      messageIds: slice,
      limit: slice.length,
    });
    for (const message of page) {
      const ownPreview = previewTextFromMessage(message);
      if (ownPreview) previewById.set(message.info.id, ownPreview);
      const sourcePreview =
        message.info.role === "assistant" ? previewById.get(message.info.parentID) : ownPreview;
      if (sourcePreview) {
        previews.set(message.info.id, sourcePreview);
      }
    }
    if (page.length < slice.length) break;
  }

  return previews;
}
