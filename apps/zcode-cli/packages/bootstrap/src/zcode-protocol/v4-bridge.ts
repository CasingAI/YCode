import { readBackgroundBashOutputFromOwner } from "./background-work-owner.js";
import { createSessionStorageWarningHost } from "./session-storage-warning.js";
// v4 网关 binder。
// 定位：ConversationV4Gateway 是域无关的通道运行时，本文件把它绑到协议服务器上下文：
// - 帧出口 = context.notify（stdio NDJSON notification，与旧 session/event 同一条管道并存）；
// - 命令执行 = V4CommandExecutor（zcode-protocol-v4/commands/，原生直驱 core）；
//   20 命令全部原生，supports() 未命中（未知命令）→ notImplemented。
// - 过渡钩子（ensureModelReady / afterLegacyStateMutation / closeSession /
//   createSessionRecord / child record registration / resumePersistedSession）在此注入旧协议实现，随旧协议一同删除。
//
// 不做桥接：依赖方向只允许 旧目录 → v4 目录。
// 本文件在旧目录，import v4 executor 合法；v4 目录禁止反向 import 本目录任何模块。
import {
  isConversationRealUserTurnStarter,
  parseRemoteWorkspaceIdentity,
  type ZCodeSessionContextUsage,
  type ZCodeWorkspaceRef,
} from "@zcode/shared";
import { createExternalTurnFaultError, type SessionPlanFileWrittenFact } from "@zcode/core";
import {
  V4_NOTIFICATIONS,
  conversationInputIntentSchema,
  sessionLanguageSchema,
  type AttachmentRef,
  type CommandEnvelope,
  type ConversationInputIntent,
  type V4ConversationFileChangesResult,
  type V4ConversationFileRewindPreviewResult,
  type SessionSummary,
} from "@zcode/shared/zcode-protocol-v4";
import { V4CommandExecutor } from "../zcode-protocol-v4/commands/executor.js";
import { prepareAiHistorySearchModelGroupAdmission } from "../zcode-protocol-v4/commands/handlers/model-group-admission.js";
import { startPromptTurn } from "../zcode-protocol-v4/commands/prompt-turn.js";
import { V4QueuePromotionLeaseUnavailableError } from "../zcode-protocol-v4/commands/handlers/queue.js";
import { V4CapabilityUnsupportedError } from "../zcode-protocol-v4/commands/handlers/interaction-background.js";
import {
  buildColdFileChangeSummaries,
  readConversationFileChangesFromEvents,
} from "../zcode-protocol-v4/cold-file-change-summaries.js";
import {
  loadPersistedConversationMaterialization,
  mergeColdConversationEvents,
} from "../zcode-protocol-v4/cold-event-merge.js";
import { lookupGlobalCreateSessionCommand } from "../zcode-protocol-v4/create-session-command-fact.js";
import { synthesizePlanFileWrittenEvents } from "../zcode-protocol-v4/plan-file-hydration.js";
import type {
  V4CommandCoreHost,
  V4SessionRecordView,
} from "../zcode-protocol-v4/commands/types.js";
import type {
  ConversationRowTargetResolution,
  SessionUsageSeed,
} from "../zcode-protocol-v4/product-projection.js";
import { PersistentCommandIndex } from "../zcode-protocol-v4/persistent-command-index.js";
import { queueItemIdForCommand } from "../zcode-protocol-v4/command-inbox.js";
import { resolveStableForkTargetBounded } from "../zcode-protocol-v4/stable-fork-target.js";
import { shouldAutoDrainV4QueueHead } from "../zcode-protocol-v4/queue-auto-drain.js";
import { persistAssistantFeedback } from "../zcode-protocol-v4/assistant-feedback-persistence.js";
import {
  TASK_LIST_SESSION_TYPES,
  isTaskListSessionType,
} from "../zcode-protocol-v4/task-list-session-membership.js";
import {
  loadPersistentCommandFacts,
  savePersistentCommandFact,
} from "../zcode-protocol-v4/persistent-command-facts.js";
import {
  ConversationV4Gateway,
  V4CommandNotImplementedError,
} from "../zcode-protocol-v4/v4-gateway.js";
import {
  SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION,
  SessionEventType,
  createEventId,
  createSessionId,
  selectActiveConversationBranch,
} from "@zcode/contracts";
import type {
  CollaborationMode,
  DynamicWorkflowRunProgressPayload,
  EventId,
  ForkCommitBundle,
  GoalStatus,
  MessageId,
  MessageWithParts,
  ModelSelection,
  SessionEvent,
  SessionId,
  SessionSnapshotDerivedFacts,
  SessionStorePort,
  StableForkGoalBoundaryMetadata,
  TraceId,
  TurnId,
  WorkspaceId,
} from "@zcode/contracts";
import { HYDRATION_TRACE_ID } from "../zcode-protocol-v4/projection-state.js";
import { resolveWorkspaceRefFromId } from "./mapper.js";
import { resolveDetachedChildModeSeed } from "./detached-child-mode-seed.js";
import { buildLiveWorkspaceConfigStateV4 } from "./v4-workspace-config.js";
import {
  hasSessionModelProvider,
  resolveSessionModelContextWindow,
} from "./workspace-model-runtime.js";
import { removeAgentWorktree } from "@zcode/adapters/git";
import {
  afterStateMutation,
  activateSessionForResume,
  createAiHistorySearchRecordForV4,
  createSessionRecordForV4,
  ensureSessionModelAvailableForNextTurn,
  listSessionSubagents,
  registerForkedSession,
  readSessionContextUsage,
} from "./server-operations.js";
import type {
  ZCodeProtocolAgentServerContext,
  ZCodeProtocolSessionRecord,
} from "./server-types.js";
import { createProtocolLogger } from "./server-types.js";

function normalizeStoredTitleSource(
  source: string | undefined,
): NonNullable<SessionSummary["titleSource"]> {
  if (source === "custom") return "custom";
  if (source === "default") return "default";
  return "generated";
}

function sessionUsageSeedFromRuntimeContextUsage(
  contextUsage: ZCodeSessionContextUsage | undefined,
  contextWindowOverride?: number,
  cumulativeUsage?: SessionSnapshotDerivedFacts["cumulativeUsage"],
): SessionUsageSeed | null {
  if (!contextUsage || contextUsage.used <= 0) {
    return null;
  }
  const hasCumulativeUsage =
    cumulativeUsage !== undefined &&
    (cumulativeUsage.inputTokens > 0 ||
      cumulativeUsage.outputTokens > 0 ||
      cumulativeUsage.cacheReadTokens > 0 ||
      cumulativeUsage.cacheWriteTokens > 0);
  return {
    contextWindow: {
      usedTokens: contextUsage.used,
      maxTokens: contextWindowOverride ?? null,
      autoCompactThresholdTokens: null,
      ...(contextUsage.cache ? { cache: contextUsage.cache } : {}),
      ...(contextUsage.breakdown ? { breakdown: contextUsage.breakdown } : {}),
    },
    ...(hasCumulativeUsage ? { cumulative: cumulativeUsage } : {}),
  };
}

/**
 * 代次有界读取器（docs/specs/cold-resume-material-dedup.md）：先在存储层定活动分支
 * 有序 id 集（selectActiveConversationBranch 在 id 集上复刻分支合成，不解码行），
 * 再按冻结页大小正序分块 messagesPage 组装。分页跨批用同一次 orderedMessageIds 快照，
 * 活动分支 id 集在组装期间冻结；块峰值不随历史增长，返回数组本身随后被 merge /
 * 投影逐条消费。缺窄查能力显式报错（fail-closed），禁止回落全量整包。
 */
export async function readActiveBranchMessagesBounded(
  store: SessionStorePort | undefined,
  sessionId: SessionId,
  decoded: readonly MessageWithParts[] = [],
): Promise<MessageWithParts[]> {
  if (!store?.orderedMessageIds || !store.messagesPage) {
    throw new Error(
      "session store does not implement orderedMessageIds/messagesPage; refusing unbounded active branch read",
    );
  }
  const messagesPage = store.messagesPage.bind(store);
  const orderedMessageIds = store.orderedMessageIds.bind(store);
  const session = await store.getSession(sessionId);
  const allIds = await orderedMessageIds({ sessionID: sessionId });
  const branchIds = selectActiveConversationBranch(
    allIds.map((id) => ({ info: { id: id as MessageId } })),
    {
      branchCutAfterMessageId: session?.revert?.branchCutAfterMessageID,
      rewindCreatedMessageId: session?.revert?.createdMessageID,
      rewindKeptMessageIds: session?.revert?.keptMessageIDs,
      rewindTargetMessageId: session?.revert?.targetMessageID,
    },
  ).map((message) => message.info.id);
  // 续聊材料可能只有压缩后的尾段。按完整主线补读缺口，不能把缓存顺序当作历史顺序。
  const cached = new Map(decoded.map((message) => [message.info.id, message]));
  const messages: MessageWithParts[] = [];
  for (let offset = 0; offset < branchIds.length; offset += 32) {
    const slice = branchIds.slice(offset, offset + 32);
    const missing = slice.filter((id) => !cached.has(id));
    if (missing.length) {
      const page = await messagesPage({
        sessionID: sessionId,
        messageIds: missing,
        limit: missing.length,
      });
      for (const message of page) cached.set(message.info.id, message);
    }
    for (const id of slice) {
      const message = cached.get(id);
      if (!message) throw new Error("Incomplete conversation history page");
      messages.push(message);
      cached.delete(id);
    }
  }
  return messages;
}

const STABLE_FORK_MODES = new Set<CollaborationMode>(["plan", "readonly", "yolo", "team"]);

type AiHistorySearchCloseReason = "completed" | "failed" | "start_failed" | "cancelled";

/**
 * 隐藏搜索会话的唯一回收口：cancel 命令 / 启动失败 / 终态帧刷出后三处共用。
 * 回合正常收口（completed/failed）不立即删——浮层要读投影展示最终答案与来源，
 * 先经网关把终态帧同步刷出，再删；取消与启动失败直接删。
 * 复用 coreHost.closeSession（binder 内联旧 closeSession 四步），幂等（record 已不在即 noop）。
 */
async function closeAiHistorySearchSession(
  context: ZCodeProtocolAgentServerContext,
  closeSession: (sessionId: string) => Promise<void>,
  searchSessionId: string,
  reason: AiHistorySearchCloseReason,
): Promise<void> {
  const record = context.sessions.get(searchSessionId);
  if (!record) return;
  if (record.taskType !== "ai_history_search") {
    // 只删自己建的隐藏会话，不碰普通会话（调用方传错 id 就地暴露）。
    context.logger?.warn("ai history search cleanup skipped non-search session", {
      event: "v4.ai_history_search.cleanup_skipped",
      module: "bootstrap.zcode_protocol",
      reason,
      searchSessionId,
    });
    return;
  }
  try {
    await closeSession(searchSessionId);
  } catch (error) {
    context.logger?.warn("ai history search session cleanup failed", {
      error: error instanceof Error ? error.message : String(error),
      event: "v4.ai_history_search.cleanup_failed",
      module: "bootstrap.zcode_protocol",
      reason,
      searchSessionId,
    });
  }
}

/**
 * 回合收口后的保留-刷出-回收：先把终态帧同步刷给订阅者，再删会话。
 * flushNow 失败（无订阅者/已退订）不阻断回收——浮层关闭时本来就没人看。
 * 用 flushNow 而不用等定时器：continuous 30ms / replayable 150ms 的窗口内
 * 会话就被删了，浮层永远收不到 sessionEnded，只能一直转圈（线上复现）。
 */
async function flushThenCloseAiHistorySearchSession(
  context: ZCodeProtocolAgentServerContext,
  closeSession: (sessionId: string) => Promise<void>,
  searchSessionId: string,
  reason: AiHistorySearchCloseReason,
): Promise<void> {
  try {
    for (const subscriptionId of context.v4Gateway?.conversationSubscriptionIds?.(
      searchSessionId,
    ) ?? []) {
      try {
        context.v4Gateway?.flushNow(subscriptionId);
      } catch {
        // 单个订阅刷出失败不影响其他订阅与后续回收。
      }
    }
  } catch (error) {
    context.logger?.warn("ai history search terminal flush failed", {
      error: error instanceof Error ? error.message : String(error),
      event: "v4.ai_history_search.flush_failed",
      module: "bootstrap.zcode_protocol",
      reason,
      searchSessionId,
    });
  }
  await closeAiHistorySearchSession(context, closeSession, searchSessionId, reason);
}

/**
 * 一次性搜索的专用首条输入：指令 + 用户问题拼成 canonical 文本（与 /compact 同模式，
 * 不替换整段 systemPrompt）。会话只跑这一轮，文本前缀指令足够约束，不动基座 prompt 栈。
 * 中文注释说明原因和修复依据：只读档由 toolAllowlist 在 runtimeConfig 强制，
 * 这里的文字只是让模型正确使用 History 三件套与引用坐标。
 */
function buildAiHistorySearchPrompt(query: string, language?: "zh-CN" | "en-US"): string {
  const zh = language !== "en-US";
  // 会话引用唯一载体是 Markdown 链接（docs/specs/assistant-session-citation.md）：模型在正文里写
  // `[原文片段](ycode://session/open?sessionId=<id>&search=<编码后的原文片段>)`，UI 渲染成可点芯片并抽成来源。
  // sessionId/search 必须来自本轮 History 工具真实返回，禁止编造；search 写原文片段（跳转后高亮用）。
  // 只对 search 的值做 URL 查询参数编码，不编码整个 URL：裸空格会终止 CommonMark 行内链接目标，
  // 必须写 %20；原文里的字面 + 写 %2B，&、#、?、括号、% 同样要编码。
  const directive = zh
    ? `你是命令中心的一次性历史搜索助手。本轮只做一件事：用 HistoryList / HistorySearch / HistoryRead 查阅对话存档，回答用户的问题。规则：只读，不调用其它任何工具；先用 HistorySearch 按关键词找候选，再用 HistoryRead(role="both", fromSegment=段号) 读原文核实；回答用中文，先给结论再给依据；引用必须写成 Markdown 链接「[原文片段](ycode://session/open?sessionId=会话id&search=编码后的原文片段)」的格式，例如「[auth conclusion landed](ycode://session/open?sessionId=sess_abc123&search=auth%20conclusion%20landed)」（sessionId 与 search 必须来自本轮工具真实返回，不要编造不存在的会话；search 写一句能定位的原文，不要写关键词标记；只对 search 的值做 URL 查询参数编码、不要编码整个 URL：空格写 %20，原文里的字面 + 写 %2B，&、#、?、括号、% 也必须编码，中文可保留原样）。`
    : `You are the command center's one-shot history search assistant. This turn does one thing: consult the session archive with HistoryList / HistorySearch / HistoryRead and answer the user's question. Rules: read-only, no other tools; search keywords with HistorySearch first, then verify with HistoryRead(role="both", fromSegment=N); answer in English, conclusion first; cite with a Markdown link "[source excerpt](ycode://session/open?sessionId=<sessionId>&search=<encoded-excerpt>)", e.g. "[auth conclusion landed](ycode://session/open?sessionId=sess_abc123&search=auth%20conclusion%20landed)" (sessionId and search must come from this turn's tool results; never invent sessions; search is one locatable source excerpt, not keyword markup; percent-encode only the search value, not the whole URL: write spaces as %20, a literal + as %2B, and also encode &, #, ?, parentheses and %; Chinese text may stay as-is).`;
  return `${directive}\n\n${zh ? "用户问题" : "User question"}：${query}`;
}

