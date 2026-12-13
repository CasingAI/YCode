import type { RuntimeInputPresentation } from "./runtime-input-presentation.js";
import type { PlanExecuteMode } from "@zcode/shared";
// ============================================================
// Session Ports - Core interfaces for session management
// ============================================================

import type { ErrorAttribution, SessionEvent } from "../events/session.events.js";
import type {
  InteractionRequestOrigin,
  MessageId,
  QueryId,
  SessionId,
  TurnId,
  TraceId,
} from "./shared.js";
import type { TraceContext } from "../tracing/tracer.js";
import type { CompactProjectionInfo } from "../compact/index.js";
import type { CheckpointProjectionInfo, RewindProjectionInfo } from "../rewind/index.js";
import type {
  StreamRecoveryAnchorProjectionInfo,
  StreamingToolLedgerProjectionInfo,
} from "../events/stream-recovery.events.js";
import type { SessionGoal } from "../tools/target.js";
import type { GoalCompletionVerificationOutput } from "../tools/target.js";
import type { PermissionOptionsPolicy, PermissionUpdate } from "./permission.port.js";
import type { ToolResultDisplayPayload } from "../tools/tool-result-metadata.js";
import type { ModelGroupIntent, ModelSelection } from "../model/model.js";

// -----------------------------------------------
// Collaboration Mode and Risk Level
// -----------------------------------------------

/** 权限轴是单值四档：计划 / 只读 / 完全访问 / Team 团队档（权限同完全访问，差异在提示词层）。 */
export type CollaborationMode = "plan" | "readonly" | "yolo" | "team";
export type SessionStatus = "idle" | "running" | "waiting" | "paused" | "completed" | "error";
export type RiskLevel = "low" | "medium" | "high" | "critical";
export type InputDelivery = "auto" | "start_turn" | "steer_active_turn";
export type TurnSteerRejectReason =
  | "no_active_turn"
  | "expected_turn_mismatch"
  | "turn_not_steerable"
  | "empty_input"
  | "input_too_large";

/**
 * sendQueuedNow 预留/推进准入结果（reservePendingInputById / markPendingInputPromoting）。
 * 旧 boolean 返回把「权限挂起 / 已被占用 / 投影缺目标」压缩成同一个 false，bootstrap
 * 只能统一误报 already reserved 并暂停队列；可判别结果让上层按真实原因给出独立
 * reasonCode 与 UI 反馈（docs/specs/queue-item-command-admission.md）。
 */
export type PendingInputReservationOutcome =
  | { kind: "granted" }
  | {
      kind: "rejected";
      /**
       * permissionPending=完全访问授权挂起；alreadyReserved=已被其他预留占用；
       * targetNotFound=投影查不到目标轮次（排队项事件丢失或已消费）；
       * ownerChanged=预留归属已变化（仅 markPromoting：并发释放/接管）。
       */
      reason: "permissionPending" | "alreadyReserved" | "targetNotFound" | "ownerChanged";
    };

// -----------------------------------------------
// Session Event Store Port
// -----------------------------------------------

/** 内存 event store 的驻留规模；只用于本地内存诊断日志。 */
export interface SessionEventStoreStats {
  sessions: number;
  events: number;
  /** 按 turn 窗口策略已淘汰的瞬态事件累计数；unbounded 模式恒为 0。 */
  evictedEvents?: number;
  /** 当前仍驻留的瞬态事件数（进行中 turn + 一个滞后 turn）。 */
  retainedTransient?: number;
}

