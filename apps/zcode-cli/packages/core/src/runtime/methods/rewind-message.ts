/* eslint-disable max-lines -- rewind message primitive 与 cascade 封装共享 conversation/workspace 语义，避免拆分时误改原 /rewind 行为。 */
import {
  RewindScope,
  RewindStrategy,
  SessionEventType,
  createMessageId,
  evaluateRewindTarget,
  hydrateReadFileStateMessages,
  hydrateSessionHistoryMessages,
  invalidateRuntimeTokenUsage,
  isCompactPreservableSessionMessage,
  parseWorkspaceCheckpointArtifact,
  traceContextToLogContext,
} from "../deps.js";
import type {
  CheckpointCreatedPayload,
  MessageId,
  MessageWithParts,
  SessionEvent,
  TraceContext,
  TurnId,
  WorkspaceCheckpointArtifact,
} from "../deps.js";
import {
  createTurnCancelledError,
  formatUnavailableRewindResponse,
  formatWorkspaceRewindNoticeBody,
  isTurnCancellationError,
  selectCheckpointForMessage,
  selectCheckpointsForMessages,
  throwIfTurnAborted,
} from "../helpers/index.js";
import type {
  ConversationRewindResult,
  WorkspaceRewindRestoredFile,
  WorkspaceRewindResult,
} from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  activeBranchIdsFromOrdered,
  branchOptionsFromRevert,
  feedMessagesByIdsBounded,
  readMessagesByIdsBounded,
  requireBoundedMessageReader,
  type BoundedMessageReader,
} from "../helpers/bounded-message-reads.js";
import { rebuildContextPrefix } from "./context-refresh.js";

export async function rewindToMessage(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    events: SessionEvent[];
    scope: RewindScope;
    targetMessageId: MessageId;
    traceContext: TraceContext;
  },
): Promise<ConversationRewindResult | WorkspaceRewindResult> {
  if (options.scope === RewindScope.Workspace) {
    return this.rewindWorkspaceToMessage(options);
  }

  if (options.scope === RewindScope.Both) {
    const workspace = await this.rewindWorkspaceToMessage(options);
    if (workspace.strategy !== RewindStrategy.ActiveChain) {
      return workspace;
    }
    const conversation = await this.rewindConversationToMessage(options);
    return {
      ...conversation,
      response: `${workspace.response}\n${conversation.response}`,
    };
  }

  return this.rewindConversationToMessage(options);
}

export async function rewindCascadeToMessage(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    events: SessionEvent[];
    scope: RewindScope;
    targetMessageId: MessageId;
    traceContext: TraceContext;
  },
): Promise<ConversationRewindResult | WorkspaceRewindResult> {
  if (options.scope === RewindScope.Workspace) {
    return rewindWorkspaceCascadeToMessage.call(this, options);
  }

  if (options.scope === RewindScope.Both) {
    const conversationPlan = await buildConversationRewindPlan.call(this, options);
    if (conversationPlan.kind === "unavailable") {
      return finishUnavailableConversationRewind.call(this, {
        evaluation: conversationPlan.evaluation,
        events: options.events,
        reason: conversationPlan.reason,
        rewindId: conversationPlan.rewindId,
        targetMessageId: options.targetMessageId,
        traceContext: options.traceContext,
      });
    }

    const workspace = await rewindWorkspaceCascadeToMessage.call(this, options);
    if (workspace.strategy !== RewindStrategy.ActiveChain) {
      return workspace;
    }
    const conversation = await applyConversationRewindPlan.call(this, {
      abortSignal: options.abortSignal,
      events: options.events,
      plan: conversationPlan,
      targetMessageId: options.targetMessageId,
      traceContext: options.traceContext,
    });
    return {
      ...conversation,
      response: `${workspace.response}\n${conversation.response}`,
    };
  }

  return this.rewindConversationToMessage(options);
}

