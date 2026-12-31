// Session Store Port：为会话输入、消息和投影提供稳定的存储边界。
// ============================================================

import type {
  MessageId,
  PartId,
  ProjectId,
  SessionId,
  ToolCallId,
  TraceId,
  TurnId,
  WorkspaceId,
} from "./shared.js";
import type {
  CompactBoundaryPayload,
  CompactPhase,
  CompactReason,
  CompactTimelineDisplay,
  CompactTimelineStatus,
  CompactTrigger,
} from "../compact/index.js";
import type {
  ModelId,
  ModelProviderId,
  ModelSelection,
  ModelToolSideEffectScope,
} from "../model/index.js";
import type { TodoItem } from "../tools/todo.js";
import type { SessionGoal, GoalStatus } from "../tools/target.js";
import type {
  IsolatedHistoryJob,
  IsolatedHistoryJobOptions,
  IsolatedHistoryJobResult,
} from "../tools/history-isolated-job.js";
import type { PermissionRuleset } from "./permission.port.js";
import type { CollaborationMode } from "./session.port.js";
import type { EnvInfo } from "./context-source.port.js";

export const SESSION_TASK_TYPES = [
  "interactive",
  "fork",
  "selection_side_chat",
  "workflow_parent",
  "workflow_child",
  "subagent_child",
  "nested_workflow_child",
  // 命令中心一次性 AI 历史搜索的隐藏宿主（docs/specs/command-center-ai-history-search.md）：
  // 不进侧栏任务列表，HistoryList/Search 默认隐藏，回合结束即删除。
  "ai_history_search",
] as const;
export type SessionTaskType = (typeof SESSION_TASK_TYPES)[number];

export const SESSION_TITLE_SOURCES = ["default", "first_input", "generated", "custom"] as const;
export type SessionTitleSource = (typeof SESSION_TITLE_SOURCES)[number];

export const MESSAGE_VISIBILITIES = ["user-visible", "model-only"] as const;
export type MessageVisibility = (typeof MESSAGE_VISIBILITIES)[number];

export const SYNTHETIC_USER_MESSAGE_SOURCES = [
  "background_task",
  "fork",
  "goal_state_change",
  "goal-continuation",
  "plugin_reference",
  "rewind",
  "selection_side_chat",
  "subagent",
  "subagent_message",
  "todo_reminder",
  // 中枢直接启动已保存工作流时落的那条 user 消息的来源。
  // 它虽是 synthetic（GUI 用元数据画启动卡而非显示文本），语义上却是用户真实动作：
  // origin=real_user、kind=user_prompt，与其余「运行时注入的提醒」类来源不同档。
  "workflow_launch",
  "shared_context",
] as const;
export type SyntheticUserMessageSource = (typeof SYNTHETIC_USER_MESSAGE_SOURCES)[number];

export type MessageSemanticsOrigin =
  | "real_user"
  | "agent_runtime"
  | "system"
  | "migration"
  | "import";

export type MessageSemanticsKind =
  | "user_prompt"
  | "slash_command"
  | "system_reminder"
  | "background_notification"
  | "subagent_notification"
  | "todo_reminder"
  | "rewind_notice"
  | "fork_notice"
  | "timeline_event"
  | "compact_summary"
  | "shared_context"
  | "assistant_response";

export interface MessageSemantics {
  origin: MessageSemanticsOrigin;
  kind: MessageSemanticsKind;
  source?: string;
  commandName?: string;
  uiVisibility: "visible" | "hidden" | "debug";
  providerVisibility: "visible" | "hidden";
  transcriptVisibility: "visible" | "hidden";
}

// v4 投影锚点词表（userInput.origin）。
// 与 MessageSemanticsOrigin 并存不互替：semantics.origin 是旧读侧语义，
// anchor.origin 是新协议 row 派生依据；老值由读侧只读映射。
export const MESSAGE_ANCHOR_ORIGINS = [
  "realUser",
  "backgroundResult",
  "goalContinuation",
  "mailbox",
  "synthetic",
] as const;
export type MessageAnchorOrigin = (typeof MESSAGE_ANCHOR_ORIGINS)[number];

/**
 * stable fork 的 fork 点 goal 事实。undefined 只表示旧数据；新数据必须显式写 none
 * 或完整快照，避免 fork 时读取 parent 当前 goal 冒充历史状态。
 */
export type StableForkGoalBoundaryMetadata =
  | { kind: "none" }
  | {
      kind: "snapshot";
      target: SessionGoal;
      verificationEntryIds: string[];
    };

/**
 * v4 transcript 锚点（清单）：全部 optional，
 * 走 message JSON blob 的 additive 演进，历史数据留空、读侧宽容降级。
 * sourceCommandId 是命令幂等的 transcript 兜底查重键，
 * 由 v4 command inbox 铺路后写入（接线）。
 */
export interface MessageProjectionAnchor {
  turnId?: TurnId;
  origin?: MessageAnchorOrigin;
  sourceCommandId?: string;
  /** 最终 assistant 固化当前 query 的历史轮次，供 cold hydration 精确恢复。 */
  historyRoundCount?: number;
  /** 新数据的 stable fork 固定边界；历史消息缺省，由唯一 resolver 无歧义时惰性补写。 */
  productTurnId?: string;
  orderedMessageIds?: MessageId[];
  boundaryMessageId?: MessageId;
  goalBoundary?: StableForkGoalBoundaryMetadata;
}

export interface SessionInfo {
  id: SessionId;
  projectID: ProjectId;
  workspaceID?: WorkspaceId;
  parentID?: SessionId;
  traceID?: TraceId;
  taskType: SessionTaskType;
  slug: string;
  directory: string;
  path?: string;
  title: string;
  titleSource?: SessionTitleSource;
  titleMessageID?: MessageId;
  version: string;
  shareURL?: string;
  summaryAdditions?: number;
  summaryDeletions?: number;
  summaryFiles?: number;
  summaryDiffs?: FileDiff[];
  revert?: SessionRevert;
  permission?: PermissionRuleset;
  /**
   * 最后一轮是否有默认展示的有效计划卡（列表描边提示）。undefined = 未落盘的旧会话，
   * 不是 false。真值由 v4 sessions-index 实时投影派生，这里只存冷启动种子可读的提示。
   */
  lastTurnHasPlanCard?: boolean;
  /**
   * 侧栏时间线专用活动时间。只由已确认的用户输入接收或用户可见整轮成功完成推进；
   * 不得从通用 time.updated 重新推导，也不得用于驻留或未读水位。
   */
  timelineActivityAt?: number;
  time: {
    created: number;
    updated: number;
    titleUpdated?: number;
    compacting?: number;
    archived?: number;
  };
}

export interface CreateSessionInput {
  id: SessionId;
  projectID: ProjectId;
  workspaceID?: WorkspaceId;
  parentID?: SessionId;
  traceID?: TraceId;
  taskType?: SessionTaskType;
  slug: string;
  directory: string;
  path?: string;
  title: string;
  titleSource?: SessionTitleSource;
  titleMessageID?: MessageId;
  version: string;
  shareURL?: string;
  permission?: PermissionRuleset;
  timelineActivityAt?: number;
  time?: {
    created?: number;
    updated?: number;
  };
}

/** V4 stable fork resolver 固定的目标 product turn segment。 */
export interface StableForkTargetMetadata {
  productTurnId: string;
  transcriptTurnId: string;
  orderedMessageIds: string[];
  boundaryMessageId: string;
}

/** 与 child session 同事务落盘的命令幂等事实。 */
export interface ForkChildSessionMetadata {
  parentSessionId: string;
  sourceCommandId: string;
  forkTarget: StableForkTargetMetadata;
}

export type ForkCommandResult =
  | { type: "forkAssistant"; sessionId: string }
  | { type: "createSelectionSideSession"; sessionId: string }
  | { type: "editUserQuery"; disposition: "fork"; sessionId: string };

