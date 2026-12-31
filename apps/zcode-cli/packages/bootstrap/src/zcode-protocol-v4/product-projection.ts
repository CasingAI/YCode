import {
  PERMISSION_FULL_ACCESS_OPTION_ID,
  executionModelIdentitySchema,
  submissionModeSchema,
  type SubmissionMode,
} from "@zcode/shared/zcode-protocol-v4";
// ProductProjection —— CLI 权威投影第二 reducer。
// 输入：CLI 事件日志（SessionEvent，权威事实源）；输出：ConversationDelta[]。
// 快照推进复用协议规范 apply（applyConversationDeltas）——投影演进与 delta 流
// 逐字节一致是构造保证，黄金测试再用独立重放交叉验证。
//
// 覆盖：session/turn 生命周期、流式文本/思考、tool call 状态机、
// 权限交互、turn-steer 队列、usage、错误态、迟到终态拒收、
// compact marker、goal 状态机、fork marker。传输外壳（TopicFrame/subscribe）在后续片。
import { CowMap, CowSet, materializeCollection } from "./copy-on-write-collections.js";
import {
  projectToolActivity,
  clearSettledOutputPreviews,
} from "./product-projection-bash-progress.js";
import type {
  CompactLifecyclePayload,
  AssistantFeedbackUpdatedPayload,
  DynamicWorkflowRunProgressPayload,
  HookRunLifecyclePayload,
  ModelCompletePayload,
  ModelNetworkStatusPayload,
  ModelRequestPayload,
  ModelSelectedPayload,
  ModelStreamingPayload,
  ModelUsage,
  PermissionDeniedPayload,
  PermissionRequestedPayload,
  PermissionResolvedPayload,
  PermissionDenialOutcome,
  PlanFileWrittenPayload,
  SessionEvent,
  SessionForkedPayload,
  SessionInputPromotedPayload,
  StreamRecoveryRetryStartedPayload,
  StreamRecoveryStartedPayload,
  TargetChangedPayload,
  TargetCompletionVerificationPayload,
  ToolCallErrorPayload,
  ToolCallResultPayload,
  ToolCallScheduledPayload,
  ToolCallStartedPayload,
  ToolResultDisplayPayload,
  TurnCompletePayload,
  TurnErrorPayload,
  TurnInputIntentMetadata,
  TurnResumedPayload,
  TurnSteerDispatchChangedPayload,
  TurnSteerDiscardedPayload,
  TurnSteerDeliveryChangedPayload,
  TurnSteerDrainedPayload,
  TurnSteerQueuedPayload,
  UserInputAutoResolutionUpdatedPayload,
  WorkspaceHookReviewRequestedPayload,
  WorkspaceHookReviewSettledPayload,
  WorkspaceHookReviewSupersededPayload,
  WorkspaceHookAdmissionUpdatedPayload,
} from "@zcode/contracts";
import {
  AgentType,
  CoreErrorType,
  AMEND_WORKFLOW_TOOL_NAME,
  CREATE_WORKFLOW_TOOL_NAME,
  SessionEventType,
  getModelUsageContextTokens,
} from "@zcode/contracts";
// review 单调性裁决单一来源；projection 只实现“应用策略”（advance/no_current 接受，
// 其余忽略；跨 flow 等 onSessionResumed 清空）。
// （改直连 monotonicity subpath；discovery barrel 的该 re-export
// 会在 packages/ui 的 Desktop 构建链解析失败，App 重启后打不开。）
import { verdictWorkspaceHookReviewRequest } from "@zcode/shared/workspace-hook-review-monotonicity";
import {
  extractPlanStepsFromToolInput,
  extractPlanStepsFromToolOutput,
  isZCodeModelRetryRecoveryProgressPayload,
  isZCodeFileStreamingToolInputPreviewTool,
  parseZCodeBackgroundTaskNotificationText,
  resolveZCodeBackgroundTaskControlKind,
  WORKFLOW_REFINE_PERMISSION_OPTION_ID,
  ZCODE_FILE_STREAMING_TOOL_INPUT_PREVIEW_MIN_INTERVAL_MS,
  zcodeBackgroundTaskNotificationToolUpdateStatus,
  type PlanExecuteMode,
} from "@zcode/shared";
import type {
  AssistantTextRow,
  ApiRetryState,
  BackgroundWorkSummary,
  CuaAppIdentity,
  ConversationDelta,
  ConversationRow,
  ConversationRowTarget,
  ConversationSnapshot,
  GoalState,
  HookExecutionProjection,
  HookInvocationRow,
  PendingInteraction,
  ReasoningRow,
  SessionControl,
  SessionConfigState,
  StatePatch,
  SubagentRow,
  TimelineMarkerPayload,
  TimelineMarkerRow,
  ToolCallDisplay,
  ToolCallRow,
  SessionUsageState,
  RunningSubagentSummary,
  SubagentProjectionState,
  TurnHeaderRow,
  ExecutionModelIdentity,
  TurnWorkSegment,
  WorkSegmentUsage,
  UserInputRow,
  UserInputQuestionPayload,
  QueueItem,
  MutableConversationSnapshotAccumulator,
  WorkflowRunProgressEnvelope,
} from "@zcode/shared/zcode-protocol-v4";
import {
  parseListAppsSnapshot,
  readOfficialCuaAction,
  resolveCuaAppIdentity,
} from "./cua-app-snapshot.js";
import {
  PROTOCOL_V4_LIMITS,
  applyConversationDeltas,
  applyConversationDeltasMutable,
  createMutableConversationSnapshotAccumulator,
  rebuildRowsByTurnId,
  reduceWorkflowRunsState,
  workspaceHookReviewRequestPayloadSchema,
} from "@zcode/shared/zcode-protocol-v4";
import {
  buildToolOutput,
  buildTurnHeaderRow,
  mapCompactMarkerOrigin,
  mapCompactMarkerStatus,
  mapGoalStatus,
  mapTurnResultToHeaderState,
} from "./projection-rows.js";
import {
  HYDRATION_TRACE_ID,
  computeAvailability,
  computeInputRouting,
  createInitialConversationSnapshot,
  deltaBumpsRevision,
} from "./projection-state.js";
import {
  normalizeConversationEvent,
  type CanonicalAssistantSegmentFact,
  type CanonicalModelStream,
  type CanonicalConversationFact,
  type CanonicalOpenSegmentIdentity,
  type CanonicalUserIntentFact,
  type ConversationNormalizationDiagnostic,
} from "./event-normalizer.js";
import {
  buildProtocolPermissionOptions,
  SESSION_ALLOW_PERMISSION_OPTION_KIND,
} from "../permission-options.js";
import { shouldHideInvalidToolCallFromProduct } from "../tool-call-product-visibility.js";

/**
 * 冻结 mode 的协议守门：intent 里冻结的 mode 来自历史日志重放，可能带权限轴移除前
 * 的旧值（build/edit/auto，见 shared 的 normalizeLegacyExecutionMode）。旧值映射不回
 * 三档，撒谎不如不写——非白名单值丢弃该可选字段，行照常下发。原样透传会让整个
 * rowsRange 响应过不了 host 侧 submissionModeSchema 校验（userInput.admissionMode 与
 * turnHeader.intent.mode 同值域），长会话向上翻页整页拉不动。
 */
function frozenSubmissionMode(mode: unknown): SubmissionMode | undefined {
  const parsed = submissionModeSchema.safeParse(mode);
  return parsed.success ? parsed.data : undefined;
}

type HookInvocationRowContent = Omit<
  HookInvocationRow,
  | "actions"
  | "createdAt"
  | "createdAtSeq"
  | "entityId"
  | "productTurnId"
  | "rowId"
  | "turnId"
  | "visibility"
>;

interface PendingSessionHookInvocation {
  firstEvent: SessionEvent;
  content: HookInvocationRowContent;
}

const HOOK_SCRIPT_RUNNERS = new Set([
  "bash",
  "bun",
  "deno",
  "node",
  "node.exe",
  "powershell",
  "pwsh",
  "python",
  "python3",
  "ruby",
  "sh",
  "zsh",
]);
const USER_PROMPT_HOOK_BLOCK_ERROR_TYPE = "hooks_prompt_block";

function unquoteHookDisplayToken(token: string): string {
  if (token.startsWith('"') && token.endsWith('"')) {
    try {
      return JSON.parse(token) as string;
    } catch {
      return token.slice(1, -1);
    }
  }
  if (token.startsWith("'") && token.endsWith("'")) return token.slice(1, -1);
  return token;
}

function hookCommandLabel(commandDisplay: string): string | undefined {
  const tokens = commandDisplay.match(/"(?:\\.|[^"])*"|'[^']*'|\S+/gu) ?? [];
  const executableToken = tokens[0];
  if (!executableToken) return undefined;
  const executable = unquoteHookDisplayToken(executableToken).split(/[\\/]/u).at(-1);
  if (!executable) return undefined;
  const scriptToken = tokens[1];
  if (!HOOK_SCRIPT_RUNNERS.has(executable.toLowerCase()) || !scriptToken) return executable;
  const script = unquoteHookDisplayToken(scriptToken);
  if (!script || script.startsWith("-")) return executable;
  const scriptName = script.split(/[\\/]/u).at(-1);
  return scriptName ? `${executable} · ${scriptName}` : executable;
}

function hookExecutionDisplayName(
  descriptor: NonNullable<HookRunLifecyclePayload["descriptor"]>,
  hookIndex: number,
): string {
  const executable = hookCommandLabel(descriptor.commandDisplay);
  return (
    descriptor.statusMessage?.trim() ||
    (descriptor.pluginName && executable
      ? `${descriptor.pluginName} · ${executable}`
      : descriptor.pluginName || executable) ||
    `Hook #${hookIndex + 1}`
  );
}

/**
 * config 种子：投影初始化/冷恢复后从 runtime 真值注入的初值。
 * 与事件写入路径（ModelSelected / SessionModeChanged）的关系：种子只填「事件尚未
 * 触碰」的字段——日志重放值永远优先（"最终值以日志为准"）。
 */
export interface SessionConfigSeed {
  permissionGrant?: { interactionId: string };
  planEnabled?: boolean;
  readOnlyEnabled?: boolean;
  modelSelection?: ModelSelectedPayload["modelSelection"];
  provider?: string;
  model?: string;
  thought?: string;
  thoughtLevels?: readonly string[];
  mode?: string;
  /**
   * 计划执行目标：仅 mode === "plan" 时有效，缺失按 "yolo" 兼容。
   * 真值由 runtime 派生并持久化，投影种子只透传，不重算、不读 previousMode。
   */
  planExecuteMode?: PlanExecuteMode;
  /**
   * 会话语言（创建时快照的界面语言）。它**没有对应会话事件**，永远由种子注入：
   * 重放日志里不存在会覆盖它的值，因此不需要「事件触碰过就跳过」的守卫。
   */
  language?: SessionConfigState["language"];
}

export interface SessionUsageSeed {
  contextWindow: Omit<NonNullable<SessionUsageState["contextWindow"]>, "maxTokens"> & {
    maxTokens: number | null;
  };
  cumulative?: Partial<SessionUsageState["cumulative"]>;
}

interface ContextWindowProjectionState {
  maxTokens: number | null;
  touchedByEvent: boolean;
  usedTokens: number;
}

export interface SessionSubagentsSeed {
  revision: number;
  childSessionIds: string[];
  running: RunningSubagentSummary[];
}

export interface StableForkCandidate {
  productTurnId: string;
  transcriptTurnId: string;
  startMessageId: string | null;
  boundaryMessageId: string;
}

function cloneSparseModelSelection(
  selection: ModelSelectedPayload["modelSelection"],
): ModelSelectedPayload["modelSelection"] {
  return {
    providerId: selection.providerId,
    modelId: selection.modelId,
    ...(selection.options ? { options: { ...selection.options } } : {}),
  };
}

function sameSparseModelSelection(
  left: ModelSelectedPayload["modelSelection"] | undefined,
  right: ModelSelectedPayload["modelSelection"] | undefined,
): boolean {
  if (!left || !right) return left === right;
  return (
    left.providerId === right.providerId &&
    left.modelId === right.modelId &&
    left.options?.reasoningLevel === right.options?.reasoningLevel
  );
}

export type StableForkCandidateResolution =
  | { ok: true; candidate: StableForkCandidate }
  | {
      ok: false;
      reasonCode:
        | "guard.forkAssistantOnly"
        | "guard.forkTargetNotStable"
        | "guard.forkTargetAmbiguous"
        | "guard.compactOperationLock";
    };

export interface ConversationEditTarget {
  entityId: string;
  productTurnId: string;
  transcriptMessageId: string;
  coveredByStableCompact: boolean;
  intent: {
    kind: "sendText" | "sendGoalCommand";
    text: string;
    sourceCommandId?: string;
    clientId?: string;
    attachments?: CanonicalUserIntentFact["attachments"];
    queueItemId?: string;
    admissionSeq?: number;
    admittedAt?: number;
    requestedDelivery?: "auto" | "startNow" | "queue" | "guide";
    admittedDelivery?: "startNow" | "queue" | "guide";
    fallbackReasonCode?: string;
    modelSelection?: TurnInputIntentMetadata["modelSelection"];
    /** 配置意图层的组身份（docs/specs/model-group.md）；编辑重发据此沿用该轮当年的组。 */
    modelGroupIntent?: TurnInputIntentMetadata["modelGroupIntent"];
    mode?: TurnInputIntentMetadata["mode"];
    planEnabled?: boolean;
    readOnlyEnabled?: boolean;
    provenance?: CanonicalUserIntentFact["provenance"];
  };
}

export type ConversationRowTargetAction =
  | "forkAssistant"
  | "editUserQuery"
  | "retryTurn"
  | "applyFileRewind"
  | "fileChanges"
  | "fileRewindPreview"
  | "setAssistantFeedback";

export type ConversationRowTargetResolution =
  | {
      ok: true;
      action: ConversationRowTargetAction;
      row: ConversationRow;
      editTarget?: ConversationEditTarget;
      messageId?: string;
      messageIds?: string[];
    }
  | {
      ok: false;
      status: "stale" | "rejected";
      reasonCode: "proto.staleTarget" | "guard.actionUnavailable";
    };

// 旧事件没有 retryable 字段；保持历史 UI 的可重试语义，但新事件必须尊重显式 false。
const LEGACY_TURN_ERROR_RECOVERABLE_FALLBACK = true;

function modelRetryReasonCode(
  reason: Extract<ModelNetworkStatusPayload, { type: "model_retry_scheduled" }>["reason"],
): string {
  switch (reason) {
    case "rate_limited":
      return "fault.provider.rateLimited";
    // off-peak 排队（429/3105）语义上就是"上游让我们等"，UI 归入限流可恢复形态。
    case "offpeak_queued":
      return "fault.provider.rateLimited";
    case "provider_overloaded":
    case "server_error":
      return "fault.provider.serverError";
    case "timeout":
      return "fault.network.timeout";
    case "stream_idle_timeout":
      return "fault.network.sseStalled";
    case "stale_connection":
      return "fault.network.sseDisconnected";
    case "network_error":
      return "fault.network.unreachable";
    case "auth_refresh":
    case "reasoning_signature_repair":
      return "fault.provider.requestFailed";
  }
}

function streamRecoveryReasonCode(
  failureKind: StreamRecoveryStartedPayload["failureKind"],
): string {
  switch (failureKind) {
    case "provider_timeout":
      return "fault.network.timeout";
    case "provider_network_error":
      return "fault.network.unreachable";
    case "provider_stream_error":
      return "fault.network.sseDisconnected";
    case "provider_turn_failed":
    case "unknown":
      return "fault.provider.requestFailed";
  }
}