export async function rewindWorkspaceToMessage(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    events: SessionEvent[];
    scope: RewindScope;
    targetMessageId: MessageId;
    traceContext: TraceContext;
  },
): Promise<WorkspaceRewindResult> {
  // checkpoint 定位窄查（清单 E3）：只需 CheckpointCreated 事件；查空走既有
  // 「不可用」结果，缺窄查能力显式报错，禁止回落全量整包。
  if (!this.eventStore.eventsByType) {
    throw new Error(
      "session event store does not implement eventsByType; refusing unbounded getEvents read",
    );
  }
  const sessionEvents = await this.eventStore.eventsByType({
    sessionID: this.sessionId,
    types: [SessionEventType.CheckpointCreated],
  });
  const checkpoint = selectCheckpointForMessage(sessionEvents, options.targetMessageId);
  if (!checkpoint) {
    return this.finishUnavailableRewind({
      events: options.events,
      reason: "target_checkpoint_not_found",
      rewindId: `rewind_${crypto.randomUUID()}`,
      scope: options.scope,
      targetMessageId: options.targetMessageId,
      traceContext: options.traceContext,
    });
  }

  return this.rewindWorkspaceToCheckpoint({
    abortSignal: options.abortSignal,
    events: options.events,
    targetCheckpointId: checkpoint.checkpointId,
    traceContext: options.traceContext,
  });
}

async function rewindWorkspaceCascadeToMessage(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    events: SessionEvent[];
    scope: RewindScope;
    targetMessageId: MessageId;
    traceContext: TraceContext;
  },
): Promise<WorkspaceRewindResult> {
  // checkpoint 定位窄查（清单 E3）：同上，只取 CheckpointCreated 事件；
  // 查空走既有「不可用」结果，缺窄查能力显式报错，禁止回落全量整包。
  if (!this.eventStore.eventsByType) {
    throw new Error(
      "session event store does not implement eventsByType; refusing unbounded getEvents read",
    );
  }
  const sessionEvents = await this.eventStore.eventsByType({
    sessionID: this.sessionId,
    types: [SessionEventType.CheckpointCreated],
  });
  // 超大会话治理（清单 #15）：workspace 级 cascade 只需活动后缀 id 集定
  // checkpoint 集合，不读整包消息（评估条目由 compactionParts 窄读构造）。
  const suffixMessageIds = await readActiveSuffixIdsForWorkspaceRewind.call(
    this,
    options.targetMessageId,
  );
  const checkpoints = selectCheckpointsForMessages(
    sessionEvents,
    suffixMessageIds.length > 0 ? suffixMessageIds : [options.targetMessageId],
  );
  if (checkpoints.length === 0) {
    return this.finishUnavailableRewind({
      events: options.events,
      reason: "target_checkpoint_not_found",
      rewindId: `rewind_${crypto.randomUUID()}`,
      scope: options.scope,
      targetMessageId: options.targetMessageId,
      traceContext: options.traceContext,
    });
  }

  if (checkpoints.length === 1) {
    return this.rewindWorkspaceToCheckpoint({
      abortSignal: options.abortSignal,
      events: options.events,
      targetCheckpointId: checkpoints[0]!.checkpointId,
      traceContext: options.traceContext,
    });
  }

  return rewindWorkspaceToCheckpoints.call(this, {
    abortSignal: options.abortSignal,
    checkpoints,
    events: options.events,
    targetMessageId: options.targetMessageId,
    traceContext: options.traceContext,
  });
}

/**
 * workspace 级活动后缀 id 集（清单 #15）：id 列定活动分支，目标之后即后缀；
 * 目标缺席返回空（调用方回退单目标集合选 checkpoint，与旧整包口径一致）。
 * 无 store 时返回空，与旧 `readActiveMessagesForWorkspaceRewind` 的 [] 同口径。
 */
async function readActiveSuffixIdsForWorkspaceRewind(
  this: AgentRuntimeInternal,
  targetMessageId: MessageId,
): Promise<MessageId[]> {
  if (!this.sessionStore) return [];

  const session = await this.sessionStore.getSession(this.sessionId);
  const reader = requireBoundedMessageReader(this.sessionStore, this.sessionId, "Rewind");
  const orderedIds = (await reader.orderedMessageIds({
    sessionID: this.sessionId,
  })) as MessageId[];
  const branchIds = activeBranchIdsFromOrdered(
    orderedIds,
    branchOptionsFromRevert(session?.revert),
  );
  const targetIndex = branchIds.indexOf(targetMessageId);
  return targetIndex < 0 ? [] : branchIds.slice(targetIndex);
}

/**
 * 评估条目窄读（清单 #15）：条目只含 id + 首个带 compactBoundary 的 compaction
 * part——后者恰由 `store.compactionParts()` 子集提供，按分支序逐条对齐构造，
 * 不解码整消息。无 store 时返回空（旧整包口径 []）。
 */