/**
 * conversation fork 的唯一原子提交载荷。core 在内存完成 remap；adapter 不参与业务裁决，
 * 只保证 child/copy/goal/entries/input/parent command fact 全有或全无。
 */
export interface SubagentForkCopy {
  sourceAgentId: string;
  sourceChildSessionId: string;
  sourceParentSessionId: string;
  agentId: string;
  child: CreateSessionInput;
  profile: Record<string, unknown>;
  agentType: string;
  parentToolCallId: string;
  checkpointId: string;
  boundaryMessageId: string;
  /** 完整、不可变的 message/part 快照载荷，已完成分支身份重映射。 */
  history: MessageWithParts[];
  entries: SessionEntryInfo[];
  aliases?: string[];
  children?: SubagentForkCopy[];
  sourceCheckpointId?: string;
}

export interface ForkCommitBundle {
  child: CreateSessionInput;
  /**
   * 主分支已克隆消息：完整数组（兼容旧调用方）与异步消息源二选一。
   * 超大会话走 `messagesSource` 逐条产出，存储层边拉边分批暂存，
   * 调用方不得先组装完整前缀数组（清单 #18）。
   */
  messages?: MessageWithParts[];
  messagesSource?: AsyncIterable<MessageWithParts>;
  entries: SessionEntryInfo[];
  /** 存储复制来源（目标 ID -> 父记录 ID）；只保留旧磁盘快照，不参与模型选择。 */
  copySources?: { messages: Record<string, string>; parts: Record<string, string> };
  goal?: { source: SessionGoal; status: GoalStatus };
  initialInput?: {
    id: string;
    sessionID: SessionId;
    kind: string;
    delivery: SessionInputDelivery;
    payload: { text: string; [key: string]: unknown };
  };
  /** 已验证的不可变 child 检查点及其独立物理身份，随父 Fork bundle 原子写入。 */
  subagentForks?: SubagentForkCopy[];
  commandFact: {
    parentSessionId: string;
    sourceCommandId: string;
    ack: {
      commandId: string;
      status: "accepted";
      revisionAtDecision: number;
      result: ForkCommandResult;
    };
    metadata: Record<string, unknown>;
  };
}

export interface UpdateSessionInput {
  id: SessionId;
  directory?: string;
  path?: string | null;
  timeUpdated?: number;
  title?: string;
  titleSource?: SessionTitleSource;
  titleMessageID?: MessageId | null;
  expectedTitleSources?: readonly SessionTitleSource[];
  shareURL?: string | null;
  summary?: {
    additions?: number;
    deletions?: number;
    files?: number;
    diffs?: FileDiff[];
  } | null;
  revert?: SessionRevert | null;
  permission?: PermissionRuleset | null;
  timeCompacting?: number | null;
  timeArchived?: number | null;
}

export interface FileDiff {
  path: string;
  additions: number;
  deletions: number;
  oldPath?: string;
  newPath?: string;
}

export interface SessionRevert {
  messageID: MessageId;
  partID?: PartId;
  snapshot?: string;
  diff?: string;
  kind?: "conversation_rewind";
  scope?: "conversation" | "workspace" | "both";
  targetMessageID?: MessageId;
  createdMessageID?: MessageId;
  keptMessageIDs?: MessageId[];
  /**
   * append-only conversation branch 的 cut 游标：本次 rewind 提交前最后一条持久消息。
   * active branch = keptMessageIDs + 该消息之后新追加的消息。旧 createdMessageID 仅用于兼容。
   */
  branchCutAfterMessageID?: MessageId;
  /** 每次 destructive conversation rewind 单调递增，用于隔离旧分支异步结果。 */
  branchGeneration?: number;
}

export interface ListSessionsInput {
  projectID?: ProjectId;
  /** undefined = 不按 identity 过滤；null = 仅本地/legacy 空 identity；字符串 = 精确 workspace identity。 */
  workspaceID?: WorkspaceId | null;
  directory?: string;
  path?: string;
  roots?: boolean;
  taskTypes?: SessionTaskType[];
  includeArchived?: boolean;
  limit?: number;
  /** SQL 级 `time_updated >= ?` 下界（unix ms）。History 时间窗的第一层过滤；JS 侧保留等值断言。 */
  updatedSince?: number;
}

export interface ClaimLegacySessionWorkspaceInput {
  sessionIDs: SessionId[];
  directory: string;
  workspaceID: WorkspaceId;
}

export interface RepairLegacyRemoteSessionWorkspaceInput {
  sessionID: SessionId;
  projectID: ProjectId;
  legacyWorkspaceDirectory: string;
  workspaceID: WorkspaceId;
  workspacePath: string;
}

export interface RepairRemoteSessionPathsInput {
  sessionID: SessionId;
  workspaceID: WorkspaceId;
  expectedDirectory: string;
  expectedPath: string | null;
  directory: string;
  path: string | null;
  timeUpdated: number;
}

export type OutputFormat =
  | { type: "text" }
  | { type: "json_schema"; schema: Record<string, unknown>; retryCount?: number };

export interface MessageSummary {
  title?: string;
  body?: string;
  diffs: FileDiff[];
}

export interface MessageContextSnapshot {
  envInfo?: EnvInfo;
}

export interface UserMessageInfo {
  id: MessageId;
  sessionID: SessionId;
  role: "user";
  time: {
    created: number;
  };
  format?: OutputFormat;
  summary?: MessageSummary;
  agent: string;
  /** 未绑定会话的合成消息、缺少模型信息的旧消息不伪造请求来源。 */
  modelSelection?: ModelSelection;
  system?: string;
  tools?: Record<string, boolean>;
  contextSnapshot?: MessageContextSnapshot;
  synthetic?: boolean;
  source?: SyntheticUserMessageSource;
  visibility?: MessageVisibility;
  semantics?: MessageSemantics;
  anchor?: MessageProjectionAnchor;
  metadata?: Record<string, unknown>;
}

export interface AssistantErrorInfo {
  name: string;
  data?: Record<string, unknown>;
}

export interface TokenUsageInfo {
  total?: number;
  input: number;
  output: number;
  reasoning: number;
  cache: {
    read: number;
    write: number;
  };
}

export interface AssistantMessageInfo {
  id: MessageId;
  sessionID: SessionId;
  role: "assistant";
  time: {
    created: number;
    completed?: number;
  };
  error?: AssistantErrorInfo;
  parentID: MessageId;
  /** 真正模型输出应携带来源；历史恢复的合成时间线允许没有执行模型。 */
  modelId?: ModelId;
  providerId?: ModelProviderId;
  mode: string;
  /** 当前输出对应的 Plan 状态；旧记录缺失时按旧 mode 解释，不回填历史。 */
  planEnabled?: boolean;
  agent: string;
  path: {
    cwd: string;
    root: string;
  };
  summary?: boolean;
  cost: number;
  tokens: TokenUsageInfo;
  structured?: unknown;
  reasoningLevel?: string;
  finish?: string;
  semantics?: MessageSemantics;
  anchor?: MessageProjectionAnchor;
  /** 附加领域语义（fork copy 的 forkOrigin provenance 等）。 */
  metadata?: Record<string, unknown>;
}

export type MessageInfo = UserMessageInfo | AssistantMessageInfo;

export interface TextPart {
  id: PartId;
  sessionID: SessionId;
  messageID: MessageId;
  type: "text";
  text: string;
  synthetic?: boolean;
  ignored?: boolean;
  time?: {
    start: number;
    end?: number;
  };
  metadata?: Record<string, unknown>;
}

export interface ReasoningPart {
  id: PartId;
  sessionID: SessionId;
  messageID: MessageId;
  type: "reasoning";
  text: string;
  metadata?: Record<string, unknown>;
  /** 明确的 Responses 阶段事实；普通 reasoning 内容/签名仍不携带该字段。 */
  responsesThinkingPhase?: {
    source: "openai-responses";
    responseId?: string;
    endReason?: "text" | "tool" | "finish" | "failed" | "cancelled" | "interrupted";
  };
  time: {
    start: number;
    end?: number;
  };
}

