import { LocalTtftRecorder } from "./local-ttft.js";
import { localTtftNow, localTtftFactsSchema } from "@zcode/shared/zcode-protocol-v4";
import {
  backgroundBashOutputResultSchema,
  v4BackgroundBashOutputParamsSchema,
  v4SessionBackgroundWorksParamsSchema,
  v4SessionBackgroundWorksResultSchema,
  sandboxConsoleResultSchema,
  sandboxConsoleParamsSchema,
  sandboxStatusResultSchema,
  sandboxStatusParamsSchema,
  type BackgroundBashOutputResult,
  type SandboxConsoleResult,
  type SandboxStatusResult,
  type V4SessionBackgroundWorksResult,
} from "@zcode/shared/zcode-protocol-v4";
// V4 conversation 网关（host 通道层 CLI 侧）。
// 职责：per-session ConversationTopicPublisher 注册表 + flushWindowMs 定时调度
// + v4/command → CommandInbox → 宿主 executor 的收口。
//
// 分层纪律：
// - 本类不做网络 IO：物理帧经 host.emitWireFrame 交给宿主（stdio notification / 测试收集器）。
// - 命令副作用不在本类实现：inbox 裁决通过后经 host.executeCommand 调宿主操作
//   未实现的命令通过结构化错误返回。
// - flush 定时器是唯一的时间源，publisher 本身保持纯推进（边界不变）。
import type {
  DynamicWorkflowRunArtifact,
  DynamicWorkflowRunArtifactBytes,
  DynamicWorkflowRunArtifactItem,
  DynamicWorkflowRunWorkspaceNode,
  DynamicWorkflowRunWorkspaceNodeResult,
  DynamicWorkflowRunEvent,
  DynamicWorkflowRunSessionSummary,
  SessionEvent,
  TargetChangedPayload,
  TurnId,
  FileSystemErrorCode,
} from "@zcode/contracts";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import { SessionEventType, isFileSystemPortError, type ModelStreamingKind } from "@zcode/contracts";
import type { ZCodeWorkspaceRef } from "@zcode/shared";
import { extractMarkdownArtifactImageRefs, isToolArtifactUri } from "@zcode/shared";
import {
  hasPlanCardInLastAssistantResponse,
  isPlanApprovalToolName,
  isPreviewableAttachmentMime,
  resolveLastAssistantResponseId,
} from "@zcode/shared/zcode-protocol-v4";
import { findAuthorizedQueueAttachment } from "./attachment-read-authorization.js";
import type {
  CommandAck,
  AttachmentRef,
  CommandEnvelope,
  CommandKey,
  CommandResult,
  ConversationRowTarget,
  CommandsQueryResult,
  ConversationInputIntent,
  ConversationTopicFrame,
  QueueItem,
  RoutedTopicFrame,
  RoutedTopicWireFrame,
  SessionSummary,
  SessionsIndexTopicFrame,
  SubscribeAck,
  V4AttachmentBeginResult,
  V4AttachmentChunkResult,
  V4AttachmentCommitResult,
  V4AttachmentPreviewSourceResult,
  V4AttachmentReadResult,
  V4ConversationAttachmentReadResult,
  V4ConversationAttachmentStatResult,
  V4ConversationFileChangesResult,
  V4ConversationFileRewindPreviewResult,
  V4ConversationPlansResult,
  V4ConversationPlanEntry,
  V4ConversationQueryDirectoryResult,
  V4ConversationWorkflowRunArtifactDataResult,
  V4ConversationWorkflowRunArtifactReadResult,
  V4ConversationWorkflowRunArtifactsResult,
  V4ConversationWorkflowRunNodeResultResult,
  V4ConversationWorkflowRunWorkspaceResult,
  V4ConversationWorkflowRunEventsResult,
  V4ConversationWorkflowRunsResult,
  V4ConversationRowsRangeResult,
  V4ConversationSessionStorageResult,
  WorkspaceConfigState,
  WorkspaceConfigTopicFrame,
  ConversationTelemetryFact,
  CuaPermissionObservation,
  ConversationOpenTiming,
} from "@zcode/shared/zcode-protocol-v4";
import {
  DELIVERY_PROFILES,
  PROTOCOL_V4_LIMITS,
  ZCODE_ATTACHMENT_FAULT_CODES,
  ZCodeAttachmentFaultError,
  readZCodeAttachmentFaultCode,
  encodeTopicWireFrames,
  commandsQueryParamsSchema,
  commandsQueryResultSchema,
  parseCommandEnvelope,
  measureTopicNotificationEnvelopeBytes,
  parseConversationTopic,
  parseSessionsIndexTopic,
  parseWorkspaceConfigTopic,
  v4AttachmentAbortParamsSchema,
  v4AttachmentBeginParamsSchema,
  v4AttachmentChunkParamsSchema,
  v4AttachmentCommitParamsSchema,
  v4AttachmentPreviewSourceParamsSchema,
  v4AttachmentPreviewSourceResultSchema,
  v4AttachmentReadParamsSchema,
  v4ConversationAttachmentReadParamsSchema,
  v4ConversationAttachmentReadResultSchema,
  v4ConversationAttachmentStatParamsSchema,
  v4ConversationAttachmentStatResultSchema,
  v4ConnectionFlowParamsSchema,
  v4ConversationFileChangesParamsSchema,
  v4ConversationFileRewindPreviewParamsSchema,
  v4ConversationPlansParamsSchema,
  v4ConversationPlansResultSchema,
  v4ConversationQueryDirectoryParamsSchema,
  v4ConversationQueryDirectoryResultSchema,
  WORKFLOW_ARTIFACT_LIMITS,
  v4ConversationWorkflowRunArtifactDataParamsSchema,
  v4ConversationWorkflowRunArtifactDataResultSchema,
  v4ConversationWorkflowRunArtifactReadParamsSchema,
  v4ConversationWorkflowRunArtifactReadResultSchema,
  v4ConversationWorkflowRunArtifactsParamsSchema,
  v4ConversationWorkflowRunArtifactsResultSchema,
  v4ConversationWorkflowRunNodeResultParamsSchema,
  v4ConversationWorkflowRunNodeResultResultSchema,
  v4ConversationWorkflowRunWorkspaceParamsSchema,
  v4ConversationWorkflowRunWorkspaceResultSchema,
  WORKFLOW_WORKSPACE_LIMITS,
  v4ConversationWorkflowRunEventsParamsSchema,
  v4ConversationWorkflowRunEventsResultSchema,
  v4ConversationWorkflowRunsParamsSchema,
  v4ConversationWorkflowRunsResultSchema,
  v4ConversationRowsRangeParamsSchema,
  v4ConversationSessionStorageParamsSchema,
  v4ConversationSessionStorageResultSchema,
  v4ConversationDismissStorageWarningResultSchema,
  v4SessionArtifactCleanupParamsSchema,
  v4SessionArtifactCleanupResultSchema,
  type V4SessionArtifactCleanupResult,
  v4ConversationResyncParamsSchema,
  v4ConversationSubscribeParamsSchema,
  v4ConversationUnsubscribeParamsSchema,
} from "@zcode/shared/zcode-protocol-v4";
import { AttachmentUploadRegistry } from "./attachment-upload-registry.js";
import {
  ColdSessionResumeCoordinator,
  type ColdSessionResumeOutcome,
} from "./cold-session-resume.js";
import { CommandInbox } from "./command-inbox.js";
import {
  ConversationTopicPublisher,
  ProjectionPayloadTooLargeError,
} from "./conversation-topic-publisher.js";
import type {
  SessionConfigSeed,
  SessionSubagentsSeed,
  SessionUsageSeed,
} from "./product-projection.js";
import type { ConversationRowTargetAction } from "./product-projection.js";
import { SessionsIndexPublisher } from "./sessions-index-publisher.js";
import { SessionsIndexPublisherRegistry } from "./sessions-index-publisher-registry.js";
import { WorkspaceConfigPublisher } from "./workspace-config-publisher.js";
import type { TopicFrameReservation } from "./topic-frame-reservation.js";
import { ConversationTelemetryFactNormalizer } from "./conversation-telemetry-facts.js";
import { CuaPermissionObservationNormalizer } from "./cua-permission-observation.js";
import { V4CapabilityUnsupportedError } from "./commands/handlers/interaction-background.js";

function toRuntimeTurnId(turnId: string | null): TurnId | null {
  // conversation projection 为了 row 索引用 string 保存 product turnId；
  // 离开 gateway 调 runtime 文件摘要/回退能力时，需要恢复 contracts 的品牌类型。
  return turnId as TurnId | null;
}

function rowTargetActionForCommand(
  type: CommandEnvelope["type"],
): ConversationRowTargetAction | null {
  switch (type) {
    case "forkAssistant":
    case "editUserQuery":
    case "retryTurn":
    case "applyFileRewind":
    case "setAssistantFeedback":
      return type;
    default:
      return null;
  }
}

interface PersistedEventsLoadResult {
  events: SessionEvent[];
  synthesized: boolean;
  /** durable transcript 重放后、live buffer 补回前注入的 store-verified child manifest。 */
  subagentsSeed?: SessionSubagentsSeed;
  /** detached child 的持久权限模式；事件重放后仅补充日志未触碰的字段。 */
  configSeed?: Pick<SessionConfigSeed, "mode">;
  /** shared_context 不生成可见 row；只把脱敏 handover metadata 下发。 */
  sharedContextImport?: ConversationSnapshot["sharedContextImport"];
  /** memory eventStore 取快照时已包含的 raw sequence 水位。 */
  sourceEventSeq?: number;
  /** 与本次历史事件使用同一容量的种子；null 表示已查询但没有历史水位。 */
  usageSeed?: SessionUsageSeed | null;
}

type V4GatewayErrorContext = Record<string, unknown>;

/**
 * 一条已读回的**整份字节**，供分块读取复用。
 *
 * 两个家族共用这张表：已发送附件的预览（`attachmentRead`）与 dwf 用户面产物的字节
 * （`workflowRunArtifactRead`）。共用是有意的——两者的失效规则逐字相同（TTL、字节预算、
 * 最旧先逐、会话销毁时按 `sessionId` 清），而分成两张表会得到两份**各自**的字节预算，
 * 于是"最多缓存多少字节"这条约束就再也说不清了。
 *
 * 键空间靠**首段标签**区分（`att` / `dwfart`），不靠字段个数或内容——两个家族的键都是
 * NUL 分隔的四五段，段数相同、内容也可能撞（一个叫 "1" 的产物 id 与一个 attachmentIndex
 * 1 会长得一样），只有一个不可能相等的首段才是可证明的隔离。
 *
 * `bytes` 为 null 表示读还在飞：此时它不计入预算，也不会被按预算逐出（逐出一个正在被
 * await 的条目只会让下一块重新读一遍整份文件，正是这张表要消灭的事）。
 */
interface BinaryReadCacheEntry {
  sessionId: string;
  accessedAt: number;
  bytes: number | null;
  payload: Promise<{ bytes: Uint8Array; mediaType: string }>;
}

export interface V4GatewayHost {
  cliVersion?: string;
  /** 会话是否在宿主注册表中活跃（inbox 的 sessionNotFound 裁决依据）。 */
  sessionExists(sessionId: string): boolean;
  /**
   * V4 冷恢复钩子。gateway 用同一个 READY promise 包住 runtime activation 与 projection
   * hydration；宿主只负责恢复 record。
   */
  resumePersistedSession?(
    sessionId: string,
    resumeThoughtLevel?: string,
    workspace?: ZCodeWorkspaceRef,
  ): Promise<ColdSessionResumeOutcome>;
  /**
   * 下行物理帧出口（宿主负责投递：stdio notification / MessagePort / ws）。
   *
   * 逻辑帧 fallback 会绕过 1MiB 上限、分片和接收端原子组装边界；因此生产
   * host 与测试 host 都必须显式接收 physical wire，类型层不再允许退回逻辑帧。
   */
  emitWireFrame(frame: RoutedTopicWireFrame): void;
  /** 当前进程 live ingest 的无正文事实；不缓存、不进入 topic replay。 */
  emitConversationTelemetryFact?(fact: ConversationTelemetryFact): void;
  emitLocalTtftFacts?(facts: import("@zcode/shared").LocalTtftFacts): void;
  /** 当前进程 live request_access 权限事实；不缓存、不进入 topic replay。 */
  emitCuaPermissionObservation?(observation: CuaPermissionObservation): void;
  /**
   * sessions-index：会话 → 所属 workspaceId（列表 topic 的分桶键）。
   * 未实现（旧宿主）→ sessions-index 路径整体不激活（no-op），不影响 conversation。
   */
  getSessionWorkspaceId?(sessionId: string): string | null;
  /** sessions-index：会话的列表用元信息（createdAt/父会话/最后活动时刻）。 */
  getSessionIndexMeta?(sessionId: string): {
    createdAt: number;
    lastActivityAt: number;
    timelineActivityAt?: number;
    parentSessionId?: string;
  } | null;
  /**
   * config 种子：会话 runtime 的当前真值（模型选型/思考深度/协作模式）。
   * 投影初值不能写死空值——runtime 的启动默认模型、项目持久化 mode 偏好、历史会话
   * resume 恢复的上次选型都只活在 runtime 里（ModelSelected 仅在 switchModelConfig 后
   * 补发，日志里可能根本没有），种子是它们进投影的唯一通道。
   * 会话不在册返回 null（gateway 跳过，保持空初值）；未实现（旧宿主/测试桩）同。
   */
  getSessionConfigSeed?(sessionId: string): SessionConfigSeed | null;
  /** 只读会话创建期 App 开关，不读取实时设置或推断 Memory 工具使用。 */
  getSessionMemoryEnabled?(sessionId: string): boolean | undefined;
  /**
   * 冷恢复 usage 种子：transcript 合成路径可能只能生成 0/默认窗口的占位
   * ModelComplete；宿主可从持久化 assistant tokens / runtime snapshot 提供真实水位。
   * 未实现时保持事件日志归约结果。
   */
  getSessionUsageSeed?(
    sessionId: string,
  ): Promise<SessionUsageSeed | null> | SessionUsageSeed | null;
  /** sessions-index：某 workspace 下当前在册的会话 id（冷启动 snapshot 用）。 */
  listWorkspaceSessionIds?(workspaceId: string): string[];
  /**
   * sessions-index：draft 判定——deferred 持久化且未发首条输入的会话不进列表。
   * 旧 workspace prepare 路径会预建 deferred 会话（历史上列表读 sqlite、
   * deferred 不落盘故不可见）；sessions-index 从活注册表派生后这些幽灵 draft 会
   * 以「新任务」出现在侧栏。首条 sendText 把 persistence 提升为 immediate 后，
   * 事件流自然触发 fanOutToIndex 使会话入列。未实现（旧宿主/测试桩）→ 不过滤。
   */
  isDraftSession?(sessionId: string): boolean;
  /**
   * sessions-index：从持久化 store 直接构造某 workspace 全部会话的轻量摘要（冷启动种子）。
   * 未加载（无 live publisher）的会话靠它进列表；已加载的会话由 gateway 用 live 投影覆盖。
   * store 读取是异步的，故允许返回 Promise（gateway 订阅时 await；同步 stub 直接返回数组）。
   */
  getStoredSessionSummaries?(workspaceId: string): Promise<SessionSummary[]> | SessionSummary[];
  /**
   * sessions-index：把「最后一轮是否有计划卡」的描边提示落盘。冷启动种子不读正文，
   * 未加载会话的描边只能靠这次持久化恢复；gateway 只在值相对已发布基线翻转时调用。
   * 提示性事实：宿主写失败只记日志，不得反向影响投影或发布。
   */
  persistLastTurnPlanCard?(sessionId: string, lastTurnHasPlanCard: boolean): void;
  /**
   * 3.3.6 远端历史兼容：用精确 task allowlist 幂等认领后返回严格 identity 摘要。
   * 非远端 workspace 返回 null；失败可降级为空数组，后续携带 allowlist 的订阅会重试。
   */
  refreshLegacySessionSummaries?(
    workspaceId: string,
    legacyTaskIds: readonly string[],
  ): Promise<SessionSummary[] | null> | SessionSummary[] | null;
  /**
   * workspace-config：某 workspace 的配置目录（config options + slash 命令）。
   * 订阅时的种子与 invalidateWorkspaceConfig 重拉都走这里。
   * 未实现（旧宿主 / 测试桩）→ workspace-config 路径退化为空目录快照。
   */
  getWorkspaceConfig?(
    workspaceId: string,
  ): Promise<WorkspaceConfigState | null> | WorkspaceConfigState | null;
  readBackgroundBashOutput?(sessionId: string, workId: string): Promise<BackgroundBashOutputResult>;
  /**
   * 沙盒控制台只读快照（存在性 + 执行行 + console 窗口）。
   * 可选能力：旧宿主缺席时网关回 unsupported，不抛错。
   */
  readSandboxConsole?(sessionId: string): Promise<SandboxConsoleResult>;
  /**
   * 沙盒活实例存在性投影（状态面板「沙盒」分区门控用轻量查询）。
   * 可选能力：旧宿主缺席时网关回 unsupported，不抛错。
   */
  readSandboxStatus?(sessionId: string): Promise<SandboxStatusResult>;
  /** 按 session ID 扫描该会话及子代理的 YCode 管理产物。 */
  readSessionStorageUsage?(sessionId: string): Promise<V4ConversationSessionStorageResult>;
  /** 持久关闭当前会话的占用提示。 */
  dismissSessionStorageWarning?(sessionId: string): Promise<void>;
  /** 会话产物安全清理：activity 检查 + adapter 白名单删除组合。 */
  cleanupSessionArtifacts?(
    sessionId: string,
    input: { mode: "before" | "archived"; before?: string; preserveModelTrajectory: boolean },
  ): Promise<V4SessionArtifactCleanupResult>;
  /**
   * 进程清理钩子（server.disposeProjections → gateway.dispose 调用）：停止接受
   * 新的占用/关闭/清理查询并中止在途扫描，退出不为等扫描延长。
   */
  disposeStorageWarningHost?(): void;
  /**
   * 会话运行时清理钩子（docs/specs/cold-resume-material-dedup.md）：网关在
   * disposeSession/deactivateSession（cleanupSessionRuntime）时按会话回调删除
   * bridge 的恢复材料作用域；gateway.dispose() 另经 disposeResumeMaterialScope
   * 全量释放。未注册时保留既有成功消费删除语义（兼容测试夹具）。
   */
  disposeSessionMaterial?(sessionId: string): void;
  disposeResumeMaterialScope?(): void;
  /** 执行 accepted 命令的副作用；返回值进 ACK.result（fork/createSession 带 sessionId）。 */
  executeCommand(
    envelope: CommandEnvelope,
    admission?: { admissionSeq: number; admittedAt: number; queueItemId: string },
  ): Promise<CommandResult | undefined>;
  /** 输入命令执行前先落 durable admission；返回同一份完整 intent 供 inbox pin。 */
  admitCommandInput?(
    envelope: CommandEnvelope,
    admission: { admissionSeq: number; admittedAt: number; queueItemId: string },
  ): Promise<ConversationInputIntent | null>;
  cancelCommandInput?(
    envelope: CommandEnvelope,
    queueItemId: string,
    reason: string,
  ): Promise<void>;
  /** projection 运行中越过 16MiB 时终止当前 turn；同一 fault 周期由 gateway 保证只调用一次。 */
  terminateTurnForProjectionFault?(
    sessionId: string,
    reasonCode: "proto.payloadTooLarge",
  ): Promise<void> | void;
  /** commands/query 持久化 fallback；四个来源必须按 sourceCommandId 精确命中。 */
  lookupTranscriptCommand?(key: CommandKey): Promise<CommandAck | null> | CommandAck | null;
  lookupTimelineCommand?(key: CommandKey): Promise<CommandAck | null> | CommandAck | null;
  lookupChildCommand?(key: CommandKey): Promise<CommandAck | null> | CommandAck | null;
  lookupDiscardedCommand?(key: CommandKey): Promise<CommandAck | null> | CommandAck | null;
  /** transcript 原子 promotion 后同步失效旧 lazy seed，再解除 CommandInbox live pin。 */
  invalidatePersistentCommandFacts?(sessionId: string): void;
  /** canonical goal complete 已进入 projection；宿主副作用必须 detached，禁止阻塞 ingest。 */
  onTargetCompleted?(sessionId: string, event: SessionEvent): void;
  /** 完整 chunk transaction commit 后一次性写 session artifact。 */
  putSessionAttachment?(
    sessionId: string,
    input: { fileName: string; mime: string; bytes: Uint8Array },
  ): Promise<{ ref: string }>;
  /** 已发送 image/video/PDF 只读查询；gateway 完成 row/ref 授权后才允许进入宿主。 */
  readSessionAttachment?(
    sessionId: string,
    input: {
      ref: string;
      mime: string;
      maxBytes: number;
      messageId?: string;
      attachmentIndex?: number;
    },
  ): Promise<{ bytes: Uint8Array; mediaType: string }>;
  /** Share 选择阶段的 userInput 附件 metadata stat；gateway 先完成 row/index 授权。 */
  statSessionAttachment?(
    sessionId: string,
    input: {
      ref: string;
      mime: string;
      messageId?: string;
      attachmentIndex?: number;
    },
  ): Promise<{ totalBytes: number; mediaType: string; mtimeMs?: number }>;
  /** Desktop local 已发送视频路径；gateway 完成 row/index 授权后才允许进入宿主。 */
  resolveSessionAttachmentPreviewSource?(
    sessionId: string,
    input: {
      ref: string;
      mime: string;
      messageId?: string;
      attachmentIndex?: number;
    },
  ): Promise<V4AttachmentPreviewSourceResult>;
  getConversationFileChanges?(
    sessionId: string,
    targetRowId: number,
    messageIds: string[],
    targetTurnId: TurnId | null,
  ): Promise<V4ConversationFileChangesResult>;
  previewConversationFileRewind?(
    sessionId: string,
    targetRowId: number,
    messageIds: string[],
    targetTurnId: TurnId | null,
  ): Promise<V4ConversationFileRewindPreviewResult>;
  /**
   * 会话计划目录条目（一条计划文件一条，已按创建时间降序）。
   *
   * 读计划目录是运行时的知识（`workspaceRoot` 与会话计划子目录的位置），所以目录查询经
   * 宿主转发给 runtime，而不是由 gateway 去碰文件系统。缺席 = 该会话没有文件系统通道
   * （沙箱 / 无 FS 嵌入），gateway 据此回结构化能力不支持错误。
   */
  listSessionPlanEntries?(sessionId: string): Promise<readonly V4ConversationPlanEntry[]>;
  /**
   * workflow run 的事件日志分页（详情页审计面）。缺席 = 该会话 runtime 没有这个能力
   * （dwf journal 不可用 → run service 整个没构造），gateway 据此回结构化能力不支持错误。
   */
  listDynamicWorkflowRunEvents?(
    sessionId: string,
    input: { runId: string; afterSequence?: number; limit?: number },
  ): Promise<DynamicWorkflowRunEvent[]>;
  /**
   * dwf run 的枚举面（重启后的发现查询）。
   * 缺席条件同 {@link listDynamicWorkflowRunEvents}。
   */
  listDynamicWorkflowRuns?(
    sessionId: string,
    input: { limit?: number },
  ): Promise<DynamicWorkflowRunSessionSummary[]>;
  /**
   * workflow run 的**用户面产物**读面。三条一起在场、
   * 一起缺席（app 侧同一个条件注册）。缺席条件同 {@link listDynamicWorkflowRunEvents}。
   *
   * ⚠ 术语：artifact = 脚本经 `artifact.*` 发布给用户看的产出，不是 run 的顶层返回值。
   */
  listDynamicWorkflowRunArtifacts?(
    sessionId: string,
    input: { runId: string },
  ): Promise<readonly DynamicWorkflowRunArtifact[] | undefined>;
  listDynamicWorkflowRunArtifactItems?(
    sessionId: string,
    input: { runId: string; artifactId: string; afterSequence?: number; limit: number },
  ): Promise<readonly DynamicWorkflowRunArtifactItem[]>;
  readDynamicWorkflowRunArtifact?(
    sessionId: string,
    input: { runId: string; artifactId: string; version: number },
  ): Promise<DynamicWorkflowRunArtifactBytes | undefined>;
  /**
   * workflow run 的工作区 transcript：两条一起在场、
   * 一起缺席。授权在宿主侧（run 属于本会话）；拒绝与未知都回 `undefined`。
   */
  listDynamicWorkflowRunWorkspaceNodes?(
    sessionId: string,
    input: { runId: string },
  ): Promise<readonly DynamicWorkflowRunWorkspaceNode[] | undefined>;
  readDynamicWorkflowRunNodeResult?(
    sessionId: string,
    input: { runId: string; siteId: string; ordinal: number; maxBytes: number },
  ): Promise<DynamicWorkflowRunWorkspaceNodeResult | undefined>;
  /**
   * hydration：读取 session 的持久化事件用于冷订阅重建投影（fork child / resume /
   * app-restart）。`synthesized=true` 表示事件日志覆盖不了 transcript，events 是从
   * transcript 反向合成的——此时即便已有 cold publisher（fork resume 的 ingest 抢先
   * 建的）也要**重建**，否则历史不进投影。`synthesized=false`（完整事件日志）则保留
   * 已有 live publisher（流式不能被重建打断）。未实现（旧宿主）冷订阅退化为空投影。
   */
  loadPersistedEvents?(sessionId: string): Promise<PersistedEventsLoadResult>;
  /**
   * raw seq 缺口回填的轻量通道（docs/specs/cold-resume-material-dedup.md）：
   * 只取内存事件快照 + dwf/planFile 补充，不读 durable transcript、不算
   * artifact 摘要 / usage / subagent 种子——回填只消费事件，完整物化的成本
   * 对它全是浪费。宿主未实现时回退 loadPersistedEvents（旧宿主兼容）。
   */
  loadConversationMemoryEvents?(sessionId: string): Promise<PersistedEventsLoadResult>;
  /** 仅用于低频生命周期和恢复裁决；高频 event/stream trace 禁止走生产日志。 */
  onDebug?(message: string): void;
  onError?(scope: string, error: unknown, context?: V4GatewayErrorContext): void;
}

