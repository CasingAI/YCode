import { randomUUID } from "node:crypto";
import { resolveExecutionState, type ExecutionState } from "@zcode/shared";
import { buildExecutionStateEntry, readRuntimeExecutionState } from "../execution-state.js";
import {
  createModelId,
  createModelProviderId,
  type CreateSessionInput,
  type ForkCommitBundle,
} from "@zcode/contracts";
import { systemReminderRuntimeMetadata } from "../../agent/message-history.js";
import {
  CoreErrorType,
  RewindStrategy,
  SESSION_ENTRY_CACHE_AFFINITY,
  SESSION_ENTRY_MODEL_GROUP,
  SESSION_ENTRY_MODEL_SELECTION,
  parseSessionCacheAffinity,
  SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION,
  SessionEventType,
  createCoreError,
  createMessageId,
  createPartId,
  createSessionId,
  createToolCallId,
  createTurnId,
  selectActiveConversationBranch,
  traceContextToLogContext,
} from "../deps.js";
import type {
  GoalStatus,
  MessageId,
  PartId,
  SessionEntryInfo,
  SessionGoal,
  TargetCompletionVerificationPayload,
  MessageWithParts,
  SessionId,
  SessionInfo,
  SessionStorePort,
  TraceContext,
  TurnId,
} from "../deps.js";
import { buildInheritedWorkspaceEntries } from "./workspace-checkpoint-fork-inheritance.js";
import {
  cloneMessageForFork,
  clonePartForFork,
  collectForkPlanToolCallIds,
  copySessionPlanFilesForToolCallIds,
  emptyTokenUsageInfo,
  formatConversationForkNoticeBody,
  projectIdFromDirectory,
  removeSessionPlanFilesForFork,
  slugify,
} from "../helpers/index.js";
import {
  activeBranchIdsFromOrdered,
  branchOptionsFromRevert,
  feedMessagesByIdsBounded,
  readMessagesByIdsBounded,
  requireBoundedMessageReader,
  type BoundedMessageReader,
} from "../helpers/bounded-message-reads.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { buildSyntheticUserNoticePartMetadata } from "./synthetic-notice-metadata.js";
import type {
  StableConversationForkChildMetadata,
  StableConversationForkGoalBoundary,
  StableConversationForkOptions,
  ConversationBeforeInputForkOptions,
  SelectionSideChatCreateOptions,
  StableConversationForkTarget,
  WorkspaceForkResult,
  SessionModelGroupState,
} from "../types.js";
import { cloneModelSelection } from "../model-selection.js";
import type { ModelSelection } from "@zcode/contracts";

async function readCacheAffinity(
  store: SessionStorePort | undefined,
  sessionId: SessionId,
): Promise<{ cacheAffinityKey: string; forkSourceSessionId?: SessionId }> {
  const entries = await store?.sessionEntries?.({
    sessionID: sessionId,
    type: SESSION_ENTRY_CACHE_AFFINITY,
  });
  const affinity = entries?.map((entry) => parseSessionCacheAffinity(entry.data)).find(Boolean);
  return affinity ?? { cacheAffinityKey: String(sessionId) };
}

function cacheAffinityEntry(
  sessionId: SessionId,
  affinity: { cacheAffinityKey: string; forkSourceSessionId?: SessionId },
): SessionEntryInfo {
  const now = Date.now();
  return {
    id: `${sessionId}:cache-affinity`,
    sessionID: sessionId,
    type: SESSION_ENTRY_CACHE_AFFINITY,
    time: { created: now, updated: now },
    data: affinity,
  };
}

function stableForkError(
  message: string,
  context: Record<string, unknown> = {},
  cause?: Error,
): Error {
  return createCoreError(CoreErrorType.InvalidStateTransition, message, {
    context,
    recoverable: true,
    ...(cause ? { cause } : {}),
  });
}

const MODEL_SELECTION_ENTRY_SUFFIX = ":runtime-model-selection";

function modelSelectionFromMessage(message: MessageWithParts): ModelSelection | undefined {
  if (message.info.role === "user") {
    return message.info.modelSelection && cloneModelSelection(message.info.modelSelection);
  }
  if (!message.info.modelId || !message.info.providerId) return undefined;
  return {
    modelId: message.info.modelId,
    providerId: message.info.providerId,
    ...(message.info.reasoningLevel
      ? { options: { reasoningLevel: message.info.reasoningLevel } }
      : {}),
  };
}

/**
 * 历史模型选择已改为初遍分页扫描收录（见 commitAtomicConversationFork），
 * 不再保留整包倒序查找入口，避免后续误用整包路径。
 */

function buildModelSelectionEntry(
  childSessionId: SessionId,
  modelSelection: ModelSelection | undefined,
): SessionEntryInfo {
  const timestamp = Date.now();
  return {
    id: `${childSessionId}${MODEL_SELECTION_ENTRY_SUFFIX}`,
    sessionID: childSessionId,
    type: SESSION_ENTRY_MODEL_SELECTION,
    touchSession: false,
    time: { created: timestamp, updated: timestamp },
    data: modelSelection ? cloneModelSelection(modelSelection) : null,
  };
}

/**
 * Fork 的模型组状态条目（docs/specs/model-group.md）：组意图（含名快照）与抽选种子
 * 原样拷贝，不得拿子会话 ID 替换种子，也不得只拷钉死而丢掉组意图（胶囊会变成具体模型）。
 * 钉死选择本身在 buildModelSelectionEntry 的既有条目里随包复制。
 */
function buildModelGroupStateEntry(
  childSessionId: SessionId,
  state: SessionModelGroupState,
): SessionEntryInfo {
  const timestamp = Date.now();
  return {
    id: `${childSessionId}:runtime-model-group`,
    sessionID: childSessionId,
    type: SESSION_ENTRY_MODEL_GROUP,
    touchSession: false,
    time: { created: timestamp, updated: timestamp },
    data: state,
  };
}

/** stable/compact-edit fork 一次性预分配的完整 child-local 身份。 */
interface ForkIdentityMap {
  parentSessionId: SessionId;
  childSessionId: SessionId;
  messageIds: Map<MessageId, MessageId>;
  partIds: Map<PartId, PartId>;
  turnIds: Map<string, string>;
  productTurnIds: Map<string, string>;
  targetIds: Map<string, string>;
  verifierEntryIds: Map<string, string>;
  verificationIds: Map<string, string>;
  toolCallIds: Map<string, string>;
  notice: {
    hiddenMessageId: MessageId;
    hiddenPartId: PartId;
    messageId: MessageId;
    partId: PartId;
    turnId: TurnId;
    productTurnId: string;
  };
}

function buildForkedSessionInput(
  runtime: AgentRuntimeInternal,
  parentSession: SessionInfo,
  forkedSessionId: SessionId,
  kind: "fork" | "selection_side_chat" = "fork",
): CreateSessionInput {
  const now = Date.now();
  return {
    id: forkedSessionId,
    projectID: parentSession.projectID,
    workspaceID: parentSession.workspaceID,
    parentID: runtime.sessionId,
    traceID: runtime.rootTraceContext.traceId,
    taskType: kind,
    slug: `${slugify(parentSession.slug)}-${kind}-${now.toString(36)}`.slice(0, 120),
    directory: parentSession.directory,
    path: parentSession.path,
    title:
      kind === "selection_side_chat" ? "Selection side chat" : `Fork of ${parentSession.title}`,
    titleSource: "generated",
    version: parentSession.version,
    permission: parentSession.permission,
    time: {
      created: now,
      updated: now,
    },
  };
}

function collectForkGoalSnapshots(
  messages: readonly MessageWithParts[],
  boundary: StableConversationForkGoalBoundary,
): SessionGoal[] {
  const byId = new Map<string, SessionGoal>();
  for (const message of messages) {
    const goalBoundary = message.info.anchor?.goalBoundary;
    if (goalBoundary?.kind === "snapshot") {
      byId.set(goalBoundary.target.targetID, goalBoundary.target);
    }
  }
  if (boundary.kind === "snapshot") byId.set(boundary.target.targetID, boundary.target);
  return [...byId.values()];
}

function collectVerifierEntryIds(
  messages: readonly MessageWithParts[],
  boundary: StableConversationForkGoalBoundary,
): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    const goalBoundary = message.info.anchor?.goalBoundary;
    if (goalBoundary?.kind === "snapshot") {
      for (const id of goalBoundary.verificationEntryIds) ids.add(id);
    }
  }
  if (boundary.kind === "snapshot") {
    for (const id of boundary.verificationEntryIds) ids.add(id);
  }
  return ids;
}

/**
 * Fork 身份收集器：主分支流水线按页喂入源消息，只保留身份映射与派生事实，禁止
 * 为建映射先攒完整源前缀（清单 #18）。检查点子代理等已持有完整历史的调用方继续用
 * `createForkIdentityMap` 的整包入口，两条路径共用同一收集与收尾逻辑。
 */
interface ForkIdentityCollector {
  /** 按页收录源消息的身份与派生事实；本页消息在收录后即可释放。 */
  collectPage(messages: readonly MessageWithParts[]): void;
  finish(options: {
    entries: readonly SessionEntryInfo[];
    goalSnapshots: readonly SessionGoal[];
  }): ForkIdentityMap;
}