export type FilePartSource =
  | {
      type: "file";
      path: string;
      text: { value: string; start: number; end: number };
    }
  | {
      type: "symbol";
      path: string;
      range: unknown;
      name: string;
      kind: number;
      text: { value: string; start: number; end: number };
    }
  | {
      type: "resource";
      clientName: string;
      uri: string;
      text: { value: string; start: number; end: number };
    };

export interface AttachmentStorageMetadata {
  sizeBytes?: number;
  sha256?: string;
  image?: {
    maxDimension?: number;
    originalWidth?: number;
    originalHeight?: number;
    width?: number;
    height?: number;
    resized?: boolean;
    transformedSizeBytes?: number;
  };
  storageKind?: "inline" | "artifact" | "local_ref" | "remote_ref" | "metadata_only";
  artifactUri?: string;
  originalUrl?: string;
  recoverability?: "provider_ready" | "rebuildable" | "preview_only" | "metadata_only" | "missing";
  preview?: {
    text?: string;
    truncated?: boolean;
    originalBytes?: number;
    startLine?: number;
    totalLines?: number;
    truncatedByTokenCap?: boolean;
    partialViewNotice?: string;
  };
  errorCode?: string;
}

export interface FilePart {
  id: PartId;
  sessionID: SessionId;
  messageID: MessageId;
  type: "file";
  mime: string;
  filename?: string;
  url: string;
  source?: FilePartSource;
  metadata?: AttachmentStorageMetadata;
}

export interface AgentPart {
  id: PartId;
  sessionID: SessionId;
  messageID: MessageId;
  type: "agent";
  name: string;
  source?: {
    value: string;
    start: number;
    end: number;
  };
}

export interface CompactionPart {
  id: PartId;
  sessionID: SessionId;
  messageID: MessageId;
  type: "compaction";
  auto: boolean;
  trigger?: CompactTrigger;
  phase?: CompactPhase;
  compactReason?: CompactReason;
  overflow?: boolean;
  tail_start_id?: MessageId;
  compactBoundary?: CompactBoundaryPayload;
  operationId?: string;
  timelineStatus?: CompactTimelineStatus;
  timelineDisplay?: CompactTimelineDisplay;
  timelineText?: string;
  replace?: boolean;
  reason?: string;
  boundaryId?: string;
  summaryMessageId?: MessageId;
  preCompactTokenCount?: number;
  postCompactTokenCount?: number;
  truePostCompactTokenCount?: number;
  attempt?: number;
  maxAttempts?: number;
  time?: {
    start?: number;
    end?: number;
  };
}

export type TimelinePartDisplay = "separator" | "worklog";

export type TimelinePartStatus =
  | "started"
  | "completed"
  | "failed"
  | "interrupted"
  | "cancelled"
  | string;

export interface TimelineModelSelection extends ModelSelection {
  label?: string;
}

export interface TimelinePartBase {
  id: PartId;
  sessionID: SessionId;
  messageID: MessageId;
  type: "timeline";
  display: TimelinePartDisplay;
  status?: TimelinePartStatus;
  anchorMessageId?: MessageId;
  anchorTurnId?: TurnId;
  /** 用户命令产生的 marker 查重锚点；auto/system marker 缺省。 */
  sourceCommandId?: string;
  /**
   * fork copy 降级 provenance：anchor 指向未被复制的消息/父轮时，
   * 本地 anchor 必须清空（不得参与 child 落位），原引用降级到 origin* 仅供溯源。
   */
  originAnchorMessageId?: MessageId;
  originAnchorTurnId?: TurnId;
  time?: {
    start?: number;
    end?: number;
  };
}

export interface ContextCompactionTimelinePart extends TimelinePartBase {
  timelineType: "context_compaction";
  operationId: string;
  trigger: CompactTrigger;
  phase?: CompactPhase;
  compactReason?: CompactReason;
  boundaryId?: string;
  summaryMessageId?: MessageId;
  preCompactTokenCount?: number;
  postCompactTokenCount?: number;
  truePostCompactTokenCount?: number;
  attempt?: number;
  maxAttempts?: number;
  reason?: string;
}

export interface GoalVerificationTimelinePart extends TimelinePartBase {
  timelineType: "goal_verification";
  targetId: string;
  verificationId: string;
  goalIteration?: number;
  verification?: {
    passed: boolean;
    reason: string;
    nextAction?: string | null;
  };
}

export interface SessionForkTimelinePart extends TimelinePartBase {
  timelineType: "session_fork";
  parentSessionId: SessionId;
  targetMessageId: MessageId;
  targetCheckpointId?: string;
  restoredFileCount?: number;
}

export interface ModelChangeTimelinePart extends TimelinePartBase {
  timelineType: "model_change";
  fromModel?: TimelineModelSelection;
  /** 回滚再升级后模型配置可缺失；不能因此丢掉整条历史内容。 */
  toModel?: TimelineModelSelection & { label: string };
}

export type TimelinePart =
  | ContextCompactionTimelinePart
  | GoalVerificationTimelinePart
  | SessionForkTimelinePart
  | ModelChangeTimelinePart;

export type TimelinePartDraft = TimelinePart extends infer Part
  ? Part extends TimelinePart
    ? Omit<Part, "id" | "messageID" | "sessionID" | "type">
    : never
  : never;

export interface SubtaskPart {
  id: PartId;
  sessionID: SessionId;
  messageID: MessageId;
  type: "subtask";
  prompt: string;
  description: string;
  agent: string;
  model?: {
    providerId: ModelProviderId;
    modelId: ModelId;
  };
  command?: string;
}

export interface RetryPart {
  id: PartId;
  sessionID: SessionId;
  messageID: MessageId;
  type: "retry";
  attempt: number;
  error: AssistantErrorInfo;
  time: {
    created: number;
  };
}

export interface StepStartPart {
  id: PartId;
  sessionID: SessionId;
  messageID: MessageId;
  type: "step-start";
  snapshot?: string;
}

export interface StepFinishPart {
  id: PartId;
  sessionID: SessionId;
  messageID: MessageId;
  type: "step-finish";
  reason: string;
  snapshot?: string;
  cost: number;
  tokens: TokenUsageInfo;
}

export interface SnapshotPart {
  id: PartId;
  sessionID: SessionId;
  messageID: MessageId;
  type: "snapshot";
  snapshot: string;
}

export interface PatchPart {
  id: PartId;
  sessionID: SessionId;
  messageID: MessageId;
  type: "patch";
  hash: string;
  files: string[];
}

export interface ToolStatePending {
  status: "pending";
  input: Record<string, unknown>;
  raw: string;
}

export interface ToolStateRunning {
  status: "running";
  input: Record<string, unknown>;
  title?: string;
  metadata?: Record<string, unknown>;
  time: {
    start: number;
  };
}

export interface ToolStateCompleted {
  status: "completed";
  input: Record<string, unknown>;
  output: string;
  title: string;
  metadata: Record<string, unknown>;
  time: {
    start: number;
    end: number;
    compacted?: number;
  };
  attachments?: FilePart[];
}

export interface ToolStateError {
  status: "error";
  input: Record<string, unknown>;
  error: string;
  metadata?: Record<string, unknown>;
  time: {
    start: number;
    end: number;
  };
}

export type ToolState = ToolStatePending | ToolStateRunning | ToolStateCompleted | ToolStateError;

export interface ToolPart {
  id: PartId;
  sessionID: SessionId;
  messageID: MessageId;
  type: "tool";
  callID: string;
  /** 同一 assistant 内本地工具的声明序号；旧记录可缺失，不能用落盘顺序代替。 */
  declarationIndex?: number;
  tool: string;
  state: ToolState;
  metadata?: Record<string, unknown>;
}