export interface SessionEventStorePort {
  append(event: SessionEvent): Promise<SessionEvent>;
  getEvents(sessionId: SessionId): Promise<SessionEvent[]>;
  getEventsAfter(sessionId: SessionId, sequenceNumber: number): Promise<SessionEvent[]>;
  getLatestSequenceNumber(sessionId: SessionId): Promise<number>;
  deleteSession(sessionId: SessionId): Promise<void>;
  /**
   * 按类型窄读（清单 E3/E4/E5）：只返回匹配类型的事件，稳定序（append 序）返回。
   * 源端过滤，不把整会话事件数组拷贝给调用方再过滤。可选方法：宿主未实现时
   * 调用方显式报错 fail-closed，不得回退全量 getEvents 后过滤。
   */
  eventsByType?(input: {
    sessionID: SessionId;
    types: readonly SessionEvent["type"][];
  }): Promise<SessionEvent[]>;
  /**
   * 按 append 序位分页窄读（清单 E1/E5）：跳过已扫描的 afterAppendedCount 条
   * 类型匹配事件，返回紧随其后的一页，单页条数不超过 limit（limit <= 0 返回空页）。
   * 游标是已扫描匹配条数而非 sequenceNumber：append 允许调用方预分配序号
   * （可低于水位、可重复），seq 不是 append 全序，用 seq 作页间游标会重扫
   * 或漏扫；计数游标与 append 顺序一一对应，分页拼接恒等于过滤全序。
   * 源端分页，返回数组长度有界。可选方法，缺席语义同 eventsByType。
   */
  eventsPage?(input: {
    sessionID: SessionId;
    afterAppendedCount?: number;
    types?: readonly SessionEvent["type"][];
    limit: number;
  }): Promise<SessionEvent[]>;
  /**
   * append 数组的当前位置事实：驻留数 + 累计淘汰数（append 序位游标的权威水位）。
   * 增量投影用 appendedCount 计数游标按位分页；瞬态事件淘汰会缩短数组，使淘汰前
   * 的游标越界——越界后 eventsPage 返回空页，空页不等于「无新事件」。且淘汰数与
   * 追加数相等（等长替换）时驻留数恢复游标值，仅凭驻留数无法识别淘汰发生过。
   * 调用方以 evictedTotal > 缓存记录值 或 residentCount < cachedCursor 检测淘汰，
   * 任一命中即整段回退全量重折叠。两个值必须单次读取同源返回，不可分次查询拼接。
   * 可选方法：缺席语义为调用方维持现状（不淘汰的 store 游标不会越界，无需钳点）。
   */
  appendPositionFacts?(input: {
    sessionID: SessionId;
  }): Promise<{ residentCount: number; evictedTotal: number }>;
  /**
   * 自尾向前取最近匹配事件（清单 E4）：按类型过滤后返回最后一条，无匹配返回 null。
   * 只需终态/权限单条判定的调用点用此能力，避免全量读取。
   */
  latestEventOfTypes?(input: {
    sessionID: SessionId;
    types: readonly SessionEvent["type"][];
  }): Promise<SessionEvent | null>;
  /**
   * 按事件 id 点查（清单 E4）：权限授予与终态提交的「是否已落库」判定专用，
   * 命中返回该事件、未命中返回 null，不读取整会话事件数组。
   * 可选方法，缺席语义同 eventsByType。
   */
  findEventById?(input: { sessionID: SessionId; eventID: string }): Promise<SessionEvent | null>;
  /** 同步、O(sessions) 的只读统计；持久化实现可不提供。 */
  getStats?(): SessionEventStoreStats;
  /**
   * 低频 tick 触发的瞬态事件时间兜底淘汰；
   * 返回淘汰条数。持久化实现可不提供。
   */
  pruneTransientEvents?(nowMs?: number): number;
}

// -----------------------------------------------
// Live Session Event Sink Port
// -----------------------------------------------

export interface SessionEventSink {
  onSessionEvent(event: SessionEvent): void | Promise<void>;
}

// -----------------------------------------------
// Session Projection Port
// -----------------------------------------------

export interface SessionProjection {
  id: SessionId;
  createdAt: Date;
  updatedAt: Date;
  mode: CollaborationMode;
  /** 计划卡执行目标：仅 mode === "plan" 时存在；additive，旧投影缺席时按 yolo 读。 */
  planExecuteMode?: PlanExecuteMode;
  /** mode 的派生投影，只为兼容旧事件 payload 保留；不得独立设置。 */
  planEnabled?: boolean;
  readOnlyEnabled?: boolean;
  status: SessionStatus;
  turnCount: number;
  totalTokenCount: number;
  contextUsed: number;
  contextWindow: number;
  pendingPermissions: PendingPermission[];
  pendingSteerInputs: PendingSteerInputInfo[];
  activeToolCalls: ActiveToolCall[];
  streamingToolLedger: StreamingToolLedgerProjectionInfo[];
  backgroundTasks: BackgroundTaskInfo[];
  currentTurnId?: TurnId;
  lastError?: ErrorInfo;
  lastCompact?: CompactProjectionInfo;
  lastCheckpoint?: CheckpointProjectionInfo;
  lastStreamRecoveryAnchor?: StreamRecoveryAnchorProjectionInfo;
  lastRewind?: RewindProjectionInfo;
  target?: SessionGoal | null;
  targetCompletionVerifications: GoalCompletionVerificationOutput[];
  targetCompletionVerificationTimeline: TargetCompletionVerificationProjectionInfo[];
}

export interface TargetCompletionVerificationProjectionInfo {
  targetId: string;
  status: "started" | "completed" | "failed_closed" | "cancelled";
  verificationId: string;
  verification?: GoalCompletionVerificationOutput;
  goalIteration?: number;
  anchorAssistantMessageId?: MessageId;
  anchorTurnId?: TurnId;
  startedAt?: Date;
  updatedAt: Date;
}