function positiveInteger(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function nonNegativeInteger(value: number, fallback: number): number {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

function sameWorkSegmentUsage(
  left: WorkSegmentUsage | undefined,
  right: WorkSegmentUsage | undefined,
): boolean {
  return (
    left?.toolCallCount === right?.toolCallCount &&
    left?.reasoningDurationMs === right?.reasoningDurationMs
  );
}

/** 旧 runtime 不带用量字段时缺省按 0 处理，不回退已有值。 */
function optionalNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * SubagentStopped / SubagentProgress 载荷只带合计用量；缺失字段时沿用 row 上已有值。
 * 两字段各自独立：任一字段有新值或既有值就写入该字段，不要求两字段齐备——
 * 不发 reasoning 事件的子代理载荷天然不含 totalReasoningDurationMs，
 * 旧的双字段门会让首轮 existing.usage 为空时直接返回 undefined，
 * 工具数再多也进不了父表头（见 docs/specs/conversation-work-segment-usage.md）。
 * 两个字段都没有才回退 existing?.usage；缺席字段永不写成 0（「未知 ≠ 0」）。
 *
 * 逐字段取 `max`：`SubagentProgress` 的中途读数与终态读数来自不同事件序列
 * （中途走 runner 兜底分支、按 toolCallId 去重数工具生命周期事件，终态数
 * TurnComplete 累计），大小关系不保证。取 max 让运行中数字始终是终态数字的
 * 单调前缀，重复投递与乱序到达都不会使状态行回退。
 */
function resolveSubagentRowUsage(
  payload: Record<string, unknown>,
  existing: SubagentRow | undefined,
): WorkSegmentUsage | undefined {
  return maxWorkSegmentUsage(existing?.usage, reportedUsageFromPayload(payload)) ?? existing?.usage;
}

/** 只读载荷里出现的用量字段；缺席字段保持缺席（未知 ≠ 0）。 */
function reportedUsageFromPayload(payload: Record<string, unknown>): WorkSegmentUsage | undefined {
  const toolCallCount = optionalNonNegativeNumber(payload.totalToolUseCount);
  const reasoningDurationMs = optionalNonNegativeNumber(payload.totalReasoningDurationMs);
  if (toolCallCount === undefined && reasoningDurationMs === undefined) return undefined;
  return {
    ...(toolCallCount === undefined ? {} : { toolCallCount }),
    ...(reasoningDurationMs === undefined ? {} : { reasoningDurationMs }),
  };
}

/** 两份用量逐字段取 max；缺席字段沿用另一份的值。 */
function maxWorkSegmentUsage(
  left: WorkSegmentUsage | undefined,
  right: WorkSegmentUsage | undefined,
): WorkSegmentUsage | undefined {
  const toolCallCount = maxOptionalNonNegativeNumber(right?.toolCallCount, left?.toolCallCount);
  const reasoningDurationMs = maxOptionalNonNegativeNumber(
    right?.reasoningDurationMs,
    left?.reasoningDurationMs,
  );
  if (toolCallCount === undefined && reasoningDurationMs === undefined) return undefined;
  return {
    ...(toolCallCount === undefined ? {} : { toolCallCount }),
    ...(reasoningDurationMs === undefined ? {} : { reasoningDurationMs }),
  };
}

/**
 * 续跑运行的增量 = 本次累计 − 基线。任一字段缺基线就保持缺席：未知不等于 0，
 * 拿 0 起算会把前序运行的用量重复计到本轮（见
 * docs/specs/conversation-work-segment-usage.md）。
 */
function usageIncrementSinceBaseline(
  reported: WorkSegmentUsage | undefined,
  baseline: WorkSegmentUsage,
): WorkSegmentUsage | undefined {
  if (!reported) return undefined;
  const toolCallCount =
    reported.toolCallCount === undefined || baseline.toolCallCount === undefined
      ? undefined
      : Math.max(0, reported.toolCallCount - baseline.toolCallCount);
  const reasoningDurationMs =
    reported.reasoningDurationMs === undefined || baseline.reasoningDurationMs === undefined
      ? undefined
      : Math.max(0, reported.reasoningDurationMs - baseline.reasoningDurationMs);
  if (toolCallCount === undefined && reasoningDurationMs === undefined) return undefined;
  return {
    ...(toolCallCount === undefined ? {} : { toolCallCount }),
    ...(reasoningDurationMs === undefined ? {} : { reasoningDurationMs }),
  };
}

function maxOptionalNonNegativeNumber(
  value: unknown,
  existing: number | undefined,
): number | undefined {
  const candidate = optionalNonNegativeNumber(value);
  if (candidate === undefined) return existing;
  if (existing === undefined) return candidate;
  return Math.max(candidate, existing);
}

function sameSubagentRowUsage(
  a: WorkSegmentUsage | undefined,
  b: WorkSegmentUsage | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.toolCallCount === b.toolCallCount && a.reasoningDurationMs === b.reasoningDurationMs;
}

/**
 * 只有工具行、思考行、子代理行、段边界（turnHeader upsert）和行删除会改变工作段用量。
 * 纯文本/流式正文增量一律跳过——那是本投影最热的路径。
 */
function affectsWorkSegmentUsage(delta: ConversationDelta): boolean {
  if (delta.op === "row.removed") return true;
  if (delta.op !== "row.appended" && delta.op !== "row.upserted") return false;
  return (
    delta.row.kind === "toolCall" ||
    delta.row.kind === "reasoning" ||
    delta.row.kind === "subagent" ||
    delta.row.kind === "turnHeader"
  );
}

/**
 * 段归属按「最后一段 startedAt <= createdAt」判定；落在所有段之前的行归首段。
 *
 * 冷恢复的合成事件时间戳来自「基准时间 + seq」，可能早于 turnHeader 的 startedAt。
 * 这类行仍属于本轮首段，直接丢弃会让冷恢复后的用量凭空少算。
 * 多段场景下早于首段的行归属未定义——冷恢复不合成 guide 段，实际不会命中。
 */
function resolveWorkSegmentIndex(segments: readonly TurnWorkSegment[], createdAt: number): number {
  let matched = 0;
  for (let index = 0; index < segments.length; index += 1) {
    const startedAt = segments[index]?.startedAt;
    if (startedAt !== undefined && startedAt <= createdAt) {
      matched = index;
    }
  }
  return matched;
}

interface FileToolInputPreviewState {
  lastPublishedAt: number | null;
  pendingAppend: string;
}

type ExecutionModelBaseline =
  | { kind: "silentInitial" }
  | { kind: "sourceLess" }
  | {
      kind: "known";
      providerId: string;
      modelId: string;
      productTurnId: string;
      segmentId: string;
      anchorRowId: number;
      previousSegment: ExecutionModelBaseline;
      requestedAt: number;
      sequenceNumber: number;
    };

function createPermissionDenial(
  reason: unknown,
  source?: PermissionDenialOutcome["source"],
): PermissionDenialOutcome {
  const normalizedReason =
    typeof reason === "string" && reason.trim().length > 0
      ? reason.trim().slice(0, 4_096)
      : "Permission denied";
  return {
    decision: "deny",
    reason: normalizedReason,
    ...(source ? { source } : {}),
  };
}

/**
 * 工具行进入终态时的时间字段。
 *
 * `endedAt` 与 `durationMs` 必须同点派生：终点散落在结果、失败、权限拒绝、回合收口、
 * 后台任务完成等路径上，只在终点写一次而漏掉耗时，会让行静默退化成「有终点没数字」。
 * 收口成这一个函数，是为了让「新增一条终态路径」不可能绕过耗时派生。
 *
 * 口径是纯执行耗时，不含用户审批等待：`startedAt` 只在 `ToolCallStarted` 写入，
 * 审批期间工具尚未启动。`startedAt` 缺失即从未执行（审批中被拒、超时未跑），
 * 此时不写 `durationMs`，界面也不显示耗时。
 *
 * 后台移交的行同样不写：那个秒数只是 spawn 成本（显式后台）或「跑了多久才被移交」
 * （超时转后台），都不是这次执行的用时。界面改显「后台」/「转后台」，见
 * docs/specs/tool-call-duration.md。
 */
function withToolCallTiming(row: ToolCallRow, endedAt: number): ToolCallRow {
  const next: ToolCallRow = { ...row, endedAt };
  if (row.startedAt === undefined || row.backgrounded === true) {
    delete next.durationMs;
  } else {
    next.durationMs = Math.max(0, endedAt - row.startedAt);
  }
  return next;
}

export class ProductProjection {
  private snapshot: ConversationSnapshot;
  // reducer 内部的 rowId 查找必须与 rows.window 同步；冷恢复过去每次 find 都扫描全表，
  // tool/turn 终态越多退化越明显。普通归约增量维护，rewind 才重建。
  private rowIndexById = new Map<number, number>();
  // turnId → 该轮行在 rows.window 中的下标列表（升序）。工作段 usage 与 command actions
  // 的派生物化只对本事件实际写入的轮次重算（spec 规则见
  // docs/specs/conversation-work-segment-usage.md 的「直播逐事件物化的增量契约」），
  // 不再对每个触发事件做全历史扫描。维护口径与 rowIndexById 一致：普通归约增量维护
  // （appended 行下标 = 当时的 window 尾），row.removed 让下标整体位移、全量重建；
  // hydration accumulator 期间与 accumulator.rowsByTurnId 是同一张表。行的 turnId 在
  // append 时绑定、upsert 不漂移（rowId/turnId 是行身份），与 rowIndexById 对 rowId 的
  // 假设同源。
  private rowsByTurnId = new Map<string, number[]>();
  // 每轮最新 assistantText 行（canFork 资格）与全时间线最新 assistantText 行
  // （canRetry 资格锚点）。与 rowsByTurnId 同维护口径：appended 行增量更新
  // （appended 的 rowId 总是 window 尾最大）、row.removed 全量重建、hydration
  // 收口重建（批量期间 actions 不物化）、候选事务随 clone/adopt 迁移。
  private latestAssistantRowIdByTurnId = new Map<string, number>();
  private latestAssistantRowIdOverall: number | null = null;
  // 上次物化实际发布的 retry 入口行。增量物化用它撤销旧入口——不维护的话，
  // 资格换行时旧行不在本批触碰集合里，canRetry 残留会让客户端出现双入口。
  private publishedRetryableRowId: number | null = null;
  private hydrationAccumulator: MutableConversationSnapshotAccumulator | null = null;
  private nextRowId = 1;
  private streamingTextRowId: number | null = null;
  private streamingReasoningRowId: number | null = null;
  // 同一轮思考的后一个分片续接到复用行时，分片之间用空行分隔（与落库
  // mergeReasoningForPersistence 的 "\n\n" 拼接一致）。reasoning_end 后
  // 下一个同 response 的 reasoning_start 复用旧行时置 true，首个非空
  // reasoning_delta 消费它（在 append 前补 "\n\n"），新开行/换轮时清零。
  private streamingReasoningPartBoundaryPending = false;
  // output-token Continue 是同一 product turn 内的请求级恢复，不应泄漏成新的正文行。
  // 这里只保留上一条满足 length/zero-tool/视觉紧邻条件的 text row，任何真实边界都会清空。
  private outputContinuationTextRowId: number | null = null;
  private toolRowIdByCallId = new Map<string, number>();
  private latestListAppsSnapshot = new Map<number, CuaAppIdentity>();
  // snapshot 是权威状态；该 Set 只是 TurnComplete 缺终态兜底的派生索引，避免每轮扫描全表。
  private openForegroundToolCallIds = new Set<string>();
  private fileToolInputPreviewByCallId = new Map<string, FileToolInputPreviewState>();
  private subagentRowIdByAgentId = new Map<string, number>();
  // 子代理上报的是整个 child session 的累计用量。续跑运行（SendMessage）按「累计 − 基线」
  // 得到本次运行增量并写到发起调用的工具行；`SubagentRow.usage` 只承载首个运行的用量，
  // 所以续跑期间要单独记住最近一次上报的累计值（见
  // docs/specs/conversation-work-segment-usage.md）。
  private subagentReportedUsageByAgentId = new Map<string, WorkSegmentUsage>();
  private subagentContinuationRunByAgentId = new Map<
    string,
    { anchorToolCallId: string; baseline: WorkSegmentUsage }
  >();
  private hookRowIdByInvocationId = new Map<string, number>();
  // resume SessionStart 没有 turnId；先保留在 CLI projection，下一条真实 user-intent
  // TurnStarted 到达后再分配 rowId/turnId。不得构造 session-hooks:* synthetic turn。
  private pendingSessionHookInvocations = new Map<string, PendingSessionHookInvocation>();
  // rewind 后 async Hook 的 terminal 仍可能迟到；保留 invocation 墓碑，避免被删旧分支
  // 因找不到原 row 而被 terminal-only 兼容路径重新 append。
  private rewoundHookInvocationIds = new Set<string>();
  // 冷恢复 transcript 可能含旧版本先发布、后持久化失败的 ghost child。store seed 后
  // 必须持续排除，而不是只覆盖一次 snapshot；否则下一条无关事件会从历史 row 再物化它。
  private invalidSubagentChildSessionIds = new Set<string>();
  // rowId → 权威 messageId 侧表。forkAssistant/editUserQuery 的命令载荷用 rowId
  // 定位，但旧 fork/rewind operations 用 messageId（history target）——桥接层经本表翻译。
  // 不进 row schema（客户端只发 rowId，messageId 是服务端内部锚点，避免污染冻结的行结构）。
  private messageIdByRowId = new Map<number, string>();
  // Continue 复用 rowId 后，动作锚点推进到最后一条 assistant message；旧 partial messageId
  // 仍需能命中同一 row，供 compact coverage、rewind 和整轮文件事实恢复使用。
  private outputContinuationRowIdByMessageId = new Map<string, number>();
  private entityIdByRowId = new Map<number, string>();
  // canonical command target 只按稳定实体身份寻址；rowId 仅是本次 materialization 的
  // transient lookup，刷新/replay 后变化也不会改变 target identity。
  private editTargetByEntityId = new Map<string, ConversationEditTarget>();
  // 当前可编辑 realUser 行的 entityId 集合：与 row.actions.canEdit 在同一次
  // materialization 中生成（specs/message-history-edit.md 状态所有权）。
  // editTargetByEntityId 按设计保留全部历史轮记录，本集合才是「现在可编辑」的
  // 唯一权威，resolver 靠它阻止 entityId 直查绕过 actions（中间轮编辑放开后
  // 旧的单值 currentEditableEntityId 不再够用）。
  private editableEntityIds: ReadonlySet<string> = new Set<string>();
  private stableCompactCoverageBoundaryRowId: number | null = null;
  private turnHeaderRowIdByTurnId = new Map<string, number>();
  private compactMarkerRowIdByOperationId = new Map<string, number>();
  // goal verify boundary 身份 = targetId_goalIteration
  // （verificationId 仅 attempt alias——同 iteration 重试携带新 verificationId，
  // 旧实现按 verificationId keying 会长出第二个 marker）。
  private goalVerifyMarkerRowIdByLifecycleKey = new Map<string, number>();
  private withdrawnReplyMarkerRowIdByAssistantMessageId = new Map<string, number>();
  // queue drain 在同一 runtimeTurn 内切出新的
  // product turn。runtimeTurnId → 当前 productTurnId 映射；后续事件行经 turnIdOf
  // 归入最新 productTurn。steer（guide）不切轮，内联当前轮。
  private productTurnIdByRuntimeTurnId = new Map<string, string>();
  private runtimeTurnIdByProductTurnId = new Map<string, string>();
  private productTurnSplitOrdinalByRuntimeTurnId = new Map<string, number>();
  private currentProductTurnStartedAtMs: number | null = null;
  // 投递语义侧表：TurnSteerQueued 时按事件 payload（或 followupMode 兜底）记录，
  // drain 时决定切轮 vs 内联；账本落地后以账本为准。
  private deliveryByPendingInputId = new Map<string, "guide" | "queue">();
  private currentTurnId: string | null = null;
  // 当前 runtime turn 是否由 model-only TurnStarted 建立（manual /compact、
  // goal continuation 等维护 turn）。SessionStart 摘要的 pending 归位不得以维护
  // turn 为收口目标，必须等下一条 user-visible 真实 turn。
  private currentTurnStartedModelOnly = false;
  // contextWindow=null 时协议不暴露分母与已用量，但 reducer 仍需保留最新 context 用量，
  // 以便 registry 后续恢复已知容量时原子重建 usage，而不是错误归零。
  private contextWindowState: ContextWindowProjectionState = {
    maxTokens: null,
    touchedByEvent: false,
    usedTokens: 0,
  };
  // 比较需要最近一次请求；工作段的执行模型列表按首次出现去重，不能用它的尾项。
  private lastExecutionModel: ExecutionModelBaseline = { kind: "silentInitial" };
  // 种子守卫：事件（权威日志）触碰过的 config 区块不再接受种子覆盖。
  private configModelTouchedByEvent = false;
  // 旧 ModelSelected 不含能力集合；独立守卫允许 runtime seed 补齐旧日志，
  // 又避免后续种子覆盖新事件已原子发布的模型能力。
  private configThoughtLevelsTouchedByEvent = false;
  private configModeTouchedByEvent = false;
  // assistant 守恒：非运行期拒收的正文流计数（gateway 据此置 stale）。
  private droppedContentStreamEventCount = 0;
  // 读取期 legacy fallback 必须可观测；否则 normalizer 缺字段后仍会退化为“可见但不可寻址”。
  private normalizationDiagnostics: ConversationNormalizationDiagnostic[] = [];

  constructor(sessionId: string, logEpoch: string) {
    this.snapshot = createInitialConversationSnapshot(sessionId, logEpoch);
  }

  getSnapshot(): ConversationSnapshot {
    return this.snapshot;
  }

  /** assistant 守恒：被拒收的正文流事件数（>0 = 投影可能缺段，需重 hydration）。 */
  getDroppedContentStreamEventCount(): number {
    return this.droppedContentStreamEventCount;
  }

  getNormalizationDiagnostics(): readonly ConversationNormalizationDiagnostic[] {
    return this.normalizationDiagnostics;
  }

  /**
   * raw seq 空洞已被确认、且持久事件日志里也补不回来：这份投影不再是该会话的事实。
   * 此时 phase 停在缺口之前（通常是 running + 一条 pending userInput），列表会同时
   * 显示「运行中」和「等待确认」——两者都是对用户的事实断言，而实际什么都没在跑。
   * 只能落到 error：running 是错的断言，completedSuccess 更是凭空捏造的成功。
   * 后续真实事件（补齐或整体重建）会正常覆盖这个 phase，标记因此可逆。
   */
  markDesynced(reason: {
    code: string;
    message: string;
    missingRawSeq: number;
  }): ConversationDelta[] {
    // hydration 期间不改当前权威快照；重建结束后由回放结果决定 phase。
    if (this.hydrationAccumulator) return [];
    if (!this.isRunning()) return [];
    const deltas = this.attachRevision([
      {
        op: "state.updated",
        patch: this.controlPatch({
          phase: "error",
          sessionEnded: false,
          canStop: false,
          stopState: "idle",
          stopTargetKind: "unknown",
          activeWorks: [],
          lastError: {
            code: reason.code,
            message: reason.message,
            // 缺口一旦补齐/重建即恢复，用户可在同一会话继续，不需要重开会话。
            recoverable: true,
            at: Date.now(),
            source: "runtime",
          },
          apiRetry: null,
        }),
      },
    ]);
    this.snapshot = applyConversationDeltas(this.snapshot, deltas);
    return deltas;
  }

  /** 仅供 publisher 的有界增量估算；返回 null 表示必须走候选快照精确校验。 */
  establishedStreamingAppend(event: SessionEvent): string | null {
    if (event.type !== SessionEventType.ModelStreaming || !this.isRunning()) return null;
    const payload = event.payload as ModelStreamingPayload;
    if (payload.kind === "text_delta" && this.streamingTextRowId !== null) return payload.delta;
    if (payload.kind === "reasoning_delta" && this.streamingReasoningRowId !== null) {
      return payload.delta;
    }
    if (
      payload.kind === "tool_input_delta" &&
      this.toolRowIdByCallId.has(String(payload.toolCallId))
    ) {
      const state = this.fileToolInputPreviewByCallId.get(String(payload.toolCallId));
      if (state) {
        if (
          state.lastPublishedAt !== null &&
          this.ms(event) - state.lastPublishedAt <
            ZCODE_FILE_STREAMING_TOOL_INPUT_PREVIEW_MIN_INTERVAL_MS
        ) {
          return "";
        }
        // 上界估算必须包含窗口内累计 suffix；只算当前 delta 会低估下一份 wire snapshot。
        return `${state.pendingAppend}${payload.delta}`;
      }
      return payload.delta;
    }
    return null;
  }

  /**
   * config 种子注入。
   *
   * 初始快照 config 曾写死空 provider/model +
   * mode="build"，而 ModelSelected 只在 switchModelConfig 后补发、SessionCreated 刻意
   * 不产 delta——runtime 真值（启动默认模型/项目持久化 mode/历史会话上次选型）从头到尾
   * 进不了投影。后果：① 新会话模型选择器显示空；② 项目持久化 mode=yolo 时 UI 显示
   * build，点 yolo 命中 handler 同值 no-op（判的是 runtime 真值），UI 永远无法收敛——
   * 打破了「revision 不变 ⇔ 无状态变化」的 CAS 不变量。
   *
   * 为什么这么修：种子直改 snapshot.config，不产 delta、不递增 revision/seq——
   * draft「无可见 delta」裁决不被破坏；事件触碰过的区块跳过（重放序
   * 在种子之后时日志值优先）。幂等：可在 ensurePublisher / hydration 后重复调用。
   */
  seedConfig(seed: SessionConfigSeed): void {
    const config = { ...this.snapshot.config };
    let changed = false;
    if (!config.permissionGrant && seed.permissionGrant) {
      config.permissionGrant = seed.permissionGrant;
      changed = true;
    }
    if (!this.configModelTouchedByEvent) {
      if (
        Object.hasOwn(seed, "modelSelection") &&
        !sameSparseModelSelection(config.modelSelection, seed.modelSelection)
      ) {
        // 恢复的空选择也有明确语义，不能因为 falsy 而保留历史事件里的旧选型。
        config.modelSelection = seed.modelSelection
          ? cloneSparseModelSelection(seed.modelSelection)
          : undefined;
        changed = true;
      }
      if (seed.provider !== undefined && config.provider !== seed.provider) {
        config.provider = seed.provider;
        changed = true;
      }
      if (seed.model !== undefined && config.model !== seed.model) {
        config.model = seed.model;
        changed = true;
      }
      if (seed.thought !== undefined && config.thought !== seed.thought) {
        config.thought = seed.thought;
        changed = true;
      }
    }
    const seedThoughtLevels = seed.thoughtLevels;
    if (
      !this.configThoughtLevelsTouchedByEvent &&
      seedThoughtLevels !== undefined &&
      (config.thoughtLevels.length !== seedThoughtLevels.length ||
        config.thoughtLevels.some((value, index) => value !== seedThoughtLevels[index]))
    ) {
      config.thoughtLevels = [...seedThoughtLevels];
      changed = true;
    }
    if (!this.configModeTouchedByEvent && seed.mode) {
      if (config.mode !== seed.mode) {
        config.mode = seed.mode;
        changed = true;
      }
      // planExecuteMode 只在 Plan 内有效：非 Plan 一律清理，Plan 内缺失按 yolo 兼容。
      // 种子只透传 runtime 真值，不依据 previousMode 或历史状态重算。
      const nextPlanExecuteMode: PlanExecuteMode | undefined =
        seed.mode === "plan" ? (seed.planExecuteMode ?? "yolo") : undefined;
      if (config.planExecuteMode !== nextPlanExecuteMode) {
        if (nextPlanExecuteMode) {
          config.planExecuteMode = nextPlanExecuteMode;
        } else {
          delete config.planExecuteMode;
        }
        changed = true;
      }
    }
    if (
      !this.configModeTouchedByEvent &&
      seed.planEnabled !== undefined &&
      config.planEnabled !== seed.planEnabled
    ) {
      config.planEnabled = seed.planEnabled;
      changed = true;
    }
    if (
      !this.configModeTouchedByEvent &&
      seed.readOnlyEnabled !== undefined &&
      config.readOnlyEnabled !== seed.readOnlyEnabled
    ) {
      config.readOnlyEnabled = seed.readOnlyEnabled;
      changed = true;
    }
    // 会话语言没有事件通道，任何一次 seed 都是权威值（仅在值真变化时改写）。
    if (seed.language !== undefined && config.language !== seed.language) {
      config.language = seed.language;
      changed = true;
    }
    if (changed) {
      this.snapshot = { ...this.snapshot, config };
    }
  }

  /**
   * 导入分享上下文的来源只读种子。
   *
   * shared_context 是 provider-only message，不应物化为用户气泡；来源标记通过
   * snapshot additive 字段下发，供 Desktop 在打开新会话后显示持久提示。该字段
   * 不属于 conversation rows，也不递增 revision/seq，避免伪造一轮对话。
   */
  seedSharedContextImport(
    source: ConversationSnapshot["sharedContextImport"] | null | undefined,
  ): void {
    const title = source?.title.trim();
    if (!title) return;
    if (
      this.snapshot.sharedContextImport?.title === title &&
      (source as { contextId?: string }).contextId ===
        (this.snapshot.sharedContextImport as { contextId?: string }).contextId &&
      (source as { status?: string }).status ===
        (this.snapshot.sharedContextImport as { status?: string }).status
    ) {
      return;
    }
    this.snapshot = {
      ...this.snapshot,
      sharedContextImport: {
        ...source,
        title,
      },
    };
  }

  seedUsage(seed: SessionUsageSeed): void {
    const current = this.snapshot.usage;
    const currentContextWindow = current.contextWindow;
    if (currentContextWindow) {
      this.contextWindowState.usedTokens = currentContextWindow.usedTokens;
    }
    const seededContextWindow = seed.contextWindow;
    if (!Number.isFinite(seededContextWindow.usedTokens) || seededContextWindow.usedTokens <= 0) {
      return;
    }
    // 累计消耗只增不减：迟到/较小的冷恢复种子不得覆盖实时事件已恢复的更大累计。
    const cumulative = {
      inputTokens: Math.max(current.cumulative.inputTokens, seed.cumulative?.inputTokens ?? 0),
      outputTokens: Math.max(current.cumulative.outputTokens, seed.cumulative?.outputTokens ?? 0),
      cacheReadTokens: Math.max(
        current.cumulative.cacheReadTokens,
        seed.cumulative?.cacheReadTokens ?? 0,
      ),
      cacheWriteTokens: Math.max(
        current.cumulative.cacheWriteTokens,
        seed.cumulative?.cacheWriteTokens ?? 0,
      ),
    };
    // 字段级合并（见 docs/specs/context-usage-stale-display.md）：事件重放可能已恢复
    // 用量水位、但缺缓存/明细字段，整体提前返回会阻止缺失字段补齐。实时事件权威值
    //（touchedByEvent）不被覆盖，只补缺失字段；容量未知时不伪造 contextWindow。
    if (currentContextWindow) {
      this.contextWindowState.usedTokens = this.contextWindowState.touchedByEvent
        ? this.contextWindowState.usedTokens
        : currentContextWindow.usedTokens > 0
          ? currentContextWindow.usedTokens
          : seededContextWindow.usedTokens;
      this.snapshot = {
        ...this.snapshot,
        usage: {
          contextWindow: {
            ...currentContextWindow,
            usedTokens: this.contextWindowState.usedTokens,
            ...(!currentContextWindow.cache && seededContextWindow.cache
              ? { cache: seededContextWindow.cache }
              : {}),
            ...(!currentContextWindow.breakdown && seededContextWindow.breakdown
              ? { breakdown: seededContextWindow.breakdown }
              : {}),
          },
          cumulative,
        },
      };
      return;
    }
    if (this.contextWindowState.touchedByEvent) {
      // 同类守卫：显式 ModelSelected.contextWindow（含 null）是日志权威容量，
      // hydration seed 只能补回更准确的 token 事实，不得覆盖 maxTokens 或重新显示 null。
      this.contextWindowState.usedTokens = seededContextWindow.usedTokens;
      this.snapshot = {
        ...this.snapshot,
        usage: {
          contextWindow: null,
          cumulative,
        },
      };
      return;
    }
    if (
      seededContextWindow.maxTokens !== null &&
      (!Number.isFinite(seededContextWindow.maxTokens) || seededContextWindow.maxTokens <= 0)
    ) {
      return;
    }

    // 合成历史事件只有零用量占位；种子补真实水位，未知容量不妨碍内部保留 token。
    this.contextWindowState.usedTokens = seededContextWindow.usedTokens;
    this.contextWindowState.maxTokens = seededContextWindow.maxTokens;
    this.snapshot = {
      ...this.snapshot,
      usage: {
        contextWindow:
          seededContextWindow.maxTokens === null
            ? null
            : { ...seededContextWindow, maxTokens: seededContextWindow.maxTokens },
        cumulative,
      },
    };
  }

  /**
   * 冷恢复的 subagent store 校验种子。transcript 可以恢复可见 row，但只有 session
   * store 能证明 child 已持久化为 subagent_child；因此在 candidate publisher 发布前
   * 用该种子整体替换 manifest，旧版本遗留的幽灵 child 不得进入 UI 权威态。
   */
  seedSubagents(seed: SessionSubagentsSeed): void {
    const childSessionIds = [...new Set(seed.childSessionIds)];
    const allowed = new Set(childSessionIds);
    this.invalidSubagentChildSessionIds = new Set(
      this.snapshot.rows.window.flatMap((row) =>
        row.kind === "subagent" && row.childSessionId && !allowed.has(row.childSessionId)
          ? [row.childSessionId]
          : [],
      ),
    );
    const running = seed.running.filter((item) => allowed.has(item.childSessionId));
    this.snapshot = {
      ...this.snapshot,
      subagents: {
        // 非空 cold manifest 必须至少从 1 开始；renderer 用 0 区分尚未建立权威态，
        // 否则旧 session 的 stateRevision=0 会让 child tab 失效同步被永久跳过。
        revision: Math.max(childSessionIds.length > 0 ? 1 : 0, Math.floor(seed.revision)),
        childSessionIds,
        running,
        endedTotal: Math.max(0, childSessionIds.length - running.length),
      },
    };
  }

  /**
   * 沙盒实例存在性直写（docs/specs/sandbox-projection-push.md）。
   * 与 seed 系列同形：整体替换快照键并返回待发布的 delta；同值返回空数组
   * （调用方据此跳过 commit，不 bump revision、不调度 flush）。
   * 三态：alive=null（未观测）→ true/false 的第一次落定同样产 delta
   * （null 与布尔永不相等，不会被去重吞掉）；true/false 之间翻转各 +1。
   * 原因与修复依据：实例变化不经过 core 事件流，publisher 的 commitDeltas
   * 只做记账与扇出、不推进投影——快照推进必须在这里与其它 seed 同源完成。
   */
  setSandboxState(alive: boolean | null): ConversationDelta[] {
    const previous = this.snapshot.sandbox ?? { revision: 0, alive: null };
    if (previous.alive === alive) return [];
    const sandbox = { revision: previous.revision + 1, alive };
    this.snapshot = { ...this.snapshot, sandbox };
    return [{ op: "state.updated", patch: { sandbox } }];
  }

  /**
   * rowId → 权威 messageId。桥接层执行 forkAssistant/editUserQuery 时把命令载荷的
   * 内部 rowId 翻译成 core 需要的 messageId。未知 rowId（非 assistant/user 行、
   * 或迟到）返回 null，桥接层据此回 rejected。
   */
  getMessageIdForRow(rowId: number): string | null {
    return this.messageIdByRowId.get(rowId) ?? null;
  }

  getEntityIdForRow(rowId: number): string | null {
    return this.entityIdByRowId.get(rowId) ?? null;
  }

  resolveEditTarget(rowId: number): ConversationEditTarget | null {
    if (!this.isEditableUserRow(rowId)) return null;
    const entityId = this.entityIdByRowId.get(rowId);
    return entityId ? this.resolveEditTargetByEntityId(entityId) : null;
  }

  /**
   * 放开中间轮编辑（specs/message-history-edit.md）后，可编辑权威是 editableEntityIds
   * 集合：集合在每次 materialization 中与 row.actions.canEdit 同源重建，历史 editTarget
   * 虽保留在 editTargetByEntityId 里，但已截断/竞态失效的 entityId 不在集合中，直查在此拒绝。
   */
  resolveEditTargetByEntityId(entityId: string): ConversationEditTarget | null {
    if (!this.editableEntityIds.has(entityId)) return null;
    const target = this.editTargetByEntityId.get(entityId);
    return target ? { ...target, intent: { ...target.intent } } : null;
  }

  /**
   * V3 行动作的唯一解析器。展示 rowId 与稳定 entityId 必须同时命中当前 projection；
   * action 可用性直接读取同一次 materialization 生成的 row.actions，handler/preview
   * 不得再各自按位置、phase 或文本重算。
   */
  resolveRowActionTarget(
    target: ConversationRowTarget,
    action: ConversationRowTargetAction,
  ): ConversationRowTargetResolution {
    const row = this.findRow(target.rowId);
    if (!row || this.entityIdByRowId.get(target.rowId) !== target.entityId) {
      return { ok: false, status: "stale", reasonCode: "proto.staleTarget" };
    }
    if (action === "editUserQuery") {
      const editTarget = this.resolveEditTargetByEntityId(target.entityId);
      if (row.actions?.canEdit !== true || !row.actions.editDisposition || !editTarget) {
        return {
          ok: false,
          status: "rejected",
          reasonCode: "guard.actionUnavailable",
        };
      }
      return { ok: true, action, row, editTarget };
    }
    if (action === "retryTurn") {
      const messageId = this.messageIdByRowId.get(row.rowId);
      const userRow = this.snapshot.rows.window.find(
        (candidate) =>
          candidate.turnId === row.turnId &&
          candidate.kind === "userInput" &&
          candidate.origin === "realUser",
      );
      const userEntityId = userRow ? this.entityIdByRowId.get(userRow.rowId) : undefined;
      const editTarget = userEntityId ? this.editTargetByEntityId.get(userEntityId) : undefined;
      if (row.actions?.canRetry !== true || !messageId || !editTarget) {
        return {
          ok: false,
          status: "rejected",
          reasonCode: "guard.actionUnavailable",
        };
      }
      return { ok: true, action, row, messageId, editTarget };
    }
    if (action === "forkAssistant") {
      const messageId = this.messageIdByRowId.get(row.rowId);
      if (row.actions?.canFork !== true || !messageId) {
        return {
          ok: false,
          status: "rejected",
          reasonCode: "guard.actionUnavailable",
        };
      }
      return { ok: true, action, row, messageId };
    }
    if (action === "setAssistantFeedback") {
      const messageId = this.messageIdByRowId.get(row.rowId);
      if (row.kind !== "assistantText" || !messageId) {
        return {
          ok: false,
          status: "rejected",
          reasonCode: "guard.actionUnavailable",
        };
      }
      return { ok: true, action, row, messageId };
    }
    if (
      (action === "applyFileRewind" || action === "fileRewindPreview") &&
      row.kind === "userInput"
    ) {
      // 编辑行直发的文件回滚预览/执行（specs/message-history-edit.md 规则 23-26）：
      // 锚定编辑点，范围=编辑点之后全部消息的 checkpoint 级联，供提交前弹窗三态判定。
      // 与 turnHeader 文件摘要入口互不替代；可编辑性沿用 editUserQuery 同一权威。
      if (row.actions?.canEdit !== true || !row.actions.editDisposition) {
        return { ok: false, status: "rejected", reasonCode: "guard.actionUnavailable" };
      }
      return { ok: true, action, row, messageIds: this.getMessageIdsAfterRow(row.rowId) };
    }
    if (row.kind !== "turnHeader") {
      return {
        ok: false,
        status: "rejected",
        reasonCode: "guard.actionUnavailable",
      };
    }
    if (
      (action === "applyFileRewind" || action === "fileRewindPreview") &&
      (!row.fileChanges || row.actions?.canRewindFiles !== true)
    ) {
      return {
        ok: false,
        status: "rejected",
        reasonCode: "guard.actionUnavailable",
      };
    }
    return {
      ok: true,
      action,
      row,
      messageIds: this.getMessageIdsForTurnRow(row.rowId),
    };
  }

  /**
   * 文件摘要撤销以 turn rowId 为入口，服务端解析同一 product turn 内所有
   * messageId，覆盖多段 assistant / 多个 checkpoint；UI 不暴露内部 messageId。
   */
  getMessageIdsForTurnRow(rowId: number): string[] {
    const row = this.findRow(rowId);
    if (!row) return [];
    const messageIds = new Set<string>();
    const runtimeTurnId = this.runtimeTurnIdByProductTurnId.get(row.turnId);
    // Bug 原因：model-only turn 不生成可见 userInput row，过去只扫描 row 会漏掉
    // checkpoint 使用的隐藏 user messageId。新 turn 有持久消息时 productTurnId
    // 就是该 messageId；把它作为精确锚点后无需扩大 runtime turn 的兜底范围。
    if (runtimeTurnId && runtimeTurnId !== row.turnId) {
      messageIds.add(row.turnId);
    }
    for (const candidate of this.snapshot.rows.window) {
      if (candidate.turnId !== row.turnId) continue;
      const messageId = this.messageIdByRowId.get(candidate.rowId);
      if (messageId) messageIds.add(messageId);
    }
    for (const [messageId, continuationRowId] of this.outputContinuationRowIdByMessageId) {
      const continuationRow = this.findRow(continuationRowId);
      if (continuationRow?.turnId === row.turnId) messageIds.add(messageId);
    }
    return [...messageIds];
  }

  /**
   * 中间轮编辑的文件回滚范围（specs/message-history-edit.md 规则 10）：
   * 目标行及其后全部行的 messageId。被剪除的后续轮各自持有 checkpoint，
   * 逐一收集后交 core 的多 checkpoint 级联恢复；不含 checkpoint 的消息自然无贡献。
   */
  getMessageIdsAfterRow(rowId: number): string[] {
    const messageIds = new Set<string>();
    for (const candidate of this.snapshot.rows.window) {
      if (candidate.rowId < rowId) continue;
      const messageId = this.messageIdByRowId.get(candidate.rowId);
      if (messageId) messageIds.add(messageId);
    }
    for (const [messageId, continuationRowId] of this.outputContinuationRowIdByMessageId) {
      if (continuationRowId >= rowId) messageIds.add(messageId);
    }
    return [...messageIds];
  }

  /**
   * core 侧强校验：
   * rowId 是否为其所属 productTurn 的最后一段 assistantText。UI（平铺后）已只在
   * 最后段暴露 fork 入口，这里是防御闸——直接命令面/旧客户端不得 fork 中间段。
   */
  isLatestAssistantSegmentRow(rowId: number): boolean {
    const row = this.findRow(rowId);
    if (row?.kind !== "assistantText") return false;
    for (let index = this.snapshot.rows.window.length - 1; index >= 0; index -= 1) {
      const candidate = this.snapshot.rows.window[index]!;
      if (candidate.kind === "assistantText" && candidate.turnId === row.turnId) {
        return candidate.rowId === rowId;
      }
    }
    return false;
  }

  /**
   * Fork 的同步投影闸门：这里只解析 row/product-turn 与 message 边界；完整
   * orderedMessageIds 由 host 再用 session store 权威顺序补齐并持久化 anchor。
   */
  resolveStableForkCandidate(rowId: number): StableForkCandidateResolution {
    const row = this.findRow(rowId);
    if (row?.kind !== "assistantText") {
      return { ok: false, reasonCode: "guard.forkAssistantOnly" };
    }
    const headerRowId = this.turnHeaderRowIdByTurnId.get(row.turnId);
    const header = headerRowId === undefined ? undefined : this.findRow(headerRowId);
    if (
      row.state !== "complete" ||
      row.actions?.canFork !== true ||
      header?.kind !== "turnHeader" ||
      header.state !== "completedSuccess" ||
      !this.isLatestAssistantSegmentRow(rowId)
    ) {
      return { ok: false, reasonCode: "guard.forkTargetNotStable" };
    }
    const boundaryMessageId = this.messageIdByRowId.get(rowId);
    if (!boundaryMessageId) {
      return { ok: false, reasonCode: "guard.forkTargetAmbiguous" };
    }
    const startMessageId =
      this.snapshot.rows.window
        .filter((candidate) => candidate.turnId === row.turnId && candidate.kind === "userInput")
        .map((candidate) => this.messageIdByRowId.get(candidate.rowId))
        .find((messageId): messageId is string => Boolean(messageId)) ?? null;
    return {
      ok: true,
      candidate: {
        productTurnId: row.turnId,
        transcriptTurnId: this.runtimeTurnIdByProductTurnId.get(row.turnId) ?? row.turnId,
        startMessageId,
        boundaryMessageId,
      },
    };
  }

  /** latestAssistantRetryOnly：retry 只能指向全时间线最新且有 realUser cause 的 assistantText。 */
  isLatestRetryAssistantRow(rowId: number): boolean {
    const row = this.findRow(rowId);
    return Boolean(
      row?.kind === "assistantText" &&
      row.actions?.canRetry === true &&
      this.messageIdByRowId.has(rowId),
    );
  }

  /**
   * 该 row 当前是否可编辑：由本次 materialization 打出的 row.actions.canEdit 驱动，
   * 覆盖末轮与中间轮（specs/message-history-edit.md 产品规则 4）。
   */
  isEditableUserRow(rowId: number): boolean {
    const row = this.findRow(rowId);
    return Boolean(
      row?.kind === "userInput" &&
      row.origin === "realUser" &&
      row.actions?.canEdit === true &&
      this.messageIdByRowId.has(rowId),
    );
  }

  /** rowId → product turnId（命令层 running edit 在无 assistant anchor 时回查 store 用）。 */
  getTurnIdForRow(rowId: number): string | null {
    return this.findRow(rowId)?.turnId ?? null;
  }

  /**
   * toolCallId → 当前权威工具行（O(1) 索引回查）。
   *
   * 网关的流式计划工具登记缓存可能错过 `tool_input_start`（publisher 恢复/中途建立）；
   * 增量事件到达时用它回到 projection 行确认工具身份，避免把缓存当第二份事实。
   */
  getToolCallRow(toolCallId: string): ToolCallRow | undefined {
    return this.findToolRow(toolCallId);
  }

  /** 应用一个权威事件，返回该事件产生的 delta 序列（可能为空）。 */
  applyEvent(event: SessionEvent, lastActivityAt?: number): ConversationDelta[] {
    return this.applyEventInternal(event, true, lastActivityAt);
  }

  /**
   * 冷恢复批量路径只允许在尚未发布的候选 projection 上使用。begin 后 rows.window
   * 原地推进，避免每个事件复制增长数组；publisher 在完整校验通过前不会 adopt 候选。
   */
  beginHydrationReplay(): void {
    if (this.hydrationAccumulator) throw new Error("hydration replay already active");
    this.hydrationAccumulator = createMutableConversationSnapshotAccumulator(this.snapshot);
    this.snapshot = this.hydrationAccumulator.snapshot;
    this.rowIndexById = this.hydrationAccumulator.rowIndexById;
    this.rowsByTurnId = this.hydrationAccumulator.rowsByTurnId;
  }

  applyHydrationEvent(event: SessionEvent, lastActivityAt?: number): ConversationDelta[] {
    if (!this.hydrationAccumulator) throw new Error("hydration replay is not active");
    return this.applyEventInternal(event, false, lastActivityAt);
  }

  /**
   * 冷恢复候选投影的活动版本种子。
   *
   * 只允许作用于尚未发布的 hydration candidate：正文重放完成后，把与
   * sessions-index summary 同源的活动版本写进快照。已发布投影必须通过
   * applyEvent(..., lastActivityAt) 与正文 delta 同批提交，不能走这里，
   * 否则订阅者只看到快照被裸改、没有对应 op。
   */
  seedLastActivityAt(lastActivityAt: number): void {
    if (!Number.isFinite(lastActivityAt) || this.snapshot.lastActivityAt === lastActivityAt) return;
    this.snapshot = { ...this.snapshot, lastActivityAt };
  }

  /**
   * 把批量期间延迟的 command actions 收敛到当前快照。actions 是同一 reducer 的派生
   * materialization，不单独递增 revision；触发它变化的结构/guard 事件已经记账。
   * nowMs：收口时刻的事件时间，只影响仍处 streaming 且无 durationMs 的思考行的
   * 「当前耗时」；已闭合行带 durationMs，与该参数无关（见 spec 冷恢复收口不变量）。
   */
  completeHydrationReplay(nowMs?: number): ConversationDelta[] {
    if (!this.hydrationAccumulator) throw new Error("hydration replay is not active");
    // 批量期间 actions 不物化（applyEventInternal materializeActions=false），
    // assistant 最新行索引也没随 accumulator 推进；收口先从最终行集合重建一次，
    // 再做一次全量 actions 物化（冷恢复的行带历史 actions 形态，必须整窗刷新）。
    this.rebuildLatestAssistantIndexes();
    const deltas = this.rebuildCommandRowActionsForAllRows([], new Map(), {});
    applyConversationDeltasMutable(this.hydrationAccumulator, deltas);
    // 批量期间跳过了逐事件 usage 物化（见 applyEventInternal），收口在 accumulator
    // 仍存活时从最终行集合强制重算全部 turnHeader 的工作段 usage 并原地写入。
    // usage 是最终行集合的确定性派生量，与直播逐事件收敛的终态逐字段一致。
    // 与 command actions 同规：派生物化不经 attachRevision、不递增修订号。
    // 复杂度 O(turnHeader 数 × 行数)，冷恢复场景为毫秒级；直接读最终快照，
    // 不做不可变整窗复制的前瞻快照。
    const usageDeltas = this.recomputeAllWorkSegmentUsageOnReplayClose(nowMs ?? 0);
    applyConversationDeltasMutable(this.hydrationAccumulator, usageDeltas);
    this.hydrationAccumulator = null;
    return [...deltas, ...usageDeltas];
  }

  /**
   * 收口专用：只读当前快照、强制重算全部工作段 usage。与直播复用的
   * materializeWorkSegmentUsageDeltas 不同，这里没有「本批 delta 必须碰到工具/
   * 思考/子代理/回合头/删行」的准入——结构已在快照上，触发集为空，带准入会空跑。
   * 按轮分组参与（spec 收口不变量）：每个 header 只遍历自己那一轮的行，总成本
   * O(行数)，不构成 headers×全部 rows 的乘积。分组来自 accumulator（begin 时已
   * 与 projection 的 rowsByTurnId 共享同一张表，收口时随 actions delta 原地推进）。
   */
  private recomputeAllWorkSegmentUsageOnReplayClose(nowMs: number): ConversationDelta[] {
    const rows = this.snapshot.rows.window;
    const indexByTurn = this.hydrationAccumulator?.rowsByTurnId ?? this.rowsByTurnId;
    const usageDeltas: ConversationDelta[] = [];
    for (const indexes of indexByTurn.values()) {
      let header: TurnHeaderRow | undefined;
      for (const index of indexes) {
        const row = rows[index];
        if (row?.kind === "turnHeader") {
          header = row;
          break;
        }
      }
      if (!header || !header.workSegments?.length) continue;
      const turnRows = indexes.map((index) => rows[index]!);
      const segments = this.resolveWorkSegmentUsage(header, turnRows, nowMs);
      const changed = header.workSegments.some((segment, index) => {
        const next = segments[index];
        return !next || !sameWorkSegmentUsage(segment.usage, next.usage);
      });
      if (!changed) continue;
      usageDeltas.push({ op: "row.upserted", row: { ...header, workSegments: segments } });
    }
    return usageDeltas;
  }

  private applyEventInternal(
    event: SessionEvent,
    materializeActions: boolean,
    lastActivityAt?: number,
  ): ConversationDelta[] {
    if (event.type === SessionEventType.SubagentSpawned) {
      const childSessionId = this.stringPayload(
        event.payload as Record<string, unknown>,
        "childSessionId",
      );
      // live spawn 已经过 core persist-before-publish 闸门；若它是旧 ghost 的合法 resume，
      // 以新事件恢复资格。hydration 期间 seed 尚未建立排除集合，不会误放历史引用。
      if (childSessionId) this.invalidSubagentChildSessionIds.delete(childSessionId);
    }
    const runtimeTurnId = String(event.turnId ?? this.currentTurnId ?? "turn-unknown");
    const productTurnId =
      event.type === SessionEventType.TurnStarted
        ? undefined
        : (this.productTurnIdByRuntimeTurnId.get(runtimeTurnId) ?? runtimeTurnId);
    const reduced =
      event.type === SessionEventType.AssistantFeedbackUpdated
        ? this.onAssistantFeedbackUpdated(event)
        : (() => {
            const fact = normalizeConversationEvent(event, {
              productTurnId,
              openAssistantSegments: this.openAssistantSegments(),
            });
            this.normalizationDiagnostics.push(...fact.diagnostics);
            return this.reduce(fact);
          })();
    const subagentDeltas = this.shouldMaterializeSubagentProjection(reduced)
      ? this.materializeSubagentProjection(reduced)
      : [];
    const reducedWithSubagents = [...reduced, ...subagentDeltas];
    // 批量 hydration（materializeActions=false，即未发布候选上的冷恢复重放）期间跳过
    // 逐事件 usage 物化：候选投影不对外发布，且批量成功后 delta log 会被清空改走
    // snapshot recovery 边界，中途 usage delta 永远到不了客户端；逐事件「不可变整窗
    // 复制 + 全窗扫描」在大历史上是 O(事件数×行数) 的平方级热点（大会话冷打开卡
    // 60s+ 的根因）。收口时由 completeHydrationReplay 从最终行集合统一重算一次。
    // 直播路径保持逐事件物化：运行中状态行要随每个触发事件实时刷新。
    const workSegmentUsageDeltas = materializeActions
      ? this.materializeWorkSegmentUsageDeltas(reducedWithSubagents, this.ms(event))
      : [];
    const reducedWithUsage = [...reducedWithSubagents, ...workSegmentUsageDeltas];
    // row、命令 target 与 actions 必须属于同一个 materialization transaction。
    // 旧实现只维护 side-map/最新行判断，UI action 由别处推断，cold/tool-only/failed
    // 轮会出现“入口可见但 target 不可解析”，新目标出现后旧入口也不会撤销。
    const deltas = materializeActions
      ? [...reducedWithUsage, ...this.materializeCommandRowActions(reducedWithUsage)]
      : reducedWithUsage;
    const finalDeltas = this.attachRevision(
      clearSettledOutputPreviews(this.attachLastActivityAt(deltas, lastActivityAt)),
    );
    if (this.hydrationAccumulator) {
      applyConversationDeltasMutable(this.hydrationAccumulator, finalDeltas);
      this.snapshot.seq = event.sequenceNumber;
    } else {
      const previousRowsLength = this.snapshot.rows.window.length;
      this.snapshot = {
        ...applyConversationDeltas(this.snapshot, finalDeltas),
        seq: event.sequenceNumber,
      };
      this.updateRowIndexAfterImmutableApply(previousRowsLength, finalDeltas);
    }
    this.updateToolIndexesAfterDeltas(finalDeltas);
    return finalDeltas;
  }

  /**
   * 在独立候选投影上归约事件，校验通过后才原子提交。
   *
   * projection 超过 logical frame assembly 上限时，如果先修改当前实例再等
   * wire encoder 报错，权威内存态会永久停在“无法发 snapshot”的状态。候选实例同时
   * 隔离 snapshot 与 reducer 的各类 side-map；拒绝时当前实例完全不变，客户端仍可从
   * 最后一个可传输 snapshot 恢复。
   */
  applyEventAtomically(
    event: SessionEvent,
    accept: (snapshot: ConversationSnapshot) => boolean,
    lastActivityAt?: number,
  ): ConversationDelta[] | null {
    const candidate = this.cloneProjection();
    const deltas = candidate.applyEvent(event, lastActivityAt);
    if (!accept(candidate.snapshot)) return null;
    this.adoptProjection(candidate);
    return deltas;
  }

  private cloneProjection(): ProductProjection {
    // 候选事务按需复制（docs/specs/projection-candidate-copy-on-write.md）：集合
    // 字段共享已发布投影的表，候选首次写入时由 CowMap/CowSet 整表复制，拒绝
    // 丢弃候选即零污染。字段保持 Map/Set 类型，reducer 的调用点零改动。
    // 前提：全部条目值整值替换、不原地改写（审计见 spec）。
    const clone = Object.create(ProductProjection.prototype) as ProductProjection;
    clone.snapshot = this.snapshot;
    clone.rowIndexById = new CowMap(this.rowIndexById);
    clone.rowsByTurnId = new CowMap(this.rowsByTurnId);
    clone.latestAssistantRowIdByTurnId = new CowMap(this.latestAssistantRowIdByTurnId);
    clone.latestAssistantRowIdOverall = this.latestAssistantRowIdOverall;
    clone.publishedRetryableRowId = this.publishedRetryableRowId;
    clone.hydrationAccumulator = null;
    clone.nextRowId = this.nextRowId;
    clone.streamingTextRowId = this.streamingTextRowId;
    clone.streamingReasoningRowId = this.streamingReasoningRowId;
    clone.streamingReasoningPartBoundaryPending = this.streamingReasoningPartBoundaryPending;
    clone.outputContinuationTextRowId = this.outputContinuationTextRowId;
    clone.toolRowIdByCallId = new CowMap(this.toolRowIdByCallId);
    // 实时发布逐事件走原子 clone；遗漏该侧表会让成功的 list_apps 快照在提交时丢失。
    clone.latestListAppsSnapshot = new CowMap(this.latestListAppsSnapshot);
    clone.openForegroundToolCallIds = new CowSet(this.openForegroundToolCallIds);
    clone.fileToolInputPreviewByCallId = new CowMap(this.fileToolInputPreviewByCallId);
    clone.subagentRowIdByAgentId = new CowMap(this.subagentRowIdByAgentId);
    clone.subagentReportedUsageByAgentId = new CowMap(this.subagentReportedUsageByAgentId);
    clone.subagentContinuationRunByAgentId = new CowMap(this.subagentContinuationRunByAgentId);
    clone.hookRowIdByInvocationId = new CowMap(this.hookRowIdByInvocationId);
    clone.pendingSessionHookInvocations = new CowMap(this.pendingSessionHookInvocations);
    clone.rewoundHookInvocationIds = new CowSet(this.rewoundHookInvocationIds);
    clone.invalidSubagentChildSessionIds = new CowSet(this.invalidSubagentChildSessionIds);
    clone.messageIdByRowId = new CowMap(this.messageIdByRowId);
    clone.outputContinuationRowIdByMessageId = new CowMap(this.outputContinuationRowIdByMessageId);
    clone.entityIdByRowId = new CowMap(this.entityIdByRowId);
    clone.editTargetByEntityId = new CowMap(this.editTargetByEntityId);
    clone.editableEntityIds = new CowSet(this.editableEntityIds);
    clone.stableCompactCoverageBoundaryRowId = this.stableCompactCoverageBoundaryRowId;
    clone.turnHeaderRowIdByTurnId = new CowMap(this.turnHeaderRowIdByTurnId);
    clone.compactMarkerRowIdByOperationId = new CowMap(this.compactMarkerRowIdByOperationId);
    clone.goalVerifyMarkerRowIdByLifecycleKey = new CowMap(
      this.goalVerifyMarkerRowIdByLifecycleKey,
    );
    clone.withdrawnReplyMarkerRowIdByAssistantMessageId = new CowMap(
      this.withdrawnReplyMarkerRowIdByAssistantMessageId,
    );
    clone.productTurnIdByRuntimeTurnId = new CowMap(this.productTurnIdByRuntimeTurnId);
    clone.runtimeTurnIdByProductTurnId = new CowMap(this.runtimeTurnIdByProductTurnId);
    clone.productTurnSplitOrdinalByRuntimeTurnId = new CowMap(
      this.productTurnSplitOrdinalByRuntimeTurnId,
    );
    clone.currentProductTurnStartedAtMs = this.currentProductTurnStartedAtMs;
    clone.deliveryByPendingInputId = new CowMap(this.deliveryByPendingInputId);
    clone.currentTurnId = this.currentTurnId;
    clone.currentTurnStartedModelOnly = this.currentTurnStartedModelOnly;
    clone.contextWindowState = { ...this.contextWindowState };
    clone.lastExecutionModel = this.lastExecutionModel;
    clone.configModelTouchedByEvent = this.configModelTouchedByEvent;
    clone.configThoughtLevelsTouchedByEvent = this.configThoughtLevelsTouchedByEvent;
    clone.configModeTouchedByEvent = this.configModeTouchedByEvent;
    clone.droppedContentStreamEventCount = this.droppedContentStreamEventCount;
    clone.normalizationDiagnostics = [...this.normalizationDiagnostics];
    return clone;
  }

  private adoptProjection(candidate: ProductProjection): void {
    // 集合字段物化为原生集合（CowMap/CowSet 只存在于候选生命周期内）；
    // 候选在整表重赋值后字段已是原生集合，materializeCollection 原样放行。
    this.snapshot = candidate.snapshot;
    this.rowIndexById = materializeCollection(candidate.rowIndexById);
    this.rowsByTurnId = materializeCollection(candidate.rowsByTurnId);
    this.latestAssistantRowIdByTurnId = materializeCollection(
      candidate.latestAssistantRowIdByTurnId,
    );
    this.latestAssistantRowIdOverall = candidate.latestAssistantRowIdOverall;
    this.publishedRetryableRowId = candidate.publishedRetryableRowId;
    this.hydrationAccumulator = null;
    this.nextRowId = candidate.nextRowId;
    this.streamingTextRowId = candidate.streamingTextRowId;
    this.streamingReasoningRowId = candidate.streamingReasoningRowId;
    this.streamingReasoningPartBoundaryPending = candidate.streamingReasoningPartBoundaryPending;
    this.outputContinuationTextRowId = candidate.outputContinuationTextRowId;
    this.toolRowIdByCallId = materializeCollection(candidate.toolRowIdByCallId);
    this.latestListAppsSnapshot = materializeCollection(candidate.latestListAppsSnapshot);
    this.openForegroundToolCallIds = materializeCollection(candidate.openForegroundToolCallIds);
    this.fileToolInputPreviewByCallId = materializeCollection(
      candidate.fileToolInputPreviewByCallId,
    );
    this.subagentRowIdByAgentId = materializeCollection(candidate.subagentRowIdByAgentId);
    this.subagentReportedUsageByAgentId = materializeCollection(
      candidate.subagentReportedUsageByAgentId,
    );
    this.subagentContinuationRunByAgentId = materializeCollection(
      candidate.subagentContinuationRunByAgentId,
    );
    this.hookRowIdByInvocationId = materializeCollection(candidate.hookRowIdByInvocationId);
    this.pendingSessionHookInvocations = materializeCollection(
      candidate.pendingSessionHookInvocations,
    );
    this.rewoundHookInvocationIds = materializeCollection(candidate.rewoundHookInvocationIds);
    this.invalidSubagentChildSessionIds = materializeCollection(
      candidate.invalidSubagentChildSessionIds,
    );
    this.messageIdByRowId = materializeCollection(candidate.messageIdByRowId);
    this.outputContinuationRowIdByMessageId = materializeCollection(
      candidate.outputContinuationRowIdByMessageId,
    );
    this.entityIdByRowId = materializeCollection(candidate.entityIdByRowId);
    this.editTargetByEntityId = materializeCollection(candidate.editTargetByEntityId);
    this.editableEntityIds = materializeCollection(candidate.editableEntityIds);
    this.stableCompactCoverageBoundaryRowId = candidate.stableCompactCoverageBoundaryRowId;
    this.turnHeaderRowIdByTurnId = materializeCollection(candidate.turnHeaderRowIdByTurnId);
    this.compactMarkerRowIdByOperationId = materializeCollection(
      candidate.compactMarkerRowIdByOperationId,
    );
    this.goalVerifyMarkerRowIdByLifecycleKey = materializeCollection(
      candidate.goalVerifyMarkerRowIdByLifecycleKey,
    );
    this.withdrawnReplyMarkerRowIdByAssistantMessageId = materializeCollection(
      candidate.withdrawnReplyMarkerRowIdByAssistantMessageId,
    );
    this.productTurnIdByRuntimeTurnId = materializeCollection(
      candidate.productTurnIdByRuntimeTurnId,
    );
    this.runtimeTurnIdByProductTurnId = materializeCollection(
      candidate.runtimeTurnIdByProductTurnId,
    );
    this.productTurnSplitOrdinalByRuntimeTurnId = materializeCollection(
      candidate.productTurnSplitOrdinalByRuntimeTurnId,
    );
    this.currentProductTurnStartedAtMs = candidate.currentProductTurnStartedAtMs;
    this.deliveryByPendingInputId = materializeCollection(candidate.deliveryByPendingInputId);
    this.currentTurnId = candidate.currentTurnId;
    this.currentTurnStartedModelOnly = candidate.currentTurnStartedModelOnly;
    this.contextWindowState = candidate.contextWindowState;
    this.lastExecutionModel = candidate.lastExecutionModel;
    this.configModelTouchedByEvent = candidate.configModelTouchedByEvent;
    this.configThoughtLevelsTouchedByEvent = candidate.configThoughtLevelsTouchedByEvent;
    this.configModeTouchedByEvent = candidate.configModeTouchedByEvent;
    this.droppedContentStreamEventCount = candidate.droppedContentStreamEventCount;
    this.normalizationDiagnostics = candidate.normalizationDiagnostics;
  }

  private materializeWorkSegmentUsageDeltas(
    deltas: readonly ConversationDelta[],
    nowMs: number,
  ): ConversationDelta[] {
    // 热路径是逐 chunk 事件。usage 只由 toolCall / reasoning / subagent 行与
    // 段边界（turnHeader upsert）驱动，纯文本增量重算只会白付一次全窗口物化。
    if (!deltas.some(affectsWorkSegmentUsage)) return [];
    const usageDeltas: ConversationDelta[] = [];
    // 本批已整行替换过的 header 就地合并 usage：turn 收口与 guide 开段都会先写
    // 一条 header upsert，再补一条会让同一 revision 内出现同 rowId 的两个 row.upserted。
    const batchRowIndex = new Map<number, number>();
    deltas.forEach((delta, index) => {
      if (delta.op === "row.upserted" || delta.op === "row.appended") {
        batchRowIndex.set(delta.row.rowId, index);
      }
    });
    const mergeComputed = (header: TurnHeaderRow, segments: TurnWorkSegment[]) => {
      const changed = header.workSegments?.some((segment, index) => {
        const next = segments[index];
        return !next || !sameWorkSegmentUsage(segment.usage, next.usage);
      });
      if (!changed) return;
      const merged = { ...header, workSegments: segments };
      const batchIndex = batchRowIndex.get(header.rowId);
      if (batchIndex === undefined) {
        usageDeltas.push({ op: "row.upserted", row: merged });
        return;
      }
      const batchRow = deltas[batchIndex];
      if (batchRow?.op === "row.upserted" || batchRow?.op === "row.appended") {
        batchRow.row = merged;
      }
    };

    // 增量契约（spec「直播逐事件物化的增量契约」）：只对本事件实际写入的轮次重算，
    // 参与聚合的行 = rowsByTurnId 分组 + 本批整行替换的 overlay 版本，不再做
    // 不可变整窗复制的 prospective，也不遍历全部历史行。聚合是加法，与行遍历顺序无关。
    // row.removed 的删除范围可能横跨多轮且让下标整体位移、受影响集合未知——
    // rewind/分支切换是罕见路径，退回全量重算（含一次 prospective 复制）保正确性。
    let removalUnknown = false;
    const affectedTurnIds = new Set<string>();
    const batchOverlay = new Map<number, ConversationRow>();
    for (const delta of deltas) {
      if (delta.op === "row.removed") {
        removalUnknown = true;
        break;
      }
      if (delta.op !== "row.appended" && delta.op !== "row.upserted") continue;
      batchOverlay.set(delta.row.rowId, delta.row);
      if (affectsWorkSegmentUsage(delta)) affectedTurnIds.add(delta.row.turnId);
    }
    if (removalUnknown) {
      const rows = applyConversationDeltas(this.snapshot, deltas).rows.window;
      for (const header of rows) {
        if (header.kind !== "turnHeader" || !header.workSegments?.length) continue;
        mergeComputed(header, this.resolveWorkSegmentUsage(header, rows, nowMs));
      }
      return usageDeltas;
    }

    // 旧实现进入物化后重算全部 header，隐含承载了「运行中思考耗时的时刻口径」：
    // 含 streaming reasoning 的轮，其实时耗时随任意触发事件按 nowMs 推进（spec 76 行）。
    // 增量路径把该轮显式加入受影响集合，保持并发多轮下实时耗时照常刷新。
    const streamingReasoningRowId = this.streamingReasoningRowId;
    if (streamingReasoningRowId !== null) {
      const streamingRow =
        batchOverlay.get(streamingReasoningRowId) ?? this.findRow(streamingReasoningRowId);
      if (streamingRow) affectedTurnIds.add(streamingRow.turnId);
    }

    for (const turnId of affectedTurnIds) {
      const headerRowId = this.turnHeaderRowIdByTurnId.get(turnId);
      let header: ConversationRow | undefined =
        headerRowId === undefined
          ? undefined
          : (batchOverlay.get(headerRowId) ?? this.findRow(headerRowId));
      if (header?.kind !== "turnHeader") {
        // 本批刚 append 的 header 万一还没登记进 turnHeaderRowIdByTurnId（reduce 阶段
        // 登记先于 delta 应用，正常已可用），从 overlay 兜底，不漏新轮的首段重算。
        for (const row of batchOverlay.values()) {
          if (row.kind === "turnHeader" && row.turnId === turnId) {
            header = row;
            break;
          }
        }
      }
      if (header?.kind !== "turnHeader" || !header.workSegments?.length) continue;
      mergeComputed(
        header,
        this.resolveWorkSegmentUsage(header, this.collectTurnRows(turnId, batchOverlay), nowMs),
      );
    }
    return usageDeltas;
  }

  /** 受影响轮的参与行：rowsByTurnId 分组（snapshot 版本）+ 本批 overlay 的新版本/新追加行。 */
  private collectTurnRows(
    turnId: string,
    batchOverlay: ReadonlyMap<number, ConversationRow>,
  ): ConversationRow[] {
    const rows: ConversationRow[] = [];
    const indexes = this.rowsByTurnId.get(turnId);
    if (indexes) {
      for (const index of indexes) {
        const base = this.snapshot.rows.window[index];
        if (base === undefined) continue;
        rows.push(batchOverlay.get(base.rowId) ?? base);
      }
    }
    // 本批 appended 的行还没进 rowsByTurnId（应用发生在派生物化之后），按 overlay 补齐；
    // 聚合是加法，追加顺序不影响结果。
    for (const row of batchOverlay.values()) {
      if (row.turnId === turnId && !this.rowIndexById.has(row.rowId)) rows.push(row);
    }
    return rows;
  }

  private resolveWorkSegmentUsage(
    header: TurnHeaderRow,
    rows: readonly ConversationRow[],
    nowMs: number,
  ): TurnWorkSegment[] {
    const segments = header.workSegments ?? [];
    const usageBySegment = segments.map(
      (): WorkSegmentUsage => ({ toolCallCount: 0, reasoningDurationMs: 0 }),
    );

    for (const row of rows) {
      if (row.turnId !== header.turnId || row.kind === "turnHeader" || row.kind === "userInput") {
        continue;
      }
      const segmentIndex = resolveWorkSegmentIndex(segments, row.createdAt);
      const usage = usageBySegment[segmentIndex];
      if (!usage) continue;
      if (row.kind === "toolCall") {
        // 求和侧只做运行时加法：缺席字段按 0 参与累加，不写回存储、
        // 不污染逐字段 max 单调守卫（见 docs/specs/conversation-work-segment-usage.md）。
        // 工具本身计 1 次；SendMessage 续跑发起的那次子代理运行以 delegatedUsage 叠加。
        usage.toolCallCount =
          (usage.toolCallCount ?? 0) + 1 + (row.delegatedUsage?.toolCallCount ?? 0);
        usage.reasoningDurationMs =
          (usage.reasoningDurationMs ?? 0) + (row.delegatedUsage?.reasoningDurationMs ?? 0);
      } else if (row.kind === "reasoning") {
        const durationMs =
          row.durationMs !== undefined
            ? row.durationMs
            : row.state === "streaming"
              ? Math.max(0, nowMs - row.createdAt)
              : undefined;
        if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 0) {
          usage.reasoningDurationMs = (usage.reasoningDurationMs ?? 0) + durationMs;
        }
      } else if (row.kind === "subagent" && row.usage) {
        usage.toolCallCount = (usage.toolCallCount ?? 0) + (row.usage.toolCallCount ?? 0);
        usage.reasoningDurationMs =
          (usage.reasoningDurationMs ?? 0) + (row.usage.reasoningDurationMs ?? 0);
      }
    }

    return segments.map((segment, index) => ({
      ...segment,
      usage: usageBySegment[index],
    }));
  }

  /**
   * 基于本事件归约后的 prospective rows 原子生成 edit/retry actions。
   * action=true 必须蕴含命令层同 revision 下能解析出持久 message target；最新目标
   * 改变时同时 upsert 旧、新两行，客户端不需要按数组位置补推断。
   *
   * 增量契约：actions 资格只由「行结构 + control/pendingInteractions guard + 行
   * state + 权威 target 索引」驱动。纯流式文本增量（row.delta）不触碰任何一项，
   * 直接空转——text chunk 不再付出任何全窗扫描。非全量批只重算本批触碰的行与
   * 资格变化的波及行（旧 retry 入口、同轮旧 latest assistant）；row.removed、
   * 新轮首行 append 与 guard 键变化（rewind、compact、运行状态切换）走全量重建。
   * 可编辑资格
   * （editableEntityIds）在非全量批只增不减：target 登记与 userInput 行登记同批
   * （registerCanonicalUserRowTarget / onAssistantMessageStart），target 撤销只
   * 发生在 rewind 删行（全量路径），增量路径因此不会漏撤销。
   */
  private materializeCommandRowActions(reduced: ConversationDelta[]): ConversationDelta[] {
    let hasRowStructure = false;
    let needsFullRebuild = false;
    const statePatch: Record<string, unknown> = {};
    const batchOverlay = new Map<number, ConversationRow>();
    let touchedUserInput = false;
    for (const delta of reduced) {
      if (delta.op === "row.appended" || delta.op === "row.upserted") {
        hasRowStructure = true;
        batchOverlay.set(delta.row.rowId, delta.row);
        if (delta.row.kind === "userInput") touchedUserInput = true;
        // 物化先于快照替换与 rowsByTurnId 推进：appended 行的轮此刻查不到即新轮。
        // 新轮 append 让所有存量可编辑行的 editTruncateTurns 整体 +1，只有全量
        // 重建能刷新存量行；轮内追加（工具、assistant 段）不升级。
        if (delta.op === "row.appended" && !this.rowsByTurnId.has(delta.row.turnId)) {
          needsFullRebuild = true;
        }
      } else if (delta.op === "row.removed") {
        hasRowStructure = true;
        needsFullRebuild = true;
      } else if (delta.op === "state.updated") {
        Object.assign(statePatch, delta.patch);
        const activeWorks = (delta.patch.control as SessionControl | undefined)?.activeWorks;
        if (
          delta.patch.pendingInteractions !== undefined ||
          (activeWorks !== undefined && activeWorks !== this.snapshot.control.activeWorks)
        ) {
          needsFullRebuild = true;
        }
      }
    }
    if (needsFullRebuild) {
      return this.rebuildCommandRowActionsForAllRows(reduced, batchOverlay, statePatch);
    }
    if (!hasRowStructure) return [];
    return this.updateCommandRowActionsForAffectedRows(
      reduced,
      batchOverlay,
      statePatch,
      touchedUserInput,
    );
  }

  /** 物化的 guard 上下文：activeWorks/pendingInteractions 取 snapshot + 本批 state patch。 */
  private commandActionsGuard(statePatch: Record<string, unknown>): {
    compactActive: boolean;
    completionBlockingActive: boolean;
    pendingInteractionsEmpty: boolean;
  } {
    const control = (statePatch.control as SessionControl | undefined) ?? this.snapshot.control;
    const pendingInteractions =
      (statePatch.pendingInteractions as ConversationSnapshot["pendingInteractions"] | undefined) ??
      this.snapshot.pendingInteractions;
    return {
      compactActive: control.activeWorks.some((work) => work.kind === "compact"),
      completionBlockingActive: control.activeWorks.length > 0,
      pendingInteractionsEmpty: pendingInteractions.length === 0,
    };
  }

  /** 本批 overlay 优先的行读取：本批整行替换过的行必须读到新版本。 */
  private prospectRow(
    rowId: number,
    overlay: ReadonlyMap<number, ConversationRow>,
  ): ConversationRow | undefined {
    return overlay.get(rowId) ?? this.findRow(rowId);
  }

  /**
   * 全量重建（hydration 收口、rewind 删行、新轮 append、guard 键变化）：物化运行在
   * 快照替换之前，snapshot/rowsByTurnId/latestAssistant 索引都还不含本批 appended、
   * 仍含待删行，所以先构造展望行序列（window 裁掉 removed 后缀、叠加 appended、
   * upserted 行取 overlay 新版本），一切派生量都在序列上重算。相比旧的
   * applyConversationDeltas 整窗不可变复制，这里只复制一份行引用数组。
   */
  private rebuildCommandRowActionsForAllRows(
    reduced: readonly ConversationDelta[],
    batchOverlay: ReadonlyMap<number, ConversationRow>,
    statePatch: Record<string, unknown>,
  ): ConversationDelta[] {
    let removedFromRowId = Number.POSITIVE_INFINITY;
    const appendedRows: ConversationRow[] = [];
    for (const delta of reduced) {
      if (delta.op === "row.removed") {
        removedFromRowId = Math.min(removedFromRowId, delta.fromRowId);
      } else if (delta.op === "row.appended") {
        appendedRows.push(delta.row);
      }
    }
    const rows: ConversationRow[] = [];
    for (const base of this.snapshot.rows.window) {
      if (base.rowId >= removedFromRowId) continue;
      rows.push(batchOverlay.get(base.rowId) ?? base);
    }
    for (const row of appendedRows) rows.push(row);
    const guard = this.commandActionsGuard(statePatch);
    // 展望序列上的轮序（首次出现序）与 per-turn 最新 assistant，取代尚未推进的
    // rowsByTurnId / latestAssistantRowIdByTurnId 增量索引。
    const ordinalByTurnId = new Map<string, number>();
    let totalTurns = 0;
    for (const row of rows) {
      if (!ordinalByTurnId.has(row.turnId)) ordinalByTurnId.set(row.turnId, (totalTurns += 1));
    }
    const latestAssistantRowIdByTurn = new Map<string, number>();
    let latestAssistantRowId: number | null = null;
    for (const row of rows) {
      if (row.kind !== "assistantText") continue;
      const current = latestAssistantRowIdByTurn.get(row.turnId);
      if (current === undefined || row.rowId > current) {
        latestAssistantRowIdByTurn.set(row.turnId, row.rowId);
      }
      if (latestAssistantRowId === null || row.rowId > latestAssistantRowId) {
        latestAssistantRowId = row.rowId;
      }
    }
    const latestAssistant =
      latestAssistantRowId === null
        ? undefined
        : rows.find((row) => row.rowId === latestAssistantRowId);
    const latestRetryable = this.resolveLatestRetryable(
      latestAssistant,
      guard,
      batchOverlay,
      (turnId) => {
        const canonical = rows.find(
          (row) => row.turnId === turnId && row.kind === "userInput" && row.origin === "realUser",
        );
        return canonical ? this.entityIdByRowId.get(canonical.rowId) : undefined;
      },
    );
    // 可编辑权威 = 本次物化中所有「有 canonical editTarget 的 realUser 行」。
    // 放开中间轮编辑（specs/message-history-edit.md）后不再取倒序第一条；
    // 与命令 resolver 共用同一 authority（editableEntityIds），UI 显示 Edit 的
    // 行提交必可解析，不再出现 action 与 resolver 结论相反。
    const editableEntityIds = new Set<string>();
    if (!guard.compactActive) {
      for (const row of rows) {
        if (row.kind !== "userInput" || row.origin !== "realUser") continue;
        const entityId = this.entityIdByRowId.get(row.rowId);
        if (
          entityId !== undefined &&
          this.messageIdByRowId.has(row.rowId) &&
          this.editTargetByEntityId.has(entityId)
        ) {
          editableEntityIds.add(entityId);
        }
      }
    }
    // entity target 历史表会保留旧记录；仅撤销 row action 不足以阻止
    // entityId 直查绕过 actions。可编辑 authority 与 actions 在同一次
    // materialization 中更新，resolver 不再遍历 rows，也不把 rowId 当 canonical key。
    this.editableEntityIds = editableEntityIds;
    // 每个可编辑行之后的 product turn 数（编辑截断范围，specs/message-history-edit.md
    // 规则 13-14）：行之后的不同轮数 = 总轮数 − 行所在轮的轮序（ordinal 取展望序列
    // 首次出现序，与 rowsByTurnId key 插入序同口径）。0 = 末轮（无截断确认），
    // >0 = 中间轮（Undo 确认弹窗与时间线弱化的数据源）。
    const latestRetryableRowId = latestRetryable?.rowId ?? null;
    this.publishedRetryableRowId = latestRetryableRowId;
    const deltas: ConversationDelta[] = [];
    for (const row of rows) {
      if (row.kind !== "turnHeader" && row.kind !== "userInput" && row.kind !== "assistantText")
        continue;
      const delta = this.computeRowActionDelta(row, {
        guard,
        latestRetryableRowId,
        editableEntityIds,
        ordinalByTurnId,
        totalTurns,
        latestAssistantRowIdByTurn,
        batchOverlay,
      });
      if (delta) deltas.push(delta);
    }
    return deltas;
  }

  /**
   * 增量路径：只重算本批触碰的行与资格换行波及的行（旧 retry 入口、同轮旧
   * latest assistant 的 canFork 撤销）。入口已保证本批无删行、无新轮，因此
   * rowsByTurnId / latestAssistant 增量索引加上 appended 行兜底即覆盖全部展望
   * 状态；可编辑集合在本批无 userInput 结构行时原样复用（资格只增不减的依据
   * 见 materializeCommandRowActions 注释）。
   */
  private updateCommandRowActionsForAffectedRows(
    reduced: readonly ConversationDelta[],
    batchOverlay: ReadonlyMap<number, ConversationRow>,
    statePatch: Record<string, unknown>,
    touchedUserInput: boolean,
  ): ConversationDelta[] {
    const appendedRows: ConversationRow[] = [];
    const affectedRowIds = new Set<number>();
    for (const delta of reduced) {
      if (delta.op !== "row.appended" && delta.op !== "row.upserted") continue;
      affectedRowIds.add(delta.row.rowId);
      if (delta.op !== "row.appended") continue;
      appendedRows.push(delta.row);
      // appended 的 rowId 总是 window 尾最大：assistantText append 直接接棒本轮
      // latest；同轮旧 latest 的 canFork 随之撤销，必须并入受影响集合。
      if (delta.row.kind === "assistantText") {
        const previous = this.latestAssistantRowIdByTurnId.get(delta.row.turnId);
        this.latestAssistantRowIdByTurnId.set(delta.row.turnId, delta.row.rowId);
        if (previous !== undefined && previous !== delta.row.rowId) affectedRowIds.add(previous);
        if (
          this.latestAssistantRowIdOverall === null ||
          delta.row.rowId > this.latestAssistantRowIdOverall
        ) {
          this.latestAssistantRowIdOverall = delta.row.rowId;
        }
      }
    }
    const guard = this.commandActionsGuard(statePatch);
    const latestAssistant =
      this.latestAssistantRowIdOverall === null
        ? undefined
        : this.prospectRow(this.latestAssistantRowIdOverall, batchOverlay);
    // 同轮 realUser canonical cause：分组索引覆盖存量行，appended 行兜底在组后，
    // 两者拼接即 window 序。
    const latestRetryable = this.resolveLatestRetryable(
      latestAssistant,
      guard,
      batchOverlay,
      (turnId) => {
        const indexes = this.rowsByTurnId.get(turnId);
        if (indexes) {
          for (const index of indexes) {
            const row = this.snapshot.rows.window[index];
            if (row?.kind === "userInput" && row.origin === "realUser") {
              return this.entityIdByRowId.get(row.rowId);
            }
          }
        }
        for (const row of appendedRows) {
          if (row.turnId === turnId && row.kind === "userInput" && row.origin === "realUser") {
            return this.entityIdByRowId.get(row.rowId);
          }
        }
        return undefined;
      },
    );
    const latestRetryableRowId = latestRetryable?.rowId ?? null;
    // retry 入口换行时旧入口不一定在本批触碰集合里，显式并入撤销范围。
    if (
      this.publishedRetryableRowId !== null &&
      this.publishedRetryableRowId !== latestRetryableRowId
    ) {
      affectedRowIds.add(this.publishedRetryableRowId);
    }
    this.publishedRetryableRowId = latestRetryableRowId;
    let editableEntityIds = this.editableEntityIds;
    if (touchedUserInput) {
      const recomputed = new Set<string>();
      if (!guard.compactActive) {
        const collect = (row: ConversationRow): void => {
          if (row.kind !== "userInput" || row.origin !== "realUser") return;
          const entityId = this.entityIdByRowId.get(row.rowId);
          if (
            entityId !== undefined &&
            this.messageIdByRowId.has(row.rowId) &&
            this.editTargetByEntityId.has(entityId)
          ) {
            recomputed.add(entityId);
          }
        };
        for (const row of this.snapshot.rows.window) collect(row);
        for (const row of appendedRows) collect(row);
      }
      this.editableEntityIds = recomputed;
      editableEntityIds = recomputed;
    }
    // 新轮 append 已在入口升级为全量重建：rowsByTurnId keys 即全部展望轮。
    const ordinalByTurnId = new Map<string, number>();
    let totalTurns = 0;
    for (const turnId of this.rowsByTurnId.keys()) ordinalByTurnId.set(turnId, (totalTurns += 1));
    const deltas: ConversationDelta[] = [];
    for (const rowId of affectedRowIds) {
      const row = this.prospectRow(rowId, batchOverlay);
      if (!row) continue;
      if (row.kind !== "turnHeader" && row.kind !== "userInput" && row.kind !== "assistantText")
        continue;
      const delta = this.computeRowActionDelta(row, {
        guard,
        latestRetryableRowId,
        editableEntityIds,
        ordinalByTurnId,
        totalTurns,
        latestAssistantRowIdByTurn: this.latestAssistantRowIdByTurnId,
        batchOverlay,
      });
      if (delta) deltas.push(delta);
    }
    return deltas;
  }

  /**
   * retry 资格判定（全量/增量路径共用）。旧逻辑只按“最新完整 assistant”挑 retry，
   * background result 的 synthetic turn 因此会错误获得入口；若只在 find 条件里过滤
   * synthetic，又会跳过最新 background assistant，让更早真实用户轮的 retry 复活。
   * 这里必须先锁定全时间线最新 assistant，再校验同轮 realUser canonical cause
   * （由调用方按各自可用的索引提供查找闭包），保证普通 retry 不跨轮回退。
   */
  private resolveLatestRetryable(
    latestAssistant: ConversationRow | undefined,
    guard: { completionBlockingActive: boolean },
    batchOverlay: ReadonlyMap<number, ConversationRow>,
    firstRealUserEntityIdOfTurn: (turnId: string) => string | undefined,
  ): AssistantTextRow | undefined {
    if (
      guard.completionBlockingActive ||
      latestAssistant?.kind !== "assistantText" ||
      latestAssistant.state !== "complete" ||
      !this.messageIdByRowId.has(latestAssistant.rowId)
    ) {
      return undefined;
    }
    const headerId = this.turnHeaderRowIdByTurnId.get(latestAssistant.turnId);
    const header = headerId === undefined ? undefined : this.prospectRow(headerId, batchOverlay);
    if (header?.kind !== "turnHeader" || header.state === "running") return undefined;
    const canonicalUserEntityId = firstRealUserEntityIdOfTurn(latestAssistant.turnId);
    if (!canonicalUserEntityId || !this.editTargetByEntityId.has(canonicalUserEntityId)) {
      return undefined;
    }
    return latestAssistant;
  }

  /** 单行 actions 重算（全量与增量共用）：返回 upsert delta，无变化返回 null。 */
  private computeRowActionDelta(
    row: ConversationRow,
    context: {
      guard: {
        compactActive: boolean;
        completionBlockingActive: boolean;
        pendingInteractionsEmpty: boolean;
      };
      latestRetryableRowId: number | null;
      editableEntityIds: ReadonlySet<string>;
      ordinalByTurnId: ReadonlyMap<string, number>;
      totalTurns: number;
      latestAssistantRowIdByTurn: ReadonlyMap<string, number>;
      batchOverlay: ReadonlyMap<number, ConversationRow>;
    },
  ): ConversationDelta | null {
    if (row.kind !== "turnHeader" && row.kind !== "userInput" && row.kind !== "assistantText")
      return null;
    const nextActions = { ...row.actions };
    if (row.kind === "turnHeader") {
      const canRewindFiles =
        !context.guard.completionBlockingActive &&
        context.guard.pendingInteractionsEmpty &&
        row.state !== "running" &&
        row.fileChanges?.state === "active";
      if (canRewindFiles) nextActions.canRewindFiles = true;
      else delete nextActions.canRewindFiles;
    } else if (row.kind === "userInput") {
      const rowEntityId = this.entityIdByRowId.get(row.rowId);
      if (rowEntityId !== undefined && context.editableEntityIds.has(rowEntityId)) {
        nextActions.canEdit = true;
        nextActions.editDisposition = "rewind";
        // 行自身轮不计入截断范围（specs/message-history-edit.md 规则 13-14 与
        // 2026-10-05 真机回归：同轮后继行不得让该轮多算 1）。
        const ownOrdinal = context.ordinalByTurnId.get(row.turnId) ?? context.totalTurns;
        nextActions.editTruncateTurns = context.totalTurns - ownOrdinal;
      } else {
        delete nextActions.canEdit;
        delete nextActions.editDisposition;
        delete nextActions.editTruncateTurns;
      }
    } else {
      if (row.rowId === context.latestRetryableRowId) nextActions.canRetry = true;
      else delete nextActions.canRetry;
      const headerId = this.turnHeaderRowIdByTurnId.get(row.turnId);
      const header =
        headerId === undefined ? undefined : this.prospectRow(headerId, context.batchOverlay);
      // 压缩只在持久历史尾部追加记录，不会改变已完成回复的 Fork 边界。
      const canFork =
        row.state === "complete" &&
        header?.kind === "turnHeader" &&
        header.state === "completedSuccess" &&
        context.latestAssistantRowIdByTurn.get(row.turnId) === row.rowId &&
        this.messageIdByRowId.has(row.rowId);
      if (canFork) nextActions.canFork = true;
      else delete nextActions.canFork;
    }
    const actions = Object.keys(nextActions).length > 0 ? nextActions : undefined;
    if (JSON.stringify(actions) === JSON.stringify(row.actions)) return null;
    const nextRow: ConversationRow = { ...row, actions };
    if (!actions) delete nextRow.actions;
    return { op: "row.upserted", row: nextRow };
  }

  // revision 递进：本事件含任一结构性 delta → revision +1，
  // 且携带规则要求 deltas 中必含 state.updated.revision。
  private attachRevision(deltas: ConversationDelta[]): ConversationDelta[] {
    if (!deltas.some(deltaBumpsRevision)) return deltas;
    const revision = this.snapshot.revision + 1;
    const last = deltas[deltas.length - 1];
    if (last?.op === "state.updated") {
      return [...deltas.slice(0, -1), { op: "state.updated", patch: { ...last.patch, revision } }];
    }
    return [...deltas, { op: "state.updated", patch: { revision } }];
  }

  /**
   * 会话活动版本必须与同一事件的正文 delta 同批提交。
   *
   * 只在版本真正变化时追加 state.updated；非活动事件（record.updatedAt 未推进）
   * 与同毫秒重复事件不产额外帧。该键不属于 revision-bearing，避免高频活动抖动 CAS。
   */
  private attachLastActivityAt(
    deltas: ConversationDelta[],
    lastActivityAt: number | undefined,
  ): ConversationDelta[] {
    if (
      lastActivityAt === undefined ||
      !Number.isFinite(lastActivityAt) ||
      this.snapshot.lastActivityAt === lastActivityAt
    ) {
      return deltas;
    }
    const last = deltas[deltas.length - 1];
    if (last?.op === "state.updated") {
      return [
        ...deltas.slice(0, -1),
        { op: "state.updated", patch: { ...last.patch, lastActivityAt } },
      ];
    }
    return [...deltas, { op: "state.updated", patch: { lastActivityAt } }];
  }

  private reduce(fact: CanonicalConversationFact): ConversationDelta[] {
    const event = fact.event;
    switch (event.type) {
      case SessionEventType.SessionCreated:
        return this.onSessionCreated(event);
      case SessionEventType.SessionResumed:
        return this.onSessionResumed(event);
      case SessionEventType.SessionTitleUpdated:
        return this.onSessionTitleUpdated(event);
      case SessionEventType.TurnStarted:
        if (fact.semanticKind !== "userIntent") return [];
        return [
          ...this.onTurnStarted(fact),
          // model-only 维护 turn（manual /compact、goal continuation）没有资格
          // 承载 SessionStart 摘要；pending 保持到下一条 user-visible 真实 turn。
          ...(this.currentTurnStartedModelOnly
            ? []
            : this.flushPendingSessionHookInvocations(fact.productTurnId)),
        ];
      case SessionEventType.ModelStreaming: {
        if (fact.semanticKind !== "assistantSegment") return [];
        const shouldClearApiRetry =
          this.acceptsActiveModelEvent(event) &&
          isZCodeModelRetryRecoveryProgressPayload(
            event.payload as unknown as Record<string, unknown>,
          );
        const streamingDeltas = this.onModelStreaming(fact);
        return shouldClearApiRetry
          ? [...streamingDeltas, ...this.setApiRetry(null)]
          : streamingDeltas;
      }
      case SessionEventType.ModelNetworkStatus:
        return this.onModelNetworkStatus(event);
      case SessionEventType.StreamRecoveryStarted:
        return this.onStreamRecoveryStarted(event);
      case SessionEventType.StreamRecoveryTailDiscarded:
        return this.onStreamRecoveryTailDiscarded(event);
      case SessionEventType.StreamRecoveryRetryStarted:
        return this.onStreamRecoveryRetryStarted(event);
      case SessionEventType.ModelSelected:
        return this.onModelSelected(event);
      case SessionEventType.ModelRequest:
        return this.onModelRequest(event);
      case SessionEventType.ModelComplete:
        return this.onModelComplete(event);
      case SessionEventType.ToolCallScheduled:
        return this.onToolCallScheduled(event);
      case SessionEventType.PlanFileWritten:
        return this.onPlanFileWritten(event);
      case SessionEventType.ToolCallStarted:
      case SessionEventType.ToolCallProgress:
        return this.onToolCallActivity(event);
      case SessionEventType.ToolCallResult:
        return this.onToolCallResult(event);
      case SessionEventType.ToolCallError:
        return this.onToolCallError(event);
      case SessionEventType.PermissionRequested:
        return this.onPermissionRequested(event);
      case SessionEventType.PermissionResolved:
        return this.onPermissionResolved(event);
      case SessionEventType.PermissionDenied:
        return this.onPermissionDenied(event);
      case SessionEventType.UserInputAutoResolutionUpdated:
        return this.onUserInputAutoResolutionUpdated(event);
      case SessionEventType.WorkspaceHookReviewRequested:
        return this.onWorkspaceHookReviewRequested(event);
      case SessionEventType.WorkspaceHookReviewSettled:
        return this.onWorkspaceHookReviewSettled(event);
      case SessionEventType.WorkspaceHookReviewSuperseded:
        return this.onWorkspaceHookReviewSuperseded(event);
      case SessionEventType.WorkspaceHookAdmissionUpdated:
        return this.onWorkspaceHookAdmissionUpdated(event);
      case SessionEventType.HookRunStarted:
      case SessionEventType.HookRunProgress:
      case SessionEventType.HookRunCompleted:
      case SessionEventType.HookRunFailed:
      case SessionEventType.HookRunBlocked:
        return this.onHookRunLifecycle(event);
      case SessionEventType.TurnSteerQueued:
        return this.onTurnSteerQueued(event);
      case SessionEventType.TurnSteerDeliveryChanged:
        return this.onTurnSteerDeliveryChanged(event);
      case SessionEventType.TurnSteerDispatchChanged:
        return this.onTurnSteerDispatchChanged(event);
      case SessionEventType.TurnSteerDrained:
        return this.onTurnSteerDrained(event);
      case SessionEventType.TurnSteerDiscarded:
        return this.onTurnSteerDiscarded(event);
      case SessionEventType.SessionInputPromoted:
        return this.onSessionInputPromoted(event);
      case SessionEventType.TurnSteerReordered:
        return this.onTurnSteerReordered(event);
      case SessionEventType.QueueAutoDrainChanged:
        return this.onQueueAutoDrainChanged(event);
      case SessionEventType.FollowupModeChanged:
        return this.onFollowupModeChanged(event);
      case SessionEventType.SessionModeChanged:
        return this.onSessionModeChanged(event);
      case SessionEventType.SessionWorktreeChanged:
        return this.onSessionWorktreeChanged(event);
      case SessionEventType.TurnComplete:
        return this.onTurnComplete(event);
      case SessionEventType.TurnError:
        return this.onTurnError(event);
      case SessionEventType.TurnResumed:
        return this.onTurnResumed(event);
      case SessionEventType.CompactStarted:
      case SessionEventType.CompactCompleted:
      case SessionEventType.CompactFailed:
        return this.onCompactLifecycle(event);
      case SessionEventType.TargetChanged:
        return this.onTargetChanged(event);
      case SessionEventType.TargetCompletionVerification:
        return this.onTargetVerification(event);
      case SessionEventType.SessionForked:
        return this.onSessionForked(event);
      case SessionEventType.RewindTriggered:
        return this.onRewindTriggered(event);
      case SessionEventType.BackgroundTaskStarted:
      case SessionEventType.BackgroundTaskUpdated:
      case SessionEventType.BackgroundTaskCompleted:
        return this.onBackgroundTaskLifecycle(event);
      case SessionEventType.DynamicWorkflowRunProgress:
        return this.onDynamicWorkflowRunProgress(event);
      case SessionEventType.SubagentSpawned:
        return this.onSubagentSpawned(event);
      case SessionEventType.SubagentMessage:
        return this.onSubagentMessage(event);
      case SessionEventType.SubagentProgress:
        return this.onSubagentProgress(event);
      case SessionEventType.SubagentStopped:
        return this.onSubagentStopped(event);
      default:
        return [];
    }
  }

  /** A persisted started-only Hook cannot still be running after a real runtime resume. */
  private onSessionResumed(event: SessionEvent): ConversationDelta[] {
    const endedAt = this.ms(event);
    const deltas: ConversationDelta[] = [];
    // Runtime epoch 切换前尚未归位的 session Hook 不得附着到新 epoch 的下一轮；
    // 新 Runtime 会重新产生自己的 resume SessionStart lifecycle。
    this.pendingSessionHookInvocations.clear();
    for (const row of this.snapshot.rows.window) {
      if (row.kind !== "hookInvocation" || row.state !== "running") continue;
      const executions = row.executions.map(
        (execution): HookExecutionProjection =>
          execution.state === "running"
            ? {
                ...execution,
                state: "failed",
                outcome: "cancelled",
                endedAt,
                durationMs: Math.max(0, endedAt - execution.startedAt),
              }
            : execution,
      );
      deltas.push({
        op: "row.upserted",
        row: {
          ...row,
          state: "failed",
          executions,
          endedAt,
          durationMs: Math.max(0, endedAt - row.startedAt),
        },
      });
    }
    const pendingInteractions = this.snapshot.pendingInteractions.filter(
      (interaction) => interaction.payload.kind !== "workspaceHookReview",
    );
    if (pendingInteractions.length !== this.snapshot.pendingInteractions.length) {
      // reviewFlowId/generation 只在单个 Runtime controller 内单调。
      // Runtime 重启后旧 Requested 会先被 replay，而新 flow 又从 generation=1 开始；
      // SessionResumed 是明确的新 Runtime epoch 边界，必须先淘汰旧 Runtime 无法再解析的审核。
      deltas.push({ op: "state.updated", patch: { pendingInteractions } });
    }
    // 软门禁:resume 后 activate 会重新上报 admission 状态。
    // epoch 清理时置 null,避免旧 Runtime 的提示条残留到新 Runtime 接管前。
    if (this.snapshot.workspaceHookAdmission !== null) {
      deltas.push({ op: "state.updated", patch: { workspaceHookAdmission: null } });
    }
    return deltas;
  }

  private onHookRunLifecycle(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as HookRunLifecyclePayload;
    const hookInvocationId = payload.hookInvocationId;
    const hookCount = payload.hookCount;
    if (
      !hookInvocationId ||
      !payload.hookRunId ||
      !Number.isInteger(hookCount) ||
      (hookCount ?? 0) <= 0 ||
      !Number.isInteger(payload.hookIndex) ||
      payload.hookIndex < 0
    ) {
      return [];
    }
    if (this.rewoundHookInvocationIds.has(hookInvocationId)) return [];

    const rowId = this.hookRowIdByInvocationId.get(hookInvocationId);
    const existing = rowId === undefined ? undefined : this.findRow(rowId);
    const existingRow = existing?.kind === "hookInvocation" ? existing : undefined;
    const pending = this.pendingSessionHookInvocations.get(hookInvocationId);
    const previousExecutions = existingRow?.executions ?? pending?.content.executions ?? [];
    const previousExecution = previousExecutions.find(
      (execution) => execution.hookRunId === payload.hookRunId,
    );
    const descriptor = payload.descriptor;
    if (
      !previousExecution &&
      (descriptor?.clientVisible !== true || descriptor.sourceKind === "internal")
    ) {
      return [];
    }
    const state = this.hookExecutionState(event.type);
    const startedAt =
      typeof payload.startedAt === "number" && Number.isFinite(payload.startedAt)
        ? payload.startedAt
        : (previousExecution?.startedAt ?? this.ms(event));
    const endedAt = state === "running" ? undefined : this.ms(event);
    const durationMs =
      typeof payload.durationMs === "number" && Number.isFinite(payload.durationMs)
        ? Math.max(0, payload.durationMs)
        : endedAt === undefined
          ? undefined
          : Math.max(0, endedAt - startedAt);
    const outcome = this.hookExecutionOutcome(event.type, payload.outcome);
    const didExecute =
      previousExecution?.didExecute === true || event.type === SessionEventType.HookRunStarted;
    const sourceKind = previousExecution?.sourceKind ?? descriptor?.sourceKind;
    if (sourceKind === undefined || sourceKind === "internal") return [];
    const blockReason = payload.blockReason ?? previousExecution?.blockReason;
    const execution: HookExecutionProjection = {
      hookRunId: String(payload.hookRunId),
      hookIndex: payload.hookIndex,
      didExecute,
      state,
      ...(outcome ? { outcome } : {}),
      ...(blockReason ? { blockReason } : {}),
      startedAt,
      ...(endedAt !== undefined ? { endedAt } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      displayName:
        previousExecution?.displayName ??
        (descriptor
          ? hookExecutionDisplayName(descriptor, payload.hookIndex)
          : `Hook #${payload.hookIndex + 1}`),
      sourceKind,
      ...(previousExecution?.pluginName || descriptor?.pluginName
        ? { pluginName: previousExecution?.pluginName ?? descriptor?.pluginName }
        : {}),
      ...(payload.toolName || previousExecution?.toolName
        ? { toolName: payload.toolName ?? previousExecution?.toolName }
        : {}),
    };
    const byRunId = new Map(
      previousExecutions.map((candidate) => [candidate.hookRunId, candidate]),
    );
    byRunId.set(execution.hookRunId, execution);
    const executions = [...byRunId.values()].toSorted(
      (left, right) => left.hookIndex - right.hookIndex,
    );
    const rowState = this.hookInvocationState(executions, hookCount as number);
    const invocationStartedAt = Math.min(...executions.map((candidate) => candidate.startedAt));
    const invocationEndedAt =
      rowState === "running"
        ? undefined
        : Math.max(...executions.map((candidate) => candidate.endedAt ?? candidate.startedAt));

    const content: HookInvocationRowContent = {
      kind: "hookInvocation",
      hookInvocationId,
      hookEventName: payload.hookEventName,
      hookCount: hookCount as number,
      state: rowState,
      startedAt: invocationStartedAt,
      ...(invocationEndedAt !== undefined
        ? {
            endedAt: invocationEndedAt,
            durationMs: Math.max(0, invocationEndedAt - invocationStartedAt),
          }
        : {}),
      lane: this.hookInvocationLane(payload.hookEventName),
      ...(payload.toolCallId ? { anchorToolCallId: String(payload.toolCallId) } : {}),
      executions,
    };

    if (existingRow) {
      const blockErrorDelta = this.hookBlockErrorDelta(event, payload, didExecute, blockReason);
      return [
        {
          op: "row.upserted",
          row: {
            ...existingRow,
            ...content,
          },
        },
        ...(blockErrorDelta ? [blockErrorDelta] : []),
      ];
    }

    if (
      pending ||
      !event.turnId ||
      // 维护 turn 排除只属于 SessionStart——首条输入即 /compact 时
      // SessionStart Hook 携带 compact turnId 到达，不能直挂，先入 pending 等
      // 真实 turn。model-only ≠ 维护 turn：background_task / subagent_message /
      // goal continuation 轮同样是 model-only，但它们是会真实跑工具的 agent 轮，
      // 其 PreToolUse/PostToolUse/Stop 必须按 event.turnId 直挂原轮（与 cold
      // merge 归属对齐），否则会被 pending 吞掉、错误堆到下一个用户轮。
      (payload.hookEventName === "SessionStart" &&
        (this.currentTurnId === null || this.currentTurnStartedModelOnly))
    ) {
      // startup SessionStart 虽可能已经携带 runtime turnId，但此时 TurnStarted 尚未建立
      // runtimeTurnId -> productTurnId 映射；提前 append 会把它拆成独立 footer。
      this.pendingSessionHookInvocations.set(hookInvocationId, {
        firstEvent: pending?.firstEvent ?? event,
        content,
      });
      return [];
    }

    const turnId = this.turnIdOf(event);
    const rowBase = this.rowBase(event, turnId, hookInvocationId);
    const row: HookInvocationRow = {
      ...rowBase,
      ...content,
    };
    this.hookRowIdByInvocationId.set(hookInvocationId, row.rowId);
    const blockErrorDelta = this.hookBlockErrorDelta(event, payload, didExecute, blockReason);
    return [{ op: "row.appended", row }, ...(blockErrorDelta ? [blockErrorDelta] : [])];
  }

  /**
   * UserPromptSubmit 的 executed block 是当前输入的可见错误，但不是 task 失败。
   * 将它投影到 transient lastError，让 ChatErrorBanner 直接展示原因；下一轮 TurnStarted
   * 会按既有生命周期清理它。admission-only block 和工具边界 block 仍只保留在 Hook 摘要。
   */
  private hookBlockErrorDelta(
    event: SessionEvent,
    payload: HookRunLifecyclePayload,
    didExecute: boolean,
    blockReason: string | undefined,
  ): ConversationDelta | null {
    if (
      event.type !== SessionEventType.HookRunBlocked ||
      payload.hookEventName !== "UserPromptSubmit" ||
      !didExecute ||
      !blockReason
    ) {
      return null;
    }
    const diagnosticMessage = [payload.stderrPreview, payload.errorMessage, payload.stdoutPreview]
      .map((value) => value?.trim())
      .find((value) => value && value !== blockReason);
    const displayReason = diagnosticMessage ?? blockReason;
    const message =
      displayReason === USER_PROMPT_HOOK_BLOCK_ERROR_TYPE
        ? USER_PROMPT_HOOK_BLOCK_ERROR_TYPE
        : `${USER_PROMPT_HOOK_BLOCK_ERROR_TYPE}: ${displayReason}`;
    const detail = [
      `Hook block reason: ${blockReason}`,
      ...(diagnosticMessage ? [`Hook error: ${diagnosticMessage}`] : []),
    ].join("\n");
    return {
      op: "state.updated",
      patch: this.controlPatch({
        lastError: {
          code: "fault.runtime.hookBlocked",
          message,
          recoverable: false,
          at: this.ms(event),
          source: "runtime",
          traceId: String(event.traceId),
          ...(detail ? { detail } : {}),
          attribution: {
            source: "runtime",
            reason: "hook_blocked",
          },
        },
      }),
    };
  }

  private flushPendingSessionHookInvocations(turnId: string): ConversationDelta[] {
    if (this.pendingSessionHookInvocations.size === 0) return [];
    const deltas: ConversationDelta[] = [];
    for (const [hookInvocationId, pending] of this.pendingSessionHookInvocations) {
      const row: HookInvocationRow = {
        ...this.rowBase(pending.firstEvent, turnId, hookInvocationId),
        ...pending.content,
      };
      this.hookRowIdByInvocationId.set(hookInvocationId, row.rowId);
      deltas.push({ op: "row.appended", row });
    }
    this.pendingSessionHookInvocations.clear();
    return deltas;
  }

  private hookExecutionState(eventType: SessionEvent["type"]): HookExecutionProjection["state"] {
    if (eventType === SessionEventType.HookRunFailed) return "failed";
    if (
      eventType === SessionEventType.HookRunCompleted ||
      eventType === SessionEventType.HookRunBlocked
    ) {
      return "completed";
    }
    return "running";
  }

  private hookExecutionOutcome(
    eventType: SessionEvent["type"],
    outcome: HookRunLifecyclePayload["outcome"],
  ): HookExecutionProjection["outcome"] {
    if (outcome) return outcome;
    if (eventType === SessionEventType.HookRunCompleted) return "success";
    if (eventType === SessionEventType.HookRunBlocked) return "blocked";
    if (eventType === SessionEventType.HookRunFailed) return "failed";
    return undefined;
  }

  private hookInvocationState(
    executions: readonly HookExecutionProjection[],
    hookCount: number,
  ): HookInvocationRow["state"] {
    if (
      executions.length < hookCount ||
      executions.some((execution) => execution.state === "running")
    ) {
      return "running";
    }
    return executions.some((execution) => execution.state === "failed") ? "failed" : "completed";
  }

  private hookInvocationLane(
    eventName: HookRunLifecyclePayload["hookEventName"],
  ): HookInvocationRow["lane"] {
    if (eventName === "PreToolUse" || eventName === "PermissionRequest") return "toolBefore";
    if (eventName === "PostToolUse" || eventName === "PostToolUseFailure") return "toolAfter";
    return "assistantWork";
  }

  /**
   * rewind/edit/retry 的 live 投影截断（editUserQuery/retryTurn 的
   * `row.removed(target 起)`）。RewindTriggered 带 targetMessageId → 反查 rowId →
   * 从该行所属 turn 的首行（turnHeader）起整段移除，让 live 订阅者即时看到截断，
   * 后续 editRerun 新 turn 走既有事件路径追加。冷订阅/刷新的 truncated transcript
   * 由 transcript 合成 hydration 兜底重建。
   * messageId 反查不到（user 行暂无 messageId、或迟到）时返回空，不误删。
   */
  private onRewindTriggered(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as {
      targetMessageId?: string;
      scope?: string;
      branchCutAfterMessageId?: string;
      branchGeneration?: number;
      createdMessageId?: string;
      reason?: string;
    };
    if (payload.scope === "workspace" && payload.reason === "file_summary_rewind") {
      const targetMessageId = payload.targetMessageId;
      if (!targetMessageId) return [];
      const targetRowId = this.rowIdForMessageId(targetMessageId);
      if (targetRowId === null) return [];
      const targetRow = this.findRow(targetRowId);
      if (!targetRow) return [];
      const headerRowId = this.turnHeaderRowIdByTurnId.get(targetRow.turnId);
      const headerRow = headerRowId !== undefined ? this.findRow(headerRowId) : undefined;
      if (headerRow?.kind !== "turnHeader" || !headerRow.fileChanges) return [];
      return [
        {
          op: "row.upserted",
          row: {
            ...headerRow,
            fileChanges: {
              ...headerRow.fileChanges,
              state: "reverted",
            },
          },
        },
      ];
    }
    // 新语义只消费带 branchGeneration/cut 的已提交 conversation rewind；createdMessageId
    // 仅兼容旧 transcript。失败/冲突不发事件，因此不会制造 UI 假截断。
    const applied =
      (payload.branchGeneration !== undefined && payload.branchCutAfterMessageId !== undefined) ||
      payload.createdMessageId !== undefined;
    if ((payload.scope !== "conversation" && payload.scope !== "both") || !applied) return [];
    const targetMessageId = payload.targetMessageId;
    if (!targetMessageId) return [];
    const targetRowId = this.rowIdForMessageId(targetMessageId);
    if (targetRowId === null) return [];
    const targetRow = this.findRow(targetRowId);
    if (!targetRow) return [];
    // 从该行所属 turn 的首行起移除（整段 turn 被 rewind/edit/retry 替换）。
    // 例外（specs/message-history-edit.md 规则 41）：guide steer（引导）行由
    // onTurnSteerDrained 内联进原任务轮（仅 queue 交付才切段），rewind 锚点是引导
    // 消息本身，runtime keptMessageIDs 保留同轮前缀；若仍从 turnHeader 起删，会把
    // 同轮前序行（原始任务消息气泡）从时间线误删，与冷恢复重建结果不一致
    //（真机 2026-10-06：编辑引导消息后「前面那条消息不见了」，刷新才复活）。
    const turnHeaderRowId = this.turnHeaderRowIdByTurnId.get(targetRow.turnId) ?? targetRowId;
    const fromRowId =
      targetRow.kind === "userInput" && targetRow.guided === true
        ? targetRowId
        : Math.min(turnHeaderRowId, targetRowId);
    // 截断后要与保留分支比较，不能把已删除请求的模型带到下一轮。
    while (
      this.lastExecutionModel.kind === "known" &&
      this.lastExecutionModel.anchorRowId >= fromRowId
    ) {
      this.lastExecutionModel = this.lastExecutionModel.previousSegment;
    }
    // 清理被移除行的 messageId/tool 索引，避免悬挂映射。
    for (const [rowId] of this.messageIdByRowId) {
      if (rowId >= fromRowId) this.messageIdByRowId.delete(rowId);
    }
    for (const [messageId, rowId] of this.outputContinuationRowIdByMessageId) {
      if (rowId >= fromRowId) this.outputContinuationRowIdByMessageId.delete(messageId);
    }
    for (const [rowId, entityId] of this.entityIdByRowId) {
      if (rowId >= fromRowId) {
        this.entityIdByRowId.delete(rowId);
        this.editTargetByEntityId.delete(entityId);
      }
    }
    for (const [hookInvocationId, rowId] of this.hookRowIdByInvocationId) {
      if (rowId >= fromRowId) {
        this.rewoundHookInvocationIds.add(hookInvocationId);
        this.hookRowIdByInvocationId.delete(hookInvocationId);
      }
    }
    return [{ op: "row.removed", fromRowId }];
  }

  /** messageId → rowId 反查（messageIdByRowId 的逆向线性扫描；行数有界，无需额外索引）。 */
  private rowIdForMessageId(messageId: string): number | null {
    const continuationRowId = this.outputContinuationRowIdByMessageId.get(messageId);
    if (continuationRowId !== undefined) return continuationRowId;
    for (const [rowId, mid] of this.messageIdByRowId) {
      if (mid === messageId) return rowId;
    }
    return null;
  }

  /**
   * 任意 rowId → 其所属 turn 的 rewind 锚点 messageId。新 live/cold user row 都应
   * 直接携持久 user messageId；同 turn assistant 只保留为旧事件兼容 fallback。
   * `canEdit` 不允许依赖该 fallback，必须由 user row 自身的 exact target 驱动。
   */
  getTurnRewindAnchor(rowId: number): string | null {
    return this.rewindAnchorForRows(this.snapshot.rows.window, rowId);
  }

  private rewindAnchorForRows(rows: readonly ConversationRow[], rowId: number): string | null {
    const row = rows.find((candidate) => candidate.rowId === rowId);
    if (!row) return null;
    const turnId = row.turnId;
    for (const [candidateRowId, messageId] of this.messageIdByRowId) {
      const candidate = rows.find((item) => item.rowId === candidateRowId);
      if (candidate && candidate.turnId === turnId) return messageId;
    }
    return null;
  }

  /**
   * real-user row 的展示身份与命令身份必须原子登记。
   * TurnSteerDrained 曾只写 messageId/entityId，漏写 edit target，
   * 导致 UI action 与 editUserQuery resolver 对同一行得出相反结论。
   */
  private registerCanonicalUserRowTarget(
    rowId: number,
    entityId: string,
    editTarget?: ConversationEditTarget,
  ): void {
    this.entityIdByRowId.set(rowId, entityId);
    if (!editTarget) return;
    this.messageIdByRowId.set(rowId, editTarget.transcriptMessageId);
    this.editTargetByEntityId.set(entityId, editTarget);
  }

  // ── 生命周期 ──

  private onSessionCreated(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as { contextWindow?: number };
    this.contextWindowState.maxTokens = payload.contextWindow ?? null;
    // draft 语义：会话实体已存在、无 row；phase 保持 draft，无可见 delta。
    return [];
  }

  // renameSession / 自动标题：SessionTitleUpdated(title, source) → 更新 meta。
  // custom（用户重命名）优先级最高，已 custom 后不再被 generated 覆盖（与 core titleSource 一致）。
  private onSessionTitleUpdated(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as {
      title?: string;
      source?: string;
    };
    const title = payload.title ?? "";
    // core 的 titleSource 有 4 值（default/first_input/generated/custom）；投影 meta 归一为
    // default/generated/custom（first_input 归入 generated：都属"非用户显式"）。
    const source: "default" | "generated" | "custom" =
      payload.source === "custom"
        ? "custom"
        : payload.source === "default"
          ? "default"
          : "generated";
    const prev = this.snapshot.meta;
    if (prev.titleSource === "custom" && source === "generated") return [];
    if (prev.title === title && prev.titleSource === source) return [];
    return [
      {
        op: "state.updated",
        patch: { meta: { title, titleSource: source } },
      },
    ];
  }

  private onTurnStarted(fact: CanonicalUserIntentFact): ConversationDelta[] {
    const event = fact.event;
    const runtimeTurnId = fact.runtimeTurnId;
    const turnId = fact.productTurnId;
    this.currentTurnId = runtimeTurnId;
    this.currentTurnStartedModelOnly = fact.visibility === "modelOnly";
    // 新 runtimeTurn：product turn 映射归零（1:1），工时基准 = 本轮起点。
    this.productTurnIdByRuntimeTurnId.delete(runtimeTurnId);
    if (turnId !== runtimeTurnId) this.productTurnIdByRuntimeTurnId.set(runtimeTurnId, turnId);
    this.runtimeTurnIdByProductTurnId.set(turnId, runtimeTurnId);
    this.productTurnSplitOrdinalByRuntimeTurnId.delete(runtimeTurnId);
    this.currentProductTurnStartedAtMs = this.ms(event);
    this.streamingTextRowId = null;
    this.streamingReasoningRowId = null;
    this.outputContinuationTextRowId = null;

    // background Agent 的 ToolCallResult 只是 launch ACK，先把工具行收口成
    // success；子 Agent 的真实终态随后只作为 model-only task-notification 开新轮。
    // V4 过去没有按 tool-use-id 消费这条权威事实，因此 429 后卡片会永久停在 completed。
    const deltas: ConversationDelta[] = this.applyBackgroundTaskNotification(fact);
    const sharedContextRef = fact.sharedContextRefs?.[0];
    if (
      sharedContextRef &&
      this.snapshot.sharedContextImport &&
      "contextId" in this.snapshot.sharedContextImport &&
      this.snapshot.sharedContextImport.contextId === sharedContextRef.context_id &&
      (this.snapshot.sharedContextImport.status === "pending" ||
        this.snapshot.sharedContextImport.status === "reserved")
    ) {
      const sharedContextImport = {
        ...this.snapshot.sharedContextImport,
        status: "attached" as const,
      };
      this.snapshot = { ...this.snapshot, sharedContextImport };
      deltas.push({ op: "state.updated", patch: { sharedContextImport } });
    }
    const headerBase = this.rowBase(event, turnId, turnId);
    // 行目标注册（editUserQuery 重发沿用冻结值的内部锚点）与协议行的 admissionMode
    // 同源同值域；这里一并守门，旧值（build/edit/auto）不进入任何下游消费方。
    const intentMode = frozenSubmissionMode(fact.mode);
    const header: TurnHeaderRow = {
      ...headerBase,
      kind: "turnHeader",
      origin: fact.turnHeaderOrigin,
      executionKind: fact.executionKind,
      ...(fact.sourceCommandId ? { sourceCommandId: fact.sourceCommandId } : {}),
      ...(fact.originMeta ? { originMeta: fact.originMeta } : {}),
      ...(fact.workflowLaunch ? { workflowLaunch: fact.workflowLaunch } : {}),
      state: "running",
      startedAt: headerBase.createdAt,
      // agent 轮次才有工作段；工作段自带 usage，冷恢复与直播用同一套口径。
      ...(fact.executionKind === "agent"
        ? {
            workSegments: [
              {
                segmentId: `${turnId}:initial`,
                startedAt: headerBase.createdAt,
              },
            ],
          }
        : {}),
    };

    this.turnHeaderRowIdByTurnId.set(turnId, header.rowId);
    deltas.push({ op: "row.appended", row: header });

    // model-only 输入（goal continuation 等）不产生可见 userInput row。
    if (fact.visibility === "visible") {
      const rowBase = this.rowBase(event, turnId, fact.entityId);
      const rootSourceCommandId = fact.provenance?.sourceCommandId ?? fact.sourceCommandId;
      const attachments = fact.attachments?.map((attachment, index) => ({
        ...attachment,
        ref: attachment.ref ?? `turn-attachment/${rowBase.rowId}/${index}`,
      }));
      const admissionMode = frozenSubmissionMode(fact.mode);
      const row: UserInputRow = {
        ...rowBase,
        kind: "userInput",
        text: fact.input,
        origin: fact.origin,
        ...(fact.sourceCommandId ? { sourceCommandId: fact.sourceCommandId } : {}),
        ...(rootSourceCommandId ? { rootSourceCommandId } : {}),
        ...(fact.clientId ? { clientId: fact.clientId } : {}),
        ...(fact.workflowLaunch ? { workflowLaunch: fact.workflowLaunch } : {}),
        ...(fact.epilogueStart === undefined ? {} : { epilogueStart: fact.epilogueStart }),
        // 行内编辑框只读展示用：editUserQuery 重发沿用该轮冻结值。旧 transcript 可缺省；
        // 权限轴移除前的旧值（build/edit/auto）经 frozenSubmissionMode 丢弃，不得透传。
        ...(admissionMode ? { admissionMode } : {}),
        ...(fact.modelSelection ? { admissionModelSelection: fact.modelSelection } : {}),
        // 该轮配置意图层的组身份（docs/specs/model-group.md）：编辑卡据此回填该轮
        // 当年的组——未显式改模型的重发沿用该组，不降级为组内某个成员模型。
        ...(fact.modelGroupIntent ? { admissionModelGroupIntent: fact.modelGroupIntent } : {}),
        // admission 认定的命令身份（事件 intent.kind 归一化而来）：气泡 goal 芯片的
        // 唯一权威。正文含 /goal 字样的普通 prompt 不再被回显误画成命令芯片。
        commandKind: fact.intentKind,
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
      };
      // workspace checkpoint 以 user messageId 为 targetMessageId。
      // 普通 TurnStarted 也要登记 userInput row 的内部锚点，否则文件摘要 query
      // 只能找到 assistant messageId，展开列表会查不到该轮 checkpoint。
      this.registerCanonicalUserRowTarget(
        row.rowId,
        fact.entityId,
        fact.transcriptMessageId
          ? {
              entityId: fact.entityId,
              productTurnId: fact.productTurnId,
              transcriptMessageId: fact.transcriptMessageId,
              coveredByStableCompact: false,
              intent: {
                kind: fact.intentKind,
                text: fact.intentText,
                ...(fact.sourceCommandId ? { sourceCommandId: fact.sourceCommandId } : {}),
                ...(fact.clientId ? { clientId: fact.clientId } : {}),
                ...(fact.attachments ? { attachments: fact.attachments } : {}),
                ...(fact.queueItemId ? { queueItemId: fact.queueItemId } : {}),
                ...(fact.admissionSeq !== undefined ? { admissionSeq: fact.admissionSeq } : {}),
                ...(fact.admittedAt !== undefined ? { admittedAt: fact.admittedAt } : {}),
                ...(fact.requestedDelivery ? { requestedDelivery: fact.requestedDelivery } : {}),
                ...(fact.admittedDelivery ? { admittedDelivery: fact.admittedDelivery } : {}),
                ...(fact.fallbackReasonCode ? { fallbackReasonCode: fact.fallbackReasonCode } : {}),
                ...(fact.modelSelection ? { modelSelection: fact.modelSelection } : {}),
                ...(fact.modelGroupIntent ? { modelGroupIntent: fact.modelGroupIntent } : {}),
                ...(intentMode ? { mode: intentMode } : {}),
                ...(fact.planEnabled !== undefined ? { planEnabled: fact.planEnabled } : {}),
                ...(fact.readOnlyEnabled !== undefined
                  ? { readOnlyEnabled: fact.readOnlyEnabled }
                  : {}),
                ...(fact.provenance ? { provenance: fact.provenance } : {}),
              },
            }
          : undefined,
      );
      deltas.push({
        op: "row.appended",
        row,
      });
    }

    if (fact.executionKind === "agent") {
      deltas.push({
        op: "state.updated",
        patch: this.controlPatch({
          phase: "running",
          sessionEnded: false,
          canStop: true,
          stopState: "stoppable",
          stopTargetKind: "assistant",
          activeWorks: [
            {
              kind: fact.origin === "goalContinuation" ? "goalContinuation" : "primaryTurn",
              ...(fact.foregroundExecutionId
                ? { foregroundExecutionId: fact.foregroundExecutionId }
                : {}),
              startedAt: this.ms(event),
            },
          ],
          // 新一轮被接受后，旧错误不再是当前事实（与旧 reducer 同一裁决）。
          lastError: null,
          apiRetry: null,
        }),
      });
    }
    // /goal 的可见 query 用 controlOnly turn 建立 live 时间线身份，
    // 但真实执行属于紧随其后的 goalContinuation。若控制轮也推进 running，连续链路
    // 会短暂生成第二份 activeWorks，恢复投影也会出现伪造的工作生命周期。
    return deltas;
  }

  private applyBackgroundTaskNotification(fact: CanonicalUserIntentFact): ConversationDelta[] {
    const parsed = parseZCodeBackgroundTaskNotificationText(fact.input);
    if (!parsed) return [];
    const row = this.findToolRow(parsed.toolUseId);
    if (!row) return [];

    const notificationStatus = zcodeBackgroundTaskNotificationToolUpdateStatus(
      parsed.notification.status,
    );
    const status: ToolCallRow["status"] =
      notificationStatus === "failed"
        ? "error"
        : notificationStatus === "stopped"
          ? "cancelled"
          : "success";
    const content =
      parsed.notification.result ?? parsed.notification.summary ?? parsed.notification.error;
    const next: ToolCallRow = withToolCallTiming(
      {
        ...row,
        status,
        ...(content
          ? {
              output: buildToolOutput({ success: status === "success", content }, parsed.toolUseId),
            }
          : {}),
      },
      this.ms(fact.event),
    );
    if (status === "error") {
      next.error = {
        code: "fault.runtime.backgroundTaskFailed",
        message: parsed.notification.error ?? content ?? "Background task failed.",
      };
    } else {
      delete next.error;
    }
    return [{ op: "row.upserted", row: next }];
  }

  private onTurnComplete(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as TurnCompletePayload;
    this.outputContinuationTextRowId = null;
    const headerState = mapTurnResultToHeaderState(payload.resultType);
    const header = this.turnHeaderForEvent(event);
    if (header?.executionKind === "controlOnly") {
      // controlOnly 没有 Agent 工时；尤其不能把 duration=0 下发给旧 UI，后者会为了
      // 可读性把 0 秒格式化成“已工作 1 秒”。这里只收口可见轮次，不碰 session control——
      // 除了 draft 的离场（见 leaveDraftAfterControlOnlyTurn）。
      const deltas = [
        ...this.upsertTurnHeader(event, headerState, undefined, payload.historyRoundCount),
        ...this.leaveDraftAfterControlOnlyTurn(
          payload.resultType === "success" ? "completedSuccess" : "completedInterrupted",
        ),
      ];
      this.currentTurnId = null;
      // turn 收口后 model-only 标记随之失效，避免影响下一次归属判断。
      this.currentTurnStartedModelOnly = false;
      return deltas;
    }
    const phase: SessionControl["phase"] =
      payload.resultType === "success"
        ? "completedSuccess"
        : payload.resultType === "cancelled"
          ? "completedInterrupted"
          : "error";
    const streamClose = payload.resultType === "success" ? "complete" : "interrupted";

    // stopPausesActiveGoalTarget：stop 作用于任何 foreground work 时，
    // active/verifying 的 goal 强制进入 paused，等待显式 resumeGoal。
    const goal = this.snapshot.goal;
    const pausedGoal: GoalState | undefined =
      payload.resultType === "cancelled" &&
      (goal?.status === "active" || goal?.status === "verifying")
        ? { ...goal, status: "paused" }
        : undefined;

    // stopKeepsQueueAndDisablesAutoDrain（stop 效果）：中断后 queue 原样保留
    // 且不自动消费 → 形成暂停队列；pauseReason 只用于 UI 解释原因，不参与路由裁决。
    const heldQueue =
      payload.resultType === "cancelled" &&
      payload.preserveQueueAutoDrainOnCancel !== true &&
      this.snapshot.queue.items.length > 0 &&
      (this.snapshot.queue.autoDrain || this.snapshot.queue.pauseReason !== "stopped")
        ? {
            ...this.snapshot.queue,
            autoDrain: false,
            pauseReason: "stopped" as const,
          }
        : undefined;

    const deltas: ConversationDelta[] = [
      ...this.closeStreamingRows(streamClose, this.ms(event)),
      // turn 终态一并收口在飞的 foreground tool row（收口不变量：被 profile
      // 过滤的 inputText 流必须被不可过滤的 row.upserted 蕴含，见 profiles.ts）。
      ...this.closeOpenToolRows(event, payload.resultType === "cancelled" ? "cancelled" : "error"),
      ...this.upsertTurnHeader(
        event,
        headerState,
        this.activeMsForCompletion(event, payload.duration),
        payload.historyRoundCount,
      ),
      ...(payload.resultType === "success" ? this.markStableForkAssistant(event) : []),
      {
        op: "state.updated",
        patch: this.controlPatch(
          {
            phase,
            sessionEnded: phase !== "error",
            canStop: false,
            stopState: "idle",
            stopTargetKind: "unknown",
            activeWorks: [],
            // 旧 V4 reducer 没有消费 ModelNetworkStatus，补投影后若 turn
            // 直接进入终态仍不清理，会让“重新连接中”残留到下一轮。
            apiRetry: null,
          },
          pausedGoal,
          heldQueue,
        ),
      },
    ];
    this.currentTurnId = null;
    // turn 收口后 model-only 标记随之失效，避免影响下一次归属判断。
    this.currentTurnStartedModelOnly = false;
    return deltas;
  }

  /**
   * draft 只有一种离场方式：第一轮收口。phase `draft` 的定义是「纯内存、从未有过真实内容、CLI 重启即
   * 消失」；一条 controlOnly 轮一旦收口，会话已有一段持久化的可见历史，再叫 draft 就与
   * 冷恢复矛盾——store 种子会给它一个终态 phase，而活投影却停在 draft。中枢直接启动
   * 的会话只有一条 controlOnly 启动轮，活投影 phase 恒为 draft，sessions-index 摘要因此被 task-index
   * syncer 当 draft 丢弃，侧栏要等重启才出现。所以 controlOnly 收口只在**会话仍是 draft**时推进 phase
   * （成功 → completedSuccess，取消 → completedInterrupted，失败 → error）；非 draft 会话上的控制轮
   * 照旧不碰 session control（goal 的可见 query 轮不得伪造 running / 工时，见 onTurnStarted）。
   */
  private leaveDraftAfterControlOnlyTurn(
    phase: Exclude<SessionControl["phase"], "draft" | "prewarming" | "running">,
  ): ConversationDelta[] {
    if (this.snapshot.control.phase !== "draft") return [];
    return [
      {
        op: "state.updated",
        patch: this.controlPatch({
          phase,
          sessionEnded: phase !== "error",
          canStop: false,
          stopState: "idle",
          stopTargetKind: "unknown",
          activeWorks: [],
        }),
      },
    ];
  }

  private onTurnError(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as TurnErrorPayload;
    this.outputContinuationTextRowId = null;
    if (this.turnHeaderForEvent(event)?.executionKind === "controlOnly") {
      const deltas = [
        ...this.upsertTurnHeader(event, "failed"),
        ...this.leaveDraftAfterControlOnlyTurn("error"),
      ];
      this.currentTurnId = null;
      // turn 收口后 model-only 标记随之失效，避免影响下一次归属判断。
      this.currentTurnStartedModelOnly = false;
      return deltas;
    }
    // TurnError 结束的是当前 turn，
    // 不是已经 accepted 的 future input。旧 reducer 没有 terminal queue patch，core 为了
    // 防止 error 后悬挂只能先发 TurnSteerDiscarded，造成用户消息丢失；现在把现有 queue
    // 原样转成 error-paused，等待显式 setAutoDrain(true) 恢复 FIFO。
    const heldQueue =
      this.snapshot.queue.items.length > 0
        ? {
            ...this.snapshot.queue,
            autoDrain: false,
            pauseReason: "error" as const,
          }
        : undefined;
    return [
      ...this.closeStreamingRows("interrupted", this.ms(event)),
      ...this.closeOpenToolRows(event, "error"),
      ...this.upsertTurnHeader(event, "failed"),
      {
        op: "state.updated",
        patch: this.controlPatch(
          {
            phase: "error",
            sessionEnded: false,
            canStop: false,
            stopState: "idle",
            stopTargetKind: "unknown",
            activeWorks: [],
            // 事件侧尚未携带 fault.* 分类，先透传错误类型，待补齐分类后再细化映射。
            lastError: {
              code: payload.error.code ?? payload.error.type ?? "fault.runtime.unknown",
              message: payload.error.message,
              recoverable: payload.error.retryable ?? LEGACY_TURN_ERROR_RECOVERABLE_FALLBACK,
              at: this.ms(event),
              // 旧投影把所有 TurnError 都写成 runtime，丢失 adapter 已识别的 provider/network 事实。
              source: payload.error.attribution?.source ?? "runtime",
              traceId: String(event.traceId),
              ...(payload.error.detail ? { detail: payload.error.detail } : {}),
              ...(payload.error.underlyingErrorMessage
                ? { underlyingErrorMessage: payload.error.underlyingErrorMessage }
                : {}),
              ...(payload.error.underlyingErrorDetail
                ? { underlyingErrorDetail: payload.error.underlyingErrorDetail }
                : {}),
              ...(payload.error.attribution ? { attribution: payload.error.attribution } : {}),
            },
            // 同 onTurnComplete：终态是重试生命周期的兜底清理边界。
            apiRetry: null,
          },
          undefined,
          heldQueue,
        ),
      },
    ];
  }

  /**
   * 同 turn 复活（spec §4.1）：错误横幅「继续」成功后 core 发来的 TurnResumed，
   * 事件 turnId 就是失败轮那个 turn。语义是「同一个 turn 重新开跑」，所以这里
   * **不新增 turnHeader 行**——把失败那行从 failed 翻回 running，再让横幅消失。
   *
   * 幂等边界：只有 failed 状态的 header 能被复活。连点第二次、或对已成功的轮误发，
   * 都返回空 delta（第一次成功时失败轮已翻 running，第二次自然被这条判据挡住）。
   */
  private onTurnResumed(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as TurnResumedPayload;
    // 主路径：事件 turnId 就是失败轮那个 turnId，经 runtime→product 映射直接命中 header。
    // 回退：冷恢复合成的失败轮用的是 hydrate-turn-N 这类一次性 runtime id，跨进程后
    // core 未必复刻同一个 id；payload 里的 userMessageId 才是该轮跨进程稳定的身份
    // （TurnStarted 的 messageId 就是 productTurnId）。
    const row =
      this.turnHeaderForEvent(event) ??
      (payload.userMessageId
        ? this.turnHeaderRowByProductTurnId(payload.userMessageId)
        : undefined);
    if (!row || row.state !== "failed") return [];
    const resumedAt = this.ms(event);
    // 工时连续：失败时刻已结算的 endedAt/activeMs 必须清掉，末段 workSegment 重新打开，
    // 否则续跑期间计时不涨、终态又会按「失败那一刻」收口。已结算的历史段不动。
    const workSegments = row.workSegments
      ? row.workSegments.map((segment, index) =>
          index === row.workSegments!.length - 1
            ? { ...segment, endedAt: undefined, activeMs: undefined }
            : segment,
        )
      : undefined;
    // error-paused 的队列在失败时被冻住；续跑成功意味着这次 turn 又活了，排队输入
    // 应当恢复自动消费，否则用户会看到「继续跑了但队列永远卡住」。pauseReason 只
    // 用于 UI 解释原因、不参与路由裁决，所以这里连同 autoDrain 一起复原。
    const restoredQueue = (() => {
      if (this.snapshot.queue.pauseReason !== "error") return undefined;
      const { pauseReason: _discarded, ...rest } = this.snapshot.queue;
      return { ...rest, autoDrain: true };
    })();
    // 轮次映射登记（spec §4.3「轮次映射必须与 header 一起登记」）：续跑不发 TurnStarted，
    // onTurnStarted 里那笔 productTurnIdByRuntimeTurnId 登记就不会发生。缺了它，后续
    // ModelStreaming 等事件在 turnIdOf() 里翻译不出 productTurnId，会落到一个凭空多出来
    // 的幽灵轮次 —— 时间线裂成两轮，转圈等按 header 判定的 UI 全部失效（后端在跑、界面
    // 显示未运行）。runtimeTurnId 必须取事件上的原值：turnIdOf(event) 在映射缺失时
    // 返回的就是它自己，取值恰好正确，但显式写清避免后续误改成已被污染的产物。
    const resumedRuntimeTurnId = String(
      (event as { turnId?: string }).turnId ?? this.currentTurnId ?? "",
    );
    if (resumedRuntimeTurnId) {
      this.currentTurnId = resumedRuntimeTurnId;
      if (resumedRuntimeTurnId !== row.turnId) {
        this.productTurnIdByRuntimeTurnId.set(resumedRuntimeTurnId, row.turnId);
      }
      this.runtimeTurnIdByProductTurnId.set(row.turnId, resumedRuntimeTurnId);
    }
    return [
      {
        op: "row.upserted",
        row: {
          ...row,
          state: "running",
          endedAt: undefined,
          activeMs: undefined,
          ...(workSegments ? { workSegments } : {}),
        },
      },
      {
        op: "state.updated",
        patch: this.controlPatch(
          {
            phase: "running",
            sessionEnded: false,
            canStop: true,
            stopState: "stoppable",
            stopTargetKind: "assistant",
            activeWorks: [
              {
                kind: row.origin === "goalContinuation" ? "goalContinuation" : "primaryTurn",
                startedAt: resumedAt,
              },
            ],
            lastError: null,
            apiRetry: null,
          },
          undefined,
          restoredQueue,
        ),
      },
    ];
  }

  // ── 流式输出 ──

  private onModelNetworkStatus(event: SessionEvent): ConversationDelta[] {
    if (!this.acceptsActiveModelEvent(event)) return [];
    const payload = event.payload as ModelNetworkStatusPayload;
    switch (payload.type) {
      case "model_retry_scheduled": {
        const attempt = positiveInteger(payload.attempt, 1);
        const maxAttempts = Math.max(
          positiveInteger(payload.maxAttempts, attempt + 1),
          attempt + 1,
        );
        return this.setApiRetry({
          attempt,
          maxAttempts,
          nextRetryAt: this.ms(event) + nonNegativeInteger(payload.delayMs, 0),
          reasonCode: modelRetryReasonCode(payload.reason),
        });
      }
      case "model_request_started":
        if (payload.streamRecovery) {
          return this.setApiRetry(
            this.streamRecoveryApiRetry(
              payload.streamRecovery.retryNumber,
              payload.streamRecovery.maxRetries,
              this.ms(event),
              this.snapshot.control.apiRetry?.reasonCode ?? "fault.network.sseDisconnected",
            ),
          );
        }
        // adapter attempt=2+ 只说明重试请求已发出，不代表连接恢复；
        // 保持当前状态，等首个有效 text/reasoning/tool 进展再清理，避免标签闪退。
        return positiveInteger(payload.attempt, 1) <= 1 ? this.setApiRetry(null) : [];
      case "model_request_completed":
        return this.setApiRetry(null);
      case "model_request_failed":
        return payload.retryable ? [] : this.setApiRetry(null);
      case "model_stream_stalled":
      case "model_first_provider_event":
      case "model_first_content":
      case "model_first_text":
      // 准入等待的两端是 runtime 观测，不是 UI 状态：
      // 不映射成重试/等待标签。
      case "model_request_queued":
      case "model_request_admitted":
        return [];
    }
  }

  private onStreamRecoveryStarted(event: SessionEvent): ConversationDelta[] {
    if (!this.acceptsActiveModelEvent(event)) return [];
    const payload = event.payload as StreamRecoveryStartedPayload;
    return this.setApiRetry(
      this.streamRecoveryApiRetry(
        payload.retryNumber,
        payload.maxRetries,
        this.ms(event),
        streamRecoveryReasonCode(payload.failureKind),
      ),
    );
  }

  private onStreamRecoveryTailDiscarded(event: SessionEvent): ConversationDelta[] {
    if (!this.acceptsActiveModelEvent(event)) return [];
    // Bug 原因：Core 已用 tail_discarded 切断失败 assistant attempt，但旧 V4 投影忽略该事件，
    // 下一次 reasoning/text 到达时会把旧行误收口为 complete。这里必须先标 interrupted，
    // 让恢复流用新 assistant identity 打开新行，避免 UI 看起来像一次连续完整输出。
    // Bug 原因：断流时已由 tool_input_start 打开、但还没等到 tool_call 定稿的工具行也属于
    // 被作废的 tail——core 只为已提交的工具合成终态，这些行没人收口；恢复请求会用新的
    // toolCallId 再开一行，UI 于是并排出现两张「正在编写工作流」。已提交（running /
    // pendingApproval）的行不在此列，它们的终态由 executor 自己发布。
    const payload = event.payload as { assistantMessageId?: string };
    const assistantMessageId = payload.assistantMessageId;
    const existingRowId = assistantMessageId
      ? this.withdrawnReplyMarkerRowIdByAssistantMessageId.get(assistantMessageId)
      : undefined;
    const markerDeltas: ConversationDelta[] = [];
    if (assistantMessageId && existingRowId === undefined) {
      const row: TimelineMarkerRow = {
        ...this.rowBase(event, this.turnIdOf(event), `reply-withdrawn:${assistantMessageId}`),
        kind: "timelineMarker",
        lane: "turnTailBoundary",
        marker: { type: "replyWithdrawn", assistantMessageId },
      };
      this.withdrawnReplyMarkerRowIdByAssistantMessageId.set(assistantMessageId, row.rowId);
      markerDeltas.push({ op: "row.appended", row });
    }
    return [
      ...this.closeStreamingRows("interrupted", this.ms(event)),
      ...this.closeOpenToolRows(event, "cancelled", (row) => row.status === "inputStreaming"),
      ...markerDeltas,
    ];
  }

  private onStreamRecoveryRetryStarted(event: SessionEvent): ConversationDelta[] {
    if (!this.acceptsActiveModelEvent(event)) return [];
    const payload = event.payload as StreamRecoveryRetryStartedPayload;
    return this.setApiRetry(
      this.streamRecoveryApiRetry(
        payload.retryNumber,
        payload.maxRetries,
        this.ms(event),
        this.snapshot.control.apiRetry?.reasonCode ?? "fault.network.sseDisconnected",
      ),
    );
  }

  private streamRecoveryApiRetry(
    retryNumber: number,
    maxRetriesValue: number,
    nextRetryAt: number,
    reasonCode: string,
  ): ApiRetryState {
    const attempt = positiveInteger(retryNumber, 1);
    const maxRetries = Math.max(positiveInteger(maxRetriesValue, attempt), attempt);
    return {
      attempt,
      maxAttempts: maxRetries + 1,
      nextRetryAt,
      reasonCode,
    };
  }

  private setApiRetry(apiRetry: ApiRetryState | null): ConversationDelta[] {
    const current = this.snapshot.control.apiRetry;
    if (
      current === apiRetry ||
      (current !== null &&
        apiRetry !== null &&
        current.attempt === apiRetry.attempt &&
        current.maxAttempts === apiRetry.maxAttempts &&
        current.nextRetryAt === apiRetry.nextRetryAt &&
        current.reasonCode === apiRetry.reasonCode)
    ) {
      return [];
    }
    return [
      {
        op: "state.updated",
        patch: this.controlPatch({ apiRetry }),
      },
    ];
  }

  private acceptsActiveModelEvent(event: SessionEvent): boolean {
    if (!this.isRunning()) return false;
    // stop/新一轮后旧请求可能迟到；仅凭 session 级状态会让旧 turn 的
    // retry/progress 覆盖当前输入栏。当前 runtime turn 已知时必须按 turnId 隔离。
    return (
      this.currentTurnId === null ||
      event.turnId === undefined ||
      String(event.turnId) === this.currentTurnId
    );
  }

  private onModelRequest(event: SessionEvent): ConversationDelta[] {
    if (
      String(event.sessionId) !== this.snapshot.sessionId ||
      !this.acceptsActiveModelEvent(event)
    ) {
      return [];
    }
    const { providerId, modelId, querySource, reasoningLevel } =
      event.payload as ModelRequestPayload;
    if (
      querySource !== undefined &&
      querySource !== "main_turn" &&
      querySource !== "subagent" &&
      querySource !== "workflow_child"
    ) {
      return [];
    }
    const parsed = executionModelIdentitySchema.safeParse({ providerId, modelId });
    if (!parsed.success) return [];
    const identity = parsed.data;
    const row = this.turnHeaderForEvent(event);
    if (!row || row.executionKind === "controlOnly") return [];
    const segments: TurnWorkSegment[] = row.workSegments ?? [
      { segmentId: `${row.turnId}:initial`, startedAt: row.startedAt },
    ];
    const requestedAt = this.ms(event);
    const segmentIndex = resolveWorkSegmentIndex(segments, requestedAt);
    const segment = segments[segmentIndex];
    if (!segment) return [];
    const deltas: ConversationDelta[] = [];
    const existing = segment.executionModels ?? [];
    if (!existing.some((model) => this.sameExecutionModel(model, identity))) {
      deltas.push({
        op: "row.upserted",
        row: {
          ...row,
          workSegments: segments.map((current, index) =>
            index === segmentIndex
              ? { ...current, executionModels: [...existing, identity] }
              : current,
          ),
        },
      });
    }

    // 旧逻辑在开轮时比较选型，漏掉请求间的实际换模；工作段去重列表也无法还原 A→B→A。
    // 迟到请求只补回复信息，不重写已展示的顺序或下一次比较的基准。
    const previous = this.lastExecutionModel;
    if (
      segmentIndex !== segments.length - 1 ||
      requestedAt < row.startedAt ||
      (previous.kind === "known" &&
        (requestedAt < previous.requestedAt ||
          (requestedAt === previous.requestedAt &&
            event.sequenceNumber <= previous.sequenceNumber)))
    ) {
      return deltas;
    }
    const sameTurn = previous.kind === "known" && previous.productTurnId === row.turnId;
    const sameSegment =
      previous.kind === "known" && sameTurn && previous.segmentId === segment.segmentId;
    this.lastExecutionModel = {
      kind: "known",
      ...identity,
      productTurnId: row.turnId,
      segmentId: segment.segmentId,
      // 不分配额外时间线行。回退只以开轮或插话为界，每段只保留最后一次请求。
      anchorRowId: sameSegment ? previous.anchorRowId : this.nextRowId - 1,
      previousSegment: sameSegment ? previous.previousSegment : previous,
      requestedAt,
      sequenceNumber: event.sequenceNumber,
    };
    if (
      previous.kind === "silentInitial" ||
      (previous.kind === "known" && this.sameExecutionModel(previous, identity))
    ) {
      return deltas;
    }
    const inline = sameTurn || segmentIndex > 0;
    const target = {
      type: "modelChange" as const,
      toProvider: identity.providerId,
      toModel: identity.modelId,
      toThought: typeof reasoningLevel === "string" ? reasoningLevel.trim() : "",
    };
    deltas.push({
      op: "row.appended",
      row: {
        ...this.rowBase(event, row.turnId, `model-change:${event.id}`),
        kind: "timelineMarker",
        ...(inline ? { lane: "assistantWork", inlineBoundary: true } : { lane: "lightBoundary" }),
        marker:
          previous.kind === "known"
            ? { ...target, fromProvider: previous.providerId, fromModel: previous.modelId }
            : target,
      },
    });
    return deltas;
  }

  private sameExecutionModel(a: ExecutionModelIdentity, b: ExecutionModelIdentity): boolean {
    return a.providerId === b.providerId && a.modelId === b.modelId;
  }

  private onModelStreaming(fact: CanonicalAssistantSegmentFact): ConversationDelta[] {
    const event = fact.event;
    // 迟到终态不复活：非运行期到达的流式事件一律拒收。
    // assistant 守恒：正文类拒收不是无害丢弃——投影建立晚于
    // TurnStarted（订阅中途建 publisher）时，整段回复会静默消失直到刷新
    // （「回复整段消失」的 live 向量）。计数暴露给 gateway：置 stale 标记，
    // 下次订阅强制重新 hydration 从持久事实补齐。
    if (!this.isRunning()) {
      const dropped = fact.stream;
      if (
        dropped.kind === "text_start" ||
        dropped.kind === "text_delta" ||
        dropped.kind === "reasoning_start" ||
        dropped.kind === "reasoning_delta"
      ) {
        this.droppedContentStreamEventCount += 1;
      }
      return [];
    }
    const payload = fact.stream;
    switch (payload.kind) {
      case "text_start":
        return this.openTextRow(event, fact);
      case "text_delta": {
        const open = this.streamingTextRowId === null ? this.openTextRow(event, fact) : [];
        return [
          ...open,
          {
            op: "row.delta",
            rowId: this.streamingTextRowId as number,
            path: "text",
            append: payload.delta,
          },
        ];
      }
      case "text_end":
        return this.closeTextRow("complete");
      case "reasoning_phase_start":
        return this.openReasoningPhaseRow(event, fact);
      case "reasoning_phase_end":
        return this.closeReasoningRow(
          payload.phaseEndReason === "failed" ||
            payload.phaseEndReason === "cancelled" ||
            payload.phaseEndReason === "interrupted"
            ? "interrupted"
            : "complete",
          payload.phaseEndedAt ?? payload.observedAt ?? this.ms(event),
        );
      case "reasoning_start":
        return this.openReasoningRow(event, fact);
      case "reasoning_delta": {
        const open =
          this.streamingReasoningRowId === null ? this.openReasoningRow(event, fact) : [];
        // 复用行续接后一个分片时，分片之间补空行分隔（与落库归并一致）。
        // 空 delta 不消费边界标记：空分片的 start 不应凭空产生前导空行。
        let append = payload.delta;
        if (this.streamingReasoningPartBoundaryPending && append.length > 0) {
          const row = this.findRow(this.streamingReasoningRowId as number);
          append = row?.kind === "reasoning" && row.text.length > 0 ? `\n\n${append}` : append;
          this.streamingReasoningPartBoundaryPending = false;
        }
        if (append.length === 0) return open;
        return [
          ...open,
          {
            op: "row.delta",
            rowId: this.streamingReasoningRowId as number,
            path: "text",
            append,
          },
        ];
      }
      case "reasoning_end": {
        const row =
          this.streamingReasoningRowId === null
            ? undefined
            : this.findRow(this.streamingReasoningRowId);
        // Bug 原因：Responses 摘要块结束会发 reasoning_end，但它只结束内容块，整个阶段仍在运行。
        // 显式阶段行等 reasoning_phase_end 或正文/工具边界再关闭，避免过早冻结耗时。
        if (row?.kind === "reasoning" && row.responsesThinkingPhase === true) return [];
        return this.closeReasoningRow("complete", this.ms(event));
      }
      case "tool_input_start":
        return this.openToolRow(event, payload, fact.entityId);
      case "tool_input_delta": {
        return this.appendStreamingToolInput(event, payload);
      }
      case "tool_input_end":
        return this.flushStreamingToolInput(String(payload.toolCallId ?? ""));
      case "tool_call":
        return this.finalizeStreamingToolInput(event, payload);
      default:
        return [];
    }
  }

  private openTextRow(
    event: SessionEvent,
    fact: CanonicalAssistantSegmentFact,
  ): ConversationDelta[] {
    const close = this.closeTextRow("complete");
    const continuationRowId = this.outputContinuationTextRowId;
    this.outputContinuationTextRowId = null;
    const continuationRow =
      continuationRowId === null ? undefined : this.findRow(continuationRowId);
    const currentTurnId = this.turnIdOf(event);
    const lastVisibleRow = this.snapshot.rows.window.at(-1);
    if (
      continuationRow?.kind === "assistantText" &&
      continuationRow.turnId === currentTurnId &&
      lastVisibleRow?.rowId === continuationRow.rowId
    ) {
      // runtime 的 output-token Continue 会为每次 provider 请求创建新的
      // assistantMessageId；旧投影因此把一句话拆成 history partial + 轮尾正文。length
      // 已经在 ModelComplete 上提供精确资格，这里只重新打开紧邻的同 turn text row，
      // 让外部 continuous/replayable 客户端都只观察到一条持续增长的 assistant。
      const {
        actions: _actions,
        assistantResponseId: _assistantResponseId,
        feedback: _feedback,
        ...continuedBase
      } = continuationRow;
      const row: AssistantTextRow = {
        ...continuedBase,
        entityId: fact.entityId,
        ...(fact.stream.assistantResponseId
          ? { assistantResponseId: fact.stream.assistantResponseId }
          : {}),
        state: "streaming",
      };
      this.streamingTextRowId = row.rowId;
      this.entityIdByRowId.set(row.rowId, fact.entityId);
      const previousMessageId = this.messageIdByRowId.get(row.rowId);
      if (previousMessageId) {
        this.outputContinuationRowIdByMessageId.set(previousMessageId, row.rowId);
      }
      if (fact.transcriptMessageId) {
        this.messageIdByRowId.set(row.rowId, fact.transcriptMessageId);
      }
      return [...close, { op: "row.upserted", row }];
    }

    // 不变量：非 output-token Continue 的新段必然新 rowId；已有 streaming 行先收口。
    const row: AssistantTextRow = {
      ...this.rowBase(event, this.turnIdOf(event), fact.entityId),
      kind: "assistantText",
      ...(fact.stream.assistantResponseId
        ? { assistantResponseId: fact.stream.assistantResponseId }
        : {}),
      text: "",
      state: "streaming",
    };
    this.streamingTextRowId = row.rowId;
    this.entityIdByRowId.set(row.rowId, fact.entityId);
    // forkAssistant 锚点：assistant 行 → 权威 messageId（provider 流首帧即带）。
    if (fact.transcriptMessageId) {
      this.messageIdByRowId.set(row.rowId, fact.transcriptMessageId);
    }
    return [...close, { op: "row.appended", row }];
  }

  private closeTextRow(state: "complete" | "interrupted"): ConversationDelta[] {
    if (this.streamingTextRowId === null) return [];
    const row = this.findRow(this.streamingTextRowId);
    this.streamingTextRowId = null;
    if (row?.kind !== "assistantText") return [];
    return [{ op: "row.upserted", row: { ...row, state } }];
  }

  private onAssistantFeedbackUpdated(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as AssistantFeedbackUpdatedPayload;
    const row = this.snapshot.rows.window.find(
      (candidate): candidate is AssistantTextRow =>
        candidate.kind === "assistantText" && candidate.entityId === payload.entityId,
    );
    if (!row) return [];
    if (payload.feedback === null) {
      if (row.feedback === undefined) return [];
      const { feedback: _removedFeedback, ...withoutFeedback } = row;
      return [{ op: "row.upserted", row: withoutFeedback }];
    }
    if (row.feedback === payload.feedback) return [];
    return [{ op: "row.upserted", row: { ...row, feedback: payload.feedback } }];
  }

  private openReasoningPhaseRow(
    event: SessionEvent,
    fact: CanonicalAssistantSegmentFact,
  ): ConversationDelta[] {
    if (this.streamingReasoningRowId !== null) {
      const current = this.findRow(this.streamingReasoningRowId);
      if (current?.kind === "reasoning" && current.responsesThinkingPhase === true) return [];
    }
    const row: ReasoningRow = {
      ...this.rowBase(event, this.turnIdOf(event), fact.entityId),
      createdAt: fact.stream.phaseStartedAt ?? fact.stream.observedAt ?? this.ms(event),
      kind: "reasoning",
      // 响应身份与正文/工具行保持一致：assistantMessageId 是 transcript 的 assistant
      // response 身份，provider responseId 只是物理响应 id，不能混用。只有旧事件缺
      // assistantMessageId 时才退回 responseId，保证历史快照仍能归组。
      ...(fact.stream.assistantResponseId
        ? { assistantResponseId: fact.stream.assistantResponseId }
        : fact.stream.responseId
          ? { assistantResponseId: fact.stream.responseId }
          : {}),
      text: "",
      state: "streaming",
      responsesThinkingPhase: true,
    };
    const close = this.closeReasoningRow("complete", this.ms(event));
    this.streamingReasoningRowId = row.rowId;
    this.entityIdByRowId.set(row.rowId, fact.entityId);
    return [...close, { op: "row.appended", row }];
  }

  private openReasoningRow(
    event: SessionEvent,
    fact: CanonicalAssistantSegmentFact,
  ): ConversationDelta[] {
    const activePhase =
      this.streamingReasoningRowId === null
        ? undefined
        : this.findRow(this.streamingReasoningRowId);
    if (activePhase?.kind === "reasoning" && activePhase.responsesThinkingPhase === true) {
      // Responses 的摘要是真实 reasoning 内容，原位填入先前打开的空阶段行；保持 rowId 与 T0。
      this.streamingReasoningRowId = activePhase.rowId;
      this.entityIdByRowId.set(activePhase.rowId, fact.entityId);
      return [];
    }
    // 同一 response 的连续 reasoning 分片复用同一行：Responses 的每个 summary part 都会走一遍
    // start→delta→end，逐片开行会让同一轮思考在直播里裂成十几行（落库已按一次模型请求归并，
    // 直播与恢复后的行数因此不一致）。只有「紧邻上一行」且身份一致才复用——中间隔了工具/
    // 正文/另一 response 的思考都是真实边界，必须新开行。
    const reopened = this.reopenPreviousReasoningRow(event, fact);
    if (reopened) return reopened;
    const close = this.closeReasoningRow("complete", this.ms(event));
    // closeReasoningRow 已把边界标记清零；新开行从空文本起写，不补分隔符。
    this.streamingReasoningPartBoundaryPending = false;
    const row: ReasoningRow = {
      ...this.rowBase(event, this.turnIdOf(event), fact.entityId),
      kind: "reasoning",
      // Bug 原因：canonical stream 已携带 assistant response 身份，但旧投影只在正文与工具行
      // 保存它，UI 因而无法把同 response 的 reasoning 确定性归入 CUA Group。
      ...(fact.stream.assistantResponseId
        ? { assistantResponseId: fact.stream.assistantResponseId }
        : {}),
      text: "",
      state: "streaming",
    };
    this.streamingReasoningRowId = row.rowId;
    this.entityIdByRowId.set(row.rowId, fact.entityId);
    return [...close, { op: "row.appended", row }];
  }

  /**
   * 同一轮连续思考的复用判定：上一行是 complete 的 reasoning 行、同一 turn、同一 response 身份。
   * 复用时把行重新打开为 streaming（文本继续 append，耗时窗口从原 createdAt 起算到最终闭合），
   * 不产生新 rowId——UI 的「思考 N 次」计数与冷恢复后的单 part 因此一致。
   * interrupted 行不复用：它是被作废的 tail（断流/取消），恢复流用新身份开新行。
   */
  private reopenPreviousReasoningRow(
    event: SessionEvent,
    fact: CanonicalAssistantSegmentFact,
  ): ConversationDelta[] | null {
    if (this.streamingReasoningRowId !== null) return null;
    const responseId = fact.stream.assistantResponseId;
    if (!responseId) return null;
    const lastRow = this.snapshot.rows.window.at(-1);
    if (
      lastRow?.kind !== "reasoning" ||
      lastRow.state !== "complete" ||
      lastRow.turnId !== this.turnIdOf(event) ||
      lastRow.assistantResponseId !== responseId
    ) {
      return null;
    }
    const { durationMs: _droppedDuration, ...base } = lastRow;
    const row: ReasoningRow = { ...base, state: "streaming" };
    this.streamingReasoningRowId = row.rowId;
    this.streamingReasoningPartBoundaryPending = true;
    this.entityIdByRowId.set(row.rowId, fact.entityId);
    return [{ op: "row.upserted", row }];
  }

  // endedAt 必填：思考耗时只能由「打开行的事件时间（row.createdAt）」与「闭合行的事件时间」
  // 算出。旧实现不写 durationMs，UI 只能用组件挂载时刻现算，刷新/重挂载即丢失或归零。
  private closeReasoningRow(
    state: "complete" | "interrupted",
    endedAt: number,
  ): ConversationDelta[] {
    if (this.streamingReasoningRowId === null) return [];
    const row = this.findRow(this.streamingReasoningRowId);
    this.streamingReasoningRowId = null;
    if (row?.kind !== "reasoning") return [];
    // 行闭合后边界标记失效：下一分片若新开行，不应再补分隔符。
    this.streamingReasoningPartBoundaryPending = false;
    return [
      {
        op: "row.upserted",
        row: { ...row, state, durationMs: Math.max(0, endedAt - row.createdAt) },
      },
    ];
  }

  private closeStreamingRows(
    state: "complete" | "interrupted",
    endedAt: number,
  ): ConversationDelta[] {
    return [...this.closeTextRow(state), ...this.closeReasoningRow(state, endedAt)];
  }

  // turn 终态收口所有 foreground 未终态 tool row（迟到终态不复活由 isRunning 闸保证）；
  // `only` 让 stream recovery 只收口未定稿的那一部分。
  private closeOpenToolRows(
    event: SessionEvent,
    status: "cancelled" | "error",
    only?: (row: ToolCallRow) => boolean,
  ): ConversationDelta[] {
    if (this.openForegroundToolCallIds.size === 0) return [];
    const openRows: ToolCallRow[] = [];
    for (const toolCallId of this.openForegroundToolCallIds) {
      const row = this.findToolRow(toolCallId);
      // 派生索引不能成为第二份权威状态；收口前始终以当前 snapshot row 复核。
      if (!row || !this.isOpenForegroundToolRow(row)) continue;
      if (only && !only(row)) continue;
      openRows.push(row);
    }
    if (openRows.length === 0) return [];
    // Set 可能因迟到 reopen 改变插入顺序；rowId 单调递增，排序后保持旧 timeline delta 顺序。
    if (openRows.length > 1) {
      openRows.sort((left, right) => left.rowId - right.rowId);
    }
    const deltas: ConversationDelta[] = [];
    const closedToolCallIds = new Set<string>();
    for (const row of openRows) {
      const next: ToolCallRow = withToolCallTiming(
        {
          ...row,
          status,
          inputText: `${row.inputText ?? ""}${this.takePendingStreamingToolInput(row.toolCallId)}`,
        },
        this.ms(event),
      );
      delete next.approvalInteractionId;
      if (status === "error") {
        // executor 早退或事件缺失时，旧投影只在 stop 路径收口工具；
        // success/error turn 会留下运行态行，cold snapshot 缺 header 后被 UI 误判为 thinking。
        next.error = {
          code: "fault.runtime.toolLifecycleIncomplete",
          message: "Tool call ended without a terminal event.",
        };
      } else {
        delete next.error;
      }
      closedToolCallIds.add(row.toolCallId);
      deltas.push({ op: "row.upserted", row: next });
    }

    const pendingInteractions = this.snapshot.pendingInteractions.filter(
      (interaction) =>
        !(
          (interaction.payload.kind === "permission" || interaction.payload.kind === "userInput") &&
          typeof interaction.payload.toolCallId === "string" &&
          closedToolCallIds.has(interaction.payload.toolCallId)
        ),
    );
    if (pendingInteractions.length !== this.snapshot.pendingInteractions.length) {
      deltas.push({ op: "state.updated", patch: { pendingInteractions } });
    }
    return deltas;
  }

  private isOpenForegroundToolRow(row: ToolCallRow): boolean {
    return (
      row.backgrounded !== true &&
      (row.status === "inputStreaming" ||
        row.status === "pendingApproval" ||
        row.status === "running")
    );
  }

  private updateToolIndexesAfterDeltas(deltas: readonly ConversationDelta[]): void {
    for (const delta of deltas) {
      if (delta.op === "row.appended" || delta.op === "row.upserted") {
        if (delta.row.kind !== "toolCall") continue;
        if (this.isOpenForegroundToolRow(delta.row)) {
          this.openForegroundToolCallIds.add(delta.row.toolCallId);
        } else {
          this.openForegroundToolCallIds.delete(delta.row.toolCallId);
        }
        continue;
      }
      if (delta.op !== "row.removed") continue;
      for (const [toolCallId, rowId] of this.toolRowIdByCallId) {
        if (rowId < delta.fromRowId) continue;
        // Bug 原因：rewind 过去只删 rows/message 索引，旧 toolCallId 仍会阻止新分支
        // 重新打开同 id 的流式工具；open tracker 也会留下已经不存在的 row。
        this.toolRowIdByCallId.delete(toolCallId);
        this.openForegroundToolCallIds.delete(toolCallId);
        this.fileToolInputPreviewByCallId.delete(toolCallId);
      }
      this.pruneRemovedSubagentIndexes();
    }
  }

  private pruneRemovedSubagentIndexes(): void {
    for (const [agentId, rowId] of this.subagentRowIdByAgentId) {
      if (this.findRow(rowId)?.kind === "subagent") continue;
      // Bug 原因：rewind 只重建 rowIndex，旧 agent alias 仍会被后续每次 subagent
      // materialization 枚举。仅在 row.removed 已应用后按权威 snapshot 清理一次，
      // 避免长会话随已删除历史持续增长；普通事件不会扫描该索引。
      this.subagentRowIdByAgentId.delete(agentId);
      this.subagentReportedUsageByAgentId.delete(agentId);
      this.subagentContinuationRunByAgentId.delete(agentId);
    }
  }

  // ── tool call 状态机 ──

  private openToolRow(
    event: SessionEvent,
    payload: CanonicalModelStream,
    entityId?: string,
  ): ConversationDelta[] {
    const toolCallId = String(payload.toolCallId ?? "");
    if (
      toolCallId === "" ||
      shouldHideInvalidToolCallFromProduct(payload.toolName) ||
      this.toolRowIdByCallId.has(toolCallId)
    ) {
      return [];
    }
    const row: ToolCallRow = {
      ...this.rowBase(event, this.turnIdOf(event), toolCallId),
      kind: "toolCall",
      ...(payload.assistantResponseId ? { assistantResponseId: payload.assistantResponseId } : {}),
      toolCallId,
      toolName: payload.toolName ?? "",
      status: "inputStreaming",
      inputText: "",
    };
    this.toolRowIdByCallId.set(toolCallId, row.rowId);
    if (isZCodeFileStreamingToolInputPreviewTool(row.toolName)) {
      this.fileToolInputPreviewByCallId.set(toolCallId, {
        lastPublishedAt: null,
        pendingAppend: "",
      });
    }
    if (entityId) this.entityIdByRowId.set(row.rowId, entityId);
    return [{ op: "row.appended", row }];
  }

  private appendStreamingToolInput(
    event: SessionEvent,
    payload: CanonicalModelStream,
  ): ConversationDelta[] {
    const toolCallId = String(payload.toolCallId ?? "");
    const rowId = this.toolRowIdByCallId.get(toolCallId);
    if (rowId === undefined) return [];
    const state = this.fileToolInputPreviewByCallId.get(toolCallId);
    if (!state) {
      return [{ op: "row.delta", rowId, path: "inputText", append: payload.delta }];
    }

    // 值对象只整值替换（docs/specs/projection-candidate-copy-on-write.md）：
    // pending 累计与发布时间戳都写进副本，不原地改写共享的预览状态。
    const pendingAppend = state.pendingAppend + payload.delta;
    const now = this.ms(event);
    if (
      state.lastPublishedAt !== null &&
      now - state.lastPublishedAt < ZCODE_FILE_STREAMING_TOOL_INPUT_PREVIEW_MIN_INTERVAL_MS
    ) {
      this.fileToolInputPreviewByCallId.set(toolCallId, { ...state, pendingAppend });
      return [];
    }

    this.fileToolInputPreviewByCallId.set(toolCallId, {
      ...state,
      pendingAppend: "",
      lastPublishedAt: now,
    });
    return pendingAppend === ""
      ? []
      : [{ op: "row.delta", rowId, path: "inputText", append: pendingAppend }];
  }

  private flushStreamingToolInput(toolCallId: string): ConversationDelta[] {
    const append = this.takePendingStreamingToolInput(toolCallId);
    if (append === "") return [];
    const rowId = this.toolRowIdByCallId.get(toolCallId);
    return rowId === undefined ? [] : [{ op: "row.delta", rowId, path: "inputText", append }];
  }

  private takePendingStreamingToolInput(toolCallId: string): string {
    const state = this.fileToolInputPreviewByCallId.get(toolCallId);
    this.fileToolInputPreviewByCallId.delete(toolCallId);
    return state?.pendingAppend ?? "";
  }

  private finalizeStreamingToolInput(
    event: SessionEvent,
    payload: CanonicalModelStream,
  ): ConversationDelta[] {
    const toolCallId = String(payload.toolCallId ?? "");
    if (toolCallId === "") return [];
    this.fileToolInputPreviewByCallId.delete(toolCallId);
    if (shouldHideInvalidToolCallFromProduct(payload.toolName)) return [];
    const inputText = stringifyToolInput(payload.input);
    const existing = this.findToolRow(toolCallId);
    if (existing) {
      return [
        {
          op: "row.upserted",
          row: {
            ...existing,
            ...(payload.assistantResponseId
              ? { assistantResponseId: payload.assistantResponseId }
              : {}),
            toolName: existing.toolName || payload.toolName || "",
            inputText,
            input: payload.input,
          },
        },
      ];
    }

    const row: ToolCallRow = {
      ...this.rowBase(event, this.turnIdOf(event), toolCallId),
      kind: "toolCall",
      ...(payload.assistantResponseId ? { assistantResponseId: payload.assistantResponseId } : {}),
      toolCallId,
      toolName: payload.toolName ?? "",
      status: "inputStreaming",
      inputText,
      input: payload.input,
    };
    this.toolRowIdByCallId.set(toolCallId, row.rowId);
    return [{ op: "row.appended", row }];
  }

  private onToolCallScheduled(event: SessionEvent): ConversationDelta[] {
    if (this.isMirroredSubagentToolEvent(event) || !this.isRunning()) return [];
    const payload = event.payload as ToolCallScheduledPayload;
    const toolCallId = String(payload.toolCallId);
    this.fileToolInputPreviewByCallId.delete(toolCallId);
    if (shouldHideInvalidToolCallFromProduct(payload.toolName)) return [];
    const inputText = stringifyToolInput(payload.input);
    const cuaAction = readOfficialCuaAction(payload.toolName);
    const cuaApp =
      cuaAction && cuaAction !== "list_apps"
        ? resolveCuaAppIdentity(payload.input, this.latestListAppsSnapshot)
        : undefined;
    const existing = this.findToolRow(toolCallId);
    const planDeltas = this.todoPlanDeltas(
      event,
      extractPlanStepsFromToolInput({
        title: payload.toolName,
        kind: payload.toolName,
        input: payload.input,
      }),
    );
    if (existing) {
      // replayable 会过滤 row.delta(inputText)，定稿 upsert 必须携带完整 inputText。
      // 否则断线恢复只能看到结构化 input，丢失 v4 row 的输入文本终态。
      return [
        {
          op: "row.upserted",
          row: {
            ...existing,
            ...(payload.assistantMessageId
              ? { assistantResponseId: String(payload.assistantMessageId) }
              : {}),
            inputText,
            input: payload.input,
            ...(cuaApp ? { cuaApp } : {}),
            ...(payload.display?.kind === "mcp_tool" ? { display: payload.display } : {}),
          },
        },
        ...planDeltas,
      ];
    }
    const row: ToolCallRow = {
      ...this.rowBase(event, this.turnIdOf(event), toolCallId),
      kind: "toolCall",
      ...(payload.assistantMessageId
        ? { assistantResponseId: String(payload.assistantMessageId) }
        : {}),
      toolCallId,
      toolName: payload.toolName,
      status: "inputStreaming",
      inputText,
      input: payload.input,
      ...(cuaApp ? { cuaApp } : {}),
      ...(payload.display?.kind === "mcp_tool" ? { display: payload.display } : {}),
    };
    this.toolRowIdByCallId.set(toolCallId, row.rowId);
    return [{ op: "row.appended", row }, ...planDeltas];
  }

  /**
   * 计划文件落盘 → 工具行带路径。键是 toolCallId（与 UI 计划目录同键）；找不到行就静默丢弃，
   * 路径只是展示事实，不该凭空造行。去重让「实时事件」与冷恢复重推导同路径时保持幂等。
   *
   * 刻意**不**按 phase 门禁（对照 onPermissionRequested）：冷恢复重推导的事件排在整段
   * transcript 之后，而历史末轮收口后 phase 已是终态；这条事实只改已存在的行上的一个不可变
   * 字段，任何时刻应用都正确，被 phase 挡掉反而让重启后的计划卡片丢掉路径。
   */
  private onPlanFileWritten(event: SessionEvent): ConversationDelta[] {
    if (this.isMirroredSubagentToolEvent(event)) return [];
    const payload = event.payload as PlanFileWrittenPayload;
    const row = this.findToolRow(String(payload.toolCallId));
    if (!row || row.planFilePath === payload.planFilePath) return [];
    return [{ op: "row.upserted", row: { ...row, planFilePath: payload.planFilePath } }];
  }

  private onToolCallActivity(event: SessionEvent): ConversationDelta[] {
    if (this.isMirroredSubagentToolEvent(event) || !this.isRunning()) return [];
    const payload = event.payload as ToolCallStartedPayload;
    const row = this.findToolRow(String(payload.toolCallId));
    if (!row || row.permissionDenial) return [];
    return projectToolActivity(event, row);
  }

  private onToolCallResult(event: SessionEvent): ConversationDelta[] {
    if (this.isMirroredSubagentToolEvent(event) || !this.isRunning()) return [];
    const payload = event.payload as ToolCallResultPayload;
    const toolCallId = String(payload.toolCallId);
    const row = this.findToolRow(toolCallId);
    if (!row || row.permissionDenial) return [];
    const success = payload.result.success;
    const permissionDenial =
      payload.result.permissionDenial ??
      (payload.result.error?.type === CoreErrorType.PermissionDenied
        ? createPermissionDenial(payload.result.error.message, "permission")
        : undefined);
    if (permissionDenial) {
      if (row.status === "success") return [];
      const next: ToolCallRow = withToolCallTiming(
        {
          ...row,
          status: "cancelled",
          permissionDenial,
        },
        this.ms(event),
      );
      delete next.output;
      delete next.outputPreview;
      delete next.error;
      return [{ op: "row.upserted", row: next }];
    }
    if (success && readOfficialCuaAction(row.toolName) === "list_apps") {
      // 摘要身份必须来自 Agent 已观察到的成功事实；失败结果不能清空旧快照。
      const snapshot = parseListAppsSnapshot(payload.result.content, payload.result.display);
      if (snapshot) this.latestListAppsSnapshot = snapshot;
    }
    const display = toProtocolToolCallDisplay(payload.result.display);
    const next: ToolCallRow = withToolCallTiming(
      {
        ...row,
        status: success ? "success" : "error",
        output: buildToolOutput(payload.result, toolCallId),
        ...(display ? { display } : {}),
      },
      this.ms(event),
    );
    if (!success) {
      next.error = {
        code: payload.result.error?.type ?? "fault.runtime.toolFailed",
        message: payload.result.error?.message ?? "Tool execution failed.",
      };
    }
    const planDeltas = success
      ? this.todoPlanDeltas(
          event,
          extractPlanStepsFromToolOutput({
            title: row.toolName,
            kind: row.toolName,
            output: payload.result.content,
          }),
        )
      : [];
    // 沙盒存在性自愈（docs/specs/sandbox-projection-push.md）：模型 Sandbox 工具
    // 成功执行必在实例上跑（失败走 ToolCallError，不到这里；backgrounded 输出同样
    // 经 emitToolCallResult 以 success 事件到达）。成功能证明「实例曾活着」，
    // 不能证明「此刻仍活着」（工具跑完后实例可能已被回收/超限销毁）——所以只撤销
    // 过期的已确认死亡（false→null），绝不写成 alive=true，更不碰已确认的 true。
    // 名称用字面量：SANDBOX_TOOL_NAME 未经 contracts barrel 导出，
    // 为一个投影比对扩大协议导出面不值。
    const sandboxDeltas =
      success && row.toolName === "JSVM" && this.snapshot.sandbox?.alive === false
        ? this.setSandboxState(null)
        : [];
    return [{ op: "row.upserted", row: next }, ...planDeltas, ...sandboxDeltas];
  }

  /**
   * TodoWrite 同时投影 live plan 与当前 goal iteration。
   * V4 之前只保留 tool row，右上角摘要无法在 live/cold 恢复后重建每轮 action/status。
   * 轮次只由 verifier boundary 推进；TodoWrite 只更新当前打开轮次，不能自行加一轮。
   */
  private todoPlanDeltas(
    event: SessionEvent,
    steps: ReturnType<typeof extractPlanStepsFromToolInput>,
  ): ConversationDelta[] {
    if (!steps) return [];
    const items = steps.map((step, index) => ({
      id: step.id || `todo-${index + 1}`,
      content: step.title,
      status:
        step.status === "in_progress"
          ? ("inProgress" as const)
          : step.status === "completed"
            ? ("completed" as const)
            : ("pending" as const),
    }));
    const updatedAt = this.ms(event);
    const goal = this.snapshot.goal;
    if (!goal) {
      return [{ op: "state.updated", patch: { plan: { items, updatedAt } } }];
    }

    const iteration =
      goal.status === "verifying" || goal.status === "verified" || goal.status === "failed"
        ? Math.max(1, goal.iteration)
        : Math.max(1, goal.iteration + 1);
    const iterations = [
      ...goal.iterations.filter((entry) => entry.iteration !== iteration),
      { iteration, items, updatedAt },
    ].sort((left, right) => left.iteration - right.iteration);
    return [
      {
        op: "state.updated",
        patch: {
          goal: { ...goal, iterations },
          plan: { items, updatedAt },
        },
      },
    ];
  }

  private onToolCallError(event: SessionEvent): ConversationDelta[] {
    if (this.isMirroredSubagentToolEvent(event) || !this.isRunning()) return [];
    const payload = event.payload as ToolCallErrorPayload;
    const row = this.findToolRow(String(payload.toolCallId));
    if (!row || row.permissionDenial) return [];
    const permissionDenial =
      payload.error.type === CoreErrorType.PermissionDenied
        ? createPermissionDenial(payload.error.message, "permission")
        : undefined;
    if (permissionDenial) {
      if (row.status === "success") return [];
      const next: ToolCallRow = withToolCallTiming(
        {
          ...row,
          status: "cancelled",
          permissionDenial,
        },
        this.ms(event),
      );
      delete next.output;
      delete next.outputPreview;
      delete next.error;
      return [{ op: "row.upserted", row: next }];
    }
    const cancelled =
      payload.error.type === CoreErrorType.ToolCancelled || payload.error.code === "TOOL_CANCELLED";
    return [
      {
        op: "row.upserted",
        row: withToolCallTiming(
          {
            ...row,
            // Stop 会先产生 tool_cancelled，再产生 cancelled turn；若先把工具
            // 终态写成 error，后续只收口 running row 的 turn reducer 无法纠正为 stopped。
            status: cancelled ? "cancelled" : "error",
            ...(cancelled
              ? { error: undefined }
              : { error: { code: payload.error.type, message: payload.error.message } }),
          },
          this.ms(event),
        ),
      },
    ];
  }

  // ── 权限交互（阻塞交互 → 状态）──

  private onPermissionRequested(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as PermissionRequestedPayload;
    const toolCallId = String(payload.toolCallId);
    const interactionId = payload.requestId ?? `perm-${toolCallId}`;
    const interaction = this.createPendingInteractionFromPermissionEvent(
      event,
      payload,
      toolCallId,
      interactionId,
    );
    const deltas: ConversationDelta[] = [];
    const row = this.findToolRow(toolCallId);
    if (row) {
      deltas.push({
        op: "row.upserted",
        row: {
          ...row,
          status: "pendingApproval",
          approvalInteractionId: interactionId,
        },
      });
    }
    deltas.push({
      op: "state.updated",
      patch: {
        pendingInteractions: [...this.snapshot.pendingInteractions, interaction],
      },
    });
    return deltas;
  }

  private createPendingInteractionFromPermissionEvent(
    event: SessionEvent,
    payload: PermissionRequestedPayload,
    toolCallId: string,
    interactionId: string,
  ): PendingInteraction {
    if (isAskUserQuestionToolName(payload.toolName)) {
      // AskUserQuestion 的 permission_requested 只是 runtime 等待态；
      // v4 UI 需要结构化 questions 才能回填 answers，而不是 Allow/Deny 权限弹窗。
      return {
        interactionId,
        kind: "userInput",
        anchorRowId: this.toolRowIdByCallId.get(toolCallId) ?? null,
        createdAt: this.ms(event),
        payload: {
          kind: "userInput",
          prompt: payload.reason,
          freeText: true,
          toolCallId,
          toolName: payload.toolName,
          traceId: event.traceId,
          input: payload.input,
          schema: { toolName: payload.toolName },
          questions: readAskUserQuestionPayloadQuestions(payload.input),
          ...(payload.origin ? { origin: payload.origin } : {}),
        },
      };
    }
    if (isExitPlanModeToolName(payload.toolName)) {
      // ExitPlanMode 复用 userInput/elicitation 通道承载计划审批反馈；
      // 普通 permission payload 无法表达 approve/custom feedback 的业务语义。
      return {
        interactionId,
        kind: "userInput",
        anchorRowId: this.toolRowIdByCallId.get(toolCallId) ?? null,
        createdAt: this.ms(event),
        payload: {
          kind: "userInput",
          prompt: payload.reason,
          freeText: true,
          toolCallId,
          toolName: payload.toolName,
          traceId: event.traceId,
          input: payload.input,
          schema: { interaction: "plan_approval", toolName: payload.toolName },
          questions: [createExitPlanModeApprovalQuestion(payload.reason)],
          ...(payload.origin ? { origin: payload.origin } : {}),
        },
      };
    }
    const askDisplay = toProtocolToolCallDisplay(payload.display);
    return {
      interactionId,
      kind: "permission",
      anchorRowId: this.toolRowIdByCallId.get(toolCallId) ?? null,
      createdAt: this.ms(event),
      payload: {
        kind: "permission",
        toolCallId,
        toolName: payload.toolName,
        summary: payload.reason,
        detail: payload.input,
        freeText: true,
        ...(payload.fullAccessSupported === true && !payload.origin && !payload.optionsPolicy
          ? {
              fullAccessOption: {
                optionId: PERMISSION_FULL_ACCESS_OPTION_ID,
                label: "Agent mode",
                kind: "custom" as const,
                response: { decision: "deny" as const, reason: "Agent mode requires V4 approval" },
              },
            }
          : {}),
        ...(payload.origin ? { origin: payload.origin } : {}),
        ...(askDisplay ? { display: askDisplay } : {}),
        options: [
          ...buildProtocolPermissionOptions({
            input: payload.input,
            suggestedPermissionUpdates: payload.suggestedPermissionUpdates,
            ...(payload.optionsPolicy ? { optionsPolicy: payload.optionsPolicy } : {}),
            toolName: payload.toolName,
          }).map((option) => ({
            optionId:
              option.kind === "allow_once"
                ? "allowOnce"
                : option.kind === "allow_always"
                  ? "allowAlways"
                  : option.optionId,
            label: option.name,
            // 会话免确认的 kind 映到闭集里的 allowAlways（排序槽位 / 样式与 always allow 同），
            // optionId 原样 allowSession——broker 靠它精确命中，GUI 靠 name 本地化。
            kind:
              option.kind === "allow_once"
                ? ("allowOnce" as const)
                : option.kind === "allow_always" ||
                    option.kind === SESSION_ALLOW_PERMISSION_OPTION_KIND
                  ? ("allowAlways" as const)
                  : ("deny" as const),
            response: option.response,
          })),
          // workflow Refine 只在 v4 投放（legacy 选项列表刻意不含，见 session-mapper 注释）。
          // 静态 response 是普通 deny：任何不认识该
          // optionId 的消费面（无 freeText 的应答）都退化为拒绝，反馈升级只发生在
          // interaction-broker 对 freeText 的特判里。
          ...(payload.toolName === CREATE_WORKFLOW_TOOL_NAME ||
          payload.toolName === AMEND_WORKFLOW_TOOL_NAME
            ? [
                {
                  optionId: WORKFLOW_REFINE_PERMISSION_OPTION_ID,
                  label: "Refine",
                  kind: "custom" as const,
                  response: { decision: "deny" as const, reason: "Denied" },
                },
              ]
            : []),
        ],
      },
    };
  }

  private onPermissionResolved(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as PermissionResolvedPayload;
    // 权限/Hook 改写后的入参才是这次调用真正执行的入参：AskUserQuestion 的用户答案只
    // 存在于 modifiedInput.answers。不回写工具行的话，用户填的答案在收起态显示成
    // 「未提供回答」——而答案其实已经交给模型了。
    const denied = payload.decision === "deny";
    return this.settlePermission(
      String(payload.toolCallId),
      denied ? "cancelled" : "running",
      denied ? undefined : payload.modifiedInput,
      denied ? createPermissionDenial(payload.reason, "permission") : undefined,
      this.ms(event),
    );
  }

  private onPermissionDenied(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as PermissionDeniedPayload;
    return this.settlePermission(
      String(payload.toolCallId),
      "cancelled",
      undefined,
      createPermissionDenial(payload.reason),
      this.ms(event),
    );
  }

  private onWorkspaceHookReviewRequested(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as WorkspaceHookReviewRequestedPayload;
    const request = workspaceHookReviewRequestPayloadSchema.parse(payload.request);
    const current = this.snapshot.pendingInteractions.find(
      (item) => item.payload.kind === "workspaceHookReview",
    );
    if (current?.payload.kind === "workspaceHookReview") {
      const verdict = verdictWorkspaceHookReviewRequest(current.payload, request);
      // 跨 flow 只能在 onSessionResumed 已清空旧 review 后接管（epoch 应用策略在
      // onSessionResumed）；其余 stale/replay/conflict 均不得覆盖或延长当前 authority。
      if (verdict !== "same_flow_advance") {
        return [];
      }
    }
    const interaction: PendingInteraction = {
      interactionId: request.interactionId,
      kind: "workspaceHookReview",
      anchorRowId: null,
      createdAt: request.createdAt,
      payload: request,
    };
    // 同 flow 的更高 generation 是唯一合法替换；Runtime 重启的跨 flow 接管必须先经过
    // SessionResumed 清旧 authority。这里仍原子替换，避免历史异常状态残留多个 review。
    const pendingInteractions = this.snapshot.pendingInteractions.filter(
      (item) => item.payload.kind !== "workspaceHookReview",
    );
    pendingInteractions.push(interaction);
    return [{ op: "state.updated", patch: { pendingInteractions } }];
  }

  private onWorkspaceHookReviewSettled(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as WorkspaceHookReviewSettledPayload;
    return this.removeWorkspaceHookReview(payload.interactionId);
  }

  private onWorkspaceHookReviewSuperseded(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as WorkspaceHookReviewSupersededPayload;
    return this.removeWorkspaceHookReview(payload.interactionId);
  }

  private removeWorkspaceHookReview(interactionId: string): ConversationDelta[] {
    const pendingInteractions = this.snapshot.pendingInteractions.filter(
      (item) =>
        !(item.payload.kind === "workspaceHookReview" && item.interactionId === interactionId),
    );
    return pendingInteractions.length === this.snapshot.pendingInteractions.length
      ? []
      : [{ op: "state.updated", patch: { pendingInteractions } }];
  }

  /**
   * 软门禁:处理 WorkspaceHookAdmissionUpdated 事件。
   *
   * pendingCount > 0 → 写入 snapshot.workspaceHookAdmission(提示条出现);
   * pendingCount === 0 → 置 null(提示条消失)。
   */
  private onWorkspaceHookAdmissionUpdated(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as WorkspaceHookAdmissionUpdatedPayload;
    const workspaceHookAdmission =
      payload.pendingCount === 0
        ? null
        : {
            pendingCount: payload.pendingCount,
            bundleDigest: payload.bundleDigest,
            ...(payload.workspaceIdentity ? { workspaceIdentity: payload.workspaceIdentity } : {}),
          };
    return [{ op: "state.updated", patch: { workspaceHookAdmission } }];
  }

  private onUserInputAutoResolutionUpdated(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as UserInputAutoResolutionUpdatedPayload;
    let changed = false;
    const pendingInteractions = this.snapshot.pendingInteractions.map((interaction) => {
      if (
        interaction.interactionId !== payload.interactionId ||
        interaction.payload.kind !== "userInput"
      ) {
        return interaction;
      }
      changed = true;
      return {
        ...interaction,
        autoResolution: payload.autoResolution,
      };
    });
    return changed ? [{ op: "state.updated", patch: { pendingInteractions } }] : [];
  }

  private settlePermission(
    toolCallId: string,
    status: ToolCallRow["status"],
    effectiveInput?: unknown,
    permissionDenial?: PermissionDenialOutcome,
    endedAt?: number,
  ): ConversationDelta[] {
    const deltas: ConversationDelta[] = [];
    const row = this.findToolRow(toolCallId);
    if (row) {
      const alreadyDenied = row.permissionDenial !== undefined;
      const terminalWithoutDenial =
        row.status === "cancelled" || row.status === "success" || row.status === "error";
      const shouldWriteRow = permissionDenial
        ? !alreadyDenied && row.status !== "success" && row.status !== "cancelled"
        : !alreadyDenied && !terminalWithoutDenial && row.status !== status;
      if (shouldWriteRow) {
        const settled: ToolCallRow = {
          ...row,
          status: permissionDenial ? "cancelled" : status,
          ...(permissionDenial ? { permissionDenial } : {}),
        };
        // endedAt 缺省说明这条路径还没真正收口（仅解除挂起的审批交互），
        // 此时不动时间字段；给了终点才派生耗时。
        const next: ToolCallRow =
          endedAt === undefined ? settled : withToolCallTiming(settled, endedAt);
        delete next.approvalInteractionId;
        if (permissionDenial) {
          delete next.output;
          delete next.outputPreview;
          delete next.error;
        } else if (effectiveInput !== undefined) {
          // 行只有一个入参事实：有改写就用改写后的，没有改写保持模型入参。inputText 是
          // 同一事实的文本表示，必须一起换，避免行内两处入参互相矛盾。
          next.input = effectiveInput;
          next.inputText = stringifyToolInput(effectiveInput);
        }
        deltas.push({ op: "row.upserted", row: next });
      }
    }
    const remaining = this.snapshot.pendingInteractions.filter(
      (item) =>
        !(
          (item.payload.kind === "permission" || item.payload.kind === "userInput") &&
          item.payload.toolCallId === toolCallId
        ),
    );
    if (remaining.length !== this.snapshot.pendingInteractions.length) {
      deltas.push({
        op: "state.updated",
        patch: { pendingInteractions: remaining },
      });
    }
    return deltas;
  }

  // ── turn-steer 队列──

  private onTurnSteerQueued(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as TurnSteerQueuedPayload;
    const queueItemId = payload.intent?.queueItemId ?? payload.pendingInputId;
    const existingIndex = this.snapshot.queue.items.findIndex(
      (item) => item.queueItemId === queueItemId,
    );
    const existing = existingIndex >= 0 ? this.snapshot.queue.items[existingIndex] : undefined;
    // queued 事件的 admittedDelivery 只能是 queue/guide。若读到早期或损坏事件里的
    // startNow，必须以实际 queue delivery 为准，不能让投影声称输入已立即启动。
    const admittedDelivery: "queue" | "guide" =
      payload.intent?.admittedDelivery === "queue" || payload.intent?.admittedDelivery === "guide"
        ? payload.intent.admittedDelivery
        : (payload.delivery ??
          (existing?.delivery.admitted === "queue" || existing?.delivery.admitted === "guide"
            ? existing.delivery.admitted
            : this.snapshot.config.followupMode === "guide"
              ? "guide"
              : "queue"));
    const requestedDelivery =
      payload.intent?.requestedDelivery ?? existing?.delivery.requested ?? admittedDelivery;
    const fallbackReasonCode =
      payload.intent?.fallbackReasonCode ?? existing?.delivery.fallbackReasonCode;
    const nextItem: QueueItem = {
      queueItemId,
      kind:
        payload.intent?.kind === "compact" || payload.commandKind === "compact"
          ? ("compact" as const)
          : payload.intent?.kind === "sendGoalCommand" || payload.commandKind === "sendGoalCommand"
            ? ("sendGoalCommand" as const)
            : (existing?.kind ?? ("sendText" as const)),
      text: payload.input,
      sourceCommandId:
        payload.intent?.sourceCommandId ??
        existing?.sourceCommandId ??
        payload.inputId ??
        payload.pendingInputId,
      clientId: payload.intent?.clientId ?? existing?.clientId ?? "cli",
      attachments: payload.intent?.attachmentRefs ?? existing?.attachments ?? [],
      // QueueItem 同时是提升执行的输入，不只是 UI 展示；漏字段会让新 Turn 沿用旧权限／模型。
      // 旧的正文编辑事件可能没有 intent，只能保留同项原事实，不能读取当前 Session 补值。
      modelSelection: payload.intent?.modelSelection ?? existing?.modelSelection,
      // 组身份随队列提升原样存活：丢了它，被提升的那一轮就查不回当年的组身份。
      modelGroupIntent: payload.intent?.modelGroupIntent ?? existing?.modelGroupIntent,
      // 「仅本轮」声明与 modelSelection 同源同命：漏字段会让提升时的新 turn 按会话
      // 模型跑，命令绑定的模型被静默降级成写回会话模型。
      modelExecution: payload.intent?.modelExecution ?? existing?.modelExecution,
      mode: payload.intent?.mode ?? existing?.mode,
      planEnabled: payload.intent?.planEnabled ?? existing?.planEnabled,
      readOnlyEnabled: payload.intent?.readOnlyEnabled ?? existing?.readOnlyEnabled,
      sharedContextRefs: payload.intent?.sharedContextRefs ?? existing?.sharedContextRefs,
      provenance: payload.intent?.provenance ?? existing?.provenance,
      delivery: {
        requested: requestedDelivery,
        admitted: admittedDelivery,
        ...(fallbackReasonCode ? { fallbackReasonCode } : {}),
      },
      order: {
        admissionSeq:
          payload.intent?.admissionSeq ?? existing?.order.admissionSeq ?? event.sequenceNumber,
        queuePosition:
          payload.intent?.queuePosition ??
          existing?.order.queuePosition ??
          Math.max(0, (payload.queueLength ?? 1) - 1),
      },
      steer:
        !payload.intent && !payload.delivery && existing
          ? existing.steer
          : fallbackReasonCode
            ? { state: "fellBack", reasonCode: fallbackReasonCode }
            : admittedDelivery === "guide"
              ? { state: "steering" }
              : { state: "notRequested" },
      dispatch: { state: "queued" },
      ...(payload.toolDisallowlist ? { toolDisallowlist: [...payload.toolDisallowlist] } : {}),
      admittedAt: payload.intent?.admittedAt ?? existing?.admittedAt ?? this.ms(event),
    };
    // 投递语义侧表：payload 未带（旧 runtime 事件）时按当前 followupMode 兜底。
    this.deliveryByPendingInputId.set(payload.pendingInputId, admittedDelivery);
    // 同 id 重入 = editQueueItem 原地更新（保位）；新 id = 追加。旧逻辑 filter+append
    // 会把编辑项移到队尾，破坏 queueContentIndependence 的位置语义。
    const items =
      existingIndex >= 0
        ? this.snapshot.queue.items.map((item, index) =>
            index === existingIndex ? nextItem : item,
          )
        : [...this.snapshot.queue.items, nextItem];
    return [
      {
        op: "state.updated",
        patch: this.queuePatch({ ...this.snapshot.queue, items }),
      },
    ];
  }

  private onTurnSteerDispatchChanged(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as TurnSteerDispatchChangedPayload;
    if (
      !this.snapshot.queue.items.some(
        (candidate) => candidate.queueItemId === payload.pendingInputId,
      )
    ) {
      return [];
    }
    const dispatch =
      payload.state === "queued"
        ? ({ state: "queued" } as const)
        : ({
            state: payload.state,
            reservationId: payload.reservationId,
          } as const);
    return [
      {
        op: "state.updated",
        patch: this.queuePatch({
          ...this.snapshot.queue,
          items: this.snapshot.queue.items.map((candidate) =>
            candidate.queueItemId === payload.pendingInputId
              ? { ...candidate, dispatch }
              : candidate,
          ),
        }),
      },
    ];
  }

  private onTurnSteerDeliveryChanged(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as TurnSteerDeliveryChangedPayload;
    const queueItemId = payload.intent?.queueItemId ?? payload.pendingInputId;
    if (!this.snapshot.queue.items.some((item) => item.queueItemId === queueItemId)) {
      return [];
    }
    this.deliveryByPendingInputId.set(payload.pendingInputId, payload.admittedDelivery);
    return [
      {
        op: "state.updated",
        patch: this.queuePatch({
          ...this.snapshot.queue,
          items: this.snapshot.queue.items.map((item) =>
            item.queueItemId === queueItemId
              ? {
                  ...item,
                  delivery: {
                    requested: payload.requestedDelivery,
                    admitted: payload.admittedDelivery,
                    fallbackReasonCode: payload.fallbackReasonCode,
                  },
                  steer: {
                    state: "fellBack",
                    reasonCode: payload.fallbackReasonCode,
                  },
                }
              : item,
          ),
        }),
      },
    ];
  }

  private onTurnSteerDrained(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as TurnSteerDrainedPayload;
    const runtimeTurnId = String(
      payload.targetTurnId ?? event.turnId ?? this.currentTurnId ?? "turn-unknown",
    );
    // drain 事实优先自带文本/messageId（drainedInputs），
    // 投影不再依赖内存 queue 状态取文本——旧实现查不到 queue item 就静默 continue，
    // 用户输入从 queue 消失后也不进 history。旧事件（无 drainedInputs）回退查表。
    const items =
      payload.drainedInputs ??
      payload.pendingInputIds.flatMap((pendingInputId, index) => {
        const queueItem = this.snapshot.queue.items.find(
          (candidate) => candidate.queueItemId === pendingInputId,
        );
        if (!queueItem) return [];
        const intent: TurnInputIntentMetadata = {
          sourceCommandId: queueItem.sourceCommandId,
          queueItemId: queueItem.queueItemId,
          clientId: queueItem.clientId,
          kind: queueItem.kind,
          text: queueItem.text,
          ...(queueItem.modelSelection ? { modelSelection: queueItem.modelSelection } : {}),
          ...(queueItem.mode ? { mode: queueItem.mode } : {}),
          ...(queueItem.planEnabled !== undefined ? { planEnabled: queueItem.planEnabled } : {}),
          ...(queueItem.readOnlyEnabled !== undefined
            ? { readOnlyEnabled: queueItem.readOnlyEnabled }
            : {}),
          admissionSeq: queueItem.order.admissionSeq,
          admittedAt: queueItem.admittedAt,
          requestedDelivery: queueItem.delivery.requested,
          admittedDelivery: queueItem.delivery.admitted,
          queuePosition: queueItem.order.queuePosition,
          ...(queueItem.delivery.fallbackReasonCode
            ? { fallbackReasonCode: queueItem.delivery.fallbackReasonCode }
            : {}),
          attachmentRefs: queueItem.attachments,
        };
        return [
          {
            pendingInputId,
            messageId: payload.injectedMessageIds?.[index],
            text: queueItem.text,
            delivery: this.deliveryByPendingInputId.get(pendingInputId),
            intent,
          },
        ];
      });

    const deltas: ConversationDelta[] = [];
    for (const item of items) {
      const delivery =
        item.delivery ?? this.deliveryByPendingInputId.get(item.pendingInputId) ?? "queue";
      // queue 消费 = product turn 边界（每条一轮：收口上一段
      // header、开新 turnHeader、后续 assistant 归新轮）；guide steer 内联当前轮。
      if (delivery === "queue") {
        deltas.push(
          ...this.splitProductTurn(
            event,
            runtimeTurnId,
            item.messageId ? String(item.messageId) : undefined,
          ),
        );
      }
      const messageId = item.messageId ? String(item.messageId) : null;
      const entityId = messageId ?? item.pendingInputId;
      const productTurnId = this.turnIdOf(event);
      const rootSourceCommandId =
        item.intent?.provenance?.sourceCommandId ?? item.intent?.sourceCommandId;
      const admissionMode = frozenSubmissionMode(item.intent?.mode);
      const row = {
        ...this.rowBase(event, productTurnId, entityId),
        kind: "userInput" as const,
        text: item.text,
        origin: "realUser" as const,
        ...(delivery === "guide" ? { guided: true as const } : {}),
        ...(item.intent?.sourceCommandId ? { sourceCommandId: item.intent.sourceCommandId } : {}),
        ...(rootSourceCommandId ? { rootSourceCommandId } : {}),
        ...(item.intent?.clientId ? { clientId: item.intent.clientId } : {}),
        // 与普通 TurnStarted 一致：行内编辑框只读展示该轮冻结值。旧事件可缺省；
        // 旧值（build/edit/auto）同样经 frozenSubmissionMode 守门，不得透传。
        ...(admissionMode ? { admissionMode } : {}),
        ...(item.intent?.modelSelection
          ? { admissionModelSelection: item.intent.modelSelection }
          : {}),
        // 组身份（配置意图层）：与普通 TurnStarted 同口径，编辑卡据此回填该轮的组。
        ...(item.intent?.modelGroupIntent
          ? { admissionModelGroupIntent: item.intent.modelGroupIntent }
          : {}),
        ...(item.intent?.attachmentRefs?.length ? { attachments: item.intent.attachmentRefs } : {}),
      };
      // queue/guide 消费后的 real-user row 与普通 TurnStarted 共用完整 canonical target；
      // 缺 messageId 的旧事件仍只可展示，不暴露无法执行的 edit action。
      this.registerCanonicalUserRowTarget(
        row.rowId,
        entityId,
        messageId && item.intent?.kind !== "compact"
          ? {
              entityId,
              productTurnId,
              transcriptMessageId: messageId,
              coveredByStableCompact: false,
              intent: {
                kind: item.intent?.kind === "sendGoalCommand" ? "sendGoalCommand" : "sendText",
                text: item.intent?.text ?? item.text,
                ...(item.intent?.sourceCommandId
                  ? { sourceCommandId: item.intent.sourceCommandId }
                  : {}),
                ...(item.intent?.clientId ? { clientId: item.intent.clientId } : {}),
                ...(item.intent?.attachmentRefs ? { attachments: item.intent.attachmentRefs } : {}),
                ...(item.intent?.queueItemId ? { queueItemId: item.intent.queueItemId } : {}),
                ...(item.intent?.admissionSeq !== undefined
                  ? { admissionSeq: item.intent.admissionSeq }
                  : {}),
                ...(item.intent?.admittedAt !== undefined
                  ? { admittedAt: item.intent.admittedAt }
                  : {}),
                ...(item.intent?.requestedDelivery
                  ? { requestedDelivery: item.intent.requestedDelivery }
                  : {}),
                ...(item.intent?.admittedDelivery
                  ? { admittedDelivery: item.intent.admittedDelivery }
                  : {}),
                ...(item.intent?.fallbackReasonCode
                  ? { fallbackReasonCode: item.intent.fallbackReasonCode }
                  : {}),
                ...(item.intent?.modelSelection
                  ? { modelSelection: item.intent.modelSelection }
                  : {}),
                ...(item.intent?.modelGroupIntent
                  ? { modelGroupIntent: item.intent.modelGroupIntent }
                  : {}),
                ...(item.intent?.mode ? { mode: item.intent.mode } : {}),
                ...(item.intent?.planEnabled !== undefined
                  ? { planEnabled: item.intent.planEnabled }
                  : {}),
                ...(item.intent?.readOnlyEnabled !== undefined
                  ? { readOnlyEnabled: item.intent.readOnlyEnabled }
                  : {}),
                ...(item.intent?.provenance ? { provenance: item.intent.provenance } : {}),
              },
            }
          : undefined,
      );
      if (delivery === "guide") {
        deltas.push(...this.openGuidedWorkSegment(event, row.entityId ?? item.pendingInputId));
      }
      deltas.push({ op: "row.appended", row });
      this.deliveryByPendingInputId.delete(item.pendingInputId);
    }
    return [...deltas, ...this.removeQueueItems(payload.pendingInputIds)];
  }

  /**
   * queue drain 边界 = product turn 边界（同一 runtimeTurn 内）。
   * 收口上一段 productTurn 的 header（工时按边界拆分，加和 = 总工时），
   * 映射 runtimeTurnId → 新 productTurnId，开新 turnHeader。
   */
  private splitProductTurn(
    event: SessionEvent,
    runtimeTurnId: string,
    promotedUserMessageId?: string,
  ): ConversationDelta[] {
    const deltas: ConversationDelta[] = [];
    const previousProductTurnId =
      this.productTurnIdByRuntimeTurnId.get(runtimeTurnId) ?? runtimeTurnId;
    const headerRowId = this.turnHeaderRowIdByTurnId.get(previousProductTurnId);
    const headerRow = headerRowId !== undefined ? this.findRow(headerRowId) : undefined;
    if (headerRow?.kind === "turnHeader") {
      const endedAt = this.ms(event);
      deltas.push({
        op: "row.upserted",
        row: {
          ...headerRow,
          state: "completedSuccess",
          endedAt,
          activeMs: Math.max(
            0,
            endedAt - (this.currentProductTurnStartedAtMs ?? headerRow.startedAt),
          ),
          ...(headerRow.workSegments
            ? {
                workSegments: this.completeWorkSegments(headerRow.workSegments, endedAt),
              }
            : {}),
        },
      });
    }
    const ordinal = (this.productTurnSplitOrdinalByRuntimeTurnId.get(runtimeTurnId) ?? 0) + 1;
    this.productTurnSplitOrdinalByRuntimeTurnId.set(runtimeTurnId, ordinal);
    // 旧实现用 runtimeTurnId + 本次进程内 ordinal 造 productTurnId；
    // cold hydration 会改用 hydrate-turn-N，同一条 queue 输入恢复前后无法保持身份。
    // promotion 已产生持久 user messageId，新 product turn 必须直接使用该权威身份；
    // 只有 legacy drain 缺 messageId 时才保留 ordinal fallback。
    const productTurnId = promotedUserMessageId ?? `${runtimeTurnId}~q${ordinal}`;
    this.productTurnIdByRuntimeTurnId.set(runtimeTurnId, productTurnId);
    this.runtimeTurnIdByProductTurnId.set(productTurnId, runtimeTurnId);
    this.currentProductTurnStartedAtMs = this.ms(event);
    const header = buildTurnHeaderRow(this.rowBase(event, productTurnId, productTurnId), {
      turnNumber: 0,
      input: "",
    });
    this.turnHeaderRowIdByTurnId.set(productTurnId, header.rowId);
    deltas.push({ op: "row.appended", row: header });
    return deltas;
  }

  // 工时按边界拆分：drain 切过轮的 runtimeTurn，最后一段 productTurn 的工时
  // = 最后一次边界到完成，不再用整段 runtime duration（否则两段加和超真实时长）。
  private activeMsForCompletion(event: SessionEvent, runtimeDuration?: number): number | undefined {
    const runtimeTurnId = String(event.turnId ?? this.currentTurnId ?? "turn-unknown");
    // 稳定 user messageId 映射并不代表发生过 queue drain 切段；只有 split ordinal
    // 存在时才按边界时间计算最后一段工时。否则 cold 合成事件的展示时间戳跨度很小，
    // 会错误覆盖 transcript 已计算好的整轮 duration。
    if (!this.productTurnSplitOrdinalByRuntimeTurnId.has(runtimeTurnId)) return runtimeDuration;
    if (this.currentProductTurnStartedAtMs === null) return runtimeDuration;
    return Math.max(0, this.ms(event) - this.currentProductTurnStartedAtMs);
  }

  private onTurnSteerDiscarded(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as TurnSteerDiscardedPayload;
    return this.removeQueueItems(payload.pendingInputIds);
  }

  private onSessionInputPromoted(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as SessionInputPromotedPayload;
    // sendQueuedNow 启动成功后，显式 TurnSteerDiscarded(promoted)
    // 可能在进程/链路边界丢失，使 UI 永久留下 promoting 幽灵项。
    // SessionInputPromoted 只在 user message + session_input 同事务提交后产生，
    // 因此它才是可以安全移除 queue 投影的 durable commit signal。
    return this.removeQueueItems([payload.pendingInputId]);
  }

  /** v4 queue 重排：按 orderedPendingInputIds 重排 queue rows（未列出的项保持相对顺序追加）。 */
  private onTurnSteerReordered(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as { orderedPendingInputIds?: string[] };
    const order = payload.orderedPendingInputIds ?? [];
    const byId = new Map(this.snapshot.queue.items.map((item) => [item.queueItemId, item]));
    const ordered = order
      .map((id) => byId.get(id))
      .filter((item): item is (typeof this.snapshot.queue.items)[number] => item !== undefined);
    // 未在 order 里出现的项（防丢）追加保持原相对序。
    const orderedIds = new Set(order);
    const rest = this.snapshot.queue.items.filter((item) => !orderedIds.has(item.queueItemId));
    const reordered = [...ordered, ...rest];
    const items = reordered.map((item, index) =>
      item.order.queuePosition === index
        ? item
        : { ...item, order: { ...item.order, queuePosition: index } },
    );
    // 顺序无变化则不产 delta（幂等）。
    if (
      items.length === this.snapshot.queue.items.length &&
      items.every((item, index) => item === this.snapshot.queue.items[index])
    ) {
      return [];
    }
    return [
      {
        op: "state.updated",
        patch: this.queuePatch({ ...this.snapshot.queue, items }),
      },
    ];
  }

  // setAutoDrain：queue.autoDrain 授权位翻转。autoDrain 影响 held 派生
  // （heldQueueInputRequiresChoice）与 A 区可用性 → 走 queuePatch 统一重算。
  // pauseReason 缺省按 manual 处理（向后兼容旧事件与用户/流程主动暂停）；
  // drainFailed 是 auto-drain 自动提升失败后的重新暂停，须与 manual 区分展示。
  private onQueueAutoDrainChanged(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as { autoDrain?: boolean; pauseReason?: "drainFailed" };
    const autoDrain = payload.autoDrain ?? true;
    const pauseReason = payload.pauseReason ?? "manual";
    if (this.snapshot.queue.autoDrain === autoDrain) {
      // dedup 只挡「状态完全一致」的重复事件：autoDrain=true 无原因档位恒一致；
      // autoDrain=false 时 pauseReason 不同（manual→drainFailed）必须继续写入，
      // 否则失败原因会被先到的主动暂停档位挡住，UI 永远显示笼统文案。
      if (autoDrain || this.snapshot.queue.pauseReason === pauseReason) {
        return [];
      }
    }
    const queue = { ...this.snapshot.queue, autoDrain };
    if (autoDrain) {
      delete queue.pauseReason;
    } else {
      queue.pauseReason = pauseReason;
    }
    return [
      {
        op: "state.updated",
        patch: this.queuePatch(queue),
      },
    ];
  }

  // setFollowupMode：config.followupMode 翻转。followupMode 是 running 时
  // enqueue vs guide 的路由授权位（computeInputRouting）→ 改 config 后同步重算 A 区。
  private onFollowupModeChanged(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as { mode?: "queue" | "guide" };
    const mode: "queue" | "guide" = payload.mode === "guide" ? "guide" : "queue";
    if (this.snapshot.config.followupMode === mode) return [];
    const nextConfig: ConversationSnapshot["config"] = {
      ...this.snapshot.config,
      followupMode: mode,
    };
    const context = this.deriveContext({});
    return [
      {
        op: "state.updated",
        patch: {
          config: nextConfig,
          availability: computeAvailability(context),
          inputRouting: computeInputRouting(context, mode),
        },
      },
    ];
  }

  /**
   * switchCollaborationMode：SessionModeChanged → config.mode。
   * 事件来源覆盖命令面（source=command）与计划工具路径（EnterPlanMode，source=tool）
   * ——两条路径共用这条投影，UI 的模式选择器因此也能跟随工具驱动的模式切换。
   */
  private onSessionModeChanged(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as {
      mode?: string;
      planExecuteMode?: string;
      planEnabled?: boolean;
      readOnlyEnabled?: boolean;
      source?: string;
      toolCallId?: string;
      permissionGrant?: { interactionId: string; queueItemIds: string[] };
    };
    const mode = typeof payload.mode === "string" ? payload.mode : "";
    // 日志事件触碰过 mode 后，种子不再覆盖（同值 return 也算触碰——日志有权威值）。
    if (mode) this.configModeTouchedByEvent = true;
    if (!mode) return [];
    // mode 是单值真值，两个位只是给仍读旧字段的消费点留下的派生投影。
    const planEnabled = payload.planEnabled ?? mode === "plan";
    const readOnlyEnabled = payload.readOnlyEnabled ?? mode === "readonly";
    // 计划执行目标只在 Plan 内有效：离开 Plan 必须清理；旧事件缺字段按 yolo 兼容。
    // 非法值（含 readonly）不得被恢复——目标只可能是 team / yolo。
    const planExecuteMode: PlanExecuteMode | undefined =
      mode === "plan" ? (payload.planExecuteMode === "team" ? "team" : "yolo") : undefined;
    const toolTransition =
      payload.source === "tool" && payload.toolCallId
        ? { toolCallId: payload.toolCallId, planEnabled: mode === "plan" }
        : undefined;
    const previousTransition = this.snapshot.config.planTransition;
    // planTransition 是单次工具切档回执，不是可重放的历史流水，方向由权威 mode 派生，
    // 不读兼容布尔位（旧日志可能自相矛盾）。非工具来源把会话切离 Plan 后，旧的
    // 「进入 Plan」回执方向已与 mode 冲突，必须丢弃：未消费过该 ID 的客户端（外部版
    // 独立 localStorage）会把历史回执当成新事件把输入框拉回 Plan。
    //（docs/specs/agent-mode-axis.md「工具切档回执的方向必须与权威档一致」）
    const planTransition =
      toolTransition ??
      (previousTransition && previousTransition.planEnabled === (mode === "plan")
        ? previousTransition
        : undefined);
    if (
      this.snapshot.config.mode === mode &&
      this.snapshot.config.planEnabled === planEnabled &&
      this.snapshot.config.readOnlyEnabled === readOnlyEnabled &&
      this.snapshot.config.planExecuteMode === planExecuteMode &&
      planTransition === this.snapshot.config.planTransition &&
      !payload.permissionGrant
    )
      return [];
    // 同 mode 只改目标也要产出 delta（幂等判据已包含 planExecuteMode）。
    const nextConfig: SessionConfigState = {
      ...this.snapshot.config,
      mode,
      planEnabled,
      readOnlyEnabled,
      planTransition,
    };
    if (planExecuteMode) nextConfig.planExecuteMode = planExecuteMode;
    else delete nextConfig.planExecuteMode;
    if (payload.permissionGrant) {
      nextConfig.permissionGrant = { interactionId: payload.permissionGrant.interactionId };
    }
    return [
      {
        op: "state.updated",
        patch: {
          ...(payload.permissionGrant
            ? this.queuePatch({
                ...this.snapshot.queue,
                items: this.snapshot.queue.items.map((item) =>
                  payload.permissionGrant!.queueItemIds.includes(item.queueItemId)
                    ? { ...item, mode: "yolo" as const }
                    : item,
                ),
              })
            : {}),
          config: nextConfig,
        },
      },
    ];
  }

  /**
   * SessionWorktreeChanged：Agent worktree 隔离投影（docs/specs/agent-worktree-isolation.md）。
   * 只投影执行事实（branch/path）；同值重放（冷恢复重推导）返回空 delta，避免 revision 抖动。
   */
  private onSessionWorktreeChanged(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as { branch?: string; path?: string };
    if (typeof payload.branch !== "string" || typeof payload.path !== "string") return [];
    const agentWorktree = { branch: payload.branch, path: payload.path };
    if (
      this.snapshot.agentWorktree?.branch === agentWorktree.branch &&
      this.snapshot.agentWorktree.path === agentWorktree.path
    ) {
      return [];
    }
    return [
      {
        op: "state.updated",
        patch: { agentWorktree },
      },
    ];
  }

  /**
   * Subagent row 与摘要投影在同一个 event transaction 内 materialize。
   * 旧 UI 在 spawn 后另查 session/subagents；7 个并发 child 中查询若恰好落在
   * 最后一个 session 持久化前，就会永久缓存 6，直到切换 Session 才重查。现在 renderer
   * 只消费这里随 row 一起提交的完整态，不再存在事件/查询双时钟。
   */
  private shouldMaterializeSubagentProjection(reduced: readonly ConversationDelta[]): boolean {
    // 性能问题根因：cold hydration 曾让 checkpoint 等无关事件也扫描全部历史 rows。
    // 这里只在尚未发布的 batch accumulator 内按 materializer 的真实输入准入；live 与
    // strict fallback 仍走原路径，batch 之后直接写权威 manifest 的 store seed 不受影响。
    if (!this.hydrationAccumulator) return true;

    for (const delta of reduced) {
      switch (delta.op) {
        case "row.appended":
        case "row.upserted":
          if (delta.row.kind === "subagent" || this.findRow(delta.row.rowId)?.kind === "subagent") {
            return true;
          }
          break;
        case "row.delta":
          if (this.findRow(delta.rowId)?.kind === "subagent") return true;
          break;
        case "row.removed":
          // 后缀删除可能同时移除 subagent row；不为判定再预扫描一次 rows。
          return true;
        case "state.updated":
          if (
            delta.patch.pendingInteractions !== undefined ||
            delta.patch.backgroundWorks !== undefined
          ) {
            return true;
          }
          break;
        default: {
          const exhaustiveDelta: never = delta;
          return exhaustiveDelta;
        }
      }
    }
    return false;
  }

  private materializeSubagentProjection(
    reduced: readonly ConversationDelta[],
  ): ConversationDelta[] {
    const previous: SubagentProjectionState = this.snapshot.subagents ?? {
      revision: 0,
      childSessionIds: [],
      running: [],
      endedTotal: 0,
    };
    const previousRunningById = new Map(
      previous.running.map((item) => [item.childSessionId, item]),
    );
    const latestRowByChildId = new Map<string, SubagentRow>();
    const collectSubagentRow = (row: SubagentRow | null): void => {
      if (row?.childSessionId && !this.invalidSubagentChildSessionIds.has(row.childSessionId)) {
        latestRowByChildId.set(row.childSessionId, row);
      }
    };
    // 性能问题根因：旧实现先复制完整 rows 数组，再扫描所有普通 conversation rows。
    // subagentRowIdByAgentId 已是 reducer 查找用的派生索引；这里按 rowId 去重，并通过
    // rowIndexById 恢复当前时间线顺序；row.removed 应用后会清理已失效的 alias。
    const currentRowIds = new Set(this.subagentRowIdByAgentId.values());
    for (const delta of reduced) {
      if (delta.op === "row.upserted") {
        if (delta.row.kind === "subagent" || this.findRow(delta.row.rowId)?.kind === "subagent") {
          currentRowIds.add(delta.row.rowId);
        }
      } else if (delta.op === "row.delta" && this.findRow(delta.rowId)?.kind === "subagent") {
        currentRowIds.add(delta.rowId);
      }
    }
    const currentRows: Array<{ rowIndex: number; row: ConversationRow }> = [];
    for (const rowId of currentRowIds) {
      const rowIndex = this.rowIndexById.get(rowId);
      const row = rowIndex === undefined ? undefined : this.snapshot.rows.window[rowIndex];
      if (rowIndex !== undefined && row !== undefined) currentRows.push({ rowIndex, row });
    }
    currentRows.sort((left, right) => left.rowIndex - right.rowIndex);
    for (const { row } of currentRows) {
      collectSubagentRow(this.prospectiveSubagentRow(row, reduced, 0));
    }
    for (let index = 0; index < reduced.length; index += 1) {
      const delta = reduced[index]!;
      if (delta.op !== "row.appended") continue;
      collectSubagentRow(this.prospectiveSubagentRow(delta.row, reduced, index + 1));
    }

    let pendingInteractions = this.snapshot.pendingInteractions;
    let backgroundWorks = this.snapshot.backgroundWorks;
    for (const delta of reduced) {
      if (delta.op !== "state.updated") continue;
      if (delta.patch.pendingInteractions !== undefined) {
        pendingInteractions = delta.patch.pendingInteractions;
      }
      if (delta.patch.backgroundWorks !== undefined) {
        backgroundWorks = delta.patch.backgroundWorks;
      }
    }
    const waitingChildIds = new Set<string>();
    // workspace-hook-trust 新增的 hook review 交互 payload 没有 origin 字段，跳过守卫避免误读。
    for (const interaction of pendingInteractions) {
      if (!("origin" in interaction.payload)) continue;
      const origin = interaction.payload.origin;
      if (origin?.kind === "subagent") waitingChildIds.add(origin.childSessionId);
    }
    const blockedChildIds = new Set(
      backgroundWorks.flatMap((work) =>
        work.kind === "subagent" && work.status === "running" && work.blocked && work.childSessionId
          ? [work.childSessionId]
          : [],
      ),
    );

    const childSessionIds = [...latestRowByChildId.keys()];
    const running: RunningSubagentSummary[] = [];
    for (const [childSessionId, row] of latestRowByChildId) {
      if (row.status !== "running") continue;
      const previousItem = previousRunningById.get(childSessionId);
      const title = previousItem?.title || row.summaryText.trim() || row.subagentType;
      running.push({
        childSessionId,
        agentId: row.entityId,
        ...(row.parentToolCallId ? { toolCallId: row.parentToolCallId } : {}),
        subagentType: row.subagentType,
        title,
        status: waitingChildIds.has(childSessionId)
          ? "waiting"
          : blockedChildIds.has(childSessionId)
            ? "blocked"
            : "running",
        ...(row.startedAt !== undefined ? { startedAt: row.startedAt } : {}),
      });
    }
    running.sort(
      (left, right) =>
        (right.startedAt ?? 0) - (left.startedAt ?? 0) ||
        right.childSessionId.localeCompare(left.childSessionId),
    );
    const endedTotal = childSessionIds.length - running.length;
    const semanticState = { childSessionIds, running, endedTotal };
    if (
      JSON.stringify(semanticState) ===
      JSON.stringify({
        childSessionIds: previous.childSessionIds,
        running: previous.running,
        endedTotal: previous.endedTotal,
      })
    ) {
      return [];
    }
    return [
      {
        op: "state.updated",
        patch: {
          subagents: {
            revision: previous.revision + 1,
            ...semanticState,
          },
        },
      },
    ];
  }

  private prospectiveSubagentRow(
    row: ConversationRow,
    reduced: readonly ConversationDelta[],
    startIndex: number,
  ): SubagentRow | null {
    let prospective: ConversationRow | null = row;
    for (let index = startIndex; index < reduced.length && prospective; index += 1) {
      const delta = reduced[index]!;
      switch (delta.op) {
        case "row.appended":
        case "state.updated":
          break;
        case "row.upserted":
          if (delta.row.rowId === prospective.rowId) prospective = delta.row;
          break;
        case "row.delta":
          if (
            delta.rowId === prospective.rowId &&
            delta.path === "summaryText" &&
            prospective.kind === "subagent"
          ) {
            prospective = {
              ...prospective,
              summaryText: prospective.summaryText + delta.append,
            };
          }
          break;
        case "row.removed":
          if (prospective.rowId >= delta.fromRowId) prospective = null;
          break;
        default: {
          const exhaustiveDelta: never = delta;
          return exhaustiveDelta;
        }
      }
    }
    return prospective?.kind === "subagent" ? prospective : null;
  }

  // ── subagent 行镜像──
  // schema/UI 已有 subagent row，但旧 reducer 未消费 Subagent* 事件；
  // cold hydration 即使合成事件也无法恢复下钻行。这里让 live/cold 共用同一状态机。

  private onSubagentSpawned(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as Record<string, unknown>;
    const agentId = this.subagentAgentId(payload, event);
    const existing = this.findSubagentLifecycleRow(agentId, payload, event);
    if (existing) this.subagentRowIdByAgentId.set(agentId, existing.rowId);
    const childSessionId = this.stringPayload(payload, "childSessionId");
    const parentToolCallId = this.stringPayload(payload, "parentToolCallId");
    const resumedBackgroundWork = this.resumedSubagentBackgroundWorkDelta(
      event,
      payload,
      agentId,
      childSessionId,
    );
    if (
      existing?.status === "running" &&
      (!childSessionId || childSessionId === existing.childSessionId) &&
      (!parentToolCallId || parentToolCallId === existing.parentToolCallId) &&
      (payload.background !== true || existing.backgrounded === true)
    ) {
      return resumedBackgroundWork ? [resumedBackgroundWork] : [];
    }
    if (existing) {
      // 续跑运行从这一刻起按「累计 − 基线」归属到 SendMessage 调用行；基线取上一次
      // 运行结束时的累计值（行上的 usage 在续跑期间不再更新，所以另记一份累计）。
      if (payload.resumed === true && parentToolCallId) {
        this.subagentContinuationRunByAgentId.set(agentId, {
          anchorToolCallId: parentToolCallId,
          baseline:
            maxWorkSegmentUsage(this.subagentReportedUsageByAgentId.get(agentId), existing.usage) ??
            {},
        });
      }
      const row: SubagentRow = {
        ...existing,
        status: "running",
        summaryText:
          this.stringPayload(payload, "description") ??
          this.stringPayload(payload, "prompt") ??
          existing.summaryText,
        // resume 事件携带的是 SendMessage call id，但 parentToolCallId 是 row 的创建锚点；
        // 已存在的锚点不能作为生命周期字段被覆盖，否则 UI 无法再关联原 Agent 行。
        ...(!existing.parentToolCallId && parentToolCallId ? { parentToolCallId } : {}),
        ...(childSessionId ? { childSessionId } : {}),
        ...(payload.background === true ? { backgrounded: true as const } : {}),
        ...(payload.background === true ? { workId: agentId } : {}),
        startedAt: this.ms(event),
      };
      delete row.endedAt;
      return [
        { op: "row.upserted", row },
        ...(resumedBackgroundWork ? [resumedBackgroundWork] : []),
      ];
    }
    const row: SubagentRow = {
      ...this.rowBase(event, this.turnIdOf(event), agentId),
      kind: "subagent",
      ...(this.stringPayload(payload, "parentToolCallId")
        ? { parentToolCallId: this.stringPayload(payload, "parentToolCallId") }
        : {}),
      subagentType: this.stringPayload(payload, "agentType") ?? AgentType.GeneralPurpose,
      status: "running",
      summaryText:
        this.stringPayload(payload, "description") ??
        this.stringPayload(payload, "summaryText") ??
        this.stringPayload(payload, "prompt") ??
        "",
      ...(this.stringPayload(payload, "childSessionId")
        ? { childSessionId: this.stringPayload(payload, "childSessionId") }
        : {}),
      ...(payload.background === true ? { backgrounded: true as const } : {}),
      ...(payload.background === true ? { workId: agentId } : {}),
      startedAt: this.ms(event),
    };
    this.subagentRowIdByAgentId.set(agentId, row.rowId);
    return [{ op: "row.appended", row }, ...(resumedBackgroundWork ? [resumedBackgroundWork] : [])];
  }

  private resumedSubagentBackgroundWorkDelta(
    event: SessionEvent,
    payload: Record<string, unknown>,
    agentId: string,
    childSessionId: string | undefined,
  ): ConversationDelta | undefined {
    if (payload.background !== true || payload.resumed !== true || !childSessionId) {
      return undefined;
    }

    // SendMessage resume 直接进入 subagent port，不经过 Agent tool executor，
    // 因而不会产生 tracker 的 BackgroundTaskStarted。SubagentSpawned 已是单一启动事实，
    // 这里在同一次 V4 transaction 内补齐可取消 work，避免再引入第二个可失败事件。
    const previous = this.snapshot.backgroundWorks;
    const existing = previous.find((work) => work.workId === agentId);
    const title =
      this.stringPayload(payload, "description") ??
      this.stringPayload(payload, "prompt") ??
      existing?.title ??
      agentId;
    if (
      existing?.status === "running" &&
      existing.kind === "subagent" &&
      existing.title === title &&
      existing.childSessionId === childSessionId &&
      existing.cancellable === true
    ) {
      return undefined;
    }
    const next: BackgroundWorkSummary = {
      workId: agentId,
      kind: "subagent",
      title,
      status: "running",
      startedAt: this.ms(event),
      cancellable: true,
      anchorRowId: existing?.anchorRowId ?? null,
      childSessionId,
    };
    const backgroundWorks = existing
      ? previous.map((work) => (work.workId === agentId ? next : work))
      : [...previous, next];
    return { op: "state.updated", patch: { backgroundWorks } };
  }

  private onSubagentMessage(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as Record<string, unknown>;
    const row = this.findSubagentRow(this.subagentAgentId(payload, event));
    const append =
      this.stringPayload(payload, "summaryText") ??
      this.stringPayload(payload, "text") ??
      this.stringPayload(payload, "message");
    if (!row || !append) return [];
    return [{ op: "row.delta", rowId: row.rowId, path: "summaryText", append }];
  }

  /**
   * 运行中子代理的累计用量。只改 `usage` 一个字段——不写 `endedAt`、不改 `status`，
   * 生命周期仍由 SubagentSpawned / SubagentStopped 独占。
   *
   * 逐字段取 `max` 是显式的单调守卫：中途读数与终态读数来自不同事件序列
   * （中途走 runner 兜底分支、按 toolCallId 去重数工具生命周期事件，终态走
   * `TurnComplete.toolCallCount`），两个口径都可能是对的但大小关系不定。
   * 取 max 同时满足 spec 的「不重复计数」与「不使数字回退」；终态事件到达时它
   * 同样经过这里，所以终态值只会覆盖成更大的（或相等的）数字。
   */
  private onSubagentProgress(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as Record<string, unknown>;
    const agentId = this.subagentAgentId(payload, event);
    const existing = this.findSubagentLifecycleRow(agentId, payload, event);
    if (!existing) return [];
    const reported = reportedUsageFromPayload(payload);
    this.recordSubagentReportedUsage(agentId, reported);
    const continuationRun = this.subagentContinuationRunByAgentId.get(agentId);
    if (continuationRun) return this.delegatedUsageDeltas(continuationRun, reported);
    const usage = resolveSubagentRowUsage(payload, existing);
    if (!usage || sameSubagentRowUsage(existing.usage, usage)) return [];
    return [{ op: "row.upserted", row: { ...existing, usage } }];
  }

  /**
   * 续跑运行的上报落到发起它的 SendMessage 调用行：`delegatedUsage` 取该行已有值与
   * 本次增量的逐字段 `max`。找不到锚点调用行（被 rewind/窗口裁掉）时放弃归属，
   * 不回退到子代理行——那会把整个累计值重复计到发起轮。
   */
  private delegatedUsageDeltas(
    run: { anchorToolCallId: string; baseline: WorkSegmentUsage },
    reported: WorkSegmentUsage | undefined,
  ): ConversationDelta[] {
    const increment = usageIncrementSinceBaseline(reported, run.baseline);
    if (!increment) return [];
    const toolRow = this.findToolRow(run.anchorToolCallId);
    if (!toolRow) return [];
    const delegatedUsage = maxWorkSegmentUsage(toolRow.delegatedUsage, increment);
    if (!delegatedUsage || sameSubagentRowUsage(toolRow.delegatedUsage, delegatedUsage)) {
      return [];
    }
    return [{ op: "row.upserted", row: { ...toolRow, delegatedUsage } }];
  }

  /** 记住整个 child session 的累计读数；续跑基线以它为准。 */
  private recordSubagentReportedUsage(
    agentId: string,
    reported: WorkSegmentUsage | undefined,
  ): void {
    if (!reported) return;
    const merged = maxWorkSegmentUsage(this.subagentReportedUsageByAgentId.get(agentId), reported);
    if (merged) this.subagentReportedUsageByAgentId.set(agentId, merged);
  }

  private onSubagentStopped(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as Record<string, unknown>;
    const agentId = this.subagentAgentId(payload, event);
    const existing = this.findSubagentLifecycleRow(agentId, payload, event);
    const parentToolCallId = this.stringPayload(payload, "parentToolCallId");
    const status = this.mapSubagentStatus(this.stringPayload(payload, "status"));
    // 失败/取消的 error 不能覆盖生命周期行已有任务描述；仅在没有描述时回退。
    const existingSummary = existing?.summaryText.trim() ? existing.summaryText : undefined;
    const summaryText =
      this.stringPayload(payload, "summaryText") ??
      this.stringPayload(payload, "result") ??
      this.stringPayload(payload, "description") ??
      existingSummary ??
      this.stringPayload(payload, "error") ??
      "";
    const reported = reportedUsageFromPayload(payload);
    this.recordSubagentReportedUsage(agentId, reported);
    const continuationRun = this.subagentContinuationRunByAgentId.get(agentId);
    // 续跑运行只把增量写到发送调用行；子代理行保留首个运行的用量，避免同一份工作计入两轮。
    const usage = continuationRun ? undefined : resolveSubagentRowUsage(payload, existing);
    const delegatedDeltas = continuationRun
      ? this.delegatedUsageDeltas(continuationRun, reported)
      : [];
    if (continuationRun) {
      // 基线推进到终态累计值：迟到的进度事件增量恒为 0，下一次续跑重新起算。
      this.subagentContinuationRunByAgentId.set(agentId, {
        anchorToolCallId: continuationRun.anchorToolCallId,
        baseline:
          maxWorkSegmentUsage(reported, continuationRun.baseline) ?? continuationRun.baseline,
      });
    }
    const row: SubagentRow = existing
      ? {
          ...existing,
          status,
          summaryText,
          endedAt: this.ms(event),
          ...(usage ? { usage } : {}),
          // resumed child 的终态同样属于原 Agent row，只在旧 row 缺失锚点时补齐。
          ...(!existing.parentToolCallId && parentToolCallId ? { parentToolCallId } : {}),
          ...(this.stringPayload(payload, "childSessionId")
            ? { childSessionId: this.stringPayload(payload, "childSessionId") }
            : {}),
        }
      : {
          ...this.rowBase(event, this.turnIdOf(event), agentId),
          kind: "subagent",
          ...(this.stringPayload(payload, "parentToolCallId")
            ? {
                parentToolCallId: this.stringPayload(payload, "parentToolCallId"),
              }
            : {}),
          subagentType: this.stringPayload(payload, "agentType") ?? AgentType.GeneralPurpose,
          status,
          summaryText,
          ...(this.stringPayload(payload, "childSessionId")
            ? { childSessionId: this.stringPayload(payload, "childSessionId") }
            : {}),
          ...(payload.background === true ? { backgrounded: true as const } : {}),
          ...(payload.background === true ? { workId: agentId } : {}),
          endedAt: this.ms(event),
          ...(usage ? { usage } : {}),
        };

    this.subagentRowIdByAgentId.set(agentId, row.rowId);
    return [...delegatedDeltas, { op: existing ? "row.upserted" : "row.appended", row }];
  }

  // cancelBackgroundWork：后台任务生命周期（BackgroundTaskStarted/Updated/Completed）
  // → 维护 snapshot.backgroundWorks（后台工作面读它渲染 + cancel 入口）。
  // taskId≡workId 无需翻译；status 归一到 summary 的 4 值封闭枚举。
  private onBackgroundTaskLifecycle(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as {
      taskId?: string;
      toolCallId?: string;
      toolName?: string;
      taskKind?: string;
      command?: string;
      description?: string;
      status?: string;
      cancellable?: boolean;
      blocked?: boolean;
      childSessionId?: string;
    };
    const workId = payload.taskId;
    if (!workId) return [];
    const prev = this.snapshot.backgroundWorks;
    const existing = prev.find((work) => work.workId === workId);
    // 后台工具行标记与 backgroundWorks 同源：两个消费方（摘要行的「后台」措辞、
    // Bash 实时输出预览的跳过条件）都靠它。一次事件两处产出，不各建一条路径。
    const toolRowDeltas = this.backgroundedToolCallDeltas(payload.toolCallId, workId);
    const legacyKind = resolveZCodeBackgroundTaskControlKind(payload);
    // 新事件使用 runtime 的显式 taskKind；旧事件统一走 shared resolver，
    // 不能再在 reducer 内散落 Agent/Task/subagent 字符串分支。
    // "workflow" 是 workflow run（此前错标成 bash）；legacy resolver 里没有对应值，因为
    // legacy `Workflow` 工具刻意仍归 bash——两者是不同的东西，共用类别会让面板混在一起。
    const kind: BackgroundWorkSummary["kind"] =
      payload.taskKind === "subagent"
        ? "subagent"
        : payload.taskKind === "bash"
          ? "bash"
          : payload.taskKind === "workflow"
            ? "workflow"
            : legacyKind === "agent"
              ? "subagent"
              : legacyKind === "bash"
                ? "bash"
                : (existing?.kind ?? "bash");
    // 事件 status（running/completed/failed/timed_out/cancelled/spawn_error/lost）
    // → summary status（running/resultPending/failed/cancelled）。
    const rawStatus = payload.status ?? "running";
    const status: "running" | "resultPending" | "failed" | "cancelled" =
      rawStatus === "running"
        ? "running"
        : rawStatus === "cancelled"
          ? "cancelled"
          : rawStatus === "completed"
            ? "resultPending"
            : "failed";
    const title =
      payload.description?.trim() ||
      payload.command?.trim() ||
      existing?.title ||
      payload.toolName ||
      workId;
    const next: BackgroundWorkSummary = {
      workId,
      kind,
      title,
      status,
      startedAt: existing?.startedAt ?? this.ms(event),
      ...(status === "running" ? {} : { endedAt: this.ms(event) }),
      ...(typeof payload.cancellable === "boolean"
        ? { cancellable: payload.cancellable }
        : existing?.cancellable !== undefined
          ? { cancellable: existing.cancellable }
          : {}),
      ...(typeof payload.blocked === "boolean"
        ? { blocked: payload.blocked }
        : existing?.blocked !== undefined
          ? { blocked: existing.blocked }
          : {}),
      anchorRowId: existing?.anchorRowId ?? null,
      ...(payload.childSessionId
        ? { childSessionId: payload.childSessionId }
        : existing?.childSessionId
          ? { childSessionId: existing.childSessionId }
          : {}),
    };
    // 幂等：内容无变化不产 delta。
    if (
      existing &&
      existing.status === next.status &&
      existing.title === next.title &&
      existing.kind === next.kind &&
      existing.cancellable === next.cancellable &&
      existing.blocked === next.blocked &&
      existing.childSessionId === next.childSessionId
    ) {
      return toolRowDeltas;
    }
    const backgroundWorks = existing
      ? prev.map((work) => (work.workId === workId ? next : work))
      : [...prev, next];
    return [...toolRowDeltas, { op: "state.updated", patch: { backgroundWorks } }];
  }

  /**
   * 后台任务 → 工具行标记 `backgrounded` + `workId`。
   *
   * 事件载荷带 `toolCallId`（`background-tasks.ts` 的 `backgroundTaskPayload`），
   * 行上已有它经 `toolRowIdByCallId` 的索引。`backgrounded` 的两个消费方都靠它：
   * `withToolCallTiming` 据此不派生耗时（摘要行改显「后台」/「转后台」），
   * `product-projection-bash-progress` 据此不再产出实时输出预览。
   *
   * 刻意**不**按 phase 门禁（对照 `onPlanFileWritten`）：冷恢复重推导的事件排在整段
   * transcript 之后，而历史末轮收口后 phase 已是终态。这条事实只改已存在行上的两个
   * 不可变字段，任何时刻应用都正确，被 phase 挡掉反而让重启后的会话丢掉后台标记。
   * 定位不到行就静默丢弃——标记只是展示事实，不该凭空造行。
   *
   * 同时丢掉已有的 `durationMs`：正常时序下 BackgroundTaskStarted 早于
   * ToolCallResult（行收口时由 `withToolCallTiming` 判断），但事件迟到时耗时已经
   * 写在行上。这里一并清掉，两条时序的终态一致，不留一个静默失效的分支。
   */
  private backgroundedToolCallDeltas(
    toolCallId: string | undefined,
    workId: string,
  ): ConversationDelta[] {
    if (!toolCallId) return [];
    const row = this.findToolRow(toolCallId);
    if (!row || row.backgrounded === true) return [];
    const { durationMs: _discarded, ...rest } = row;
    return [{ op: "row.upserted", row: { ...rest, backgrounded: true, workId } }];
  }

  // ── dwf 实时运行态：DynamicWorkflowRunProgress → workflowRuns 状态键 ──
  // 一条引擎 RunEvent 一条会话事件，归约成键级整体替换的权威态。走 reducer 而不是侧通道，
  // 所以持久、可回放、冷恢复免费（先例：subagents 键）。
  //
  // 归约本体在 @zcode/shared 的 workflow-runs-reducer（与状态 schema 同居）：TUI 镜像要用
  // 同一份归约，两处各写一份就是两个时钟。
  // 留在这里的只有投影的非纯部分——从事件信封取载荷、把新状态发成 state.updated。
  private onDynamicWorkflowRunProgress(event: SessionEvent): ConversationDelta[] {
    // 先转 contracts 的有界 payload、再赋给 shared 的结构化入参：这行赋值就是"两边形状不漂移"
    // 的编译期闸（shared 不得反向依赖 contracts，所以入参类型只能结构化定义）。
    const envelope: WorkflowRunProgressEnvelope =
      event.payload as DynamicWorkflowRunProgressPayload;
    const workflowRuns = reduceWorkflowRunsState(this.snapshot.workflowRuns, envelope);
    // null = 语义无变化（无效事件或同一条事件重放）：不产 delta，revision 不抬。
    if (workflowRuns === null) return [];
    return [{ op: "state.updated", patch: { workflowRuns } }];
  }

  private removeQueueItems(ids: readonly string[]): ConversationDelta[] {
    const idSet = new Set(ids);
    for (const id of ids) this.deliveryByPendingInputId.delete(id);
    const items = this.snapshot.queue.items
      .filter((item) => !idSet.has(item.queueItemId))
      .map((item, index) =>
        item.order.queuePosition === index
          ? item
          : { ...item, order: { ...item.order, queuePosition: index } },
      );
    if (items.length === this.snapshot.queue.items.length) return [];
    return [
      {
        op: "state.updated",
        patch: this.queuePatch({ ...this.snapshot.queue, items }),
      },
    ];
  }

  // ── config / usage ──

  private onModelSelected(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as ModelSelectedPayload;
    // Bug 原因：把 fresh child 身份另存为 pending side state 后，原子投影 clone/adopt
    // 漏复制该字段，实时 marker 会消失。显式 null 直接复用模型基线表达 ∅→X，
    // 公共投影不再识别 Subagent 身份；后续选型只更新 config，不覆盖上一轮实际模型。
    if (
      payload.previousModelSelection === null &&
      this.lastExecutionModel.kind === "silentInitial"
    ) {
      this.lastExecutionModel = { kind: "sourceLess" };
    }
    const prev = this.snapshot.config;
    const provider = payload.modelSelection.providerId;
    const model = payload.modelSelection.modelId;
    const thought =
      payload.effectiveReasoningLevel ?? payload.modelSelection.options?.reasoningLevel ?? "";
    const modelSelection = cloneSparseModelSelection(payload.modelSelection);
    const thoughtLevels = payload.supportedThoughtLevels
      ? [...payload.supportedThoughtLevels]
      : prev.thoughtLevels;
    const contextWindow =
      payload.contextWindow === null
        ? null
        : payload.contextWindow !== undefined
          ? positiveInteger(payload.contextWindow, 0) || undefined
          : undefined;
    // Bug 原因：旧事件只更新 config，runtime 虽已切到新模型，历史 usage 的 maxTokens
    // 仍停在源模型，直到下一次 ModelComplete 才偶然校准。窗口属于已应用模型能力，
    // 必须在同一个 ModelSelected 中提交；usedTokens 仍保留历史上下文事实。
    if (contextWindow !== undefined) {
      this.contextWindowState.touchedByEvent = true;
      this.contextWindowState.maxTokens =
        contextWindow !== null && contextWindow > 0 ? contextWindow : null;
    }
    const previousContextWindow = this.snapshot.usage.contextWindow;
    if (previousContextWindow) {
      this.contextWindowState.usedTokens = previousContextWindow.usedTokens;
    }
    const contextWindowChanged =
      contextWindow !== undefined &&
      (contextWindow === null
        ? previousContextWindow !== null
        : previousContextWindow === null || previousContextWindow.maxTokens !== contextWindow);
    // 日志事件触碰过模型选型后，种子不再覆盖（同值 return 也算触碰）。
    // 冷恢复合成的 ModelSelected（HYDRATION_TRACE_ID）例外：它只是从 message 事实
    // 重建历史选型供 modelChange marker 使用，不是权威选型动作；重放后 seedConfig
    // 仍以 runtime 真值（resume 已回写的上次/草稿选型）收口。
    if (String(event.traceId) !== HYDRATION_TRACE_ID) {
      this.configModelTouchedByEvent = true;
      if (payload.supportedThoughtLevels !== undefined) {
        this.configThoughtLevelsTouchedByEvent = true;
      }
    }
    // 选型事件只更新 config，不在选型时落 modelChange
    // marker——切换动作是意向，marker 归 onTurnStarted 按「与上一轮实际选型不同」
    // 裁决（见彼处注释与 Bug 背景）。
    const configChanged = !(
      prev.provider === provider &&
      prev.model === model &&
      sameSparseModelSelection(prev.modelSelection, modelSelection) &&
      prev.thought === thought &&
      prev.thoughtLevels.length === thoughtLevels.length &&
      prev.thoughtLevels.every((value, index) => value === thoughtLevels[index])
    );
    const modelTransition =
      payload.origin === "registryFallback" &&
      payload.previousModelSelection != null &&
      (payload.previousModelSelection.providerId !== provider ||
        payload.previousModelSelection.modelId !== model)
        ? {
            eventId: String(event.id),
            origin: payload.origin,
            from: {
              provider: payload.previousModelSelection.providerId,
              model: payload.previousModelSelection.modelId,
            },
            to: { provider, model },
          }
        : undefined;
    if (!configChanged && !contextWindowChanged && modelTransition === undefined) {
      return [];
    }
    return [
      {
        op: "state.updated",
        patch: {
          ...(configChanged
            ? { config: { ...prev, modelSelection, provider, model, thought, thoughtLevels } }
            : {}),
          // Bug 原因：仅投影 config 会丢失“由 registry fallback 触发”的来源，
          // renderer 无法安全地区分自动恢复和显式/历史切换。保留事件 ID 与起止身份，
          // 具体 toast 仍只由客户端在实时 online delivery 边界触发。
          ...(modelTransition ? { modelTransition } : {}),
          ...(contextWindowChanged
            ? {
                usage: {
                  ...this.snapshot.usage,
                  // Bug 原因：null 是 registry 清除显式窗口的权威事件，必须清空整个
                  // usage.contextWindow；字段缺失才保留旧事件兼容语义。
                  contextWindow:
                    contextWindow === null
                      ? null
                      : previousContextWindow
                        ? { ...previousContextWindow, maxTokens: contextWindow }
                        : {
                            usedTokens: this.contextWindowState.usedTokens,
                            maxTokens: contextWindow,
                            autoCompactThresholdTokens: null,
                          },
                },
              }
            : {}),
        },
      },
    ];
  }

  private onModelComplete(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as ModelCompletePayload;
    const assistantRowId = payload.assistantMessageId
      ? this.rowIdForMessageId(String(payload.assistantMessageId))
      : null;
    const assistantRow = assistantRowId === null ? undefined : this.findRow(assistantRowId);
    const completionTextDelta: ConversationDelta[] =
      assistantRow?.kind === "assistantText"
        ? [
            {
              op: "row.upserted",
              row: { ...assistantRow, text: payload.content, state: "complete" },
            },
          ]
        : [];
    if (assistantRowId !== null && this.streamingTextRowId === assistantRowId) {
      this.streamingTextRowId = null;
    }
    const retryClearDeltas = this.acceptsActiveModelEvent(event) ? this.setApiRetry(null) : [];
    // 与旧 reducer 同一裁决：主会话水位只由主会话往返覆盖。子会话轮次
    // （querySource="subagent"）写进事件所属子会话自己的快照（见下），不得回退父会话数值。
    const isMainTurn =
      payload.querySource !== undefined
        ? payload.querySource === "main_turn"
        : payload.stopReason !== "tool_internal";
    // 子会话自己的轮次水位：每个会话有独立投影实例，子事件按 sessionId 路由到子投影
    // （父镜像只转发 ToolCall/Permission 类事件，不含 ModelComplete），因此这里写入当前
    // 快照即写入子会话自己，不会污染父会话。续写定位等主会话输入栏逻辑仍只认 isMainTurn。
    const isSubagentTurn = payload.querySource === "subagent";
    if (isMainTurn) this.outputContinuationTextRowId = null;
    if (
      isMainTurn &&
      payload.stopReason?.trim().toLowerCase() === "length" &&
      payload.toolCallCount === 0
    ) {
      const lastVisibleRow = this.snapshot.rows.window.at(-1);
      if (
        lastVisibleRow?.kind === "assistantText" &&
        lastVisibleRow.turnId === this.turnIdOf(event) &&
        lastVisibleRow.state === "complete"
      ) {
        this.outputContinuationTextRowId = lastVisibleRow.rowId;
      }
    }
    // subagent ModelComplete 的 usage 仍不是主会话水位，但它携带的
    // fileChanges 是 child session 自己的 workspace 事实，必须独立投影到 child turn header。
    const supportsFileChangeSummary = isMainTurn || payload.querySource === "subagent";
    const deltas: ConversationDelta[] = [];
    if (supportsFileChangeSummary && payload.fileChanges && payload.fileChanges.files > 0) {
      const turnId = this.turnIdOf(event);
      const headerRowId = this.turnHeaderRowIdByTurnId.get(turnId);
      const headerRow = headerRowId !== undefined ? this.findRow(headerRowId) : undefined;
      if (headerRow?.kind === "turnHeader") {
        deltas.push({
          op: "row.upserted",
          row: {
            ...headerRow,
            fileChanges: {
              additions: payload.fileChanges.additions,
              deletions: payload.fileChanges.deletions,
              files: payload.fileChanges.files,
              state: "active",
            },
          },
        });
      }
    }
    if (!isMainTurn && !isSubagentTurn) {
      return [...completionTextDelta, ...deltas, ...retryClearDeltas];
    }
    const usage = payload.usage as ModelUsage;
    const usedTokens = getModelUsageContextTokens(usage) ?? 0;
    this.contextWindowState.usedTokens = usedTokens;
    // 子事件不带 contextWindow（发射端只给 main_turn 附分母）：回退到本投影自己的
    // contextWindowState（由本会话 ModelSelected/SessionCreated 写入），未知时保持 null。
    const maxTokens = payload.contextWindow ?? this.contextWindowState.maxTokens;
    const cumulative = this.snapshot.usage.cumulative;
    const previousContextWindow = this.snapshot.usage.contextWindow;
    deltas.push(...completionTextDelta);
    deltas.push({
      op: "state.updated",
      patch: {
        usage: {
          // Bug 原因：registry 已显式清除窗口时，缺少 contextWindow 的 ModelComplete
          // 过去会用 0 重建对象，破坏未知容量语义。token 继续在侧状态和累计值中更新。
          contextWindow:
            maxTokens === null
              ? null
              : {
                  usedTokens,
                  maxTokens,
                  autoCompactThresholdTokens:
                    previousContextWindow?.autoCompactThresholdTokens ?? null,
                  // 字段级合并：新事件没带 cache / breakdown 时保留上一次的值。
                  // Bug 原因：usage patch 整体替换 usage 对象，缺字段等于清空，
                  // 浮层里的来源明细与缓存命中率会随"这轮事件带了什么"抖动。
                  ...(payload.cacheHit
                    ? { cache: payload.cacheHit }
                    : previousContextWindow?.cache
                      ? { cache: previousContextWindow.cache }
                      : {}),
                  ...(payload.contextUsageBreakdown && payload.contextUsageBreakdown.length > 0
                    ? { breakdown: payload.contextUsageBreakdown }
                    : previousContextWindow?.breakdown
                      ? { breakdown: previousContextWindow.breakdown }
                      : {}),
                },
          cumulative: {
            inputTokens: cumulative.inputTokens + (usage.inputTokens ?? 0),
            outputTokens: cumulative.outputTokens + (usage.outputTokens ?? 0),
            cacheReadTokens: cumulative.cacheReadTokens + (usage.cacheReadTokens ?? 0),
            cacheWriteTokens: cumulative.cacheWriteTokens + (usage.cacheWriteTokens ?? 0),
          },
        },
      },
    });
    // ModelComplete 是缺少 network completed 事件时的成功兜底，不能让重试提示悬挂。
    deltas.push(...retryClearDeltas);
    return deltas;
  }

  // ── compact marker（compact 命令效果）──
  // 同一 operationId 全生命周期占同一 marker row：running → success/failed/noop/cancelled。
  // 归属：marker 落在事件到达时的行尾，客户端零归属逻辑。

  private onCompactLifecycle(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as CompactLifecyclePayload & {
      anchorMessageId?: string;
      tailStartMessageId?: string;
    };
    const existingRowId = this.compactMarkerRowIdByOperationId.get(payload.operationId);
    const existingRow = existingRowId !== undefined ? this.findRow(existingRowId) : undefined;
    const prev =
      existingRow?.kind === "timelineMarker" && existingRow.marker.type === "compact"
        ? existingRow.marker
        : undefined;

    const status = mapCompactMarkerStatus(payload.status);
    if (status === "success") {
      const coverageMessageId = payload.tailStartMessageId ?? payload.anchorMessageId;
      const coverageRowId = coverageMessageId ? this.rowIdForMessageId(coverageMessageId) : null;
      if (coverageRowId !== null) {
        this.stableCompactCoverageBoundaryRowId = Math.max(
          this.stableCompactCoverageBoundaryRowId ?? 0,
          coverageRowId,
        );
        for (const [rowId, entityId] of this.entityIdByRowId) {
          if (rowId > this.stableCompactCoverageBoundaryRowId) continue;
          const target = this.editTargetByEntityId.get(entityId);
          if (target && !target.coveredByStableCompact) {
            this.editTargetByEntityId.set(entityId, {
              ...target,
              coveredByStableCompact: true,
            });
          }
        }
      }
    }
    const tokensAfter =
      payload.truePostCompactTokenCount ?? payload.postCompactTokenCount ?? prev?.tokensAfter;
    const marker: TimelineMarkerPayload = {
      type: "compact",
      origin: prev?.origin ?? mapCompactMarkerOrigin(payload.trigger),
      status,
      // 终态事件才带 token 计数；upsert 时保留已知值（retry 不清零）。
      ...(payload.preCompactTokenCount !== undefined || prev?.tokensBefore !== undefined
        ? { tokensBefore: payload.preCompactTokenCount ?? prev?.tokensBefore }
        : {}),
      ...(tokensAfter !== undefined ? { tokensAfter } : {}),
      // summary 全文按 ref 拉（同 toolOutput/get）；以 summaryMessageId 占位。
      ...(payload.summaryMessageId !== undefined || prev?.summaryRef
        ? {
            summaryRef:
              payload.summaryMessageId !== undefined
                ? String(payload.summaryMessageId)
                : prev?.summaryRef,
          }
        : {}),
    };

    const deltas: ConversationDelta[] = [];
    if (existingRow?.kind === "timelineMarker") {
      deltas.push({
        op: "row.upserted",
        row: {
          ...existingRow,
          marker,
          ...(payload.sourceCommandId ? { sourceCommandId: payload.sourceCommandId } : {}),
        },
      });
    } else {
      const row: TimelineMarkerRow = {
        ...this.rowBase(event, this.turnIdOf(event), String(payload.operationId)),
        kind: "timelineMarker",
        lane: "assistantWork",
        marker,
        ...(payload.sourceCommandId ? { sourceCommandId: payload.sourceCommandId } : {}),
      };
      this.compactMarkerRowIdByOperationId.set(payload.operationId, row.rowId);
      deltas.push({ op: "row.appended", row });
    }

    // compacting 进出 activeWorks（guard 同源派生：compactOperationLock /
    // compactingAcceptsFutureInput 由此驱动，与 formal-proof evaluateCompacting 对齐）。
    const compactWork = this.snapshot.control.activeWorks.find((work) => work.kind === "compact");
    const otherWorks = this.snapshot.control.activeWorks.filter((work) => work.kind !== "compact");
    if (status === "running") {
      const compactPhase = payload.phase ?? compactWork?.compactPhase;
      deltas.push({
        op: "state.updated",
        patch: this.controlPatch({
          activeWorks: [
            ...otherWorks,
            {
              kind: "compact",
              ...(compactPhase ? { compactPhase } : {}),
              startedAt: this.ms(event),
            },
          ],
          canStop: true,
          stopState: "stoppable",
          stopTargetKind: otherWorks.length > 0 ? "mixed" : "compact",
        }),
      });
    } else {
      deltas.push({
        op: "state.updated",
        patch: this.controlPatch({
          activeWorks: otherWorks,
          ...(otherWorks.length === 0
            ? {
                canStop: false,
                stopState: "idle" as const,
                stopTargetKind: "unknown" as const,
              }
            : {}),
        }),
      });
    }

    // compact 成功 → context 水位立即回落（usage.contextWindow 更新）。
    if (status === "success" && tokensAfter !== undefined) {
      this.contextWindowState.usedTokens = tokensAfter;
      const maxTokens =
        this.snapshot.usage.contextWindow?.maxTokens ?? this.contextWindowState.maxTokens;
      deltas.push({
        op: "state.updated",
        patch: {
          usage: {
            ...this.snapshot.usage,
            contextWindow:
              maxTokens === null
                ? null
                : {
                    usedTokens: tokensAfter,
                    maxTokens,
                    autoCompactThresholdTokens:
                      this.snapshot.usage.contextWindow?.autoCompactThresholdTokens ?? null,
                  },
          },
        },
      });
    }
    return deltas;
  }

  // ── goal 状态机──

  private onTargetChanged(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as TargetChangedPayload;
    switch (payload.action) {
      case "set": {
        if (!payload.target) return [];
        // 新目标：iteration/verifications 归零。
        // goalSet 是 stateOnly——不产 timeline row（旧实现
        // 的 goalSet marker 是「进 window 渲染 null」的隐形行，污染 turn 分组判定），
        // 目标展示归 goal 面板/状态区。
        const goal: GoalState = {
          targetId: payload.target.targetID,
          objective: payload.target.objective,
          summaryTitle: payload.target.summaryTitle,
          timeUsedSeconds: payload.target.timeUsedSeconds,
          activeRunStartedAtMs: payload.target.activeRunStartedAtMs ?? null,
          status: mapGoalStatus(payload.target.status),
          iteration: 0,
          verifications: [],
          iterations: [],
        };
        return [{ op: "state.updated", patch: this.goalPatch(goal) }];
      }
      case "cleared": {
        if (!this.snapshot.goal) return [];
        return [{ op: "state.updated", patch: this.goalPatch(null) }];
      }
      default: {
        // status_updated / run_started / run_finished / usage_accounted / summary_updated：
        // 同步刷新计时与摘要标题。旧实现只比较 status，会吞掉 1 秒以上 run accounting
        // 和 summaryTitle 更新，导致刷新前后的 UI 不一致。
        const goal = this.snapshot.goal;
        if (!goal || !payload.target) return [];
        const nextGoal: GoalState = {
          ...goal,
          targetId: payload.target.targetID,
          objective: payload.target.objective,
          summaryTitle: payload.target.summaryTitle,
          timeUsedSeconds: payload.target.timeUsedSeconds,
          activeRunStartedAtMs: payload.target.activeRunStartedAtMs ?? null,
          status: mapGoalStatus(payload.target.status),
        };
        if (
          nextGoal.targetId === goal.targetId &&
          nextGoal.objective === goal.objective &&
          nextGoal.summaryTitle === goal.summaryTitle &&
          nextGoal.timeUsedSeconds === goal.timeUsedSeconds &&
          nextGoal.activeRunStartedAtMs === goal.activeRunStartedAtMs &&
          nextGoal.status === goal.status
        ) {
          return [];
        }
        return [{ op: "state.updated", patch: this.goalPatch(nextGoal) }];
      }
    }
  }

  private onTargetVerification(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as TargetCompletionVerificationPayload;
    const goal = this.snapshot.goal;
    // goal verify boundary 不依赖 goal 状态在场。
    // 冷恢复合成事件流没有 TargetChanged → goal 为 null，旧实现在此整条丢弃
    // verification 事实，刷新后 goalVerify marker 消失。现在 marker
    // 恒生成/恒更新；goal 状态 patch 仍只在 goal 在场时生效。

    if (payload.status === "started") {
      const iteration = payload.goalIteration ?? (goal ? goal.iteration + 1 : 1);
      const lifecycleKey = this.goalVerifyLifecycleKey(payload, iteration);
      const verifyingGoal = goal ? { ...goal, status: "verifying" as const, iteration } : undefined;
      const otherWorks = this.snapshot.control.activeWorks.filter(
        (work) => work.kind !== "goalVerifier",
      );
      const controlDelta: ConversationDelta = {
        op: "state.updated",
        patch: this.controlPatch(
          {
            phase: "running",
            sessionEnded: false,
            activeWorks: [
              ...otherWorks,
              {
                kind: "goalVerifier",
                ...(payload.foregroundExecutionId
                  ? { foregroundExecutionId: payload.foregroundExecutionId }
                  : {}),
                startedAt: this.ms(event),
              },
            ],
            canStop: true,
            stopState: "stoppable",
            stopTargetKind: otherWorks.length > 0 ? ("mixed" as const) : ("goalVerifier" as const),
            lastError: null,
            apiRetry: null,
          },
          verifyingGoal,
        ),
      };
      // GV-identity：同 targetId+iteration 的重试（新 verificationId）复用同一 marker
      // 行回到 running，不长出第二个 marker。
      const existingRowId = this.goalVerifyMarkerRowIdByLifecycleKey.get(lifecycleKey);
      const existingRow = existingRowId !== undefined ? this.findRow(existingRowId) : undefined;
      if (existingRow?.kind === "timelineMarker") {
        return [
          {
            op: "row.upserted",
            row: {
              ...existingRow,
              marker: { type: "goalVerify", iteration, outcome: "running" },
            },
          },
          controlDelta,
        ];
      }
      const row: TimelineMarkerRow = {
        ...this.rowBase(event, this.goalVerifyTurnId(payload, event), lifecycleKey),
        kind: "timelineMarker",
        lane: "turnTailBoundary",
        marker: { type: "goalVerify", iteration, outcome: "running" },
      };
      this.goalVerifyMarkerRowIdByLifecycleKey.set(lifecycleKey, row.rowId);
      return [{ op: "row.appended", row }, controlDelta];
    }

    // 终态：completed（pass/notSatisfied 是有效结论）/ failed_closed（验证过程失败）
    // / cancelled（被 stop：过程未产出结论 → marker=failed(detail=cancelled)，goal 回 paused）。
    const iteration = payload.goalIteration ?? goal?.iteration ?? 1;
    const outcome: "pass" | "notSatisfied" | "failed" =
      payload.status === "completed"
        ? payload.verification?.passed
          ? "pass"
          : "notSatisfied"
        : "failed";
    const goalStatus: GoalState["status"] =
      payload.status === "cancelled"
        ? "paused"
        : payload.status === "failed_closed"
          ? "failed"
          : outcome === "pass"
            ? "verified"
            : "notSatisfied";

    const deltas: ConversationDelta[] = [];
    const lifecycleKey = this.goalVerifyLifecycleKey(payload, iteration);
    const markerRowId = this.goalVerifyMarkerRowIdByLifecycleKey.get(lifecycleKey);
    let anchorRowId: number | null = null;
    const markerRow = markerRowId !== undefined ? this.findRow(markerRowId) : undefined;
    const terminalMarker: TimelineMarkerPayload = {
      type: "goalVerify",
      iteration,
      outcome,
      ...(payload.status === "cancelled"
        ? { detail: "cancelled" }
        : payload.verification?.reason
          ? { detail: payload.verification.reason }
          : {}),
      // 只有有效未通过结论才携带续跑事实；通过和过程故障没有"下一步"语义。
      ...(outcome === "notSatisfied"
        ? { hasNextAction: Boolean(payload.verification?.nextAction?.trim()) }
        : {}),
    };
    if (markerRow?.kind === "timelineMarker") {
      anchorRowId = markerRow.rowId;
      deltas.push({
        op: "row.upserted",
        row: { ...markerRow, marker: terminalMarker },
      });
    } else {
      // GV-terminal-only：boundary 按 lifecycleKey upsert——任一生命周期
      // 事件先到都能创建实体。旧实现终态找不到 started marker 就整条丢弃（冷恢复
      // 后到达的终态、started 事件丢帧都触发）。
      const row: TimelineMarkerRow = {
        ...this.rowBase(event, this.goalVerifyTurnId(payload, event), lifecycleKey),
        kind: "timelineMarker",
        lane: "turnTailBoundary",
        marker: terminalMarker,
      };
      this.goalVerifyMarkerRowIdByLifecycleKey.set(lifecycleKey, row.rowId);
      anchorRowId = row.rowId;
      deltas.push({ op: "row.appended", row });
    }

    const hadGoalVerifierWork = this.snapshot.control.activeWorks.some(
      (work) => work.kind === "goalVerifier",
    );
    const shouldPatchControl = hadGoalVerifierWork || this.snapshot.goal?.status === "verifying";
    const otherWorks = this.snapshot.control.activeWorks.filter(
      (work) => work.kind !== "goalVerifier",
    );
    const terminalPhase: SessionControl["phase"] =
      payload.status === "cancelled"
        ? "completedInterrupted"
        : payload.status === "failed_closed"
          ? "error"
          : "completedSuccess";
    const heldQueue =
      payload.status === "cancelled" &&
      payload.preserveQueueAutoDrainOnCancel !== true &&
      this.snapshot.queue.items.length > 0
        ? {
            ...this.snapshot.queue,
            autoDrain: false,
            pauseReason: "stopped" as const,
          }
        : undefined;

    // goal 不在场（冷恢复合成流）：marker 行仍要保留；只有当前 live control
    // 确实处于 verifier work 时才收口 control，避免 terminal-only 历史事实把 draft
    // 冷恢复快照误推进成 completed。
    if (!goal) {
      if (!shouldPatchControl) return deltas;
      deltas.push({
        op: "state.updated",
        patch: this.controlPatch(
          {
            phase: terminalPhase,
            sessionEnded: terminalPhase !== "error",
            activeWorks: otherWorks,
            ...(otherWorks.length === 0
              ? {
                  canStop: false,
                  stopState: "idle" as const,
                  stopTargetKind: "unknown" as const,
                }
              : {
                  stopTargetKind: "mixed" as const,
                }),
          },
          undefined,
          heldQueue,
        ),
      });
      return deltas;
    }

    // verifications 只记结论（cancelled 不是结论，不入摘要）；最近 N 条。
    const verifications =
      payload.status === "cancelled"
        ? goal.verifications
        : [
            ...goal.verifications,
            {
              iteration,
              outcome,
              at: this.ms(event),
              anchorRowId,
              ...(payload.verification?.reason ? { reason: payload.verification.reason } : {}),
              ...(payload.verification?.nextAction
                ? { nextAction: payload.verification.nextAction }
                : {}),
            },
          ].slice(-PROTOCOL_V4_LIMITS.goalVerificationsRetained);

    const nextGoal = {
      ...goal,
      status: goalStatus,
      iteration,
      verifications,
    };
    deltas.push({
      op: "state.updated",
      patch: shouldPatchControl
        ? this.controlPatch(
            {
              phase: terminalPhase,
              sessionEnded: terminalPhase !== "error",
              activeWorks: otherWorks,
              ...(otherWorks.length === 0
                ? {
                    canStop: false,
                    stopState: "idle" as const,
                    stopTargetKind: "unknown" as const,
                  }
                : {
                    stopTargetKind: "mixed" as const,
                  }),
            },
            nextGoal,
            heldQueue,
          )
        : this.goalPatch(nextGoal),
    });
    return deltas;
  }

  /** goal verify boundary 身份：targetId_goalIteration。 */
  private goalVerifyLifecycleKey(
    payload: TargetCompletionVerificationPayload,
    iteration: number,
  ): string {
    return payload.targetId ? `${payload.targetId}_${iteration}` : payload.verificationId;
  }

  // 落位：优先 anchorAssistantMessageId（解析到已渲染
  // 行的所属轮——fork copy 后是 remap 过的 child local id）；次选 anchorTurnId
  // （必须是已知轮，未知 id 不得当 turnId 用——否则会长出幽灵 turn 分组，
  // fork 前的父 runtime turnId 就是典型）；最后按事件归属。
  private goalVerifyTurnId(
    payload: TargetCompletionVerificationPayload,
    event: SessionEvent,
  ): string {
    const anchorMessageId = payload.anchorAssistantMessageId
      ? String(payload.anchorAssistantMessageId)
      : null;
    if (anchorMessageId) {
      const rowId = this.rowIdForMessageId(anchorMessageId);
      const row = rowId !== null ? this.findRow(rowId) : undefined;
      if (row) return row.turnId;
    }
    const anchorTurnId = payload.anchorTurnId ? String(payload.anchorTurnId) : null;
    if (anchorTurnId) {
      const mapped = this.productTurnIdByRuntimeTurnId.get(anchorTurnId) ?? anchorTurnId;
      if (this.turnHeaderRowIdByTurnId.has(mapped)) return mapped;
    }
    return this.turnIdOf(event);
  }

  // ── fork marker（forkAssistant 命令效果）──

  private onSessionForked(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as SessionForkedPayload;
    const isParent = String(payload.originalSessionId) === this.snapshot.sessionId;
    if (isParent) {
      // 父时间线不显示 forkCreated——fork 关系只在 sessions
      // 树/列表体现。旧实现以 nextRowId-1 近似锚点产 row，且 UI 渲染为 null
      // （隐形行污染 turn 分组）；child 首部 forkNotice 保留不变。
      return [];
    }
    // child 首部 forkNotice（forkTimelineIsBoundary）：事件 payload 不携带
    // parent 侧 rowId，先以 0 占位；transcript 锚点 → rowId 映射随传输外壳补齐。
    const row: TimelineMarkerRow = {
      ...this.rowBase(
        event,
        this.turnIdOf(event),
        `fork:${String(payload.originalSessionId)}:${String(payload.targetMessageId ?? "unknown")}`,
      ),
      kind: "timelineMarker",
      lane: "turnTailBoundary",
      marker: {
        type: "forkNotice",
        parentSessionId: String(payload.originalSessionId),
        parentRowId: 0,
      },
    };
    return [{ op: "row.appended", row }];
  }

  // ── 内部工具 ──

  // goal 传 undefined = 不动 goal；传 null/对象 = 随本 patch 一并替换（availability 同源派生）。
  // queue 传 undefined = 不动 queue；held 派生（heldQueueInputRequiresChoice）依赖
  // queue.items.length + autoDrain，所以任何 control/goal/queue 变化都从同一处重算 A 区。
  private controlPatch(
    control: Partial<SessionControl>,
    goal?: GoalState | null,
    queue?: ConversationSnapshot["queue"],
  ): StatePatch {
    const next: SessionControl = { ...this.snapshot.control, ...control };
    const nextGoal = goal === undefined ? this.snapshot.goal : goal;
    const nextQueue = queue ?? this.snapshot.queue;
    const context = this.deriveContext({ control: next, goal: nextGoal, queue: nextQueue });
    return {
      control: next,
      ...(goal === undefined ? {} : { goal }),
      ...(queue === undefined ? {} : { queue }),
      availability: computeAvailability(context),
      inputRouting: computeInputRouting(context, this.snapshot.config.followupMode),
    };
  }

  // goal 单独变化时的 patch（availability 与 goal 同源，phase/activeWorks 不变）。
  private goalPatch(goal: GoalState | null): StatePatch {
    return {
      goal,
      availability: computeAvailability(this.deriveContext({ goal })),
    };
  }

  // queue 单独变化时的 patch：queue 长度/autoDrain 影响 held 派生 → 同步重算 A 区。
  private queuePatch(queue: ConversationSnapshot["queue"]): StatePatch {
    const context = this.deriveContext({ queue });
    return {
      queue,
      availability: computeAvailability(context),
      inputRouting: computeInputRouting(context, this.snapshot.config.followupMode),
    };
  }

  private deriveContext(overrides: {
    control?: SessionControl;
    goal?: GoalState | null;
    queue?: ConversationSnapshot["queue"];
  }) {
    const control = overrides.control ?? this.snapshot.control;
    const goal = overrides.goal === undefined ? this.snapshot.goal : overrides.goal;
    const queue = overrides.queue ?? this.snapshot.queue;
    const compactWork = control.activeWorks.find((work) => work.kind === "compact");
    return {
      phase: control.phase,
      goalStatus: goal?.status ?? null,
      compacting: compactWork !== undefined,
      compactAllowsGuide:
        control.phase === "running" &&
        control.activeWorks.some(
          (work) => work.kind === "primaryTurn" || work.kind === "goalContinuation",
        ) &&
        (compactWork?.compactPhase === "pre_request" ||
          compactWork?.compactPhase === "mid_turn" ||
          compactWork?.compactPhase === "reactive"),
      goalVerifying: control.activeWorks.some((work) => work.kind === "goalVerifier"),
      queueLength: queue.items.length,
      autoDrain: queue.autoDrain,
    };
  }

  private upsertTurnHeader(
    event: SessionEvent,
    state: "completedSuccess" | "completedInterrupted" | "failed",
    activeMs?: number,
    historyRoundCount?: number,
  ): ConversationDelta[] {
    const row = this.turnHeaderForEvent(event);
    if (!row) return [];
    const endedAt = this.ms(event);
    return [
      {
        op: "row.upserted",
        row: {
          ...row,
          state,
          endedAt,
          ...(activeMs !== undefined ? { activeMs } : {}),
          ...(historyRoundCount !== undefined ? { historyRoundCount } : {}),
          ...(row.workSegments
            ? {
                workSegments: this.completeWorkSegments(row.workSegments, endedAt),
              }
            : {}),
        },
      },
    ];
  }

  private openGuidedWorkSegment(event: SessionEvent, triggerEntityId: string): ConversationDelta[] {
    const row = this.turnHeaderForEvent(event);
    if (!row || row.executionKind === "controlOnly") return [];
    const startedAt = this.ms(event);
    const existingSegments: TurnWorkSegment[] = row.workSegments ?? [
      {
        segmentId: `${row.turnId}:initial`,
        startedAt: row.startedAt,
      },
    ];
    // 旧 UI 为整个 product turn 只维护一个折叠状态，accepted guide 只能
    // 作为普通行插入，无法恢复独立工作区。分段边界必须由 CLI 记录，React 不能按邻接行猜。
    const workSegments = [
      ...this.completeWorkSegments(existingSegments, startedAt),
      {
        segmentId: triggerEntityId,
        triggerEntityId,
        startedAt,
      },
    ];
    return [{ op: "row.upserted", row: { ...row, workSegments } }];
  }

  private completeWorkSegments(
    segments: readonly TurnWorkSegment[],
    endedAt: number,
  ): TurnWorkSegment[] {
    return segments.map((segment, index) =>
      index === segments.length - 1 && segment.endedAt === undefined
        ? {
            ...segment,
            endedAt,
            activeMs: Math.max(0, endedAt - segment.startedAt),
          }
        : segment,
    );
  }

  private turnHeaderForEvent(event: SessionEvent): TurnHeaderRow | undefined {
    const rowId = this.turnHeaderRowIdByTurnId.get(this.turnIdOf(event));
    if (rowId === undefined) return undefined;
    const row = this.findRow(rowId);
    return row?.kind === "turnHeader" ? row : undefined;
  }

  /** 跨进程稳定的轮身份（= TurnStarted 的持久 messageId）直取 header。 */
  private turnHeaderRowByProductTurnId(productTurnId: string): TurnHeaderRow | undefined {
    const rowId = this.turnHeaderRowIdByTurnId.get(productTurnId);
    if (rowId === undefined) return undefined;
    const row = this.findRow(rowId);
    return row?.kind === "turnHeader" ? row : undefined;
  }

  private markStableForkAssistant(event: SessionEvent): ConversationDelta[] {
    const turnId = this.turnIdOf(event);
    const rows = this.snapshot.rows.window;
    const headerRowId = this.turnHeaderRowIdByTurnId.get(turnId);
    const headerIndex = headerRowId === undefined ? undefined : this.rowIndexById.get(headerRowId);
    const startIndex = headerIndex === undefined ? 0 : headerIndex + 1;
    let row: AssistantTextRow | undefined;
    // 性能问题根因：旧实现每个成功 turn 都复制并反转完整历史 rows，冷恢复会累积为
    // 近似 O(turns * rows) 的分配与扫描。当前 turn 的行只会出现在自身 header 之后。
    for (let index = rows.length - 1; index >= startIndex; index -= 1) {
      const candidate = rows[index];
      if (candidate?.kind !== "assistantText" || candidate.turnId !== turnId) continue;
      row = candidate;
      break;
    }
    if (!row || !this.messageIdByRowId.has(row.rowId)) return [];
    return [
      {
        op: "row.upserted",
        row: {
          ...row,
          state: "complete",
          actions: { ...row.actions, canFork: true },
        },
      },
    ];
  }

  private isRunning(): boolean {
    const phase = this.snapshot.control.phase;
    return phase === "running" || phase === "prewarming";
  }

  private isMirroredSubagentToolEvent(event: SessionEvent): boolean {
    const payload = event.payload as unknown as Record<string, unknown>;
    // Bug 原因：child tool lifecycle 会镜像到父 runtime，但它不是父 session 的工具事实。
    // V4 过去把 mirror 当普通 ToolCallRow，导致 main timeline 展示 child 的 Read/Bash，
    // 并让 replayable snapshot 同样带上脏 row。完整工具历史只应由 child topic 物化。
    return payload.source === "subagent";
  }

  private openAssistantSegments(): Partial<
    Record<"text" | "reasoning", CanonicalOpenSegmentIdentity>
  > {
    const segments: Partial<Record<"text" | "reasoning", CanonicalOpenSegmentIdentity>> = {};
    const text = this.openSegmentIdentity(this.streamingTextRowId);
    const reasoning = this.openSegmentIdentity(this.streamingReasoningRowId);
    if (text) segments.text = text;
    if (reasoning) segments.reasoning = reasoning;
    return segments;
  }

  private openSegmentIdentity(rowId: number | null): CanonicalOpenSegmentIdentity | null {
    if (rowId === null) return null;
    const entityId = this.entityIdByRowId.get(rowId);
    if (!entityId) return null;
    return {
      entityId,
      transcriptMessageId: this.messageIdByRowId.get(rowId) ?? null,
    };
  }

  private rowBase(event: SessionEvent, turnId: string, entityId = String(event.id)) {
    const rowId = this.nextRowId++;
    this.entityIdByRowId.set(rowId, entityId);
    return {
      rowId,
      turnId,
      entityId,
      productTurnId: turnId,
      visibility: "visible" as const,
      createdAt: this.ms(event),
      createdAtSeq: event.sequenceNumber,
    };
  }

  private turnIdOf(event: SessionEvent): string {
    const runtimeTurnId = String(event.turnId ?? this.currentTurnId ?? "turn-unknown");
    // queue drain 切轮后，同一 runtimeTurn 的后续事件行归入最新 productTurn。
    return this.productTurnIdByRuntimeTurnId.get(runtimeTurnId) ?? runtimeTurnId;
  }

  private ms(event: SessionEvent): number {
    return event.timestamp.getTime();
  }

  private findRow(rowId: number): ConversationRow | undefined {
    const index = this.rowIndexById.get(rowId);
    return index === undefined ? undefined : this.snapshot.rows.window[index];
  }

  private updateRowIndexAfterImmutableApply(
    previousRowsLength: number,
    deltas: readonly ConversationDelta[],
  ): void {
    if (deltas.some((delta) => delta.op === "row.removed")) {
      this.rowIndexById = new Map(
        this.snapshot.rows.window.map((row, index) => [row.rowId, index]),
      );
      this.rowsByTurnId = rebuildRowsByTurnId(this.snapshot.rows.window);
      this.rebuildLatestAssistantIndexes();
      return;
    }
    let nextIndex = previousRowsLength;
    for (const delta of deltas) {
      if (delta.op !== "row.appended") continue;
      this.rowIndexById.set(delta.row.rowId, nextIndex);
      // 值对象只整值替换（docs/specs/projection-candidate-copy-on-write.md）：
      // 原地 push 共享数组会让拒绝路径的候选污染已发布投影的下标分组。
      const bucket = this.rowsByTurnId.get(delta.row.turnId);
      this.rowsByTurnId.set(delta.row.turnId, bucket ? [...bucket, nextIndex] : [nextIndex]);
      if (delta.row.kind === "assistantText") {
        this.latestAssistantRowIdByTurnId.set(delta.row.turnId, delta.row.rowId);
        this.latestAssistantRowIdOverall =
          this.latestAssistantRowIdOverall === null ||
          delta.row.rowId > this.latestAssistantRowIdOverall
            ? delta.row.rowId
            : this.latestAssistantRowIdOverall;
      }
      nextIndex += 1;
    }
  }

  /** 从当前快照重建 assistant 最新行索引（row.removed 与 hydration 收口之后）。 */
  private rebuildLatestAssistantIndexes(): void {
    this.latestAssistantRowIdByTurnId = new Map<string, number>();
    let overall: number | null = null;
    for (const row of this.snapshot.rows.window) {
      if (row.kind !== "assistantText") continue;
      const current = this.latestAssistantRowIdByTurnId.get(row.turnId);
      if (current === undefined || row.rowId > current) {
        this.latestAssistantRowIdByTurnId.set(row.turnId, row.rowId);
      }
      if (overall === null || row.rowId > overall) overall = row.rowId;
    }
    this.latestAssistantRowIdOverall = overall;
  }

  private findToolRow(toolCallId: string): ToolCallRow | undefined {
    const rowId = this.toolRowIdByCallId.get(toolCallId);
    if (rowId === undefined) return undefined;
    const row = this.findRow(rowId);
    return row?.kind === "toolCall" ? row : undefined;
  }

  private findSubagentRow(agentId: string): SubagentRow | undefined {
    const rowId = this.subagentRowIdByAgentId.get(agentId);
    if (rowId === undefined) return undefined;
    const row = this.findRow(rowId);
    return row?.kind === "subagent" ? row : undefined;
  }

  private findSubagentLifecycleRow(
    agentId: string,
    payload: Record<string, unknown>,
    event: SessionEvent,
  ): SubagentRow | undefined {
    const exact = this.findSubagentRow(agentId);
    if (exact) return exact;

    const parentToolCallId = this.stringPayload(payload, "parentToolCallId");
    if (!parentToolCallId) return undefined;
    const turnId = this.turnIdOf(event);
    // 晚订阅 hydration 无法从后台 Agent 的文本 tool output 恢复真实 agentId，
    // 会先用 toolCallId 合成一条 SubagentRow。后到的 live lifecycle 携带真实 agentId，
    // 旧逻辑因此追加第二行，UI 又会让无 childSessionId 的合成行抢占配对。父 tool call
    // 在同一 turn 内是稳定唯一身份，这里将真实事件归并回合成行并补齐 childSessionId。
    return this.snapshot.rows.window.find(
      (row): row is SubagentRow =>
        row.kind === "subagent" &&
        row.turnId === turnId &&
        row.parentToolCallId === parentToolCallId,
    );
  }

  private subagentAgentId(payload: Record<string, unknown>, event: SessionEvent): string {
    return (
      this.stringPayload(payload, "agentId") ??
      this.stringPayload(payload, "childSessionId") ??
      this.stringPayload(payload, "parentToolCallId") ??
      `subagent-${event.sequenceNumber}`
    );
  }

  private stringPayload(payload: Record<string, unknown>, key: string): string | undefined {
    const value = payload[key];
    return typeof value === "string" && value.length > 0 ? value : undefined;
  }

  private mapSubagentStatus(status: string | undefined): SubagentRow["status"] {
    switch (status) {
      case "completed":
      case "success":
        return "success";
      case "cancelled":
      case "stopped":
        return "cancelled";
      default:
        return "failed";
    }
  }
}

function isAskUserQuestionToolName(value: string | undefined): boolean {
  return value === "AskUserQuestion";
}

/**
 * 把 core 的 tool display 收窄成 v4 协议能承载的那几种 kind。
 *
 * 这份白名单原先在每个投影点各写一份内联判断，引入
 * create_workflow display 时漏改了其中一份，实时投影把图整个丢掉、而 hydration 路径没过滤，
 * 于是桌面端只有重载之后才看得到。收成一个谓词后，所有投影点共用同一份名单。
 */
function toProtocolToolCallDisplay(
  display: ToolResultDisplayPayload | undefined,
): ToolCallDisplay | undefined {
  if (!display) return undefined;
  switch (display.kind) {
    case "node_repl_images":
    case "task_output":
    case "respond_to_coordinator":
    case "mcp_tool":
    case "create_workflow":
    // 观察类工作流工具的五个 display kind——shared 侧 toolCallDisplaySchema 已同步加
    // 成员，这里放行后 UI 才能在 row.display 上拿到结构化载荷。
    case "get_workflow_run":
    case "list_workflow_runs":
    case "eval_workflow_snippet":
    case "saved_workflow_list":
    case "list_models":
    // ResumeWorkflowRun 的恢复卡。
    case "resume_workflow_run":
    // 会话存档三工具的结果卡（specs：session-history-tools「聊天工具卡」）。
    case "history_list":
    case "history_search":
    case "history_read":
    // 沙盒计算卡（specs：sandbox-system-tool「聊天工具卡」）。
    case "sandbox":
      return display;
    default:
      return undefined;
  }
}

function stringifyToolInput(input: unknown): string {
  try {
    return JSON.stringify(input ?? {}) ?? "{}";
  } catch {
    return "{}";
  }
}

function isExitPlanModeToolName(value: string | undefined): boolean {
  return value === "ExitPlanMode";
}

function createExitPlanModeApprovalQuestion(reason: string): UserInputQuestionPayload {
  return {
    question: reason,
    header: "Plan",
    options: [
      {
        value: "approve",
        label: "Approve",
        description: "Exit plan mode and start implementation.",
      },
    ],
  };
}

function readAskUserQuestionPayloadQuestions(input: unknown): UserInputQuestionPayload[] {
  const rawQuestions = readRawAskUserQuestions(input);
  return rawQuestions
    .map(normalizeAskUserQuestionPayloadQuestion)
    .filter((question): question is UserInputQuestionPayload => question !== null);
}

function readRawAskUserQuestions(input: unknown): unknown[] {
  if (!isPlainRecord(input)) {
    return [];
  }
  if (Array.isArray(input.questions)) {
    return input.questions;
  }
  return typeof input.question === "string" && Array.isArray(input.options) ? [input] : [];
}

function normalizeAskUserQuestionPayloadQuestion(value: unknown): UserInputQuestionPayload | null {
  if (!isPlainRecord(value)) {
    return null;
  }
  const question = nonEmptyString(value.question);
  const header = nonEmptyString(value.header) ?? question;
  const rawOptions = Array.isArray(value.options) ? value.options : [];
  const options = rawOptions
    .map(normalizeAskUserQuestionPayloadOption)
    .filter((option): option is UserInputQuestionPayload["options"][number] => option !== null);
  if (!question || !header || options.length === 0) {
    return null;
  }
  return {
    question,
    header,
    options,
    ...(value.multiSelect === true ? { multiSelect: true } : {}),
  };
}

function normalizeAskUserQuestionPayloadOption(
  value: unknown,
): UserInputQuestionPayload["options"][number] | null {
  if (!isPlainRecord(value)) {
    return null;
  }
  const label = nonEmptyString(value.label) ?? nonEmptyString(value.value);
  const optionValue = nonEmptyString(value.value) ?? label;
  if (!label || !optionValue) {
    return null;
  }
  return {
    value: optionValue,
    label,
    ...(typeof value.description === "string" ? { description: value.description } : {}),
    ...(typeof value.preview === "string" ? { preview: value.preview } : {}),
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