export type MessagePart =
  | TextPart
  | ReasoningPart
  | FilePart
  | AgentPart
  | CompactionPart
  | TimelinePart
  | SubtaskPart
  | RetryPart
  | StepStartPart
  | StepFinishPart
  | SnapshotPart
  | PatchPart
  | ToolPart;

export interface MessageWithParts {
  info: MessageInfo;
  parts: MessagePart[];
}

/** 分享导入的单事务载荷：新 session、唯一 model-only 上下文和 provenance 全有或全无。 */
export interface SharedContextImportCommitBundle {
  session: CreateSessionInput;
  contextMessage: MessageWithParts;
  provenance: SessionEntryInfo;
}

export type SharedContextImportStatus = "pending" | "reserved" | "attached" | "discarded";

export interface SharedContextImportTransition {
  sessionID: SessionId;
  contextId: string;
  expectedStatus: SharedContextImportStatus | readonly SharedContextImportStatus[];
  status: SharedContextImportStatus;
  /** queue/input identity or accepted user message identity for audit/recovery. */
  sourceId?: string;
}

export const SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION =
  "target_completion_verification" as const;
export const SESSION_ENTRY_BASH_SHELL_SELECTION = "runtime/bash_shell_selection" as const;
export const SESSION_ENTRY_MODEL_SELECTION = "runtime/model_selection" as const;
/**
 * 会话模型组状态（docs/specs/model-group.md）：组意图（ID+名快照）与抽选种子。
 * 种子写入后本会话不再更换；Fork 原样拷贝本 entry，不得换成子会话 ID。
 * data 自包含 JSON，存储 adapter 无需特判包装。
 */
export const SESSION_ENTRY_MODEL_GROUP = "runtime/model_group" as const;
export const SESSION_ENTRY_EXECUTION_STATE = "runtime/execution_state" as const;
/**
 * 无人值守执行锁（docs/specs/automation-execution-mode.md）：自动化 turn 运行期间
 * 模型不得自行切档，只有之后真正接纳的人工新消息才能解除。runtime 是唯一 owner，
 * 落盘只为冷恢复保持；固定 id 为 `${sessionId}:runtime-unattended-execution-lock`。
 */
export const SESSION_ENTRY_UNATTENDED_EXECUTION_LOCK =
  "runtime/unattended_execution_lock" as const;
/** 会话语言（创建时快照的界面语言）；会话级事实，冷恢复据此还原 runtime config。 */
export const SESSION_ENTRY_SESSION_LANGUAGE = "runtime/session_language" as const;
export const SESSION_ENTRY_USER_INPUT_AUTO_RESOLUTION =
  "runtime/user_input_auto_resolution" as const;
export const SESSION_ENTRY_WORKSPACE_CHECKPOINT = "runtime/workspace_checkpoint" as const;
export const SESSION_ENTRY_WORKSPACE_FILE_REWIND = "runtime/workspace_file_rewind" as const;
export const SESSION_ENTRY_SUBAGENT_FORK_CHECKPOINT = "runtime/subagent_fork_checkpoint" as const;
/** Fork 谱系缓存亲和快照；保存在 child session 自身，独立于 parentID。 */
export const SESSION_ENTRY_CACHE_AFFINITY = "runtime/cache_affinity" as const;

export interface SessionCacheAffinity {
  cacheAffinityKey: string;
  forkSourceSessionId?: SessionId;
}

export function parseSessionCacheAffinity(data: unknown): SessionCacheAffinity | undefined {
  if (typeof data !== "object" || data === null || !("cacheAffinityKey" in data)) {
    return undefined;
  }
  const value = data as Record<string, unknown>;
  if (typeof value.cacheAffinityKey !== "string" || value.cacheAffinityKey.length === 0) {
    return undefined;
  }
  if (value.forkSourceSessionId !== undefined && typeof value.forkSourceSessionId !== "string") {
    return undefined;
  }
  return {
    cacheAffinityKey: value.cacheAffinityKey,
    ...(typeof value.forkSourceSessionId === "string"
      ? { forkSourceSessionId: value.forkSourceSessionId as SessionId }
      : {}),
  };
}

export const SESSION_ENTRY_TYPES = [
  SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION,
  SESSION_ENTRY_BASH_SHELL_SELECTION,
  SESSION_ENTRY_MODEL_SELECTION,
  SESSION_ENTRY_MODEL_GROUP,
  SESSION_ENTRY_EXECUTION_STATE,
  SESSION_ENTRY_UNATTENDED_EXECUTION_LOCK,
  SESSION_ENTRY_SESSION_LANGUAGE,
  SESSION_ENTRY_USER_INPUT_AUTO_RESOLUTION,
  SESSION_ENTRY_WORKSPACE_CHECKPOINT,
  SESSION_ENTRY_WORKSPACE_FILE_REWIND,
  SESSION_ENTRY_SUBAGENT_FORK_CHECKPOINT,
  SESSION_ENTRY_CACHE_AFFINITY,
] as const;

export type SessionEntryType = (typeof SESSION_ENTRY_TYPES)[number];

export interface SessionEntryInfo {
  id: string;
  sessionID: SessionId;
  type: SessionEntryType | string;
  // session entry 既承载用户/工具活动，也承载 session-local 配置快照。
  // 配置恢复或切换只应更新 entry 自己的版本，不能把任务活动时间伪装成“刚刚”。
  touchSession?: boolean;
  time: {
    created: number;
    updated: number;
  };
  /**
   * 逻辑 payload，不等同于数据库 JSON。runtime/model_selection 的读写为公共
   * ModelSelection（无选择沿用 null）；SQLite adapter 负责 modelSelection 包装，
   * 旧平铺字段仅供一次性迁移/回滚，不能暴露给普通消费者或复制到 fork 子记录。
   */
  data: unknown;
}

// ── session_input 账本──
// 输入的 durable 生命周期：admitted（已接受，排队/待注入）→ promoted（已消费成
// transcript user message，与消息持久化同事务）/ cancelled（用户删除队列项等）/
// discarded（session_resumed=重启清扫，收窄为主动排队与非用户发送；user_cleared=
// heldQueue 清空发送；用户发送且非排队的历史行会在冷恢复时补投升格为 promoted）/
// failed（连补投都失败的兜底终态；共享上下文挂不上等可降级原因不再结算 failed）。
// id = input/command id（admission 时即存在）；promoted_message_id 是 nullable 外键——
// messageId 在 drain 时才生成。startNow 也必须先经过 durable admission：即使 CLI 在 ACK 后、
// user message 原子 promotion 前崩溃，恢复端也能把输入补投进转录或明确标成 discarded。
export type SessionInputDelivery = "startNow" | "guide" | "queue";

export type SessionInputStatus = "admitted" | "promoted" | "cancelled" | "discarded" | "failed";

export interface SessionInputRecord {
  id: string;
  sessionID: SessionId;
  kind: string;
  delivery: SessionInputDelivery;
  payload: { text: string; [key: string]: unknown };
  admittedSequence: number;
  promotedSequence?: number;
  promotedMessageID?: MessageId;
  status: SessionInputStatus;
  statusReason?: string;
  time: { created: number; updated: number };
}

export type UsageQuerySource =
  | "main_turn"
  | "compact"
  | "session_title"
  | "goal_completion_verification"
  | "subagent"
  | "workflow_child"
  | "unknown";

export type UsageStatus = "running" | "completed" | "error" | "cancelled";

export interface ModelUsageRecord {
  id: string;
  logicalRequestId: string;
  attemptIndex?: number;
  sessionID: SessionId;
  turnID?: TurnId;
  traceID?: TraceId;
  spanID?: string;
  assistantMessageID?: MessageId;
  parentUserMessageID?: MessageId;
  querySource: UsageQuerySource | string;
  providerId: ModelProviderId | string;
  modelId: ModelId | string;
  reasoningLevel?: string;
  agent?: string;
  mode?: string;
  taskType?: SessionTaskType;
  status: UsageStatus;
  startedAt: number;
  firstTokenAt?: number;
  completedAt?: number;
  durationMs?: number;
  timeToFirstTokenMs?: number;
  finishReason?: string;
  toolCallCount?: number;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
  providerTotalTokens?: number;
  computedTotalTokens?: number;
  retryCount?: number;
  retryable?: boolean;
  cancelledByUser?: boolean;
  contextExceeded?: boolean;
  errorType?: string;
  errorCode?: string;
  errorMessage?: string;
  rawUsage?: unknown;
  providerMetadata?: unknown;
}