interface ConversationV4GatewayOptions {
  now?: () => number;
  /** logEpoch 生成器（默认进程内随机；测试注入固定值保证确定性）。 */
  createLogEpoch?: (sessionId: string) => string;
  /** raw seq 空洞确认窗口（测试注入小值，避免用例真的等两秒）。 */
  rawSequenceGapToleranceMs?: number;
  /** control reservation 卡死判定窗口（测试注入小值，避免用例真的等三十秒）。 */
  stuckControlReservationMs?: number;
  /** sessions-index activity-only 帧的合并窗口（测试注入小值；见 docs/specs/sessions-index-activity-flush-coalescing.md）。 */
  sessionsIndexActivityFlushWindowMs?: number;
}

interface FlushState {
  sessionId: string;
  topic: string;
  subscriptionId: string;
  connectionId: string;
  deliveryProfile: "continuous" | "replayable";
  flushWindowMs: number;
  timer: ReturnType<typeof setTimeout> | null;
}

interface HydrationBuffer {
  cancelled: boolean;
  eventIds: Set<string>;
  rawEvents: SessionEvent[];
}

interface RawSequenceState {
  /** 已经由 cold snapshot 或 live replay 消费的 runtime raw cursor。 */
  sourceEventSeq: number;
  /** transportSeq = rawSeq + offset；遇到 sequence=0 时会向前校正。 */
  offset: number;
  lastTransportSeq: number;
  seenEventIds: Set<string>;
  /** publisher 已成功 apply 的 event；runtime sink 已看见但仍在 gap buffer 的不在此集合。 */
  appliedEventIds: Set<string>;
  /** publisher apply 失败事实；临时 sink 迟到注册 waiter 时也必须立即 reject。 */
  failedEventById: Map<string, Error>;
  /** notify sink 可乱序；只有从 sourceEventSeq+1 连续时才可向投影 drain。 */
  pendingByRawSeq: Map<number, SessionEvent>;
  /** synthesized hydration 重建投影时，补回持久读取边界之后已经到达的 raw 事实。 */
  recentRawEventsById: Map<string, SessionEvent>;
  /**
   * 空洞状态。pendingByRawSeq 非空即说明 raw seq 不连续——正常乱序会在同一 tick 内
   * drain 干净，留下的都是真正缺失的序号。detectedAt 只用于确认「缺失是否已不可逆」，
   * 不是轮询或超时兜底。
   */
  gapMissingRawSeq: number | null;
  gapDetectedAt: number | null;
  gapTimer: ReturnType<typeof setTimeout> | null;
  /** 一次性：同一会话只报一次空洞现场，避免每次新事件重复刷同一条故障。 */
  gapReported: boolean;
  /**
   * 序号已被 eventStore 消耗、但投影 apply 失败而没有落地的事件。
   *
   * 这类事件不构成 raw seq 空洞——sourceEventSeq 已正常前移，pendingByRawSeq 是空的，
   * 所以缺口检测看不见它们。但投影确实缺了一段事实，和空洞的后果一样：会话会停在
   * 缺口之前的快照上。必须单独记账，否则「A 与 F 之间丢事件」这一整类缺陷不可见。
   */
  undeliveredEventIds: Set<string>;
  undeliveredEventCount: number;
  /** 一次性：undelivered 现场与 gap 现场各报一次，互不覆盖。 */
  undeliveredReported: boolean;
}

interface ProjectionEventCommitWaiter {
  resolve(): void;
  reject(error: Error): void;
}

const PROJECTION_EVENT_COMMIT_TIMEOUT_MS = 25_000;
const MAX_TELEMETRY_EVENT_IDS = 2_000;
/** detached subagent child 终态后无订阅者时，publisher 由低频 tick 释放前的保留时长。 */
const DETACHED_CHILD_PUBLISHER_GRACE_MS = 120_000;
/**
 * sessions-index activity-only 帧的合并窗口：活动事件（turn/tool）只推进
 * lastActivityAt 时，侧栏列表帧在窗口内合并直发，而不是逐事件同步 flush。
 * 可见变化（phase/描边/interaction 等）不经过本窗口，保持立即直发。
 * 见 docs/specs/sessions-index-activity-flush-coalescing.md。
 */
const DEFAULT_SESSIONS_INDEX_ACTIVITY_FLUSH_WINDOW_MS = 500;
/**
 * raw seq 空洞的确认窗口。notify sink 允许乱序（事件各自 await 持久化后再投递），
 * 正常乱序会在同一批里被 drain 干净；能滞留到窗口之后的缺失序号才是真空洞。
 * 窗口只用来区分这两者，不作为重试节奏：每个会话一个定时器，补齐即撤销。
 */
const RAW_SEQUENCE_GAP_TOLERANCE_MS = 2_000;

/**
 * control reservation 滞留多久才算卡死（诊断阈值，不是修复）。
 *
 * 超过它仍然没被 commit，说明 outbox 条目在 admission 前就被删掉了——该订阅的
 * inFlight 永久卡死，列表定格在最后一帧。取 30s 是为了不把慢连接误判成故障：
 * 正常 ACK 往返远小于此。
 */
const STUCK_CONTROL_RESERVATION_MS = 30_000;

class ProjectionEventCommitWaitError extends Error {
  constructor(
    readonly reasonCode:
      | "fault.projectionEventCommit.aborted"
      | "fault.projectionEventCommit.applyFailed"
      | "fault.projectionEventCommit.disposed"
      | "fault.projectionEventCommit.gatewayDisposed"
      | "fault.projectionEventCommit.rehydrated"
      | "fault.projectionEventCommit.timeout",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ProjectionEventCommitWaitError";
  }
}

/**
 * server 内部分派结果：initial frame 只供 request-scoped post-response outbox
 * 消费，公共 JSON-RPC result schema 始终严格为 `{ ack }`。
 */
interface V4SubscribeDispatchResult<TFrame> {
  ack: SubscribeAck & { openTiming?: ConversationOpenTiming };
  initialFrame: TFrame | null;
  initialWires: RoutedTopicWireFrame[];
  commit(): boolean;
}

function encodeReservedTopicFrame(
  reservation: TopicFrameReservation<RoutedTopicFrame>,
): RoutedTopicWireFrame[] {
  return encodeTopicWireFrames(reservation.frame, {
    deliveryKind: reservation.deliveryKind,
    topic: reservation.frame.topic,
    subscriptionId: reservation.frame.subscriptionId,
    logicalFrameId: reservation.logicalFrameId,
    logicalFrameOrdinal: reservation.logicalFrameOrdinal,
    measurePhysicalFrameBytes: (wire) => measureTopicNotificationEnvelopeBytes(wire).maxBytes,
    // measure 即三层闭式形状，授权预算搜索走纯算术估算；逐片 fail-closed 实测保留。
    useClosedFormEnvelopeEstimate: true,
  }) as RoutedTopicWireFrame[];
}

function subscriptionRouteKey(topic: string, subscriptionId: string, connectionId: string): string {
  return `${topic}\0${subscriptionId}\0${connectionId}`;
}