/**
 * 隐藏搜索会话创建后的唯一启动编排：组 admission → 首轮 turn → 终态 flush+回收。
 * 从 coreHost.startAiHistorySearch 抽出（仅此一处调用），让「失败不启动、成功最低档、
 * 完成/失败先刷帧再删」这条顺序可以被真实执行器测试，而不是只测各段 helper。
 * 会话创建仍由 hook 负责；这里只接收已建好的隐藏 record。
 */
export async function runAiHistorySearchTurn(
  context: ZCodeProtocolAgentServerContext,
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  input: {
    query: string;
    language?: "zh-CN" | "en-US";
    modelGroupIntent?: Parameters<typeof prepareAiHistorySearchModelGroupAdmission>[1];
    sourceCommandId: string;
  },
): Promise<{ searchSessionId: string }> {
  const searchSessionId = record.app.sessionId;
  // closeSession 在字面量内定义，钩子挂载点在其之后，此处必存在。
  const closeSession = host.closeSession ?? (async () => undefined);
  try {
    if (input.modelGroupIntent) {
      await prepareAiHistorySearchModelGroupAdmission(record, input.modelGroupIntent, {
        closeHiddenSession: () =>
          closeAiHistorySearchSession(context, closeSession, searchSessionId, "start_failed"),
      });
    }
    const started = await startPromptTurn(host, record, {
      content: buildAiHistorySearchPrompt(input.query, input.language),
      inputId: input.sourceCommandId,
    });
    // 回合收口后保留会话供浮层展示：completion 只做生命周期清理，不属于 ACK 边界。
    // 成功/失败都先经网关把终态帧同步刷出（flushNow 绕过 30/150ms 定时器），
    // 再删会话——否则浮层永远看不到 sessionEnded，只能一直转圈。
    // 取消由 cancel 路径删，turn 未启动由 start_failed 分支删。
    void started.completion?.then(
      () =>
        flushThenCloseAiHistorySearchSession(context, closeSession, searchSessionId, "completed"),
      () => flushThenCloseAiHistorySearchSession(context, closeSession, searchSessionId, "failed"),
    );
    return { searchSessionId };
  } catch (error) {
    // turn 未启动（组拒绝/模型未就绪/被拒）：隐藏会话无痕回收，错误原样上行进 ACK failed。
    await closeAiHistorySearchSession(context, closeSession, searchSessionId, "start_failed");
    throw error;
  }
}

function stableForkMode(value: string, fallback: CollaborationMode): CollaborationMode {
  return STABLE_FORK_MODES.has(value as CollaborationMode)
    ? (value as CollaborationMode)
    : fallback;
}

function modelSelectionWithOptionFallback(
  selection: ModelSelection | undefined,
  fallback: ModelSelection | undefined,
): ModelSelection | undefined {
  if (!selection) return fallback && cloneModelSelection(fallback);
  // 兼容旧 fork 消息可能缺少 reasoning；输出预算属于单次请求，不属于 Selection。
  const reasoningLevel = selection.options?.reasoningLevel ?? fallback?.options?.reasoningLevel;
  return {
    providerId: selection.providerId,
    modelId: selection.modelId,
    ...(reasoningLevel !== undefined
      ? {
          options: {
            ...(reasoningLevel !== undefined ? { reasoningLevel } : {}),
          },
        }
      : {}),
  };
}

function cloneModelSelection(
  selection: ReturnType<ZCodeProtocolSessionRecord["app"]["runtime"]["getSessionModelSelection"]>,
): ModelSelection | undefined {
  if (!selection) return undefined;
  return {
    providerId: selection.providerId,
    modelId: selection.modelId,
    ...(selection.options ? { options: { ...selection.options } } : {}),
  };
}

async function readConversationFileChanges(
  record: ZCodeProtocolSessionRecord,
  sessionId: string,
  messageIds: readonly string[],
  targetTurnId?: TurnId | null,
): Promise<V4ConversationFileChangesResult> {
  // 文件变更只消费 CheckpointCreated 与 ModelComplete 两类事件（清单 E5）：
  // 改走 eventsByType 源端窄查，与旧「整包读后按类型过滤」逐条一致；
  // 缺窄查能力或读取失败按既有降级语义返回空结果，不回落全量整包。
  const events = record.eventStore.eventsByType
    ? await record.eventStore
        .eventsByType({
          sessionID: sessionId as SessionId,
          types: [SessionEventType.CheckpointCreated, SessionEventType.ModelComplete],
        })
        .catch(() => [])
    : [];
  return readConversationFileChangesFromEvents({
    events,
    messageIds,
    readArtifact: async (snapshotRef) =>
      (await record.app.readToolResultArtifact(snapshotRef)).content,
    ...(targetTurnId ? { targetTurnId } : {}),
  });
}

/**
 * 冷物化时把本会话的 workflow run 从 journal 回放成 `DynamicWorkflowRunProgress` 会话事件。
 *
 *   - 只对**直接命中** record 的父会话补种：经 parentID 回落到父 record 的子会话（actor
 *     transcript）不补——journal 按父会话建键，子会话的投影不该长出父会话的 run；
 *   - 内存事件里已出现过的 runId 交给 CLI 排除（本进程跑过的 run 事件全在内存 store 里，
 *     进度事件不带 turnId、不受 turn-window 淘汰），暖物化因此零重复；
 *   - 回放失败只记日志、回空：观察面绝不让冷开失败。
 *
 * 事件 id / traceId 照 transcript hydration 的合成事件；sequenceNumber 由 cold merge 统一重排。
 */
async function replayDynamicWorkflowRunEvents(
  context: ZCodeProtocolAgentServerContext,
  sessionId: string,
  record: ZCodeProtocolSessionRecord,
  memoryEvents: readonly SessionEvent[],
): Promise<SessionEvent[]> {
  if (context.sessions.get(sessionId) !== record) return [];
  const replay = record.app.replayDynamicWorkflowRuns;
  if (!replay) return [];
  const excludeRunIds = new Set<string>();
  for (const event of memoryEvents) {
    if (event.type !== SessionEventType.DynamicWorkflowRunProgress) continue;
    const runId = (event.payload as { runId?: unknown } | undefined)?.runId;
    if (typeof runId === "string") excludeRunIds.add(runId);
  }
  let payloads: DynamicWorkflowRunProgressPayload[];
  try {
    payloads = await replay({ excludeRunIds });
  } catch (error) {
    context.logger?.warn("v4 hydrate dynamic workflow replay failed", {
      error: error instanceof Error ? error.message : String(error),
      event: "zcode_protocol.v4.hydrate_workflow_replay_failed",
      module: "bootstrap.zcode_protocol",
      sessionId,
    });
    return [];
  }
  return payloads.map((payload, index) => ({
    id: `dwf-replay-${index + 1}` as EventId,
    sessionId: sessionId as SessionId,
    type: SessionEventType.DynamicWorkflowRunProgress,
    timestamp: new Date(0),
    traceId: HYDRATION_TRACE_ID as TraceId,
    sequenceNumber: 0,
    payload,
  }));
}

async function resolveConversationBackingRecord(
  context: ZCodeProtocolAgentServerContext,
  sessionId: string,
): Promise<ZCodeProtocolSessionRecord | undefined> {
  const direct = context.sessions.get(sessionId);
  if (direct) return direct;

  // 运行中 subagent 有独立 child event log，但没有独立 bootstrap record。
  // 文件摘要只需要共享 event/artifact store，因此通过持久化 parentID 找到父 record 作为
  // artifact reader，读取事件时仍显式使用 childSessionId；不能为了只读查询 cold resume
  // 第二个 child runtime。
  const stored = await context.deps.sessionStore?.getSession(sessionId as SessionId);
  const parentSessionId = stored?.parentID ? String(stored.parentID) : null;
  return parentSessionId ? context.sessions.get(parentSessionId) : undefined;
}

/**
 * 会话内存事件快照：hydration 与 raw 回填共用的唯一事件来源。
 * record 解析（父 record 兜底）→ eventStore 一致快照（getEvents 与水位之间无 await）
 * → dwf journal 冷回放 → 计划落盘事实合成。不读 transcript、不算 artifact/usage/
 * subagent——完整物化的成本对 raw seq 缺口回填全是浪费。
 * 返回 undefined 表示连父 record 兜底都落空（会话不可恢复）。
 */
async function loadConversationMemoryEventSnapshot(
  context: ZCodeProtocolAgentServerContext,
  sessionId: string,
): Promise<
  | {
      record: ZCodeProtocolSessionRecord;
      events: SessionEvent[];
      sourceEventSeq: number;
    }
  | undefined
> {
  const record = await resolveConversationBackingRecord(context, sessionId);
  if (!record) return undefined;
  // message/part 与 session_entry 的异步读取期间 live sink 仍可收到新事件。
  // gateway 必须知道 memory eventStore 取快照时的 raw cursor，才能只补 await 窗口内
  // 的尾部，并把 transcript 合成的 1..N 序列稳定映射回后续 runtime raw seq。
  // 内存 event store 会淘汰已完成 turn 的瞬态事件，max(events.seq) 会小于真实
  // 游标，让已淘汰的 delta 被当成 await 窗口尾部重放。两次调用之间没有 await，拿到的是
  // 同一时刻的一致快照。
  const [liveEvents, sourceEventSeq] = await Promise.all([
    record.eventStore.getEvents(sessionId as SessionId),
    record.eventStore.getLatestSequenceNumber(sessionId as SessionId),
  ]);
  // workflow run 的冷回放：journal 回放出的进度
  // 事件前置到内存事件之前——cold merge 已把该类型归为 memory-only 权威（保序进 supplements），
  // 投影经同一个 reducer 归约，`workflowRuns` 因此在重启前后一致。
  const replayed = await replayDynamicWorkflowRunEvents(context, sessionId, record, liveEvents);
  const replayedEvents = replayed.length === 0 ? liveEvents : [...replayed, ...liveEvents];
  // 计划落盘事实的第二来源：内存事件重启即失，transcript 不记落盘路径，
  // 所以从会话计划目录重推导同一份 `plan_file_written`，再交给 merge 按 memory-only
  // 权威保留。投影按 toolCallId 打行、按值去重，与 live 事件并存是幂等的。
  // 读目录由运行时自己做（workspaceRoot 与计划子目录是它的知识，远程工作区靠它的 FS 端口落远端）；
  // 读失败只丢这一条展示事实，不能让整次冷恢复失败，所以就地兜住并记日志。
  let planFileFacts: SessionPlanFileWrittenFact[] = [];
  try {
    planFileFacts = await record.app.runtime.listSessionPlanFileWrittenFacts();
  } catch (error) {
    context.logger?.warn("v4 hydrate plan file directory read failed", {
      error: error instanceof Error ? error.message : String(error),
      event: "zcode_protocol.v4.hydrate_plan_files_failed",
      module: "bootstrap.zcode_protocol",
      sessionId,
    });
  }
  const planFileEvents = synthesizePlanFileWrittenEvents({
    facts: planFileFacts,
    sessionId,
  });
  const events =
    planFileEvents.length === 0 ? replayedEvents : [...replayedEvents, ...planFileEvents];
  return { record, events, sourceEventSeq };
}

async function previewConversationFileRewind(
  record: ZCodeProtocolSessionRecord,
  messageIds: readonly string[],
  targetTurnId?: TurnId | null,
): Promise<V4ConversationFileRewindPreviewResult> {
  return record.app.runtime.previewWorkspaceFileRewind({
    targetMessageIds: messageIds as MessageId[],
    ...(targetTurnId ? { targetTurnId } : {}),
  });
}

interface InputCommandForAdmission {
  kind: ConversationInputIntent["kind"];
  text: string;
  attachments: readonly AttachmentRef[];
  sharedContextRefs?: ConversationInputIntent["sharedContextRefs"];
  requestedDelivery?: ConversationInputIntent["delivery"]["requested"];
  admittedDelivery?: ConversationInputIntent["delivery"]["admitted"];
  fallbackReasonCode?: string;
  provenance?: ConversationInputIntent["provenance"];
}

type ResolveAdmissionRowTarget = (
  sessionId: string,
  target: { rowId: number; entityId: string },
  action: "editUserQuery" | "retryTurn",
) => ConversationRowTargetResolution | null;

function admissionAttachmentRefs(
  attachments: NonNullable<
    Extract<ConversationRowTargetResolution, { ok: true }>["editTarget"]
  >["intent"]["attachments"],
): AttachmentRef[] {
  return (
    attachments?.flatMap((attachment) =>
      attachment.ref
        ? [
            {
              ref: attachment.ref,
              fileName: attachment.fileName,
              mime: attachment.mime,
              bytes: attachment.bytes,
              ...(attachment.previewRef ? { previewRef: attachment.previewRef } : {}),
            },
          ]
        : [],
    ) ?? []
  );
}

/**
 * admission 只持久化真正会产生输入的命令。edit/retry 不能从 payload 猜 intent；
 * 必须复用 projection 的 canonical target，并把旧来源折叠进 provenance。
 */