function createForkIdentityCollector(options: {
  childSessionId: SessionId;
  parentSessionId: SessionId;
}): ForkIdentityCollector {
  const messageIds = new Map<MessageId, MessageId>();
  const partIds = new Map<PartId, PartId>();
  const turnIds = new Map<string, string>();
  const productTurnIds = new Map<string, string>();
  const targetIds = new Map<string, string>();
  const verifierEntryIds = new Map<string, string>();
  const verificationIds = new Map<string, string>();
  const toolCallIds = new Map<string, string>();
  const noticeHiddenMessageId = createMessageId();
  const notice = {
    hiddenMessageId: noticeHiddenMessageId,
    hiddenPartId: createPartId(),
    messageId: createMessageId(),
    partId: createPartId(),
    turnId: createTurnId(),
    productTurnId: String(noticeHiddenMessageId),
  };
  const addTurn = (id: unknown) => {
    if (typeof id === "string" && id && !turnIds.has(id)) {
      turnIds.set(id, String(createTurnId()));
    }
  };
  const addProductTurn = (id: unknown) => {
    if (typeof id !== "string" || !id || productTurnIds.has(id)) return;
    const messageId = messageIds.get(id as MessageId);
    productTurnIds.set(id, String(messageId ?? createTurnId()));
  };

  // productTurnId 默认映射到本消息新 ID，必须在本页消息 ID 先落图后再收录；
  // 与旧整包「先全图消息 ID、再全图派生身份」逐项等价，只是按页推进。
  const collectPage = (messages: readonly MessageWithParts[]): void => {
    for (const message of messages) {
      messageIds.set(message.info.id, createMessageId());
      for (const part of message.parts) {
        partIds.set(part.id, createPartId());
        if (part.type === "tool") {
          toolCallIds.set(part.callID, String(createToolCallId()));
          if (part.state.status === "completed") {
            for (const attachment of part.state.attachments ?? []) {
              partIds.set(attachment.id, createPartId());
            }
          }
        }
      }
    }
    for (const message of messages) {
      addTurn(message.info.anchor?.turnId);
      addProductTurn(message.info.anchor?.productTurnId);
      for (const part of message.parts) {
        if (part.type === "timeline") {
          addTurn(part.anchorTurnId);
          if (part.timelineType === "goal_verification") {
            if (!targetIds.has(part.targetId)) {
              targetIds.set(part.targetId, `fork_target_${randomUUID()}`);
            }
            if (!verificationIds.has(part.verificationId)) {
              verificationIds.set(part.verificationId, `fork_verify_${randomUUID()}`);
            }
          }
        }
        if (part.type === "compaction") addTurn(part.compactBoundary?.turnId);
      }
    }
  };
  const finish = (finishOptions: {
    entries: readonly SessionEntryInfo[];
    goalSnapshots: readonly SessionGoal[];
  }): ForkIdentityMap => {
    for (const goal of finishOptions.goalSnapshots) {
      if (!targetIds.has(goal.targetID)) {
        targetIds.set(goal.targetID, `fork_target_${randomUUID()}`);
      }
    }
    for (const entry of finishOptions.entries) {
      verifierEntryIds.set(entry.id, `fork_goal_verify_${randomUUID()}`);
      const payload = asRecord(asRecord(entry.data).payload);
      if (
        typeof payload.verificationId === "string" &&
        !verificationIds.has(payload.verificationId)
      ) {
        verificationIds.set(payload.verificationId, `fork_verify_${randomUUID()}`);
      }
      addTurn(payload.anchorTurnId);
    }
    return {
      parentSessionId: options.parentSessionId,
      childSessionId: options.childSessionId,
      messageIds,
      partIds,
      turnIds,
      productTurnIds,
      targetIds,
      verifierEntryIds,
      verificationIds,
      toolCallIds,
      notice,
    };
  };
  return { collectPage, finish };
}

/** 整包入口：检查点子代理等已持有完整历史的调用方继续用此口径（与旧逻辑等价）。 */
function createForkIdentityMap(options: {
  childSessionId: SessionId;
  entries: readonly SessionEntryInfo[];
  goalSnapshots: readonly SessionGoal[];
  messages: readonly MessageWithParts[];
  parentSessionId: SessionId;
}): ForkIdentityMap {
  const collector = createForkIdentityCollector({
    childSessionId: options.childSessionId,
    parentSessionId: options.parentSessionId,
  });
  collector.collectPage(options.messages);
  return collector.finish({
    entries: options.entries,
    goalSnapshots: options.goalSnapshots,
  });
}

function mapForkIdentity(map: ReadonlyMap<string, string>, id: string, field: string): string {
  const mapped = map.get(id);
  if (!mapped) throw stableForkError(`Stable fork cannot remap ${field}`, { id });
  return mapped;
}

function remapGoalForFork(goal: SessionGoal, identities: ForkIdentityMap): SessionGoal {
  return {
    ...goal,
    sessionID: identities.childSessionId,
    targetID: mapForkIdentity(identities.targetIds, goal.targetID, "goal target"),
    activeInputId: null,
    activeRunStartedAtMs: null,
    activeRunLastSeenAtMs: null,
  };
}

function cloneVerifierEntryForAtomicFork(
  entry: SessionEntryInfo,
  identities: ForkIdentityMap,
): { entry: SessionEntryInfo; payload: TargetCompletionVerificationPayload } {
  const data = asRecord(entry.data);
  const payload = asRecord(data.payload);
  if (typeof payload.targetId !== "string" || typeof payload.verificationId !== "string") {
    throw stableForkError("Stable fork verifier entry has invalid identity", { entryId: entry.id });
  }
  const clonedPayload: Record<string, unknown> = {
    ...payload,
    targetId: mapForkIdentity(identities.targetIds, payload.targetId, "verifier target"),
    verificationId: mapForkIdentity(
      identities.verificationIds,
      payload.verificationId,
      "verification id",
    ),
  };
  if (typeof payload.anchorAssistantMessageId === "string") {
    clonedPayload.anchorAssistantMessageId = mapForkIdentity(
      identities.messageIds,
      payload.anchorAssistantMessageId,
      "verifier assistant anchor",
    );
  }
  if (typeof payload.anchorTurnId === "string") {
    clonedPayload.anchorTurnId = mapForkIdentity(
      identities.turnIds,
      payload.anchorTurnId,
      "verifier turn anchor",
    );
  }
  const nextEntryId = mapForkIdentity(identities.verifierEntryIds, entry.id, "verifier entry");
  const nextPayload = clonedPayload as unknown as TargetCompletionVerificationPayload;
  return {
    entry: {
      ...entry,
      id: nextEntryId,
      sessionID: identities.childSessionId,
      data: {
        ...data,
        eventId: randomUUID(),
        payload: nextPayload,
        forkOrigin: {
          entryId: entry.id,
          eventId: data.eventId,
          verificationId: payload.verificationId,
        },
      },
    },
    payload: nextPayload,
  };
}

function buildAtomicForkNotice(
  runtime: AgentRuntimeInternal,
  options: {
    identities: ForkIdentityMap;
    modelSelection?: ModelSelection;
    executionState?: ExecutionState;
    sourceCommandId: string;
    targetMessageId: MessageId;
  },
): MessageWithParts[] {
  const created = Date.now();
  const {
    hiddenMessageId: hiddenId,
    hiddenPartId,
    messageId: noticeId,
    partId: noticePartId,
    turnId: noticeTurnId,
    productTurnId,
  } = options.identities.notice;
  const anchorMessageId = options.identities.messageIds.get(options.targetMessageId) ?? hiddenId;
  const anchor = {
    turnId: noticeTurnId,
    productTurnId,
    orderedMessageIds: [hiddenId, noticeId],
    boundaryMessageId: noticeId,
  };
  const forkOrigin = {
    parentSessionId: runtime.sessionId,
    targetMessageId: options.targetMessageId,
  };
  const runtimeSelection = runtime.getSessionModelSelection();
  const modelSelection = options.modelSelection ?? runtimeSelection;
  return [
    {
      info: {
        id: hiddenId,
        sessionID: options.identities.childSessionId,
        role: "user",
        time: { created },
        agent: runtime.config.agentName ?? "zcode-agent",
        modelSelection: modelSelection && cloneModelSelection(modelSelection),
        synthetic: true,
        source: "fork",
        visibility: "model-only",
        semantics: {
          origin: "system",
          kind: "fork_notice",
          uiVisibility: "hidden",
          providerVisibility: "visible",
          transcriptVisibility: "hidden",
        },
        anchor,
        metadata: { forkOrigin },
      },
      parts: [
        {
          id: hiddenPartId,
          sessionID: options.identities.childSessionId,
          messageID: hiddenId,
          type: "text",
          text: formatConversationForkNoticeBody(forkOrigin),
          synthetic: true,
          time: { start: created, end: created },
          // hydrate 只读 part metadata；独立 source 保留 fork 边界且不改变 checkpoint 的 MCS 行为。
          metadata: buildSyntheticUserNoticePartMetadata("fork", "model-only", {
            forkOrigin,
            runtimeMessage: systemReminderRuntimeMetadata("conversation_fork"),
          }),
        },
      ],
    },
    {
      info: {
        id: noticeId,
        sessionID: options.identities.childSessionId,
        role: "assistant",
        time: { created, completed: created },
        parentID: hiddenId,
        modelId: modelSelection && createModelId(modelSelection.modelId),
        providerId: modelSelection && createModelProviderId(modelSelection.providerId),
        ...(modelSelection?.options?.reasoningLevel
          ? { reasoningLevel: modelSelection.options.reasoningLevel }
          : {}),
        // 分支提示本身也属于新分支历史，必须与分支的持久化状态保持一致。
        ...(options.executionState ?? readRuntimeExecutionState(runtime)),
        agent: runtime.config.agentName ?? "zcode-agent",
        path: { cwd: runtime.workingDirectory, root: runtime.workspaceRoot },
        cost: 0,
        tokens: emptyTokenUsageInfo(),
        finish: "completed",
        semantics: {
          origin: "system",
          kind: "timeline_event",
          uiVisibility: "visible",
          providerVisibility: "hidden",
          transcriptVisibility: "visible",
        },
        anchor,
        metadata: { forkOrigin },
      },
      parts: [
        {
          id: noticePartId,
          sessionID: options.identities.childSessionId,
          messageID: noticeId,
          type: "timeline",
          timelineType: "session_fork",
          display: "separator",
          status: "completed",
          anchorMessageId,
          anchorTurnId: noticeTurnId,
          sourceCommandId: options.sourceCommandId,
          parentSessionId: runtime.sessionId,
          targetMessageId: options.targetMessageId,
          restoredFileCount: 0,
          time: { start: created, end: created },
        },
      ],
    },
  ];
}