async function readRewindEvaluationItemsBounded(
  this: AgentRuntimeInternal,
): Promise<Array<{ id: MessageId; compactBoundary?: unknown }>> {
  if (!this.sessionStore) return [];

  const session = await this.sessionStore.getSession(this.sessionId);
  const reader = requireBoundedMessageReader(this.sessionStore, this.sessionId, "Rewind");
  if (!this.sessionStore.compactionParts) {
    throw new Error(
      "Rewind evaluation requires bounded compaction part reads (compactionParts); refusing unbounded store.messages() read",
    );
  }
  const orderedIds = (await reader.orderedMessageIds({
    sessionID: this.sessionId,
  })) as MessageId[];
  const branchIds = activeBranchIdsFromOrdered(
    orderedIds,
    branchOptionsFromRevert(session?.revert),
  );
  const compactionParts = await this.sessionStore.compactionParts({
    sessionID: this.sessionId,
  });
  const boundaryByMessageId = new Map<string, unknown>();
  for (const part of compactionParts) {
    if (part.compactBoundary && !boundaryByMessageId.has(part.messageID)) {
      boundaryByMessageId.set(part.messageID, part.compactBoundary);
    }
  }
  return branchIds.map((id) => {
    const compactBoundary = boundaryByMessageId.get(id);
    return compactBoundary === undefined ? { id } : { id, compactBoundary };
  });
}

async function rewindWorkspaceToCheckpoints(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    checkpoints: CheckpointCreatedPayload[];
    events: SessionEvent[];
    targetMessageId: MessageId;
    traceContext: TraceContext;
  },
): Promise<WorkspaceRewindResult> {
  const baselineCheckpoint = options.checkpoints[0]!;
  const latestCheckpoint = options.checkpoints.at(-1)!;
  const rewindId = `rewind_${crypto.randomUUID()}`;

  if (!this.artifactStore || !this.fileSystemPort) {
    return this.finishUnavailableRewind({
      checkpoint: latestCheckpoint,
      events: options.events,
      reason: !this.artifactStore
        ? "artifact_store_not_configured"
        : "file_system_port_not_configured",
      rewindId,
      targetCheckpointId: latestCheckpoint.checkpointId,
      targetMessageId: options.targetMessageId,
      traceContext: options.traceContext,
    });
  }

  const evaluation = evaluateRewindTarget({
    checkpointAvailable: true,
    items: await readRewindEvaluationItemsBounded.call(this),
    scope: RewindScope.Workspace,
    targetMessageId: options.targetMessageId,
  });

  if (
    evaluation.strategy !== RewindStrategy.ActiveChain &&
    evaluation.strategy !== RewindStrategy.FileOnly
  ) {
    return this.finishUnavailableRewind({
      checkpoint: latestCheckpoint,
      evaluation,
      events: options.events,
      reason: evaluation.reason,
      rewindId,
      targetCheckpointId: latestCheckpoint.checkpointId,
      targetMessageId: options.targetMessageId,
      traceContext: options.traceContext,
    });
  }

  const checkpointsToRestore = [...options.checkpoints].reverse();
  const artifacts: Array<{
    checkpoint: CheckpointCreatedPayload;
    artifact: WorkspaceCheckpointArtifact;
  }> = [];
  for (const checkpoint of checkpointsToRestore) {
    throwIfTurnAborted(options.abortSignal);
    try {
      artifacts.push({
        checkpoint,
        artifact: await readWorkspaceCheckpointArtifact.call(this, {
          checkpoint,
          traceContext: options.traceContext,
          abortSignal: options.abortSignal,
        }),
      });
    } catch (error) {
      if (isTurnCancellationError(error, options.abortSignal)) {
        throw createTurnCancelledError(error);
      }
      this.logger?.warn("Workspace cascade rewind checkpoint read failed", {
        ...traceContextToLogContext(options.traceContext),
        checkpointId: checkpoint.checkpointId,
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "rewind.cascade.snapshot.read.failed",
        module: "core.runtime",
        snapshotRef: checkpoint.snapshotRef,
        status: "failed",
      });
      return this.finishUnavailableRewind({
        checkpoint,
        events: options.events,
        reason: "checkpoint_snapshot_unavailable",
        rewindId,
        targetCheckpointId: checkpoint.checkpointId,
        targetMessageId: options.targetMessageId,
        traceContext: options.traceContext,
      });
    }
  }

  const restoredFiles: WorkspaceRewindRestoredFile[] = [];
  for (const { artifact } of artifacts) {
    throwIfTurnAborted(options.abortSignal);
    // cascade 是 UI 消息级撤销的外置高阶接口。一个消息级撤销可能跨过多个
    // 文件变更 checkpoint。先完整读取全部 artifact，再按创建顺序倒序写文件；这样
    // artifact 缺失/损坏这类可预见失败不会发生在 workspace 已经半回退之后。
    restoredFiles.push(
      ...(await this.restoreWorkspaceCheckpointArtifact(
        artifact,
        options.traceContext,
        options.abortSignal,
      )),
    );
  }

  const createdMessageId = createMessageId();
  const noticeBody = `${formatWorkspaceRewindNoticeBody({
    checkpoint: baselineCheckpoint,
    evaluation,
    restoredFiles,
    rewindId,
  })}\nrestoredCheckpoints: ${options.checkpoints.length}`;
  await this.persistSyntheticUserNotice(createdMessageId, noticeBody, options.traceContext);
  this.messageHistory.addAttachment("rewind_notice", noticeBody);

  const event = this.createEvent(
    SessionEventType.RewindTriggered,
    {
      rewindId,
      scope: RewindScope.Workspace,
      strategy: evaluation.strategy,
      targetMessageId: options.targetMessageId,
      targetCheckpointId: baselineCheckpoint.checkpointId,
      compactBoundaryId: evaluation.compactBoundaryId,
      restoredSnapshotRef: baselineCheckpoint.snapshotRef,
      createdMessageId,
      reason: evaluation.reason,
    },
    options.traceContext,
  );
  await this.appendEvent(event, options.traceContext);
  options.events.push(event);

  const fileText = `${restoredFiles.length} file${restoredFiles.length === 1 ? "" : "s"}`;
  const checkpointText = `${options.checkpoints.length} checkpoint${options.checkpoints.length === 1 ? "" : "s"}`;
  const strategyText =
    evaluation.strategy === RewindStrategy.FileOnly
      ? " Workspace files were restored; conversation history stayed at the compacted context."
      : "";

  return {
    checkpoint: baselineCheckpoint,
    evaluation,
    restoredFiles,
    response: `Rewound workspace through ${checkpointText} to checkpoint ${baselineCheckpoint.checkpointId}: restored ${fileText}.${strategyText}`,
    rewindId,
    strategy: evaluation.strategy,
  };
}