function resolveInputCommandForAdmission(
  envelope: CommandEnvelope,
  admissionSessionId: string,
  resolveRowTarget: ResolveAdmissionRowTarget,
): InputCommandForAdmission | null {
  if (envelope.type === "createSession") {
    const firstInput = (
      envelope.payload as {
        firstInput?: { text: string; attachments?: AttachmentRef[] };
      }
    ).firstInput;
    return firstInput
      ? {
          kind: "sendText",
          text: firstInput.text,
          attachments: firstInput.attachments ?? [],
        }
      : null;
  }
  if (envelope.type === "createSelectionSideSession") {
    const firstInput = (
      envelope.payload as {
        firstInput?: { text: string };
      }
    ).firstInput;
    return firstInput
      ? {
          kind: "sendText",
          text: firstInput.text,
          attachments: [],
        }
      : null;
  }
  if (envelope.type === "sendText" || envelope.type === "sendGoalCommand") {
    const payload = envelope.payload as {
      text: string;
      attachments?: AttachmentRef[];
      context_refs?: ConversationInputIntent["sharedContextRefs"];
    };
    return {
      kind: envelope.type,
      text: payload.text,
      attachments: payload.attachments ?? [],
      ...(payload.context_refs ? { sharedContextRefs: payload.context_refs } : {}),
    };
  }
  if (envelope.type === "compact") {
    // 摘要指令随载荷下发：admission intent 的正文即 canonical 文本，与 handler 拼法一致。
    const compactPayload = envelope.payload as { instructions?: string };
    const compactInstructions = compactPayload?.instructions?.trim() || undefined;
    return {
      kind: "compact",
      text: compactInstructions ? `/compact ${compactInstructions}` : "/compact",
      attachments: [],
    };
  }
  if (envelope.type !== "editUserQuery" && envelope.type !== "retryTurn") return null;
  if (!envelope.sessionId) return null;
  const payload = envelope.payload as {
    target: { rowId: number; entityId: string };
    newText?: string;
    attachments?: AttachmentRef[];
  };
  const resolution = resolveRowTarget(envelope.sessionId, payload.target, envelope.type);
  if (!resolution?.ok || !resolution.editTarget) return null;
  const canonical = resolution.editTarget;

  // 会先提交 append-only branch cut，不再为 edit 创建 hidden child。
  const originalSourceCommandId =
    canonical.intent.provenance?.sourceCommandId ?? canonical.intent.sourceCommandId;
  return {
    kind: canonical.intent.kind,
    text:
      envelope.type === "editUserQuery"
        ? (payload.newText ?? canonical.intent.text)
        : canonical.intent.text,
    attachments:
      envelope.type === "editUserQuery" && payload.attachments
        ? payload.attachments
        : admissionAttachmentRefs(canonical.intent.attachments),
    ...(canonical.intent.requestedDelivery
      ? { requestedDelivery: canonical.intent.requestedDelivery }
      : {}),
    ...(canonical.intent.admittedDelivery
      ? { admittedDelivery: canonical.intent.admittedDelivery }
      : {}),
    ...(canonical.intent.fallbackReasonCode
      ? { fallbackReasonCode: canonical.intent.fallbackReasonCode }
      : {}),
    ...(originalSourceCommandId
      ? {
          provenance: canonical.intent.provenance ?? {
            sourceCommandId: originalSourceCommandId,
            ...(canonical.intent.queueItemId ? { queueItemId: canonical.intent.queueItemId } : {}),
            ...(canonical.intent.clientId ? { clientId: canonical.intent.clientId } : {}),
          },
        }
      : {}),
  };
}

function isConversationInputAdmissionCommand(type: CommandEnvelope["type"]): boolean {
  return (
    type === "sendText" ||
    type === "sendGoalCommand" ||
    type === "compact" ||
    type === "editUserQuery" ||
    type === "retryTurn"
  );
}

function buildForkInitialInput(
  envelope: CommandEnvelope,
  childSessionId: string,
  admission: { admissionSeq: number; admittedAt: number; queueItemId: string },
  input: InputCommandForAdmission,
): ForkCommitBundle["initialInput"] {
  const requested = input.requestedDelivery ?? "startNow";
  const fallbackReasonCode = input.fallbackReasonCode;
  const admitted =
    input.admittedDelivery ??
    (fallbackReasonCode ? "queue" : requested === "auto" ? "startNow" : requested);
  const intent = conversationInputIntentSchema.parse({
    sourceCommandId: envelope.commandId,
    queueItemId: admission.queueItemId,
    clientId: envelope.clientId || "cli",
    kind: input.kind,
    text: input.text,
    attachments: input.attachments,
    delivery: {
      requested,
      admitted,
      ...(fallbackReasonCode ? { fallbackReasonCode } : {}),
    },
    order: { admissionSeq: admission.admissionSeq },
    steer: fallbackReasonCode
      ? { state: "fellBack", reasonCode: fallbackReasonCode }
      : { state: "notRequested" },
    dispatch: { state: "admitted" },
    admittedAt: admission.admittedAt,
    ...(input.provenance ? { provenance: input.provenance } : {}),
  });
  return {
    id: admission.queueItemId,
    sessionID: childSessionId as SessionId,
    kind: intent.kind,
    delivery: intent.delivery.admitted,
    payload: {
      text: intent.text,
      conversationInputIntent: intent,
      attachments: intent.attachments,
      sourceCommandType: envelope.type,
    },
  };
}

async function recordForkStartFailureBestEffort(
  context: ZCodeProtocolAgentServerContext,
  sessionId: string,
  command: Pick<CommandEnvelope, "commandId">,
  error: unknown,
  details: { parentSessionId?: string; registrationRequired?: boolean } = {},
): Promise<void> {
  const store = context.deps.sessionStore;
  const record = context.sessions.get(sessionId);
  const now = Date.now();
  const message = error instanceof Error ? error.message : String(error);
  const warn = (stage: string, failure: unknown) => {
    try {
      context.logger?.warn("fork child post-commit failure recording degraded", {
        commandId: command.commandId,
        error: failure instanceof Error ? failure.message : String(failure),
        forkedSessionId: sessionId,
        parentSessionId: details.parentSessionId,
        stage,
      });
    } catch {
      // 日志 sink 失败也属于 post-commit；durable child/fact 不得因此反转。
    }
  };

  try {
    await store?.settleSessionInput?.({
      id: queueItemIdForCommand(command.commandId),
      sessionID: sessionId as SessionId,
      status: "failed",
      reason: "fault.command.childStartFailed",
    });
  } catch (failure) {
    warn("ledger", failure);
  }
  try {
    await store?.saveSessionEntry?.({
      id: `v4_fork_start_failure:${command.commandId}`,
      sessionID: sessionId as SessionId,
      type: "v4/fork_start_failure",
      time: { created: now, updated: now },
      data: {
        commandId: command.commandId,
        forkedSessionId: sessionId,
        parentSessionId: details.parentSessionId,
        ...(details.registrationRequired ? { registrationRequired: true } : {}),
        retryable: true,
        status: "failed",
        reasonCode: "fault.command.childStartFailed",
        message,
      },
    });
  } catch (failure) {
    warn("entry", failure);
  }
  if (!record) return;
  try {
    const event: SessionEvent = {
      id: createEventId(),
      sessionId: sessionId as SessionId,
      type: SessionEventType.TurnError,
      timestamp: new Date(now),
      traceId: record.traceContext.traceId,
      sequenceNumber: (await record.eventStore.getLatestSequenceNumber(sessionId as SessionId)) + 1,
      payload: {
        inputId: command.commandId,
        turnPhase: "fork_child_start",
        error: {
          type: "fault.command.childStartFailed",
          message,
          retryable: true,
        },
      },
    };
    const persisted = await record.eventStore.append(event);
    context.v4Gateway?.ingest(sessionId, persisted);
  } catch (failure) {
    warn("event", failure);
  }
}

/**
 * Fork bundle commit 是命令 PONR；后续 catalog/model/resume/snapshot 仅恢复 runtime 可达性。
 * 该阶段失败必须留下可重试事实与 warning，但不能把 durable accepted child 反转成 failed。
 */
async function registerCommittedForkBestEffort(
  context: ZCodeProtocolAgentServerContext,
  record: ZCodeProtocolSessionRecord,
  fork: Parameters<typeof registerForkedSession>[2],
  options: Parameters<typeof registerForkedSession>[3] & { commandId: string },
  register: typeof registerForkedSession = registerForkedSession,
): Promise<void> {
  const { commandId, ...registrationOptions } = options;
  try {
    await register(context, record, fork, registrationOptions);
  } catch (error) {
    const forkedSessionId = String(fork.forkedSessionId);
    const parentSessionId = String(fork.parentSessionId ?? record.app.sessionId);
    await recordForkStartFailureBestEffort(context, forkedSessionId, { commandId }, error, {
      parentSessionId,
      registrationRequired: true,
    });
    try {
      context.logger?.warn("fork child registration failed after durable commit", {
        commandId,
        error: error instanceof Error ? error.message : String(error),
        forkedSessionId,
        parentSessionId,
        retryable: true,
      });
    } catch {
      // logger 自身异常过去会越过 PONR 冒泡，让 gateway 错误 settle 为 failed。
    }
  }
}