export interface PendingPermission {
  requestId?: string;
  toolCallId: string;
  toolName: string;
  reason?: string;
  riskLevel: RiskLevel;
  input?: unknown;
  suggestedPermissionUpdates?: PermissionUpdate[];
  origin?: InteractionRequestOrigin;
  /** 请求事件携带的 ask 预览；冷恢复重建的会话弹窗仍需带图，所以必须进 projection 状态。 */
  display?: ToolResultDisplayPayload;
  optionsPolicy?: PermissionOptionsPolicy;
  requestedAt: Date;
}

export interface PendingSteerInputInfo {
  pendingInputId: string;
  input: string;
  inputPreview: string;
  inputSize: number;
  commandKind?: TurnSteerCommandKind;
  source?: TurnSteerSource;
  inputPresentation?: RuntimeInputPresentation;
  /** 当前排队输入附带的工具隐藏列表；automation busy 入队必须在消费时继续生效。 */
  toolDisallowlist?: readonly string[];
  queuedAt: Date;
  targetTurnId: TurnId;
  traceId: TraceId;
  intent?: TurnInputIntentMetadata;
}

export interface ActiveToolCall {
  toolCallId: string;
  toolName: string;
  status: ToolCallStatus;
  startedAt?: Date;
}

export type ToolCallStatus = "pending" | "running" | "completed" | "failed" | "denied";

export type BackgroundTaskInfoStatus =
  | "running"
  | "completed"
  | "failed"
  | "timed_out"
  | "cancelled"
  | "spawn_error"
  | "lost";

export interface BackgroundTaskInfo {
  taskId: string;
  toolCallId?: string;
  toolName?: string;
  taskKind?: "bash" | "subagent" | "workflow";
  childSessionId?: string;
  blocked?: boolean;
  blockedReason?: string;
  cancellable?: boolean;
  cancelRequestedAt?: Date;
  command?: string;
  description?: string;
  status: BackgroundTaskInfoStatus;
  pid?: number;
  startedAt?: Date;
  completedAt?: Date;
  outputPath?: string;
  stderrPersistedOutputPath?: string;
  stdoutPersistedOutputPath?: string;
  outputBytes?: number;
  outputTruncated?: boolean;
  outputTail?: string;
  stderrBytes?: number;
  stderrTail?: string;
  stdoutBytes?: number;
  stdoutTail?: string;
  terminalId?: string;
}

export interface BackgroundTaskCancelResult {
  cancelled: boolean;
  reason?: string;
  snapshot?: BackgroundTaskInfo;
  status: BackgroundTaskInfoStatus;
  taskId: string;
}

export interface ErrorInfo {
  attribution?: ErrorAttribution;
  code?: string;
  detail?: string;
  type: string;
  message: string;
}

// -----------------------------------------------
// Event Reducer Port
// -----------------------------------------------

export interface EventReducerPort {
  reduce(events: SessionEvent[]): SessionProjection;
  apply(projection: SessionProjection, event: SessionEvent): SessionProjection;
}

// -----------------------------------------------
// Session Manager Port
// -----------------------------------------------

export interface SessionManagerPort {
  createSession(config: SessionConfig): Promise<Session>;
  resumeSession(sessionId: SessionId): Promise<Session>;
  forkSession(sessionId: SessionId, forkPoint?: number): Promise<Session>;
  getSession(sessionId: SessionId): Promise<Session | null>;
  listSessions(): Promise<SessionSummary[]>;
}

export interface SessionConfig {
  mode?: CollaborationMode;
  contextWindow?: number;
  traceId?: TraceId;
}

export interface Session {
  id: SessionId;
  config: SessionConfig;
  eventStore: SessionEventStorePort;
  projection: SessionProjection;
  eventReducer: EventReducerPort;
}

export interface TurnSteerInput {
  input: string;
  inputId?: string;
  queryId?: QueryId;
  expectedTurnId?: TurnId;
  commandKind?: TurnSteerCommandKind;
  source?: TurnSteerSource;
  inputPresentation?: RuntimeInputPresentation;
  delivery?: TurnSteerDeliveryMode;
  intent?: TurnInputIntentMetadata;
  attachments?: PendingTurnAttachment[];
  pendingInputId?: string;
  traceContext?: TraceContext;
  /** 当前输入消费时不向 provider 暴露的工具名。 */
  toolDisallowlist?: readonly string[];
  /**
   * 本条输入是被正式接纳的真实人工新消息；只有这种输入能解除无人值守锁。
   * 带 automationId/offPeakTaskId 归因的输入即使置 true 也不解锁。
   */
  unlocksUnattendedModeSwitch?: boolean;
  /** 仅用于无人值守锁的归因判断；turn 自身归因仍由 ExecuteTurnOptions 持有。 */
  automationId?: string;
  offPeakTaskId?: string;
}