const SELECTION_SIDE_CHAT_BOUNDARY = [
  "The preceding conversation was inherited from the parent task for reference only.",
  "Do not continue the parent's active work automatically; answer only new questions sent in this side chat.",
  "Modify the workspace only when the user explicitly asks you to do so in this side chat.",
].join(" ");

function buildSelectionSideChatBoundary(
  runtime: AgentRuntimeInternal,
  childSessionId: SessionId,
  modelSelection: ModelSelection | undefined,
): MessageWithParts {
  const created = Date.now();
  const messageId = createMessageId();
  const turnId = createTurnId();
  return {
    info: {
      id: messageId,
      sessionID: childSessionId,
      role: "user",
      time: { created },
      agent: runtime.config.agentName ?? "zcode-agent",
      modelSelection: modelSelection && cloneModelSelection(modelSelection),
      synthetic: true,
      source: "selection_side_chat",
      visibility: "model-only",
      semantics: {
        origin: "system",
        kind: "system_reminder",
        source: "selection_side_chat",
        uiVisibility: "hidden",
        providerVisibility: "visible",
        transcriptVisibility: "hidden",
      },
      anchor: {
        turnId,
        productTurnId: String(messageId),
        orderedMessageIds: [messageId],
        boundaryMessageId: messageId,
        origin: "synthetic",
      },
    },
    parts: [
      {
        id: createPartId(),
        sessionID: childSessionId,
        messageID: messageId,
        type: "text",
        text: SELECTION_SIDE_CHAT_BOUNDARY,
        synthetic: true,
        time: { start: created, end: created },
        // hydrate 读取 part metadata；只写 info.source 会退化为普通 user 文本。
        metadata: buildSyntheticUserNoticePartMetadata(
          "selection_side_chat",
          "model-only",
          undefined,
        ),
      },
    ],
  };
}

function withoutSelectionSideChatGoalBoundary(message: MessageWithParts): MessageWithParts {
  const anchor = message.info.anchor;
  if (!anchor?.goalBoundary) return message;
  const anchorWithoutGoalBoundary = { ...anchor };
  delete anchorWithoutGoalBoundary.goalBoundary;
  return {
    ...message,
    info: {
      ...message.info,
      anchor: anchorWithoutGoalBoundary,
    },
  };
}