async function readWorkspaceCheckpointArtifact(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    checkpoint: CheckpointCreatedPayload;
    traceContext: TraceContext;
  },
): Promise<WorkspaceCheckpointArtifact> {
  const read = await this.artifactStore!.readToolResultArtifact(
    {
      uri: options.checkpoint.snapshotRef,
      trace: options.traceContext,
    },
    { signal: options.abortSignal },
  );
  return parseWorkspaceCheckpointArtifact(JSON.parse(read.content));
}
type ConversationRewindPlan =
  | {
      // ConversationRewindResult.evaluation 是对外结果的可选字段，
      // 但 available plan 已经完成 active-chain 校验，后续落事件必须有 evaluation。
      evaluation: NonNullable<ConversationRewindResult["evaluation"]>;
      branchCutAfterMessageId: MessageId;
      branchGeneration: number;
      /** 保留前缀 id 集（清单 #15）：apply 时分块水合，不再整包传递消息。 */
      keptMessageIds: MessageId[];
      kind: "available";
      /** 目标起至分支末尾的 id 集：后台取消只需 anchor.turnId 集合，分块收集。 */
      removedMessageIds: MessageId[];
      rewindId: string;
    }
  | {
      evaluation?: NonNullable<ConversationRewindResult["evaluation"]>;
      kind: "unavailable";
      reason: string;
      rewindId: string;
    };

export async function rewindConversationToMessage(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    events: SessionEvent[];
    scope?: RewindScope;
    targetMessageId: MessageId;
    traceContext: TraceContext;
  },
): Promise<ConversationRewindResult> {
  const plan = await buildConversationRewindPlan.call(this, {
    targetMessageId: options.targetMessageId,
    // 仅纯 conversation scope 开启 assistant 锚点回溯（v4 edit/retry 路径）；
    // both/cascade 的显式流保持严格目标校验。
    remapAssistantAnchor: options.scope === undefined || options.scope === RewindScope.Conversation,
  });
  if (plan.kind === "unavailable") {
    return finishUnavailableConversationRewind.call(this, {
      evaluation: plan.evaluation,
      events: options.events,
      reason: plan.reason,
      rewindId: plan.rewindId,
      targetMessageId: options.targetMessageId,
      traceContext: options.traceContext,
    });
  }

  return applyConversationRewindPlan.call(this, {
    abortSignal: options.abortSignal,
    events: options.events,
    plan,
    targetMessageId: options.targetMessageId,
    traceContext: options.traceContext,
  });
}