export type TurnSteerCommandKind = "sendText" | "sendGoalCommand" | "compact";
export type TurnSteerSource = "plan_approval_feedback" | "workflow_refine_feedback";

/**
 * 输入投递语义：
 * - "queue"：排队的未来意图，消费时切新 product turn（每条一轮，自己的回复/工时/edit 范围）；
 * - "guide"：对进行中工作的补充引导，内联在当前轮，不切轮。
 * runtime 注入机制两者相同（boundary 注入），差异只在产品呈现与账本语义。
 */
export type TurnSteerDeliveryMode = "guide" | "queue";

/** 协议无关的输入 intent metadata；bootstrap v4 在事件边界组装为 ConversationInputIntent。 */
export interface TurnInputIntentMetadata {
  planEnabled?: boolean;
  /** 叠加在 mode 之上的只读位；与 planEnabled 同为提交时冻结的执行意图。 */
  readOnlyEnabled?: boolean;
  sourceCommandId: string;
  queueItemId: string;
  clientId: string;
  kind: TurnSteerCommandKind;
  /** transcript hydration 贯穿完整 ConversationInputIntent 的 canonical command text。 */
  text?: string;
  /** Admission 时固定；Queue/Guide 后续不得重新读取 Composer 或 Session 最新选择。 */
  modelSelection?: ModelSelection;
  /**
   * 模型组意图（docs/specs/model-group.md）：配置意图层的组身份，与 modelSelection
   * 互斥并存于不同事实层——modelSelection 是钉死后的实际模型，本项是组 ID + 名快照。
   * 随 intent 跨队列提升与冷恢复存活；缺它则编辑卡查不回该轮当年的组身份。
   */
  modelGroupIntent?: ModelGroupIntent;
  /**
   * 「仅本轮」执行声明：发送端按插入锁定的命令绑定着色判定，随 intent 跨队列提升
   * 原样存活；执行侧不得根据当前配置重新推导（docs/specs/command-model-binding.md）。
   */
  modelExecution?: { selectionScope: "execution" };
  /** 与本次用户 Submission 一起固定的协作模式。 */
  mode?: CollaborationMode;
  admissionSeq: number;
  admittedAt: number;
  requestedDelivery: "auto" | "startNow" | "queue" | "guide";
  admittedDelivery: "startNow" | "queue" | "guide";
  queuePosition?: number;
  fallbackReasonCode?: string;
  attachmentRefs?: Array<{
    ref: string;
    fileName: string;
    mime: string;
    bytes: number;
    previewRef?: string;
  }>;
  sharedContextRefs?: Array<{
    kind: "shared_context_import";
    context_id: string;
  }>;
  /** edit/retry 重建的新 command 对原始 canonical input cause 的稳定追溯。 */
  provenance?: {
    sourceCommandId: string;
    queueItemId?: string;
    clientId?: string;
  };
}

/** queue 内保留尚未 resolve 的附件描述；消费时与普通 turn 使用同一 resolver。 */
export interface PendingTurnAttachment {
  type: "file" | "image" | "video" | "pdf" | "url";
  path?: string;
  content?: string;
  sourceKind?: "clipboard-text";
  filename?: string;
  mimeType?: string;
  sizeBytes?: number;
}

export interface PendingTurnInput {
  id: string;
  input: string;
  queuedAt: Date;
  traceId: TraceId;
  queryId?: QueryId;
  commandKind?: TurnSteerCommandKind;
  source?: TurnSteerSource;
  inputPresentation?: RuntimeInputPresentation;
  delivery?: TurnSteerDeliveryMode;
  intent?: TurnInputIntentMetadata;
  attachments?: PendingTurnAttachment[];
  /** 当前 pending input drain 后不向 provider 暴露的工具名。 */
  toolDisallowlist?: readonly string[];
  turnId: TurnId;
}

export type TurnSteerResult =
  | {
      kind: "queued";
      pendingInputId: string;
      queueLength: number;
      turnId: TurnId;
    }
  | {
      activeTurnId?: TurnId;
      kind: "rejected";
      reason: TurnSteerRejectReason;
    };

export interface SessionSummary {
  id: SessionId;
  createdAt: Date;
  updatedAt: Date;
  mode: CollaborationMode;
  status: SessionStatus;
  turnCount: number;
}