export interface TurnUsageRecord {
  sessionID: SessionId;
  turnID: TurnId;
  traceID?: TraceId;
  userMessageID?: MessageId;
  status: UsageStatus;
  startedAt: number;
  firstModelStartAt?: number;
  firstTokenAt?: number;
  completedAt?: number;
  durationMs?: number;
  timeToFirstTokenMs?: number;
  modelRequestCount?: number;
  modelRetryCount?: number;
  toolCallCount?: number;
  toolErrorCount?: number;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
  computedTotalTokens?: number;
  retryable?: boolean;
  cancelledByUser?: boolean;
  contextExceeded?: boolean;
  errorType?: string;
  errorCode?: string;
}

export interface ToolUsageRecord {
  id: string;
  sessionID: SessionId;
  turnID?: TurnId;
  traceID?: TraceId;
  toolCallID: ToolCallId | string;
  toolName: string;
  sideEffectScope?: ModelToolSideEffectScope | string;
  readOnly?: boolean;
  destructive?: boolean;
  approvalStatus?: "none" | "requested" | "allowed" | "denied";
  status: UsageStatus;
  startedAt: number;
  firstOutputAt?: number;
  completedAt?: number;
  durationMs?: number;
  timeToFirstOutputMs?: number;
  exitCode?: number;
  outputBytes?: number;
  stdoutBytes?: number;
  stderrBytes?: number;
  truncated?: boolean;
  retryCount?: number;
  retryable?: boolean;
  cancelledByUser?: boolean;
  errorType?: string;
  errorCode?: string;
  errorMessage?: string;
}

export interface AppUsageQueryInput {
  /** 含 (since, until] 的下界（unix ms）。 */
  since: number;
  /** 上界（unix ms），通常为 now。 */
  until: number;
  /** 调用端时区相对 UTC 的固定偏移（ms），用于按本地日归桶。 */
  tzOffsetMs: number;
}

export interface AppUsageTotalsRow {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  modelRequestCount: number;
  modelErrorCount: number;
  avgTimeToFirstTokenMs: number | null;
}

export interface AppUsageTurnTotalsRow {
  totalSessions: number;
  totalTurns: number;
  avgTurnDurationMs: number | null;
  longestSessionMs: number;
}

export interface AppUsageToolTotalsRow {
  toolCallCount: number;
  toolErrorCount: number;
}

export interface AppUsageModelRow {
  modelId: string | null;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  requestCount: number;
}

export interface AppUsageToolRow {
  toolName: string;
  callCount: number;
  errorCount: number;
  avgDurationMs: number | null;
}

export interface AppUsageDayRow {
  dayIndex: number;
  totalTokens: number;
  turnCount: number;
  toolCallCount: number;
}

export interface AppUsageDayModelRow {
  dayIndex: number;
  modelId: string | null;
  totalTokens: number;
}

export interface AppUsageQueryResult {
  totals: AppUsageTotalsRow;
  turnTotals: AppUsageTurnTotalsRow;
  toolTotals: AppUsageToolTotalsRow;
  models: AppUsageModelRow[];
  tools: AppUsageToolRow[];
  days: AppUsageDayRow[];
  dayModels: AppUsageDayModelRow[];
}

export interface TaskUsageQueryInput {
  sessionID: SessionId;
}

export interface TaskUsageQueryResult {
  sessionID: SessionId;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  modelRequestCount: number;
  modelErrorCount: number;
  inputBaselineBySource: Record<string, number>;
}

export interface UsageStorePort {
  recordModelUsage(input: ModelUsageRecord): Promise<void>;
  upsertTurnUsage(input: TurnUsageRecord): Promise<void>;
  upsertToolUsage(input: ToolUsageRecord): Promise<void>;
  pruneUsage(input?: { beforeTime?: number }): Promise<void>;
  queryAppUsage(input: AppUsageQueryInput): Promise<AppUsageQueryResult>;
  queryTaskUsage(input: TaskUsageQueryInput): Promise<TaskUsageQueryResult>;
}

export interface LocalSettingStorePort {
  getProjectPermissionMode(
    projectID: ProjectId,
  ): CollaborationMode | null | Promise<CollaborationMode | null>;
  saveProjectPermissionMode(input: {
    mode: CollaborationMode;
    projectID: ProjectId;
  }): CollaborationMode | Promise<CollaborationMode>;
}

/**
 * Subagent 的持久化身份绑定。SessionStore 是这一层的唯一 owner。
 *
 * 这里刻意不存 status、output、error 和完成时间：任务状态继续由 child transcript、
 * 父 transcript 和当前 RuntimeTaskRegistry 投影，避免出现第二套任务状态机。
 * `profile` 与 `agentType` 是恢复新 execution 所需的最小配置快照；
 * `workspaceIdentity` 缺失时回退 `workspaceRoot`，两者都缺失的绑定不可用于跨 runtime 采用。
 */
export interface SubagentIdentityBinding {
  agentId: string;
  childSessionId: string;
  agentType: string;
  profile: Record<string, unknown>;
  workspaceIdentity?: string;
  workspaceRoot?: string;
  /**
   * child transcript 不可恢复而显式换绑新 child context 的次数。
   * 冷恢复出的 Agent 从 0 起算，不假装是原 execution 的延续。
   */
  contextResetGeneration: number;
}

/** 身份解析结果附带 child session 实体，供上层校验 taskType、parent 与 workspace。 */
export interface SubagentIdentityResolution {
  binding: SubagentIdentityBinding;
  child: SessionInfo;
}

export interface SubagentForkCheckpoint {
  checkpointId: string;
  parentSessionId: string;
  agentId: string;
  childSessionId: string;
  parentToolCallId: string;
  boundaryMessageId: string;
  /** 固定的完整恢复载荷，后续 transcript 更新不得改变该内容。 */
  history: MessageWithParts[];
  entries: SessionEntryInfo[];
  profile: Record<string, unknown>;
  agentType: string;
  aliases?: string[];
}

export interface SubagentExecutionClaim {
  childSessionId: string;
  ownerRuntimeId: string;
  fencingEpoch: number;
  expiresAt: number;
}

export interface SubagentExecutionClaimRequest {
  childSessionId: string;
  ownerRuntimeId: string;
  now: number;
  leaseMs: number;
  expectedEpoch?: number;
}

export interface SubagentForkAliasResolution {
  parentSessionId: string;
  historicalAgentId: string;
  physicalAgentId: string;
  childSessionId: string;
}

export interface SubagentForkCheckpointRequest {
  parentSessionId: string;
  boundaryMessageId: string;
}

export interface SubagentForkCheckpointNode {
  checkpoint: SubagentForkCheckpoint;
  history: MessageWithParts[];
}

export interface SubagentForkCheckpointGraph {
  boundaryMessageId: string;
  children: SubagentForkCheckpointNode[];
}

export interface SubagentExecutionFence {
  childSessionId: string;
  fencingEpoch: number;
  ownerRuntimeId: string;
}

export interface SubagentExecutionClaimResult {
  acquired: boolean;
  claim?: SubagentExecutionClaim;
}

export interface SubagentForkCheckpointSaveResult {
  checkpoint: SubagentForkCheckpoint;
  created: boolean;
}

export interface SubagentFirstExecutionInit {
  input: CreateSessionInput;
  identity: SubagentIdentityBinding;
  ownerRuntimeId: string;
  now: number;
  leaseMs: number;
}