async function buildConversationRewindPlan(
  this: AgentRuntimeInternal,
  options: {
    targetMessageId: MessageId;
    /**
     * assistant 锚点回溯映射开关：仅纯 conversation scope（v4 editUserQuery/retryTurn
     * 的 `/rewind conversation <assistantMessageId>`）开启；cascade/both 的显式 TUI
     * 流保持严格 user prompt 目标校验（precheck reject，不隐式扩大回滚范围）。
     */
    remapAssistantAnchor?: boolean;
  },
): Promise<ConversationRewindPlan> {
  const rewindId = `rewind_${crypto.randomUUID()}`;
  if (!this.sessionStore) {
    return {
      kind: "unavailable",
      reason: "conversation_rewind_requires_session_store",
      rewindId,
    };
  }

  const session = await this.sessionStore.getSession(this.sessionId);
  // 超大会话治理（清单 #15）：id 列定活动分支（append-only branch cut 口径，与整包
  // selectActiveConversationBranch 同口径）；评估条目由 compaction 子集构造；
  // assistant 锚点回溯分块反向读至首个可回滚 user prompt；目标行点读验 role。
  // rewind target 可以位于当前 compact boundary 之前。定位 edit target 时只能
  // 应用 append-only branch cut，compact scope 只用于 provider history，不能提前隐藏 target。
  const reader = requireBoundedMessageReader(this.sessionStore, this.sessionId, "Rewind");
  const orderedIds = (await reader.orderedMessageIds({
    sessionID: this.sessionId,
  })) as MessageId[];
  const branchIds = activeBranchIdsFromOrdered(
    orderedIds,
    branchOptionsFromRevert(session?.revert),
  );
  const requestedIndex = branchIds.indexOf(options.targetMessageId);
  // v4 editUserQuery/retryTurn 使用同一 turn 的 assistant messageId 作为 rewind 锚点，
  // 因为 user 行没有稳定的 messageId。将该锚点回溯到所属 turn 的 user prompt，
  // 让持久消息与运行时历史都从该 prompt 开始截断，避免编辑重跑或冷恢复时带回旧分支。
  let targetIndex = requestedIndex;
  if (options.remapAssistantAnchor === true && requestedIndex >= 0) {
    const requestedPage = await reader.messagesPage({
      sessionID: this.sessionId,
      messageIds: branchIds.slice(requestedIndex, requestedIndex + 1),
      limit: 1,
    });
    const requestedMessage = requestedPage[0];
    if (requestedMessage && !isRewindableUserPrompt(requestedMessage)) {
      targetIndex = await findRewindableUserPromptBeforeBounded(reader, branchIds, requestedIndex);
    }
  }
  const effectiveTargetMessageId =
    targetIndex >= 0 ? branchIds[targetIndex]! : options.targetMessageId;
  const evaluation = evaluateRewindTarget({
    items: await readRewindEvaluationItemsBounded.call(this),
    scope: RewindScope.Conversation,
    targetMessageId: effectiveTargetMessageId,
  });

  if (evaluation.strategy !== RewindStrategy.ActiveChain || targetIndex < 0) {
    return {
      evaluation,
      kind: "unavailable",
      reason:
        targetIndex < 0
          ? requestedIndex < 0
            ? "target_message_not_found"
            : "target_message_is_not_user_prompt"
          : evaluation.reason,
      rewindId,
    };
  }

  const targetPage = await reader.messagesPage({
    sessionID: this.sessionId,
    messageIds: branchIds.slice(targetIndex, targetIndex + 1),
    limit: 1,
  });
  const targetMessage = targetPage[0];
  if (!targetMessage || !isRewindableUserPrompt(targetMessage)) {
    // 严格路径（remapAssistantAnchor 未开启）：非 user prompt 目标维持 precheck reject。
    return {
      evaluation,
      kind: "unavailable",
      reason: "target_message_is_not_user_prompt",
      rewindId,
    };
  }

  return {
    evaluation,
    branchCutAfterMessageId: orderedIds.at(-1)!,
    branchGeneration: (session?.revert?.branchGeneration ?? 0) + 1,
    keptMessageIds: branchIds.slice(0, targetIndex),
    kind: "available",
    removedMessageIds: branchIds.slice(targetIndex),
    rewindId,
  };
}