export function createConversationV4Gateway(
  context: ZCodeProtocolAgentServerContext,
): ConversationV4Gateway {
  const log = createProtocolLogger(context.deps)?.child({
    module: "bootstrap.zcode_protocol_v4_gateway",
  });
  const persistentCommands = new PersistentCommandIndex({
    loadSession: async (sessionId) => {
      const live = context.sessions.get(sessionId);
      const stored = await context.deps.sessionStore?.getSession(sessionId as SessionId);
      if (!live && !stored) return null;
      const workspacePath = live?.workspace.workspacePath ?? stored?.directory;
      if (!workspacePath) return null;
      const workspaceIdentity = live?.workspace.workspaceIdentity ?? stored?.workspaceID;
      const facts = context.deps.sessionStore
        ? await loadPersistentCommandFacts(context.deps.sessionStore, sessionId as SessionId, {
            discardAdmittedOnLoad: !live,
          })
        : undefined;
      return {
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity: String(workspaceIdentity) } : {}),
        ...(facts ? { facts } : {}),
      };
    },
  });
  let nativeExecutor: V4CommandExecutor;
  // 恢复材料作用域（docs/specs/cold-resume-material-dedup.md）：暂存本次恢复代次的
  // 有界读取器（纯回调闭包，不持有整包）。会话已 live 但首次 READY hydration 未收口
  // 时，live 分支从这里逐页取料、不重读。无 TTL、不跨恢复代次复用；每次成功 resume
  // 覆盖写入。物化成功时消费删除，网关在 disposeSession/deactivateSession/dispose 时
  // 另经宿主钩子回调删除（见下方 host 注册），保证失败路径也不泄漏驻留。
  const resumeMaterialScope = new Map<string, () => Promise<MessageWithParts[]>>();
  // 同代次派生事实（cold-resume-material-dedup.md「派生事实只算一遍」）：恢复段 cache
  // 聚合已算出的 sessionSnapshotDerivedFacts 在此登记，桥接段组装 usage 种子时直接
  // 消费，不得再算第二遍；与消息材料作用域同一套失效条件——成功消费、dispose 钩子
  // 回调删除，缺席（旧调用方）时桥接段整段回落窄链自算，不留跨代次残留。
  const resumeDerivedFactsScope = new Map<string, SessionSnapshotDerivedFacts>();
  const autoDrainRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const autoDrainV4QueueIfReady = async (record: ZCodeProtocolSessionRecord): Promise<void> => {
    const head = context.v4Gateway?.getQueueHead(record.app.sessionId);
    if (!head) {
      // 外层恢复 FIFO 已消费到空；guide 仍只由 core tool-batch 边界行内消费。
      record.app.completeExternalQueueDrain();
      return;
    }
    const coreForegroundBusy = record.app.runtime.getActiveForegroundExecutionId() !== undefined;
    if (
      head.autoDrain &&
      head.dispatchState === "queued" &&
      (record.activeAbortController !== undefined || coreForegroundBusy)
    ) {
      // Bootstrap controller 不覆盖 model-only notification；旧 auto-drain
      // 只看外层锁，因而把“空闲后消费”错误执行成抢占。busy 时不碰 reservation。
      scheduleAutoDrainRetry(record);
      return;
    }
    let targetStatus: GoalStatus | null = null;
    if (head.autoDrain && head.dispatchState === "queued" && !record.activeAbortController) {
      try {
        targetStatus = (await record.app.readTarget())?.status ?? null;
      } catch (error) {
        // target 读取失败时按“未知且未完成”处理；直接提升会让
        // goal verification 的持久终态尚未可证时普通 queue 偷跑。
        context.logger?.warn("v4 auto-drain held because target state could not be read", {
          error: error instanceof Error ? error.message : String(error),
          queueItemId: head.queueItemId,
          sessionId: record.app.sessionId,
        });
        return;
      }
    }
    if (
      !shouldAutoDrainV4QueueHead({
        autoDrain: head.autoDrain,
        dispatchState: head.dispatchState,
        sessionBusy: Boolean(record.activeAbortController) || coreForegroundBusy,
        targetStatus,
      })
    ) {
      return;
    }
    // 暂停队列恢复后，旧项只存在于投影而不在新 activeTurn 内存中；普通文本也必须
    // 和 typed /goal、/compact 一样走完整投影的队首，避免新输入越过旧暂停项。
    try {
      await nativeExecutor.execute(
        {
          baseRevision: 0,
          clientId: "v4-auto-drain",
          commandId: `auto-${head.kind}-${Date.now()}-${head.queueItemId}`,
          issuedAt: Date.now(),
          payload: { queueItemId: head.queueItemId },
          sessionId: record.app.sessionId,
          type: "sendQueuedNow",
        },
        undefined,
        { autoDrainPromotion: true },
      );
    } catch (error) {
      if (error instanceof V4QueuePromotionLeaseUnavailableError) {
        // precheck 与 handler 之间可能新入队 notification；idle-only 是最终原子判据。
        scheduleAutoDrainRetry(record);
        return;
      }
      // 自动提升失败不能继续越过该 FIFO barrier；重新暂停并保留原项，交用户重试。
      // 失败原因随事件进投影（drainFailed 档位），UI 显示专属原因文案而非笼统暂停。
      await record.app.setQueueAutoDrain(false, { pauseReason: "drainFailed" });
      context.logger?.warn("v4 auto-drain failed and queue was paused", {
        error: error instanceof Error ? error.message : String(error),
        queueItemId: head.queueItemId,
        sessionId: record.app.sessionId,
      });
    }
  };
  const scheduleAutoDrainRetry = (record: ZCodeProtocolSessionRecord): void => {
    const sessionId = record.app.sessionId;
    if (autoDrainRetryTimers.has(sessionId)) return;
    const timer = setTimeout(() => {
      autoDrainRetryTimers.delete(sessionId);
      if (context.sessions.get(sessionId) !== record) return;
      void autoDrainV4QueueIfReady(record).catch((error: unknown) => {
        context.logger?.warn("v4 auto-drain idle reevaluation failed", {
          error: error instanceof Error ? error.message : String(error),
          sessionId,
        });
      });
    }, 100);
    timer.unref?.();
    autoDrainRetryTimers.set(sessionId, timer);
  };
  const coreHost: V4CommandCoreHost = {
    // 同一注册表对象引用：view 是旧 record 的结构化窄视图，字段变更双向可见。
    getRecord: (sessionId) => context.sessions.get(sessionId),
    // 同一登记表实例：broker（旧目录）注册反向请求 deferred，
    // v4 resolveInteraction handler 经此投递应答（v4 原生基础设施，非过渡钩子）。
    interactions: context.v4Interactions,
    logger: {
      info: (message, fields) => context.logger?.info(message, fields),
      warn: (message, fields) => context.logger?.warn(message, fields),
    },
    // v4 原生能力（非过渡钩子）：sendQueuedNow 必须读取 v4 投影里的完整 intent。
    // 命令执行时 context.v4Gateway 已由 server 注入（createConversationV4Gateway
    // 返回值回填），这里惰性取用避免构造期自引用。
    getQueueItem: (sessionId, queueItemId) =>
      context.v4Gateway?.getQueueItem(sessionId, queueItemId) ?? null,
    hasQueueItemKind: (sessionId, kind) =>
      context.v4Gateway?.hasQueueItemKind(sessionId, kind) ?? false,
    hasQueuedDelivery: (sessionId, delivery) =>
      context.v4Gateway?.hasQueuedDelivery(sessionId, delivery) ?? false,
    getQueueLength: (sessionId) => context.v4Gateway?.getQueueLength(sessionId) ?? 0,
    waitForProjectionEventCommit: (sessionId, eventId, options) => {
      const gateway = context.v4Gateway;
      if (!gateway) {
        return Promise.reject(new Error("v4 gateway unavailable for projection commit wait"));
      }
      return gateway.waitForProjectionEventCommit(sessionId, eventId, options);
    },
    // 沙盒实例存在性投影刷新（docs/specs/sandbox-projection-push.md）：
    // sandboxEval/sandboxReset handler 成功后经此直推网关投影。
    // 命令执行时 context.v4Gateway 已由 server 注入，这里惰性取用避免构造期自引用。
    refreshSandboxProjection: (sessionId, alive) => {
      context.v4Gateway?.refreshSandboxProjection(sessionId, alive);
    },
    admitInputCommand: async (envelope, sessionId, admission) => {
      if (!context.deps.sessionStore?.saveSessionInput) return null;
      const input = resolveInputCommandForAdmission(
        envelope,
        sessionId,
        (sourceSessionId, target, action) =>
          context.v4Gateway?.resolveRowActionTarget(sourceSessionId, target, action) ?? null,
      );
      if (!input) return null;
      const kind = input.kind;
      const record = context.sessions.get(sessionId);
      if (record?.persistence === "deferred") {
        // session_input 有 session 外键；draft 要到 startPromptTurn 后台阶段才持久化，
        // 如果先写 ledger 会直接 FK 失败，accepted 前仍没有权威记录。因此 admission
        // 先走 runtime 的统一首发持久化边界，再落 ledger，随后 handler 只负责执行。
        await record.app.runtime.ensureSessionPersistedForExternalActivity(input.text ?? "", {
          traceContext: record.traceContext,
        });
        record.persistence = "immediate";
      }
      const routingMode = context.v4Gateway?.getInputRoutingMode(sessionId) ?? null;
      // 这是执行前账本的“预计投递边界”；TurnSteerQueued 会用实际 delivery/回退原因
      // 幂等更新同一记录。startNow 不能伪装成 queue，否则重启 discarded 的诊断事实失真。
      const requestedDelivery =
        input.requestedDelivery ??
        (kind === "compact" && routingMode !== null && routingMode !== "startNow"
          ? "queue"
          : routingMode === "enqueue"
            ? "queue"
            : routingMode === "guide" && kind === "sendText"
              ? "guide"
              : "startNow");
      const attachmentRefs = input.attachments;
      const fallbackReasonCode =
        input.fallbackReasonCode ??
        (requestedDelivery === "guide" && attachmentRefs.length > 0
          ? "guide.attachmentsUnsupported"
          : undefined);
      const admittedDelivery =
        input.admittedDelivery ??
        (fallbackReasonCode
          ? "queue"
          : requestedDelivery === "auto"
            ? "startNow"
            : requestedDelivery);
      const conversationInputIntent = conversationInputIntentSchema.parse({
        sourceCommandId: envelope.commandId,
        queueItemId: admission.queueItemId,
        clientId: envelope.clientId || "cli",
        kind,
        text: input.text ?? "",
        attachments: attachmentRefs,
        ...(input.sharedContextRefs ? { sharedContextRefs: input.sharedContextRefs } : {}),
        delivery: {
          requested: requestedDelivery,
          admitted: admittedDelivery,
          ...(fallbackReasonCode ? { fallbackReasonCode } : {}),
        },
        order: { admissionSeq: admission.admissionSeq },
        steer: fallbackReasonCode
          ? { state: "fellBack", reasonCode: fallbackReasonCode }
          : requestedDelivery === "guide"
            ? { state: "submitting" }
            : { state: "notRequested" },
        dispatch: { state: "admitted" },
        admittedAt: admission.admittedAt,
        ...(input.provenance ? { provenance: input.provenance } : {}),
      });
      await context.deps.sessionStore.saveSessionInput({
        id: admission.queueItemId,
        sessionID: sessionId as SessionId,
        kind,
        delivery: conversationInputIntent.delivery.admitted,
        payload: {
          text: conversationInputIntent.text,
          intent: {
            sourceCommandId: conversationInputIntent.sourceCommandId,
            queueItemId: conversationInputIntent.queueItemId,
            clientId: conversationInputIntent.clientId,
            kind: conversationInputIntent.kind,
            admissionSeq: admission.admissionSeq,
            admittedAt: admission.admittedAt,
            requestedDelivery: conversationInputIntent.delivery.requested,
            admittedDelivery: conversationInputIntent.delivery.admitted,
            ...(fallbackReasonCode ? { fallbackReasonCode } : {}),
            attachmentRefs,
            ...(conversationInputIntent.sharedContextRefs
              ? { sharedContextRefs: conversationInputIntent.sharedContextRefs }
              : {}),
          },
          conversationInputIntent,
          attachments: attachmentRefs,
          ...(conversationInputIntent.sharedContextRefs
            ? { sharedContextRefs: conversationInputIntent.sharedContextRefs }
            : {}),
          sourceCommandType: envelope.type,
        },
      });
      if (
        conversationInputIntent.sharedContextRefs?.length &&
        conversationInputIntent.delivery.admitted !== "startNow"
      ) {
        const reference = conversationInputIntent.sharedContextRefs[0]!;
        const reserved = await context.deps.sessionStore.transitionSharedContextImport?.({
          sessionID: sessionId as SessionId,
          contextId: reference.context_id,
          expectedStatus: "pending",
          status: "reserved",
          sourceId: admission.queueItemId,
        });
        if (!reserved) {
          // 共享上下文挂不上：不把用户输入结算失败、不抛错——正文照常进入回合与
          // 转录（升格事务对不可挂上的引用跳过挂载，模型收到仅模型可见的降级说明）。
          // 这里只把导入收口为丢弃，避免残留 pending 占住后续导入。
          await context.deps.sessionStore?.transitionSharedContextImport?.({
            sessionID: sessionId as SessionId,
            contextId: reference.context_id,
            expectedStatus: "pending",
            status: "discarded",
            sourceId: admission.queueItemId,
          });
        } else {
          const entry = (
            await context.deps.sessionStore.sessionEntries?.({
              sessionID: sessionId as SessionId,
              type: "v4/shared_context_import",
            })
          )?.find((candidate) => {
            const data = candidate.data;
            return Boolean(
              data &&
              typeof data === "object" &&
              !Array.isArray(data) &&
              (data as Record<string, unknown>).contextId === reference.context_id,
            );
          });
          const data = entry?.data;
          const session = await context.deps.sessionStore.getSession(sessionId as SessionId);
          if (
            data &&
            typeof data === "object" &&
            !Array.isArray(data) &&
            typeof (data as Record<string, unknown>).shareUrl === "string" &&
            session?.title
          ) {
            context.v4Gateway?.updateSharedContextImport(sessionId, {
              contextId: reference.context_id,
              title: session.title,
              shareUrl: String((data as Record<string, unknown>).shareUrl),
              status: "reserved",
            });
          }
        }
      }
      return conversationInputIntent;
    },
    cancelInputCommand: async (sessionId, queueItemId, reason) => {
      await context.deps.sessionStore?.settleSessionInput?.({
        id: queueItemId,
        sessionID: sessionId as SessionId,
        status: "cancelled",
        reason,
      });
      const store = context.deps.sessionStore;
      const entries = await store?.sessionEntries?.({
        sessionID: sessionId as SessionId,
        type: "v4/shared_context_import",
      });
      const reserved = entries?.find((entry) => {
        const data = entry.data;
        return Boolean(
          data &&
          typeof data === "object" &&
          !Array.isArray(data) &&
          (data as Record<string, unknown>).status === "reserved" &&
          (data as Record<string, unknown>).sourceId === queueItemId,
        );
      });
      const contextId =
        reserved?.data && typeof reserved.data === "object"
          ? (reserved.data as Record<string, unknown>).contextId
          : undefined;
      if (typeof contextId === "string") {
        await store?.transitionSharedContextImport?.({
          sessionID: sessionId as SessionId,
          contextId,
          expectedStatus: "reserved",
          status: "pending",
          sourceId: queueItemId,
        });
      }
    },
    discardSharedContext: async (sessionId, contextId) => {
      const store = context.deps.sessionStore;
      if (!store?.transitionSharedContextImport) return false;
      const updated = await store.transitionSharedContextImport({
        sessionID: sessionId as SessionId,
        contextId,
        expectedStatus: "pending",
        status: "discarded",
      });
      if (updated) {
        const entry = (
          await store.sessionEntries?.({
            sessionID: sessionId as SessionId,
            type: "v4/shared_context_import",
          })
        )?.find((candidate) => {
          const data = candidate.data;
          return Boolean(
            data &&
            typeof data === "object" &&
            !Array.isArray(data) &&
            (data as Record<string, unknown>).contextId === contextId,
          );
        });
        const data = entry?.data;
        const session = await store.getSession(sessionId as SessionId);
        if (
          data &&
          typeof data === "object" &&
          !Array.isArray(data) &&
          typeof (data as Record<string, unknown>).shareUrl === "string" &&
          typeof (data as Record<string, unknown>).contextId === "string" &&
          session?.title
        ) {
          context.v4Gateway?.updateSharedContextImport(sessionId, {
            contextId: String((data as Record<string, unknown>).contextId),
            title: session.title,
            shareUrl: String((data as Record<string, unknown>).shareUrl),
            status: "discarded",
          });
        }
      }
      return updated;
    },
    recordPersistentCommandFact: async (sessionId, source, ack, metadata) => {
      const store = context.deps.sessionStore;
      const live = context.sessions.get(sessionId);
      const stored = await store?.getSession(sessionId as SessionId);
      if (!store || (!live && !stored)) {
        throw new Error("fault.command.persistentFactSessionNotFound");
      }
      await savePersistentCommandFact(store, sessionId as SessionId, source, ack, metadata);
      const workspacePath = live?.workspace.workspacePath ?? stored?.directory;
      if (!workspacePath) throw new Error("fault.command.persistentFactWorkspaceMissing");
      const workspaceIdentity = live?.workspace.workspaceIdentity ?? stored?.workspaceID;
      await persistentCommands.record(
        {
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity: String(workspaceIdentity) } : {}),
        },
        sessionId,
        source,
        ack,
      );
    },
    // held choice 裁决（heldQueueInputRequiresChoice）：读投影 inputRouting.mode。
    getInputRoutingMode: (sessionId) => context.v4Gateway?.getInputRoutingMode(sessionId) ?? null,
    // rowId→messageId 翻译面（fork/edit/retry 的定位决策，数据源 = v4 投影）：
    // 惰性走 gateway 的投影查表。
    getMessageIdForRow: (sessionId, rowId) =>
      context.v4Gateway?.getMessageIdForRow(sessionId, rowId) ?? null,
    resolveRowActionTarget: (sessionId, target, action) =>
      context.v4Gateway?.resolveRowActionTarget(sessionId, target, action) ?? null,
    getMessageIdsForTurnRow: (sessionId, rowId) =>
      context.v4Gateway?.getMessageIdsForTurnRow(sessionId, rowId) ?? [],
    isLatestAssistantSegmentRow: (sessionId, rowId) =>
      context.v4Gateway?.isLatestAssistantSegmentRow(sessionId, rowId) ?? null,
    resolveStableForkTarget: async (sessionId, rowId) => {
      const candidate = context.v4Gateway?.resolveStableForkCandidate(sessionId, rowId) ?? null;
      if (!candidate) return { ok: false, reasonCode: "guard.forkTargetAmbiguous" };
      if (!candidate.ok) return candidate;
      const store = context.deps.sessionStore;
      if (!store) return { ok: false, reasonCode: "guard.forkTargetAmbiguous" };
      // 有界解析（入口清单 #32）：点读 boundary/start + id 集序位校验，整包版
      // 纯函数保留作差分预言机；事件面定位仍在同一入口内按 E3 登记。
      return await resolveStableForkTargetBounded({
        candidate: candidate.candidate,
        sessionID: sessionId as SessionId,
        store,
      });
    },
    isLatestRetryAssistantRow: (sessionId, rowId) =>
      context.v4Gateway?.isLatestRetryAssistantRow(sessionId, rowId) ?? null,
    isEditableUserRow: (sessionId, rowId) =>
      context.v4Gateway?.isEditableUserRow(sessionId, rowId) ?? null,
    getMessageIdsAfterRow: (sessionId, rowId) =>
      context.v4Gateway?.getMessageIdsAfterRow(sessionId, rowId) ?? [],
    getTurnIdForRow: (sessionId, rowId) =>
      context.v4Gateway?.getTurnIdForRow(sessionId, rowId) ?? null,
    // restoreWarning 时序自愈探针：App 的模型视图直接来自进程 Registry。
    hasUsableRuntimeModelTarget: (record) => record.app.listModels().length > 0,
    getTurnRewindAnchor: (sessionId, rowId) =>
      context.v4Gateway?.getTurnRewindAnchor(sessionId, rowId) ?? null,
    resolveUserMessageIdForRow: async (sessionId, rowId) => {
      const turnId = context.v4Gateway?.getTurnIdForRow(sessionId, rowId) ?? null;
      const sessionStore = context.deps.sessionStore;
      if (!turnId || !sessionStore || !sessionStore.messagesPage) return null;
      // 自尾向前分块扫描（入口清单 #32 定位行）：找最后一个满足条件的真实
      // 用户轮起始消息，命中即停；页大小与全仓有界读取约定一致（32）。
      const messagesPage = sessionStore.messagesPage.bind(sessionStore);
      let beforeMessageId: string | undefined;
      for (;;) {
        const page = await messagesPage({
          sessionID: sessionId as SessionId,
          ...(beforeMessageId ? { beforeMessageId } : {}),
          limit: 32,
          tail: true,
        });
        for (let index = page.length - 1; index >= 0; index--) {
          const message = page[index]!;
          if (
            message.info.role === "user" &&
            String(message.info.anchor?.turnId ?? "") === turnId &&
            isConversationRealUserTurnStarter(message)
          ) {
            return String(message.info.id);
          }
        }
        if (page.length < 32) return null;
        beforeMessageId = String(page[0]!.info.id);
      }
    },
    // retryTurn 原 prompt 解析：assistant messageId → parentID（user 消息）→ 文本。
    // 数据源 = core sessionStore（transcript 权威）；实现放 binder 只因 deps 注入点
    // 在宿主（随 host 原生持有）。找不到返回 null → handler 只截断不重发。
    resolveTurnUserPrompt: async (sessionId, assistantMessageId) => {
      const sessionStore = context.deps.sessionStore;
      if (!sessionStore) return null;
      // 双点读（入口清单 #32 定位行）：assistant 按 id 点读取 parentID，
      // 再点读其 user 父消息拼文本；text 片段按空串拼接，与旧整包版一致。
      const assistant = await sessionStore.messageWithParts({
        sessionID: sessionId as SessionId,
        messageID: assistantMessageId as MessageId,
      });
      if (assistant?.info.role !== "assistant") return null;
      const user = await sessionStore.messageWithParts({
        sessionID: sessionId as SessionId,
        messageID: assistant.info.parentID as MessageId,
      });
      if (!user || user.info.role !== "user") return null;
      const text = user.parts
        .filter(
          (part): part is Extract<(typeof user.parts)[number], { type: "text" }> =>
            part.type === "text" && part.ignored !== true,
        )
        .map((part) => part.text)
        .join("");
      return text.length > 0 ? text : null;
    },
    setAssistantFeedback: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      const sessionStore = context.deps.sessionStore;
      if (!record || !sessionStore) throw new Error("proto.sessionNotFound");
      // 原因：反馈必须先落 transcript，CLI 重启后才能从 cold hydration 恢复；
      // eventStore/投影随后推进，失败重试仍可从同一持久事实幂等补齐。
      await persistAssistantFeedback({
        sessionStore,
        eventStore: record.eventStore,
        sessionId,
        messageId: input.messageId,
        entityId: input.entityId,
        feedback: input.feedback,
        traceId: String(record.traceContext.traceId),
        onPersistedEvent: (persisted) => context.v4Gateway?.ingest(sessionId, persisted),
        // 序号已被 eventStore 消费、投影没接住 = 这条事件对 live 永久缺失。
        // 字段与 core notifyEventSinks 的 undelivered 现场、gateway 的
        // fault.projection.undelivered 对齐，三处能对上同一条事件。
        onLiveProjectionError: (error, undelivered) =>
          context.logger?.warn("v4 assistant feedback live projection failed", {
            error: error instanceof Error ? error.message : String(error),
            event: "zcode_protocol.v4.assistant_feedback_undelivered",
            module: "bootstrap.zcode_protocol",
            sessionEventId: undelivered.eventId,
            sessionEventSequenceNumber: undelivered.sequenceNumber,
            sessionEventType: undelivered.eventType,
            sessionId,
            status: "failed",
            undelivered: true,
          }),
      });
    },
    // ── 过渡钩子──────────────────────────────
    ensureModelReady: (record) =>
      ensureSessionModelAvailableForNextTurn(context, record as ZCodeProtocolSessionRecord),
    // 切模型前确认目标 Provider 已存在于当前 Environment Registry。普通模型命令只提交
    // Selection；Provider 事实始终由 Worker 自己的 Registry 解释。
    ensureProviderAvailable: async (sessionId, providerId) => {
      const record = context.sessions.get(sessionId);
      if (!record) return { available: false, reason: "session_not_found" };
      if (!hasSessionModelProvider(context, record, providerId)) {
        return { available: false, reason: "provider_not_in_registry" };
      }
      return { available: true };
    },
    afterLegacyStateMutation: async (record, reason) => {
      await afterStateMutation(context, record as ZCodeProtocolSessionRecord, reason);
      await autoDrainV4QueueIfReady(record as ZCodeProtocolSessionRecord);
    },
    // deleteSession 的执行面：内联旧 closeSession op 的 4 步（不 import 旧 op——
    // 语义与 server-operations.ts closeSession 对齐，随会话注册表归 v4 后收编）。
    closeSession: async (sessionId) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        // handler 已校验存在性；此处只兜并发竞态（重复删除幂等成功）。
        return;
      }
      // Agent worktree 生命周期（docs/specs/agent-worktree-isolation.md）：
      // 仅 deferred 草稿丢弃时拆树删分支（验收：用户仓库不残留空分支）；
      // 已提升会话关闭后保留树与分支，供之后合并。先取快照再关闭：
      // runtime 在 app.close 后不再可读，且提升翻转只改 persistence 不 close。
      const draftAgentWorktree =
        record.persistence === "deferred"
          ? (record.app.runtime.getAgentWorktree?.() ?? undefined)
          : undefined;
      record.unsubscribe?.();
      await record.app.close?.();
      // v4 通道：会话关闭同时清 publisher / 订阅调度；重开会话走 snapshot 冷启动。
      // disposeSession 必须在注册表删除之前调用——
      // gateway 靠 getSessionWorkspaceId（读 context.sessions）定位 workspace 才能把
      // session.removed 推给 sessions-index 订阅者；先 delete 再 dispose 时 workspaceId
      // 恒为 null，删除会话后侧栏列表项永不消失（e2e conversation-session-v4-sidebar 抓出）。
      context.v4Gateway?.disposeSession(sessionId);
      context.sessions.delete(sessionId);
      if (draftAgentWorktree) {
        // 拆树在会话完全关闭之后：Bash/子进程可能仍持有 worktree 内 cwd。
        try {
          const removed = await removeAgentWorktree({
            branch: draftAgentWorktree.branch,
            repoRoot: record.workspace.workspacePath,
            worktreePath: draftAgentWorktree.path,
          });
          context.logger?.info("ZCode Protocol v4 draft worktree removed", {
            event: "v4.agent_worktree.draft_removed",
            branch: draftAgentWorktree.branch,
            module: "bootstrap.zcode_protocol",
            removedBranch: removed.removedBranch,
            removedWorktree: removed.removedWorktree,
            sessionId,
            worktreePath: draftAgentWorktree.path,
          });
        } catch (error) {
          // 尽力清理：失败不阻断 close ACK；残留由用户手动清理或后续 prune 收口。
          context.logger?.warn("ZCode Protocol v4 draft worktree removal failed", {
            error: error instanceof Error ? error.message : String(error),
            event: "v4.agent_worktree.draft_remove_failed",
            module: "bootstrap.zcode_protocol",
            sessionId,
            worktreePath: draftAgentWorktree.path,
          });
        }
      }
    },
    // createSession 的执行面：record 建立/事件接线/catalog 同步/失败自清理全在旧
    // createSession op 内（半初始化 record 的回收顺序修过 bug，不重复实现）。
    // 语义决策（draft persistence / firstInput 走原生 prompt turn）在原生 handler。
    createSessionRecord: async ({
      workspaceId,
      mcpServers,
      offPeakToolEnabled,
      automationEnabled,
      dynamicWorkflowEnabled,
    }) => {
      // workspaceId 双形态（Workspace Identity 约束）：
      // - 本地工作区 = workspacePath（identity 缺省时的 fallback）；
      // - 远程 pane（跨 workspace 分屏）= 远程 identity
      //   （remote:ssh/wsl/docker:...:<path>，UI buildRemoteWorkspaceIdentity 构造）。
      //   经统一解析工具还原真实 workspacePath 作 workingDirectory——CLI 本就跑在
      //   远端机器上，path 即本机路径；identity 原样保留进 workspace ref
      //   （workspaceKey = identity，sessions-index topic / 隔离语义不变）。
      // shared parser 统一兼容 WSL legacy 与显式 user identity；非远程格式继续按
      // 本地 workspacePath 处理。
      const created = await createSessionRecordForV4(context, {
        workspace: resolveWorkspaceRefFromId(workspaceId),
        // 一律 deferred（draft 不进 sqlite）；提升时机归原生 prompt-turn。
        persistence: "deferred",
        // MCP 是 runtime 创建期配置；v4 createSession 必须与 legacy
        // session/create 等价透传，否则创建的 session 永远不会启动这些工具。
        mcpServers,
        // Off-Peak 工具面 flag 同为 runtime 创建期配置，必须随 create 进入 record。
        ...(offPeakToolEnabled === true ? { offPeakToolEnabled: true } : {}),
        // Dynamic Workflow 会话工具开关同为 runtime 创建期配置：
        // v4 createSession 必须与 legacy session/create 等价透传，否则无界面创建的会话
        // 会绕过 Host 的用户设置同步。
        ...(dynamicWorkflowEnabled === true ? { dynamicWorkflowEnabled: true } : {}),
        // 定时任务（Cron）会话工具开关同理。
        ...(automationEnabled === true ? { automationEnabled: true } : {}),
      });
      return { sessionId: created.sessionId };
    },
    createSelectionSideSession: async (sessionId, options) => {
      const record = context.sessions.get(sessionId);
      if (!record) throw new Error("proto.sessionNotFound");
      const modelSelection = cloneModelSelection(
        options.modelSelection ?? record.app.runtime.getSessionModelSelection(),
      );
      const fork = await record.app.runtime.createSelectionSideConversation({
        modelSelection,
        sourceCommandId: options.sourceCommandId,
        revisionAtDecision: options.revisionAtDecision,
        traceContext: record.traceContext,
      });
      await registerCommittedForkBestEffort(context, record, fork, {
        commandId: options.sourceCommandId,
        runtimeConfig: {
          mode: record.app.getMode(),
          model: modelSelection ? `${modelSelection.providerId}/${modelSelection.modelId}` : "",
          ...(modelSelection?.options?.reasoningLevel
            ? { thoughtLevel: modelSelection.options.reasoningLevel }
            : {}),
          followupMode: context.v4Gateway?.getSessionFollowupMode(sessionId) ?? "queue",
          // side chat 是显式新建会话：语言按「创建时快照」随命令携带；缺省回退继承父会话。
          ...(options.language ? { language: options.language } : {}),
        },
        inheritLatestTarget: false,
      });
      return { sessionId: String(fork.forkedSessionId) };
    },
    // running stable fork：只走 core transcript copy，再注册 child record。父 runtime、queue、
    // background/continuation inbox 与 shared workspace 均不读取、不停止、不复制。
    forkStableConversation: async (sessionId, options) => {
      const { goalBoundary, revisionAtDecision, sourceCommandId, target } = options;
      const record = context.sessions.get(sessionId);
      if (!record) throw new Error("proto.sessionNotFound");
      const store = context.deps.sessionStore;
      if (!store) throw new Error("fault.command.stableForkStoreUnavailable");
      // boundary 定位点读（入口清单 #32）：只需该条 assistant 的模型/档位字段。
      const boundary = await store.messageWithParts({
        sessionID: sessionId as SessionId,
        messageID: target.boundaryMessageId as MessageId,
      });
      if (boundary?.info.role !== "assistant") {
        throw new Error("guard.forkTargetAmbiguous");
      }
      const modelSelection = modelSelectionWithOptionFallback(
        boundary.info.providerId && boundary.info.modelId
          ? {
              providerId: boundary.info.providerId,
              modelId: boundary.info.modelId,
              ...(boundary.info.reasoningLevel
                ? { options: { reasoningLevel: boundary.info.reasoningLevel } }
                : {}),
            }
          : undefined,
        cloneModelSelection(record.app.runtime.getSessionModelSelection()),
      );
      const fork = await record.app.runtime.forkStableConversationAtMessage({
        modelSelection,
        target,
        goalBoundary,
        sourceCommandId,
        revisionAtDecision,
        traceContext: record.traceContext,
      });
      await registerCommittedForkBestEffort(context, record, fork, {
        commandId: sourceCommandId,
        runtimeConfig: {
          mode: stableForkMode(boundary.info.mode, record.app.getMode()),
          model: modelSelection ? `${modelSelection.providerId}/${modelSelection.modelId}` : "",
          ...(modelSelection?.options?.reasoningLevel
            ? { thoughtLevel: modelSelection.options.reasoningLevel }
            : {}),
          // 语言属环境配置：fork 重新快照 fork 那一刻的界面语言，不继承父会话；
          // 缺省（旧客户端）由 registerForkedSession 回退继承。
          ...(options.language ? { language: options.language } : {}),
        },
        // core 已按 copied message/verifier 边界复制 goal；禁止再用 parent 当前 target 覆盖。
        inheritLatestTarget: false,
      });
      return { forkedSessionId: String(fork.forkedSessionId) };
    },
    forkConversationBeforeInput: async (sessionId, { editTarget, envelope, admission }) => {
      const record = context.sessions.get(sessionId);
      if (!record) throw new Error("proto.sessionNotFound");
      const store = context.deps.sessionStore;
      if (!store) throw new Error("fault.command.stableForkStoreUnavailable");
      // 目标定位点读（入口清单 #32）：只需该条 user 的模型选择与 anchor。
      const targetMessage = await store.messageWithParts({
        sessionID: sessionId as SessionId,
        messageID: editTarget.transcriptMessageId as MessageId,
      });
      if (targetMessage?.info.role !== "user") {
        throw new Error("guard.latestQueryEditOnly");
      }
      const modelSelection = modelSelectionWithOptionFallback(
        cloneModelSelection(targetMessage.info.modelSelection),
        cloneModelSelection(record.app.runtime.getSessionModelSelection()),
      );
      // 事件面定位窄查（清单 E3）：只消费 TurnStarted 首命中与其前最后一个
      // TargetChanged；两类保序过滤与旧整包 find/filter 逐条等价。缺窄查能力
      // 显式报错，禁止回落全量整包。
      if (!record.eventStore.eventsByType) {
        throw new Error("guard.forkTargetAmbiguous");
      }
      const events = await record.eventStore.eventsByType({
        sessionID: sessionId as SessionId,
        types: [SessionEventType.TurnStarted, SessionEventType.TargetChanged],
      });
      const targetStarted = events.find(
        (event) =>
          event.type === SessionEventType.TurnStarted &&
          String((event.payload as { messageId?: unknown }).messageId ?? "") ===
            editTarget.transcriptMessageId,
      );
      const priorTargetChange = targetStarted
        ? events
            .filter(
              (event) =>
                event.sequenceNumber < targetStarted.sequenceNumber &&
                event.type === SessionEventType.TargetChanged,
            )
            .at(-1)
        : undefined;
      const forkedSessionId = String(createSessionId());
      const input = resolveInputCommandForAdmission(
        envelope,
        forkedSessionId,
        (sourceSessionId, target, action) =>
          context.v4Gateway?.resolveRowActionTarget(sourceSessionId, target, action) ?? null,
      );
      if (!input) throw new Error("fault.command.forkInputAdmissionMissing");
      const initialInput = buildForkInitialInput(envelope, forkedSessionId, admission, input);
      let goalBoundary: StableForkGoalBoundaryMetadata | null = priorTargetChange
        ? (() => {
            const target = (priorTargetChange.payload as { target?: unknown }).target;
            return target
              ? {
                  kind: "snapshot" as const,
                  target: target as Extract<
                    StableForkGoalBoundaryMetadata,
                    { kind: "snapshot" }
                  >["target"],
                  verificationEntryIds: [],
                }
              : { kind: "none" as const };
          })()
        : null;
      if (goalBoundary?.kind === "snapshot" && store.sessionEntries && targetStarted) {
        const targetId = goalBoundary.target.targetID;
        const boundaryTime = targetStarted.timestamp.getTime();
        const entries = await store.sessionEntries({
          sessionID: sessionId as SessionId,
          type: SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION,
        });
        goalBoundary = {
          ...goalBoundary,
          verificationEntryIds: entries.flatMap((entry) => {
            const data = entry.data as { payload?: { targetId?: unknown } };
            return entry.time.updated <= boundaryTime && data.payload?.targetId === targetId
              ? [entry.id]
              : [];
          }),
        };
      }
      if (!goalBoundary) {
        // 无事件面先验时的回退（入口清单 #32）：在目标之前自尾向前分块找最近
        // assistant，取其 anchor.goalBoundary，与旧整包 slice+reverse 语义一致。
        // 事件面已按类型窄查（见上方 TurnStarted/TargetChanged）；此处仅当事件面无先验时回退。
        if (!store.orderedMessageIds || !store.messagesPage) {
          throw new Error("guard.forkTargetAmbiguous");
        }
        const orderedMessageIds = store.orderedMessageIds.bind(store);
        const messagesPage = store.messagesPage.bind(store);
        const allIds = await orderedMessageIds({ sessionID: sessionId as SessionId });
        const targetIndex = allIds.indexOf(String(targetMessage.info.id));
        if (targetIndex < 0) throw new Error("guard.forkTargetAmbiguous");
        let previousAssistant: MessageWithParts | null = null;
        for (let end = targetIndex; end > 0 && previousAssistant === null; ) {
          const start = Math.max(0, end - 32);
          const slice = allIds.slice(start, end);
          const page = await messagesPage({
            sessionID: sessionId as SessionId,
            messageIds: slice,
            limit: slice.length,
          });
          for (let index = page.length - 1; index >= 0; index--) {
            if (page[index]!.info.role === "assistant") {
              previousAssistant = page[index]!;
              break;
            }
          }
          end = start;
        }
        goalBoundary = previousAssistant?.info.anchor?.goalBoundary ?? null;
        if (!previousAssistant) goalBoundary = { kind: "none" };
      }
      if (!goalBoundary) {
        throw new Error("guard.forkTargetAmbiguous");
      }
      const fork = await record.app.runtime.forkConversationBeforeMessage({
        modelSelection,
        forkedSessionId: forkedSessionId as SessionId,
        targetMessageId: targetMessage.info.id,
        targetProductTurnId: editTarget.productTurnId,
        targetTranscriptTurnId: String(
          targetMessage.info.anchor?.turnId ?? editTarget.productTurnId,
        ),
        sourceCommandId: envelope.commandId,
        initialInput,
        commandFact: {
          parentSessionId: sessionId,
          sourceCommandId: envelope.commandId,
          ack: {
            commandId: envelope.commandId,
            status: "accepted",
            revisionAtDecision: envelope.baseRevision ?? 0,
            result: {
              type: "editUserQuery",
              disposition: "fork",
              sessionId: forkedSessionId,
            },
          },
          metadata: {
            parentSessionId: sessionId,
            sourceCommandId: envelope.commandId,
            editTarget,
          },
        },
        // 严格取 TurnStarted 之前的 TargetChanged 或上一稳定 assistant anchor；禁止
        // 把 parent 当前（可能正由被编辑 goal 写入）的 target 冒充 input 前状态。
        goalBoundary,
        traceContext: record.traceContext,
      });
      await registerCommittedForkBestEffort(context, record, fork, {
        commandId: envelope.commandId,
        runtimeConfig: {
          mode: record.app.getMode(),
          model: modelSelection ? `${modelSelection.providerId}/${modelSelection.modelId}` : "",
          ...(modelSelection?.options?.reasoningLevel
            ? { thoughtLevel: modelSelection.options.reasoningLevel }
            : {}),
        },
        inheritLatestTarget: false,
      });
      return { forkedSessionId: String(fork.forkedSessionId) };
    },
    recordForkStartFailure: async (sessionId, envelope, error) => {
      await recordForkStartFailureBestEffort(context, sessionId, envelope, error, {
        parentSessionId: String(envelope.sessionId ?? ""),
      });
    },
  };
  // 命令中心一次性 AI 历史搜索的宿主能力（docs/specs/command-center-ai-history-search.md）。
  // 挂在字面量之外：startPromptTurn 需要完整的 coreHost，而字面量构造期间引用自身会涉
  // 及未初始化的 const。接口上两者都是可选过渡钩子，语义一致。
  // 新建独立隐藏会话 = 独立排队闸门：当前对话的 CommandInbox/queue 不参与这次 admission，
  // 不会改变任何可见会话的 turn 运行态。模型用 UI 随命令下发的发起时工作区当前模型
  // （缺席时回退 CLI 配置默认）；setModel 守卫禁止改隐藏会话语义，创建期钉死是唯一机会。
  // 组意图与 model 互斥（payload schema）：创建隐藏会话后的启动编排统一走
  // runAiHistorySearchTurn（与测试同一入口），保证组拒绝不启动、成功最低档、
  // 终态先刷帧再回收只有这一条执行路径。
  coreHost.startAiHistorySearch = async ({
    workspaceId,
    query,
    language,
    model,
    modelGroupIntent,
    sourceCommandId,
  }) => {
    const record = await createAiHistorySearchRecordForV4(context, {
      workspace: resolveWorkspaceRefFromId(workspaceId),
      ...(model ? { model } : {}),
    });
    return runAiHistorySearchTurn(context, coreHost, record, {
      query,
      ...(language === undefined ? {} : { language }),
      ...(modelGroupIntent === undefined ? {} : { modelGroupIntent }),
      sourceCommandId,
    });
  };
  // 中止一次性搜索运行并删除隐藏会话；幂等，会话已回收时 noop 成功。
  coreHost.cancelAiHistorySearch = async (searchSessionId) => {
    const record = context.sessions.get(searchSessionId);
    if (!record) return;
    if (record.taskType !== "ai_history_search") {
      // 非隐藏会话 id：拒绝误杀普通会话（调用方编程错误就地暴露）。
      throw new Error("fault.command.aiHistorySearchSessionMismatch");
    }
    try {
      // 与 stop 命令同双轨：先打断 runtime 前台执行，再 abort 外层 controller。
      // 不带 expectedForegroundExecutionId——隐藏会话只有这一轮，不存在误杀新轮。
      await record.app.runtime?.stopActiveForegroundExecution?.({
        reason: "ai history search cancelled",
      });
    } catch {
      // 中止失败不阻断回收：close 会连 runtime 一起释放。
    }
    try {
      record.activeAbortController?.abort(new Error("ai history search cancelled"));
    } catch {
      // 同上，继续回收。
    }
    const closeSession = coreHost.closeSession ?? (async () => undefined);
    await closeAiHistorySearchSession(context, closeSession, searchSessionId, "cancelled");
  };
  nativeExecutor = new V4CommandExecutor(coreHost);
  const loadStoredSessionSummaries = async (
    workspaceId: string,
    legacyTaskIds?: readonly string[],
  ) => {
    // 未加载会话的轻量摘要：store 元信息 → SessionSummary（phase 取空闲完成态默认、
    // sessionEnded=true 对齐 「成功轮收口即 true」口径；加载后的准确
    // phase/preview/backgroundWork 由 gateway 用 live 投影覆盖）。
    // workspaceKey 的本地 fallback = workspacePath，故用它作 listSessions 的 directory 过滤。
    if (!context.deps.sessionStore) return [];
    try {
      // 远端 sessions-index 的 workspaceId 是隔离 identity，而 session store 的
      // directory 是实际文件路径。查询必须同时带路径和 identity；否则同一路径下其他
      // authority 的会话会被误标成当前 workspace。legacy 空 identity 不能只凭路径
      // claim，只允许使用 host task-index 给出的精确 taskId 归属证明。
      const parsedRemote = parseRemoteWorkspaceIdentity(workspaceId);
      const persistedWorkspacePath = parsedRemote?.workspacePath ?? workspaceId;
      if (
        parsedRemote &&
        legacyTaskIds &&
        legacyTaskIds.length > 0 &&
        context.deps.sessionStore.claimLegacySessionWorkspace
      ) {
        try {
          const claimedCount = await context.deps.sessionStore.claimLegacySessionWorkspace({
            sessionIDs: legacyTaskIds as SessionId[],
            directory: persistedWorkspacePath,
            workspaceID: workspaceId as WorkspaceId,
          });
          if (claimedCount > 0) {
            context.logger?.info("legacy remote sessions claimed by task-index allowlist", {
              claimedCount,
              event: "zcode_protocol.v4.sessions_index_legacy_remote_claimed",
              module: "bootstrap.zcode_protocol",
              workspaceId,
            });
          }
        } catch (error) {
          // claim 只是旧数据兼容步骤；失败后仍要读取已有完整 identity 的会话。
          // 后续携带 allowlist 的订阅会再次进入这里，不能用失败结果封死迁移。
          context.logger?.warn("legacy remote sessions claim failed; continuing strict load", {
            error: error instanceof Error ? error.message : String(error),
            event: "zcode_protocol.v4.sessions_index_legacy_remote_claim_failed",
            module: "bootstrap.zcode_protocol",
            workspaceId,
          });
        }
      }
      const stored = await context.deps.sessionStore.listSessions({
        directory: persistedWorkspacePath,
        includeArchived: false,
        limit: 200,
        // parentID 只表达会话层级，不能作为左侧任务 membership。
        // 显式 fork 必然带 parentID，但重启后仍应由 taskType 投影进 sessions-index。
        taskTypes: [...TASK_LIST_SESSION_TYPES],
        workspaceID: parsedRemote ? (workspaceId as WorkspaceId) : null,
      });
      return stored.map((session) => ({
        sessionId: String(session.id),
        workspaceId,
        ...(session.parentID ? { parentSessionId: String(session.parentID) } : {}),
        title: session.title ?? "",
        titleSource: normalizeStoredTitleSource(session.titleSource),
        phase: "completedSuccess" as const,
        sessionEnded: true,
        hasBackgroundWork: false,
        // 轮次发布时落盘的描边提示：未加载会话的圈靠它跨进程恢复。
        // undefined（旧会话未落盘）不带字段，与「没有计划卡」同表现。
        ...(session.lastTurnHasPlanCard ? { lastTurnHasPlanCard: true } : {}),
        lastActivityAt: session.time?.updated ?? 0,
        // 冷启动只透传持久权威值；旧会话缺失时不带键，由 UI 回退通用活动时间。
        ...(session.timelineActivityAt !== undefined && session.timelineActivityAt > 0
          ? { timelineActivityAt: session.timelineActivityAt }
          : {}),
        createdAt: session.time?.created ?? 0,
      }));
    } catch (error) {
      context.logger?.warn("sessions-index stored summaries failed", {
        error: error instanceof Error ? error.message : String(error),
        event: "zcode_protocol.v4.sessions_index_stored_failed",
        module: "bootstrap.zcode_protocol",
      });
      return [];
    }
  };
  // 存储扫描 host 的 dispose 经 gateway 挂进 server 既有清理链
  // （disposeProjections → gateway.dispose），不在 server 另开生命周期。
  const sessionStorageWarningHost = createSessionStorageWarningHost(context);
  return new ConversationV4Gateway({
    ...sessionStorageWarningHost,
    disposeStorageWarningHost: () => sessionStorageWarningHost.dispose(),
    // 恢复材料作用域显式清理（docs/specs/cold-resume-material-dedup.md）：网关在
    // disposeSession/deactivateSession 时按会话删除、dispose 时全量清空；
    // 作用域只存读取器闭包，不存整包。
    disposeSessionMaterial: (sessionId) => {
      resumeMaterialScope.delete(sessionId);
      resumeDerivedFactsScope.delete(sessionId);
    },
    disposeResumeMaterialScope: () => {
      resumeMaterialScope.clear();
      resumeDerivedFactsScope.clear();
    },
    cliVersion: context.deps.version,
    sessionExists: (sessionId) => context.sessions.has(sessionId),
    onDebug: (message) => log?.debug(message),
    onTargetCompleted: (sessionId) => {
      const record = context.sessions.get(sessionId);
      if (!record) return;
      // background task-notification 的 goal verifier 不经过 v4 prompt 的
      // finally/afterLegacyStateMutation；TargetChanged(complete) 虽已提交，future queue
      // 因而没有下一次 mutation 来重评。这里只 detached 触发既有 gate，不能阻塞投影。
      void Promise.resolve()
        .then(() => autoDrainV4QueueIfReady(record))
        .catch((error: unknown) => {
          context.logger?.warn("v4 auto-drain reevaluation after target completion failed", {
            error: error instanceof Error ? error.message : String(error),
            sessionId,
          });
        });
    },
    // Gateway 的单一 READY promise 负责并发与水位；binder 只恢复 runtime。
    resumePersistedSession: async (
      sessionId,
      resumeThoughtLevel,
      workspace?: ZCodeWorkspaceRef,
    ) => {
      const persisted = await context.deps.sessionStore?.getSession(sessionId as SessionId);
      if (!persisted) {
        context.logger?.warn("ZCode Protocol v4 cold resume has no persisted session", {
          activeSessionCount: context.sessions.size,
          event: "zcode_protocol.v4.resume_persisted_missing",
          module: "bootstrap.zcode_protocol",
          sessionId,
        });
        return { status: "notFound" };
      }
      const activated = await activateSessionForResume(context, {
        sessionId,
        // session.path 可能是规范化后的执行 cwd，不能覆盖当前 attachment
        // 已知的 workspace 身份。旧 session 没有 attachment 上下文时仍走原有持久化回退。
        ...(workspace ? { workspace } : {}),
        ...(resumeThoughtLevel ? { thoughtLevel: resumeThoughtLevel } : {}),
      });
      // 代次材料登记本次恢复已解码的活动分支（docs/specs/cold-resume-material-dedup.md：
      // 同一恢复代次每条消息只解码一遍）：core 恢复已解码过同一活动分支，bridge 首帧
      // 投影直接消费登记材料，不再启动第二遍整包解码；未拿到已解码材料的旧调用方
      // 回落同口径有界读取器（仍为分块 id 集组装，禁止回落 store.messages 整包）。
      // 未注册钩子的旧宿主保留成功消费删除语义；生产 bridge 注册 dispose 钩子（见 host 字段）。
      const decodedBranch = activated.decodedActiveBranch;
      if (activated.derivedFacts) {
        resumeDerivedFactsScope.set(sessionId, activated.derivedFacts);
      } else {
        resumeDerivedFactsScope.delete(sessionId);
      }
      resumeMaterialScope.set(sessionId, () =>
        readActiveBranchMessagesBounded(
          context.deps.sessionStore,
          sessionId as SessionId,
          decodedBranch,
        ),
      );
      return { status: "resumed" };
    },
    emitWireFrame: (wire) =>
      context.notify({
        method: V4_NOTIFICATIONS.conversationFrame,
        params: wire,
      }),
    emitLocalTtftFacts: (facts) =>
      context.notify({ method: V4_NOTIFICATIONS.localTtftFacts, params: facts }),
    emitConversationTelemetryFact: (fact) =>
      context.notify({
        method: V4_NOTIFICATIONS.conversationTelemetryFact,
        params: fact,
      }),
    emitCuaPermissionObservation: (observation) =>
      context.notify({
        method: V4_NOTIFICATIONS.cuaPermissionObservation,
        params: observation,
      }),
    // ── config 种子：投影初值 = runtime 真值 ─────────────
    // 覆盖三个种子来源：启动缺省（Workspace 模型偏好 + 项目持久化 mode）、
    // createSession.config（handler 先应用到 runtime 再种）、历史会话 resume
    // （App 恢复结果可以只有模型身份，不能为了投影而绑定半成品执行模型）。
    getSessionMemoryEnabled: (sessionId) => context.sessions.get(sessionId)?.memoryEnabled,
    getSessionConfigSeed: (sessionId) => {
      const record = context.sessions.get(sessionId);
      if (!record) return null;
      const selection =
        record.app.runtime.getSessionModelSelection() ?? record.restoredModelSelection;
      const sessionLanguage = sessionLanguageSchema.safeParse(
        record.app.runtime.getSessionLanguage(),
      );
      const mode = record.app.getMode();
      // 计划执行目标由 runtime 唯一派生/持久化，投影种子只透传；非 Plan 不携带。
      const planExecuteMode = mode === "plan" ? record.app.runtime.getPlanExecuteMode() : undefined;
      return {
        modelSelection: cloneModelSelection(selection),
        provider: selection?.providerId ?? "",
        model: selection?.modelId ?? "",
        thought: selection?.options?.reasoningLevel ?? "",
        thoughtLevels: selection
          ? (record.app
              .listModels()
              .find(
                (model) =>
                  model.ref.providerId === selection.providerId &&
                  model.ref.modelId === selection.modelId,
              )
              ?.reasoning?.levels.map((level) => level.value) ?? [])
          : [],
        mode,
        ...(planExecuteMode ? { planExecuteMode } : {}),
        planEnabled: record.app.runtime.getPlanEnabled(),
        readOnlyEnabled: record.app.runtime.getReadOnlyEnabled(),
        // 会话语言无事件通道，投影只能靠种子；未知时（含旧会话与非法值）不注入，
        // 让 config.language 保持缺席，消费方回退通用文案。
        ...(sessionLanguage.success ? { language: sessionLanguage.data } : {}),
        ...(record.app.runtime.lastPermissionGrantId
          ? { permissionGrant: { interactionId: record.app.runtime.lastPermissionGrantId } }
          : {}),
      };
    },
    getSessionUsageSeed: async (sessionId) => {
      const record = context.sessions.get(sessionId);
      if (!record) return null;
      const usageFacts = await readSessionContextUsage(context, sessionId);
      // usage seed 会在 hydration 后再次覆盖首帧分母；必须与合成事件
      // 使用同一份当前模型 registry 真值，不能把旧 runtime projection 的窗口写回来。
      return sessionUsageSeedFromRuntimeContextUsage(
        usageFacts?.contextUsage,
        resolveSessionModelContextWindow(context, record),
        usageFacts?.cumulativeUsage,
      );
    },
    // ── sessions-index hooks（workspace 分桶 + 冷启动 store 种子）──────────
    getSessionWorkspaceId: (sessionId) => {
      const record = context.sessions.get(sessionId);
      return !record || !isTaskListSessionType(record.taskType)
        ? null
        : record.workspace.workspaceKey;
    },
    getSessionIndexMeta: (sessionId) => {
      const record = context.sessions.get(sessionId);
      if (!record) return null;
      return {
        createdAt: record.createdAt,
        lastActivityAt: record.updatedAt,
        // 内存记录没有时间线时间（如旧记录）时不带键，网关不得用当前时钟补值。
        ...(record.timelineActivityAt !== undefined && record.timelineActivityAt > 0
          ? { timelineActivityAt: record.timelineActivityAt }
          : {}),
        ...(record.parentSessionId ? { parentSessionId: String(record.parentSessionId) } : {}),
      };
    },
    listWorkspaceSessionIds: (workspaceId) =>
      [...context.sessions.values()]
        .filter(
          (record) =>
            isTaskListSessionType(record.taskType) && record.workspace.workspaceKey === workspaceId,
        )
        .map((record) => record.app.sessionId),
    // draft 判定：deferred = 未发首条输入（prompt-turn 首发提升为 immediate）。
    // 旧 workspace prepare 预建的 deferred 会话不得以「新任务」漏进侧栏列表。
    isDraftSession: (sessionId) => context.sessions.get(sessionId)?.persistence === "deferred",
    // ── workspace-config hook（配置目录订阅种子；live session 快路径，避免临时 app）──
    getWorkspaceConfig: (workspaceId) => buildLiveWorkspaceConfigStateV4(context, workspaceId),
    getStoredSessionSummaries: loadStoredSessionSummaries,
    refreshLegacySessionSummaries: (workspaceId, legacyTaskIds) =>
      parseRemoteWorkspaceIdentity(workspaceId)
        ? loadStoredSessionSummaries(workspaceId, legacyTaskIds)
        : null,
    // 描边提示落盘：gateway 在值翻转时调用一次。窄写单语句、值未变无变更；
    // 提示性事实，写失败只 warn，不阻断 sessions-index 发布。
    persistLastTurnPlanCard: (sessionId, lastTurnHasPlanCard) => {
      const store = context.deps.sessionStore;
      if (!store?.setSessionLastTurnPlanCard) return;
      void store
        .setSessionLastTurnPlanCard({ sessionID: sessionId as SessionId, lastTurnHasPlanCard })
        .catch((error: unknown) => {
          context.logger?.warn("sessions-index plan card hint persist failed", {
            error: error instanceof Error ? error.message : String(error),
            event: "zcode_protocol.v4.sessions_index_plan_card_persist_failed",
            module: "bootstrap.zcode_protocol",
            sessionId,
          });
        });
    },
    // 回落面已清零（20 命令全部原生）：supports 未命中（未知命令类型）→
    // notImplemented → ACK failed fault.command.notImplemented。
    executeCommand: (envelope, admission) =>
      nativeExecutor.supports(envelope.type)
        ? nativeExecutor.execute(envelope, admission)
        : Promise.reject(new V4CommandNotImplementedError(envelope.type)),
    admitCommandInput: async (envelope, admission) => {
      // 仅隐藏 composer 不能阻止旧 child 标签页续聊。类型准入必须早于
      // ledger/输入历史写入；detached child 没有 record 时只查元数据，不激活第二个 runtime。
      if (
        envelope.sessionId &&
        (isConversationInputAdmissionCommand(envelope.type) ||
          envelope.type === "resumeGoal" ||
          envelope.type === "sendQueuedNow" ||
          envelope.type === "forkAssistant" ||
          envelope.type === "createSelectionSideSession")
      ) {
        const taskType =
          context.sessions.get(envelope.sessionId)?.taskType ??
          (await context.deps.sessionStore?.getSession(envelope.sessionId as SessionId))?.taskType;
        if (taskType === "subagent_child") {
          throw Object.assign(new Error("Subagent sessions are read-only"), {
            reasonCode: "guard.subagentReadOnly",
          });
        }
      }
      if (!isConversationInputAdmissionCommand(envelope.type)) return null;
      if (!envelope.sessionId) return null;
      return (await coreHost.admitInputCommand?.(envelope, envelope.sessionId, admission)) ?? null;
    },
    cancelCommandInput: async (envelope, queueItemId, reason) => {
      if (!envelope.sessionId) return;
      await coreHost.cancelInputCommand?.(envelope.sessionId, queueItemId, reason);
    },
    terminateTurnForProjectionFault: (sessionId, reasonCode) => {
      const record = context.sessions.get(sessionId);
      const controller = record?.activeAbortController;
      if (!controller || controller.signal.aborted) return;
      // 投影越过 16MiB 后继续生成只会让所有后续 snapshot 都无法编码。
      // gateway 先原子拒绝越界事件并登记 protocol fault，再单次调用这里中止模型 turn；
      // abort 的正常终态负责释放 active lock，不能在 gateway 里越层伪造 TurnError。
      controller.abort(createExternalTurnFaultError(reasonCode));
    },
    // commands/query 持久化 fallback：同 session 首次查询惰性建索引，后续四个来源
    // 共用该索引；anchor/marker/child/discarded 写入走 record 增量更新。
    lookupTranscriptCommand: (key) =>
      key.sessionId === null
        ? lookupGlobalCreateSessionCommand(context.deps.sessionStore, key.commandId)
        : persistentCommands.lookup("transcript", key),
    lookupTimelineCommand: (key) => persistentCommands.lookup("timeline", key),
    lookupChildCommand: (key) => persistentCommands.lookup("child", key),
    lookupDiscardedCommand: (key) => persistentCommands.lookup("discarded", key),
    invalidatePersistentCommandFacts: (sessionId) => persistentCommands.invalidate(sessionId),
    // gateway 已完成逐片总量/checksum 校验，只把完整 bytes 原子写 artifact。
    putSessionAttachment: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.attachment.sessionNotFound: ${sessionId}`);
      }
      return record.app.writePromptAttachment(input);
    },
    readBackgroundBashOutput: (sessionId, workId) =>
      readBackgroundBashOutputFromOwner(context, sessionId, workId),
    // 沙盒控制台只读快照：只读现存 record，不恢复冷会话；record 缺席回 unavailable。
    readSandboxConsole: async (sessionId) => {
      const live = context.sessions.get(sessionId);
      if (!live) return { kind: "unavailable", sessionId } as const;
      return live.app.readSandboxConsole(sessionId);
    },
    // 沙盒活实例存在性投影：只读 hasLiveInstance。会话 record 在即可问 runtime；
    // facade 缺方法时回 unsupported（不是实例死了），让面板按工具卡证据先开门。
    readSandboxStatus: async (sessionId) => {
      const live = context.sessions.get(sessionId);
      if (!live) return { kind: "unavailable", sessionId } as const;
      if (!live.app.readSandboxStatus) return { kind: "unsupported", sessionId } as const;
      return live.app.readSandboxStatus(sessionId);
    },
    readSessionAttachment: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.attachment.sessionNotFound: ${sessionId}`);
      }
      return record.app.readPromptAttachment(input);
    },
    statSessionAttachment: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.attachment.sessionNotFound: ${sessionId}`);
      }
      if (!record.app.statPromptAttachment) {
        throw new Error("fault.attachment.statUnsupported");
      }
      return record.app.statPromptAttachment(input);
    },
    resolveSessionAttachmentPreviewSource: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.attachment.sessionNotFound: ${sessionId}`);
      }
      return record.app.resolvePromptAttachmentPreviewSource(input);
    },
    getConversationFileChanges: async (sessionId, _targetRowId, messageIds, targetTurnId) => {
      const record = await resolveConversationBackingRecord(context, sessionId);
      if (!record) {
        throw new Error(`fault.fileChanges.sessionNotFound: ${sessionId}`);
      }
      return readConversationFileChanges(record, sessionId, messageIds, targetTurnId);
    },
    // 会话计划目录：读计划目录是运行时的知识（workspaceRoot 与会话计划子目录的位置），
    // 所以协议层不碰文件系统，转发给 runtime。无文件系统通道时 runtime 自己回空数组。
    listSessionPlanEntries: async (sessionId) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.planEntries.sessionNotFound: ${sessionId}`);
      }
      if (typeof record.app.runtime.listSessionPlanEntries !== "function") {
        throw new V4CapabilityUnsupportedError("listSessionPlanEntries", sessionId);
      }
      // 经 runtime 调用（不可解构：实现依赖 this 绑定）。
      return record.app.runtime.listSessionPlanEntries();
    },
    // dwf 事件日志：能力在 app 上（run service 构造成功才有），缺席时不在这里兜底成空页——
    // gateway 会回结构化的能力不支持错误，让 renderer 能区分"没有事件"与"没有这个能力"。
    listDynamicWorkflowRunEvents: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.workflowRunEvents.sessionNotFound: ${sessionId}`);
      }
      if (!record.app.listDynamicWorkflowRunEvents) {
        throw new V4CapabilityUnsupportedError("listDynamicWorkflowRunEvents", sessionId);
      }
      // 经 app 调用（不可解构：实现可能依赖 this 绑定）。
      return record.app.listDynamicWorkflowRunEvents(input);
    },
    // workflow run 枚举：能力条件同上（run service 构造成功才有）。
    listDynamicWorkflowRuns: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.workflowRuns.sessionNotFound: ${sessionId}`);
      }
      if (!record.app.listDynamicWorkflowRuns) {
        throw new V4CapabilityUnsupportedError("listDynamicWorkflowRuns", sessionId);
      }
      // 经 app 调用（不可解构：实现可能依赖 this 绑定）。
      return record.app.listDynamicWorkflowRuns(input);
    },
    // dwf 用户面产物的三个读面：能力条件同上。
    // ⚠ 术语：artifact = 脚本经 `artifact.*` 发布给用户看的产出，不是 run 的顶层返回值。
    listDynamicWorkflowRunArtifacts: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.workflowRunArtifacts.sessionNotFound: ${sessionId}`);
      }
      if (!record.app.listDynamicWorkflowRunArtifacts) {
        throw new V4CapabilityUnsupportedError("listDynamicWorkflowRunArtifacts", sessionId);
      }
      return record.app.listDynamicWorkflowRunArtifacts(input);
    },
    listDynamicWorkflowRunArtifactItems: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.workflowRunArtifactData.sessionNotFound: ${sessionId}`);
      }
      if (!record.app.listDynamicWorkflowRunArtifactItems) {
        throw new V4CapabilityUnsupportedError("listDynamicWorkflowRunArtifactItems", sessionId);
      }
      return record.app.listDynamicWorkflowRunArtifactItems(input);
    },
    readDynamicWorkflowRunArtifact: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.workflowRunArtifactRead.sessionNotFound: ${sessionId}`);
      }
      if (!record.app.readDynamicWorkflowRunArtifact) {
        throw new V4CapabilityUnsupportedError("readDynamicWorkflowRunArtifact", sessionId);
      }
      return record.app.readDynamicWorkflowRunArtifact(input);
    },
    // dwf 工作区 transcript 的两个读面：能力条件同上。
    listDynamicWorkflowRunWorkspaceNodes: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.workflowRunWorkspace.sessionNotFound: ${sessionId}`);
      }
      if (!record.app.listDynamicWorkflowRunWorkspaceNodes) {
        throw new V4CapabilityUnsupportedError("listDynamicWorkflowRunWorkspaceNodes", sessionId);
      }
      return record.app.listDynamicWorkflowRunWorkspaceNodes(input);
    },
    readDynamicWorkflowRunNodeResult: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.workflowRunNodeResult.sessionNotFound: ${sessionId}`);
      }
      if (!record.app.readDynamicWorkflowRunNodeResult) {
        throw new V4CapabilityUnsupportedError("readDynamicWorkflowRunNodeResult", sessionId);
      }
      return record.app.readDynamicWorkflowRunNodeResult(input);
    },
    previewConversationFileRewind: async (sessionId, _targetRowId, messageIds, targetTurnId) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.fileRewindPreview.sessionNotFound: ${sessionId}`);
      }
      return previewConversationFileRewind(record, messageIds, targetTurnId);
    },
    // 冷订阅不再在 eventStore / transcript 之间 XOR。message/part
    // 是已完成正文权威，session_entry 只补 legacy goal，内存事件只补
    // 未持久 in-flight 和 queue/permission/control 等 ephemeral 状态。
    loadPersistedEvents: async (sessionId) => {
      // 恢复材料作用域：resume 已登记代次有界读取器时经其分块组装（live-未-READY
      // 路径，与冷恢复共用同一管线与代次材料）；未登记（订阅即唤起的冷路径由
      // ensureResumed 先行恢复并登记）时在当前调用内新建同口径读取器。整包材料
      // 不再跨层直传，store.messages 兜底删除（docs/specs/cold-resume-material-dedup.md）。
      const scopedReader = resumeMaterialScope.get(sessionId);
      const materialFromScope = scopedReader !== undefined;
      const scopedMessages = scopedReader
        ? await scopedReader()
        : await readActiveBranchMessagesBounded(context.deps.sessionStore, sessionId as SessionId);
      // dwf workflow actor / subagent 这类 detached live child 没有自己的 bootstrap
      // record：快照经 resolveConversationBackingRecord 落到父 record 借共享
      // event/artifact store，事件读取仍用 child 自己的 sessionId，sourceEventSeq
      // 仍是 child 的真实水位。
      const snapshot = await loadConversationMemoryEventSnapshot(context, sessionId);
      if (!snapshot) {
        // 诊断：hydrate 预期在 runtime 已由 cold-resume 激活后执行；连父 record 兜底
        // 都落空时，返回空事件会把真实的生命周期竞态伪装成“历史为空”，必须留下明确现场。
        context.logger?.warn("ZCode Protocol v4 hydrate has no active runtime", {
          activeSessionCount: context.sessions.size,
          event: "zcode_protocol.v4.hydrate_runtime_missing",
          module: "bootstrap.zcode_protocol",
          phase: "loadPersistedEvents",
          sessionId,
        });
        return { events: [], synthesized: false, sourceEventSeq: 0 };
      }
      const { record, events, sourceEventSeq } = snapshot;
      const store = context.deps.sessionStore;
      let detachedModeSeed: CollaborationMode | undefined;
      if (!context.sessions.has(sessionId) && store) {
        try {
          // runner 预建的 child 未写 permission.mode，真实模式须从执行状态条目恢复。
          detachedModeSeed = await resolveDetachedChildModeSeed(store, sessionId as SessionId);
        } catch (error) {
          context.logger?.warn("v4 hydrate detached child mode seed read failed", {
            error: error instanceof Error ? error.message : String(error),
            event: "zcode_protocol.v4.hydrate_mode_seed_failed",
            module: "bootstrap.zcode_protocol",
            sessionId,
          });
        }
      }
      const source = await loadPersistedConversationMaterialization({
        memoryEvents: events,
        messages: scopedMessages,
        sessionId,
        ...(store
          ? {
              store: {
                getSession: (id) => store.getSession(id),
                readTarget: (input) => store.readTarget(input),
                ...(store.sessionEntries
                  ? {
                      sessionEntries: (input) =>
                        store.sessionEntries!(input).catch((error) => {
                          context.logger?.warn("v4 hydrate session entries read failed", {
                            error: error instanceof Error ? error.message : String(error),
                            event: "zcode_protocol.v4.hydrate_session_entries_failed",
                            module: "bootstrap.zcode_protocol",
                          });
                          return [];
                        }),
                    }
                  : {}),
              },
            }
          : {}),
      });
      // live ModelComplete.fileChanges 只存在于内存事件；cold merge 以持久
      // transcript 为正文权威时会压掉该事件，而 transcript 本身没有文件摘要字段。
      // workspace checkpoint + artifact 才是跨进程持久事实，这里按 user messageId
      // 重建摘要，再交给 transcript hydration 合成同构 ModelComplete。
      // 摘要读取走恢复读取作用域：同一会话目录只枚举一次（8 worker 并发共享同一
      // 索引，exact miss 刷新一次），store 不支持时按原逐条读取路径执行。
      const summarizeFileChanges = () =>
        buildColdFileChangeSummaries({
          events: source.memoryEvents,
          messageIds: source.messages.map((message) => String(message.info.id)),
          readArtifact: async (snapshotRef) =>
            (await record.app.readToolResultArtifact(snapshotRef)).content,
          onArtifactError: (messageId, error) =>
            context.logger?.warn("v4 cold file change artifact read failed", {
              error: error instanceof Error ? error.message : String(error),
              event: "zcode_protocol.v4.hydrate_file_changes_failed",
              messageId,
              module: "bootstrap.zcode_protocol",
              sessionId,
            }),
        });
      const fileChangeSummariesByMessageId = record.app.runWithArtifactReadScope
        ? await record.app.runWithArtifactReadScope(summarizeFileChanges)
        : await summarizeFileChanges();
      // usage 冷路径 fail-closed（窄链缺能力显式报错，docs/specs/
      // cold-resume-material-dedup.md）只影响 usage 种子本身：失败时记 warn 并
      // 以空种子继续物化，绝不连带丢弃 mode/subagents/sharedContext 等其余
      // 种子。无直属 record 的 detached child 同样走此隔离（usageSeed 为空）。
      // 冷恢复 transcript 不保存模型能力，旧 hydration 自行填 20 万；
      // provider registry 已在 resume 前同步完成，应按恢复/退避后的当前模型精确取值。
      const contextWindow = resolveSessionModelContextWindow(context, record);
      // 同代次派生事实在场时直接消费（恢复段已算过同一批，冷恢复派生事实只算一遍）；
      // 缺席时回落 readSessionContextUsage 既有窄链自算，口径不变。
      const scopedDerivedFacts = resumeDerivedFactsScope.get(sessionId);
      const usageSeed = await readSessionContextUsage(
        context,
        sessionId,
        scopedDerivedFacts ? { derivedFacts: scopedDerivedFacts } : undefined,
      )
        .then((usageFacts) =>
          sessionUsageSeedFromRuntimeContextUsage(
            usageFacts?.contextUsage,
            contextWindow,
            usageFacts?.cumulativeUsage,
          ),
        )
        .catch((error: unknown) => {
          context.logger?.warn("v4 hydrate usage seed read failed", {
            error: error instanceof Error ? error.message : String(error),
            event: "zcode_protocol.v4.hydrate_usage_seed_failed",
            module: "bootstrap.zcode_protocol",
            sessionId,
          });
          return null;
        });
      const merged = mergeColdConversationEvents({
        contextWindow,
        fileChangeSummariesByMessageId,
        memoryEvents: source.memoryEvents,
        messages: source.messages,
        sessionId,
        goalVerificationEntries: source.goalVerificationEntries,
        ...(Object.prototype.hasOwnProperty.call(source, "target")
          ? { target: source.target }
          : {}),
      });
      for (const diagnostic of merged.diagnostics) {
        const fields = {
          ...diagnostic,
          event: "zcode_protocol.v4.hydrate_three_source_merge",
          module: "bootstrap.zcode_protocol",
          sessionId,
        };
        if (
          diagnostic.code === "cold_merge.ambiguous_legacy_turn_preserved" ||
          diagnostic.code === "cold_merge.memory_boundary_preserved" ||
          diagnostic.code === "cold_merge.unclassified_event_preserved"
        ) {
          context.logger?.warn("v4 hydrate preserved ambiguous cold fact", fields);
        } else {
          log?.debug("v4 hydrate merged duplicate cold facts", fields);
        }
      }
      // transcript 可恢复 Agent row，却不能证明 child session 已经落库。
      // 这里在 gateway 的 raw-event buffer 补回前生成校验种子，既排除旧幽灵引用，
      // 又避免异步查询覆盖 seed 之后新到达的 live spawn/stop。
      // 子代理种子走分块窄读收集器（与投影同一条活动分支口径）：rewind/revert
      // 裁掉的 Agent row 投影里没有，seed 收进它们反而会造出幽灵 child 引用；
      // 一律经 readParentSubagentCandidates 分页收集，不再整包读取。
      // 同代次已解码活动分支在场时直接在内存归约（source.messages 已是同一
      // 活动分支视图，与 readParentSubagentCandidates 的存储分块读同口径），
      // 不再为种子启动第三遍整包解码（docs/specs/cold-resume-material-dedup.md）。
      const subagents = await listSessionSubagents(
        context,
        { sessionId, endedLimit: 1 },
        { decodedParentMessages: source.messages },
      );
      // 物化成功即消费作用域材料；失败时保留，下次订阅重试仍可复用。
      // 同代次派生事实同生命周期：成功消费一并删除，不得跨代次留存。
      if (materialFromScope) {
        resumeMaterialScope.delete(sessionId);
        resumeDerivedFactsScope.delete(sessionId);
      }
      return {
        events: merged.events,
        // 与合成事件共用本次查询结果；不在后续回填阶段重新读取另一份容量。
        usageSeed,
        // gateway 旧字段名仍叫 synthesized；这里表示投影已由 durable
        // transcript 重物化，需替换 ingest 抢先建的 cold publisher。
        synthesized: merged.usedDurableTranscript,
        subagentsSeed: {
          revision: subagents.revision,
          childSessionIds: subagents.childSessionIds,
          running: subagents.running,
        },
        ...(source.sharedContextImport ? { sharedContextImport: source.sharedContextImport } : {}),
        ...(detachedModeSeed ? { configSeed: { mode: detachedModeSeed } } : {}),
        sourceEventSeq,
      };
    },
    // raw seq 缺口回填的轻量通道：只回内存事件快照，不触发 transcript 物化
    // （transcript 读取、artifact 摘要、usage 统计、subagent seeds 对补 seq 全是浪费）。
    // synthesized 恒为 false：hydrate 是否由 transcript 反向合成由 gateway 的
    // synthesizedHydrations 记忆判定并 fail-closed，这里不再为判定重读 transcript。
    loadConversationMemoryEvents: async (sessionId) => {
      const snapshot = await loadConversationMemoryEventSnapshot(context, sessionId);
      if (!snapshot) return { events: [], synthesized: false, sourceEventSeq: 0 };
      return {
        events: snapshot.events,
        synthesized: false,
        sourceEventSeq: snapshot.sourceEventSeq,
      };
    },
    onError: (scope, error, errorContext) =>
      context.logger?.warn("ZCode Protocol v4 gateway error", {
        ...errorContext,
        error: error instanceof Error ? error.message : String(error),
        event: "zcode_protocol.v4.gateway_error",
        module: "bootstrap.zcode_protocol",
        scope,
      }),
  });
}