export interface SubagentFirstExecutionInitResult {
  child: SessionInfo;
  claim: SubagentExecutionClaim;
}

export interface SubagentForkIsolationStorePort {
  saveSubagentForkCheckpoint?(
    checkpoint: SubagentForkCheckpoint,
  ): Promise<SubagentForkCheckpointSaveResult>;
  resolveSubagentForkCheckpointGraph?(
    input: SubagentForkCheckpointRequest,
  ): Promise<SubagentForkCheckpointGraph>;
  resolveSubagentForkAlias?(
    parentSessionId: string,
    agentId: string,
  ): Promise<SubagentForkAliasResolution | null>;
  acquireSubagentExecutionClaim?(
    input: SubagentExecutionClaimRequest,
  ): Promise<SubagentExecutionClaimResult>;
  renewSubagentExecutionClaim?(input: SubagentExecutionClaim): Promise<boolean>;
  releaseSubagentExecutionClaim?(input: SubagentExecutionFence): Promise<boolean>;
  /**
   * 新建子代理首次执行的原子初始化：同一事务内创建 child session、绑定身份、获取首次 Claim。
   *
   * child 行不存在时 acquireClaim 必定拒绝，所以首次执行不能先抢 Claim 再建会话；
   * 也不能只建会话不拿 Claim（会留下无主可写窗口）。任一步失败整体回滚。
   * 已存在同一映射时幂等返回（重放/重试安全）；指向不同 child 视为冲突抛错。
   */
  initializeSubagentFirstExecution?(
    init: SubagentFirstExecutionInit,
  ): Promise<SubagentFirstExecutionInitResult>;
}

/**
 * 索引事实窄读的返回：全部由存储层在有界列上计算，与全量 `messages()` 推导等价。
 * `latestModel` 按消息映射口径从尾向前取第一个可合成的模型选择；
 * `derivedTitleText` 为首条真实用户输入的 joined 文本 trim 后前 80 字；
 * `searchableText` 与 services 的 buildSearchableTextFromMessages 逐字一致。
 */
export interface SessionIndexFacts {
  latestModel?: ModelSelection;
  hasUserVisibleContent: boolean;
  /**
   * 最近可见消息是否为已完成 assistant（工具续调 finish 不算完成）。
   * 与 services 的 hasCompletedVisibleAssistantTurn 逐字一致，供任务状态派生。
   */
  hasCompletedVisibleAssistantTurn: boolean;
  derivedTitleText?: string;
  firstUserMessage?: { createdAt: number; text: string };
  searchableText: string;
}

/**
 * legacy 快照派生面的原始行（源端尾窗时替代全量 messages 推导，见
 * docs/specs/long-conversation-performance.md「旧协议快照有界口径」）。
 * 仓储只透传原始 JSON 值（tokens/boundary/state 原样），取整与合法性二次判定
 * 由 bootstrap mapper 的既有纯函数完成，保证派生结果与全量路径逐字段一致。
 * 时间口径与全量路径一致：消息 created/completed 取 info.time，updatedAt 由
 * mapper 用 tool state.time 与 completed/created 兜底组合。
 */
export interface SessionSnapshotDerivedFacts {
  /** 首条 user（按 info.time.created + id 排序，全部 parts 以 "\n" join、非 text 为空串）。 */
  firstUserMessage?: { createdAt: number; text: string };
  /**
   * context usage 尾部候选：从尾向前第一个命中的 compaction boundary
   * （truePostCompactTokenCount ?? postCompactTokenCount 原始值，mapper 再经
   * positiveInteger 判定）或最近一条非 summary assistant 的 tokens 原始值。
   * 两者都归约不到时缺席。
   */
  contextUsageCandidate?:
    | { kind: "compactionBoundary"; tokens: number | null }
    | { kind: "assistantTokens"; tokens: TokenUsageInfo };
  /**
   * cache 累计四元组 + 最近一条命中者的三值（输入序以稳定序迭代，与全量路径一致）。
   * 无命中请求时缺席。
   */
  cacheUsage?: {
    totalInputTokens: number;
    totalCacheReadTokens: number;
    totalCacheWriteTokens: number;
    hitRateRequestCount: number;
    latestInputTokens: number;
    latestCacheReadTokens: number;
    latestCacheWriteTokens: number;
  };
  /**
   * 活动分支非摘要 assistant 消息的持久化 tokens 累计（输入/输出/缓存读写），
   * 供冷恢复填充 snapshot.usage.cumulative；全部为零时缺席。
   */
  cumulativeUsage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  };
  /**
   * 每条 assistant 的一行原始事实（稳定序），供 goal 轮次分桶与耗时/token 累加在
   * mapper 侧复用原纯函数；tokens 为原始值（含缺失子字段时由 mapper 按全量语义兜底）。
   */
  goalAssistantRows: Array<{
    messageId: MessageId;
    createdAt: number;
    completedAt?: number;
    tokens: TokenUsageInfo;
    toolCallCount: number;
  }>;
  /**
   * 每条命中 TodoWrite 候选的 tool part 一行（稳定序内按 part 序列）：过滤
   * （tool 名归一化、主代理来源、input 校验）仍在 mapper 复用现有纯函数，
   * 此处只透传 part 的 tool/metadata/state 原始值与所属消息时间。
   */
  todoWriteRows: Array<{
    messageId: MessageId;
    createdAt: number;
    completedAt?: number;
    tool: string;
    partMetadata?: Record<string, unknown>;
    state: ToolState;
  }>;
  /**
   * 存储层精确排除的 rewind 命令 ack 消息 id 集（在活动分支内按 parentID 命中
   * rewind createdMessageId 且 text 实际 join 后 trim 等于或以换行结尾 ack 文案，
   * 与 bootstrap isRewindCommandAckMessage 逐分支一致）。wire 尾窗据此排除后补位。
   */
  rewindAckMessageIds: MessageId[];
}

/**
 * HistoryRead 有界文本页窄读的返回：段号坐标、分页换算与旧全量
 * `buildTurns` + `renderTurnsPage` 路径逐字一致，但只计算本页所需段块，
 * 并附全文段数/字符数与会话工具调用总数（会话级事实，与 role 过滤无关）。
 * `maxChars=0` 只表示逻辑读全文，单次仍按默认页预算有界返回并给出 nextOffset。
 */
/**
 * 命令事实双口径聚合结果（sourceCommandIdFacts 窄查返回）：
 * timeline 口径为 part 表 timeline 片段的 sourceCommandId 集合，
 * anchor 口径为 message.anchor.sourceCommandId 集合，均为稳定序首次出现去重数组。
 */
export interface SourceCommandIdFacts {
  timelineSourceCommandIds: string[];
  anchorSourceCommandIds: string[];
}

export interface HistoryTextPageFacts {
  content: string;
  totalSegments: number;
  totalChars: number;
  toolCallCount: number;
  startOffset: number;
  endOffset: number;
  nextOffset: number | null;
  viaSegment: number | null;
}