async function applyConversationRewindPlan(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    events: SessionEvent[];
    plan: Extract<ConversationRewindPlan, { kind: "available" }>;
    targetMessageId: MessageId;
    traceContext: TraceContext;
  },
): Promise<ConversationRewindResult> {
  throwIfTurnAborted(options.abortSignal);
  const { branchCutAfterMessageId, branchGeneration, evaluation, keptMessageIds, rewindId } =
    options.plan;
  // 后台取消只需被截断段的 anchor.turnId 集合：分块收集，不整包读。
  const removedTurnIds = await collectTurnIdsBounded.call(this, options.plan.removedMessageIds);
  await cancelRemovedBranchBackgroundTasks.call(this, {
    removedTurnIds,
    traceContext: options.traceContext,
  });
  await this.sessionStore!.setRevert({
    sessionID: this.sessionId,
    revert: {
      // 只保存 target/created 无法在连续编辑或重启后还原旧 rewind 前缀。
      // keptMessageIDs 保存的是本次 rewind 前 active branch 的保留前缀，避免旧分支重新浮出。
      keptMessageIDs: keptMessageIds,
      branchCutAfterMessageID: branchCutAfterMessageId,
      branchGeneration,
      messageID: keptMessageIds.at(-1) ?? options.targetMessageId,
      kind: "conversation_rewind",
      scope: RewindScope.Conversation,
      targetMessageID: options.targetMessageId,
    },
  });
  this.branchGeneration = branchGeneration;
  this.runtimeTaskRegistry.setActiveBranchGeneration?.(branchGeneration);

  await rebuildConversationDerivedState.call(this, {
    branchCutAfterMessageId,
    keptMessageIds,
    targetMessageId: options.targetMessageId,
    traceContext: options.traceContext,
  });

  const event = this.createEvent(
    SessionEventType.RewindTriggered,
    {
      rewindId,
      scope: RewindScope.Conversation,
      strategy: evaluation.strategy,
      targetMessageId: options.targetMessageId,
      compactBoundaryId: evaluation.compactBoundaryId,
      branchCutAfterMessageId,
      branchGeneration,
      reason: evaluation.reason,
    },
    options.traceContext,
  );
  await this.appendEvent(event, options.traceContext);
  options.events.push(event);

  this.logger?.info("Conversation rewind applied", {
    ...traceContextToLogContext(options.traceContext),
    event: "rewind.conversation.completed",
    keptMessageCount: keptMessageIds.length,
    branchGeneration,
    module: "core.runtime",
    status: "completed",
    targetMessageId: options.targetMessageId,
  });

  return {
    evaluation,
    keptMessageCount: keptMessageIds.length,
    response: `Rewound conversation to before message ${options.targetMessageId}.`,
    rewindId,
    strategy: evaluation.strategy,
    targetMessageId: options.targetMessageId,
  };
}

async function cancelRemovedBranchBackgroundTasks(
  this: AgentRuntimeInternal,
  options: { removedTurnIds: string[]; traceContext: TraceContext },
): Promise<void> {
  const removed = new Set(options.removedTurnIds);
  if (removed.size === 0) return;
  const tasks = Object.values(this.runtimeTaskRegistry.all()).filter(
    (task) =>
      task.branchGeneration === this.branchGeneration &&
      task.turnId !== undefined &&
      removed.has(String(task.turnId)) &&
      task.status === "running",
  );
  for (const task of tasks) {
    const result = await this.stopBackgroundTask(task.taskId, {
      traceContext: options.traceContext,
    });
    if (!result.ok) {
      // fail closed：无法确认旧分支后台工作已停时，不提交 branch cut，也不碰 workspace。
      throw new Error(`rewind background task cancellation failed: ${task.taskId}`);
    }
  }
}

async function finishUnavailableConversationRewind(
  this: AgentRuntimeInternal,
  options: {
    evaluation?: NonNullable<ConversationRewindResult["evaluation"]>;
    events: SessionEvent[];
    reason: string;
    rewindId: string;
    targetMessageId: MessageId;
    traceContext: TraceContext;
  },
): Promise<ConversationRewindResult> {
  // 失败/冲突不是一次已经提交的 branch cut，不能伪造 RewindTriggered。
  // 否则 live projection 会裁 UI，而 store/provider history 仍保留旧分支。
  return {
    evaluation: options.evaluation,
    keptMessageCount: 0,
    response: formatUnavailableRewindResponse(options.reason, undefined, options.targetMessageId),
    rewindId: options.rewindId,
    strategy: options.evaluation?.strategy ?? RewindStrategy.Unavailable,
    targetMessageId: options.targetMessageId,
  };
}