function defaultLogEpoch(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function artifactRefBelongsToSession(ref: string, sessionId: string): boolean {
  if (!isToolArtifactUri(ref)) return false;
  try {
    return decodeURIComponent(new URL(ref).hostname) === sessionId;
  } catch {
    return false;
  }
}

/** 附件在文件系统层「确定不存在」的错误码集合。 */
const MISSING_ATTACHMENT_FS_CODES = new Set<FileSystemErrorCode>([
  "not_found",
  "is_directory",
  "not_file",
]);

/**
 * 会改变「最后一个 assistant response 是否有计划卡」的流式事件。
 *
 * 响应边界（text_start / reasoning_start / reasoning_phase_start / 任意工具的
 * tool_input_start）必须立即重算：后续响应一开始，旧计划卡的锚点就失效了。
 * 计划工具的 tool_input_delta / tool_input_end 要更新流式半成卡；其他工具的增量
 * 不改计划行内容，不能按 token 触发全量摘要。text_delta / reasoning_delta 只改正文，
 * 不改变身份与计划内容，等下一个边界或非流式事件即可。
 */
const PLAN_RING_STREAMING_KINDS: ReadonlySet<ModelStreamingKind> = new Set([
  "text_start",
  "reasoning_start",
  "reasoning_phase_start",
  "tool_input_start",
  "tool_call",
]);

/**
 * 把 host / FileSystemPort 抛出的错误归一成带稳定码的附件 fault。
 * host 已经给出结构化 fault 码时原样透传，其余按 FileSystemPortError.code 判定；
 * 都不匹配则保持原错误，让上层按「未知」处理，而不是猜成确定分类。
 */
function toShareStatFault(error: unknown): unknown {
  if (readZCodeAttachmentFaultCode(error)) return error;
  if (isFileSystemPortError(error) && MISSING_ATTACHMENT_FS_CODES.has(error.code)) {
    return new ZCodeAttachmentFaultError(ZCODE_ATTACHMENT_FAULT_CODES.shareStatNotFound, {
      cause: error,
    });
  }
  return error;
}

export class ConversationV4Gateway {
  private readonly publishers = new Map<string, ConversationTopicPublisher>();
  /**
   * 流式事件 fan-out 的变化门控：publisher → 最近一次成功发布到 sessions-index 的
   * `lastTurnHasPlanCard`。只缓存传输侧已发布值，不是第二份业务事实；字段真值仍由
   * `ProductProjection` 行窗口 + shared 纯判据派生。
   */
  private readonly lastPublishedPlanRing = new WeakMap<ConversationTopicPublisher, boolean>();
  /**
   * 已开始流式输入的计划工具 id。`tool_input_delta` 不带 toolName，且普通工具增量频繁；
   * 只对这里登记过的计划工具增量重算，避免每个工具 token 都跑一遍摘要。
   */
  private readonly streamingPlanToolIds = new WeakMap<ConversationTopicPublisher, Set<string>>();
  /**
   * 最近一次已发布摘要对应的 assistant response 身份。
   *
   * `text_delta` / `reasoning_delta` 在缺 start 时也能由投影自开新行；只看事件 kind 会
   * 跳过这次身份变化，让旧计划描边一直留到下一个边界事件。门控优先比较事件自带的
   * `assistantMessageId`（O(1)，与投影行身份同源）；旧事件缺 id 时才退回 projection
   * 行窗口 + shared `resolveLastAssistantResponseId`，避免每个 token 扫全窗口。
   */
  private readonly lastPlanRingResponseId = new WeakMap<
    ConversationTopicPublisher,
    { responseId: string | undefined }
  >();
  /** sessions-index：workspaceId → 列表 publisher（与 conversation 并列，独立 seq/logEpoch）。 */
  private readonly indexPublishers = new SessionsIndexPublisherRegistry();
  /** workspace-config：workspaceId → 配置目录 publisher（conflated 整体替换态）。 */
  private readonly configPublishers = new Map<string, WorkspaceConfigPublisher>();
  /** 已完成首次 hydration 的 session（避免重复重建 / 双计，见 hydratePublisher）。 */
  private readonly hydratedSessions = new Set<string>();
  /**
   * 首次 hydration 的 synthesized 结果（transcript 反向合成 = 投影以持久转录为权威）。
   * raw seq 回填据此决定是否可以信任内存事件流；该状态与 hydratedSessions 同生命周期。
   */
  private readonly synthesizedHydrations = new Set<string>();
  /** 首次 hydration 按 session 单飞；并发 pane 共享同一份重建结果。 */
  private readonly hydrationInFlight = new Map<string, Promise<ConversationTopicPublisher>>();
  /** cold activation 到 hydration 的 READY 水位；只阻塞本次恢复期间的 command/query。 */
  private readonly readyFlights = new Map<string, Promise<ConversationTopicPublisher>>();
  /** load await 窗口内的 raw accepted events；重建后按 cursor/eventId 补回。 */
  private readonly hydrationBuffers = new Map<string, HydrationBuffer>();
  /** transcript 合成序列与 runtime raw 序列之间的 per-session 单调映射。 */
  private readonly rawSequenceStates = new Map<string, RawSequenceState>();
  /** connection-independent；command admission 与 transport subscription 生命周期解耦。 */
  private readonly projectionEventCommitWaiters = new Map<
    string,
    Map<string, Set<ProjectionEventCommitWaiter>>
  >();
  /** 没有独立 bootstrap record、但由父 runtime 持续转发 raw events 的 live child。 */
  private readonly detachedLiveSessions = new Set<string>();
  /**
   * detached subagent child 的父 record 归属与终态时间。child 没有自己的 record，publisher 只能随父 record 释放，
   * 或在 turn 结束且无订阅者、超过 grace 后由低频 tick 释放；否则会驻留到进程退出。
   */
  private readonly detachedChildParent = new Map<string, string>();
  private readonly detachedChildrenByParent = new Map<string, Set<string>>();
  private readonly detachedTerminalAt = new Map<string, number>();
  /** 冷恢复协调器（既有 activation 单飞 + 错误分型）。 */
  private readonly coldResume: ColdSessionResumeCoordinator;
  /** workspaceId → sessions-index pending activity-only 合并窗口定时器。 */
  private readonly indexFlushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** 订阅 → flush 调度状态（publisher 内部不持有定时器，调度归网关）。 */
  private readonly flushStates = new Map<string, FlushState>();
  /** ACK/outbox 尚未 admission 的 control reservation 禁止被 online flush 抢先发送。 */
  private readonly controlReservations = new WeakSet<object>();
  /**
   * control reservation 加入时刻。用于把「在飞期间的正常抑制」与「commit 永远没被
   * 调用导致的永久卡死」区分开——两者的代码路径都是 `emitReservation` 里那行静默
   * return，不带时刻就只能靠猜。
   */
  private readonly controlReservationAddedAt = new WeakMap<object, number>();
  /** 已报过卡死的 control reservation，避免每次 flush 重复刷日志。 */
  private readonly stuckControlReservationsReported = new WeakSet<object>();
  /** transport high-water pause 只按 trusted connectionId 隔离，不改变 ingest/publisher 真值。 */
  private readonly pausedConnections = new Set<string>();
  /** 一个越界周期只触发一次 runtime stop；终态事件到达后解除。 */
  private readonly projectionFaultedSessions = new Set<string>();
  private readonly inbox: CommandInbox;
  private readonly attachmentUploads: AttachmentUploadRegistry;
  private readonly binaryReadCache = new Map<string, BinaryReadCacheEntry>();
  private binaryReadCacheBytes = 0;
  private readonly localTtft = new LocalTtftRecorder(
    localTtftNow,
    () => {
      this.host.onError?.(
        "v4.localTtft.completedCapacity",
        new Error("TTFT completed record capacity exceeded"),
      );
    },
    (facts) => {
      const parsed = localTtftFactsSchema.safeParse(facts);
      if (parsed.success) this.host.emitLocalTtftFacts?.(parsed.data);
    },
  );
  private readonly attachmentPruneTimer: ReturnType<typeof setInterval>;
  private readonly now: () => number;
  private readonly createLogEpoch: (sessionId: string) => string;
  private readonly rawSequenceGapToleranceMs: number;
  private readonly stuckControlReservationMs: number;
  /** sessions-index activity-only 帧合并窗口（测试可注入小值）。 */
  private readonly sessionsIndexActivityFlushWindowMs: number;
  private readonly telemetryNormalizer = new ConversationTelemetryFactNormalizer();
  private readonly cuaPermissionNormalizer = new CuaPermissionObservationNormalizer();
  private readonly telemetryEventIds = new Set<string>();
  private disposed = false;

  /** session entry 状态变更后的轻量 metadata 更新，不重放 conversation event。 */
  updateSharedContextImport(
    sessionId: string,
    source: ConversationSnapshot["sharedContextImport"],
  ): void {
    const publisher = this.publishers.get(sessionId);
    if (!publisher) return;
    publisher.seedSharedContextImport(source);
    for (const [routeKey, state] of this.flushStates) {
      if (state.sessionId === sessionId) this.scheduleFlush(routeKey, state, publisher);
    }
  }

  constructor(
    private readonly host: V4GatewayHost,
    options: ConversationV4GatewayOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.createLogEpoch = options.createLogEpoch ?? defaultLogEpoch;
    this.rawSequenceGapToleranceMs =
      options.rawSequenceGapToleranceMs ?? RAW_SEQUENCE_GAP_TOLERANCE_MS;
    this.stuckControlReservationMs =
      options.stuckControlReservationMs ?? STUCK_CONTROL_RESERVATION_MS;
    this.sessionsIndexActivityFlushWindowMs =
      options.sessionsIndexActivityFlushWindowMs ?? DEFAULT_SESSIONS_INDEX_ACTIVITY_FLUSH_WINDOW_MS;
    this.coldResume = new ColdSessionResumeCoordinator(host);
    this.inbox = new CommandInbox({
      getRevision: (sessionId) => {
        if (!this.host.sessionExists(sessionId)) return null;
        // 已知会话但尚无事件 → 投影未建，revision 视为 0（draft 起点）。
        return this.publishers.get(sessionId)?.getSnapshot().revision ?? 0;
      },
      getLogEpoch: (sessionId) => this.publishers.get(sessionId)?.getSnapshot().logEpoch ?? null,
      validateRowTarget: (envelope) => {
        const action = rowTargetActionForCommand(envelope.type);
        if (!action || envelope.sessionId === null) return { verdict: "allow" };
        const target = (envelope.payload as { target?: ConversationRowTarget }).target;
        if (!target) return { verdict: "reject", reasonCode: "proto.invalidPayload" };
        const resolution = this.publishers
          .get(envelope.sessionId)
          ?.resolveRowActionTarget(target, action);
        if (!resolution) return { verdict: "stale", reasonCode: "proto.staleTarget" };
        if (resolution.ok) return { verdict: "allow" };
        return resolution.status === "stale"
          ? { verdict: "stale", reasonCode: resolution.reasonCode }
          : { verdict: "reject", reasonCode: resolution.reasonCode };
      },
      lookupTranscriptCommand: (key) => this.host.lookupTranscriptCommand?.(key) ?? null,
      lookupTimelineCommand: (key) => this.host.lookupTimelineCommand?.(key) ?? null,
      lookupChildCommand: (key) => this.host.lookupChildCommand?.(key) ?? null,
      lookupDiscardedCommand: (key) => this.host.lookupDiscardedCommand?.(key) ?? null,
      now: this.now,
    });
    this.attachmentUploads = new AttachmentUploadRegistry({
      now: this.now,
      putSessionAttachment: async (sessionId, input) => {
        if (!this.host.putSessionAttachment) {
          throw new Error("fault.attachment.putUnsupported");
        }
        return this.host.putSessionAttachment(sessionId, input);
      },
    });
    this.attachmentPruneTimer = setInterval(
      () => this.attachmentUploads.pruneExpired(),
      Math.min(30_000, PROTOCOL_V4_LIMITS.attachmentUploadTtlMs),
    );
    (
      this.attachmentPruneTimer as ReturnType<typeof setInterval> & { unref?: () => void }
    ).unref?.();
  }

  setConnectionFlowState(rawParams: unknown): void {
    const params = v4ConnectionFlowParamsSchema.parse(rawParams);
    if (params.state === "closed") {
      this.pausedConnections.delete(params.connectionId);
      this.clearConnectionFlushTimers(params.connectionId);
      this.attachmentUploads.clearConnection(params.connectionId);
      return;
    }
    if (params.state === "saturated") {
      if (this.pausedConnections.has(params.connectionId)) return;
      this.pausedConnections.add(params.connectionId);
      this.clearConnectionFlushTimers(params.connectionId);
      return;
    }
    if (!this.pausedConnections.delete(params.connectionId)) return;
    this.flushConnection(params.connectionId);
  }

  private clearConnectionFlushTimers(connectionId: string): void {
    for (const state of this.flushStates.values()) {
      if (state.connectionId !== connectionId || state.timer === null) continue;
      clearTimeout(state.timer);
      state.timer = null;
    }
  }

  private flushConnection(connectionId: string): void {
    for (const [routeKey, state] of this.flushStates) {
      if (state.connectionId !== connectionId) continue;
      if (state.timer) clearTimeout(state.timer);
      state.timer = null;
      const publisher = this.publishers.get(state.sessionId);
      if (!publisher?.hasSubscription(state.subscriptionId, connectionId)) {
        this.flushStates.delete(routeKey);
        continue;
      }
      const reservation = publisher.reserveFlush(state.subscriptionId);
      if (!reservation) continue;
      try {
        this.emitReservation(reservation);
      } catch (error) {
        reservation.rollback();
        this.host.onError?.("v4.frame.emit", error);
      }
    }
    for (const workspaceId of this.indexPublishers.keys()) {
      this.flushIndex(workspaceId, connectionId);
    }
    for (const workspaceId of this.configPublishers.keys()) {
      this.flushConfig(workspaceId, connectionId);
    }
  }

  /** 权威事件入口：投影推进 + 各订阅者按 profile.flushWindowMs 调度打帧。 */
  ingest(sessionId: string, event: SessionEvent): void {
    if (this.disposed) return;
    const hydrationBuffer = this.hydrationBuffers.get(sessionId);
    if (hydrationBuffer) {
      const eventId = String(event.id);
      if (hydrationBuffer.eventIds.has(eventId)) return;
      // 先记 raw fact；它可能因前序尚未到而暂时不进 publisher。
      hydrationBuffer.eventIds.add(eventId);
      hydrationBuffer.rawEvents.push(event);
    }
    this.emitLiveTelemetryFact(sessionId, event);
    for (const normalizedEvent of this.normalizeRuntimeEventSequence(sessionId, event)) {
      try {
        this.localTtft.event(sessionId, normalizedEvent);
      } catch (error) {
        try {
          this.host.onError?.("v4.localTtft.observe", error);
        } catch {
          /* 诊断回调也不能阻断实际内容。 */
        }
      }
      this.ingestNormalizedEvent(sessionId, normalizedEvent);
    }
  }

  private emitLiveTelemetryFact(sessionId: string, event: SessionEvent): void {
    const eventId = String(event.id);
    // 主 session 与 detached child 各自维护事件序列，eventId 不能假设跨
    // session 全局唯一。旧去重只用 eventId，会把 child 的同号事件误判成主会话重放，
    // 导致前台 Subagent 的真实轮次事实被静默丢弃。
    const telemetryEventKey = `${sessionId}\0${eventId}`;
    if (this.telemetryEventIds.has(telemetryEventKey)) return;
    this.telemetryEventIds.add(telemetryEventKey);
    if (this.telemetryEventIds.size > MAX_TELEMETRY_EVENT_IDS) {
      const oldest = this.telemetryEventIds.values().next().value;
      if (typeof oldest === "string") this.telemetryEventIds.delete(oldest);
    }
    try {
      const config =
        this.publishers.get(sessionId)?.getSnapshot().config ??
        this.host.getSessionConfigSeed?.(sessionId) ??
        undefined;
      const fact = this.telemetryNormalizer.normalize(sessionId, event, {
        memoryEnabled: this.host.getSessionMemoryEnabled?.(sessionId),
        modelName: config?.model,
        modelProvider: config?.provider,
      });
      if (fact) {
        this.host.emitConversationTelemetryFact?.(fact);
      }
    } catch (error) {
      // 轮次事实绝不能反向阻断 conversation 投影；严格 schema 失败只记录诊断。
      this.host.onError?.("v4.telemetry.normalize", error);
    }
    try {
      const observation = this.cuaPermissionNormalizer.normalize(sessionId, event);
      if (observation) this.host.emitCuaPermissionObservation?.(observation);
    } catch (error) {
      // 权限观察只是 live UI 提示，schema 或投影异常不能阻断 conversation 主链路。
      this.host.onError?.("v4.cuaPermissionObservation.normalize", error);
    }
  }

  /** 等待指定 raw event 真正完成 reorder drain + publisher projection apply。 */
  waitForProjectionEventCommit(
    sessionId: string,
    eventId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<void> {
    if (this.disposed) {
      return Promise.reject(
        new ProjectionEventCommitWaitError(
          "fault.projectionEventCommit.gatewayDisposed",
          "conversation gateway is disposed",
        ),
      );
    }
    const state = this.getOrCreateRawSequenceState(sessionId);
    if (state.appliedEventIds.has(eventId)) return Promise.resolve();
    const failed = state.failedEventById.get(eventId);
    if (failed) return Promise.reject(failed);
    if (options.signal?.aborted) {
      return Promise.reject(
        new ProjectionEventCommitWaitError(
          "fault.projectionEventCommit.aborted",
          `projection event commit wait aborted: ${eventId}`,
          { cause: options.signal.reason },
        ),
      );
    }
    return new Promise<void>((resolve, reject) => {
      const byEvent = this.projectionEventCommitWaiters.get(sessionId) ?? new Map();
      this.projectionEventCommitWaiters.set(sessionId, byEvent);
      const waiters = byEvent.get(eventId) ?? new Set();
      byEvent.set(eventId, waiters);
      let settled = false;
      const cleanup = () => {
        clearTimeout(timeout);
        options.signal?.removeEventListener("abort", onAbort);
        waiters.delete(waiter);
        if (waiters.size === 0) byEvent.delete(eventId);
        if (byEvent.size === 0) this.projectionEventCommitWaiters.delete(sessionId);
      };
      const waiter: ProjectionEventCommitWaiter = {
        resolve: () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        },
        reject: (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      };
      const onAbort = () => {
        // 只 reject 当前 waiter 会让 raw gap 中的 TurnStarted 继续存活；
        // command 已 cancelled 后补齐 gap，迟到事件仍会进入 canonical projection。
        // event failure 必须固化到 sequence state，后续 drain 只推进 cursor、不再 apply。
        this.rejectProjectionEventCommit(
          sessionId,
          eventId,
          new ProjectionEventCommitWaitError(
            "fault.projectionEventCommit.aborted",
            `projection event commit wait aborted: ${eventId}`,
            { cause: options.signal?.reason },
          ),
        );
      };
      const timeout = setTimeout(() => {
        this.rejectProjectionEventCommit(
          sessionId,
          eventId,
          new ProjectionEventCommitWaitError(
            "fault.projectionEventCommit.timeout",
            `projection event commit wait timed out: ${eventId}`,
          ),
        );
      }, PROJECTION_EVENT_COMMIT_TIMEOUT_MS);
      timeout.unref?.();
      waiters.add(waiter);
      options.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** 授权已经提交到任务事务，失败重试必须重放权威日志，不能再次提权或丢弃提交事实。 */
  async waitForPermissionGrantCommit(sessionId: string, eventId: string): Promise<void> {
    const state = this.getOrCreateRawSequenceState(sessionId);
    if (state.failedEventById.has(eventId)) {
      const event = state.recentRawEventsById.get(eventId);
      if (
        event?.type !== SessionEventType.SessionModeChanged ||
        !(event.payload as { permissionGrant?: unknown }).permissionGrant
      ) {
        throw new Error("Permission grant event unavailable for recovery");
      }
      await this.hydrationInFlight.get(sessionId);
      this.hydratedSessions.delete(sessionId);
      this.synthesizedHydrations.delete(sessionId);
      await this.hydratePublisher(sessionId, true);
    }
    await this.waitForProjectionEventCommit(sessionId, eventId);
  }

  private ingestNormalizedEvent(sessionId: string, event: SessionEvent): void {
    const publisher = this.ensurePublisher(sessionId);
    const promotedQueueRemoval =
      event.type === SessionEventType.TurnSteerDiscarded &&
      (event.payload as { reason?: string }).reason === "promoted";
    const removedQueueItems =
      event.type === SessionEventType.TurnSteerDrained ||
      event.type === SessionEventType.TurnSteerDiscarded
        ? ((event.payload as { pendingInputIds?: string[] }).pendingInputIds ?? []).flatMap(
            (queueItemId) => {
              const item = publisher
                .getSnapshot()
                .queue.items.find((candidate) => candidate.queueItemId === queueItemId);
              return item ? [item] : [];
            },
          )
        : [];
    try {
      // 活动版本与正文同帧：先取一次宿主事实，再连同该事件一起提交。
      // 无 record 的 detached child 不伪造版本（不能拿 gateway 时钟冒充会话活动）。
      const observedLastActivityAt = this.host.getSessionIndexMeta?.(sessionId)?.lastActivityAt;
      publisher.ingest(
        event,
        observedLastActivityAt === undefined ? {} : { lastActivityAt: observedLastActivityAt },
      );
    } catch (error) {
      // 序号已被 eventStore 消耗，投影却没接住。这一条不构成 raw seq 空洞
      // （sourceEventSeq 已前移、pendingByRawSeq 为空），缺口检测看不见它，
      // 所以必须在这里单独记账，否则「A 与 F 之间丢事件」整类缺陷不可见。
      this.recordUndeliveredEvent(sessionId, event, error);
      const commitError =
        error instanceof ProjectionEventCommitWaitError
          ? error
          : new ProjectionEventCommitWaitError(
              "fault.projectionEventCommit.applyFailed",
              `projection failed to apply event ${String(event.id)}`,
              { cause: error },
            );
      this.rejectProjectionEventCommit(sessionId, String(event.id), commitError);
      if (!(error instanceof ProjectionPayloadTooLargeError)) throw error;
      this.host.onError?.("v4.projection.payloadTooLarge", error);
      if (!this.projectionFaultedSessions.has(sessionId)) {
        this.projectionFaultedSessions.add(sessionId);
        void Promise.resolve(
          this.host.terminateTurnForProjectionFault?.(sessionId, error.reasonCode),
        ).catch((terminateError) => {
          this.host.onError?.("v4.projection.terminate", terminateError);
        });
      }
      return;
    }
    this.resolveProjectionEventCommit(sessionId, String(event.id));
    if (
      event.type === SessionEventType.TargetChanged &&
      (event.payload as TargetChangedPayload).target?.status === "complete"
    ) {
      try {
        this.host.onTargetCompleted?.(sessionId, event);
      } catch (error) {
        this.host.onError?.("v4.projection.targetCompleted", error);
      }
    }
    if (event.type === SessionEventType.TurnComplete || event.type === SessionEventType.TurnError) {
      this.projectionFaultedSessions.delete(sessionId);
    }
    if (event.type === SessionEventType.TurnSteerQueued) {
      const queueItemId = (event.payload as { pendingInputId?: string }).pendingInputId;
      const item = queueItemId
        ? publisher
            .getSnapshot()
            .queue.items.find((candidate) => candidate.queueItemId === queueItemId)
        : undefined;
      if (item) this.inbox.pinLiveInput(sessionId, item);
    }
    if (!promotedQueueRemoval) {
      if (removedQueueItems.length > 0) {
        // delete/clear 已先把 durable session_input 写成 cancelled，但本 session
        // 的 persistent command index 可能缓存过旧空结果。必须先失效再解除 live pin，
        // 否则 LRU 淘汰后同 commandId 查询仍可能 unknown 并被重复执行。
        this.host.invalidatePersistentCommandFacts?.(sessionId);
      }
      for (const item of removedQueueItems) {
        this.inbox.releaseLiveInput({
          sessionId,
          commandId: item.sourceCommandId,
        });
      }
    }
    if (event.type === SessionEventType.SessionInputPromoted) {
      const sourceCommandId = (event.payload as { sourceCommandId?: string }).sourceCommandId;
      if (sourceCommandId) {
        // persistent index 可能早于本条 user message 被 query 过；先失效再解 pin，
        // 后续 LRU 淘汰回源时才能重读刚提交的 transcript，而不是命中旧空 seed。
        this.host.invalidatePersistentCommandFacts?.(sessionId);
        this.inbox.releaseLiveInput({ sessionId, commandId: sourceCommandId });
      }
    }
    // assistant 守恒：投影拒收了正文流（订阅中途建 publisher、错过
    // TurnStarted 的典型形态）→ 撤销 hydrated 标记，下次订阅强制从持久事实重新
    // hydration 补齐缺段——静默丢会让内容缺失直到用户手动刷新才恢复。
    if (publisher.getDroppedContentStreamEventCount() > 0 && this.hydratedSessions.has(sessionId)) {
      this.hydratedSessions.delete(sessionId);
      // assistant 守恒触发的强制重建会让 synthesized 状态在重建时重写；先按未知处理。
      this.synthesizedHydrations.delete(sessionId);
      this.host.onError?.(
        "v4.assistantConservation",
        new Error(
          `projection dropped content stream events for session ${sessionId}; scheduling re-hydration`,
        ),
      );
    }
    for (const [routeKey, state] of this.flushStates) {
      if (state.sessionId !== sessionId) continue;
      this.scheduleFlush(routeKey, state, publisher);
    }
    // sessions-index fan-out（防御式：任何异常都不能打断 conversation 主路径）。
    this.fanOutToIndex(sessionId, event);
  }

  /**
   * subagent child 使用父 record 的外部 sink，但保留独立 session topic。显式登记这类
   * detached live session，避免把任意偶然存在的 cold publisher 都误判为运行中 child。
   */
  ingestDetachedLiveSession(
    sessionId: string,
    event: SessionEvent,
    parentSessionId?: string,
  ): void {
    if (!this.detachedLiveSessions.has(sessionId)) {
      this.host.onDebug?.(`register detached live child publisher session=${sessionId}`);
    }
    this.detachedLiveSessions.add(sessionId);
    if (parentSessionId && parentSessionId !== sessionId) {
      this.detachedChildParent.set(sessionId, parentSessionId);
      let children = this.detachedChildrenByParent.get(parentSessionId);
      if (!children) {
        children = new Set();
        this.detachedChildrenByParent.set(parentSessionId, children);
      }
      children.add(sessionId);
    }
    // child 是一次性 session，没有 record 也没有后继 turn，publisher 曾驻留到进程退出。
    // 记下终态时间，供 pruneDetachedChildPublishers 在 grace 后释放；child 再次开 turn 则撤销。
    if (event.type === SessionEventType.TurnComplete || event.type === SessionEventType.TurnError) {
      this.detachedTerminalAt.set(sessionId, Date.now());
    } else if (event.type === SessionEventType.TurnStarted) {
      this.detachedTerminalAt.delete(sessionId);
    }
    this.ingest(sessionId, event);
  }

  /**
   * 低频 tick 兜底：释放已终态、无订阅者、且没有自己 record 的 detached child publisher。
   * 释放后再被订阅走既有 cold resume（child 作为 subagent_child 持久化在 session store）。返回释放数。
   */
  pruneDetachedChildPublishers(
    nowMs: number = Date.now(),
    graceMs: number = DETACHED_CHILD_PUBLISHER_GRACE_MS,
  ): number {
    let released = 0;
    for (const [childId, terminalAt] of [...this.detachedTerminalAt]) {
      if (nowMs - terminalAt < graceMs) continue;
      if (this.host.sessionExists(childId)) continue;
      if (this.publishers.get(childId)?.hasSubscribers()) continue;
      this.releaseDetachedChild(childId);
      released += 1;
    }
    return released;
  }

  private releaseDetachedChild(childId: string): void {
    this.host.onDebug?.(`release detached live child publisher session=${childId}`);
    this.cleanupSessionRuntime(childId, { clearCommandInbox: false, notifyIndexRemoved: false });
  }

  /**
   * 把某会话的最新摘要推进到其 workspace 的 sessions-index publisher，并 flush 给列表订阅者。
   * projection 必须在无列表订阅者时也继续推进，保证下一次 snapshot 读取权威当前态。
   *
   * ModelStreaming 只在计划描边可能变化时重算：正文/思考的首个事件会让锚点移到新响应，
   * 计划工具的流式输入会让半成卡成立。其余高频增量（text_delta 等）跳过，避免按 token
   * 重算并抖动列表。变化门控读的是刚投影完的行窗口，不另存业务事实。
   * 旧宿主无 getSessionWorkspaceId → 整体 no-op。
   */
  private fanOutToIndex(sessionId: string, event: SessionEvent): void {
    if (
      event.type === SessionEventType.ModelStreaming &&
      !this.shouldFanOutStreamingPlanRing(sessionId, event)
    ) {
      return;
    }
    this.publishCurrentSummaryToIndex(sessionId);
  }

  /**
   * 流式事件是否会改变 sessions-index 里的计划描边。
   *
   * 响应边界事件无条件评估；计划工具增量只在 `tool_input_start` 登记过 toolCallId 后评估。
   * 结果与已发布值相同就跳过整次摘要重算。返回 true 且发布成功时，
   * `publishCurrentSummaryToIndex` 会刷新缓存。
   */
  private shouldFanOutStreamingPlanRing(sessionId: string, event: SessionEvent): boolean {
    const payload = event.payload as {
      kind?: ModelStreamingKind;
      toolCallId?: string;
      toolName?: string;
      assistantMessageId?: string;
      responseId?: string;
    };
    const kind = payload.kind;
    if (!kind) return false;
    const publisher = this.publishers.get(sessionId);
    if (!publisher) return false;
    const planToolIds = this.streamingPlanToolIds.get(publisher);
    const rows = publisher.getSnapshot().rows.window;
    let shouldEvaluate = PLAN_RING_STREAMING_KINDS.has(kind);

    if (kind === "tool_input_start") {
      if (payload.toolCallId) {
        // 投影刚建好行；以行上的 toolName 为准，事件字段缺失时仍能识别计划工具。
        const row = publisher.getToolCallRow(payload.toolCallId);
        const toolName = row?.toolName ?? payload.toolName;
        if (isPlanApprovalToolName(toolName)) {
          const ids = planToolIds ?? new Set<string>();
          ids.add(payload.toolCallId);
          this.streamingPlanToolIds.set(publisher, ids);
        }
      }
    } else if (kind === "tool_input_delta" || kind === "tool_input_end") {
      const toolCallId = payload.toolCallId;
      let known = toolCallId !== undefined && planToolIds?.has(toolCallId) === true;
      if (!known && toolCallId) {
        // publisher 恢复/中途建立可能错过 `tool_input_start`；登记缓存缺席时回到
        // projection 权威行按 toolCallId O(1) 回查，只补登记，不复制行内容。
        const row = publisher.getToolCallRow(toolCallId);
        if (row?.status === "inputStreaming" && isPlanApprovalToolName(row.toolName)) {
          const ids = planToolIds ?? new Set<string>();
          ids.add(toolCallId);
          this.streamingPlanToolIds.set(publisher, ids);
          known = true;
        }
      }
      shouldEvaluate = known;
      if (kind === "tool_input_end" && toolCallId) planToolIds?.delete(toolCallId);
    } else if (kind === "tool_call" && payload.toolCallId) {
      planToolIds?.delete(payload.toolCallId);
    }

    // `text_delta` / `reasoning_delta` 可在缺 start 时由投影自开新 response 行；
    // 最近 response 身份变化必须立即重算，不能按事件 kind 直接跳过。
    //
    // 门控走事件自带的 assistantMessageId（投影也用它当行的 assistantResponseId），
    // 每个 token 只做 O(1) 比较；只有旧事件连 id 都没有时才退回 shared 行窗口派生，
    // 避免普通正文/思考 token 每次都扫全窗口。
    const eventResponseId =
      payload.assistantMessageId !== undefined && payload.assistantMessageId !== ""
        ? payload.assistantMessageId
        : payload.responseId !== undefined && payload.responseId !== ""
          ? payload.responseId
          : undefined;
    if (!shouldEvaluate) {
      const cached = this.lastPlanRingResponseId.get(publisher);
      const nextResponseId = eventResponseId ?? resolveLastAssistantResponseId(rows);
      if (cached === undefined || cached.responseId !== nextResponseId) shouldEvaluate = true;
    }

    if (!shouldEvaluate) return false;
    const current = hasPlanCardInLastAssistantResponse(rows);
    const published = this.lastPublishedPlanRing.get(publisher);
    // 缓存缺席说明本 publisher 还没成功发布过摘要；先发一次建立基线。
    if (published === undefined || published !== current) return true;
    // 值已发布但 response 身份换了（例如两档都为「无卡」）：刷新身份缓存，
    // 后续同 response 的 token 才能继续跳过全量摘要。
    this.lastPlanRingResponseId.set(publisher, {
      responseId: eventResponseId ?? resolveLastAssistantResponseId(rows),
    });
    return false;
  }

  /**
   * 把当前完整 projection 发布到 sessions-index。
   *
   * fork child 的 resume 会先用少量 live event 建出暂态 draft publisher，
   * 随后的 synthesized hydration 才补齐继承历史。只在 ingest(event) 时 fan-out 的话，
   * hydration 完成后若没有下一条 runtime event，child 就永远停在 draft 基线，
   * task-index syncer 无法观察到 draft→visible，也就不会创建侧栏 task row。
   */
  private publishCurrentSummaryToIndex(sessionId: string): void {
    const getWorkspaceId = this.host.getSessionWorkspaceId;
    if (!getWorkspaceId) return;
    try {
      const workspaceId = getWorkspaceId.call(this.host, sessionId);
      if (!workspaceId) return;
      if (this.host.isDraftSession?.(sessionId)) return;
      const indexPublisher = this.indexPublishers.get(workspaceId);
      if (!indexPublisher) return;
      const conversationPublisher = this.publishers.get(sessionId);
      if (!conversationPublisher) return;
      const conversationSnapshot = conversationPublisher.getSnapshot();
      const planRing = hasPlanCardInLastAssistantResponse(conversationSnapshot.rows.window);
      // 描边事实在相对已发布基线翻转时落盘一次：冷启动种子不读正文，未加载会话的圈
      // 只能靠这行持久化记录跨进程恢复。基线缺席（进程内首次发布）也写一次建立基线。
      // 提示性写入，失败只记 onError，不阻断摘要发布。
      if (this.lastPublishedPlanRing.get(conversationPublisher) !== planRing) {
        try {
          this.host.persistLastTurnPlanCard?.(sessionId, planRing);
        } catch (error) {
          this.host.onError?.("v4.sessionsIndex.persistPlanCard", error);
        }
      }
      const ingested = indexPublisher.ingestConversation(
        conversationSnapshot,
        this.resolveIndexMeta(sessionId),
      );
      // 流式门控的基线只在摘要真正进入 index 后更新；发布异常时下一事件会重试。
      this.lastPublishedPlanRing.set(conversationPublisher, planRing);
      this.lastPlanRingResponseId.set(conversationPublisher, {
        responseId: resolveLastAssistantResponseId(conversationSnapshot.rows.window),
      });
      if (ingested.deltas.length === 0) return;
      // 修复「跑一天后列表链路拖垮 renderer」：活动事件以工具调用频率到达，仅推进
      // lastActivityAt 的帧不得逐事件同步直发（实测 4–13 帧/秒，UI 侧每帧全量聚合）。
      // 可见变化保持立即直发（权限徽标、描边、终态零延迟）；activity-only 走合并窗口，
      // 期间到达的可见变化会连带清窗并携带全部积压增量。projection 已即时推进，
      // 新订阅 snapshot 永远读权威最新态，不受窗口影响。
      // 见 docs/specs/sessions-index-activity-flush-coalescing.md。
      if (!ingested.activityOnly) {
        this.flushIndex(workspaceId);
        return;
      }
      this.scheduleIndexFlush(workspaceId);
    } catch (error) {
      this.host.onError?.("v4.sessionsIndex.ingest", error);
    }
  }

  /**
   * 会话列表元信息（宿主 hook 缺省时的兜底：createdAt=0，lastActivityAt=now）。
   * timelineActivityAt 是例外：它只能来自宿主的已确认值，缺失时不带键，
   * 绝不能复用 lastActivityAt 的 now 兜底，否则历史会话会被伪装成刚刚活动。
   */
  private resolveIndexMeta(sessionId: string): {
    createdAt: number;
    lastActivityAt: number;
    timelineActivityAt?: number;
    parentSessionId?: string;
  } {
    const meta = this.host.getSessionIndexMeta?.(sessionId);
    return {
      createdAt: meta?.createdAt ?? 0,
      lastActivityAt: meta?.lastActivityAt ?? this.now(),
      ...(meta?.timelineActivityAt !== undefined && meta.timelineActivityAt > 0
        ? { timelineActivityAt: meta.timelineActivityAt }
        : {}),
      ...(meta?.parentSessionId ? { parentSessionId: meta.parentSessionId } : {}),
    };
  }

  /** 把某 workspace index publisher 的未发增量帧推给所有列表订阅者。 */
  private flushIndex(workspaceId: string, onlyConnectionId?: string): void {
    // 全量 flush 已覆盖 pending 活动窗口的全部积压（seq 全局推进），窗口不再需要；
    // 单连接补投（SAT 解除等）不清窗——其余连接仍由窗口到期统一送达。
    if (onlyConnectionId === undefined) {
      const pendingTimer = this.indexFlushTimers.get(workspaceId);
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        this.indexFlushTimers.delete(workspaceId);
      }
    }
    const publisher = this.indexPublishers.get(workspaceId);
    if (!publisher) return;
    for (const subscriptionId of publisher.subscriptionIds()) {
      const connectionId = publisher.connectionIdForSubscription(subscriptionId);
      if (
        connectionId === null ||
        this.pausedConnections.has(connectionId) ||
        (onlyConnectionId !== undefined && connectionId !== onlyConnectionId)
      ) {
        continue;
      }
      const reservation = publisher.reserveFlush(subscriptionId);
      if (!reservation) continue;
      try {
        this.emitReservation(reservation);
      } catch (error) {
        reservation.rollback();
        this.host.onError?.("v4.sessionsIndex.emit", error);
      }
    }
  }

  /**
   * activity-only 帧的合并窗口：窗口已排队则合并（一次 flush 覆盖全部积压），
   * 未排队则起 unref 定时器（不挂住进程退出）。到期一次 flushIndex 即清账。
   */
  private scheduleIndexFlush(workspaceId: string): void {
    if (this.indexFlushTimers.has(workspaceId)) return;
    const timer = setTimeout(() => {
      this.indexFlushTimers.delete(workspaceId);
      this.flushIndex(workspaceId);
    }, this.sessionsIndexActivityFlushWindowMs);
    // 与 scheduleFlush 同因：CLI 进程退出不被列表 flush 定时器挂住。
    timer.unref?.();
    this.indexFlushTimers.set(workspaceId, timer);
  }

  /**
   * sessions-index 订阅：订阅某 workspace 的会话列表（与 conversation subscribe 并列，
   * 同一 RPC 方法按 topic 前缀分派）。冷启动：store 摘要种子 + 已加载会话 live 投影覆盖。
   */
  async subscribeSessionsIndex(
    rawParams: unknown,
  ): Promise<V4SubscribeDispatchResult<SessionsIndexTopicFrame>> {
    const dispatch = await this.subscribeSessionsIndexReserved(rawParams);
    dispatch.commit();
    return dispatch;
  }

  async subscribeSessionsIndexReserved(
    rawParams: unknown,
  ): Promise<V4SubscribeDispatchResult<SessionsIndexTopicFrame>> {
    const params = v4ConversationSubscribeParamsSchema.parse(rawParams);
    const workspaceId = parseSessionsIndexTopic(params.topic);
    if (workspaceId === null) {
      throw new Error(`Not a sessions-index topic: ${params.topic}`);
    }
    const publisher = await this.ensureIndexPublisher(workspaceId, params.legacyTaskIds);
    // ensure 内部可能跨异步 store/claim；dispose 发生在 await 返回前时禁止继续登记订阅。
    this.indexPublishers.ensureActive();
    const result = publisher.subscribeReserved(params.connectionId, params.base);
    try {
      return this.subscribeDispatch(
        {
          subscriptionId: result.subscriptionId,
          mode: result.mode,
          logEpoch: publisher.logEpoch,
        },
        result.reservation,
        () => this.flushIndex(workspaceId),
      );
    } catch (error) {
      // initial logical frame 在 physical encode 阶段即可因 16MiB 上限失败；
      // 已登记订阅/in-flight reservation 后失败必须 rollback，否则会留下永远无法退订的幽灵 owner。
      result.rollback();
      throw error;
    }
  }

  /** 建/取某 workspace 的 index publisher；建时 store 摘要种子 + live 投影覆盖。 */
  private async ensureIndexPublisher(
    workspaceId: string,
    legacyTaskIds?: readonly string[],
  ): Promise<SessionsIndexPublisher> {
    const existing = this.indexPublishers.get(workspaceId);
    const shouldRefreshLegacy =
      Boolean(legacyTaskIds?.length) && Boolean(this.host.refreshLegacySessionSummaries);
    if (existing && !shouldRefreshLegacy) return existing;

    return this.indexPublishers.runExclusive(workspaceId, () =>
      this.ensureIndexPublisherExclusive(workspaceId, legacyTaskIds),
    );
  }

  /** 同 workspace 串行区：可重试 claim/重读与 publisher 构造必须观察同一份最终快照。 */
  private async ensureIndexPublisherExclusive(
    workspaceId: string,
    legacyTaskIds?: readonly string[],
  ): Promise<SessionsIndexPublisher> {
    const refreshed =
      legacyTaskIds && legacyTaskIds.length > 0
        ? ((await this.host.refreshLegacySessionSummaries?.(workspaceId, legacyTaskIds)) ?? null)
        : null;
    const existing = this.indexPublishers.get(workspaceId);
    if (existing) {
      // claim 不能绑定到首次构造：空种子一旦进 Map 就永久挡住重试。
      // 重读只补缺失项，避免冷存储默认态覆盖已有 live projection。
      if (refreshed && existing.mergeMissingStoredSummaries(refreshed)) {
        this.flushIndex(workspaceId);
      }
      return existing;
    }
    const publisher = new SessionsIndexPublisher(
      workspaceId,
      this.createLogEpoch(`sessions-index/${workspaceId}`),
      this.now,
    );
    // 种子 1：store 里全部会话的轻量摘要（未加载的靠它进列表）。
    const stored = refreshed ?? (await this.host.getStoredSessionSummaries?.(workspaceId)) ?? [];
    for (const summary of stored) publisher.seed(summary);
    // 种子 2：已加载会话用 live 投影覆盖（更准的 phase/preview/backgroundWork）。
    const liveIds = this.host.listWorkspaceSessionIds?.(workspaceId) ?? [...this.publishers.keys()];
    for (const sessionId of liveIds) {
      const conversationPublisher = this.publishers.get(sessionId);
      if (!conversationPublisher) continue;
      // draft（deferred 未发首条）不进冷启动种子，与 fanOutToIndex 的过滤一致。
      if (this.host.isDraftSession?.(sessionId)) continue;
      publisher.ingestConversation(
        conversationPublisher.getSnapshot(),
        this.resolveIndexMeta(sessionId),
      );
    }
    this.indexPublishers.set(workspaceId, publisher);
    return publisher;
  }

  /**
   * workspace-config 订阅：订阅某 workspace 的配置目录（与 conversation subscribe 并列，
   * 同一 RPC 方法按 topic 前缀分派）。订阅时经宿主钩子拉取当前配置作种子。
   */
  async subscribeWorkspaceConfig(
    rawParams: unknown,
  ): Promise<V4SubscribeDispatchResult<WorkspaceConfigTopicFrame>> {
    const dispatch = await this.subscribeWorkspaceConfigReserved(rawParams);
    dispatch.commit();
    return dispatch;
  }

  async subscribeWorkspaceConfigReserved(
    rawParams: unknown,
  ): Promise<V4SubscribeDispatchResult<WorkspaceConfigTopicFrame>> {
    const params = v4ConversationSubscribeParamsSchema.parse(rawParams);
    const workspaceId = parseWorkspaceConfigTopic(params.topic);
    if (workspaceId === null) {
      throw new Error(`Not a workspace-config topic: ${params.topic}`);
    }
    const publisher = await this.ensureConfigPublisher(workspaceId);
    const result = publisher.subscribeReserved(params.connectionId, params.base);
    try {
      return this.subscribeDispatch(
        {
          subscriptionId: result.subscriptionId,
          mode: result.mode,
          logEpoch: publisher.logEpoch,
        },
        result.reservation,
        () => this.flushConfig(workspaceId),
      );
    } catch (error) {
      // 与 sessions-index 同一原子边界：encode 失败 = subscribe 未 admission。
      result.rollback();
      throw error;
    }
  }

  /**
   * 配置目录发布入口（宿主在 provider registry 应用 / workspace 默认项变更后调用，
   * 直接携带已构建好的目录，不回头重拉宿主，避免重复 buildWorkspaceState 的临时 app 成本）。
   * conflation 在 publisher 内完成（未变化不产帧）；无 publisher 时同步建一个空种子的
   * publisher 存住最新态，后续订阅者据此拿到完整 snapshot。
   */
  publishWorkspaceConfig(workspaceId: string, state: WorkspaceConfigState): void {
    if (this.disposed) return;
    let publisher = this.configPublishers.get(workspaceId);
    if (!publisher) {
      publisher = new WorkspaceConfigPublisher(
        workspaceId,
        this.createLogEpoch(`workspace-config/${workspaceId}`),
        this.now,
      );
      this.configPublishers.set(workspaceId, publisher);
    }
    try {
      if (publisher.publish(state)) this.flushConfig(workspaceId);
    } catch (error) {
      this.host.onError?.("v4.workspaceConfig.publish", error);
    }
  }

  private async pullWorkspaceConfig(workspaceId: string): Promise<WorkspaceConfigState | null> {
    if (!this.host.getWorkspaceConfig) return null;
    return (await this.host.getWorkspaceConfig(workspaceId)) ?? null;
  }

  /** 建/取某 workspace 的 config publisher；建时经宿主钩子拉取当前目录作种子。 */
  private async ensureConfigPublisher(workspaceId: string): Promise<WorkspaceConfigPublisher> {
    const existing = this.configPublishers.get(workspaceId);
    if (existing) return existing;
    const publisher = new WorkspaceConfigPublisher(
      workspaceId,
      this.createLogEpoch(`workspace-config/${workspaceId}`),
      this.now,
    );
    const seed = await this.pullWorkspaceConfig(workspaceId).catch((error) => {
      this.host.onError?.("v4.workspaceConfig.seed", error);
      return null;
    });
    if (seed) publisher.publish(seed);
    // await 期间的并发订阅可能已注册同 workspace publisher → 以先注册者为准。
    const raced = this.configPublishers.get(workspaceId);
    if (raced) return raced;
    this.configPublishers.set(workspaceId, publisher);
    return publisher;
  }

  /** 把某 workspace config publisher 的未发增量帧推给所有订阅者。 */
  private flushConfig(workspaceId: string, onlyConnectionId?: string): void {
    const publisher = this.configPublishers.get(workspaceId);
    if (!publisher) return;
    for (const subscriptionId of publisher.subscriptionIds()) {
      const connectionId = publisher.connectionIdForSubscription(subscriptionId);
      if (
        connectionId === null ||
        this.pausedConnections.has(connectionId) ||
        (onlyConnectionId !== undefined && connectionId !== onlyConnectionId)
      ) {
        continue;
      }
      const reservation = publisher.reserveFlush(subscriptionId);
      if (!reservation) continue;
      try {
        this.emitReservation(reservation);
      } catch (error) {
        reservation.rollback();
        this.host.onError?.("v4.workspaceConfig.emit", error);
      }
    }
  }

  /** v4/conversation/subscribe：裁决 + server 内部 initial frame，公共响应由 server 只取 ACK。 */
  async subscribe(rawParams: unknown): Promise<V4SubscribeDispatchResult<ConversationTopicFrame>> {
    const dispatch = await this.subscribeReserved(rawParams);
    dispatch.commit();
    return dispatch;
  }

  async subscribeReserved(
    rawParams: unknown,
  ): Promise<V4SubscribeDispatchResult<ConversationTopicFrame>> {
    const params = v4ConversationSubscribeParamsSchema.parse(rawParams);
    const sessionId = parseConversationTopic(params.topic);
    if (sessionId === null) {
      throw new Error(`Unsupported topic: ${params.topic}`);
    }
    const isLiveConversation = this.hasLiveConversation(sessionId);
    this.host.onDebug?.(
      `subscribe conversation session=${sessionId} coldResume=${String(!isLiveConversation)}`,
    );
    // Hydration：首次订阅时从权威来源重建投影。
    // - 无 publisher（cold）→ 建 + 重放。
    // - 有 publisher 但事件日志覆盖不了 transcript（fork child：resume 的 ingest 抢先
    //   建了个只含 fork 事件的 cold publisher）→ 用 transcript 合成**重建**。
    // - 有 publisher 且事件日志完整（流式 live）→ 保留，重放会双计且打断流。
    const restoreStartedAt = performance.now();
    const existingReady = this.readyFlights.get(sessionId);
    const publisher = existingReady
      ? await existingReady
      : !isLiveConversation
        ? await this.ensureColdReadyPublisher(
            sessionId,
            params.resumeThoughtLevel,
            params.workspace,
          )
        : await this.hydratePublisher(sessionId);
    const cliSessionRestoreMs = !isLiveConversation
      ? Math.max(0, Math.round(performance.now() - restoreStartedAt))
      : undefined;
    // 旧入口允许 UI 自选 deliveryProfile，桌面调用遗漏时还会默认成
    // replayable。现在只认 host attachment 注入的可信 clientMode。
    const profileName = params.clientMode === "desktop-continuous" ? "continuous" : "replayable";
    // subscribeReserved 已构建 wire projection；若在它之后才开始计时，大会话的
    // 行过滤/窗口截断会落在 restore 与 encode 两段之外。起点必须覆盖构建与 physical encode。
    const initialFrameEncodeStartedAt = performance.now();
    const result = publisher.subscribeReserved({
      connectionId: params.connectionId,
      base: params.base,
      deliveryProfile: profileName,
    });
    const routeKey = subscriptionRouteKey(
      params.topic,
      result.ack.subscriptionId,
      params.connectionId,
    );
    let dispatch: V4SubscribeDispatchResult<ConversationTopicFrame>;
    try {
      dispatch = this.subscribeDispatch(result.ack, result.reservation, () => {
        const state = this.flushStates.get(routeKey);
        if (state) this.scheduleFlush(routeKey, state, publisher);
      });
      dispatch.ack = {
        ...dispatch.ack,
        openTiming: {
          version: 1,
          ...(cliSessionRestoreMs !== undefined ? { cliSessionRestoreMs } : {}),
          initialFrameEncodeMs: Math.max(
            0,
            Math.round(performance.now() - initialFrameEncodeStartedAt),
          ),
          sessionRuntimeState: isLiveConversation ? "warm" : "cold",
          snapshotRowCount: publisher.getSnapshot().rows.window.length,
        },
      };
    } catch (error) {
      // 重订 initial encode 失败时客户端仍持有旧 subId；replacement 必须
      // 原子 rollback，旧 publisher subscription 与 flush timer 都继续有效。
      result.rollback();
      throw error;
    }
    // encode 成功后 replacement 才 admission；此时再清旧调度状态，失败路径不碰旧 owner。
    for (const [staleRouteKey, staleState] of this.flushStates) {
      if (staleState.sessionId !== sessionId) continue;
      if (publisher.hasSubscription(staleState.subscriptionId, staleState.connectionId)) {
        continue;
      }
      if (staleState.timer) clearTimeout(staleState.timer);
      this.flushStates.delete(staleRouteKey);
    }
    this.flushStates.set(routeKey, {
      sessionId,
      topic: params.topic,
      subscriptionId: result.ack.subscriptionId,
      connectionId: params.connectionId,
      deliveryProfile: profileName,
      flushWindowMs: DELIVERY_PROFILES[profileName].flushWindowMs,
      timer: null,
    });
    return dispatch;
  }

  /**
   * v4/conversation/resync：按 owned topic/connection 精确命中现有 subscription，
   * 保持 subId/profile 不变，从客户端 base 重新裁决 resume/snapshot。
   */
  resyncReserved(rawParams: unknown): V4SubscribeDispatchResult<RoutedTopicFrame> {
    const params = v4ConversationResyncParamsSchema.parse(rawParams);
    const request = {
      base: params.base,
      ...(params.forceSnapshot !== undefined ? { forceSnapshot: params.forceSnapshot } : {}),
    };
    const sessionId = parseConversationTopic(params.topic);
    if (sessionId !== null) {
      const publisher = this.publishers.get(sessionId);
      if (!publisher?.hasSubscription(params.subscriptionId, params.connectionId)) {
        throw new Error("fault.subscription.notOwned");
      }
      const routeKey = subscriptionRouteKey(
        params.topic,
        params.subscriptionId,
        params.connectionId,
      );
      const flushState = this.flushStates.get(routeKey);
      if (flushState?.timer) {
        clearTimeout(flushState.timer);
        flushState.timer = null;
      }
      const result = publisher.resyncReserved(params.subscriptionId, request);
      if (!result) throw new Error("fault.subscription.notOwned");
      try {
        return this.subscribeDispatch(result.ack, result.reservation, () => {
          const state = this.flushStates.get(routeKey);
          if (state) this.scheduleFlush(routeKey, state, publisher);
        });
      } catch (error) {
        // physical encode 在 ACK admission 前失败时，same-sub recovery
        // 不能留下新的 inFlight 或取消旧 online flush；原子恢复旧状态后重挂 timer。
        result.rollback();
        if (flushState) this.scheduleFlush(routeKey, flushState, publisher);
        throw error;
      }
    }

    const indexWorkspaceId = parseSessionsIndexTopic(params.topic);
    if (indexWorkspaceId !== null) {
      const publisher = this.indexPublishers.get(indexWorkspaceId);
      if (!publisher?.hasSubscription(params.subscriptionId, params.connectionId)) {
        throw new Error("fault.subscription.notOwned");
      }
      const result = publisher.resyncReserved(params.subscriptionId, request);
      if (!result) throw new Error("fault.subscription.notOwned");
      try {
        return this.subscribeDispatch(
          {
            subscriptionId: result.subscriptionId,
            mode: result.mode,
            logEpoch: publisher.logEpoch,
          },
          result.reservation,
          () => this.flushIndex(indexWorkspaceId),
        );
      } catch (error) {
        result.rollback();
        throw error;
      }
    }

    const configWorkspaceId = parseWorkspaceConfigTopic(params.topic);
    if (configWorkspaceId !== null) {
      const publisher = this.configPublishers.get(configWorkspaceId);
      if (!publisher?.hasSubscription(params.subscriptionId, params.connectionId)) {
        throw new Error("fault.subscription.notOwned");
      }
      const result = publisher.resyncReserved(params.subscriptionId, request);
      if (!result) throw new Error("fault.subscription.notOwned");
      try {
        return this.subscribeDispatch(
          {
            subscriptionId: result.subscriptionId,
            mode: result.mode,
            logEpoch: publisher.logEpoch,
          },
          result.reservation,
          () => this.flushConfig(configWorkspaceId),
        );
      } catch (error) {
        result.rollback();
        throw error;
      }
    }
    throw new Error(`Unsupported topic: ${params.topic}`);
  }

  /**
   * v4/conversation/rowsRange：三个方向互斥的游标取窗（缺省尾部 / beforeRowId 向上 /
   * afterRowId 向下 / aroundRowId 跳转换窗）。只读 query，不建订阅；数据源 = 该会话
   * 投影全量行——冷会话（重启后直开历史）复用与 subscribe 相同的冷恢复 + hydration
   * 管线先把投影建起来。
   */
  async rowsRange(rawParams: unknown): Promise<V4ConversationRowsRangeResult> {
    const params = v4ConversationRowsRangeParamsSchema.parse(rawParams);
    const directions = [
      params.beforeRowId !== undefined,
      params.afterRowId !== undefined,
      params.aroundRowId !== undefined,
    ].filter(Boolean).length;
    // 方向互斥由 CLI 裁决：schema 只做可选是从旧客户端偏斜安全出发（老结果仍可解析），
    // 非法组合必须在这里拒绝，不能静默选一个方向执行。
    if (directions > 1) {
      throw new Error("fault.rowsRange.conflictingCursor");
    }
    const existingReady = this.readyFlights.get(params.sessionId);
    const publisher = existingReady
      ? await existingReady
      : !this.hasLiveConversation(params.sessionId)
        ? await this.ensureColdReadyPublisher(params.sessionId)
        : await this.hydratePublisher(params.sessionId);
    return publisher.getRowsRange(
      {
        ...(params.beforeRowId !== undefined ? { beforeRowId: params.beforeRowId } : {}),
        ...(params.afterRowId !== undefined ? { afterRowId: params.afterRowId } : {}),
        ...(params.aroundRowId !== undefined ? { aroundRowId: params.aroundRowId } : {}),
        limit: params.limit,
      },
      // clientMode 决定行可见性过滤档位：桌面 continuous（默认）/ 断线恢复 replayable。
      params.clientMode === "desktop-continuous" ? "continuous" : "replayable",
    );
  }

  /**
   * 问题导航目录（query/directory）：一条实用户 query 一条目录项，已按 rowId 升序。
   *
   * **经投影**：目录骨架就是投影行的裁决（realUser userInput + product-turn
   * assistant 聚合），与 rows/range 出自同一归约。与 plans 刻意不经投影的区别：
   * plans 数的是文件（运行时知识），目录数的是行（投影知识）。
   *
   * 与 rows/range、plans 同族：只读、无状态、超时重发安全。
   */
  async queryDirectory(rawParams: unknown): Promise<V4ConversationQueryDirectoryResult> {
    const params = v4ConversationQueryDirectoryParamsSchema.parse(rawParams);
    const existingReady = this.readyFlights.get(params.sessionId);
    const publisher = existingReady
      ? await existingReady
      : !this.hasLiveConversation(params.sessionId)
        ? await this.ensureColdReadyPublisher(params.sessionId)
        : await this.hydratePublisher(params.sessionId);
    return publisher.getQueryDirectory(
      {
        ...(params.afterRowId !== undefined ? { afterRowId: params.afterRowId } : {}),
        limit: params.limit,
      },
      // clientMode 决定行可见性过滤档位：桌面 continuous（默认）/ 断线恢复 replayable。
      params.clientMode === "desktop-continuous" ? "continuous" : "replayable",
    );
  }

  /**
   * 会话计划目录：一条计划文件一条目录项，已按创建时间降序。
   *
   * **刻意不经投影**。目录项是文件，不是「某次 `ExitPlanMode` 带了计划正文」——后者会把
   * 未落盘的失败调用也算成一份计划，目录条数就会和 `ListPlans` 数出来的份数对不上。读目录
   * 是运行时的知识（workspaceRoot 与会话计划子目录），走 host 拿；条目排序也只在那一处发生。
   *
   * 与 workflowRuns 同族：只读、无状态、超时重发安全。
   */
  async plans(rawParams: unknown): Promise<V4ConversationPlansResult> {
    const params = v4ConversationPlansParamsSchema.parse(rawParams);
    if (!this.host.listSessionPlanEntries) {
      throw new V4CapabilityUnsupportedError("listSessionPlanEntries", params.sessionId);
    }
    await this.ensureHostRecordForJournalRead(params.sessionId);
    const plans = await this.host.listSessionPlanEntries(params.sessionId);
    return v4ConversationPlansResultSchema.parse({ plans });
  }

  /**
   * workflow run 事件日志的分页读取（cursor = journal sequence）。
   *
   * 与 rows/range、plans 同族：只读、无状态、超时重发安全。刻意**不是** v4 command——
   * command 的 ACK 结果是那个封闭的「变更结果」判别联合，一页只读事件不属于那个词汇表。
   *
   * `hasMore` 由「取满 limit」判定：多读一条来确认后面还有，比让 renderer 靠"这页正好满"
   * 猜测更可靠（正好取尽时不会白翻一页空的）。
   */
  async workflowRunEvents(rawParams: unknown): Promise<V4ConversationWorkflowRunEventsResult> {
    const params = v4ConversationWorkflowRunEventsParamsSchema.parse(rawParams);
    if (!this.host.listDynamicWorkflowRunEvents) {
      throw new V4CapabilityUnsupportedError("listDynamicWorkflowRunEvents", params.sessionId);
    }
    await this.ensureHostRecordForJournalRead(params.sessionId);
    const limit = params.limit;
    const events = await this.host.listDynamicWorkflowRunEvents(params.sessionId, {
      runId: params.runId,
      ...(params.afterSequence === undefined ? {} : { afterSequence: params.afterSequence }),
      // 多取一条只为判定 hasMore；它不进结果页。
      ...(limit === undefined ? {} : { limit: limit + 1 }),
    });
    const hasMore = limit !== undefined && events.length > limit;
    return v4ConversationWorkflowRunEventsResultSchema.parse({
      events: hasMore ? events.slice(0, limit) : events,
      hasMore,
    });
  }

  /**
   * dwf run 的枚举 query。与
   * workflowRunEvents 同族：只读、无状态、超时重发安全。limit 的缺省与钳制在 CLI 侧
   * （run service），这里只透传；`resumable` 由 CLI 按 resume 门的同一个谓词算好。
   */
  async workflowRuns(rawParams: unknown): Promise<V4ConversationWorkflowRunsResult> {
    const params = v4ConversationWorkflowRunsParamsSchema.parse(rawParams);
    if (!this.host.listDynamicWorkflowRuns) {
      throw new V4CapabilityUnsupportedError("listDynamicWorkflowRuns", params.sessionId);
    }
    await this.ensureHostRecordForJournalRead(params.sessionId);
    const runs = await this.host.listDynamicWorkflowRuns(params.sessionId, {
      ...(params.limit === undefined ? {} : { limit: params.limit }),
    });
    return v4ConversationWorkflowRunsResultSchema.parse({ runs });
  }

  /**
   * workflow run 的**用户面产物**清单。
   * 与 workflowRunEvents 同族：只读、无状态、超时重发安全。
   *
   * ⚠ 术语：这里的 artifact 是脚本经 `artifact.*` 发布给用户看的产出，不是 run 的顶层
   * 返回值（引擎内部对后者的同名叫法）。
   *
   * 未知 runId 回空清单而不是错误：一个已被淘汰 / 从未存在的 run 没有产物，这是一个
   * 事实而不是故障——同一姿态见事件日志对越界 cursor 的处理。
   */
  async workflowRunArtifacts(
    rawParams: unknown,
  ): Promise<V4ConversationWorkflowRunArtifactsResult> {
    const params = v4ConversationWorkflowRunArtifactsParamsSchema.parse(rawParams);
    if (!this.host.listDynamicWorkflowRunArtifacts) {
      throw new V4CapabilityUnsupportedError("listDynamicWorkflowRunArtifacts", params.sessionId);
    }
    await this.ensureHostRecordForJournalRead(params.sessionId);
    const artifacts = await this.host.listDynamicWorkflowRunArtifacts(params.sessionId, {
      runId: params.runId,
    });
    return v4ConversationWorkflowRunArtifactsResultSchema.parse({ artifacts: artifacts ?? [] });
  }

  /**
   * 预置看板的取数面：喂给某个产物的 `report` 条目分页。
   *
   * `limit` 的**缺省与钳制都在这里**（存储层精确兑现、绝不自造页大小也绝不再钳）；`hasMore` 照 workflowRunEvents 的惯例多取一条判定——判据绝不能是「这页正好满」，
   * 那会在条目数恰好等于 limit 时误报，让看板去翻一页不存在的数据。
   */
  async workflowRunArtifactData(
    rawParams: unknown,
  ): Promise<V4ConversationWorkflowRunArtifactDataResult> {
    const params = v4ConversationWorkflowRunArtifactDataParamsSchema.parse(rawParams);
    if (!this.host.listDynamicWorkflowRunArtifactItems) {
      throw new V4CapabilityUnsupportedError(
        "listDynamicWorkflowRunArtifactItems",
        params.sessionId,
      );
    }
    await this.ensureHostRecordForJournalRead(params.sessionId);
    const limit = Math.max(
      1,
      Math.min(
        params.limit ?? WORKFLOW_ARTIFACT_LIMITS.defaultItemsPerPage,
        WORKFLOW_ARTIFACT_LIMITS.maxItemsPerPage,
      ),
    );
    const items = await this.host.listDynamicWorkflowRunArtifactItems(params.sessionId, {
      runId: params.runId,
      artifactId: params.artifactId,
      ...(params.afterSequence === undefined ? {} : { afterSequence: params.afterSequence }),
      // 多取一条只为判定 hasMore；它不进结果页。
      limit: limit + 1,
    });
    const hasMore = items.length > limit;
    return v4ConversationWorkflowRunArtifactDataResultSchema.parse({
      items: hasMore ? items.slice(0, limit) : items,
      hasMore,
    });
  }

  /**
   * 内容产物的字节，**逐字照 attachmentRead**：一次一块、≤ 512 KiB（schema 已钉住 limit 的
   * 上界），`nextOffset` 为 null 即读到尾。
   *
   * **授权全在宿主侧**（端口实现）：该 run 必须属于 `sessionId` 这个会话 ∧ journal 里有
   * `(artifactId, version)` 的 completed 行，然后才拿**行上的** uri 去 store 读。网关只做
   * 参数校验与分块——它没有 journal，也不该有第二份授权判据（两处各判一次，同一个 id
   * 迟早会在两层上得到不同的解释）。宿主回 `undefined` = 无此版本 / 不是你的 run /
   * 这是块看板（没有字节），三者对调用方是同一个业务事实，这里归一成结构化的 not found。
   *
   * `offset` 越界不是错误：返回空块 + `nextOffset: null`，与读到尾同一形态。
   */
  async workflowRunArtifactRead(
    rawParams: unknown,
  ): Promise<V4ConversationWorkflowRunArtifactReadResult> {
    const params = v4ConversationWorkflowRunArtifactReadParamsSchema.parse(rawParams);
    if (!this.host.readDynamicWorkflowRunArtifact) {
      throw new V4CapabilityUnsupportedError("readDynamicWorkflowRunArtifact", params.sessionId);
    }
    await this.ensureHostRecordForJournalRead(params.sessionId);
    const artifact = await this.readWorkflowArtifactPayload(params);
    const totalBytes = artifact.bytes.byteLength;
    const start = Math.min(params.offset, totalBytes);
    const end = Math.min(start + params.limit, totalBytes);
    const chunk = artifact.bytes.subarray(start, end);
    return v4ConversationWorkflowRunArtifactReadResultSchema.parse({
      dataBase64: Buffer.from(chunk).toString("base64"),
      mediaType: artifact.mediaType,
      totalBytes,
      nextOffset: end < totalBytes ? end : null,
    });
  }

  /**
   * 工作区 transcript 的清单：一个 run 的
   * `files.*` / `git.*` / `world.run` 行，不带正文。
   *
   * 宿主回 `undefined`（未知 run / 不是你的 run）得到空清单而不是错误：与产物清单同一姿态，
   * 也是授权链「不告诉越权者猜对了哪一半」的要求。清单超过 maxNodes 截尾并置 `truncated`——
   * 一个循环里跑了三千次 `world.run` 的 run 不该把侧板撑爆。
   */
  async workflowRunWorkspace(
    rawParams: unknown,
  ): Promise<V4ConversationWorkflowRunWorkspaceResult> {
    const params = v4ConversationWorkflowRunWorkspaceParamsSchema.parse(rawParams);
    if (!this.host.listDynamicWorkflowRunWorkspaceNodes) {
      throw new V4CapabilityUnsupportedError(
        "listDynamicWorkflowRunWorkspaceNodes",
        params.sessionId,
      );
    }
    await this.ensureHostRecordForJournalRead(params.sessionId);
    const nodes =
      (await this.host.listDynamicWorkflowRunWorkspaceNodes(params.sessionId, {
        runId: params.runId,
      })) ?? [];
    const truncated = nodes.length > WORKFLOW_WORKSPACE_LIMITS.maxNodes;
    return v4ConversationWorkflowRunWorkspaceResultSchema.parse({
      nodes: truncated ? nodes.slice(0, WORKFLOW_WORKSPACE_LIMITS.maxNodes) : nodes,
      ...(truncated ? { truncated: true } : {}),
    });
  }

  /**
   * 一个工作区节点的正文，按 `maxBytes` 保形有界化（缺省与上限都是 resultMaxBytes，钳在这里）。
   * 授权全在宿主侧；宿主回 `undefined` = 无此节点 / 不是你的 run / 不是 world 行，归一成
   * 结构化的 not found。
   */
  async workflowRunNodeResult(
    rawParams: unknown,
  ): Promise<V4ConversationWorkflowRunNodeResultResult> {
    const params = v4ConversationWorkflowRunNodeResultParamsSchema.parse(rawParams);
    if (!this.host.readDynamicWorkflowRunNodeResult) {
      throw new V4CapabilityUnsupportedError("readDynamicWorkflowRunNodeResult", params.sessionId);
    }
    await this.ensureHostRecordForJournalRead(params.sessionId);
    const maxBytes = Math.max(
      1,
      Math.min(
        params.maxBytes ?? WORKFLOW_WORKSPACE_LIMITS.resultMaxBytes,
        WORKFLOW_WORKSPACE_LIMITS.resultMaxBytes,
      ),
    );
    const result = await this.host.readDynamicWorkflowRunNodeResult(params.sessionId, {
      runId: params.runId,
      siteId: params.siteId,
      ordinal: params.ordinal,
      maxBytes,
    });
    if (result === undefined) {
      throw new Error(
        `fault.workflowRunNodeResult.notFound: ${params.runId}/${params.siteId}@${params.ordinal}`,
      );
    }
    return v4ConversationWorkflowRunNodeResultResultSchema.parse(result);
  }

  /**
   * 一个产物版本的**整份**字节，带缓存。
   *
   * 端口的 `readArtifact` 返回的是整份字节，而
   * `workflowRunArtifactRead` 是**分块**查询——不缓存的话，一个 20 MiB 的 PDF 按 512 KiB
   * 分 40 块取，就会把整份文件从 store 读 40 遍（800 MiB 的 I/O），而且每一块都要重走一遍
   * journal 授权链。`attachmentRead` 早就有这张表，这里复用它（见 {@link BinaryReadCacheEntry}
   * 关于两个家族共用一张表的论证）。
   *
   * 缓存的是 **promise 而不是结果**，且在发起前就写进表里：并发抓取的多个分块因此共享
   * 同一次读，而不是各自发起一次再各自写一遍缓存。
   *
   * 授权不因缓存被绕过：键里带着 `sessionId`，而 `sessionId` 正是端口那条授权链
   * （run 的 parentSessionId 必须等于它）的比对对象——换一个会话就是另一个键，必然重新
   * 走一次端口。会话销毁时按 `sessionId` 整片清掉，与附件同一条规则。
   *
   * 宿主回 `undefined`（不是你的 run / 无此版本 / 是块看板）在这里**抛错**而不是被缓存：
   * 走既有的 catch 分支把条目删掉，于是一个"发布刚落库、读稍微早了一步"的竞态不会被
   * 负缓存钉死 30 秒。
   */
  private readWorkflowArtifactPayload(params: {
    sessionId: string;
    runId: string;
    artifactId: string;
    version: number;
  }): Promise<{ bytes: Uint8Array; mediaType: string }> {
    const now = this.now();
    this.pruneBinaryReadCache(now);
    // 首段标签 `dwfart`：与附件预览共用同一张表，靠首段隔离（见 BinaryReadCacheEntry）。
    const key = `dwfart\u0000${params.sessionId}\u0000${params.runId}\u0000${params.artifactId}\u0000${params.version}`;
    const cached = this.binaryReadCache.get(key);
    if (cached) {
      cached.accessedAt = now;
      return cached.payload;
    }

    const payload = this.host.readDynamicWorkflowRunArtifact!(params.sessionId, {
      runId: params.runId,
      artifactId: params.artifactId,
      version: params.version,
    })
      .then((artifact) => {
        if (artifact === undefined) {
          throw new Error(
            `fault.workflowRunArtifactRead.notFound: ${params.runId}/${params.artifactId}@${params.version}`,
          );
        }
        const current = this.binaryReadCache.get(key);
        if (current) {
          current.bytes = artifact.bytes.byteLength;
          this.binaryReadCacheBytes += artifact.bytes.byteLength;
          this.pruneBinaryReadCache(this.now());
        }
        // contentType 归一成表里的 mediaType 词汇；值仍是 journal 记录上的那一份
        // （UI 分派渲染器的精确匹配契约），不是 store 按文件名再推的那个。
        return { bytes: artifact.bytes, mediaType: artifact.contentType };
      })
      .catch((error: unknown) => {
        this.deleteBinaryReadCacheEntry(key);
        throw error;
      });
    this.binaryReadCache.set(key, {
      sessionId: params.sessionId,
      accessedAt: now,
      bytes: null,
      payload,
    });
    return payload;
  }

  /**
   * dwf 两个 journal 读面的宿主 record 前置。
   *
   * 这两个 query 都经 app 能力读 journal，而宿主按 sessionId 找 record——历史
   * 会话的 record 只由**订阅**路径激活。renderer 里发现查询的 effect 声明在 lease/订阅
   * effect 之前，而 CLI 严格串行派发请求（`zcode-protocol/transport.ts`，只有 session/stop
   * 越队），于是「重启后打开历史会话」时它必然先于订阅被处理、必然拿到 sessionNotFound：
   * 工具卡的 join 回退整块消失，卡片退回编译态，被打断的 run 连入口都没有。
   *
   * 只拉 record，**不**建 READY publisher：journal 与 conversation log 无关，读一页 run
   * 不需要投影（同一判断见这两个 query 刻意不带 atSeq/atLogEpoch）。习语与 attachmentBegin
   * 逐字相同；`ensureResumed` 自带按会话单飞，与并发订阅共享同一次 activation。
   *
   * 活性判定必须与 subscribe 同一条
   * `hasLiveConversation`，不能只看 `sessionExists`。dwf actor transcript 是 detached live
   * 会话——真 runtime 活在 run service 里、宿主刻意没有 record；嵌套 SessionPane 的发现
   * 查询带着 actor id 打到这里，旧判定就对一条**正在运行**的会话物化出第二个（幽灵）
   * runtime：它向同一份事件日志追加 SessionResumed、丢弃 pending steer、重放 resume hooks，
   * 双写把序列账搞乱，transcript 从此定格（症状是直播冻结在「已工作 xx 秒」）。
   */
  private async ensureHostRecordForJournalRead(sessionId: string): Promise<void> {
    if (this.hasLiveConversation(sessionId)) return;
    await this.coldResume.ensureResumed(sessionId);
  }

  /**
   * 命令路径的冷会话按需恢复（docs/specs/v4-command-cold-session-resume.md）。
   * 与 ensureHostRecordForJournalRead 同形：只拉 record 回注册表，不建 READY publisher。
   * 恢复抛错一律吞掉交 inbox 照旧裁决——store 无此会话仍是 proto.sessionNotFound；
   * 恢复中途失败由后续 handler 执行期按 executionFailed 收口，不在这里提前定性。
   */
  private async ensureCommandSessionResident(rawParams: unknown): Promise<void> {
    const parsed = parseCommandEnvelope(rawParams);
    if (!parsed.ok) return;
    const sessionId = parsed.envelope.sessionId;
    if (sessionId === null || this.hasLiveConversation(sessionId)) return;
    // 受管执行终止只针对活着执行器登记簿里的目标：冷恢复出来的 runtime 不可能持有它们，
    // 恢复既无用又会白白物化一个 runtime。归属由 CLI 登记簿按 sessionId 复核。
    if (parsed.envelope.type === "stopManagedExecution") return;
    try {
      await this.coldResume.ensureResumed(sessionId);
    } catch (error) {
      this.host.onError?.("v4.command.coldResume", error, { sessionId });
    }
  }

  async fileChanges(rawParams: unknown): Promise<V4ConversationFileChangesResult> {
    const params = v4ConversationFileChangesParamsSchema.parse(rawParams);
    if (!this.host.getConversationFileChanges) {
      throw new Error("fault.fileChanges.unsupported");
    }
    const existingReady = this.readyFlights.get(params.sessionId);
    const publisher = existingReady
      ? await existingReady
      : !this.hasLiveConversation(params.sessionId)
        ? await this.ensureColdReadyPublisher(params.sessionId)
        : await this.hydratePublisher(params.sessionId);
    const resolution = this.resolveQueryRowTarget(publisher, params, "fileChanges");
    const messageIds = resolution.messageIds ?? [];
    const targetTurnId = toRuntimeTurnId(resolution.row.turnId);
    return this.host.getConversationFileChanges(
      params.sessionId,
      params.target.rowId,
      messageIds,
      targetTurnId,
    );
  }

  async backgroundBashOutput(rawParams: unknown): Promise<BackgroundBashOutputResult> {
    const { sessionId, workId } = v4BackgroundBashOutputParamsSchema.parse(rawParams);
    // 观察查询不能 hydrate/恢复冷会话；任务由现有 runtime 授权。
    if (!this.host.readBackgroundBashOutput) return { kind: "unsupported", workId };
    return backgroundBashOutputResultSchema.parse(
      await this.host.readBackgroundBashOutput(sessionId, workId),
    );
  }

  /**
   * 会话运行中后台工作清单（archive-running-session-gate.md）。
   * 只读、零 hydrate：同步读会话投影快照的 backgroundWorks，只回运行中条目，
   * 供资源管理器清理动作逐项发 cancelBackgroundWork。未加载/未订阅的会话返回
   * 空清单——残留后台工作的会话必然 live；不在这里触发冷恢复，观察查询不拖起重活。
   */
  async sessionBackgroundWorks(rawParams: unknown): Promise<V4SessionBackgroundWorksResult> {
    const { sessionId } = v4SessionBackgroundWorksParamsSchema.parse(rawParams);
    const snapshot = this.publishers.get(sessionId)?.getSnapshot();
    const works = (snapshot?.backgroundWorks ?? [])
      .filter((work) => work.status === "running")
      .map((work) => ({ workId: work.workId, kind: work.kind, status: work.status }));
    return v4SessionBackgroundWorksResultSchema.parse({ kind: "works", works });
  }

  async sessionStorageUsage(rawParams: unknown): Promise<V4ConversationSessionStorageResult> {
    const { sessionId } = v4ConversationSessionStorageParamsSchema.parse(rawParams);
    if (!this.host.readSessionStorageUsage) {
      throw new V4CapabilityUnsupportedError("sessionStorageUsage", sessionId);
    }
    return v4ConversationSessionStorageResultSchema.parse(
      await this.host.readSessionStorageUsage(sessionId),
    );
  }

  async dismissStorageWarning(rawParams: unknown) {
    const { sessionId } = v4ConversationSessionStorageParamsSchema.parse(rawParams);
    if (!this.host.dismissSessionStorageWarning) {
      throw new V4CapabilityUnsupportedError("dismissStorageWarning", sessionId);
    }
    await this.host.dismissSessionStorageWarning(sessionId);
    return v4ConversationDismissStorageWarningResultSchema.parse({ dismissed: true });
  }

  async sessionArtifactCleanup(rawParams: unknown) {
    const params = v4SessionArtifactCleanupParamsSchema.parse(rawParams);
    if (!this.host.cleanupSessionArtifacts) {
      throw new V4CapabilityUnsupportedError("sessionArtifactCleanup", params.sessionId);
    }
    return v4SessionArtifactCleanupResultSchema.parse(
      await this.host.cleanupSessionArtifacts(params.sessionId, {
        mode: params.mode,
        ...(params.before !== undefined ? { before: params.before } : {}),
        preserveModelTrajectory: params.preserveModelTrajectory,
      }),
    );
  }

  async sandboxConsole(rawParams: unknown): Promise<SandboxConsoleResult> {
    const { sessionId } = sandboxConsoleParamsSchema.parse(rawParams);
    // 观察查询不能 hydrate/恢复冷会话；实例表是进程单例，由现有 runtime 直接读。
    if (!this.host.readSandboxConsole) return { kind: "unsupported", sessionId };
    return sandboxConsoleResultSchema.parse(await this.host.readSandboxConsole(sessionId));
  }

  async sandboxStatus(rawParams: unknown): Promise<SandboxStatusResult> {
    const { sessionId } = sandboxStatusParamsSchema.parse(rawParams);
    // 观察查询不能 hydrate/恢复冷会话；只读 hasLiveInstance，不碰实例内容。
    if (!this.host.readSandboxStatus) return { kind: "unsupported", sessionId };
    return sandboxStatusResultSchema.parse(await this.host.readSandboxStatus(sessionId));
  }

  /**
   * 沙盒实例存在性投影刷新（docs/specs/sandbox-projection-push.md）。
   * 由 sandboxEval（新实例诞生）/ sandboxReset（实例销毁）命令完成后调用：
   * 先以实例表当前值推进投影（无订阅者时同样推进，保证下一次订阅首帧即权威态），
   * 再按既有窗口为各订阅者调度 flush。同值重复调用无操作（publisher 内去重）。
   */
  refreshSandboxProjection(sessionId: string, alive: boolean): void {
    if (this.disposed) return;
    const publisher = this.ensurePublisher(sessionId);
    publisher.publishSandboxState(alive);
    for (const [routeKey, state] of this.flushStates) {
      if (state.sessionId === sessionId) this.scheduleFlush(routeKey, state, publisher);
    }
  }

  /**
   * 冷恢复后沙盒投影对账：堆内存不跨进程，恢复后实例表当前值即权威当前态
   * （三态语义 docs/specs/sandbox-projection-push.md：alive→已确认活着，
   * unavailable→已确认死亡；查询失败/能力缺席→保持未观测 null，不写成死亡）。
   */
  async reconcileSandboxProjectionAfterHydration(sessionId: string): Promise<void> {
    if (this.disposed || !this.host.readSandboxStatus) return;
    try {
      const status = await this.host.readSandboxStatus(sessionId);
      if (status.kind !== "alive" && status.kind !== "unavailable") return;
      this.refreshSandboxProjection(sessionId, status.kind === "alive");
    } catch (error) {
      // 对账失败不打断订阅主路径：投影保持未观测 null（不把失败写成死亡），
      // 诊断走既有 onError 通道。
      this.host.onError?.("v4.sandboxSeed", error);
    }
  }

  async fileRewindPreview(rawParams: unknown): Promise<V4ConversationFileRewindPreviewResult> {
    const params = v4ConversationFileRewindPreviewParamsSchema.parse(rawParams);
    if (!this.host.previewConversationFileRewind) {
      throw new Error("fault.fileRewindPreview.unsupported");
    }
    const existingReady = this.readyFlights.get(params.sessionId);
    const publisher = existingReady
      ? await existingReady
      : !this.host.sessionExists(params.sessionId)
        ? await this.ensureColdReadyPublisher(params.sessionId)
        : await this.hydratePublisher(params.sessionId);
    const resolution = this.resolveQueryRowTarget(publisher, params, "fileRewindPreview");
    const messageIds = resolution.messageIds ?? [];
    const targetTurnId = toRuntimeTurnId(resolution.row.turnId);
    return this.host.previewConversationFileRewind(
      params.sessionId,
      params.target.rowId,
      messageIds,
      targetTurnId,
    );
  }

  private resolveQueryRowTarget(
    publisher: ConversationTopicPublisher,
    params: {
      target: ConversationRowTarget;
      baseRevision: number;
      baseLogEpoch: string;
    },
    action: "fileChanges" | "fileRewindPreview",
  ): Extract<ReturnType<ConversationTopicPublisher["resolveRowActionTarget"]>, { ok: true }> {
    const snapshot = publisher.getSnapshot();
    if (params.baseLogEpoch !== snapshot.logEpoch) throw new Error("proto.staleLogEpoch");
    if (params.baseRevision !== snapshot.revision) throw new Error("proto.staleRevision");
    const resolution = publisher.resolveRowActionTarget(params.target, action);
    if (!resolution.ok) throw new Error(resolution.reasonCode);
    return resolution;
  }

  /** begin 只 admission metadata，不解码/暂存 full payload。 */
  async attachmentBegin(rawParams: unknown): Promise<V4AttachmentBeginResult> {
    const params = v4AttachmentBeginParamsSchema.parse(rawParams);
    if (!this.host.putSessionAttachment) {
      throw new Error("fault.attachment.putUnsupported");
    }
    if (!this.host.sessionExists(params.sessionId)) {
      await this.coldResume.ensureResumed(params.sessionId);
    }
    return this.attachmentUploads.begin(params);
  }

  async attachmentChunk(rawParams: unknown): Promise<V4AttachmentChunkResult> {
    return this.attachmentUploads.chunk(v4AttachmentChunkParamsSchema.parse(rawParams));
  }

  attachmentCommit(rawParams: unknown): Promise<V4AttachmentCommitResult> {
    return this.attachmentUploads.commit(v4AttachmentCommitParamsSchema.parse(rawParams));
  }

  async attachmentAbort(rawParams: unknown): Promise<void> {
    await this.attachmentUploads.abort(v4AttachmentAbortParamsSchema.parse(rawParams));
  }

  async attachmentRead(rawParams: unknown): Promise<V4AttachmentReadResult> {
    const params = v4AttachmentReadParamsSchema.parse(rawParams);
    if (!this.host.readSessionAttachment) {
      throw new Error("fault.attachment.readUnsupported");
    }
    const existingReady = this.readyFlights.get(params.sessionId);
    const publisher = existingReady
      ? await existingReady
      : !this.host.sessionExists(params.sessionId)
        ? await this.ensureColdReadyPublisher(params.sessionId)
        : await this.hydratePublisher(params.sessionId);
    const resolution = this.resolveReadableMediaAttachment(
      publisher,
      params.sessionId,
      params.ref,
      params.target,
      params.attachmentIndex,
    );
    if (!resolution) {
      // renderer 传来的 ref 不能直接成为文件路径；必须先由当前 session
      // 的权威 user row 证明归属，避免跨 session 或任意路径读取。
      throw new Error("fault.attachment.previewRefNotAuthorized");
    }

    const payload = await this.readAttachmentPayload(
      params.sessionId,
      params.ref,
      resolution.attachment.mime,
      resolution.messageId,
      resolution.attachmentIndex,
    );
    if (params.offset > payload.bytes.byteLength) {
      throw new Error("fault.attachment.previewRangeInvalid");
    }
    const end = Math.min(payload.bytes.byteLength, params.offset + params.limit);
    const chunk = payload.bytes.subarray(params.offset, end);
    return {
      dataBase64: Buffer.from(chunk).toString("base64"),
      mediaType: payload.mediaType,
      totalBytes: payload.bytes.byteLength,
      nextOffset: end < payload.bytes.byteLength ? end : null,
    };
  }

  async conversationAttachmentRead(
    rawParams: unknown,
  ): Promise<V4ConversationAttachmentReadResult> {
    const params = v4ConversationAttachmentReadParamsSchema.parse(rawParams);
    if (!this.host.readSessionAttachment) {
      throw new ZCodeAttachmentFaultError(ZCODE_ATTACHMENT_FAULT_CODES.readUnsupported);
    }
    const existingReady = this.readyFlights.get(params.sessionId);
    const publisher = existingReady
      ? await existingReady
      : !this.host.sessionExists(params.sessionId)
        ? await this.ensureColdReadyPublisher(params.sessionId)
        : await this.hydratePublisher(params.sessionId);
    const row = publisher
      .getSnapshot()
      .rows.window.find(
        (candidate) =>
          candidate.rowId === params.target.rowId && candidate.entityId === params.target.entityId,
      );
    if (row?.kind !== "userInput") {
      throw new ZCodeAttachmentFaultError(ZCODE_ATTACHMENT_FAULT_CODES.shareReadNotAuthorized);
    }
    const attachment = row.attachments?.[params.attachmentIndex];
    if (!attachment || (attachment.ref !== params.ref && attachment.previewRef !== params.ref)) {
      throw new ZCodeAttachmentFaultError(ZCODE_ATTACHMENT_FAULT_CODES.shareReadNotAuthorized);
    }
    const messageId = publisher.getMessageIdForRow(row.rowId) ?? undefined;
    let payload: { bytes: Uint8Array; mediaType: string };
    try {
      payload = await this.readAttachmentPayload(
        params.sessionId,
        params.ref,
        attachment.mime,
        messageId,
        params.attachmentIndex,
        true,
      );
    } catch (error) {
      throw toShareStatFault(error);
    }
    if (params.offset > payload.bytes.byteLength) {
      throw new Error("fault.attachment.previewRangeInvalid");
    }
    const end = Math.min(payload.bytes.byteLength, params.offset + params.limit);
    const chunk = payload.bytes.subarray(params.offset, end);
    return v4ConversationAttachmentReadResultSchema.parse({
      dataBase64: Buffer.from(chunk).toString("base64"),
      mediaType: payload.mediaType,
      totalBytes: payload.bytes.byteLength,
      nextOffset: end < payload.bytes.byteLength ? end : null,
    });
  }

  async conversationAttachmentStat(
    rawParams: unknown,
  ): Promise<V4ConversationAttachmentStatResult> {
    const params = v4ConversationAttachmentStatParamsSchema.parse(rawParams);
    if (!this.host.statSessionAttachment) {
      throw new ZCodeAttachmentFaultError(ZCODE_ATTACHMENT_FAULT_CODES.statUnsupported);
    }
    const existingReady = this.readyFlights.get(params.sessionId);
    const publisher = existingReady
      ? await existingReady
      : !this.host.sessionExists(params.sessionId)
        ? await this.ensureColdReadyPublisher(params.sessionId)
        : await this.hydratePublisher(params.sessionId);
    const row = publisher
      .getSnapshot()
      .rows.window.find(
        (candidate) =>
          candidate.rowId === params.target.rowId && candidate.entityId === params.target.entityId,
      );
    if (row?.kind !== "userInput") {
      throw new ZCodeAttachmentFaultError(ZCODE_ATTACHMENT_FAULT_CODES.shareStatNotAuthorized);
    }
    const attachment = row.attachments?.[params.attachmentIndex];
    if (!attachment || (attachment.ref !== params.ref && attachment.previewRef !== params.ref)) {
      throw new ZCodeAttachmentFaultError(ZCODE_ATTACHMENT_FAULT_CODES.shareStatNotAuthorized);
    }
    const messageId = publisher.getMessageIdForRow(row.rowId) ?? undefined;
    let result: { totalBytes: number; mediaType: string; mtimeMs?: number };
    try {
      result = await this.host.statSessionAttachment(params.sessionId, {
        ref: params.ref,
        mime: attachment.mime,
        ...(messageId ? { messageId } : {}),
        attachmentIndex: params.attachmentIndex,
      });
    } catch (error) {
      // 「附件确实不在了」是 share 预检唯一能确定判定为跳过的分类，必须以稳定码上抛；
      // 否则 service 只能猜错误文本。
      throw toShareStatFault(error);
    }
    // stat 结果曾被 30MiB 的 schema 上限卡住，超大附件在这里抛 ZodError，
    // 于是 share 预检把「已知容量超限」这个确定阻断降级成 deferred 并静默丢内容。
    // 上限放宽后仍需要一个显式出口：真的超过协议可表达范围时给出稳定码。
    if (result.totalBytes > PROTOCOL_V4_LIMITS.attachmentStatMaxBytes) {
      throw new ZCodeAttachmentFaultError(ZCODE_ATTACHMENT_FAULT_CODES.shareStatTooLarge);
    }
    return v4ConversationAttachmentStatResultSchema.parse(result);
  }

  async attachmentPreviewSource(rawParams: unknown): Promise<V4AttachmentPreviewSourceResult> {
    const params = v4AttachmentPreviewSourceParamsSchema.parse(rawParams);
    const existingReady = this.readyFlights.get(params.sessionId);
    const publisher = existingReady
      ? await existingReady
      : !this.host.sessionExists(params.sessionId)
        ? await this.ensureColdReadyPublisher(params.sessionId)
        : await this.hydratePublisher(params.sessionId);
    const resolution = this.resolveReadableMediaAttachment(
      publisher,
      params.sessionId,
      params.ref,
      params.target,
      params.attachmentIndex,
    );
    if (!resolution) {
      throw new Error("fault.attachment.previewRefNotAuthorized");
    }
    if (
      params.clientMode !== "desktop-continuous" ||
      !resolution.attachment.mime.startsWith("video/") ||
      !this.host.resolveSessionAttachmentPreviewSource
    ) {
      return { kind: "chunked" };
    }
    const result = await this.host.resolveSessionAttachmentPreviewSource(params.sessionId, {
      ref: params.ref,
      mime: resolution.attachment.mime,
      ...(resolution.messageId ? { messageId: resolution.messageId } : {}),
      ...(resolution.attachmentIndex !== undefined
        ? { attachmentIndex: resolution.attachmentIndex }
        : {}),
    });
    return v4AttachmentPreviewSourceResultSchema.parse(result);
  }

  private resolveReadableMediaAttachment(
    publisher: ConversationTopicPublisher,
    sessionId: string,
    ref: string,
    target?: { rowId: number; entityId: string },
    attachmentIndex?: number,
  ): { attachment: AttachmentRef; messageId?: string; attachmentIndex?: number } | null {
    const isPreviewable = (attachment: AttachmentRef) =>
      isPreviewableAttachmentMime(attachment.mime);
    const matchesRef = (attachment: AttachmentRef) =>
      attachment.ref === ref || attachment.previewRef === ref;
    if (target && attachmentIndex !== undefined) {
      const row = publisher
        .getSnapshot()
        .rows.window.find(
          (candidate) => candidate.rowId === target.rowId && candidate.entityId === target.entityId,
        );
      if (row?.kind !== "userInput") return null;
      const attachment = row.attachments?.[attachmentIndex];
      if (!attachment || !isPreviewable(attachment) || !matchesRef(attachment)) {
        return null;
      }
      // 热态 renderer 可能还持有 original ref，而 hydrate 后的权威 row 已补
      // previewRef；两者属于同一个 row/index，授权不能因投影时序不同而误判为跨行读取。
      const messageId = publisher.getMessageIdForRow(row.rowId);
      return {
        attachment,
        attachmentIndex,
        ...(messageId ? { messageId } : {}),
      };
    }

    // 旧 renderer 没有 row target，无法按消息定位持久 artifact；一旦
    // previewRef 存在就只能授权该 durable ref，不能重新放行可变的原始路径。
    for (const row of publisher.getSnapshot().rows.window) {
      if (row.kind === "userInput") {
        for (const attachment of row.attachments ?? []) {
          if (!isPreviewable(attachment)) continue;
          if ((attachment.previewRef ?? attachment.ref) === ref) return { attachment };
        }
      }
      if (
        row.kind === "assistantText" &&
        artifactRefBelongsToSession(ref, sessionId) &&
        extractMarkdownArtifactImageRefs(row.text).includes(ref)
      ) {
        // assistant Markdown 可以引用工具产出的 session artifact，
        // 但旧授权只查看 userInput.attachments，导致合法图片到 UI 后被 harden
        // 拦截。仍以当前 session 的权威投影做精确 ref 授权，绝不接受 renderer
        // 自报的任意 artifact/path。Markdown 是模型可控文本，所以 URI authority
        // 还必须与当前请求 session 精确匹配；仅“当前投影里出现过”不能证明它有权
        // 读取另一个 session 的 artifact。
        return {
          attachment: {
            ref,
            fileName: "assistant-image",
            mime: "image/*",
            bytes: 0,
          },
        };
      }
    }
    // 队列项的附件还没落成 user row，但它们同样是 session 自有事实：队列项是本
    // session 自己收下的引用。撤回编辑要在删除队列项之前读回预览字节，那时授权
    // 只能由队列项证明（见 docs/specs/conversation-queue-edit-attachment-preview.md）。
    const queueAttachment = findAuthorizedQueueAttachment({
      queueItems: publisher.getSnapshot().queue.items,
      ref,
    });
    if (queueAttachment) return { attachment: queueAttachment };
    return null;
  }

  /**
   * 读取附件全部字节（带 TTL/容量缓存）。
   *
   * 注意语义：conversationAttachmentRead 的 offset/limit 是**切片**，不是流式读取——
   * 每个首次请求都会把整个附件物化进内存再切片，后续 chunk 命中同一份缓存。
   * 接入方不要把 chunk 协议当作「按需分段拉取」来规划超大文件；真正的 range 读取
   * 需要 host 侧 readBinaryFile 支持 offset（尚未实现）。
   */
  private readAttachmentPayload(
    sessionId: string,
    ref: string,
    mime: string,
    messageId?: string,
    attachmentIndex?: number,
    allowGeneric = false,
  ): Promise<{ bytes: Uint8Array; mediaType: string }> {
    const now = this.now();
    this.pruneBinaryReadCache(now);
    // 首段标签 `att`：这张表与 dwf 产物字节共用（见 BinaryReadCacheEntry），两个键空间
    // 只能靠一个不可能相等的首段隔离。
    const key = `att\u0000${sessionId}\u0000${messageId ?? "legacy"}\u0000${attachmentIndex ?? -1}\u0000${ref}`;
    const cached = this.binaryReadCache.get(key);
    if (cached) {
      cached.accessedAt = now;
      return cached.payload;
    }

    // 预览读取曾复用上传的 20MiB 总量上限；video 使用已有全局输入上限，
    // image 和上传事务继续保持原边界。
    const maxBytes = allowGeneric
      ? PROTOCOL_V4_LIMITS.attachmentPreviewMaxBytes
      : mime.startsWith("video/")
        ? PROTOCOL_V4_LIMITS.attachmentPreviewMaxBytes
        : PROTOCOL_V4_LIMITS.attachmentMaxBytes;
    const payload = this.host.readSessionAttachment!(sessionId, {
      ref,
      mime,
      maxBytes,
      ...(messageId ? { messageId } : {}),
      ...(attachmentIndex !== undefined ? { attachmentIndex } : {}),
    })
      .then((result) => {
        const resultMime = result.mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
        if (
          !allowGeneric &&
          !resultMime.startsWith("image/") &&
          !resultMime.startsWith("video/") &&
          resultMime !== "application/pdf"
        ) {
          throw new ZCodeAttachmentFaultError(ZCODE_ATTACHMENT_FAULT_CODES.previewNotMedia);
        }
        if (result.bytes.byteLength > maxBytes) {
          throw new ZCodeAttachmentFaultError(ZCODE_ATTACHMENT_FAULT_CODES.previewTooLarge);
        }
        const current = this.binaryReadCache.get(key);
        if (current) {
          current.bytes = result.bytes.byteLength;
          this.binaryReadCacheBytes += result.bytes.byteLength;
          this.pruneBinaryReadCache(this.now());
        }
        return result;
      })
      .catch((error) => {
        this.deleteBinaryReadCacheEntry(key);
        throw error;
      });
    this.binaryReadCache.set(key, { sessionId, accessedAt: now, bytes: null, payload });
    return payload;
  }

  private pruneBinaryReadCache(now = this.now()): void {
    for (const [key, entry] of this.binaryReadCache) {
      if (now - entry.accessedAt > PROTOCOL_V4_LIMITS.attachmentReadCacheTtlMs) {
        this.deleteBinaryReadCacheEntry(key);
      }
    }
    if (this.binaryReadCacheBytes <= PROTOCOL_V4_LIMITS.attachmentReadCacheMaxBytes) return;
    const oldest = [...this.binaryReadCache.entries()]
      .filter(([, entry]) => entry.bytes !== null)
      .sort((left, right) => left[1].accessedAt - right[1].accessedAt);
    for (const [key] of oldest) {
      this.deleteBinaryReadCacheEntry(key);
      if (this.binaryReadCacheBytes <= PROTOCOL_V4_LIMITS.attachmentReadCacheMaxBytes) break;
    }
  }

  private deleteBinaryReadCacheEntry(key: string): void {
    const entry = this.binaryReadCache.get(key);
    if (!entry) return;
    this.binaryReadCache.delete(key);
    this.binaryReadCacheBytes = Math.max(0, this.binaryReadCacheBytes - (entry.bytes ?? 0));
  }

  /** v4/conversation/unsubscribe。 */
  unsubscribe(rawParams: unknown): void {
    const params = v4ConversationUnsubscribeParamsSchema.parse(rawParams);
    const sessionId = parseConversationTopic(params.topic);
    if (sessionId === null) {
      const workspaceId = parseSessionsIndexTopic(params.topic);
      if (workspaceId !== null) {
        this.indexPublishers
          .get(workspaceId)
          ?.unsubscribe(params.subscriptionId, params.connectionId);
        return;
      }
      const configWorkspaceId = parseWorkspaceConfigTopic(params.topic);
      if (configWorkspaceId !== null) {
        this.configPublishers
          .get(configWorkspaceId)
          ?.unsubscribe(params.subscriptionId, params.connectionId);
      }
      return;
    }
    const routeKey = subscriptionRouteKey(params.topic, params.subscriptionId, params.connectionId);
    const state = this.flushStates.get(routeKey);
    if (!state) return;
    if (state?.timer) clearTimeout(state.timer);
    this.flushStates.delete(routeKey);
    // 裸 subscriptionId 在不同 topic/connection 可碰撞；旧网关先按 subId
    // 反查再对三类 publisher 广撒网，会删掉别的连接。topic + connection 必须同时命中。
    this.publishers.get(sessionId)?.unsubscribe(params.subscriptionId, params.connectionId);
  }

  /**
   * v4/command：inbox 六态裁决；accepted 时执行副作用并把终态随响应返回。
   *
   * 这里曾经"立即回初始 ACK、后台 settle"，
   * 导致 createSession/forkAssistant 的调用方拿不到 result.sessionId（settle 只回填
   * 幂等表，只有同 commandId 重试才能读到）——违反
   * 「accepted 即时带 result」。命令副作用本身是快返回的（sendPrompt 后台起 turn），
   * await 不会把 RPC 挂到整个 turn 结束，所以同步等待终态。
   * settle 仍然固化结果供 duplicate 重放。
   */
  async handleCommand(rawParams: unknown): Promise<CommandAck> {
    let ttftCapacityRejected = false;
    const ttftCommand =
      typeof rawParams === "object" && rawParams !== null && "ttft" in rawParams
        ? parseCommandEnvelope(rawParams)
        : undefined;
    if (ttftCommand?.ok && ttftCommand.envelope.ttft) {
      const sessionId = ttftCommand.envelope.sessionId;
      const control = sessionId ? this.publishers.get(sessionId)?.getSnapshot().control : undefined;
      ttftCapacityRejected = !this.localTtft.receive(
        ttftCommand.envelope,
        control?.canStop === true,
      );
    }
    // READY 只存在于冷恢复窗口；正常命令直接进入 inbox，避免重复解析信封。
    if (this.readyFlights.size > 0) {
      const parsed = parseCommandEnvelope(rawParams);
      const sessionId = parsed.ok ? parsed.envelope.sessionId : null;
      const ready = sessionId === null ? undefined : this.readyFlights.get(sessionId);
      if (ready) await ready;
    }
    // 冷会话命令按需恢复（docs/specs/v4-command-cold-session-resume.md）：session-scoped
    // 命令落在「store 有、内存注册表无」的会话时，先经单飞恢复把 record 拉回注册表，
    // 再进 inbox 裁决。恢复失败（store 无此会话/中途失败）不抛，由 inbox 照旧
    // sessionNotFound 拒绝，保持既有语义；判定沿用 hasLiveConversation（含 detached live
    // 会话保护），避免对真 runtime 活在别处的会话物化出第二个幽灵 runtime。
    await this.ensureCommandSessionResident(rawParams);

    const outcome = await this.inbox.handle(rawParams);
    if (outcome.kind === "ack")
      return {
        ...outcome.ack,
        ...(ttftCapacityRejected ? { ttftExcluded: "capacity" as const } : {}),
      };
    this.localTtft.admitted(outcome.envelope.commandId);
    let durableInputIntent: ConversationInputIntent | null = null;
    let settledAck: CommandAck | null = null;
    type CommandFinal = Parameters<typeof outcome.settle>[0];
    const reportError = (scope: string, error: unknown): void => {
      try {
        this.host.onError?.(scope, error);
      } catch {
        // 错误观察器不能反向破坏 command final 与 session FIFO 的收口。
      }
    };
    const settleOnce = (final: CommandFinal): CommandAck => {
      if (settledAck) return settledAck;
      const ack = {
        ...outcome.ack,
        ...final,
        ...(ttftCapacityRejected ? { ttftExcluded: "capacity" as const } : {}),
      };
      outcome.settle(final);
      settledAck = ack;
      return ack;
    };
    const cancelDurableInput = async (reason: string): Promise<void> => {
      if (!durableInputIntent) return;
      try {
        await this.host.cancelCommandInput?.(outcome.envelope, outcome.queueItemId, reason);
      } catch (cancelError) {
        // 原命令 ACK 必须保留真实执行结果；ledger cancel 失败单独告警，不能覆盖原错误。
        reportError("v4.command.input.cancel", cancelError);
      }
    };
    const releaseDurableInput = (
      final: Pick<CommandAck, "status" | "reasonCode" | "message" | "result">,
    ) => {
      if (!durableInputIntent || outcome.envelope.sessionId === null) return;
      try {
        this.inbox.releaseLiveInput(
          {
            sessionId: outcome.envelope.sessionId,
            commandId: durableInputIntent.sourceCommandId,
          },
          { ...outcome.ack, ...final },
        );
      } catch (releaseError) {
        reportError("v4.command.input.release", releaseError);
      }
    };
    try {
      const admission = {
        admissionSeq: outcome.admissionSeq,
        admittedAt: outcome.admittedAt,
        queueItemId: outcome.queueItemId,
      };
      const admissionPublisher =
        outcome.envelope.type === "createSession"
          ? new ConversationTopicPublisher(`pending-${outcome.envelope.commandId}`, "admission", {
              now: this.now,
            })
          : outcome.envelope.sessionId === null
            ? null
            : this.ensurePublisher(outcome.envelope.sessionId);
      const admissionProjectionBytes = admissionPublisher?.measureInputAdmissionProjectionBytes(
        outcome.envelope,
        admission,
      );
      if (
        admissionProjectionBytes !== null &&
        admissionProjectionBytes !== undefined &&
        admissionProjectionBytes > PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxBytes
      ) {
        return settleOnce({
          status: "failed",
          reasonCode: "proto.payloadTooLarge",
          message: `conversation projection would exceed ${PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxBytes} bytes`,
        });
      }
      durableInputIntent =
        (await this.host.admitCommandInput?.(outcome.envelope, admission)) ?? null;
      if (durableInputIntent && outcome.envelope.sessionId !== null) {
        this.inbox.pinLiveInput(outcome.envelope.sessionId, durableInputIntent);
      }
      const result = await this.host.executeCommand(outcome.envelope, admission);
      // 新建/侧聊命令采用结果会话的开关，避免把父会话或当前 App 设置误记到新会话。
      const telemetrySessionId =
        result?.type === "createSession" || result?.type === "createSelectionSideSession"
          ? result.sessionId
          : outcome.envelope.sessionId;
      const memoryEnabled = telemetrySessionId
        ? this.host.getSessionMemoryEnabled?.(telemetrySessionId)
        : undefined;
      const final = {
        status: "accepted" as const,
        ...(result ? { result } : {}),
        ...(memoryEnabled !== undefined ? { memoryEnabled } : {}),
      };
      return settleOnce(final);
    } catch (error) {
      // noop 不是失败（同值切换收口）：不进 onError，noop ACK 返回。
      if (error instanceof V4CommandNoopError) {
        await cancelDurableInput(error.reasonCode);
        const final = {
          status: "noop" as const,
          reasonCode: error.reasonCode,
        };
        releaseDurableInput(final);
        return settleOnce(final);
      }
      reportError("v4.command.execute", error);
      // 携带 reasonCode 的领域错误（V4PromptRejectedError / heldQueueDispositionRequired 等）
      // 原样上行，客户端才能按 guard 错误码分流；否则归一 executionFailed。
      const domainReasonCode =
        typeof (error as { reasonCode?: unknown } | null)?.reasonCode === "string"
          ? String((error as { reasonCode: string }).reasonCode)
          : null;
      const final = {
        status: "failed" as const,
        reasonCode:
          error instanceof V4CommandNotImplementedError
            ? "fault.command.notImplemented"
            : (domainReasonCode ?? "fault.command.executionFailed"),
        message: error instanceof Error ? error.message : String(error),
      };
      await cancelDurableInput(final.reasonCode);
      releaseDurableInput(final);
      return settleOnce(final);
    } finally {
      if (!settledAck) {
        // publisher/measure/admission 任一同步异常过去会跳过 settle，
        // 导致相同 command 永久等待、同 session FIFO 也无法继续 admission。
        const final = {
          status: "failed" as const,
          reasonCode: "fault.command.executionFailed",
          message: "command admission terminated before a durable final was recorded",
        };
        releaseDurableInput(final);
        settleOnce(final);
      }
    }
  }

  /** v4/commands/query：同 key 与 handleCommand 共用 CommandInbox gate。 */
  async queryCommands(rawParams: unknown): Promise<CommandsQueryResult> {
    const receivedAt = localTtftNow();
    const params = commandsQueryParamsSchema.parse(rawParams);
    // 校准是纯时钟探测，不能触发命令账本查询、恢复或 admission gate。
    if (params.clock)
      return {
        results: params.commands.map((key) => ({ key, result: "unknown" as const })),
        clock: { instanceId: this.localTtft.instanceId, receivedAt, sentAt: localTtftNow() },
      };
    await Promise.all(
      params.commands.map((key) => {
        const ready = key.sessionId === null ? undefined : this.readyFlights.get(key.sessionId);
        return ready;
      }),
    );
    return commandsQueryResultSchema.parse({
      results: await this.inbox.query(params.commands),
    });
  }

  getQueueItem(sessionId: string, queueItemId: string): QueueItem | null {
    const snapshot = this.publishers.get(sessionId)?.getSnapshot();
    const item = snapshot?.queue.items.find((candidate) => candidate.queueItemId === queueItemId);
    return item ?? null;
  }

  hasQueueItemKind(sessionId: string, kind: QueueItem["kind"]): boolean {
    return Boolean(
      this.publishers
        .get(sessionId)
        ?.getSnapshot()
        .queue.items.some((candidate) => candidate.kind === kind),
    );
  }

  hasQueuedDelivery(sessionId: string, delivery: "guide" | "queue"): boolean {
    return Boolean(
      this.publishers
        .get(sessionId)
        ?.getSnapshot()
        .queue.items.some((candidate) => candidate.delivery.admitted === delivery),
    );
  }

  getQueueLength(sessionId: string): number {
    return this.publishers.get(sessionId)?.getSnapshot().queue.items.length ?? 0;
  }

  /** Resident 回收保护：publisher queue 与 CommandInbox pinned facts 任一存在都不可关闭。 */
  hasResidencyBlockingCommands(sessionId: string): boolean {
    return this.getQueueLength(sessionId) > 0 || this.inbox.hasPinnedSessionState(sessionId);
  }

  getQueueHead(sessionId: string): {
    autoDrain: boolean;
    dispatchState: QueueItem["dispatch"]["state"];
    kind: QueueItem["kind"];
    queueItemId: string;
    text: string;
  } | null {
    const snapshot = this.publishers.get(sessionId)?.getSnapshot();
    const item = snapshot?.queue.items[0];
    if (!snapshot || !item) return null;
    return {
      autoDrain: snapshot.queue.autoDrain,
      dispatchState: item.dispatch.state,
      kind: item.kind,
      queueItemId: item.queueItemId,
      text: item.text,
    };
  }

  /**
   * 当前输入路由模式（v4 原生能力，供命令层 host.getInputRoutingMode 使用）：
   * held choice 裁决（heldQueueInputRequiresChoice）读投影 inputRouting.mode。
   */
  getInputRoutingMode(
    sessionId: string,
  ): "startNow" | "enqueue" | "guide" | "reject" | "choice" | null {
    return this.publishers.get(sessionId)?.getSnapshot().inputRouting.mode ?? null;
  }

  getSessionFollowupMode(sessionId: string): "queue" | "guide" | null {
    return this.publishers.get(sessionId)?.getSnapshot().config.followupMode ?? null;
  }

  /**
   * rowId → 权威 messageId（v4 原生能力，供 forkAssistant/retryTurn 定位 assistant 行）。
   * 会话无 publisher / 行不存在 / 非 assistant 行 → null（命令层据此 reject，不静默兜底）。
   */
  getMessageIdForRow(sessionId: string, rowId: number): string | null {
    return this.publishers.get(sessionId)?.getMessageIdForRow(rowId) ?? null;
  }

  resolveRowActionTarget(
    sessionId: string,
    target: ConversationRowTarget,
    action: ConversationRowTargetAction,
  ) {
    return this.publishers.get(sessionId)?.resolveRowActionTarget(target, action) ?? null;
  }

  /** rowId → 所属 product turn 内所有 transcript messageId（文件摘要撤销 / diff 查询）。 */
  getMessageIdsForTurnRow(sessionId: string, rowId: number): string[] {
    return this.publishers.get(sessionId)?.getMessageIdsForTurnRow(rowId) ?? [];
  }

  /** fork 目标必须是所属轮最后一段 assistantText（无投影 → null，按未知处理）。 */
  isLatestAssistantSegmentRow(sessionId: string, rowId: number): boolean | null {
    return this.publishers.get(sessionId)?.isLatestAssistantSegmentRow(rowId) ?? null;
  }

  resolveStableForkCandidate(sessionId: string, rowId: number) {
    return this.publishers.get(sessionId)?.resolveStableForkCandidate(rowId) ?? null;
  }

  /** latestAssistantRetryOnly：retry 目标必须是全时间线最新且有 realUser cause 的 assistantText。 */
  isLatestRetryAssistantRow(sessionId: string, rowId: number): boolean | null {
    return this.publishers.get(sessionId)?.isLatestRetryAssistantRow(rowId) ?? null;
  }

  /** edit 目标必须是当前投影中仍可编辑的 realUser userInput row（末轮与中间轮）。 */
  isEditableUserRow(sessionId: string, rowId: number): boolean | null {
    return this.publishers.get(sessionId)?.isEditableUserRow(rowId) ?? null;
  }

  /** rowId → 目标行及其后全部 messageId（中间轮编辑的文件回滚范围）。 */
  getMessageIdsAfterRow(sessionId: string, rowId: number): string[] {
    return this.publishers.get(sessionId)?.getMessageIdsAfterRow(rowId) ?? [];
  }

  /** rowId → product turnId（editUserQuery 无 assistant anchor 时回查 user messageId）。 */
  getTurnIdForRow(sessionId: string, rowId: number): string | null {
    return this.publishers.get(sessionId)?.getTurnIdForRow(rowId) ?? null;
  }

  /**
   * rowId → 所属 turn 的 rewind 锚点 messageId（供 editUserQuery：user 行无 messageId，
   * 用同 turn 内 assistant 行的 messageId 作 `/rewind` 目标）。
   */
  getTurnRewindAnchor(sessionId: string, rowId: number): string | null {
    return this.publishers.get(sessionId)?.getTurnRewindAnchor(rowId) ?? null;
  }

  /**
   * 某会话当前全部 conversation 订阅 id（供隐藏搜索会话终态同步刷出）。
   * 只读 flushStates，不触碰定时器与订阅状态。
   */
  conversationSubscriptionIds(sessionId: string): string[] {
    const out: string[] = [];
    for (const state of this.flushStates.values()) {
      if (state.sessionId === sessionId) out.push(state.subscriptionId);
    }
    return out;
  }

  /** 会话关闭：清 publisher 与其全部订阅调度；hydration 标记同清（重开走冷启动重建）；
   *  并从其 workspace index 移除该会话（session.removed 推给列表订阅者）。 */
  disposeSession(sessionId: string): void {
    this.cleanupSessionRuntime(sessionId, {
      clearCommandInbox: false,
      notifyIndexRemoved: true,
    });
  }

  /**
   * Resident 容量去激活：与 disposeSession 相同的内存运行态清理，但**不**从 sessions-index
   * 移除会话（不发 session.removed）——去激活是纯内存优化，侧边栏列表项必须原样
   * 保留，再次订阅经冷恢复透明重建。
   */
  deactivateSession(sessionId: string): void {
    this.cleanupSessionRuntime(sessionId, {
      clearCommandInbox: true,
      notifyIndexRemoved: false,
    });
  }

  /**
   * Resident 回收纯预检：调用方可在拆 runtime event subscription 前拒绝不安全回收。
   * deactivateSession 内仍复用同一校验，防止未来新增调用方绕过执行面 preflight。
   */
  assertSessionRuntimeDeactivatable(sessionId: string): void {
    if (!this.inbox.hasPinnedSessionState(sessionId)) return;
    throw new Error(`Session command inbox is still pinned: ${sessionId}`);
  }

  /** Resident 回收判定：该会话是否还有 conversation 订阅者（桌面 tab / 手机 remote）。 */
  hasConversationSubscribers(sessionId: string): boolean {
    return this.publishers.get(sessionId)?.hasSubscribers() ?? false;
  }

  getPendingInteractions(sessionId: string) {
    return this.publishers.get(sessionId)?.getSnapshot().pendingInteractions ?? [];
  }

  /**
   * 内存诊断计数器。只读 size，不触碰状态。
   * detachedLive 用于观察子 session publisher 是否随父 session 释放。
   */
  collectMemoryDiagnostics(): Record<string, number> {
    return {
      publishers: this.publishers.size,
      detachedLive: this.detachedLiveSessions.size,
      detachedTerminal: this.detachedTerminalAt.size,
      rawSeqStates: this.rawSequenceStates.size,
    };
  }

  private cleanupSessionRuntime(
    sessionId: string,
    options: { clearCommandInbox: boolean; notifyIndexRemoved: boolean },
  ): void {
    if (options.clearCommandInbox) {
      // 清掉 in-flight/live 命令会破坏幂等与 FIFO。resident facts 已在回收前
      // 拦截；若这里仍命中，必须在拆 publisher 之前失败，不能留下半清状态。
      this.assertSessionRuntimeDeactivatable(sessionId);
    }
    this.rejectProjectionEventWaiters(
      sessionId,
      new ProjectionEventCommitWaitError(
        "fault.projectionEventCommit.disposed",
        `conversation session disposed while waiting for projection event commit: ${sessionId}`,
      ),
    );
    this.attachmentUploads.clearSession(sessionId);
    for (const [key, entry] of this.binaryReadCache) {
      if (entry.sessionId === sessionId) this.deleteBinaryReadCacheEntry(key);
    }
    if (options.notifyIndexRemoved) {
      // 先取 workspaceId（会话 record 还在时），把 session.removed 推给列表订阅者。
      try {
        const workspaceId = this.host.getSessionWorkspaceId?.(sessionId) ?? null;
        if (workspaceId !== null) {
          const indexPublisher = this.indexPublishers.get(workspaceId);
          // 无订阅者时也必须先更新 projection，避免已有 publisher 在下次
          // subscribe 的 snapshot 中复活已删除会话；flushIndex 对空订阅自然 no-op。
          if (indexPublisher?.removeSession(sessionId)) {
            this.flushIndex(workspaceId);
          }
        }
      } catch (error) {
        this.host.onError?.("v4.sessionsIndex.remove", error);
      }
    }
    for (const [routeKey, state] of this.flushStates) {
      if (state.sessionId !== sessionId) continue;
      if (state.timer) clearTimeout(state.timer);
      this.flushStates.delete(routeKey);
    }
    const disposedPublisher = this.publishers.get(sessionId);
    if (disposedPublisher) this.streamingPlanToolIds.delete(disposedPublisher);
    this.publishers.delete(sessionId);
    this.hydratedSessions.delete(sessionId);
    this.synthesizedHydrations.delete(sessionId);
    const hydrationBuffer = this.hydrationBuffers.get(sessionId);
    if (hydrationBuffer) hydrationBuffer.cancelled = true;
    this.hydrationBuffers.delete(sessionId);
    this.hydrationInFlight.delete(sessionId);
    this.readyFlights.delete(sessionId);
    const droppedSequenceState = this.rawSequenceStates.get(sessionId);
    if (droppedSequenceState?.gapTimer) clearTimeout(droppedSequenceState.gapTimer);
    this.rawSequenceStates.delete(sessionId);
    if (options.clearCommandInbox) this.inbox.clearSession(sessionId);
    this.telemetryNormalizer.clearSession(sessionId);
    // 恢复材料作用域随运行时释放删除（docs/specs/cold-resume-material-dedup.md）：
    // 钩子回调失败不阻断清理，作用域本就是可重建的代次材料而非事实源。
    try {
      this.host.disposeSessionMaterial?.call(this.host, sessionId);
    } catch (error) {
      this.host.onError?.("v4.disposeSessionMaterial", error, { sessionId });
    }
    this.detachedLiveSessions.delete(sessionId);
    this.projectionFaultedSessions.delete(sessionId);
    // detached child 归属清理：自己作为 child 从父表摘除；作为父则连带释放没有 record 的 child。
    this.detachedTerminalAt.delete(sessionId);
    const parentId = this.detachedChildParent.get(sessionId);
    if (parentId !== undefined) {
      this.detachedChildParent.delete(sessionId);
      const siblings = this.detachedChildrenByParent.get(parentId);
      siblings?.delete(sessionId);
      if (siblings && siblings.size === 0) this.detachedChildrenByParent.delete(parentId);
    }
    const children = this.detachedChildrenByParent.get(sessionId);
    if (children) {
      this.detachedChildrenByParent.delete(sessionId);
      for (const childId of children) {
        this.detachedChildParent.delete(childId);
        if (this.host.sessionExists(childId)) continue;
        this.releaseDetachedChild(childId);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.localTtft.clear();
    for (const sessionId of this.projectionEventCommitWaiters.keys()) {
      this.rejectProjectionEventWaiters(
        sessionId,
        new ProjectionEventCommitWaitError(
          "fault.projectionEventCommit.gatewayDisposed",
          "conversation gateway disposed while waiting for projection event commit",
        ),
      );
    }
    clearInterval(this.attachmentPruneTimer);
    this.attachmentUploads.clear();
    this.binaryReadCache.clear();
    this.binaryReadCacheBytes = 0;
    for (const state of this.flushStates.values()) {
      if (state.timer) clearTimeout(state.timer);
    }
    this.flushStates.clear();
    for (const timer of this.indexFlushTimers.values()) clearTimeout(timer);
    this.indexFlushTimers.clear();
    this.publishers.clear();
    this.hydratedSessions.clear();
    this.synthesizedHydrations.clear();
    for (const buffer of this.hydrationBuffers.values()) buffer.cancelled = true;
    this.hydrationBuffers.clear();
    this.hydrationInFlight.clear();
    this.readyFlights.clear();
    for (const state of this.rawSequenceStates.values()) {
      if (state.gapTimer) clearTimeout(state.gapTimer);
    }
    this.rawSequenceStates.clear();
    this.telemetryEventIds.clear();
    this.detachedLiveSessions.clear();
    this.detachedChildParent.clear();
    this.detachedChildrenByParent.clear();
    this.detachedTerminalAt.clear();
    this.projectionFaultedSessions.clear();
    this.coldResume.clear();
    this.indexPublishers.dispose();
    this.configPublishers.clear();
    this.pausedConnections.clear();
    // 存储扫描 host 的进程清理：停止接新查询并中止在途扫描（spec
    // 「通道与进程退出」），在既有清理预算内完成。
    this.host.disposeStorageWarningHost?.();
    try {
      this.host.disposeResumeMaterialScope?.call(this.host);
    } catch (error) {
      this.host.onError?.("v4.disposeResumeMaterialScope", error);
    }
  }

  /** 测试探针：立即排空某订阅（绕过定时器）。 */
  flushNow(subscriptionId: string): ConversationTopicFrame | null {
    const match = [...this.flushStates.entries()].find(
      ([, state]) => state.subscriptionId === subscriptionId,
    );
    const state = match?.[1];
    if (!state) return null;
    if (this.pausedConnections.has(state.connectionId)) return null;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    const publisher = this.publishers.get(state.sessionId);
    if (!publisher) return null;
    const reservation = publisher.reserveFlush(state.subscriptionId);
    if (!reservation) return null;
    // 走 emitReservation 统一发送路径（写线 + commit），不能只 commit 不发送——
    // 否则隐藏搜索会话的终态帧永远到不了浮层，sessionEnded 无人看见。
    // control reservation 抑制返回 false 时回滚，调用方视为刷出失败。
    try {
      if (!this.emitReservation(reservation)) {
        reservation.rollback();
        return null;
      }
    } catch {
      reservation.rollback();
      return null;
    }
    return reservation.frame;
  }

  private ensurePublisher(sessionId: string): ConversationTopicPublisher {
    let publisher = this.publishers.get(sessionId);
    if (!publisher) {
      publisher = new ConversationTopicPublisher(sessionId, this.createLogEpoch(sessionId), {
        now: this.now,
      });
      this.publishers.set(sessionId, publisher);
      // config 种子：创建即注入 runtime 真值（不产 delta / 不 bump revision）。
      this.seedPublisherConfig(sessionId, publisher);
    }
    return publisher;
  }

  /**
   * config 种子注入（防御式：种子失败不打断 conversation 主路径）。
   * 幂等且事件优先（seedConfig 跳过事件触碰过的字段），故在 publisher 创建与
   * hydration 收尾两处都调用——创建时机可能早于 record 完全就位（createSessionRecord
   * 事件接线期间），hydration 处补一次兜住该窗口。
   */
  private seedPublisherConfig(sessionId: string, publisher: ConversationTopicPublisher): void {
    const getSeed = this.host.getSessionConfigSeed;
    if (!getSeed) return;
    try {
      const seed = getSeed.call(this.host, sessionId);
      if (seed) publisher.seedConfig(seed);
    } catch (error) {
      this.host.onError?.("v4.configSeed", error);
    }
  }

  /**
   * 冷恢复 READY 只在明确需要 activation 的入口创建；hydratePublisher 保持 projection-only。
   * 注册 promise 早于 activation，避免 record 提前入册后并发 command/query 越过恢复水位。
   */
  private ensureColdReadyPublisher(
    sessionId: string,
    resumeThoughtLevel?: string,
    workspace?: ZCodeWorkspaceRef,
  ): Promise<ConversationTopicPublisher> {
    const existingFlight = this.readyFlights.get(sessionId);
    if (existingFlight) return existingFlight;
    // 先登记同一个 READY，再开始所有耗时工作。
    const operation = Promise.resolve().then(async () => {
      await this.coldResume.ensureResumed(sessionId, resumeThoughtLevel, workspace);
      return this.hydratePublisher(sessionId);
    });
    this.readyFlights.set(sessionId, operation);
    // 成功和失败都由同一清理函数释放；不创建会重复传播 rejection 的派生 promise。
    const clear = () => {
      if (this.readyFlights.get(sessionId) === operation) this.readyFlights.delete(sessionId);
    };
    void operation.then(clear, clear);
    return operation;
  }

  /**
   * 首次订阅时的投影重建（hydration）。语义见 subscribe 注释；
   * synthesized 事件按 sequenceNumber 去重（publisher 已 ingest 过的 live 事件不重放）。
   */
  private hydratePublisher(
    sessionId: string,
    forceRebuild = false,
  ): Promise<ConversationTopicPublisher> {
    const existing = this.publishers.get(sessionId);
    // 已 hydrate 过的 live publisher：直接复用（避免重复重建 / 双计）。
    if (existing && this.hydratedSessions.has(sessionId)) return Promise.resolve(existing);

    const inFlight = this.hydrationInFlight.get(sessionId);
    if (inFlight) return inFlight;
    const buffer: HydrationBuffer = {
      cancelled: false,
      eventIds: new Set<string>(),
      rawEvents: [],
    };
    this.hydrationBuffers.set(sessionId, buffer);
    const hydration = this.performHydration(sessionId, buffer, forceRebuild).finally(() => {
      if (this.hydrationBuffers.get(sessionId) === buffer) {
        this.hydrationBuffers.delete(sessionId);
      }
      if (this.hydrationInFlight.get(sessionId) === hydration) {
        this.hydrationInFlight.delete(sessionId);
      }
    });
    this.hydrationInFlight.set(sessionId, hydration);
    return hydration;
  }

  private async performHydration(
    sessionId: string,
    buffer: HydrationBuffer,
    forceRebuild = false,
  ): Promise<ConversationTopicPublisher> {
    const existingAtStart = this.publishers.get(sessionId);
    const liveSessionAtStart = this.host.sessionExists(sessionId);
    const hydrationStartedAt = performance.now();
    this.host.onDebug?.(
      `v4 hydrate started session=${sessionId} liveSessionAtStart=${String(liveSessionAtStart)} ` +
        `existingPublisherAtStart=${String(existingAtStart !== undefined)}`,
    );
    const loaded: PersistedEventsLoadResult = this.host.loadPersistedEvents
      ? await this.host.loadPersistedEvents(sessionId).catch((error) => {
          this.host.onError?.("v4.hydrate", error, {
            durationMs: Math.max(0, Math.round(performance.now() - hydrationStartedAt)),
            existingPublisherAtStart: existingAtStart !== undefined,
            liveSessionAtStart,
            phase: "loadPersistedEvents",
            sessionId,
          });
          return { events: [] as SessionEvent[], synthesized: false, sourceEventSeq: 0 };
        })
      : { events: [] as SessionEvent[], synthesized: false, sourceEventSeq: 0 };

    this.host.onDebug?.(
      `v4 hydrate loaded session=${sessionId} events=${loaded.events.length} ` +
        `synthesized=${String(loaded.synthesized)} sourceEventSeq=${String(loaded.sourceEventSeq ?? 0)} ` +
        `durationMs=${String(Math.max(0, Math.round(performance.now() - hydrationStartedAt)))}`,
    );

    if (this.disposed || buffer.cancelled) {
      throw new Error(`v4 hydration cancelled for session ${sessionId}`);
    }

    // assistant 守恒：拒收过正文流的 publisher 不可信——它建立于
    // TurnStarted 之后，缺段无法用 append-only 重放补进中间位置，只能整体重建。
    const latestPublisher = this.publishers.get(sessionId);
    const existingDroppedContent =
      latestPublisher !== undefined && latestPublisher.getDroppedContentStreamEventCount() > 0;
    // 事件日志完整（synthesized=false）且已有健康 live publisher（流式）→ 保留，不重放。
    if (
      existingAtStart &&
      latestPublisher === existingAtStart &&
      !loaded.synthesized &&
      !forceRebuild &&
      !existingDroppedContent
    ) {
      // 创建时种子可能落空（record 尚未入册），首次订阅补一次（幂等、事件优先）。
      this.hydrationBuffers.delete(sessionId);
      this.seedPublisherConfig(sessionId, latestPublisher);
      if (loaded.configSeed) latestPublisher.seedConfig(loaded.configSeed);
      if (loaded.sharedContextImport) {
        latestPublisher.seedSharedContextImport(loaded.sharedContextImport);
      }
      await this.seedPublisherUsage(sessionId, latestPublisher, loaded.usageSeed);
      this.hydratedSessions.add(sessionId);
      // 保留分支的前提是 !loaded.synthesized：事件日志完整，回填可信任内存事件。
      this.synthesizedHydrations.delete(sessionId);
      this.publishCurrentSummaryToIndex(sessionId);
      return latestPublisher;
    }

    // 只记住 await 之前的 existing 引用是不够的：load 等待期间 raw event
    // 会继续推进这个 publisher，synthesized 返回后却把它整体删除，queue/stream 随之
    // 消失。重建以 sourceEventSeq 为 raw snapshot 边界，并把等待窗口内事件补回。
    const publisher = latestPublisher ?? existingAtStart ?? this.ensurePublisher(sessionId);
    this.rejectProjectionEventWaiters(
      sessionId,
      new ProjectionEventCommitWaitError(
        "fault.projectionEventCommit.rehydrated",
        `conversation projection rehydrated while waiting for event commit: ${sessionId}`,
      ),
    );
    // rehydrate 与缓冲重放是订阅 handler 里最大的同步 CPU 段：事件循环在此期间被
    // 占满，MCP 探针超时等无关定时器也会被推迟到它结束后才触发（慢打开定位关键证据）。
    // batch=false 表示掉进了逐事件严格回退，慢打开要优先排查体积校验为何回退。
    const rehydrateStartedAt = performance.now();
    // 冷恢复的活动版本只取宿主真实 record.updatedAt；宿主缺省时不传，绝不拿
    // resolveIndexMeta 的 now() 兜底去制造一个历史会话的“新活动”。
    const hydratedLastActivityAt = this.host.getSessionIndexMeta?.(sessionId)?.lastActivityAt;
    const replaySummary = publisher.rehydrate(loaded.events, {
      // 恢复时 transcript/event store 可能仍含运行期已拒绝的超大正文。不能让同一事实
      // 在 CLI 重启后再次把 subscribe 卡死；跳过该不可传输 projection event，继续归约
      // 后续持久 TurnError/TurnComplete，使冷快照停在最后一个可恢复边界。
      onPayloadTooLarge: (error) =>
        this.host.onError?.("v4.hydrate.payloadTooLarge", error, {
          phase: "publisher.rehydrate",
          sessionId,
        }),
      ...(hydratedLastActivityAt === undefined ? {} : { lastActivityAt: hydratedLastActivityAt }),
    });
    const rehydrateMs = Math.max(0, Math.round(performance.now() - rehydrateStartedAt));
    if (loaded.sharedContextImport) {
      publisher.seedSharedContextImport(loaded.sharedContextImport);
    }
    if (loaded.subagentsSeed) publisher.seedSubagents(loaded.subagentsSeed);
    // 同次恢复的种子先应用，再补 live buffer；模式种子只填事件未触碰字段，日志值优先。
    if (loaded.configSeed) publisher.seedConfig(loaded.configSeed);
    if (loaded.usageSeed) publisher.seedUsage(loaded.usageSeed);
    const sourceEventSeq = Math.max(
      0,
      loaded.sourceEventSeq ??
        (loaded.synthesized
          ? 0
          : loaded.events.reduce((maximum, event) => Math.max(maximum, event.sequenceNumber), 0)),
    );
    const previousSequenceState = this.rawSequenceStates.get(sessionId);
    // 重建的 raw 边界来自持久日志，缺口判定随之作废；旧定时器必须撤掉，
    // 否则它会在新 state 上按旧的 detectedAt 误判。
    if (previousSequenceState?.gapTimer) {
      clearTimeout(previousSequenceState.gapTimer);
    }
    const sequenceState: RawSequenceState = {
      sourceEventSeq,
      offset: publisher.getSnapshot().seq - sourceEventSeq,
      lastTransportSeq: publisher.getSnapshot().seq,
      seenEventIds: new Set(loaded.events.map((event) => String(event.id))),
      appliedEventIds: new Set(loaded.events.map((event) => String(event.id))),
      failedEventById: new Map(previousSequenceState?.failedEventById),
      pendingByRawSeq: new Map(),
      recentRawEventsById: new Map(),
      gapMissingRawSeq: null,
      gapDetectedAt: null,
      gapTimer: null,
      gapReported: false,
      // 重建把持久日志全量重放进投影，之前的 apply 失败已被覆盖，undelivered 随之作废。
      undeliveredEventIds: new Set(),
      undeliveredEventCount: 0,
      undeliveredReported: false,
    };
    this.rawSequenceStates.set(sessionId, sequenceState);
    // 持久读取的 sourceEventSeq 是 load 开始时的水位；hydration buffer
    // 只能记录 load 开始后的事件。若 seq=N 已在 buffer 创建前进入 live publisher，而
    // load 只读到 N-1 时，rehydrate 后不能仅重放 N+1：raw reorder 会永久等待已经被
    // 丢掉的 N，连带让 running Agent 控制行消失。保留与 publisher 相同大小的 raw tail，
    // 与 await 窗口 buffer 合并后从持久边界连续重放。
    const replayByEventId = new Map<string, SessionEvent>();
    for (const rawEvent of previousSequenceState?.recentRawEventsById.values() ?? []) {
      if (rawEvent.sequenceNumber <= 0 || rawEvent.sequenceNumber > sourceEventSeq) {
        replayByEventId.set(String(rawEvent.id), rawEvent);
      }
    }
    for (const rawEvent of buffer.rawEvents) {
      if (rawEvent.sequenceNumber <= 0 || rawEvent.sequenceNumber > sourceEventSeq) {
        replayByEventId.set(String(rawEvent.id), rawEvent);
      }
    }
    const replayEvents = [...replayByEventId.values()].sort((left, right) => {
      if (left.sequenceNumber > 0 && right.sequenceNumber > 0) {
        return left.sequenceNumber - right.sequenceNumber;
      }
      if (left.sequenceNumber > 0) return -1;
      if (right.sequenceNumber > 0) return 1;
      return 0;
    });
    const replayStartedAt = performance.now();
    const replayLastActivityAt = this.host.getSessionIndexMeta?.(sessionId)?.lastActivityAt;
    for (const rawEvent of replayEvents) {
      for (const normalized of this.normalizeRuntimeEventSequence(sessionId, rawEvent)) {
        try {
          publisher.ingest(
            normalized,
            replayLastActivityAt === undefined ? {} : { lastActivityAt: replayLastActivityAt },
          );
          this.resolveProjectionEventCommit(sessionId, String(normalized.id));
        } catch (error) {
          this.rejectProjectionEventCommit(
            sessionId,
            String(normalized.id),
            new ProjectionEventCommitWaitError(
              "fault.projectionEventCommit.applyFailed",
              `projection failed to apply hydrated event ${String(normalized.id)}`,
              { cause: error },
            ),
          );
          if (!(error instanceof ProjectionPayloadTooLargeError)) throw error;
          this.host.onError?.("v4.hydrate.payloadTooLarge", error, {
            phase: "replayBufferedEvents",
            sessionId,
          });
        }
      }
    }
    this.host.onDebug?.(
      `v4 hydrate replayed session=${sessionId} events=${loaded.events.length} ` +
        `rehydrateMs=${rehydrateMs} replayed=${replayEvents.length} ` +
        `replayMs=${Math.max(0, Math.round(performance.now() - replayStartedAt))} ` +
        `batch=${replaySummary.usedBatchHydration}`,
    );
    // publisher 已替换且 buffer 已同步补齐；在 usage seed 的异步等待窗口内，新 raw
    // event 直接走上面的 per-session sequence state 进入新 publisher，不再需要二次 replay。
    if (this.hydrationBuffers.get(sessionId) === buffer) {
      this.hydrationBuffers.delete(sessionId);
    }
    // 冷恢复种子（重放之后）：resume 已把历史会话的上次选型写回 runtime
    // （reconcileResumedRuntimeSettings），而合成/持久化事件里可能没有 ModelSelected——
    // 种子只填事件未触碰的字段，日志有值时以日志为准（冷恢复口径）。
    this.seedPublisherConfig(sessionId, publisher);
    // 沙盒投影对账（docs/specs/sandbox-projection-push.md）：堆内存不跨进程，
    // 恢复后实例必死；以实例表当前值幂等刷新，无变化则不产 delta。
    await this.reconcileSandboxProjectionAfterHydration(sessionId);
    if (loaded.usageSeed === undefined) {
      await this.seedPublisherUsage(sessionId, publisher);
    }
    for (const [routeKey, state] of this.flushStates) {
      if (state.sessionId !== sessionId) continue;
      if (!publisher.hasSubscription(state.subscriptionId, state.connectionId)) continue;
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      if (this.pausedConnections.has(state.connectionId)) continue;
      const reservation = publisher.reserveFlush(state.subscriptionId);
      if (!reservation) continue;
      try {
        this.emitReservation(reservation);
      } catch (error) {
        reservation.rollback();
        this.host.onError?.("v4.hydrate.subscriptionResync", error, {
          phase: "subscriptionResync",
          sessionId,
        });
        this.scheduleFlush(routeKey, state, publisher);
      }
    }
    this.hydratedSessions.add(sessionId);
    if (loaded.synthesized) {
      this.synthesizedHydrations.add(sessionId);
    } else {
      this.synthesizedHydrations.delete(sessionId);
    }
    this.publishCurrentSummaryToIndex(sessionId);
    return publisher;
  }

  /**
   * cold 合成会把事件重新编号为 1..N，而 runtime 仍沿用 eventStore raw seq。这里用
   * source cursor 建立 N-C 偏移；raw seq=0（live-only child）则顺延，并同步校正后续偏移。
   * eventId 兜住 snapshot/buffer 同时看见同一事件的竞态，cursor 兜住已入 snapshot 的事件。
   */
  private normalizeRuntimeEventSequence(sessionId: string, event: SessionEvent): SessionEvent[] {
    const state = this.getOrCreateRawSequenceState(sessionId);
    const eventId = String(event.id);
    if (state.seenEventIds.has(eventId)) return [];

    const rawSeq = event.sequenceNumber;
    state.recentRawEventsById.set(eventId, event);
    while (state.recentRawEventsById.size > PROTOCOL_V4_LIMITS.eventRetentionPerSession) {
      const oldestEventId = state.recentRawEventsById.keys().next().value;
      if (oldestEventId === undefined) break;
      state.recentRawEventsById.delete(oldestEventId);
    }
    if (rawSeq <= 0) {
      state.seenEventIds.add(eventId);
      state.lastTransportSeq += 1;
      return [{ ...event, sequenceNumber: state.lastTransportSeq }];
    }
    const strandedByRawSeq: SessionEvent[] = [];
    if (event.type === SessionEventType.SessionResumed) {
      // 旧 runtime 在 unsubscribe/重建窗口时可能遗漏尾部 raw event。新 runtime
      // 延续持久 eventStore 高水位时，SessionResumed 的 raw seq 会大于旧 cursor；
      // 若只处理 seq 回退，resume 和后续 TurnStarted 就会永久等待无法补齐的旧 gap。
      // SessionResumed 是明确 epoch 边界：边界必须重置，否则新 epoch 一起卡死。
      //
      // 但边界前的滞留事件不能丢。它们是本进程已经收到的事实（PermissionResolved、
      // TurnComplete 之类），只是被一个再也补不齐的旧 gap 挡住。丢掉它们等于让投影
      // 永久停在缺口之前：phase 还是 running、pending 还在，列表上就是「运行中 +
      // 等待确认」而实际什么都没在跑，且此后没有任何事件能把它救回来。
      // 因此先按 raw seq 升序把它们投影掉，再重置边界。
      const stranded = [...state.pendingByRawSeq.entries()]
        .filter(([pendingSeq]) => pendingSeq < rawSeq)
        .sort(([left], [right]) => left - right);
      for (const [pendingSeq] of stranded) state.pendingByRawSeq.delete(pendingSeq);
      for (const [, strandedEvent] of stranded) {
        // 失败事件同样要消费序号以解除阻塞，但绝不能再成为 canonical fact。
        if (state.failedEventById.has(String(strandedEvent.id))) continue;
        state.lastTransportSeq += 1;
        strandedByRawSeq.push(
          strandedEvent.sequenceNumber === state.lastTransportSeq
            ? strandedEvent
            : { ...strandedEvent, sequenceNumber: state.lastTransportSeq },
        );
      }
      state.sourceEventSeq = rawSeq - 1;
      state.offset = state.lastTransportSeq - state.sourceEventSeq;
    }
    if (rawSeq <= state.sourceEventSeq) {
      state.seenEventIds.add(eventId);
      this.resolveProjectionEventCommit(sessionId, eventId);
      return strandedByRawSeq;
    }

    state.seenEventIds.add(eventId);
    if (!state.pendingByRawSeq.has(rawSeq)) state.pendingByRawSeq.set(rawSeq, event);
    // 滞留事件排在本次 drain 结果之前：它们 raw seq 更小，是这条时间线上更早的事实。
    const ready: SessionEvent[] = [...strandedByRawSeq];
    // eventStore 先编号，各事件各自 await 持久化后再 notify，
    // 因此 N+1 可以先于 N 到达。高水位过滤会把迟到 N 错判成 duplicate；
    // 必须按 raw seq 暂存，只连续 drain，才能保住 queue/stream 总序。
    for (;;) {
      const nextRawSeq = state.sourceEventSeq + 1;
      const next = state.pendingByRawSeq.get(nextRawSeq);
      if (!next) break;
      state.pendingByRawSeq.delete(nextRawSeq);
      let transportSeq = nextRawSeq + state.offset;
      if (transportSeq <= state.lastTransportSeq) {
        transportSeq = state.lastTransportSeq + 1;
        state.offset = transportSeq - nextRawSeq;
      }
      state.sourceEventSeq = nextRawSeq;
      state.lastTransportSeq = transportSeq;
      // waiter timeout/abort 只清 listener 是不够的，还要终止已在 raw gap 中的
      // event。command 返回 failed 后，缺失 seq 一到仍会把同一 TurnStarted 投影出来。
      // 失败事件仍消费 raw 序号以解除后续事件阻塞，但绝不能再成为 canonical fact。
      if (state.failedEventById.has(String(next.id))) {
        continue;
      }
      ready.push(
        transportSeq === next.sequenceNumber ? next : { ...next, sequenceNumber: transportSeq },
      );
    }
    this.trackRawSequenceGap(sessionId, state);
    return ready;
  }

  /**
   * drain 之后仍有滞留即 raw seq 空洞。正常乱序在同一批里被 drain 干净，能活到这里的
   * 缺失序号要么还在路上（慢持久化），要么已被生产者吞掉。这里挂一个一次性定时器：
   * 窗口内补齐就撤销，超窗则从持久事件日志回填，仍补不回来才把投影标成失同步。
   */
  private trackRawSequenceGap(sessionId: string, state: RawSequenceState): void {
    if (state.pendingByRawSeq.size === 0) {
      if (state.gapTimer) {
        clearTimeout(state.gapTimer);
        state.gapTimer = null;
      }
      state.gapMissingRawSeq = null;
      state.gapDetectedAt = null;
      return;
    }
    const missingRawSeq = state.sourceEventSeq + 1;
    if (state.gapMissingRawSeq === missingRawSeq && state.gapDetectedAt !== null) return;
    state.gapMissingRawSeq = missingRawSeq;
    state.gapDetectedAt = Date.now();
    if (state.gapTimer) clearTimeout(state.gapTimer);
    const timer = setTimeout(() => {
      state.gapTimer = null;
      if (state.gapMissingRawSeq === null) return;
      void this.recoverRawSequenceGap(sessionId, state);
    }, this.rawSequenceGapToleranceMs);
    timer.unref?.();
    state.gapTimer = timer;
  }

  /**
   * 记一条「序号已消耗但投影没接住」的事件，并据此把会话判为投影失同步。
   *
   * 与空洞的差别：空洞是序号本身缺失，undelivered 是序号连续、事件到过 gateway
   * 却没能落地。两者的后果一样——会话停在缺口之前的快照上，列表谎称在跑。
   * 事件原文仍在 eventStore 里，所以同样走定点回填；回填不成才落到 error。
   */
  private recordUndeliveredEvent(sessionId: string, event: SessionEvent, error: unknown): void {
    const state = this.getOrCreateRawSequenceState(sessionId);
    const eventId = String(event.id);
    if (state.undeliveredEventIds.has(eventId)) return;
    state.undeliveredEventIds.add(eventId);
    state.undeliveredEventCount += 1;
    if (state.undeliveredReported) return;
    state.undeliveredReported = true;
    this.host.onError?.(
      "fault.projection.undelivered",
      error instanceof Error ? error : new Error(String(error)),
      {
        eventId,
        phase: "ingestNormalizedEvent",
        sessionEventType: event.type,
        sessionId,
        undeliveredEventCount: state.undeliveredEventCount,
      },
    );
    // 序号连续，缺口定时器不会触发；这里直接排一次回填。
    void this.recoverUndeliveredEvents(sessionId, state);
  }

  /** undelivered 会话的自愈：能补就补，补不回来才把投影标成失同步。 */
  private async recoverUndeliveredEvents(
    sessionId: string,
    state: RawSequenceState,
  ): Promise<void> {
    if (this.disposed || state.undeliveredEventIds.size === 0) return;
    const undeliveredEventIds = [...state.undeliveredEventIds];
    if (await this.backfillEvents(sessionId, state, undeliveredEventIds, null)) {
      state.undeliveredEventIds.clear();
      state.undeliveredEventCount = 0;
      return;
    }
    if (this.disposed) return;
    const publisher = this.publishers.get(sessionId);
    if (!publisher) return;
    // 与 gap 同一个落点：error 是唯一不撒谎的 phase（running 是错的断言，
    // completedSuccess 是凭空捏造的成功），且可被后续真实事件覆盖。
    publisher.markDesynced({
      code: "fault.projection.desynced",
      message:
        `conversation projection desynchronized: ${String(undeliveredEventIds.length)} ` +
        `event(s) were delivered to the gateway but not applied to the projection`,
      missingRawSeq: 0,
    });
    this.publishCurrentSummaryToIndex(sessionId);
  }

  /** 空洞已确认：先留一次性现场，再尝试从持久事件日志回填，仍失败才暴露冻结。 */
  private async recoverRawSequenceGap(sessionId: string, state: RawSequenceState): Promise<void> {
    const missingRawSeq = state.gapMissingRawSeq;
    if (missingRawSeq === null) return;
    const stuckMs = state.gapDetectedAt === null ? 0 : Date.now() - state.gapDetectedAt;
    const strandedEventCount = state.pendingByRawSeq.size;
    state.gapMissingRawSeq = null;
    state.gapDetectedAt = null;
    state.gapTimer = null;
    if (this.disposed) return;
    if (!state.gapReported) {
      state.gapReported = true;
      this.host.onError?.(
        "fault.rawSeq.gap",
        new Error(`conversation raw sequence ${String(missingRawSeq)} was never delivered`),
        {
          missingRawSeq,
          phase: "normalizeRuntimeEventSequence",
          sessionId,
          strandedEventCount,
          stuckMs,
        },
      );
    }
    if (await this.backfillRawSequenceGap(sessionId, state, missingRawSeq)) return;
    if (this.disposed) return;
    // 补不回来：投影停在缺口之前（running + 一条 pending userInput），继续这么呈现
    // 就是在对用户断言「有东西在跑且在等你确认」。落到 error 是唯一不撒谎的选项。
    const publisher = this.publishers.get(sessionId);
    if (!publisher) return;
    publisher.markDesynced({
      code: "fault.projection.desynced",
      message:
        `conversation projection desynchronized: raw sequence ${String(missingRawSeq)} ` +
        `was never delivered (${String(stuckMs)}ms, ${String(strandedEventCount)} events stranded)`,
      missingRawSeq,
    });
    this.publishCurrentSummaryToIndex(sessionId);
  }

  /**
   * 用持久事件日志补齐缺口。缺失的序号在 eventStore 里是存在的（append 已成功），
   * 只是 notifyEventSinks 被跳过；回填走与 live 相同的 normalize → ingest 通道，
   * 按 raw seq 连续 drain 推进，不会打乱 queue/stream 总序。
   */
  private async backfillRawSequenceGap(
    sessionId: string,
    state: RawSequenceState,
    missingRawSeq: number,
  ): Promise<boolean> {
    return this.backfillEvents(sessionId, state, null, missingRawSeq);
  }

  /**
   * 定点回填的唯一实现。
   *
   * wantedEventIds 非空时按 id 精确补那几条（undelivered：序号连续，只是没落地）；
   * 否则按 missingRawSeq 补齐其后的全部连续事件（gap：序号本身缺失）。
   * 两者都要过 normalize → ingest，所以 queue/stream 总序与 live 完全一致。
   */
  private async backfillEvents(
    sessionId: string,
    state: RawSequenceState,
    wantedEventIds: string[] | null,
    missingRawSeq: number | null,
  ): Promise<boolean> {
    // 回填只消费事件流：优先走宿主的轻量通道（内存事件快照，不读 transcript、
    // 不算 artifact/usage/subagent——完整物化的成本对回填全是浪费）。
    // synthesized 会话的合成序列不是 raw seq，混进来会伪造顺序事实，
    // 直接放弃；synthesized 状态来自首次 hydration 的记录，宿主未记录时
    // fail-closed 按 synthesized 处理。
    if (this.synthesizedHydrations.has(sessionId)) return false;
    if (!this.host.loadConversationMemoryEvents && !this.host.loadPersistedEvents) return false;
    let loaded: PersistedEventsLoadResult;
    try {
      loaded = this.host.loadConversationMemoryEvents
        ? await this.host.loadConversationMemoryEvents(sessionId)
        : await this.host.loadPersistedEvents!(sessionId);
    } catch (error) {
      this.host.onError?.("fault.rawSeq.gapBackfill", error, {
        missingRawSeq,
        phase: "loadPersistedEvents",
        sessionId,
      });
      return false;
    }
    if (this.disposed || loaded.synthesized) return false;
    const wanted = wantedEventIds === null ? undefined : new Set(wantedEventIds);
    const fill = loaded.events
      .filter((event) => {
        if (wanted === undefined) {
          // gap 路径：这些 id 从未到过 gateway，seenEventIds 是正确的去重依据。
          if (state.seenEventIds.has(String(event.id))) return false;
          return event.sequenceNumber >= (missingRawSeq ?? 0);
        }
        // undelivered 路径：事件到过 gateway（因此在 seenEventIds 里），只是没能落地。
        // 这里必须按调用方给的 id 精确重放，不能用 seenEventIds 过滤掉它们。
        return wanted.has(String(event.id));
      })
      .sort((left, right) => left.sequenceNumber - right.sequenceNumber);
    if (fill.length === 0) return false;
    const publisher = this.ensurePublisher(sessionId);
    const fillLastActivityAt = this.host.getSessionIndexMeta?.(sessionId)?.lastActivityAt;
    const fillMetadata =
      fillLastActivityAt === undefined ? {} : { lastActivityAt: fillLastActivityAt };
    for (const event of fill) {
      // undelivered 事件的 raw seq 已经在 sourceEventSeq 之前（它到过 gateway，
      // 只是没落地），再走 normalize 会被当 duplicate 丢掉。必须直接补投影，
      // 并推进 transportSeq 让 publisher 的 log 记账保持单调。
      if (wanted !== undefined) {
        state.lastTransportSeq += 1;
        const applied: SessionEvent = {
          ...event,
          sequenceNumber: state.lastTransportSeq,
        };
        try {
          publisher.ingest(applied, fillMetadata);
          this.resolveProjectionEventCommit(sessionId, String(applied.id));
        } catch (error) {
          this.rejectProjectionEventCommit(
            sessionId,
            String(applied.id),
            new ProjectionEventCommitWaitError(
              "fault.projectionEventCommit.applyFailed",
              `projection failed to apply backfilled event ${String(applied.id)}`,
              { cause: error },
            ),
          );
          return false;
        }
        continue;
      }
      for (const normalized of this.normalizeRuntimeEventSequence(sessionId, event)) {
        try {
          publisher.ingest(normalized, fillMetadata);
          this.resolveProjectionEventCommit(sessionId, String(normalized.id));
        } catch (error) {
          this.rejectProjectionEventCommit(
            sessionId,
            String(normalized.id),
            new ProjectionEventCommitWaitError(
              "fault.projectionEventCommit.applyFailed",
              `projection failed to apply backfilled event ${String(normalized.id)}`,
              { cause: error },
            ),
          );
        }
      }
    }
    if (this.disposed) return false;
    if (state.pendingByRawSeq.size > 0) return false;
    this.publishCurrentSummaryToIndex(sessionId);
    return true;
  }

  private getOrCreateRawSequenceState(sessionId: string): RawSequenceState {
    const existing = this.rawSequenceStates.get(sessionId);
    if (existing) return existing;
    const created: RawSequenceState = {
      sourceEventSeq: 0,
      offset: 0,
      lastTransportSeq: 0,
      seenEventIds: new Set(),
      appliedEventIds: new Set(),
      failedEventById: new Map(),
      pendingByRawSeq: new Map(),
      recentRawEventsById: new Map(),
      gapMissingRawSeq: null,
      gapDetectedAt: null,
      gapTimer: null,
      gapReported: false,
      undeliveredEventIds: new Set(),
      undeliveredEventCount: 0,
      undeliveredReported: false,
    };
    this.rawSequenceStates.set(sessionId, created);
    return created;
  }

  private resolveProjectionEventCommit(sessionId: string, eventId: string): void {
    const state = this.getOrCreateRawSequenceState(sessionId);
    state.failedEventById.delete(eventId);
    state.appliedEventIds.add(eventId);
    const waiters = this.projectionEventCommitWaiters.get(sessionId)?.get(eventId);
    if (!waiters) return;
    for (const waiter of [...waiters]) waiter.resolve();
  }

  private rejectProjectionEventCommit(sessionId: string, eventId: string, error: Error): void {
    const state = this.getOrCreateRawSequenceState(sessionId);
    state.failedEventById.set(eventId, error);
    const waiters = this.projectionEventCommitWaiters.get(sessionId)?.get(eventId);
    if (!waiters) return;
    for (const waiter of [...waiters]) waiter.reject(error);
  }

  private rejectProjectionEventWaiters(sessionId: string, error: Error): void {
    const byEvent = this.projectionEventCommitWaiters.get(sessionId);
    if (!byEvent) return;
    for (const waiters of byEvent.values()) {
      for (const waiter of [...waiters]) waiter.reject(error);
    }
    this.projectionEventCommitWaiters.delete(sessionId);
  }

  /**
   * 运行中 subagent 没有独立 bootstrap record，但 raw child events 会先建立 publisher。
   * publisher 已存在就代表 conversation live 可订阅，不能再把同一 child cold resume 成
   * 第二个 runtime；真正的历史 session 仍由 host record / persisted resume 负责。
   */
  private hasLiveConversation(sessionId: string): boolean {
    return this.host.sessionExists(sessionId) || this.detachedLiveSessions.has(sessionId);
  }

  private async seedPublisherUsage(
    sessionId: string,
    publisher: ConversationTopicPublisher,
    loadedSeed?: SessionUsageSeed | null,
  ): Promise<void> {
    if (loadedSeed !== undefined) {
      if (loadedSeed) publisher.seedUsage(loadedSeed);
      return;
    }
    const getSeed = this.host.getSessionUsageSeed;
    if (!getSeed) return;
    try {
      const seed = await getSeed.call(this.host, sessionId);
      if (seed) publisher.seedUsage(seed);
    } catch (error) {
      this.host.onError?.("v4.usageSeed", error);
    }
  }

  private scheduleFlush(
    routeKey: string,
    state: FlushState,
    publisher: ConversationTopicPublisher,
  ): void {
    if (this.pausedConnections.has(state.connectionId)) return;
    if (state.timer !== null) return;
    const timer = setTimeout(() => {
      state.timer = null;
      // timer 排队后可能收到 SAT；reserve 前必须二次检查，不能产生竞态帧。
      if (this.pausedConnections.has(state.connectionId)) return;
      // 惰性清理：订阅已被替换/退订→ 删调度状态，不产帧。
      if (!publisher.hasSubscription(state.subscriptionId, state.connectionId)) {
        this.flushStates.delete(routeKey);
        return;
      }
      const reservation = publisher.reserveFlush(state.subscriptionId);
      if (!reservation) return;
      try {
        this.emitReservation(reservation);
      } catch (error) {
        reservation.rollback();
        this.host.onError?.("v4.frame.emit", error);
      }
    }, state.flushWindowMs);
    // CLI 进程退出不被 flush 定时器挂住。
    timer.unref?.();
    state.timer = timer;
  }

  /**
   * 区分「control reservation 在飞期间的正常抑制」与「永久卡死」。
   *
   * 正常路径：subscribe/resync 的 initial reservation 进 request-scoped outbox，
   * ACK 发出后由 outbox admission 调 `commit()`，它会把自己从 controlReservations
   * 摘掉。窗口期内 online flush 复用同一 inFlight 被抑制是设计意图。
   *
   * 故障路径：`postResponseOutbox.delete(request.id)`（`server.ts` 的
   * clearPostResponseMessages 与每请求开头的清理）会直接删掉条目，**既不 commit
   * 也不 rollback**。reservation 就此永远留在 controlReservations 与
   * subscription.inFlight 里，此后每次 flush 都取到同一个死 reservation、
   * 每次都被上面那行静默 return 吞掉：该 workspace 的 index 订阅静默死锁。
   *
   * 症状：投影完全正确，但列表行定格在收到的那一帧上——同一份 summary 的
   * `phase` 与 `pendingInteractionSummary` 两个字段一起僵住（转圈 + 「等待确认」，
   * 而实际上没有任何东西在跑）。没有任何异常、没有任何 onError，断档检测也
   * 不会触发（帧根本没发，不是发了被丢），所以这条路径此前完全不可观测。
   */
  private reportPossiblyStuckControlReservation(
    reservation: TopicFrameReservation<RoutedTopicFrame>,
  ): void {
    const addedAt = this.controlReservationAddedAt.get(reservation);
    if (addedAt === undefined) return;
    const stuckForMs = Date.now() - addedAt;
    // 在飞窗口按毫秒计；给 30s 余量，足以覆盖 ACK 往返而不误报慢连接。
    if (stuckForMs < this.stuckControlReservationMs) return;
    if (this.stuckControlReservationsReported.has(reservation)) return;
    this.stuckControlReservationsReported.add(reservation);

    const topic = reservation.frame.topic;
    const subscriptionId = reservation.frame.subscriptionId;
    const sessionId = parseConversationTopic(topic);
    const workspaceId = parseSessionsIndexTopic(topic);
    const indexPublisher = workspaceId ? this.indexPublishers.get(workspaceId) : undefined;
    const watermark = indexPublisher?.subscriptionWatermark(subscriptionId);
    this.host.onError?.(
      "fault.sessionsIndex.stuckReservation",
      new Error(
        `control reservation 未被 commit：${topic}#${subscriptionId} 已滞留 ${stuckForMs}ms`,
      ),
      {
        deliveryKind: reservation.deliveryKind,
        framePayloadKind: reservation.frame.payload.kind,
        indexSentSeq: watermark?.sentSeq,
        indexSubscriptionPresent: watermark !== null,
        indexSubscriptionStuck: watermark?.inFlightStuck ?? null,
        publisherSeq: indexPublisher?.seq,
        sessionId,
        stuckForMs,
        subscriptionId,
        topic,
        workspaceId,
      },
    );
  }

  private emitReservation<F extends RoutedTopicFrame>(
    reservation: TopicFrameReservation<F>,
  ): boolean {
    // resync/subscribe recovery 已进入 request-scoped outbox 时，online
    // flush 若复用同一 inFlight 会让 physical wire 抢在 ACK response 前出站。
    if (this.controlReservations.has(reservation)) {
      this.reportPossiblyStuckControlReservation(reservation);
      return false;
    }
    const sessionId = parseConversationTopic(reservation.frame.topic);
    const route = this.flushStates.get(
      subscriptionRouteKey(
        reservation.frame.topic,
        reservation.frame.subscriptionId,
        sessionId
          ? (this.publishers
              .get(sessionId)
              ?.connectionIdForSubscription(reservation.frame.subscriptionId) ?? "")
          : "",
      ),
    );
    if (
      sessionId &&
      route?.deliveryProfile === "continuous" &&
      reservation.deliveryKind === "online" &&
      reservation.frame.payload.kind === "deltas" &&
      this.localTtft.forSession(sessionId)
    ) {
      const rows = this.publishers.get(sessionId)?.getSnapshot().rows.window ?? [];
      const turns = new Set<string>();
      for (const delta of reservation.frame.payload.deltas) {
        if (delta.op === "row.appended" || delta.op === "row.upserted") turns.add(delta.row.turnId);
        else if (delta.op === "row.delta") {
          const row = rows.find((item) => item.rowId === delta.rowId);
          if (row) turns.add(row.turnId);
        }
      }
      const related = rows
        .filter((row) => row.kind === "turnHeader" && turns.has(row.turnId))
        .flatMap((header) =>
          header.kind === "turnHeader" && header.sourceCommandId
            ? [this.localTtft.forSession(sessionId, header.sourceCommandId)]
            : [],
        )
        .filter((facts) => facts !== undefined);
      const candidates = related.length ? related : [this.localTtft.forSession(sessionId)];
      const observations: import("@zcode/shared").LocalTtftFacts[] = [];
      for (const facts of candidates) {
        if (!facts || observations.some((item) => item.observationId === facts.observationId))
          continue;
        const header = rows.find(
          (row) => row.kind === "turnHeader" && row.sourceCommandId === facts.commandId,
        );
        const observation = localTtftFactsSchema.safeParse({
          ...facts,
          ...(this.host.cliVersion ? { cliVersion: this.host.cliVersion } : {}),
          ...(header ? { productTurnId: header.turnId } : {}),
        });
        // 转正前后的内容可能被同批发送；按实际 row 所属原输入携带事实，不能取最新队列项。
        if (observation.success) observations.push(observation.data);
      }
      if (observations.length) {
        (reservation.frame as ConversationTopicFrame).ttft = observations[0];
        if (observations.length > 1)
          (reservation.frame as ConversationTopicFrame).ttftRelated = observations.slice(1, 17);
      }
    }
    const wires = encodeReservedTopicFrame(reservation as TopicFrameReservation<RoutedTopicFrame>);
    for (const wire of wires) this.host.emitWireFrame(wire);
    return reservation.commit();
  }

  private subscribeDispatch<F extends RoutedTopicFrame>(
    ack: SubscribeAck,
    reservation: TopicFrameReservation<F> | null,
    afterCommit?: () => void,
  ): V4SubscribeDispatchResult<F> {
    const initialWires = reservation
      ? encodeReservedTopicFrame(reservation as TopicFrameReservation<RoutedTopicFrame>)
      : [];
    if (reservation) {
      this.controlReservations.add(reservation);
      this.controlReservationAddedAt.set(reservation, Date.now());
    }
    let afterCommitRan = false;
    return {
      ack,
      initialFrame: reservation?.frame ?? null,
      initialWires,
      commit: () => {
        if (!reservation) return true;
        this.controlReservations.delete(reservation);
        const committed = reservation.commit();
        if (committed && !afterCommitRan) {
          afterCommitRan = true;
          // control reservation 等 ACK/outbox admission 时，既有 flush timer
          // 可能已触发并因同一 inFlight 被抑制。commit 后必须主动重驱动 publisher，
          // 否则期间积累的 delta 会一直等到下一次 ingest/publish 才可见。
          afterCommit?.();
        }
        return committed;
      },
    };
  }
}

/** 宿主 executor 对未接线命令抛出此错误 → ACK failed fault.notImplemented。 */
export class V4CommandNotImplementedError extends Error {
  constructor(type: string) {
    super(`v4 command not implemented in M3: ${type}`);
    this.name = "V4CommandNotImplementedError";
  }
}

/**
 * 命令 handler 的 noop 收口通道（「同值切换 ACK 必须可判别」）：
 * handler 判定命令无事可做（如 switchModelConfig/switchCollaborationMode 命中
 * runtime 当前值）时抛出，gateway 映射为 ACK status="noop" + reasonCode——
 * 不得以 accepted（无 result）静默吞掉，客户端才能区分「已生效」与「本来就是这个值」。
 */
export class V4CommandNoopError extends Error {
  constructor(
    readonly reasonCode: string,
    message?: string,
  ) {
    super(message ?? `v4 command is a no-op (${reasonCode})`);
    this.name = "V4CommandNoopError";
  }
}