export interface SessionStorePort extends SubagentForkIsolationStorePort {
  createSession(input: CreateSessionInput): Promise<SessionInfo>;
  /**
   * 原子创建 subagent child session 与 `agentId → childSessionId` 绑定。
   *
   * 宿主必须在一个事务里同时落 child session 行和身份行：child 不存在或
   * `taskType !== "subagent_child"` 时整体回滚。同 `agentId` 重复写同一映射幂等；
   * 指向不同 child 视为显式冲突并抛错，不得覆盖。
   */
  createSubagentChildSession?(
    input: CreateSessionInput,
    identity: SubagentIdentityBinding,
  ): Promise<SessionInfo>;
  /**
   * 按 `agentId` 解析持久化身份。宿主可对符合 `subagent_${agentId}` 命名约定且
   * child 校验通过的旧记录做 lazy backfill，但禁止把无法校验的历史记录返回成可执行 Agent。
   */
  resolveSubagentIdentity?(agentId: string): Promise<SubagentIdentityResolution | null>;
  /** @deprecated 所有 Fork 应使用 commitForkBundle 原子提交。 */
  createForkedSessionWithMetadata?(
    input: CreateSessionInput,
    metadata: ForkChildSessionMetadata,
  ): Promise<SessionInfo>;
  /** V4 stable/compact-edit fork 的事务入口；legacy fork 暂未迁移到该 bundle。 */
  commitForkBundle?(bundle: ForkCommitBundle): Promise<SessionInfo>;
  commitSharedContextImportBundle?(bundle: SharedContextImportCommitBundle): Promise<SessionInfo>;
  transitionSharedContextImport?(input: SharedContextImportTransition): Promise<boolean>;
  updateSession(input: UpdateSessionInput): Promise<SessionInfo>;
  getSession(sessionID: SessionId): Promise<SessionInfo | null>;
  listSessions(input?: ListSessionsInput): Promise<SessionInfo[]>;
  /**
   * 描边提示的窄写：单语句、值未变不产生变更；实现禁止走全字段 updateSession。
   * 写入失败由调用方降级（仅 warn），不得影响 sessions-index 发布。
   */
  setSessionLastTurnPlanCard?(input: {
    sessionID: SessionId;
    lastTurnHasPlanCard: boolean;
  }): Promise<void>;
  /**
   * 时间线活动时间的单调窄写。只允许已确认的用户输入接收或用户可见整轮成功完成调用；
   * 实现不得走全字段 updateSession，写入失败由调用方降级且不得影响正文或终态发布。
   */
  setSessionTimelineActivityAt?(input: {
    sessionID: SessionId;
    timelineActivityAt: number;
  }): Promise<void>;
  /**
   * 用 host task-index allowlist 为旧远端 session 补写 workspace identity。
   * 实现必须同时校验 id、directory 与 workspace_id is null，禁止覆盖已有 identity。
   */
  claimLegacySessionWorkspace?(input: ClaimLegacySessionWorkspaceInput): Promise<number>;
  /**
   * 修复曾把 remote identity 写入 directory/path 的单条历史 session。
   * 实现必须校验 session id、NULL workspace_id 及旧目录精确匹配，禁止批量路径迁移。
   */
  repairLegacyRemoteSessionWorkspace?(
    input: RepairLegacyRemoteSessionWorkspaceInput,
  ): Promise<boolean>;
  /**
   * 已有 remote identity 的维护性路径自愈 CAS。
   * 实现只能更新 directory、path 和单调 time_updated，禁止写回其它 session 元数据。
   */
  repairRemoteSessionPaths?(input: RepairRemoteSessionPathsInput): Promise<boolean>;
  saveMessage(input: MessageInfo, copyFrom?: { sessionID: SessionId; id: string }): Promise<void>;
  removeMessage(input: { sessionID: SessionId; messageID: MessageId }): Promise<void>;
  savePart(input: MessagePart, copyFrom?: { sessionID: SessionId; id: string }): Promise<void>;
  removePart(input: { sessionID: SessionId; messageID: MessageId; partID: PartId }): Promise<void>;
  messageWithParts(input: {
    sessionID: SessionId;
    messageID: MessageId;
  }): Promise<MessageWithParts | null>;
  messages(input: { sessionID: SessionId }): Promise<MessageWithParts[]>;
  /**
   * 有界分页读：定序、锚点范围与 limit 全部在存储层内完成，只解码选中消息，
   * 输出顺序与 `messages()` 一致。`tail=true` 取过滤集最后 limit 条，否则取前
   * limit 条；`limit` 缺省返回过滤集全部（有界由调用方负责）。锚点语义：
   * `afterMessageId` 取序位之后、`beforeMessageId` 取序位之前；锚点缺席时
   * after 等价从头开始、before 为空，与旧 `messages()` 全量后切片对齐。
   */
  messagesPage?(input: {
    sessionID: SessionId;
    messageIds?: readonly string[];
    afterMessageId?: string;
    beforeMessageId?: string;
    limit?: number;
    tail?: boolean;
  }): Promise<MessageWithParts[]>;
  /** 只查 id 列按稳定序返回（与 `messages()` 的消息顺序逐字一致）。 */
  orderedMessageIds?(input: { sessionID: SessionId }): Promise<string[]>;
  /**
   * compaction part 子集窄读（冷恢复中断 compact timeline 修复，见
   * docs/specs/cold-resume-material-dedup.md）：只解码 `type='compaction'` 的
   * part 行，按 part 稳定序返回，不解码整消息与其余 part 类型。修复写回后
   * 调用方按 part id 点读刷新，不得持有这批对象的跨请求引用。
   */
  compactionParts?(input: { sessionID: SessionId }): Promise<CompactionPart[]>;
  /**
   * 索引事实窄读：只在 `activeMessageIds`（缺省全会话）上计算，不得全量解码
   * parts。字段口径与全量 `messages()` 推导逐字一致（见实现注释指向的共享真源）。
   */
  sessionIndexFacts?(input: {
    sessionID: SessionId;
    activeMessageIds?: readonly string[];
  }): Promise<SessionIndexFacts>;
  /**
   * legacy 快照派生窄读：在 `activeMessageIds`（缺省全会话）上归约标题回退、context
   * usage/cache、goal 轮次与 TodoWrite 原始行，并按 `rewindAckTargets`（created→target）
   * 在存储层精确判定被排除的 rewind ack 消息 id。不得全量解码 parts；字段口径与全量
   * `messages()` 经 mapper 纯函数推导逐字段一致（见实现注释指向的真源）。
   */
  sessionSnapshotDerivedFacts?(input: {
    sessionID: SessionId;
    activeMessageIds?: readonly string[];
    rewindAckTargets?: ReadonlyArray<{ createdMessageId: string; targetMessageId: string }>;
  }): Promise<SessionSnapshotDerivedFacts>;
  /** 按 user 消息的 `anchor.sourceCommandId` 定序取第一条匹配的 id，无则 null。 */
  findUserMessageIdBySourceCommandId?(input: {
    sessionID: SessionId;
    sourceCommandId: string;
  }): Promise<string | null>;
  /**
   * 按 `info.metadata[key] === value` 定序取第一条匹配的 id，无则 null。
   * `key` 只接受 `^[A-Za-z0-9_-]+$`，其余抛错（防 json 路径注入）。
   */
  findMessageIdByMetadataValue?(input: {
    sessionID: SessionId;
    key: string;
    value: string;
  }): Promise<string | null>;
  /**
   * `messageIds` 中是否存在可见真实用户消息；判定与 session-title.ts 的
   * `isVisibleRealUserMessage` 在 info 层等价（user 且非 synthetic 且非 model-only）。
   */
  hasVisibleRealUserMessageAmong?(input: {
    sessionID: SessionId;
    messageIds: readonly string[];
  }): Promise<boolean>;
  /**
   * 一批会话各自的消息总数（HistoryList 的展示列）。可选方法：宿主未实现时
   * 调用方降级为省略 messageCount，不得把缺席当成 0 写进展示事实。
   */
  sessionMessageCounts?(input: { sessionIDs: SessionId[] }): Promise<Record<string, number>>;
  /**
   * 单会话命令事实双口径聚合（持久命令索引回源专用）：timeline 侧为 part 表中
   * `type=timeline` 片段的 `sourceCommandId`，anchor 侧为 message 表中
   * `anchor.sourceCommandId`，两列均按稳定序首次出现去重后的命令 id 数组。
   * 与全量迭代逐字等价：timeline 全量以 Map 尾覆盖写入（值恒为 accepted/0），
   * 首次出现序枚举成员集一致；anchor 全量首命中即止。宿主未实现时调用方
   * 显式报错 fail-closed，不得回退全量整包读取。
   */
  sourceCommandIdFacts?(input: { sessionID: SessionId }): Promise<SourceCommandIdFacts>;
  /**
   * 跨会话搜索专用批量读（HistorySearch 的 SQL 下推读路径）。只返回带文本片段的
   * user/assistant 消息，parts 只含 text 类型片段；消息与片段的排序规则与
   * `messages()` 相同（段号坐标系不变），没有文本片段的消息不出现。未实现时
   * HistorySearch 返回明确局部错误，不得回退逐会话 `messages()` 全量读取。
   */
  historyTextMessages?(
    input: { sessionIDs: SessionId[] },
  ): Promise<Record<string, MessageWithParts[]>>;
  /**
   * HistoryRead 有界文本页读：按段游标只读 text 片段形成有界页，不把整个
   * 会话的消息行解码进内存；段号坐标与 buildTurns 全量路径逐字一致。
   * 未实现时 HistoryRead 返回明确局部错误，不得回退 messages() 全量读取。
   */
  historyTextPage?(input: {
    sessionID: SessionId;
    role: "assistant" | "user" | "both";
    fromSegment?: number | null;
    offset?: number;
    maxChars?: number;
  }): Promise<HistoryTextPageFacts>;
  /**
   * History 三件套的隔离扫描作业。SQLite 文件库实现为只读旁路（独立线程、
   * 一次性只读连接、同时只一路）；未实现时 handler 走窄读方法的内存装配。
   * 取消信号必须能终止正在跑的作业。
   */
  runIsolatedHistoryJob?(
    job: IsolatedHistoryJob,
    options?: IsolatedHistoryJobOptions,
  ): Promise<IsolatedHistoryJobResult>;
  saveSessionEntry?(input: SessionEntryInfo): Promise<void>;
  sessionEntries?(input: {
    sessionID: SessionId;
    type?: SessionEntryType | string;
  }): Promise<SessionEntryInfo[]>;
  // ── session_input 账本（可选方法，旧宿主可不实现）──
  /** admission：输入已被接受（排队/待注入），durable 记账。幂等（同 id 重入更新 payload）。 */
  saveSessionInput?(input: {
    id: string;
    sessionID: SessionId;
    kind: string;
    delivery: SessionInputDelivery;
    payload: { text: string; [key: string]: unknown };
  }): Promise<void>;
  /** 审批完全访问：execution、固定队列权限和幂等 receipt 同一事务；无 schema migration。 */
  commitPermissionFullAccess?(input: {
    sessionID: SessionId;
    queueItemIds: string[];
    execution: SessionEntryInfo;
    receipt: SessionEntryInfo;
    signal?: AbortSignal;
  }): Promise<void>;
  /** queue 编辑/重排的 durable 原子更新；只允许修改 admitted 记录。 */
  updateSessionInputs?(input: {
    sessionID: SessionId;
    updates: Array<{
      delivery?: SessionInputDelivery;
      id: string;
      intent?: import("./session.port.js").TurnInputIntentMetadata;
      text?: string;
      queuePosition?: number;
    }>;
  }): Promise<void>;
  /**
   * promotion（原子性硬要求）：账本置 promoted + user message/parts
   * 持久化在同一事务——杜绝「queue 已消费但 transcript 无 user message」的孤儿窗口。
   * 意图携带的共享上下文引用若缺失或不可挂上，跳过挂载、正文仍升格，并在返回值
   * `skippedSharedContextIds` 中上报；调用方据此写仅模型可见的降级说明。
   * 守卫上刻意不做「仅 admitted」限制：冷恢复补投要能把历史 discarded/failed 行
   * 直接升格为 promoted（settle 仍只收口 admitted，已升格不会被回退）。
   */
  promoteSessionInput?(input: {
    id: string;
    sessionID: SessionId;
    message: MessageInfo;
    parts: MessagePart[];
    /** 原始用户输入确认时间；与消息/账本升格同事务单调写入 timelineActivityAt。 */
    timelineActivityAt?: number;
  }): Promise<{ skippedSharedContextIds: string[] }>;
  /**
   * 非原子 promotion 标记：message 持久化已在别处完成的路径（background wake 的
   * synthetic notice、补投去重命中转录既有消息）只补账本状态。新路径应优先用
   * promoteSessionInput（原子）。
   */
  markSessionInputPromoted?(input: {
    id: string;
    sessionID: SessionId;
    promotedMessageID: MessageId;
  }): Promise<void>;
  /** 终态收口：cancelled（user_removed 等）/ discarded（session_resumed / user_cleared）。 */
  settleSessionInput?(input: {
    id: string;
    sessionID: SessionId;
    status: "cancelled" | "discarded" | "failed";
    reason?: string;
  }): Promise<void>;
  listSessionInputs?(input: {
    sessionID: SessionId;
    status?: SessionInputStatus;
  }): Promise<SessionInputRecord[]>;
  /** global createSession.firstInput 查重：由 queue_<sourceCommandId> 找回真实 session。 */
  getSessionInputById?(id: string): Promise<SessionInputRecord | null>;
  readTodos(input: { sessionID: SessionId }): Promise<TodoItem[]>;
  updateTodos(input: { sessionID: SessionId; todos: TodoItem[] }): Promise<void>;
  readTarget(input: { sessionID: SessionId }): Promise<SessionGoal | null>;
  setTarget(input: {
    objective: string;
    sessionID: SessionId;
    status?: GoalStatus;
    tokenBudget?: number | null;
  }): Promise<SessionGoal>;
  cloneTargetForFork?(input: {
    source: SessionGoal;
    sessionID: SessionId;
    status?: GoalStatus;
  }): Promise<SessionGoal>;
  createTarget(input: {
    objective: string;
    sessionID: SessionId;
    tokenBudget?: number | null;
  }): Promise<SessionGoal | null>;
  updateTargetStatus(input: {
    sessionID: SessionId;
    status: GoalStatus;
  }): Promise<SessionGoal | null>;
  startTargetRun?(input: {
    sessionID: SessionId;
    targetID: string;
    inputID: string;
    startedAtMs: number;
  }): Promise<SessionGoal | null>;
  heartbeatTargetRun?(input: {
    sessionID: SessionId;
    targetID: string;
    inputID: string;
    seenAtMs: number;
  }): Promise<SessionGoal | null>;
  finishTargetRun?(input: {
    sessionID: SessionId;
    targetID: string;
    inputID: string;
    endedAtMs: number;
    status?: GoalStatus;
    tokensUsedDelta?: number;
  }): Promise<SessionGoal | null>;
  recoverInterruptedTargetRun?(input: { sessionID: SessionId }): Promise<SessionGoal | null>;
  /**
   * 收口「声称 active 却没有任何活跃 run」的僵尸 goal 为 paused。
   * 与 recoverInterruptedTargetRun 互补：后者要求 activeInputId 非空，恰好覆盖不到这种异常态。
   * 只允许在会话恢复时调用。活会话读取刚提交、续跑尚未登记 turn 的 Goal 也是
   * active 且无 run 租约，在那里调用会把正常提交掐死。
   */
  recoverOrphanedActiveTarget?(input: { sessionID: SessionId }): Promise<SessionGoal | null>;
  accountTargetUsage(input: {
    sessionID: SessionId;
    targetID: string;
    tokensUsedDelta?: number;
    timeUsedSecondsDelta?: number;
  }): Promise<SessionGoal | null>;
  updateTargetSummaryTitle(input: {
    sessionID: SessionId;
    targetID: string;
    summaryTitle: string;
  }): Promise<SessionGoal | null>;
  clearTarget(input: { sessionID: SessionId }): Promise<boolean>;
  getProjectPermission(projectID: ProjectId): Promise<PermissionRuleset | null>;
  saveProjectPermission(input: {
    projectID: ProjectId;
    permission: PermissionRuleset;
  }): Promise<PermissionRuleset>;
  setRevert(input: {
    sessionID: SessionId;
    revert: SessionRevert;
    summary?: { additions: number; deletions: number; files: number; diffs?: FileDiff[] };
  }): Promise<void>;
  clearRevert(sessionID: SessionId): Promise<void>;
}