/**
 * 派生重建分块水合（清单 #15）：与 resume.ts 冷恢复同口径、与旧整包
 * `activeSessionMessages` 双集语义逐项等价——
 * timeline 集（kept 前缀自最后一个有效 compact boundary 起、无保留段）喂
 * `hydrateReadFileStateMessages` 并统计 latest 锚点；provider 集（同切片
 * 并在 anchor 后插入已过滤的保留段克隆）喂 `hydrateSessionHistoryMessages`
 * 并统计 turnNumber（user 且非 summary，含保留段 user）；cache 聚合走窄链
 * `sessionSnapshotDerivedFacts`，成员集为「过滤后保留段 id + 主段 id 并集」
 * （旧口径以 provider 集 id 过滤 persistedMessages 原始 tokens，逐字段等价）。
 * 显式保留段为空时不回读。缺窄查能力 fail-closed，禁止回落整包读。
 */
async function rebuildConversationDerivedState(
  this: AgentRuntimeInternal,
  options: {
    branchCutAfterMessageId: MessageId;
    keptMessageIds: MessageId[];
    targetMessageId: MessageId;
    traceContext: TraceContext;
  },
): Promise<void> {
  const reader = requireBoundedMessageReader(this.sessionStore, this.sessionId, "Rewind");
  if (!this.sessionStore?.compactionParts) {
    throw new Error(
      "Rewind derived rebuild requires bounded compaction part reads (compactionParts); refusing unbounded store.messages() read",
    );
  }
  if (!this.sessionStore.sessionSnapshotDerivedFacts) {
    throw new Error(
      "Rewind derived rebuild requires bounded snapshot facts (sessionSnapshotDerivedFacts); refusing unbounded store.messages() read",
    );
  }
  const keptMessageIds = options.keptMessageIds;
  const keptIdSet = new Set<string>(keptMessageIds);
  const compactionParts = await this.sessionStore.compactionParts({
    sessionID: this.sessionId,
  });
  let effectiveBoundaryPart: (typeof compactionParts)[number] | undefined;
  for (const part of compactionParts) {
    if (!keptIdSet.has(part.messageID)) continue;
    if (part.compactBoundary || !part.timelineStatus) effectiveBoundaryPart = part;
  }
  const effectiveBoundaryIndex = effectiveBoundaryPart
    ? keptMessageIds.indexOf(effectiveBoundaryPart.messageID as MessageId)
    : -1;

  const preservedSegment = effectiveBoundaryPart?.compactBoundary?.preservedSegment;
  let excludedPreservedIds: MessageId[] = [];
  if (preservedSegment && effectiveBoundaryPart && effectiveBoundaryIndex >= 0) {
    const headIndex = keptMessageIds.indexOf(preservedSegment.headMessageId);
    const tailIndex = keptMessageIds.indexOf(preservedSegment.tailMessageId);
    if (headIndex >= 0 && tailIndex >= headIndex && tailIndex < effectiveBoundaryIndex) {
      excludedPreservedIds = keptMessageIds.slice(headIndex, tailIndex + 1);
    }
  }
  const mainIds =
    effectiveBoundaryIndex >= 0 ? keptMessageIds.slice(effectiveBoundaryIndex) : keptMessageIds;

  let latestAssistant: MessageWithParts | undefined;
  let latestTimeline: MessageWithParts | undefined;
  let turnNumber = 0;

  // branch 重建，避免 compact/microcompact/read cache 或 provider usage 泄漏旧分支。
  this.messageHistory.reset();
  this.readFileState.clear();

  await feedMessagesByIdsBounded(reader, mainIds, async (page) => {
    await hydrateReadFileStateMessages({
      messages: page,
      readFileState: this.readFileState,
    });
    for (const message of page) {
      if (message.info.role === "assistant") latestAssistant = message;
      if (message.info.role === "user" || message.info.role === "assistant") {
        latestTimeline = message;
      }
    }
  });

  rebuildContextPrefix(this);
  this.injectTargetStateIntoMessageHistory(
    await this.readSessionTargetForContext(options.traceContext),
  );

  const anchorId = preservedSegment?.anchorMessageId;
  const anchorIndexInMain = anchorId ? mainIds.indexOf(anchorId) : -1;
  const insertAfterIndex = anchorIndexInMain >= 0 ? anchorIndexInMain : 0;
  const headIds = mainIds.slice(0, insertAfterIndex + 1);
  const tailIds = mainIds.slice(insertAfterIndex + 1);
  const cacheMemberIds: MessageId[] = [...mainIds];

  const feedProviderPage = async (page: MessageWithParts[]) => {
    await hydrateSessionHistoryMessages({
      artifactStore: this.artifactStore,
      history: this.messageHistory,
      messages: page,
    });
    for (const message of page) {
      if (message.info.role === "user" && !message.info.summary) turnNumber += 1;
    }
  };
  await feedMessagesByIdsBounded(reader, headIds, feedProviderPage);
  if (excludedPreservedIds.length > 0) {
    const preservedPage = await readMessagesByIdsBounded(reader, excludedPreservedIds);
    const filtered = preservedPage.filter(isCompactPreservableSessionMessage).map((message) =>
      message.info.role === "assistant"
        ? {
            ...message,
            info: { ...message.info, tokens: invalidateRuntimeTokenUsage(message.info.tokens) },
          }
        : message,
    );
    for (const message of filtered) {
      cacheMemberIds.push(message.info.id as MessageId);
      if (message.info.role === "user" && !message.info.summary) turnNumber += 1;
    }
    await hydrateSessionHistoryMessages({
      artifactStore: this.artifactStore,
      history: this.messageHistory,
      messages: filtered,
    });
  }
  await feedMessagesByIdsBounded(reader, tailIds, feedProviderPage);

  this.latestConversationMessageId = latestTimeline?.info.id;
  this.latestAssistantMessageId = latestAssistant?.info.id;
  this.latestAssistantTurnId = latestAssistant?.info.anchor?.turnId as TurnId | undefined;
  this.lastAssistantCompletedAtMs =
    latestAssistant && "completed" in latestAssistant.info.time
      ? latestAssistant.info.time.completed
      : undefined;
  this.messageHistory.setCacheMiss();
  const derivedFacts = await this.sessionStore.sessionSnapshotDerivedFacts({
    sessionID: this.sessionId,
    activeMessageIds: cacheMemberIds,
  });
  const cacheUsage = derivedFacts.cacheUsage;
  this.sessionCacheHitAggregate = cacheUsage
    ? {
        requestCount: cacheUsage.hitRateRequestCount,
        totalInputTokens: cacheUsage.totalInputTokens,
        totalCacheReadTokens: cacheUsage.totalCacheReadTokens,
        totalCacheWriteTokens: cacheUsage.totalCacheWriteTokens,
      }
    : {
        requestCount: 0,
        totalInputTokens: 0,
        totalCacheReadTokens: 0,
        totalCacheWriteTokens: 0,
      };
  this.turnNumber = turnNumber;
  this.currentTurnFileChanges = new Map();
  this.autoCompactConsecutiveFailures = 0;
}