async function buildSubagentForkCopies(
  runtime: AgentRuntimeInternal,
  input: {
    parentSessionId: string;
    forkedParentSessionId: string;
    boundaryMessageId: string;
    traceContext: TraceContext;
  },
): Promise<NonNullable<ForkCommitBundle["subagentForks"]>> {
  const store = runtime.sessionStore;
  if (!store?.resolveSubagentForkCheckpointGraph) {
    // 没有持久化检查点意味着无法证明 child 历史边界；查询身份若存在则显式拒绝。
    const identities = (await store?.listSessions?.({ includeArchived: true })) ?? [];
    const sessionsById = new Map(identities.map((session) => [String(session.id), session]));
    if (
      identities.some(
        (session) =>
          String(session.parentID) === input.parentSessionId &&
          session.taskType === "subagent_child",
      ) ||
      identities.some((session) => {
        if (session.taskType !== "subagent_child" || !session.parentID) return false;
        return (
          String(sessionsById.get(String(session.parentID))?.parentID ?? "") ===
          input.parentSessionId
        );
      })
    ) {
      throw stableForkError("Cannot fork subagents without a proven immutable history checkpoint");
    }
    return [];
  }
  let graph;
  try {
    graph = await store.resolveSubagentForkCheckpointGraph({
      parentSessionId: input.parentSessionId,
      boundaryMessageId: input.boundaryMessageId,
    });
  } catch (error) {
    throw stableForkError(
      `Cannot prove subagent history at Fork boundary ${input.boundaryMessageId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const nodesByParent = new Map<string, typeof graph.children>();
  for (const node of graph.children) {
    const current = nodesByParent.get(node.checkpoint.parentSessionId) ?? [];
    current.push(node);
    nodesByParent.set(node.checkpoint.parentSessionId, current);
  }
  const seen = new Set<string>();
  const cloneNode = async (
    node: (typeof graph.children)[number],
    newParentSessionId: string,
  ): Promise<NonNullable<ForkCommitBundle["subagentForks"]>[number]> => {
    const source = node.checkpoint;
    if (seen.has(source.childSessionId)) {
      throw stableForkError(`Subagent checkpoint graph contains a cycle at ${source.agentId}`);
    }
    seen.add(source.childSessionId);
    const childSessionId = createSessionId();
    const agentId = `agent_${randomUUID()}`;
    // 失败必须整体拒绝：在 commitForkBundle 之前抛错，错误保留具体原因并标明子代理。
    const wrapSubagentForkError = (error: unknown): Error =>
      stableForkError(
        `Cannot fork subagent ${source.agentId}: ${error instanceof Error ? error.message : String(error)}`,
        { agentId: source.agentId, childSessionId: String(childSessionId) },
        error instanceof Error ? error : undefined,
      );
    let history: MessageWithParts[];
    let clonedEntries: SessionEntryInfo[];
    try {
      // 约束：子代理副本复用主会话 Fork 的身份预分配。history 中的 anchor、
      // timeline、compaction、已完成工具附件及历史 Goal 快照都必须 child-local，
      // strict 克隆失败即整体拒绝；不建立 child Goal 状态。
      const goalSnapshots = collectForkGoalSnapshots(source.history, { kind: "none" });
      const referencedVerifierEntryIds = collectVerifierEntryIds(source.history, {
        kind: "none",
      });
      const verifierEntries = source.entries.filter(
        (entry) =>
          entry.type === SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION &&
          referencedVerifierEntryIds.has(entry.id),
      );
      const identities = createForkIdentityMap({
        childSessionId,
        entries: verifierEntries,
        goalSnapshots,
        messages: source.history,
        parentSessionId: source.parentSessionId as SessionId,
      });
      history = source.history.map((message) => {
        const nextMessageId = identities.messageIds.get(message.info.id)!;
        return {
          info: cloneMessageForFork(message.info, {
            forkedSessionId: childSessionId,
            messageIdMap: identities.messageIds,
            nextMessageId,
            turnIdMap: identities.turnIds,
            productTurnIdMap: identities.productTurnIds,
            targetIdMap: identities.targetIds,
            verificationEntryIdMap: identities.verifierEntryIds,
            strictLocalReferences: true,
          }),
          parts: message.parts.map((part) =>
            clonePartForFork(part, {
              forkedSessionId: childSessionId,
              nextMessageId,
              nextPartId: identities.partIds.get(part.id),
              partIdMap: identities.partIds,
              messageIdMap: identities.messageIds,
              turnIdMap: identities.turnIds,
              targetIdMap: identities.targetIds,
              verificationIdMap: identities.verificationIds,
              toolCallIdMap: identities.toolCallIds,
              strictLocalReferences: true,
            }),
          ),
        };
      });
      clonedEntries = source.entries
        .filter((entry) => entry.type !== SESSION_ENTRY_CACHE_AFFINITY)
        .flatMap((entry): SessionEntryInfo[] => {
          if (entry.type === SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION) {
            // 只有被检查点历史引用的 verifier entry 属于可证明前缀；其余不复制，
            // 避免写入没有 child-local target/verification 的悬空引用。
            if (!referencedVerifierEntryIds.has(entry.id)) return [];
            return [cloneVerifierEntryForAtomicFork(entry, identities).entry];
          }
          return [
            {
              ...entry,
              id: `${childSessionId}:${entry.id}`,
              sessionID: childSessionId,
              data: remapForkEntryData(
                entry.data,
                identities.messageIds,
                identities.partIds,
                identities.toolCallIds,
              ),
            },
          ];
        });
    } catch (error) {
      throw wrapSubagentForkError(error);
    }
    const workspaceIdentity = runtime.config.workspaceIdentity ?? runtime.workspaceRoot;
    const childInput: CreateSessionInput = {
      id: childSessionId,
      projectID: createProjectIdForFork(runtime),
      workspaceID: workspaceIdentity as CreateSessionInput["workspaceID"],
      parentID: newParentSessionId as SessionId,
      taskType: "subagent_child",
      slug: slugify(String(childSessionId)),
      directory: runtime.workspaceRoot,
      path: runtime.workspaceRoot,
      title: `Fork of ${source.agentId}`,
      version: runtime.appVersion,
    };
    const checkpointAffinity = source.entries
      .filter((entry) => entry.type === SESSION_ENTRY_CACHE_AFFINITY)
      .map((entry) => parseSessionCacheAffinity(entry.data))
      .find(Boolean);
    const sourceAffinity =
      checkpointAffinity ?? (await readCacheAffinity(store, source.childSessionId as SessionId));
    const entries = [...clonedEntries];
    entries.push(
      cacheAffinityEntry(childSessionId, {
        cacheAffinityKey: sourceAffinity?.cacheAffinityKey ?? String(source.childSessionId),
        forkSourceSessionId: source.childSessionId as SessionId,
      }),
    );
    const nested = await Promise.all(
      (nodesByParent.get(source.childSessionId) ?? []).map((childNode) =>
        cloneNode(childNode, String(childSessionId)),
      ),
    );
    // aliases 表示此前任一分支历史中的 agentId；Fork 后统一指向这个新物理身份。
    const aliases = [...new Set([source.agentId, ...(source.aliases ?? [])])];
    return {
      sourceAgentId: source.agentId,
      sourceChildSessionId: source.childSessionId,
      sourceParentSessionId: source.parentSessionId,
      sourceCheckpointId: source.checkpointId,
      agentId,
      child: childInput,
      profile: source.profile,
      agentType: source.agentType,
      parentToolCallId: source.parentToolCallId,
      checkpointId: `fork-snapshot:${String(childSessionId)}`,
      boundaryMessageId: input.boundaryMessageId,
      history,
      entries,
      aliases,
      children: nested,
    };
  };
  return await Promise.all(
    (nodesByParent.get(input.parentSessionId) ?? []).map((node) =>
      cloneNode(node, input.forkedParentSessionId),
    ),
  );
}

function remapForkEntryData(
  value: unknown,
  messageIds: Map<string, MessageId>,
  partIds: Map<string, PartId>,
  toolCallIds: Map<string, string>,
): unknown {
  if (Array.isArray(value))
    return value.map((item) => remapForkEntryData(item, messageIds, partIds, toolCallIds));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => {
      if (typeof item === "string") {
        if (key.toLowerCase().includes("message") && messageIds.has(item))
          return [key, messageIds.get(item)];
        if (key.toLowerCase().includes("part") && partIds.has(item))
          return [key, partIds.get(item)];
        if ((key.toLowerCase().includes("toolcall") || key === "callID") && toolCallIds.has(item)) {
          return [key, toolCallIds.get(item)];
        }
      }
      return [key, remapForkEntryData(item, messageIds, partIds, toolCallIds)];
    }),
  );
}

function createProjectIdForFork(runtime: AgentRuntimeInternal): CreateSessionInput["projectID"] {
  const parent = runtime.sessionStore?.getSession;
  void parent;
  // Project identity is stable across a fork and inherited from the active workspace config.
  return projectIdFromDirectory(runtime.workspaceRoot);
}

/**
 * 原子分叉的源消息喂入面：调用方只冻结有序 ID 集（不解码正文），Core 流水线
 * 按页读源、逐条克隆并交给存储层暂存；`sourceMessages` 分支仅供已持有完整
 * 历史的检查点兼容调和，不作为生产主路径（清单 #18）。
 */
type AtomicForkMessageSource =
  | { kind: "ids"; reader: BoundedMessageReader; messageIds: readonly MessageId[] }
  | { kind: "messages"; messages: readonly MessageWithParts[] };

async function commitAtomicConversationFork(
  runtime: AgentRuntimeInternal,
  options: {
    commandFact?: ForkCommitBundle["commandFact"];
    modelSelection?: ModelSelection;
    forkedSessionId?: SessionId;
    goalBoundary: StableConversationForkGoalBoundary;
    initialInput?: ForkCommitBundle["initialInput"];
    messageSource: AtomicForkMessageSource;
    parentSession: SessionInfo;
    revisionAtDecision?: number;
    sourceCommandId: string;
    targetMessageId: MessageId;
    target?: StableConversationForkTarget;
    traceContext: TraceContext;
    kind?: "fork" | "selection_side_chat";
  },
): Promise<WorkspaceForkResult> {
  const store = runtime.sessionStore;
  if (!store?.commitForkBundle) {
    throw stableForkError("Stable fork requires commitForkBundle");
  }
  const childSessionId = options.forkedSessionId ?? createSessionId();
  const kind = options.kind ?? "fork";
  const sourceAffinity = await readCacheAffinity(store, runtime.sessionId);
  const childCacheAffinity = {
    cacheAffinityKey:
      kind === "selection_side_chat" ? String(childSessionId) : sourceAffinity.cacheAffinityKey,
    ...(kind === "fork" ? { forkSourceSessionId: runtime.sessionId } : {}),
  };
  const currentExecutionState = readRuntimeExecutionState(runtime);
  // 第一遍分页扫描：只收集身份映射与派生事实（执行状态、模型选择、Goal 快照、
  // verifier 引用、计划工具标识），页读完即释放，不保留完整源前缀或克隆结果。
  // 副屏不收集 Goal/verifier 派生面，与旧整包口径一致；其克隆阶段才剥离 anchor
  // 上的 goalBoundary（见第二遍），第一遍扫描不因此改变身份集合。
  const preparePage = (message: MessageWithParts): MessageWithParts =>
    kind === "selection_side_chat" ? withoutSelectionSideChatGoalBoundary(message) : message;
  const identityCollector = createForkIdentityCollector({
    childSessionId,
    parentSessionId: runtime.sessionId,
  });
  const goalSnapshotsById = new Map<string, SessionGoal>();
  const referencedEntryIds = new Set<string>();
  const planToolCallIds = new Set<string>();
  let historicalAssistantInfo: MessageWithParts["info"] | undefined;
  let historicalModelSelection = options.modelSelection
    ? cloneModelSelection(options.modelSelection)
    : undefined;
  let sourceMessageCount = 0;
  const collectDerivedPage = (page: readonly MessageWithParts[]): void => {
    identityCollector.collectPage(page);
    for (const message of page) {
      sourceMessageCount += 1;
      if (message.info.role === "assistant") historicalAssistantInfo = message.info;
      // 历史模型选择须取最后一条可解析候选，与旧整包倒序取首个等价；持续覆盖至扫描结束。
      const candidate = modelSelectionFromMessage(message);
      if (candidate) historicalModelSelection = candidate;
      const goalBoundary = message.info.anchor?.goalBoundary;
      if (goalBoundary?.kind === "snapshot") {
        goalSnapshotsById.set(goalBoundary.target.targetID, goalBoundary.target);
        for (const id of goalBoundary.verificationEntryIds) referencedEntryIds.add(id);
      }
      for (const part of message.parts) {
        if (part.type === "tool" && planToolCallIds.has(part.callID) === false) {
          if (collectForkPlanToolCallIds([[message]]).has(part.callID)) {
            planToolCallIds.add(part.callID);
          }
        }
      }
    }
  };
  const feedSourcePages = async (
    feed: (page: readonly MessageWithParts[]) => Promise<void> | void,
  ): Promise<void> => {
    if (options.messageSource.kind === "ids") {
      await feedMessagesByIdsBounded(
        options.messageSource.reader,
        options.messageSource.messageIds,
        async (page) => {
          await feed(page);
        },
      );
      return;
    }
    const pageSize = 32;
    const all = options.messageSource.messages;
    for (let offset = 0; offset < all.length; offset += pageSize) {
      await feed(all.slice(offset, offset + pageSize));
    }
  };
  await feedSourcePages(collectDerivedPage);
  if (options.goalBoundary.kind === "snapshot") {
    goalSnapshotsById.set(options.goalBoundary.target.targetID, options.goalBoundary.target);
    for (const id of options.goalBoundary.verificationEntryIds) referencedEntryIds.add(id);
  }
  // 保留原 stable fork 的历史权限选择，不能让新增 entry 把它覆盖成父任务当前权限。
  // stable fork 的 planExecuteMode 同样只认历史：父会话当前处于 Plan 时，不能把
  // 父当前来源冒充历史来源；没有历史 assistant 或历史无目标时一律 yolo。
  const executionState =
    kind === "selection_side_chat"
      ? currentExecutionState
      : historicalAssistantInfo?.role === "assistant"
        ? resolveExecutionState(historicalAssistantInfo)
        : resolveExecutionState({ mode: currentExecutionState.mode });
  // 模型选择：显式优先；否则取历史最后一条可解析选择（与旧倒序找首个等价），
  // 历史缺失时回落运行时当前选择，推理等级口径与原整包逻辑一致。
  const modelSelection = ((): ModelSelection | undefined => {
    if (options.modelSelection) return cloneModelSelection(options.modelSelection);
    const runtimeSelection = runtime.getSessionModelSelection();
    const identity = historicalModelSelection ?? runtimeSelection;
    if (!identity) return undefined;
    const reasoningLevel =
      historicalModelSelection?.options?.reasoningLevel ??
      runtimeSelection?.options?.reasoningLevel;
    return {
      modelId: identity.modelId,
      providerId: identity.providerId,
      ...(reasoningLevel !== undefined ? { options: { reasoningLevel } } : {}),
    };
  })();
  const effectiveReferencedEntryIds =
    kind === "selection_side_chat" ? new Set<string>() : referencedEntryIds;
  const allEntries = effectiveReferencedEntryIds.size
    ? await store.sessionEntries?.({
        sessionID: runtime.sessionId,
        type: SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION,
      })
    : [];
  if (effectiveReferencedEntryIds.size && !allEntries) {
    throw stableForkError("Stable fork verifier boundary cannot be loaded");
  }
  const entryById = new Map((allEntries ?? []).map((entry) => [entry.id, entry]));
  const entries = [...effectiveReferencedEntryIds].map((id) => {
    const entry = entryById.get(id);
    if (!entry) {
      throw stableForkError("Stable fork verifier boundary references missing entries", {
        verificationEntryId: id,
      });
    }
    return entry;
  });
  const goalSnapshots = kind === "selection_side_chat" ? [] : [...goalSnapshotsById.values()];
  const identities = identityCollector.finish({ entries, goalSnapshots });
  const subagentForks =
    kind === "fork"
      ? await buildSubagentForkCopies(runtime, {
          parentSessionId: String(runtime.sessionId),
          forkedParentSessionId: String(childSessionId),
          boundaryMessageId: String(options.targetMessageId),
          traceContext: options.traceContext,
        })
      : [];
  // checkpoint / 已撤销条目随包继承（spec/message-history-edit.md 规则 31-36）；
  // 副屏在 buildInheritedWorkspaceEntries 内返回空数组。
  const inheritedWorkspaceEntries = await buildInheritedWorkspaceEntries(runtime, {
    childSessionId,
    identities,
    kind,
    traceContext: options.traceContext,
  });
  // 第二遍分页扫描：逐条克隆并作为异步源交给存储层暂存；克隆仍走同一严格引用
  // 校验，被拒即整图不发布。存储层边拉边按既有行数/字节预算分批写，Core 不攒
  // 完整克隆数组（清单 #18）。
  const cloneForkMessage = (message: MessageWithParts): MessageWithParts => {
    const prepared = preparePage(message);
    const nextMessageId = identities.messageIds.get(prepared.info.id)!;
    const cloned: MessageWithParts = {
      info: cloneMessageForFork(prepared.info, {
        forkedSessionId: childSessionId,
        messageIdMap: identities.messageIds,
        nextMessageId,
        turnIdMap: identities.turnIds,
        productTurnIdMap: identities.productTurnIds,
        targetIdMap: identities.targetIds,
        verificationEntryIdMap: identities.verifierEntryIds,
        strictLocalReferences: true,
      }),
      parts: prepared.parts.map((part) =>
        clonePartForFork(part, {
          forkedSessionId: childSessionId,
          nextMessageId,
          nextPartId: identities.partIds.get(part.id),
          partIdMap: identities.partIds,
          messageIdMap: identities.messageIds,
          turnIdMap: identities.turnIds,
          targetIdMap: identities.targetIds,
          verificationIdMap: identities.verificationIds,
          toolCallIdMap: identities.toolCallIds,
          strictLocalReferences: true,
        }),
      ),
    };
    if (kind !== "selection_side_chat") return cloned;
    // 副屏继承历史仅供模型参考；UI 从空白副屏开始，避免把它误认成普通 fork。
    return {
      ...cloned,
      info: {
        ...cloned.info,
        // visibility 不是 assistant 联合成员的声明字段，但旧整包路径一直写该字段；
        // 存储层按 info 原样落盘，保持逐字段一致，只在类型层放行。
        visibility: "model-only",
        semantics: {
          origin: cloned.info.semantics?.origin ?? "migration",
          kind: cloned.info.semantics?.kind ?? "system_reminder",
          ...(cloned.info.semantics?.source ? { source: cloned.info.semantics.source } : {}),
          uiVisibility: "hidden" as const,
          providerVisibility: "visible" as const,
          transcriptVisibility: "hidden" as const,
        },
      } as MessageWithParts["info"],
    };
  };
  const trailingMessages: MessageWithParts[] =
    kind === "selection_side_chat"
      ? []
      : buildAtomicForkNotice(runtime, {
          identities,
          modelSelection,
          executionState,
          sourceCommandId: options.sourceCommandId,
          targetMessageId: options.targetMessageId,
        });
  const messagesSource: AsyncIterable<MessageWithParts> = (async function* () {
    // 页级异步生成器：一页读入、逐条克隆产出、页产出完即释放；生成器推进与存储层
    // 拉取同步，任一页读取/克隆失败都中止产出且不追加尾消息。
    const clonePages = (async function* (): AsyncIterable<MessageWithParts> {
      if (options.messageSource.kind === "ids") {
        const reader = options.messageSource.reader;
        const ids = options.messageSource.messageIds;
        const pageSize = 32;
        for (let offset = 0; offset < ids.length; offset += pageSize) {
          const slice = ids.slice(offset, offset + pageSize);
          const page = await reader.messagesPage({
            sessionID: reader.sessionID,
            messageIds: slice,
            limit: slice.length,
          });
          for (const message of page) yield cloneForkMessage(message);
          if (page.length < slice.length) break;
        }
        return;
      }
      const pageSize = 32;
      const all = options.messageSource.messages;
      for (let offset = 0; offset < all.length; offset += pageSize) {
        for (const message of all.slice(offset, offset + pageSize)) {
          yield cloneForkMessage(message);
        }
      }
    })();
    yield* clonePages;
    for (const trailing of trailingMessages) yield trailing;
    if (kind === "selection_side_chat") {
      yield buildSelectionSideChatBoundary(runtime, childSessionId, modelSelection);
    }
  })();
  const clonedEntries = entries.map((entry) => cloneVerifierEntryForAtomicFork(entry, identities));
  const modelSelectionEntry = buildModelSelectionEntry(childSessionId, modelSelection);
  // 组意图 + 种子只随真实 fork 复制（docs/specs/model-group.md）：种子原样带走，
  // 不得换成子会话 ID；副屏是显式新建的辅助对话，不继承组身份。
  const parentModelGroupState = kind === "fork" ? runtime.getSessionModelGroupState?.() : undefined;
  const modelGroupStateEntry =
    parentModelGroupState?.intent || parentModelGroupState?.pickSeed
      ? buildModelGroupStateEntry(childSessionId, parentModelGroupState)
      : undefined;
  // 尾消息（fork notice 或副屏边界）已在 messagesSource 末尾产出，此处不再重复追加。
  const commandFact = options.commandFact ?? {
    parentSessionId: String(runtime.sessionId),
    sourceCommandId: options.sourceCommandId,
    ack: {
      commandId: options.sourceCommandId,
      status: "accepted" as const,
      revisionAtDecision: options.revisionAtDecision ?? 0,
      result: {
        type: kind === "selection_side_chat" ? "createSelectionSideSession" : "forkAssistant",
        sessionId: String(childSessionId),
      },
    },
    metadata: {
      forkOrigin: {
        parentSessionId: String(runtime.sessionId),
        targetMessageId: String(options.targetMessageId),
      },
      ...(options.target ? { forkTarget: options.target } : {}),
    },
  };
  const goal =
    kind !== "selection_side_chat" && options.goalBoundary.kind === "snapshot"
      ? {
          source: remapGoalForFork(options.goalBoundary.target, identities),
          status: options.goalBoundary.target.status,
        }
      : undefined;
  const copiedPlans =
    kind === "fork" && runtime.fileSystemPort
      ? await copySessionPlanFilesForToolCallIds({
          fileSystemPort: runtime.fileSystemPort,
          reachableToolCallIds: planToolCallIds,
          parentSessionId: runtime.sessionId,
          childSessionId,
          toolCallIdMap: identities.toolCallIds,
          traceContext: options.traceContext,
          workspaceRoot: runtime.workspaceRoot,
        })
      : { copied: [], paths: [] };
  let committedChild: SessionInfo;
  try {
    committedChild = await store.commitForkBundle({
      child: buildForkedSessionInput(runtime, options.parentSession, childSessionId, kind),
      messagesSource,
      copySources: {
        messages: Object.fromEntries(
          [...identities.messageIds].map(([source, target]) => [target, source]),
        ),
        parts: Object.fromEntries(
          [...identities.partIds].map(([source, target]) => [target, source]),
        ),
      },
      // 选型 entry 与 child/message/verifier 同事务提交；否则 child 首次注册能读到
      // 运行态，冷恢复却会回到 workspace 默认 thought。entry 的磁盘包装由 adapter 负责。
      // Plan 必须与权限一并进入原子的 child bundle，不能只复制创建时的旧 permission。
      entries: [
        ...clonedEntries.map((item) => item.entry),
        modelSelectionEntry,
        ...(modelGroupStateEntry ? [modelGroupStateEntry] : []),
        buildExecutionStateEntry(childSessionId, executionState),
        cacheAffinityEntry(childSessionId, childCacheAffinity),
        // 继承条目与消息/verifier 同事务提交：条目一进子会话，resume 灌回后
        // 冷投影与 preview/apply 自然生效（spec 规则 31）。
        ...inheritedWorkspaceEntries,
      ],
      ...(goal ? { goal } : {}),
      ...(options.initialInput ? { initialInput: options.initialInput } : {}),
      ...(subagentForks.length ? { subagentForks } : {}),
      commandFact,
    });
  } catch (error) {
    if (runtime.fileSystemPort && copiedPlans.paths.length > 0) {
      const cleanup = await removeSessionPlanFilesForFork({
        fileSystemPort: runtime.fileSystemPort,
        paths: copiedPlans.paths,
        traceContext: options.traceContext,
      });
      if (cleanup.failedPaths.length > 0) {
        runtime.logger?.warn("Fork plan copy cleanup failed after database commit failure", {
          ...traceContextToLogContext(options.traceContext),
          childSessionId,
          error: error instanceof Error ? error.message : String(error),
          event: "session.fork.plan_cleanup.failed",
          failedPaths: cleanup.failedPaths,
          module: "core.runtime",
          parentSessionId: runtime.sessionId,
        });
      }
    }
    throw error;
  }
  const forkedSessionId = committedChild.id;
  if (kind !== "selection_side_chat") {
    const forkedEvent = runtime.createEvent(
      SessionEventType.SessionForked,
      {
        originalSessionId: runtime.sessionId,
        forkedSessionId,
        forkPoint: sourceMessageCount,
        targetMessageId: options.targetMessageId,
        restoredFileCount: copiedPlans.copied.length,
        strategy: RewindStrategy.ForkRequired,
      },
      options.traceContext,
    );
    try {
      await runtime.appendEvent(forkedEvent, options.traceContext);
    } catch (error) {
      runtime.logger?.warn("Parent fork event append failed after durable fork commit", {
        ...traceContextToLogContext(options.traceContext),
        error: error instanceof Error ? error.message : String(error),
        event: "session.fork.parent_event.failed_after_commit",
        forkedSessionId,
        module: "core.runtime",
        parentSessionId: runtime.sessionId,
      });
    }
  }
  return {
    copiedMessageCount: sourceMessageCount,
    forkedSessionId,
    parentSessionId: runtime.sessionId,
    targetMessageId: options.targetMessageId,
    restoredFiles: [],
    response:
      kind === "selection_side_chat"
        ? `Created selection side chat ${forkedSessionId}.`
        : `Forked session ${forkedSessionId} from message ${options.targetMessageId}: copied ${sourceMessageCount} messages.`,
  };
}

/**
 * 副屏创建使用父 active transcript 的稳定落盘边界。正在生成时只保留已提交的本轮
 * real-user input，排除其后的 assistant/tool 增量；goal、queue 与阻塞运行态不复制。
 */
export async function createSelectionSideConversation(
  this: AgentRuntimeInternal,
  options: SelectionSideChatCreateOptions,
): Promise<WorkspaceForkResult> {
  if (!options.sourceCommandId.trim()) {
    throw stableForkError("Selection side chat sourceCommandId must not be empty");
  }
  if (!this.sessionStore?.commitForkBundle) {
    throw stableForkError("Selection side chat requires commitForkBundle");
  }
  const parentSession = await this.sessionStore.getSession(this.sessionId);
  if (!parentSession) throw stableForkError(`Session not found: ${this.sessionId}`);
  // 超大会话治理（清单 #18）：id 集定活动分支后只分块读目标前缀，
  // 不再整包读父会话再切片（有序 id 集本身不解码正文）。
  const reader = requireBoundedMessageReader(
    this.sessionStore,
    this.sessionId,
    "Selection side chat",
  );
  const orderedIds = (await reader.orderedMessageIds({
    sessionID: this.sessionId,
  })) as MessageId[];
  const branchIds = activeBranchIdsFromOrdered(
    orderedIds,
    branchOptionsFromRevert(parentSession.revert),
  );
  const historyIds = await resolveSelectionSideChatHistoryIdsBounded(
    reader,
    branchIds,
    this.activeTurn?.turnId,
  );
  const targetMessageId = historyIds.at(-1) ?? createMessageId();
  return await commitAtomicConversationFork(this, {
    modelSelection: options.modelSelection,
    goalBoundary: { kind: "none" },
    kind: "selection_side_chat",
    messageSource: { kind: "ids", reader, messageIds: historyIds },
    parentSession,
    revisionAtDecision: options.revisionAtDecision,
    sourceCommandId: options.sourceCommandId,
    targetMessageId,
    traceContext: options.traceContext ?? this.rootTraceContext,
  });
}

/**
 * 副屏截断点解析（清单 #18）：无 activeTurn 直接用全分支 ID 集；有 activeTurn 时
 * 正序分块读已读页的 anchor 定截断索引，只返回截断 ID 集，已读页不保留。
 */
async function resolveSelectionSideChatHistoryIdsBounded(
  reader: BoundedMessageReader,
  branchIds: readonly MessageId[],
  activeTurnId?: TurnId,
): Promise<MessageId[]> {
  if (!activeTurnId) return [...branchIds];
  let scannedCount = 0;
  let keepUntilIndex = -1;
  let activeTurnStartIndex = -1;
  const pageSize = 32;
  for (let offset = 0; offset < branchIds.length; offset += pageSize) {
    const slice = branchIds.slice(offset, offset + pageSize);
    const page = await reader.messagesPage({
      sessionID: reader.sessionID,
      messageIds: slice,
      limit: slice.length,
    });
    for (const message of page) {
      const globalIndex = scannedCount;
      scannedCount += 1;
      if (
        keepUntilIndex < 0 &&
        message.info.role === "user" &&
        message.info.anchor?.turnId === activeTurnId &&
        message.info.anchor.origin === "realUser"
      ) {
        keepUntilIndex = globalIndex;
      }
      if (activeTurnStartIndex < 0 && message.info.anchor?.turnId === activeTurnId) {
        activeTurnStartIndex = globalIndex;
      }
    }
    if (page.length < slice.length) break;
    if (keepUntilIndex >= 0) break;
  }
  if (keepUntilIndex >= 0) return branchIds.slice(0, keepUntilIndex + 1);
  if (activeTurnStartIndex >= 0) return branchIds.slice(0, activeTurnStartIndex);
  return [...branchIds];
}

export async function createForkedSession(
  runtime: AgentRuntimeInternal,
  options: {
    parentSession: SessionInfo;
    forkedSessionId?: SessionId;
    stableForkMetadata?: StableConversationForkChildMetadata;
  },
): Promise<SessionId> {
  if (!runtime.sessionStore) {
    throw createCoreError(CoreErrorType.ConfigurationError, "Fork requires a session adapter.", {
      context: {
        hasSessionStore: false,
      },
      recoverable: true,
    });
  }

  if (options.stableForkMetadata) {
    throw stableForkError("Fork metadata must be committed with the complete fork bundle", {
      forkedSessionId: options.forkedSessionId,
      sourceCommandId: options.stableForkMetadata.sourceCommandId,
    });
  }
  if (!runtime.sessionStore.saveSessionEntry) {
    throw stableForkError("Legacy fork requires cache affinity persistence");
  }
  const forkedSessionId = options.forkedSessionId ?? createSessionId();
  const input = buildForkedSessionInput(runtime, options.parentSession, forkedSessionId);
  const affinity = await readCacheAffinity(runtime.sessionStore, runtime.sessionId);
  await runtime.sessionStore.createSession(input);
  await runtime.sessionStore.saveSessionEntry(
    buildExecutionStateEntry(forkedSessionId, readRuntimeExecutionState(runtime)),
  );
  await runtime.sessionStore.saveSessionEntry(
    cacheAffinityEntry(forkedSessionId, {
      cacheAffinityKey: affinity.cacheAffinityKey,
      forkSourceSessionId: runtime.sessionId,
    }),
  );
  return forkedSessionId;
}

/** legacy workspace/checkpoint fork；V4 stable 与 compact-edit 禁止调用。 */
export async function forkConversationFromMessage(
  this: AgentRuntimeInternal,
  options: {
    forkedSessionId?: SessionId;
    targetMessageId: MessageId;
    traceContext: TraceContext;
    beforeTarget?: true;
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

  // 超大会话治理（清单 #18）：先在 id 集上以分支选择定 fork 源与目标序位，
  // 只分块读 fork 历史段；compact 父用户补回改为点读单行，不再整包读父会话。
  // fork 会在编辑重发和压缩后发生，复制源必须是 UI transcript 语义（分支集
  // 口径即 selectActiveConversationBranch，与整包 forkSource 同口径）。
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
    throw stableForkError(
      `Fork target message not found in session store: ${options.targetMessageId}`,
      { messageId: options.targetMessageId },
    );
  }

  const legacyForkHistoryEndIndex = await resolveForkHistoryEndIndexBounded(
    reader,
    branchIds,
    targetIndex,
    true,
  );
  const forkHistoryMessages = options.beforeTarget
    ? await readConversationHistoryBeforeInputBounded(reader, branchIds, options.targetMessageId)
    : await buildForkHistoryMessagesBounded(
        reader,
        branchIds,
        orderedIds,
        targetIndex,
        legacyForkHistoryEndIndex,
      );

  if (!this.sessionStore.saveSessionEntry) {
    throw stableForkError("Legacy fork requires cache affinity persistence");
  }
  const forkedSessionId = await createForkedSession(this, {
    forkedSessionId: options.forkedSessionId,
    parentSession,
  });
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
  // 纯对话 fork 没有 workspace checkpoint，但 UI 仍需要一条结构化 fork notice 渲染分割线。
  // 之前只复制历史消息，导致 forked session 首屏看不到来源边界。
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
      restoredFileCount: 0,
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
    text: formatConversationForkNoticeBody({
      parentSessionId: this.sessionId,
      targetMessageId: options.targetMessageId,
    }),
    metadata: {
      forkContext: {
        kind: "session_fork",
        parentSessionId: this.sessionId,
        targetMessageId: options.targetMessageId,
        restoredFileCount: 0,
      },
    },
    traceContext: options.traceContext,
  });
  this.logger?.debug("Conversation fork notice persisted", {
    ...traceContextToLogContext(options.traceContext),
    event: "session.fork.notice.persisted",
    forkedSessionId,
    module: "core.runtime",
    parentSessionId: this.sessionId,
    status: "completed",
    targetMessageId: options.targetMessageId,
  });

  const forkedEvent = this.createEvent(
    SessionEventType.SessionForked,
    {
      originalSessionId: this.sessionId,
      forkedSessionId,
      forkPoint: legacyForkHistoryEndIndex,
      targetMessageId: options.targetMessageId,
      restoredFileCount: 0,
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
    restoredFiles: [],
    response: `Forked session ${forkedSessionId} from message ${options.targetMessageId}: copied ${copiedMessageCount} messages.`,
  };
}

/** V4 running stable fork 公共入口：纯 transcript copy，不读取/恢复 workspace checkpoint。 */
export async function forkStableConversationAtMessage(
  this: AgentRuntimeInternal,
  options: StableConversationForkOptions,
): Promise<WorkspaceForkResult> {
  if (!options.sourceCommandId.trim()) {
    throw stableForkError("Stable fork sourceCommandId must not be empty");
  }
  if (!this.sessionStore?.commitForkBundle) {
    throw stableForkError("Stable fork requires commitForkBundle");
  }
  const parentSession = await this.sessionStore.getSession(this.sessionId);
  if (!parentSession) throw stableForkError(`Session not found: ${this.sessionId}`);
  // 超大会话治理（清单 #18）：segment 连续性先在 id 集上核验，命中后只分块读
  // 目标前缀，不再整包读父会话；boundary 终态校验读 boundary 单行。
  const reader = requireBoundedMessageReader(this.sessionStore, this.sessionId, "Stable fork");
  const orderedIds = (await reader.orderedMessageIds({
    sessionID: this.sessionId,
  })) as MessageId[];
  const branchIds = activeBranchIdsFromOrdered(
    orderedIds,
    branchOptionsFromRevert(parentSession.revert),
  );
  const historyIds = await resolveStableForkHistoryIdsBounded(reader, branchIds, options.target);
  return await commitAtomicConversationFork(this, {
    modelSelection: options.modelSelection,
    forkedSessionId: options.forkedSessionId,
    goalBoundary: options.goalBoundary,
    messageSource: { kind: "ids", reader, messageIds: historyIds },
    parentSession,
    revisionAtDecision: options.revisionAtDecision,
    sourceCommandId: options.sourceCommandId,
    target: options.target,
    targetMessageId: options.target.boundaryMessageId as MessageId,
    traceContext: options.traceContext ?? this.rootTraceContext,
  });
}

/** compact-covered edit：复制目标真实用户输入之前的 active conversation prefix。 */
export async function forkConversationBeforeMessage(
  this: AgentRuntimeInternal,
  options: ConversationBeforeInputForkOptions,
): Promise<WorkspaceForkResult> {
  if (!this.sessionStore?.commitForkBundle) {
    throw stableForkError("Fork requires a session adapter");
  }
  const parentSession = await this.sessionStore.getSession(this.sessionId);
  if (!parentSession) throw stableForkError(`Session not found: ${this.sessionId}`);
  // 超大会话治理（清单 #18）：id 集定序位后只分块读目标 user 之前的前缀。
  const reader = requireBoundedMessageReader(this.sessionStore, this.sessionId, "Fork");
  const orderedIds = (await reader.orderedMessageIds({
    sessionID: this.sessionId,
  })) as MessageId[];
  const branchIds = activeBranchIdsFromOrdered(
    orderedIds,
    branchOptionsFromRevert(parentSession.revert),
  );
  const prefixIds = await resolveConversationHistoryIdsBeforeInputBounded(
    reader,
    branchIds,
    options.targetMessageId,
  );
  return await commitAtomicConversationFork(this, {
    commandFact: options.commandFact,
    modelSelection: options.modelSelection,
    forkedSessionId: options.forkedSessionId,
    goalBoundary: options.goalBoundary,
    initialInput: options.initialInput,
    messageSource: { kind: "ids", reader, messageIds: prefixIds },
    parentSession,
    sourceCommandId: options.sourceCommandId,
    targetMessageId: options.targetMessageId,
    traceContext: options.traceContext ?? this.rootTraceContext,
  });
}

/**
 * 分块读端点展开（清单 #18）：expandAssistantTurn 只依赖目标行 parentID 与
 * 后继同 parent assistant 行；按需正序续读尾页，不整包读。
 */
async function resolveForkHistoryEndIndexBounded(
  reader: BoundedMessageReader,
  branchIds: readonly MessageId[],
  targetIndex: number,
  expandAssistantTurn: boolean,
): Promise<number> {
  if (!expandAssistantTurn) return targetIndex + 1;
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

/**
 * before-input 分块读（清单 #18）：序位在 id 集上定，目标行点读验 role，
 * 前缀只分块读目标之前段；错误口径与整包版逐字一致。
 */
/**
 * before-input 前缀 ID 解析（清单 #18）：序位在 id 集上定，目标行点读验 role；
 * 只返回目标之前段的 ID 集，完整历史读取仅供 legacy 路径复用同一校验口径。
 */
async function resolveConversationHistoryIdsBeforeInputBounded(
  reader: BoundedMessageReader,
  branchIds: readonly MessageId[],
  targetMessageId: MessageId,
): Promise<MessageId[]> {
  const targetIndex = branchIds.indexOf(targetMessageId);
  if (targetIndex < 0) {
    throw stableForkError(`Fork target input not found: ${targetMessageId}`, {
      targetMessageId,
    });
  }
  const targetPage = await reader.messagesPage({
    sessionID: reader.sessionID,
    messageIds: branchIds.slice(targetIndex, targetIndex + 1),
    limit: 1,
  });
  const target = targetPage[0];
  if (target?.info.role !== "user") {
    throw stableForkError("Fork-before-input target is not a user message", {
      targetMessageId,
    });
  }
  return branchIds.slice(0, targetIndex);
}

async function readConversationHistoryBeforeInputBounded(
  reader: BoundedMessageReader,
  branchIds: readonly MessageId[],
  targetMessageId: MessageId,
): Promise<MessageWithParts[]> {
  const prefixIds = await resolveConversationHistoryIdsBeforeInputBounded(
    reader,
    branchIds,
    targetMessageId,
  );
  return readMessagesByIdsBounded(reader, prefixIds);
}

/**
 * fork 历史分块组装（清单 #18）：目标前缀分块读；compact 父用户补回改为
 * 点读单行并按旧口径验 real visible user，缺失即不补回（与整包版一致）。
 */
async function buildForkHistoryMessagesBounded(
  reader: BoundedMessageReader,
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
  if (!forkHistoryMessages.some(isActiveCompactionBoundaryMessage)) return forkHistoryMessages;
  if (!orderedIds.includes(parentMessageId)) return forkHistoryMessages;
  const parentPage = await reader.messagesPage({
    sessionID: reader.sessionID,
    messageIds: [parentMessageId],
    limit: 1,
  });
  const parentUserMessage = parentPage[0];
  if (!parentUserMessage || !isRealVisibleUserMessage(parentUserMessage)) {
    return forkHistoryMessages;
  }
  return [parentUserMessage, ...forkHistoryMessages];
}

/**
 * stable fork 分块读（清单 #18）：segment 连续性与 branch 长度校验全在 id 集；
 * 命中后只分块读目标前缀，boundary 终态验单行。错误口径与整包版一致。
 */
/**
 * stable fork 前缀 ID 解析（清单 #18）：segment 连续性与 branch 长度校验全在 id 集；
 * 只返回目标前缀 ID 集，boundary 终态验单行；完整历史读取仅供兼容路径复用。
 */
async function resolveStableForkHistoryIdsBounded(
  reader: BoundedMessageReader,
  branchIds: readonly MessageId[],
  target: StableConversationForkTarget,
): Promise<MessageId[]> {
  if (
    target.orderedMessageIds.length === 0 ||
    target.orderedMessageIds.at(-1) !== target.boundaryMessageId
  ) {
    throw stableForkError("Stable fork target has an invalid boundary", {
      boundaryMessageId: target.boundaryMessageId,
    });
  }
  if (new Set(target.orderedMessageIds).size !== target.orderedMessageIds.length) {
    throw stableForkError("Stable fork target contains duplicate message ids");
  }
  const segmentStartIndex = branchIds.indexOf(target.orderedMessageIds[0]! as MessageId);
  if (segmentStartIndex < 0) {
    throw stableForkError("Stable fork target is not an active transcript segment", {
      messageId: target.orderedMessageIds[0],
    });
  }
  for (const [offset, messageId] of target.orderedMessageIds.entries()) {
    if (String(branchIds[segmentStartIndex + offset]) !== messageId) {
      throw stableForkError("Stable fork target is not a contiguous active transcript segment", {
        messageId,
      });
    }
  }
  const boundaryPage = await reader.messagesPage({
    sessionID: reader.sessionID,
    messageIds: branchIds.slice(
      segmentStartIndex + target.orderedMessageIds.length - 1,
      segmentStartIndex + target.orderedMessageIds.length,
    ),
    limit: 1,
  });
  const boundary = boundaryPage[0];
  if (boundary?.info.role !== "assistant" || boundary.info.error) {
    throw stableForkError("Stable fork boundary is not a completed assistant message", {
      boundaryMessageId: target.boundaryMessageId,
    });
  }
  return branchIds.slice(0, segmentStartIndex + target.orderedMessageIds.length);
}

async function readStableForkHistoryBounded(
  reader: BoundedMessageReader,
  branchIds: readonly MessageId[],
  target: StableConversationForkTarget,
): Promise<MessageWithParts[]> {
  const prefixIds = await resolveStableForkHistoryIdsBounded(reader, branchIds, target);
  return readMessagesByIdsBounded(reader, prefixIds);
}

export async function copyGoalStateForFork(
  this: AgentRuntimeInternal,
  options: {
    forkedSessionId: SessionId;
    goalBoundary?: StableConversationForkGoalBoundary;
    messageIdMap: Map<MessageId, MessageId>;
    traceContext: TraceContext;
  },
): Promise<void> {
  const sessionStore = this.sessionStore;
  if (!sessionStore?.cloneTargetForFork) {
    return;
  }

  if (options.goalBoundary?.kind === "none") {
    return;
  }

  const parentTarget =
    options.goalBoundary?.kind === "snapshot"
      ? options.goalBoundary.target
      : await sessionStore.readTarget({ sessionID: this.sessionId });
  if (!parentTarget) return;
  if (
    options.goalBoundary?.kind === "snapshot" &&
    String(parentTarget.sessionID) !== String(this.sessionId)
  ) {
    throw stableForkError("Stable fork goal snapshot belongs to another session", {
      goalSessionId: parentTarget.sessionID,
      parentSessionId: this.sessionId,
    });
  }

  const copiedVerificationPayloads = await copyGoalVerificationEntriesForFork(sessionStore, {
    forkedSessionId: options.forkedSessionId,
    messageIdMap: options.messageIdMap,
    parentSessionId: this.sessionId,
    parentTargetId: parentTarget.targetID,
    ...(options.goalBoundary?.kind === "snapshot"
      ? {
          verificationEntryIds: new Set(options.goalBoundary.verificationEntryIds),
        }
      : {}),
  });
  const forkedStatus =
    options.goalBoundary?.kind === "snapshot"
      ? parentTarget.status
      : deriveForkedGoalStatusFromCopiedVerifications(
          parentTarget.status,
          copiedVerificationPayloads,
        );
  await sessionStore.cloneTargetForFork({
    sessionID: options.forkedSessionId,
    source: parentTarget,
    status: forkedStatus,
  });

  this.logger?.debug("Forked session goal state copied", {
    ...traceContextToLogContext(options.traceContext),
    copiedGoalVerificationCount: copiedVerificationPayloads.length,
    event: "session.fork.goal_state.copied",
    forkedSessionId: options.forkedSessionId,
    module: "core.runtime",
    parentSessionId: this.sessionId,
    targetId: parentTarget.targetID,
  });
}

async function copyGoalVerificationEntriesForFork(
  sessionStore: SessionStorePort,
  options: {
    forkedSessionId: SessionId;
    messageIdMap: Map<MessageId, MessageId>;
    parentSessionId: SessionId;
    parentTargetId: string;
    verificationEntryIds?: ReadonlySet<string>;
  },
): Promise<TargetCompletionVerificationPayload[]> {
  if (!sessionStore.sessionEntries || !sessionStore.saveSessionEntry) {
    if (options.verificationEntryIds?.size) {
      throw stableForkError("Stable fork verifier boundary cannot be loaded", {
        verificationEntryIds: [...options.verificationEntryIds],
      });
    }
    return [];
  }

  const parentEntries = await sessionStore.sessionEntries({
    sessionID: options.parentSessionId,
    type: SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION,
  });
  const copiedPayloads: TargetCompletionVerificationPayload[] = [];
  const remainingEntryIds = options.verificationEntryIds
    ? new Set(options.verificationEntryIds)
    : null;
  for (const parentEntry of parentEntries) {
    if (options.verificationEntryIds && !options.verificationEntryIds.has(parentEntry.id)) {
      continue;
    }
    remainingEntryIds?.delete(parentEntry.id);
    const cloned = cloneGoalVerificationEntryForFork(parentEntry, options);
    if (!cloned) {
      if (options.verificationEntryIds) {
        throw stableForkError("Stable fork verifier is outside the fixed transcript cut", {
          verificationEntryId: parentEntry.id,
        });
      }
      continue;
    }
    await sessionStore.saveSessionEntry(cloned.entry);
    copiedPayloads.push(cloned.payload);
  }
  if (remainingEntryIds?.size) {
    throw stableForkError("Stable fork verifier boundary references missing entries", {
      verificationEntryIds: [...remainingEntryIds],
    });
  }
  return copiedPayloads;
}

function cloneGoalVerificationEntryForFork(
  entry: SessionEntryInfo,
  options: {
    forkedSessionId: SessionId;
    messageIdMap: Map<MessageId, MessageId>;
    parentTargetId: string;
  },
): { entry: SessionEntryInfo; payload: TargetCompletionVerificationPayload } | null {
  const data = asRecord(entry.data);
  const payload = asRecord(data.payload);
  if (payload.targetId !== options.parentTargetId) {
    return null;
  }
  const anchorAssistantMessageId =
    typeof payload.anchorAssistantMessageId === "string"
      ? (payload.anchorAssistantMessageId as MessageId)
      : null;
  // anchor 在场但不在 messageIdMap = 被验证的 assistant 在 fork 点之后（未复制）：
  // 这是 fork 历史边界过滤，正确跳过——child 只继承 fork 点前的 verifier timeline。
  if (anchorAssistantMessageId && !options.messageIdMap.has(anchorAssistantMessageId)) {
    return null;
  }
  const childAnchorAssistantMessageId = anchorAssistantMessageId
    ? options.messageIdMap.get(anchorAssistantMessageId)
    : undefined;

  // legacy entry 无 anchor 时不再整条静默跳过——verifier
  // 事实仍复制（无法按 anchor 判边界，宁可保留供溯源），本地 anchor 缺省、读取端
  // 按「无 anchor 落已知末尾」处理。anchorTurnId 指向父 runtime turn（child 不存在
  // 该轮），恒降级 originAnchorTurnId。
  const clonedPayloadRecord: Record<string, unknown> = { ...payload };
  if (childAnchorAssistantMessageId) {
    clonedPayloadRecord.anchorAssistantMessageId = childAnchorAssistantMessageId;
  }
  if (typeof payload.anchorTurnId === "string") {
    delete clonedPayloadRecord.anchorTurnId;
    clonedPayloadRecord.originAnchorTurnId = payload.anchorTurnId;
  }
  const clonedPayload = clonedPayloadRecord as unknown as TargetCompletionVerificationPayload;
  const eventId = randomUUID();
  return {
    entry: {
      ...entry,
      id: `fork_goal_verify_${eventId}`,
      sessionID: options.forkedSessionId,
      // verifier entry 是 goal iteration 的持久边界；fork 后必须复制到
      // child session，并把 anchor assistant 改写为 child message id，避免 UI 恢复时丢分割线。
      data: {
        ...data,
        eventId,
        payload: clonedPayload,
      },
    },
    payload: clonedPayload,
  };
}

function deriveForkedGoalStatusFromCopiedVerifications(
  parentStatus: GoalStatus,
  copiedVerificationPayloads: readonly TargetCompletionVerificationPayload[],
): GoalStatus {
  const latestCompleted = [...copiedVerificationPayloads]
    .reverse()
    .find((payload) => payload.status === "completed" && payload.verification);
  if (latestCompleted?.verification?.passed === true) {
    return "complete";
  }
  if (parentStatus === "complete") {
    return "active";
  }
  return parentStatus;
}

export function forkSourceMessagesForSession(
  parentMessages: MessageWithParts[],
  parentSession: SessionInfo,
): MessageWithParts[] {
  return activeForkTranscriptMessages(parentMessages, {
    branchCutAfterMessageId: parentSession.revert?.branchCutAfterMessageID,
    rewindCreatedMessageId: parentSession.revert?.createdMessageID,
    rewindKeptMessageIds: parentSession.revert?.keptMessageIDs,
    rewindTargetMessageId: parentSession.revert?.targetMessageID,
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function activeForkTranscriptMessages(
  messages: MessageWithParts[],
  options: {
    branchCutAfterMessageId?: MessageId;
    rewindCreatedMessageId?: MessageId;
    rewindKeptMessageIds?: readonly MessageId[];
    rewindTargetMessageId?: MessageId;
  } = {},
): MessageWithParts[] {
  // fork 保留完整可见 transcript（不做 compact provider scope 裁剪），但 rewind
  // branch 与 runtime resume / cold projection 必须使用同一纯选择器。
  return selectActiveConversationBranch(messages, options);
}

export function resolveForkHistoryEndIndex(
  messages: MessageWithParts[],
  targetIndex: number,
  expandAssistantTurn: boolean,
): number {
  const target = messages[targetIndex];
  if (!expandAssistantTurn || target?.info.role !== "assistant") {
    return targetIndex + 1;
  }

  const parentId = target.info.parentID;
  let endIndex = targetIndex + 1;
  for (let index = targetIndex + 1; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.info.role !== "assistant" || message.info.parentID !== parentId) {
      break;
    }
    endIndex = index + 1;
  }
  return endIndex;
}

function isActiveCompactionBoundaryMessage(message: MessageWithParts): boolean {
  return message.parts.some(
    (part) => part.type === "compaction" && (Boolean(part.compactBoundary) || !part.timelineStatus),
  );
}

function isRealVisibleUserMessage(message: MessageWithParts): boolean {
  return (
    message.info.role === "user" &&
    message.info.synthetic !== true &&
    message.info.visibility !== "model-only" &&
    !message.info.source &&
    !message.info.summary &&
    !isActiveCompactionBoundaryMessage(message)
  );
}

function findCompactedForkParentUserMessage(
  parentMessages: MessageWithParts[],
  forkHistoryMessages: MessageWithParts[],
  target: MessageWithParts | undefined,
): MessageWithParts | undefined {
  if (target?.info.role !== "assistant") {
    return undefined;
  }
  const parentMessageId = target.info.parentID;
  if (
    !parentMessageId ||
    forkHistoryMessages.some((message) => message.info.id === parentMessageId)
  ) {
    return undefined;
  }
  if (!forkHistoryMessages.some(isActiveCompactionBoundaryMessage)) {
    return undefined;
  }

  const parentUserMessage = parentMessages.find((message) => message.info.id === parentMessageId);
  return parentUserMessage && isRealVisibleUserMessage(parentUserMessage)
    ? parentUserMessage
    : undefined;
}

export function buildForkHistoryMessages(
  parentMessages: MessageWithParts[],
  forkSourceMessages: MessageWithParts[],
  targetIndex: number,
  forkHistoryEndIndex: number,
): MessageWithParts[] {
  const forkHistoryMessages = forkSourceMessages.slice(0, forkHistoryEndIndex);
  const compactedParentUserMessage = findCompactedForkParentUserMessage(
    parentMessages,
    forkHistoryMessages,
    forkSourceMessages[targetIndex],
  );
  if (!compactedParentUserMessage) {
    return forkHistoryMessages;
  }

  // compact 后 active branch 只剩 summary user + assistant，summary 会被 UI 过滤。
  // fork 到该 assistant 时仍要把它 parentID 指向的真实用户输入放回 compact boundary 前，
  // 这样历史可见气泡不丢，同时 resume 仍从最后一个 compact boundary 开始，不改变模型上下文。
  return [compactedParentUserMessage, ...forkHistoryMessages];
}