function isRewindableUserPrompt(message: MessageWithParts): boolean {
  return message.info.role === "user" && !message.info.summary;
}

/** assistant 锚点回溯分块读：自 requestedIndex 向前逐页找首个可回滚 user prompt。 */
async function findRewindableUserPromptBeforeBounded(
  reader: BoundedMessageReader,
  branchIds: readonly MessageId[],
  requestedIndex: number,
): Promise<number> {
  const pageSize = 32;
  for (let offset = requestedIndex - 1; offset >= 0; offset -= pageSize) {
    const start = Math.max(0, offset - pageSize + 1);
    const slice = branchIds.slice(start, offset + 1);
    const page = await reader.messagesPage({
      sessionID: reader.sessionID,
      messageIds: slice,
      limit: slice.length,
    });
    for (let index = page.length - 1; index >= 0; index -= 1) {
      if (isRewindableUserPrompt(page[index]!)) return start + index;
    }
    if (page.length < slice.length) break;
  }
  return -1;
}

/** 被截断段 turnId 集合分块收集：只读 anchor.turnId，不整包读后内存提取。 */
async function collectTurnIdsBounded(
  this: AgentRuntimeInternal,
  removedMessageIds: readonly MessageId[],
): Promise<string[]> {
  if (removedMessageIds.length === 0) return [];
  const reader = requireBoundedMessageReader(this.sessionStore, this.sessionId, "Rewind");
  const turnIds: string[] = [];
  await feedMessagesByIdsBounded(reader, removedMessageIds, async (page) => {
    for (const message of page) {
      if (message.info.anchor?.turnId) turnIds.push(String(message.info.anchor.turnId));
    }
  });
  return turnIds;
}
