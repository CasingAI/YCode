import { resolveSelectionSideInheritedModel } from "@/lib/selectionSideInheritedModel.js";
import { useStartPlanRecommendation } from "@/hooks/useStartPlanRecommendation.js";
import type { SessionCreateSource } from "@zcode/shared";
import { reportSessionCreate } from "@/lib/sessionCreateTelemetry.js";
import { getLocalTtftObserver } from "@/v4/telemetry/localTtftObserver.js";
/* oxlint-disable eslint(max-lines) -- SessionPane 是单 pane 竖切的命令编排收口（订阅/发送/停止/fork/edit/retry/queue/slash 全集），与旧 ChatView 同粒度；HEAD 已超限（693 行计数），拆散命令组会打散 dispatchCommand/snapshotRef 的闭包纪律。 */
import { useIsOfficeMode } from "@/hooks/useInterfaceMode.js";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  Profiler,
  type ProfilerOnRenderCallback,
  type ReactNode,
} from "react";
import { Hand } from "lucide-react";
import {
  markCommandNotSent,
  TID_V4_SESSION_PANE,
  testId,
  ZCODE_AGENT_PROVIDER,
} from "@zcode/shared";
import type {
  ConversationShareAccessMode,
  GitChangeSourceId,
  GitRepositorySummary,
  ZCodeProvider,
  ZCodeTaskChangeSummary,
} from "@zcode/shared";
import type {
  AttachmentRef,
  CommandAck,
  CommandEnvelope,
  CommandType,
  ConversationSnapshot,
  ConversationRowTarget,
  SessionErrorInfo,
  SessionModelTransition,
  UserInputRow,
  V4ConversationFileChangesResult,
} from "@zcode/shared/zcode-protocol-v4";
import { submissionModeSchema } from "@zcode/shared/zcode-protocol-v4";
import { logger } from "@/logger.js";
import {
  measureRendererPerformance,
  recordRendererPerformanceDuration,
} from "@/lib/rendererPerformanceDiagnostics.js";
import { agentWorktreeRejectionMessageId } from "@/v4/agentWorktreeRejection.js";
import { toCommandTransportOutcomeError } from "@/v4/commandTransportOutcome.js";
import {
  getConversationShareErrorDetails,
  resolveConversationShareFallbackIssueCode,
  resolveConversationSharePublishErrorMessageId,
  sanitizeConversationShareWarnings,
} from "@/lib/conversationShareError.js";
import { localizeConversationShareUrl } from "@zcode/shared";
import type {
  ConversationShareAllowedArtifact,
  ConversationShareTurnPreflightResult,
  ImportedConversationShare,
} from "@zcode/services";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { writeTextToClipboard } from "@/lib/clipboard.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import type { OpenAutomationsMain } from "@/lib/taskNavigationHistory.js";
import { WORKSPACE_FILE_DRAG_MIME } from "@/lib/workspaceFileDrag.js";
import { buildChatSessionScrollMemoryKey } from "@/lib/chatSessionScrollMemory.js";
import type { MessageFileLinkTarget } from "@/components/ai-elements/message.js";
import type { MessageSessionCitationTarget } from "@/components/ai-elements/message.js";
import { useServiceConnection, useServices } from "@/hooks/useServices.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import type { SessionOpenTrigger } from "@/lib/sessionOpenArmsTelemetry.js";
import { useDynamicWorkflowAvailability } from "@/hooks/useDynamicWorkflowAvailability.js";
import { resolveWorkflowResumeHandler } from "@/v4/workflowResumeGate.js";
import {
  workflowSessionModelOf,
  type WorkflowRunSettingsChange,
} from "@/components/workflow-timeline/workflowRunSettings.js";
import { useWorkflowRunJournalSummaries } from "@/hooks/useWorkflowRunJournalSummaries.js";
import { usePlanIdentitySnapshot } from "@/hooks/usePlanIdentitySnapshot.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useWorkspaceHomePath } from "@/hooks/useWorkspaceHomePath.js";
import { executePlanSubmission } from "@/lib/planExecutionMode.js";
import { HeldQueueSendConfirmationDialog } from "@/v4/composer/HeldQueueSendConfirmationDialog.js";
import {
  useHeldQueueSendConfirmation,
  type HeldQueueSendConfirmationRequest,
} from "@/v4/composer/heldQueueSendConfirmation.js";
import { captureComposerRecentSubmission } from "@/lib/composerRecent.js";
import {
  recordComposerDisplayedModel,
  resolveForegroundDisplayedModel,
} from "@/lib/composerDisplayedModel.js";
import { resolveProviderLabel } from "@/lib/registryProviderView.js";
import {
  buildDraftCreateConfigPayload,
  useDraftConfigControl,
} from "@/v4/composer/useDraftConfigControl.js";
import { resolveComposerErrorBannerAction } from "@/v4/composer/composerErrorBannerState.js";
import type { ModelSelectionSource } from "@/v4/composer/V4ComposerToolbar.js";
import { formatModelChangeLabel } from "@/v4/composer/modelTriggerDisplay.js";
import { resolveAppFollowupMode } from "@/v4/composer/followupModeSettings.js";
import {
  createComposerSubmissionConfig,
  type ComposerSubmissionConfig,
} from "@/v4/composer/composerSubmissionConfig.js";
import { useDraftSessionPrewarm } from "@/v4/composer/useDraftSessionPrewarm.js";
import { projectSessionConfigToTaskConfigOptions } from "@/v4/composer/sessionConfigTaskCache.js";
import { useDraftRuntimeRebuildGate } from "@/v4/composer/useDraftRuntimeRebuildGate.js";
import {
  prepareSessionAttachmentPreviews,
  revokeSessionAttachmentPreviews,
} from "@/v4/composer/sessionAttachmentPreview.js";
import { useDraftModelReadinessGate } from "@/v4/composer/useDraftModelReadinessGate.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { matchesShortcutBinding } from "@/shortcuts/bindings.js";
import { useEffectiveShortcutBindings } from "@/shortcuts/useShortcutBindings.js";
import { useZCodeStoreWithDefault } from "@/store/StoreProvider.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import { useTaskQueryCacheStore } from "@/store/taskQueryCacheStore.js";
import { useGlobalTaskList } from "@/hooks/useGlobalTaskList.js";
import {
  DEFAULT_CONVERSATION_SHARE_ACCESS_MODE,
  DEFAULT_CONVERSATION_SHARE_DOCK_STATE,
  getConversationShareDockState,
  getConversationShareSelectedProductTurnIds,
  getConversationShareSelectedRowIds,
  useConversationShareSelectionStore,
  type ConversationShareDisplayWarnings,
} from "@/store/conversationShareSelectionStore.js";
import type { GroupedDraftTaskState } from "@/store/zcodeSessionStoreTypes.js";
import {
  ConversationComposer,
  type ComposerRestoreRequest,
  type ConversationComposerSendOptions,
  type ConversationComposerSendResult,
} from "@/v4/ConversationComposer.js";
import type { ConversationDropTargetController } from "@/v4/composer/conversationDropTarget.js";
import { shouldIgnoreStopGenerationShortcut } from "@/v4/composer/escapeStop.js";
import { ConversationHeader, type PaneWorkspaceBadge } from "@/v4/ConversationHeader.js";
import { ConversationQueuePanel } from "@/v4/ConversationQueuePanel.js";
import { EMPTY_PENDING_GUIDES } from "@/v4/pendingGuideProjection.js";
import {
  buildKnownSessionIdSet,
  useStableKnownSessionIdSet,
  useStablePendingGuideProjection,
} from "@/v4/sessionPaneDerivedInputs.js";
import { WorkspaceHookPendingBanner } from "@/v4/WorkspaceHookPendingBanner.js";
import { ConversationStatusPanel } from "@/v4/ConversationStatusPanel.js";
import { SessionStorageWarning } from "@/v4/SessionStorageWarning.js";
import {
  isSessionStorageWarningEnabled,
  resolveSessionStorageManagementBlockReason,
} from "@/v4/sessionStorageWarningModel.js";
import {
  SessionSubscriptionErrorNotice,
  SessionSubscriptionErrorPanel,
} from "@/v4/SessionSubscriptionErrorPanel.js";
import { ConversationTimeline } from "@/v4/ConversationTimeline.js";
import { SubagentStatusFooter } from "@/v4/SubagentStatusFooter.js";
import { ConversationShareImportNotice } from "@/v4/ConversationShareImportNotice.js";
import { ConversationShareConfirmationDock } from "@/v4/ConversationShareConfirmationDock.js";
import { ConversationShareSuccessDock } from "@/v4/ConversationShareSuccessDock.js";
import {
  ConversationShareSelectionDock,
  type ConversationShareSelectionPreflightState,
} from "@/v4/ConversationShareSelectionDock.js";
import { ConversationShareSelectionPanel } from "@/v4/ConversationShareSelectionPanel.js";
import { ConversationShareSelectionReopenTab } from "@/v4/ConversationShareSelectionReopenTab.js";
import { ConversationShareSelectionScrim } from "@/v4/ConversationShareSelectionScrim.js";
import {
  buildConversationSharePreflightCacheEntries,
  conversationSharePreflightCacheKey,
  conversationShareTurnFingerprint,
  dedupeConversationShareIssues,
  getMissingConversationSharePreflightTurnIds,
} from "@/v4/conversationSharePreflightCache.js";
import { ConversationBottomDockTransition } from "@/v4/ConversationBottomDockTransition.js";
import { ensureConversationShareAttempt } from "@/v4/conversationShareAttempt.js";
import { useConversationShareSelectionOutsideDismiss } from "@/v4/useConversationShareSelectionOutsideDismiss.js";
import {
  resolveConversationSelectionTooltipEnabled,
  resolveConversationShareBackgroundScrollLocked,
  resolveConversationShareSelectionPanelVisible,
} from "@/v4/conversationShareModePolicy.js";
import { buildConversationTurnRenderUnits } from "@/v4/conversationTurnRenderUnits.js";
import { buildRunningSubagentSessionByIdentity } from "@/v4/conversationRunningSubagentIdentity.js";
import { buildConversationTurnNavigatorItems } from "@/v4/conversationTurnNavigatorHelpers.js";
import { buildConversationShareNavigatorEntries } from "@/v4/conversationTurnNavigatorTypes.js";
import { SessionPluginReferenceIconBoundary } from "@/v4/SessionPluginReferenceIconProvider.js";
import {
  resolveConversationStatusPanelVariant,
  shouldUseConversationStatusPanelInlineLayout,
} from "@/v4/conversationLayout.js";
import {
  buildConversationStatusPanelModel,
  conversationHasSandboxToolEvidence,
  resolveSoleRunningWorkflowRunTarget,
} from "@/v4/conversationStatusPanelModel.js";
import type {
  ConversationStatusPanelTerminalWork,
  ConversationStatusPanelWorkflowRunTarget,
} from "@/v4/conversationStatusPanelModel.js";
import type { ConversationTimelineRowTarget } from "@/v4/conversationToolReveal.js";
import {
  buildWorkflowRunByRunId,
  buildWorkflowRunByToolCallId,
  buildWorkflowRunPendingQuestionsByRunId,
  buildWorkflowGraphByToolCallId,
} from "@/v4/workflowRunCardJoin.js";
import { buildWorkflowDraftByToolCallId } from "@/v4/workflowDraftJoin.js";
import {
  WORKFLOW_RUN_DIRECTORY_LIMIT,
  countEndedWorkflowRuns,
  workflowRunDirectoryRefreshKey,
} from "@/v4/workflowRunDirectoryModel.js";
import { hasOlderRows } from "@/v4/conversationProjectionStore.js";
import type { PendingOlderCommitResult } from "@/v4/timelinePrependCommit.js";
import {
  V4EditControlsRuntimeContext,
  type V4EditControlsRuntime,
  type ConversationFileChangesRequestOptions,
  type ConversationRowRenderContext,
} from "@/v4/conversationRowContext.js";
import type { AssistantPreviewCardsAutoOpenRequest } from "@/lib/assistantPreviewCards.js";
import {
  advanceAssistantPreviewPptxAutoOpenGate,
  createAssistantPreviewPptxAutoOpenGateState,
  resolveLatestCompletedAssistantPreviewTurn,
  type AssistantPreviewPptxAutoOpenTarget,
} from "@/v4/assistantPreviewPptxAutoOpen.js";
import {
  hasPluginReferenceUserRows,
  isSessionPluginCatalogReady,
} from "@/v4/pluginReferenceIconProjection.js";
import { shouldResyncForStaleAuthority } from "@/v4/staleAuthorityRecovery.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { createConfigCommandBarrier } from "@/v4/configCommandBarrier.js";
import { recordV4CommandAck } from "@/v4/commandAckObservability.js";
import {
  isConnectionClosedError,
  isDefinitelyUnsentCommandError,
  pendingCommandRegistry,
} from "@/v4/pendingCommandRegistry.js";
import type {
  ChatSearchResultHighlightRequest,
  ChatViewSummaryPanelVariant,
  ConversationFindMatchState,
} from "@/v4/legacyChatViewTypes.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import { V4InteractionDialogs } from "@/v4/V4InteractionDialogs.js";
import {
  useScopedConversationTelemetryForegroundEnabled,
  useScopedConversationTelemetrySupervisor,
} from "@/v4/telemetry/ConversationTelemetryAttachment.js";
import type { ConversationPromptTelemetrySeed } from "@/v4/telemetry/conversationTelemetrySupervisor.js";
import { resolveSendAckSettlement } from "@/v4/telemetry/conversationTelemetrySupervisor.js";
import { useSessionSubscriptionErrorTelemetry } from "@/v4/telemetry/useSessionSubscriptionErrorTelemetry.js";
import { useSessionOpenArmsTelemetry } from "@/v4/telemetry/useSessionOpenArmsTelemetry.js";
import {
  parseV4VisibleSlashCommand,
  parseSelectionSideSlashCommand,
  v4QueuedCommandText,
  type V4VisibleSlashCommand,
} from "@/v4/slashCommands.js";
import { useSlashCommands } from "@/hooks/useSlashCommands.js";
import { useSessionSkillCatalogViews } from "@/hooks/useSessionSkillCatalogViews.js";
import { isSessionSkillCatalogEnabled } from "@/lib/skillCatalogViews.js";
import { shouldEnableWorkspaceRpc } from "@/lib/workspaceRpcAvailability.js";
import { useSubagentNameWhitelist } from "@/hooks/useSubagentNameWhitelist.js";
import { useWorkspaceSessionsIndexItems } from "@/v4/useWorkspaceSessionsIndexItems.js";
import { useV4Conversation } from "@/v4/V4ConversationContext.js";
import { useConversationProjection } from "@/v4/useConversationProjection.js";
import { usePendingCommandRecovery } from "@/v4/usePendingCommandRecovery.js";
import { useTaskReadWatermark } from "@/v4/useTaskReadWatermark.js";
import { useV4SessionQuotaBanner } from "@/v4/useV4SessionQuotaBanner.js";
import { resolveMcpUnavailableNotice } from "@/v4/mcpUnavailableBannerNotice.js";
import { shouldFocusTimelineAfterComposerSend } from "@/v4/promptScrollFocusPolicy.js";
import {
  hasChatLoadingBlockingActiveWork,
  hasChatLoadingBlockingInteraction,
} from "@/v4/chatLoadingVisibility.js";
import type { ZCodeUiError } from "@/lib/zcodeUiError.js";
import { isProviderNotReadyError } from "@/lib/chatPrepareError.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import type {
  OpenPlanDetailSideTabRequest,
  OpenPlanDirectorySideTabRequest,
  OpenScopedPlanDetailSideTabRequest,
  OpenScopedPlanDirectorySideTabRequest,
  OpenWorkflowRunSideTabRequest,
  OpenWorkflowRunDirectorySideTabRequest,
  OpenScopedWorkflowActorSessionSideTabRequest,
  OpenScopedWorkflowArtifactSideTabRequest,
  OpenScopedWorkflowRunSideTabRequest,
  OpenWorkflowActorSessionSideTabRequest,
  OpenWorkflowArtifactSideTabRequest,
  OpenScopedWorkflowRunDirectorySideTabRequest,
  OpenScopedWorkflowWorkspaceSideTabRequest,
  OpenWorkflowWorkspaceSideTabRequest,
  OpenScopedSubagentSideTabRequest,
  OpenBackgroundBashSideTabRequest,
  OpenSandboxConsoleSideTabRequest,
  OpenScopedSubagentDirectorySideTabRequest,
  OpenSelectionSideChatRequest,
  SyncSubagentSessionTabsRequest,
  OpenSubagentSideTabRequest,
} from "@/lib/workspaceSidePane.js";
import {
  buildSelectionSideChatKey,
  clearSelectionSideChat,
  createSelectionSideChat,
  isSelectionSideChatBlocked,
  registerSelectionSideChatOpener,
  setSelectionSideChatBlocked,
  subscribeSelectionSideChatRuntime,
} from "@/lib/selectionSideChatRuntime.js";
import {
  normalizeSlashCommandValue,
  shouldOfferSideSlashCommand,
  type AppSlashCommand,
} from "@/slashCommandHelpers.js";
import {
  resolveCommandBindingRestore,
  resolveCommandGroupBindingRestore,
  resolveCommandMentionPaint,
  shouldDeclareCommandBindingExecution,
} from "@/v4/composer/commandBindingPaint.js";
import {
  clearConversationSelectionReferenceScope,
  dispatchConversationSelectionAdd,
  type ConversationSelectionReference,
} from "@/lib/conversationSelectionReference.js";

export interface SessionPaneProps {
  paneId: string;
  sessionId: string | null;
  /** 低基数打开入口，由 pane 宿主提供；缺省仅用于兼容旧调用。 */
  openTrigger?: SessionOpenTrigger;
  rootSessionId?: string;
  /** subagent 右侧详情等观察视图：不显示 composer/input，也不发送行内编辑类命令。 */
  readOnly?: boolean;
  /**
   * 子代理只读面板底部常驻状态行（模式/模型+思考/上下文用量，全只读）。
   * 由 SubagentSessionSidePane 显式下发，不按 readOnly 或 openTrigger 隐式判断，
   * 避免 WorkflowActor/Selection 等其他只读调用方被误带上。
   */
  readOnlyStatusFooter?: boolean;
  /** 观察视图的显式例外：允许文件摘要恢复 workspace，但不开放会话编辑能力。 */
  allowWorkspaceFileRewind?: boolean;
  /** 框选副屏：保留普通 composer/tools，但隐藏并禁止 edit/retry/fork/goal。 */
  selectionSideChat?: boolean;
  /** 主会话划词动作只投递到 Side Pane 当前激活的辅助 child。 */
  activeSelectionSideChatSessionId?: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
  /** Prompt 模板埋点当前仅覆盖 Desktop；Web / 手机远控保留 UI 行为但不触发该事件。 */
  isDesktop?: boolean;
  provider?: ZCodeProvider;
  onSessionCreated?: (sessionId: string) => void;
  /** deleteSession：删除当前会话后回到 draft（shell 起新草稿）。 */
  onSessionDeleted?: () => void;
  /** 隐藏副屏的 child 已不存在时，由宿主移除对应 tab。 */
  onSelectionSideChatUnavailable?: () => void;
  /**
   * Focus 层：全局快捷键（Esc stop）与 add-to-chat 事件只路由到
   * focused pane。单 pane 消费者（V4ChatPane）缺省 true。
   */
  focused?: boolean;
  /**
   * pane 是否真实可见。分屏的非 focused pane 仍传 true；forceMount 的隐藏侧栏 tab 传 false。
   * 只影响 foreground UI telemetry，不影响 live subscription 或后台 /event/report。
   */
  telemetryVisible?: boolean;
  /** 向右拆分新 draft 窗格（叶子数达上限时宿主不下发）。 */
  onSplitRight?: () => void;
  /** 向下拆分新 draft 窗格。 */
  onSplitDown?: () => void;
  /** 关闭本窗格（仅非 primary pane 下发；关 pane ≠ 停 session）。 */
  onClosePane?: () => void;
  /** 跨 workspace pane 的归属徽标（pane workspace ≠ shell 当前 workspace 时下发）。 */
  workspaceBadge?: PaneWorkspaceBadge;
  /**
   * 草稿态 composer 上方的 contextHeader（m5：workspace 切换菜单 + Git 分支）。
   * 由 app-shell 构造下发（依赖 workspaceTabs / 远程连接回调等壳层能力）；
   * 非 primary pane 不下发（workspace 切换是壳级动作）。
   */
  draftComposerHeader?: ReactNode;
  /**
   * Agent worktree 隔离意图（docs/specs/agent-worktree-isolation.md）：壳层按
   * workspace key 持有的草稿态分支名。预热会话就绪后发 attachAgentWorktree；
   * 无预热（预热失败回落）的首发把意图放进 createSession.config。仅草稿消费。
   */
  agentWorktreeIntent?: { branch: string } | null;
  /** 意图已消费（attach 完成或失败、createSession 已携带）后由壳层清除。 */
  onAgentWorktreeIntentConsumed?: () => void;
  /** 主草稿把 drop controller 提给 app shell 的标题栏；其他 pane 只在自身 surface 消费。 */
  onDropTargetControllerChange?: (controller: ConversationDropTargetController | null) => void;
  gitSummary?: GitRepositorySummary | null;
  gitDirtyFileCount?: number;
  gitWorktreeReviewSourceId?: GitChangeSourceId | null;
  gitWorktreeChangeSummary?: { added: number; removed: number } | null;
  activeTaskChangeSummary?: ZCodeTaskChangeSummary | null;
  summaryPanelVariantOverride?: ChatViewSummaryPanelVariant | null;
  onSummaryPanelVariantOverrideChange?: (variant: ChatViewSummaryPanelVariant | null) => void;
  onRefreshGit?: () => void;
  onOpenGitReview?: (sourceId?: GitChangeSourceId) => void;
  onOpenBrowserUrl?: (url: string) => void;
  onOpenAutomationsMain?: OpenAutomationsMain;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  onAutoOpenAssistantPptx?: (request: AssistantPreviewCardsAutoOpenRequest) => void;
  onOpenFileLink?: (target: MessageFileLinkTarget) => void;
  /**
   * Assistant 正文会话引用芯片入口：由顶层 shell 注入跳转（切会话 + 按原文高亮）。
   * 存在性集合与 workspace 反查数据由宿主侧维护，经 rowContext 下发给行渲染。
   */
  onOpenSessionCitation?: (target: MessageSessionCitationTarget) => void;
  onOpenBackgroundBash?: (request: OpenBackgroundBashSideTabRequest) => void;
  onOpenSandboxConsole?: (request: OpenSandboxConsoleSideTabRequest) => void;
  onOpenSubagentSession?: (request: OpenScopedSubagentSideTabRequest) => void;
  onOpenSubagentDirectory?: (request: OpenScopedSubagentDirectorySideTabRequest) => void;
  onSyncSubagentSessionTabs?: (request: SyncSubagentSessionTabsRequest) => void;
  onOpenSelectionSideChat?: (request: OpenSelectionSideChatRequest) => void;
  onOpenPlanDetail?: (request: OpenScopedPlanDetailSideTabRequest) => void;
  onOpenPlanDirectory?: (request: OpenScopedPlanDirectorySideTabRequest) => void;
  onOpenWorkflowRun?: (request: OpenScopedWorkflowRunSideTabRequest) => void;
  /** 通知行的产物 chip → 全尺寸查看 tab。 */
  onOpenWorkflowArtifact?: (request: OpenScopedWorkflowArtifactSideTabRequest) => void;
  onOpenWorkflowRunDirectory?: (request: OpenScopedWorkflowRunDirectorySideTabRequest) => void;
  /** 工具卡上的子代理药丸 → transcript tab；与详情页子代理行同一个宿主处理器。 */
  onOpenWorkflowActorSession?: (request: OpenScopedWorkflowActorSessionSideTabRequest) => void;
  /** 工具卡上的脚本药丸 → 脚本 transcript tab；与详情页脚本行同一个宿主处理器。 */
  onOpenWorkflowWorkspace?: (request: OpenScopedWorkflowWorkspaceSideTabRequest) => void;
  conversationFindQuery?: string;
  conversationFindActiveIndex?: number;
  conversationFindNavigationRequestId?: number;
  onConversationFindMatchStateChange?: (state: ConversationFindMatchState) => void;
  searchResultHighlightRequest?: ChatSearchResultHighlightRequest | null;
  onSearchResultHighlightDone?: (requestId: number) => void;
}
function createSessionErrorKey(
  sessionId: string | null | undefined,
  error: SessionErrorInfo,
): string {
  return [
    sessionId?.trim() || "draft",
    error.code,
    error.at,
    error.message,
    error.traceId ?? "",
    error.detail ?? "",
  ].join(":");
}

// 未拿到会话快照时，保持空行数组引用稳定，防止每次渲染重算时间线查找索引。
const EMPTY_CONVERSATION_ROWS: ConversationSnapshot["rows"]["window"] = [];

const EMPTY_SUBAGENT_PROJECTION: NonNullable<ConversationSnapshot["subagents"]> = {
  revision: 0,
  childSessionIds: [],
  running: [],
  endedTotal: 0,
};

/** 沙盒实例存在性投影缺席时（旧 CLI 快照无 sandbox 键）的空态：按未观测处理。 */
const EMPTY_SANDBOX_PROJECTION: NonNullable<ConversationSnapshot["sandbox"]> = {
  revision: 0,
  alive: null,
};

const MAX_CONVERSATION_FILE_CHANGES_CACHE_ENTRIES = 20;

function toComposerUiError(
  sessionId: string | null | undefined,
  error: SessionErrorInfo,
): ZCodeUiError {
  return {
    code: error.code,
    message: error.message,
    ...(error.traceId ? { traceId: error.traceId } : {}),
    ...(error.detail ? { detail: error.detail } : {}),
    ...(error.underlyingErrorMessage
      ? { underlyingErrorMessage: error.underlyingErrorMessage }
      : {}),
    ...(error.underlyingErrorDetail ? { underlyingErrorDetail: error.underlyingErrorDetail } : {}),
    // V4 snapshot 已携带安全归因；此处透传归因字段，保证错误按安全归因聚类。
    ...(error.attribution ? { attribution: error.attribution } : {}),
    ...(sessionId ? { taskId: sessionId } : {}),
  };
}

function submissionConfigFromCommand(
  type: CommandType,
  payload: Record<string, unknown>,
): ComposerSubmissionConfig | null {
  const candidate =
    type === "createSession"
      ? (payload.firstInput as Record<string, unknown> | undefined)
      : type === "sendText" || type === "sendGoalCommand"
        ? payload
        : undefined;
  if (!candidate?.mode) return null;
  const mode = submissionModeSchema.safeParse(candidate.mode);
  if (!mode.success) return null;
  // 组意图与具体选择互斥（协议 superRefine 同一规则）；两侧都没有就不是提交配置。
  if (candidate.modelGroupIntent && !candidate.modelSelection) {
    return {
      mode: mode.data,
      modelGroupIntent: candidate.modelGroupIntent as ComposerSubmissionConfig["modelGroupIntent"],
    };
  }
  if (!candidate.modelSelection) return null;
  return {
    modelSelection: candidate.modelSelection as ComposerSubmissionConfig["modelSelection"],
    mode: mode.data,
  };
}

function isConversationFileDrag(dataTransfer: DataTransfer): boolean {
  const types = Array.from(dataTransfer.types);
  return (
    types.includes("Files") ||
    types.includes(WORKSPACE_FILE_DRAG_MIME) ||
    Array.from(dataTransfer.items ?? []).some((item) => item.kind === "file")
  );
}

interface QueuedComposerRestoreTarget {
  baseRevision: number;
  queueItemId: string;
  sourceCommandId: string;
  inputKind: "sendText" | "sendGoalCommand";
  text: string;
  attachments: readonly AttachmentRef[];
  config?: ComposerRestoreRequest["config"];
}

function resolveQueuedComposerRestore(
  snapshot: ConversationSnapshot,
  queueItemId: string,
): QueuedComposerRestoreTarget | null {
  const item = snapshot.queue.items.find((candidate) => candidate.queueItemId === queueItemId);
  if (!item || item.kind === "compact") return null;
  const config = {
    ...(item.mode ? { mode: item.mode } : {}),
    ...(item.modelSelection ? { modelSelection: item.modelSelection } : {}),
  };
  return {
    baseRevision: snapshot.revision,
    queueItemId,
    sourceCommandId: item.sourceCommandId,
    inputKind: item.kind,
    text: v4QueuedCommandText(item.kind, item.text),
    attachments: item.attachments.map((attachment) => ({ ...attachment })),
    ...(Object.keys(config).length > 0 ? { config } : {}),
  };
}

function shouldRestoreQueuedComposerFromAck(status: CommandAck["status"]): boolean {
  return status === "accepted" || status === "duplicate";
}

/**
 * 「立即发送」拒绝文案按 ack.reasonCode 选择。reasonCode 来自 Core 队列项准入的
 * 可判别结果（docs/specs/queue-item-command-admission.md）：真实占用 / 权限挂起 /
 * 目标消失各有文案；未知 reasonCode 回落到通用重试提示。
 */
function sendNowFailureMessageId(reasonCode: string | undefined): string {
  switch (reasonCode) {
    case "guard.queueItemReserved":
      return "chat.queue.sendNowFailed.reserved";
    case "guard.queueItemPermissionPending":
      return "chat.queue.sendNowFailed.permissionPending";
    case "guard.queueItemUnavailable":
      return "chat.queue.sendNowFailed.unavailable";
    case "fault.command.queuePromotionCommitFailed":
      // 执行已启动、仅队列项移除失败：绝不能提示「稍后重试」，否则用户重发
      // 会双执行；文案必须明确告知已开始发送并阻止重试。
      return "chat.queue.sendNowFailed.commitFailed";
    default:
      return "chat.queue.sendNowFailed.generic";
  }
}

const SESSION_PANE_PROFILER_ID = "session-pane";

/**
 * 只读取 Vite 注入的 DEV 标记：生产构建中该分支被折叠，React 树里不出现 Profiler，
 * 也不改 React bundle。tsx 测试环境没有 import.meta.env，一律按关闭处理。
 */
function isSessionPaneProfilerEnabled(): boolean {
  return (import.meta as ImportMeta & { env?: { readonly DEV?: boolean } }).env?.DEV === true;
}

/**
 * 仅记录 actualDuration（render JS，不含 commit/layout/paint）与固定 id；
 * 不记录 session、workspace、props 或组件名外的任何内容。
 */
const handleSessionPaneProfilerRender: ProfilerOnRenderCallback = (
  _id,
  _phase,
  actualDuration,
): void => {
  recordRendererPerformanceDuration("react.session-pane", actualDuration);
};

/**
 * 包住 SessionPane 的内部渲染子树（不是外层数据 owner）。
 * Profiler 不渲染 DOM，关闭时直接透传 children，可见性与布局不变。
 */
function SessionPaneRenderProfiler({ children }: { children: ReactNode }) {
  if (!isSessionPaneProfilerEnabled()) return <>{children}</>;
  return (
    <Profiler id={SESSION_PANE_PROFILER_ID} onRender={handleSessionPaneProfilerRender}>
      {children}
    </Profiler>
  );
}

/**
 * 单 pane 竖切：订阅 → 渲染 rows → composer 发送 / stop。
 *
 * React 性能（vercel-react-best-practices）：
 * - 叶子组件（Header/Timeline/QueuePanel/InputControls/Composer/GoalBanner）均 memo；
 * - 所有回调用 useCallback 且**不依赖高频变化的 snapshot**——snapshot/composer 文本经 ref 读取，
 *   使回调在流式增量期间保持稳定引用，避免把新函数灌进 memo 子组件触发无谓重渲染；
 * - 模型表单的本地输入 state 下沉到对应子组件，输入时不牵动整个 pane。
 */
export function SessionPane({
  paneId,
  sessionId,
  openTrigger,
  rootSessionId,
  readOnly = false,
  readOnlyStatusFooter = false,
  allowWorkspaceFileRewind = false,
  selectionSideChat = false,
  activeSelectionSideChatSessionId = null,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  isDesktop = false,
  provider,
  onSessionCreated,
  onSelectionSideChatUnavailable,
  focused = true,
  telemetryVisible = true,
  onSplitRight,
  onSplitDown,
  onClosePane,
  workspaceBadge,
  draftComposerHeader,
  agentWorktreeIntent,
  onAgentWorktreeIntentConsumed,
  onDropTargetControllerChange,
  gitSummary,
  gitDirtyFileCount,
  gitWorktreeReviewSourceId,
  gitWorktreeChangeSummary,
  activeTaskChangeSummary,
  summaryPanelVariantOverride,
  onSummaryPanelVariantOverrideChange,
  onRefreshGit,
  onOpenGitReview,
  onOpenBrowserUrl,
  onOpenAutomationsMain,
  onOpenCodeViewer,
  onAutoOpenAssistantPptx,
  onOpenFileLink,
  onOpenSessionCitation,
  onOpenSubagentSession,
  onOpenBackgroundBash,
  onOpenSandboxConsole,
  onOpenSubagentDirectory,
  onSyncSubagentSessionTabs,
  onOpenSelectionSideChat,
  onOpenPlanDetail,
  onOpenPlanDirectory,
  onOpenWorkflowRun,
  onOpenWorkflowArtifact,
  onOpenWorkflowRunDirectory,
  onOpenWorkflowActorSession,
  onOpenWorkflowWorkspace,
  conversationFindQuery = "",
  conversationFindActiveIndex = -1,
  conversationFindNavigationRequestId = 0,
  onConversationFindMatchStateChange,
  searchResultHighlightRequest,
  onSearchResultHighlightDone,
}: SessionPaneProps) {
  const {
    layer,
    sendCommand,
    attachmentPut,
    attachmentRead,
    attachmentReadRange,
    onRuntimeRestart,
    onRuntimeLifecycle,
    fileChanges,
    fileRewindPreview,
  } = useV4Conversation();
  const platform = useOptionalPlatform();
  const { conversationShareService, modelSelectionService, zcodeSessionService } = useServices();
  const serviceConnection = useServiceConnection();
  const { intl, locale } = useZCodeIntl();
  const effectiveShortcutBindings = useEffectiveShortcutBindings();
  const stopGenerationBindings = effectiveShortcutBindings.stopGeneration;
  const slashCommands = useSlashCommands(workspacePath, workspaceIdentity);
  const baseWorkspaceServices = useBaseWorkspaceServices();
  const workspaceHomePath = useWorkspaceHomePath({
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
  });
  // SessionPane 已位于目标 Workspace 的 ServiceProvider 内，直接订阅该 Host Service；
  // 不再从展示组件二次解析 workspace/remote 路由。
  const conversationTelemetry = useScopedConversationTelemetrySupervisor({
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
  });
  const conversationTelemetryForegroundEnabled = useScopedConversationTelemetryForegroundEnabled({
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
  });
  const conversationTelemetryForegroundOwnerRef = useRef<object>({});
  useEffect(() => {
    if (
      !conversationTelemetry ||
      !conversationTelemetryForegroundEnabled ||
      !telemetryVisible ||
      !sessionId
    ) {
      return undefined;
    }
    return conversationTelemetry.attachForeground(
      conversationTelemetryForegroundOwnerRef.current,
      sessionId,
    );
  }, [conversationTelemetry, conversationTelemetryForegroundEnabled, sessionId, telemetryVisible]);
  const [lease, setLease] = useState<SessionLease | null>(null);
  const state = useConversationProjection(lease);
  const snapshot = state.snapshot;
  const newlyCreatedSessionIdRef = useRef<string | null>(null);
  const shareDraft = useConversationShareSelectionStore((storeState) =>
    sessionId ? storeState.drafts[sessionId] : undefined,
  );
  const shareDockState = useConversationShareSelectionStore((storeState) =>
    sessionId ? storeState.dockStates[sessionId] : undefined,
  );
  const shareDock = shareDockState ?? DEFAULT_CONVERSATION_SHARE_DOCK_STATE;
  const shareTitle = shareDock.title ?? snapshot?.meta.title?.trim() ?? sessionId ?? "";
  const shareDisclosureAccepted = shareDock.disclosureAccepted;
  const sharePublishing = shareDock.publishing;
  const shareProgress = shareDock.progress;
  const shareCompletedArtifacts = shareDock.completedArtifacts;
  const shareTotalArtifacts = shareDock.totalArtifacts;
  const publishedShareUrl = shareDock.publishedShareUrl;
  const shareError = shareDock.error;
  const shareWarnings = shareDock.warnings;
  const shareActive = shareDraft?.scope === "partial";
  const shareInSelectionStage = shareActive && (shareDraft?.stage ?? "selection") === "selection";
  // 遮罩、选择面板和背景滚动锁定必须共用同一裁决，否则面板收起后遮罩会残留。
  const shareSelectionPanelVisible = resolveConversationShareSelectionPanelVisible({
    partialShareActive: shareActive,
    stage: shareDraft?.stage ?? "selection",
    view: shareDraft?.view,
  });
  const finishShare = useConversationShareSelectionStore((value) => value.finishSelection);
  const updateShareDockState = useConversationShareSelectionStore((value) => value.updateDockState);
  const goToShareConfiguration = useConversationShareSelectionStore(
    (value) => value.goToConfiguration,
  );
  const goToShareSelection = useConversationShareSelectionStore((value) => value.goToSelection);
  const syncAvailableTurns = useConversationShareSelectionStore(
    (value) => value.syncAvailableTurns,
  );
  const toggleShareRow = useConversationShareSelectionStore((value) => value.toggleRow);
  const deselectShareProductTurn = useConversationShareSelectionStore(
    (value) => value.deselectProductTurn,
  );
  const setAllShareRowsSelected = useConversationShareSelectionStore(
    (value) => value.setAllRowsSelected,
  );
  const setShareAccessMode = useConversationShareSelectionStore((value) => value.setAccessMode);
  const showShareTimeline = useConversationShareSelectionStore((value) => value.showTimeline);
  const showShareSelectionPanel = useConversationShareSelectionStore(
    (value) => value.showSelectionPanel,
  );
  const dismissShareSelectionPanel = useCallback(() => {
    if (sessionId) showShareTimeline(sessionId);
  }, [sessionId, showShareTimeline]);
  useConversationShareSelectionOutsideDismiss({
    enabled: shareSelectionPanelVisible,
    onDismiss: dismissShareSelectionPanel,
  });
  const shareRenderUnits = useMemo(
    () =>
      measureRendererPerformance(
        "conversation.share-units",
        () => buildConversationTurnRenderUnits(snapshot?.rows.window ?? []),
        snapshot?.rows.window.length ?? 0,
      ),
    [snapshot?.rows.window],
  );
  const shareItems = useMemo(
    () =>
      buildConversationTurnNavigatorItems(
        // 分享侧仍走本地行：导出选择必须与已载入窗口同源，且 CLI 目录条目
        // 没有 productTurnId 归属；目录侧信道只服务 rail。
        buildConversationShareNavigatorEntries(shareRenderUnits),
        {
          assistantEmptyPreview: intl.formatMessage({
            id: "chat.turnNavigator.emptyAssistant",
          }),
          assistantRunningPreview: intl.formatMessage({
            id: "chat.turnNavigator.runningAssistant",
          }),
          userFallbackPreview: intl.formatMessage({
            id: "chat.turnNavigator.userFallback",
          }),
        },
      ),
    [intl, shareRenderUnits],
  );
  const eligibleShareItems = useMemo(
    () => shareItems.filter((item) => !item.isRunning),
    [shareItems],
  );
  const eligibleShareRowIds = useMemo(
    () => new Set(eligibleShareItems.map((item) => item.rowId)),
    [eligibleShareItems],
  );
  useEffect(() => {
    if (!sessionId || !shareActive) return;
    const rowsById = new Map((snapshot?.rows.window ?? []).map((row) => [row.rowId, row]));
    syncAvailableTurns(
      sessionId,
      eligibleShareItems.flatMap((item) => {
        const productTurnId = rowsById.get(item.rowId)?.productTurnId;
        return productTurnId ? [{ rowId: item.rowId, productTurnId }] : [];
      }),
    );
  }, [eligibleShareItems, sessionId, shareActive, snapshot?.rows.window, syncAvailableTurns]);
  const selectedShareRowIds = useMemo(
    () =>
      new Set(
        sessionId
          ? getConversationShareSelectedRowIds(
              useConversationShareSelectionStore.getState(),
              sessionId,
            )
          : [],
      ),
    [sessionId, shareDraft],
  );
  const selectedShareProductTurnIds = useMemo(
    () =>
      sessionId
        ? getConversationShareSelectedProductTurnIds(
            useConversationShareSelectionStore.getState(),
            sessionId,
          )
        : [],
    [sessionId, shareDraft],
  );
  const sharePreflightMetaRef = useRef<{
    revision: number;
    logEpoch: string;
    capabilitiesFingerprint: string;
    supportedArtifactTypes: readonly ConversationShareAllowedArtifact[];
  }>({
    revision: 0,
    logEpoch: "",
    capabilitiesFingerprint: "",
    supportedArtifactTypes: [],
  });
  const [sharePreflightVersion, setSharePreflightVersion] = useState(0);
  const selectedShareTurnFingerprints = useMemo(
    () =>
      new Map(
        selectedShareProductTurnIds.map((productTurnId) => [
          productTurnId,
          conversationShareTurnFingerprint(
            snapshot?.rows.window ?? [],
            productTurnId,
            workspacePath,
            {
              workspaceKey: workspaceIdentity?.trim() || workspacePath,
              remoteSessionId: remoteSessionId ?? "",
              sessionId: sessionId ?? "",
              revision: snapshot?.revision,
              logEpoch: snapshot?.logEpoch,
              capabilitiesFingerprint: sharePreflightMetaRef.current.capabilitiesFingerprint,
            },
          ),
        ]),
      ),
    [
      remoteSessionId,
      selectedShareProductTurnIds,
      sessionId,
      sharePreflightVersion,
      snapshot?.logEpoch,
      snapshot?.revision,
      snapshot?.rows.window,
      workspaceIdentity,
      workspacePath,
    ],
  );
  const eligibleShareProductTurnIds = useMemo(() => {
    const rowsById = new Map((snapshot?.rows.window ?? []).map((row) => [row.rowId, row]));
    const seen = new Set<string>();
    return eligibleShareItems.flatMap((item) => {
      const productTurnId = rowsById.get(item.rowId)?.productTurnId;
      if (!productTurnId || seen.has(productTurnId)) return [];
      seen.add(productTurnId);
      return [productTurnId];
    });
  }, [eligibleShareItems, snapshot?.rows.window]);
  const sharePreflightCacheRef = useRef(new Map<string, ConversationShareTurnPreflightResult>());
  // 传输类失败会被按 turn 缓存成阻断项，仅靠选择变化无法再次触发 RPC；
  // 重试 token 变化时清缓存并重新发起，避免一次网络抖动把用户卡死在选择阶段。
  const [sharePreflightRetryToken, setSharePreflightRetryToken] = useState(0);
  const sharePreflightScopeKey = `${workspaceIdentity?.trim() || workspacePath}\u0000${remoteSessionId ?? ""}\u0000${sessionId ?? ""}`;
  const sharePreflightScopeKeyRef = useRef<string | null>(null);
  const sharePreflightCacheKey = useCallback(
    (productTurnId: string) =>
      conversationSharePreflightCacheKey(sharePreflightScopeKey, productTurnId),
    [sharePreflightScopeKey],
  );
  const retrySharePreflight = useCallback(() => {
    for (const productTurnId of selectedShareProductTurnIds) {
      sharePreflightCacheRef.current.delete(sharePreflightCacheKey(productTurnId));
    }
    setSharePreflightRetryToken((token) => token + 1);
    setSharePreflightVersion((version) => version + 1);
  }, [selectedShareProductTurnIds, sharePreflightCacheKey]);
  const shareHydratedSessionRef = useRef<string | null>(null);
  const sharePreflight = useMemo<ConversationShareSelectionPreflightState>(() => {
    if (!shareInSelectionStage || !sessionId) {
      return { status: "idle" };
    }
    if (selectedShareProductTurnIds.length === 0) {
      return { status: "idle" };
    }
    const entries = selectedShareProductTurnIds.map((productTurnId) => {
      const entry = sharePreflightCacheRef.current.get(sharePreflightCacheKey(productTurnId));
      return entry?.turnFingerprint === selectedShareTurnFingerprints.get(productTurnId)
        ? entry
        : undefined;
    });
    if (entries.some((entry) => entry === undefined)) {
      return { status: "checking" };
    }
    const resolvedEntries = entries.filter(
      (entry): entry is ConversationShareTurnPreflightResult => entry !== undefined,
    );
    return {
      status: "ready",
      ...sharePreflightMetaRef.current,
      blockingIssues: dedupeConversationShareIssues(
        resolvedEntries.flatMap((entry) => entry.blockingIssues),
      ),
      skippableWarnings: dedupeConversationShareIssues(
        resolvedEntries.flatMap((entry) => entry.skippableWarnings),
      ),
      deferredIssues: dedupeConversationShareIssues(
        resolvedEntries.flatMap((entry) => entry.deferredIssues),
      ),
      turnResults: resolvedEntries,
    };
  }, [
    sessionId,
    selectedShareProductTurnIds,
    selectedShareTurnFingerprints,
    sharePreflightCacheKey,
    shareInSelectionStage,
    sharePreflightVersion,
  ]);

  useEffect(() => {
    if (sharePreflightScopeKeyRef.current === sharePreflightScopeKey) return;
    sharePreflightScopeKeyRef.current = sharePreflightScopeKey;
    sharePreflightCacheRef.current.clear();
    sharePreflightMetaRef.current = {
      revision: 0,
      logEpoch: "",
      capabilitiesFingerprint: "",
      supportedArtifactTypes: [],
    };
    setSharePreflightVersion((version) => version + 1);
  }, [sharePreflightScopeKey]);

  useEffect(() => {
    if (shareActive && sessionId) return;
    sharePreflightCacheRef.current.clear();
    sharePreflightMetaRef.current = {
      revision: 0,
      logEpoch: "",
      capabilitiesFingerprint: "",
      supportedArtifactTypes: [],
    };
    setSharePreflightVersion((version) => version + 1);
  }, [sessionId, shareActive]);

  useEffect(() => {
    // 预检结果按 turn 缓存：选择/取消只重新聚合当前选中项，只有首次加入或 turn fingerprint
    // 变化才触发 RPC；发布阶段仍走独立的权威 stat/read/SHA 校验，不能把这里的缓存当成最终事实。
    const requestScopeKey = sharePreflightScopeKey;
    if (!shareInSelectionStage || !sessionId || selectedShareProductTurnIds.length === 0) {
      return undefined;
    }
    const missingProductTurnIds = getMissingConversationSharePreflightTurnIds(
      sharePreflightScopeKey,
      selectedShareProductTurnIds,
      sharePreflightCacheRef.current,
      selectedShareTurnFingerprints,
    );
    if (missingProductTurnIds.length === 0) return undefined;
    const requestRows = snapshot?.rows.window ?? [];
    const timer = setTimeout(() => {
      void conversationShareService
        .preflight({
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...(remoteSessionId ? { remoteSessionId } : {}),
          sessionId,
          selection: {
            kind: "productTurns",
            productTurnIds: missingProductTurnIds,
          },
        })
        .then(
          (result) => {
            if (!shareActive || requestScopeKey !== sharePreflightScopeKeyRef.current) return;
            sharePreflightMetaRef.current = {
              revision: result.revision,
              logEpoch: result.logEpoch,
              capabilitiesFingerprint: result.capabilitiesFingerprint,
              supportedArtifactTypes: result.supportedArtifactTypes,
            };
            // dev 下 host 进程不随 services 重建重启，老 host 返回的结果没有
            // turnResults，直接 .map 会抛异常并被下游 catch 报成「服务端预检失败」。
            // 拆条目的降级逻辑收敛在 helper 里，见 conversationSharePreflightCache。
            const resultTurnFingerprints = new Map(
              missingProductTurnIds.map((productTurnId) => [
                productTurnId,
                conversationShareTurnFingerprint(requestRows, productTurnId, workspacePath, {
                  workspaceKey: workspaceIdentity?.trim() || workspacePath,
                  remoteSessionId: remoteSessionId ?? "",
                  sessionId,
                  revision: result.revision,
                  logEpoch: result.logEpoch,
                  capabilitiesFingerprint: result.capabilitiesFingerprint,
                }),
              ]),
            );
            const entries = buildConversationSharePreflightCacheEntries(
              result,
              missingProductTurnIds,
              resultTurnFingerprints,
            );
            for (const entry of entries) {
              sharePreflightCacheRef.current.set(
                sharePreflightCacheKey(entry.productTurnId),
                entry,
              );
            }
            setSharePreflightVersion((version) => version + 1);
          },
          (error: unknown) => {
            // 只有 RPC / 服务端真实失败才走这里；成功回调里的渲染层异常由末尾 catch 兜住，
            // 不再冒充预检结论。issues 缺失时兜底成 unknown，日志是唯一的定位入口。
            const details = getConversationShareErrorDetails(error);
            logger.warn("[v4-share] 会话分享预检失败", {
              sessionId,
              turnCount: missingProductTurnIds.length,
              name: details.name,
              kind: details.kind,
              reasonCode: details.reasonCode,
              issueCount: details.issueCount ?? 0,
              message: error instanceof Error ? error.message : String(error),
            });
            if (!shareActive || requestScopeKey !== sharePreflightScopeKeyRef.current) return;
            const issues =
              details.issues && details.issues.length > 0
                ? details.issues
                : [
                    {
                      code: resolveConversationShareFallbackIssueCode(details),
                      scope: "transport" as const,
                    },
                  ];
            for (const productTurnId of missingProductTurnIds) {
              sharePreflightCacheRef.current.set(sharePreflightCacheKey(productTurnId), {
                productTurnId,
                turnFingerprint: selectedShareTurnFingerprints.get(productTurnId),
                blockingIssues: issues,
                skippableWarnings: [],
                deferredIssues: [],
              });
            }
            setSharePreflightVersion((version) => version + 1);
          },
        )
        .catch((error: unknown) => {
          // 渲染层自身的异常：只记日志，不写进预检缓存，避免再次把前端 bug 展示成分享失败。
          logger.error("[v4-share] 会话分享预检结果处理异常", {
            sessionId,
            message: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error ? error.stack : undefined,
          });
        });
    }, 150);
    return () => clearTimeout(timer);
  }, [
    conversationShareService,
    remoteSessionId,
    selectedShareProductTurnIds,
    selectedShareTurnFingerprints,
    sharePreflightCacheKey,
    sharePreflightRetryToken,
    sharePreflightScopeKey,
    sessionId,
    shareActive,
    shareInSelectionStage,
    snapshot?.rows.window,
    workspaceIdentity,
    workspacePath,
  ]);
  const sessionLeaseReady = lease?.sessionId === sessionId;
  const shouldMeasureExistingSessionOpen =
    sessionLeaseReady && newlyCreatedSessionIdRef.current !== sessionId;
  useSessionOpenArmsTelemetry({
    sessionId,
    snapshot,
    openTiming: sessionLeaseReady ? state.openTiming : undefined,
    rendererTiming: sessionLeaseReady ? state.rendererTiming : undefined,
    openKind: sessionLeaseReady ? lease?.openKind : undefined,
    openTrigger,
    startedAt: sessionLeaseReady ? lease?.startedAt : undefined,
    status: state.status,
    lastError: state.lastError,
    enabled: shouldMeasureExistingSessionOpen,
    readOnly,
    reporter: platform,
  });
  useEffect(() => {
    const newlyCreatedSessionId = newlyCreatedSessionIdRef.current;
    if (newlyCreatedSessionId !== null && newlyCreatedSessionId !== sessionId) {
      newlyCreatedSessionIdRef.current = null;
    }
  }, [sessionId]);
  const mobilePlanInteractionReconcileTimersRef = useRef(
    new Map<string, ReturnType<typeof setTimeout>>(),
  );
  useEffect(() => {
    const timers = mobilePlanInteractionReconcileTimersRef.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, [lease, sessionId]);
  const pluginReferenceIconsEnabled =
    isSessionPluginCatalogReady(state.status, sessionId, snapshot?.sessionId) &&
    hasPluginReferenceUserRows(snapshot?.rows.window ?? []);
  // send_result 的落定信号：用户消息真正画进对话历史。z-code 没有乐观渲染，
  // 气泡必须等投影回流出 userInput row 才出现，所以 ACK accepted 不能算发送完成。
  // 取 useEffect 而非 store 订阅回调 —— effect 在 DOM commit 之后跑，此刻气泡已在屏幕上。
  useEffect(() => {
    const rows = snapshot?.rows.window;
    if (!rows || rows.length === 0) return;
    // 不能只取最后一条 userInput：后台结果行可能紧随其后插到尾部，
    // 只看尾部会漏掉用户自己那条，误判成 render_timeout。supervisor 侧按
    // 待渲染表 O(1) 过滤，历史回填 / 切会话重载推来的老 row 不会误触发。
    for (const row of rows) {
      if (row.kind === "userInput" && row.sourceCommandId) {
        conversationTelemetry?.notifyUserInputRendered(row.sourceCommandId);
      }
    }
  }, [conversationTelemetry, snapshot]);
  const fileChangesRequestCache = useMemo(
    () => new Map<string, Promise<V4ConversationFileChangesResult>>(),
    [fileChanges, sessionId, snapshot?.logEpoch],
  );
  const [dismissedErrorKeys, setDismissedErrorKeys] = useState<readonly string[]>([]);
  const [sendSubmissionError, setSendSubmissionError] = useState<ZCodeUiError | null>(null);
  // 计划卡「执行计划」的在途窗口（docs/specs/plan-card-execute.md 规则 24）：
  // 从点击到提交结果（sent/blocked/error/confirmationRequired）落定之间为 true。
  const [planExecutionInFlight, setPlanExecutionInFlight] = useState(false);
  const [paneLocalSummaryPanelVariantOverride, setPaneLocalSummaryPanelVariantOverride] =
    useState<ChatViewSummaryPanelVariant | null>(null);
  const [terminalSectionOpen, setTerminalSectionOpen] = useState(false);
  const [agentSectionOpen, setAgentSectionOpen] = useState(false);
  const [workflowSectionOpen, setWorkflowSectionOpen] = useState(false);
  const [dropTargetController, setDropTargetController] =
    useState<ConversationDropTargetController | null>(null);
  const handleDropTargetControllerChange = useCallback(
    (controller: ConversationDropTargetController | null) => {
      setDropTargetController(controller);
      onDropTargetControllerChange?.(controller);
    },
    [onDropTargetControllerChange],
  );
  const readOnlyDropTargetController = useMemo<ConversationDropTargetController>(
    () => ({
      active: false,
      kind: null,
      onDragLeave: () => {},
      onDragOver: (event) => {
        if (!isConversationFileDrag(event.dataTransfer)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "none";
      },
      onDrop: (event) => {
        if (!isConversationFileDrag(event.dataTransfer)) return;
        event.preventDefault();
        event.stopPropagation();
      },
    }),
    [],
  );
  const effectiveDropTargetController = readOnly
    ? readOnlyDropTargetController
    : dropTargetController;

  // 稳定回调读取的最新值经 ref 透传，避免回调依赖高频变化的 snapshot/文本。
  const snapshotRef = useRef<ConversationSnapshot | null>(snapshot);
  const autoOpenedAssistantPptxKeysRef = useRef<Set<string>>(new Set());
  const assistantPreviewPptxGateRef = useRef(createAssistantPreviewPptxAutoOpenGateState());
  const [assistantPreviewPptxAutoOpenTarget, setAssistantPreviewPptxAutoOpenTarget] =
    useState<AssistantPreviewPptxAutoOpenTarget | null>(null);
  snapshotRef.current = snapshot;
  const handleAutoOpenAssistantPptx = useCallback(
    (request: AssistantPreviewCardsAutoOpenRequest) => {
      if (!onAutoOpenAssistantPptx || request.sources.length === 0) return;
      if (autoOpenedAssistantPptxKeysRef.current.has(request.key)) return;
      autoOpenedAssistantPptxKeysRef.current.add(request.key);
      onAutoOpenAssistantPptx(request);
    },
    [onAutoOpenAssistantPptx],
  );
  const composerDraftStateRef = useRef({ hasContent: false, busy: false });
  const [queueEditOperation, setQueueEditOperation] = useState<{
    queueItemId: string;
    sessionId: string;
    workspaceKey: string;
  } | null>(null);
  const queueEditOperationRef = useRef(queueEditOperation);
  queueEditOperationRef.current = queueEditOperation;
  const [composerRestoreRequest, setComposerRestoreRequest] =
    useState<ComposerRestoreRequest | null>(null);
  const nextComposerRestoreRequestIdRef = useRef(1);
  /**
   * 已读回但尚未交给 composer 附件 store 的预览 URL。
   * 队列项删除后 CLI 不再持有这些引用，所以预览必须在删除前读回；
   * 所有权在「回填请求被 composer 应用」时转移给附件 store，此前由本 ref 负责回收。
   */
  const pendingRestorePreviewsRef = useRef<{
    requestId: number;
    previews: Map<string, string>;
  } | null>(null);
  const timelineScrollToBottomRef = useRef<(() => void) | null>(null);
  const timelineScrollToQueryRef = useRef<((target: ConversationTimelineRowTarget) => void) | null>(
    null,
  );
  const conversationLayoutContainerRef = useRef<HTMLDivElement>(null);
  // pane 卸载时回收尚未交付 composer 的预览 URL；已交付的由附件 store 自己回收。
  useEffect(
    () => () => {
      if (pendingRestorePreviewsRef.current) {
        revokeSessionAttachmentPreviews(pendingRestorePreviewsRef.current.previews);
        pendingRestorePreviewsRef.current = null;
      }
    },
    [],
  );
  const hasExternalSummaryPanelVariantControl = Boolean(onSummaryPanelVariantOverrideChange);
  const effectiveSummaryPanelVariantOverride = hasExternalSummaryPanelVariantControl
    ? (summaryPanelVariantOverride ?? null)
    : paneLocalSummaryPanelVariantOverride;
  const handleSummaryPanelVariantChange = useCallback(
    (variant: ChatViewSummaryPanelVariant | null) => {
      if (onSummaryPanelVariantOverrideChange) {
        onSummaryPanelVariantOverrideChange(variant);
        return;
      }
      setPaneLocalSummaryPanelVariantOverride(variant);
    },
    [onSummaryPanelVariantOverrideChange],
  );

  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  const workspaceConfigOptions = useZCodeSessionStore(
    (store) => store.getWorkspaceState(workspacePath, workspaceIdentity).configOptions,
  );
  // 草稿 workspace 目录水合失败的事实投影（docs/specs/composer-model-switch-continuity.md）：
  // useDraftConfigControl 在失败当下写入，水合成功即清除；仅草稿态由 composerError 投影。
  const workspaceDraftError = useZCodeSessionStore(
    (store) => store.getWorkspaceState(workspacePath, workspaceIdentity).draftError,
  );
  useEffect(() => {
    if (
      !sessionId ||
      snapshot?.sessionId !== sessionId ||
      !snapshot.config.provider.trim() ||
      !snapshot.config.model.trim() ||
      !workspaceConfigOptions?.length
    ) {
      return;
    }
    // Bug 原因：V4 session 配置只存在 ConversationSnapshot，legacy task 配置桶一直为空；
    // 用户从 custom model 会话新建任务时，startDraft 只能继承 workspace 默认模型。
    // 这里仅把权威配置叠到完整目录并按 task 缓存，不改变 session 或 workspace 事实源。
    useZCodeSessionStore
      .getState()
      .setTaskConfigOptions(
        workspacePath,
        sessionId,
        projectSessionConfigToTaskConfigOptions(workspaceConfigOptions, snapshot.config),
        workspaceIdentity,
      );
  }, [
    sessionId,
    snapshot?.config.mode,
    snapshot?.config.model,
    snapshot?.config.provider,
    snapshot?.config.thought,
    snapshot?.sessionId,
    workspaceConfigOptions,
    workspaceIdentity,
    workspacePath,
  ]);
  useEffect(() => {
    const scopeKey = `${workspaceKey}\u0000${sessionId ?? "draft"}`;
    const enabled = Boolean(onAutoOpenAssistantPptx && focused && sessionId);
    const result = advanceAssistantPreviewPptxAutoOpenGate(assistantPreviewPptxGateRef.current, {
      enabled,
      scopeKey,
      logEpoch: snapshot?.logEpoch,
      phase: snapshot?.control.phase,
      completedTurn: resolveLatestCompletedAssistantPreviewTurn(snapshot?.rows.window ?? []),
    });
    assistantPreviewPptxGateRef.current = result.state;
    if (result.target !== undefined) {
      setAssistantPreviewPptxAutoOpenTarget(result.target);
    }
  }, [
    focused,
    onAutoOpenAssistantPptx,
    sessionId,
    snapshot?.control.phase,
    snapshot?.logEpoch,
    snapshot?.rows.window,
    workspaceKey,
  ]);
  useEffect(() => {
    // 防止切换 workspace/session/logEpoch 后沿用旧 key；key 本身已隔离，清理仅是
    // 生命周期边界，避免长时间 workbench 中 Set 随会话数增长。
    autoOpenedAssistantPptxKeysRef.current.clear();
  }, [sessionId, snapshot?.logEpoch, workspaceKey]);
  const composerTextInsertRequest = useZCodeSessionStore(
    (store) => store.getWorkspaceState(workspacePath, workspaceIdentity).composerTextInsertRequest,
  );
  const timelineBottomRequest = useZCodeSessionStore(
    (store) => store.getWorkspaceState(workspacePath, workspaceIdentity).timelineBottomRequest,
  );
  const draftRuntimeInvalidationVersion = useZCodeSessionStore(
    (store) =>
      store.getWorkspaceState(workspacePath, workspaceIdentity).draftRuntimeInvalidationVersion,
  );
  const handleExternalTextInsertApplied = useCallback(
    (requestId: number) => {
      useZCodeSessionStore
        .getState()
        .clearComposerTextInsertRequest(workspacePath, requestId, workspaceIdentity);
    },
    [workspaceIdentity, workspacePath],
  );
  const composerBindingRef = useRef({ sessionId, workspaceKey });
  composerBindingRef.current = { sessionId, workspaceKey };
  const configCommandBarrier = useMemo(() => createConfigCommandBarrier(), []);
  // 软审核不是阻塞交互，不能隐藏 Composer 或禁用选区引用。
  const blockingInteractionId =
    snapshot?.pendingInteractions.find(
      (interaction) => interaction.payload.kind !== "workspaceHookReview",
    )?.interactionId ?? null;
  const selectionSideChatKey = sessionId
    ? buildSelectionSideChatKey(workspaceKey, sessionId)
    : null;
  const selectionSideActionBlocked = useSyncExternalStore(
    subscribeSelectionSideChatRuntime,
    () =>
      activeSelectionSideChatSessionId
        ? isSelectionSideChatBlocked(activeSelectionSideChatSessionId)
        : false,
    () => false,
  );
  const timelineScrollMemoryKey = buildChatSessionScrollMemoryKey({
    workspacePath,
    workspaceIdentity,
    paneId,
    sessionId,
    taskId: null,
  });

  const {
    agentStartupAllowed: draftAgentStartupAllowed,
    error: draftModelReadinessError,
    dismissError: dismissDraftModelReadinessError,
    ensureReadyForSend: ensureDraftModelReadyForSend,
    markProviderNotReady: markDraftProviderNotReady,
  } = useDraftModelReadinessGate({
    workspacePath,
    workspaceIdentity,
    provider,
    sessionId,
    modelSelectionService,
  });

  // Composer 保存下一次 Submission 的 renderer intent；prewarm session 仅承载草稿预热。
  const {
    composerDraft,
    modelSelectionRead,
    draftConfig,
    draftConfigRef,
    resolveInitialDraftConfig,
    handleDraftSelectModel,
    handleDraftSelectModelGroup,
    handleDraftSelectThought,
    handleDraftSwitchMode,
    promoteComposerDraft,
    captureAcceptedModelSelection,
    replaceComposerDraft,
    updateComposerContent,
    setCommandBindingPaint,
    clearCommandBinding,
    composerDraftRef,
    retryWorkspaceCatalogHydration,
  } = useDraftConfigControl({
    workspacePath,
    workspaceIdentity,
    provider,
    sessionId,
    sessionConfig: snapshot?.sessionId === sessionId ? snapshot.config : null,
    agentStartupAllowed: draftAgentStartupAllowed,
    modelSelectionService,
    language: locale,
    // 草稿目录水合命中 provider_not_ready 时上报 readiness 门禁（无可用模型横幅的唯一 owner）。
    markProviderNotReady: markDraftProviderNotReady,
  });
  const modelSelectionView =
    modelSelectionRead.state.status === "ready" ? modelSelectionRead.state.view : null;
  // 工作区“最后展示的模型意图”（docs/specs/composer-displayed-model.md）：只有前台主
  // Composer 真正展示具体可用模型或模型组意图时才写。focused / telemetryVisible 是既有
  // 前台信号；后台 pane、隐藏 tab 的普通重渲染与目录/会话更新不得抢写。
  const displayedModelProviderId = draftConfig.modelSelection?.providerId ?? "";
  const displayedModelId = draftConfig.modelSelection?.modelId ?? "";
  const displayedModelReasoningLevel = draftConfig.modelSelection?.options?.reasoningLevel ?? "";
  const displayedModelGroupId = draftConfig.modelGroupIntent?.groupId ?? "";
  const displayedModelGroupName = draftConfig.modelGroupIntent?.groupNameSnapshot ?? "";
  useEffect(() => {
    const displayed = resolveForegroundDisplayedModel({
      foreground: { focused, visible: telemetryVisible, readOnly, selectionSideChat },
      displayProvider: provider ?? ZCODE_AGENT_PROVIDER,
      view: modelSelectionView,
      selection:
        displayedModelProviderId && displayedModelId
          ? {
              providerId: displayedModelProviderId,
              modelId: displayedModelId,
              ...(displayedModelReasoningLevel
                ? { options: { reasoningLevel: displayedModelReasoningLevel } }
                : {}),
            }
          : null,
      groupIntent: displayedModelGroupId
        ? { groupId: displayedModelGroupId, groupNameSnapshot: displayedModelGroupName }
        : null,
    });
    if (!displayed) return;
    recordComposerDisplayedModel(workspacePath, displayed, workspaceIdentity);
  }, [
    displayedModelGroupId,
    displayedModelGroupName,
    displayedModelId,
    displayedModelProviderId,
    displayedModelReasoningLevel,
    focused,
    modelSelectionView,
    provider,
    readOnly,
    selectionSideChat,
    telemetryVisible,
    workspaceIdentity,
    workspacePath,
  ]);
  const draftModelSelectionRevisionRef = useRef<number | null>(null);
  useEffect(() => {
    if (sessionId !== null) {
      draftModelSelectionRevisionRef.current = null;
      return;
    }
    const revision = modelSelectionView?.revision ?? null;
    const previousRevision = draftModelSelectionRevisionRef.current;
    draftModelSelectionRevisionRef.current = revision;
    if (
      revision === null ||
      previousRevision === null ||
      revision === previousRevision ||
      (draftConfigRef.current.provider && draftConfigRef.current.model)
    ) {
      return;
    }
    // Bug 原因：冷启动时普通 Provider 会先让草稿预热，Account Overlay 随后才进入
    // Selection View。旧预热会话冻结了早期 fallback，即使最新 View 已包含当前账号连接，
    // Renderer 也会永久停在旧模型。未发送且无显式选择的草稿不是执行事实；View 更新时
    // 回收并按最新选择事实重建，已显式选择和正式会话仍保持冻结。
    useZCodeSessionStore.getState().invalidateDraftRuntime(workspacePath, workspaceIdentity);
  }, [draftConfigRef, modelSelectionView?.revision, sessionId, workspaceIdentity, workspacePath]);
  const recommendStartPlan = useStartPlanRecommendation(modelSelectionView);
  const createSubmissionFromComposer = useCallback(
    () => createComposerSubmissionConfig(draftConfigRef.current, modelSelectionView),
    [draftConfigRef, modelSelectionView],
  );
  // 命令绑定着色（docs/specs/command-model-binding.md）：芯片进入输入框那一刻把草稿
  // 切到绑定默认并快照进入前的选择与模式，删除芯片时复原。绑定模型在当前目录不可用
  // 时只提示，不替换用户已有的选择——命令照常可用当前模型发送。模式绑定无可用性门禁。
  const handleCommandMentionChange = useCallback(
    (commandName: string | null) => {
      const decision = resolveCommandMentionPaint({
        commandName,
        slashCommands,
        draft: composerDraftRef.current,
        modelSelectionView,
      });
      if (decision.kind === "unavailable") {
        toast(intl.formatMessage({ id: "chat.commandBinding.modelUnavailable" }));
        return;
      }
      if (decision.kind === "none") return;
      setCommandBindingPaint(
        decision.kind === "paint" ? decision.paint : undefined,
        decision.selection,
        decision.mode,
        decision.groupIntent,
      );
    },
    [composerDraftRef, intl, modelSelectionView, setCommandBindingPaint, slashCommands],
  );
  const composerSubmissionReady = useMemo(
    () => createComposerSubmissionConfig(draftConfig, modelSelectionView) !== null,
    [draftConfig, modelSelectionView],
  );
  const openSettingsTab = useOptionalTabStore((state) => state.openSettingsTab);
  const promoteGroupedDraftTask = useZCodeSessionStore((state) => state.promoteGroupedDraftTask);
  // 首发 commandId 在 accepted 时已存在，也是 completion 的 message_id；不必等回复完成。
  const reportDraftCreated = useCallback(
    (createdSessionId: string, source: SessionCreateSource, messageId: string) => {
      void reportSessionCreate(platform, {
        sessionId: createdSessionId,
        messageId,
        workspacePath,
        workspaceIdentity,
        remoteSessionId,
        source,
        clientKind: isDesktop ? "desktop" : "web",
      });
    },
    [platform, workspacePath, workspaceIdentity, remoteSessionId, isDesktop],
  );
  const handleDraftSessionCreated = useCallback(
    (
      createdSessionId: string,
      groupedDraftTask: GroupedDraftTaskState | null | undefined,
      createSource?: SessionCreateSource,
      messageId?: string,
    ) => {
      if (messageId) {
        reportDraftCreated(
          createdSessionId,
          createSource ?? (groupedDraftTask ? "group" : "session"),
          messageId,
        );
      }
      // Bug 根因：Session 打开埋点只衡量已有 Session，但草稿首发过去会把新建/预热提升的
      // sessionId 直接交给同一 hook。预热 lease 还保留草稿期的 startedAt 与空 snapshot timing，
      // 因而把数小时闲置时间误记为 total/react。创建边界先标记本 pane 的首次绑定；离开后
      // 再次显式打开同一 Session 时标记会清除，恢复正常的已有 Session 打开测量。
      newlyCreatedSessionIdRef.current = createdSessionId;
      promoteComposerDraft(createdSessionId);
      // 只有 draft create/promote 的 accepted 边界能继承 grouped placement。
      // fork 和普通任务导航仍复用 onSessionCreated，但不会污染已有 task 的分组排序。
      if (groupedDraftTask) {
        promoteGroupedDraftTask(
          workspacePath,
          createdSessionId,
          groupedDraftTask,
          workspaceIdentity,
        );
        logger.debug("[v4-pane] grouped draft 已显式提升", {
          createdSessionId,
          draftId: groupedDraftTask.draftId,
        });
      }
      onSessionCreated?.(createdSessionId);
    },
    [
      reportDraftCreated,
      onSessionCreated,
      promoteComposerDraft,
      promoteGroupedDraftTask,
      workspaceIdentity,
      workspacePath,
    ],
  );
  const { settings: sharedSettings } = useSettings();
  // 会话产物占用提示由设置页的总开关控制；缺省视为开启。
  const sessionStorageWarningEnabled = isSessionStorageWarningEnabled(sharedSettings);
  const readPlanIdentitySnapshot = usePlanIdentitySnapshot(
    sharedSettings?.providerFamilyDomain,
    sharedSettings?.providerFamilyDomain
      ? sharedSettings.providerFamilyConnectionSelections?.[sharedSettings.providerFamilyDomain]
      : undefined,
    baseWorkspaceServices.usageStatsService,
  );
  const appFollowupMode = resolveAppFollowupMode(sharedSettings);
  const assistantSectionReadingEnabled =
    sharedSettings?.assistantSectionReadingEnabled === true && !readOnly;
  const snapshotSessionId = snapshot?.sessionId ?? null;
  const snapshotFollowupMode = snapshot?.config.followupMode ?? null;
  const snapshotRevision = snapshot?.revision ?? null;

  // 注入模式对齐 PermissionDialog：theme/codePreviewSettings 在宿主取 store，
  // 经稳定引用的 rowContext 下发给 memo 行组件（MessageResponse/ToolCallBlocks）。
  const theme = useZCodeStoreWithDefault((state) => state.theme, "system");
  const codePreviewSettings = useZCodeStoreWithDefault(
    (state) => state.codePreviewSettings,
    DEFAULT_CODE_PREVIEW_SETTINGS,
  );
  // Tier 1 fork 跳转：点 child 会话的 forkNotice → 把当前 pane 原地切到父会话，复用 fork
  // 落地同款 onSessionCreated（primary→setActiveTaskId、分屏→bindPaneSession）。rowId 预留
  // Tier 2 精确滚动——当前 forkNotice.parentRowId 恒为 0 占位，此处忽略。
  const handleNavigateToRow = useCallback(
    (targetSessionId: string, _rowId: number) => {
      if (!targetSessionId || targetSessionId === sessionId) {
        return;
      }
      onSessionCreated?.(targetSessionId);
    },
    [onSessionCreated, sessionId],
  );
  const dispatchCommand = useCallback(
    async (
      type: CommandType,
      payload: Record<string, unknown>,
      targetSessionId: string | null,
      baseRevision?: number,
      baseLogEpoch?: string,
      telemetrySeed?: ConversationPromptTelemetrySeed,
      onEnvelopeCreated?: (envelope: CommandEnvelope) => void,
      sessionCreateSource?: SessionCreateSource,
    ): Promise<CommandAck> => {
      if (!serviceConnection.rpcReady) {
        const error = new Error("fault.connection.closed");
        error.name = "ConnectionClosed";
        throw markCommandNotSent(error);
      }
      const submission = submissionConfigFromCommand(type, payload);
      const acceptRecent = submission
        ? captureComposerRecentSubmission(workspacePath, submission, workspaceIdentity)
        : undefined;
      const acceptSelection =
        submission &&
        submission.modelSelection &&
        (sessionId === null || targetSessionId === sessionId)
          ? captureAcceptedModelSelection(submission.modelSelection)
          : undefined;
      const envelope = createCommandEnvelope({
        type,
        sessionId: targetSessionId,
        payload: payload as never,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        ...(baseLogEpoch ? { baseLogEpoch } : {}),
      });
      onEnvelopeCreated?.(envelope);
      // 必须早于第一次上行：transport error/renderer refresh 后仍有可查询线索。
      const groupedDraftTask =
        type === "createSession"
          ? useZCodeSessionStore.getState().getWorkspaceState(workspacePath, workspaceIdentity)
              .groupedDraftTask
          : null;
      pendingCommandRegistry.record(
        envelope,
        type === "createSession"
          ? {
              workspace: {
                workspacePath,
                ...(workspaceIdentity ? { workspaceIdentity } : {}),
              },
              ...(groupedDraftTask ? { groupedDraftTask } : {}),
              sessionCreateSource:
                sessionCreateSource ??
                useZCodeSessionStore.getState().getWorkspaceState(workspacePath, workspaceIdentity)
                  .draftCreateSource,
            }
          : undefined,
      );
      if (lease?.store && type !== "createSession") {
        lease.store.markCommandPending({
          commandId: envelope.commandId,
          type: envelope.type,
          issuedAt: envelope.issuedAt,
        });
      }
      let ack: CommandAck;
      try {
        if (telemetrySeed?.localTtft && !workspaceIdentity?.trim()) {
          envelope.ttft = getLocalTtftObserver()?.dispatch(
            telemetrySeed.localTtft,
            workspacePath,
            envelope.commandId,
            targetSessionId,
          );
        }
        ack = await sendCommand(envelope);
        if (telemetrySeed?.localTtft && ack.reasonCode === "guard.heldQueueConfirmationStale")
          getLocalTtftObserver()?.confirmationRetry(telemetrySeed.localTtft);
        else if (telemetrySeed?.localTtft)
          getLocalTtftObserver()?.ack(telemetrySeed.localTtft, ack.status, ack.ttftExcluded);
      } catch (error) {
        const connectionClosed = isConnectionClosedError(error);
        const definitelyUnsent = isDefinitelyUnsentCommandError(error);
        if (definitelyUnsent) {
          pendingCommandRegistry.settle(envelope.sessionId, envelope.commandId);
        } else if (connectionClosed) {
          pendingCommandRegistry.markTransportInterrupted(envelope.sessionId, envelope.commandId);
        }
        if (telemetrySeed?.localTtft)
          getLocalTtftObserver()?.exclude(telemetrySeed.localTtft, "failed");
        if (lease?.store) {
          lease.store.settleCommand(envelope.commandId);
        }
        if (isProviderNotReadyError(error)) {
          // provider_not_ready 在 Host getClient 前确定性拒绝，CLI 不可能已经
          // admission。若继续保留 renderer 恢复账本，重连 query 必然得到 unknown；即使
          // unknown 现已静默清账，也不应为确定性拒绝留下无效的恢复记录。
          pendingCommandRegistry.settle(envelope.sessionId, envelope.commandId);
        }
        recordV4CommandAck({
          type,
          status: "transport-error",
          reasonCode: String(error),
          at: Date.now(),
        });
        // 发送漏斗落定：telemetrySeed 只有真实用户发送才携带，两步式 createSession
        // 与后台任务无 seed，天然不会伪造 send_result。
        if (telemetrySeed) {
          conversationTelemetry?.settleSendResult({
            seed: telemetrySeed,
            sessionId: targetSessionId,
            commandId: envelope.commandId,
            status: "fail",
            reasonCode: isProviderNotReadyError(error) ? "provider_not_ready" : "transport_error",
          });
        }
        // 未上送的错误同样带 ConnectionClosed 身份，文案必须先让位于 not-sent 判定，
        // 否则「确定没发出去」会被说成「结果未知」。
        const outcomeError = toCommandTransportOutcomeError(error, (outcome) =>
          intl.formatMessage({
            id:
              outcome === "outcomeUnknown"
                ? "chat.error.connectionOutcomeUnknown"
                : "chat.error.connectionNotSent",
          }),
        );
        if (outcomeError) throw outcomeError;
        throw error;
      }
      pendingCommandRegistry.applyAck(envelope, ack);
      if (ack.status === "accepted") {
        acceptSelection?.();
        acceptRecent?.();
      }
      if (
        lease?.store &&
        type === "sendText" &&
        (ack.status === "accepted" || ack.status === "duplicate")
      ) {
        // ACK 只代表 CLI admission；若自己的 conversation topic 随后静默，store watchdog
        // 会在宽限期后复用同一 owned subscription 恢复权威 row/queue，不重放 command。
        lease.store.expectAcceptedInputProjection(envelope.commandId);
      }
      if (ack.status === "accepted" && telemetrySeed) {
        const acceptedSessionId =
          ack.result?.type === "createSelectionSideSession"
            ? ack.result.sessionId
            : (targetSessionId ??
              (ack.result?.type === "createSession" ? ack.result.sessionId : null));
        if (acceptedSessionId) {
          conversationTelemetry?.acceptPromptSeed({
            ...telemetrySeed,
            sessionId: acceptedSessionId,
            sourceCommandId: envelope.commandId,
            memoryEnabled: ack.memoryEnabled,
          });
        }
      }
      if (telemetrySeed) {
        // 队列二次确认的 ACK 返回 null（非终态），落定会让 first-wins 吃掉真实结果。
        const outcome = resolveSendAckSettlement(ack);
        if (outcome) {
          const settledSessionId =
            ack.result?.type === "createSelectionSideSession"
              ? ack.result.sessionId
              : (targetSessionId ??
                (ack.result?.type === "createSession" ? ack.result.sessionId : null));
          if (outcome.kind === "awaitRender") {
            // ACK 只代表 Host 收下了命令，用户气泡此刻还没画出来；
            // 等投影回流出 userInput row（或 30s 超时）再落定端到端耗时。
            conversationTelemetry?.awaitSendRender({
              seed: telemetrySeed,
              sessionId: settledSessionId,
              commandId: envelope.commandId,
              ackStatus: outcome.ackStatus,
            });
          } else {
            conversationTelemetry?.settleSendResult({
              seed: telemetrySeed,
              sessionId: settledSessionId,
              commandId: envelope.commandId,
              status: outcome.status,
              ackStatus: outcome.ackStatus,
              reasonCode: outcome.reasonCode,
            });
          }
        }
      }
      // 生产构建 renderer 日志关闭，ack 摘要写入有界调试缓冲供 e2e/现场 probe。
      recordV4CommandAck({
        type,
        status: ack.status,
        ...(ack.reasonCode ? { reasonCode: ack.reasonCode } : {}),
        revisionAtDecision: ack.revisionAtDecision,
        at: Date.now(),
      });
      if (shouldResyncForStaleAuthority(ack)) {
        // epoch/entity authority 已变化时只清 optimistic overlay 仍会继续拿旧
        // target 发命令；统一 same-sub recovery 后才能基于同代 rowId/entityId 再裁决。
        lease?.store?.recoverFromStaleAuthority();
      }
      // stop 的终态不保证带 commandId；回执即移除本地占位，运行状态只认会话投影。
      if (
        lease?.store &&
        type !== "createSession" &&
        (type === "stop" || (ack.status !== "accepted" && ack.status !== "duplicate"))
      ) {
        lease.store.settleCommand(envelope.commandId);
      }
      return ack;
    },
    [
      captureAcceptedModelSelection,
      conversationTelemetry,
      intl,
      lease,
      provider,
      sendCommand,
      serviceConnection.rpcReady,
      sessionId,

      workspaceIdentity,
      workspacePath,
    ],
  );

  const handleFetchFileChanges = useCallback(
    (target: ConversationRowTarget, options: ConversationFileChangesRequestOptions) => {
      const current = snapshotRef.current;
      if (!sessionId || !current) {
        return Promise.resolve({
          files: 0,
          additions: 0,
          deletions: 0,
          items: [],
        });
      }
      const cacheKey = JSON.stringify([
        options.cachePolicy,
        sessionId,
        current.logEpoch,
        // rewind 会在同一 logEpoch、row/entity 下把 active 切为 reverted；
        // 终态缓存必须带上这个语义版本，不能继续复用撤销前的完整 diff。
        options.cachePolicy === "in-flight"
          ? current.revision
          : (options.fileChangesState ?? "unknown"),
        target.rowId,
        target.entityId,
      ]);
      const cachedRequest = fileChangesRequestCache.get(cacheKey);
      if (cachedRequest) {
        fileChangesRequestCache.delete(cacheKey);
        fileChangesRequestCache.set(cacheKey, cachedRequest);
        return cachedRequest;
      }

      // 虚拟行卸载会丢失行内 state，复挂载后预览卡片会重复拉取包含完整
      // patch 的 fileChanges；缓存必须放在 SessionPane，才能与文件变更面板共享同一请求。
      let request: Promise<V4ConversationFileChangesResult>;
      request = fileChanges({
        sessionId,
        target,
        baseRevision: current.revision,
        baseLogEpoch: current.logEpoch,
      }).then(
        (result) => {
          // 运行中成功结果仍可能只是当前 revision 的局部 diff；只共享
          // in-flight Promise，settled 后删除，避免最终卡片复用早期结果。
          if (
            options.cachePolicy === "in-flight" &&
            fileChangesRequestCache.get(cacheKey) === request
          ) {
            fileChangesRequestCache.delete(cacheKey);
          }
          return result;
        },
        (error: unknown) => {
          // 失败不能污染后续重试；仅删除当前 Promise，避免旧请求误删同 key 的新请求。
          if (fileChangesRequestCache.get(cacheKey) === request) {
            fileChangesRequestCache.delete(cacheKey);
          }
          if (shouldResyncForStaleAuthority(error)) {
            lease?.store?.recoverFromStaleAuthority();
          }
          throw error;
        },
      );
      fileChangesRequestCache.set(cacheKey, request);
      while (fileChangesRequestCache.size > MAX_CONVERSATION_FILE_CHANGES_CACHE_ENTRIES) {
        const oldestKey = fileChangesRequestCache.keys().next().value;
        if (oldestKey === undefined) break;
        fileChangesRequestCache.delete(oldestKey);
      }
      return request;
    },
    [fileChanges, fileChangesRequestCache, lease, sessionId],
  );

  const handlePreviewFileRewind = useCallback(
    (target: ConversationRowTarget) => {
      const current = snapshotRef.current;
      if (!sessionId || !current) {
        return Promise.resolve({
          canApply: false,
          safeFiles: [],
          unsafeFiles: [],
          ignoredFiles: [],
        });
      }
      return fileRewindPreview({
        sessionId,
        target,
        baseRevision: current.revision,
        baseLogEpoch: current.logEpoch,
      }).catch((error: unknown) => {
        if (shouldResyncForStaleAuthority(error)) {
          lease?.store?.recoverFromStaleAuthority();
        }
        throw error;
      });
    },
    [fileRewindPreview, lease, sessionId],
  );

  const handleApplyFileRewind = useCallback(
    (target: ConversationRowTarget) => {
      const current = snapshotRef.current;
      if (!sessionId || !current) {
        throw new Error("Cannot apply file rewind without an active session revision");
      }
      return dispatchCommand(
        "applyFileRewind",
        { target },
        sessionId,
        current.revision,
        current.logEpoch,
      );
    },
    [dispatchCommand, sessionId],
  );

  const handleOpenSubagentSession = useCallback(
    (request: OpenSubagentSideTabRequest) => {
      onOpenSubagentSession?.({
        ...request,
        rootSessionId: request.rootSessionId ?? rootSessionId ?? request.parentSessionId,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenSubagentSession, remoteSessionId, rootSessionId, workspaceIdentity, workspacePath],
  );
  const handleOpenSubagentDirectory = useCallback(
    (request: import("@/lib/workspaceSidePane.js").OpenSubagentDirectorySideTabRequest) => {
      onOpenSubagentDirectory?.({
        ...request,
        rootSessionId: request.rootSessionId ?? rootSessionId ?? request.parentSessionId,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenSubagentDirectory, remoteSessionId, rootSessionId, workspaceIdentity, workspacePath],
  );
  const handleOpenPlanDetail = useCallback(
    (request: OpenPlanDetailSideTabRequest) => {
      onOpenPlanDetail?.({
        ...request,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenPlanDetail, remoteSessionId, workspaceIdentity, workspacePath],
  );
  // TaskOutput 卡片 → 后台任务输出预览。与状态面板那条通道共用同一个 shell 回调，
  // 这里只负责把 workspace / 会话身份补齐：卡片交来的 workId 就是它的 task_id。
  const handleOpenBackgroundBashForRows = useCallback(
    (request: OpenBackgroundBashSideTabRequest) => {
      onOpenBackgroundBash?.({
        ...request,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
        rootSessionId: request.rootSessionId ?? rootSessionId ?? request.sessionId,
      });
    },
    [onOpenBackgroundBash, remoteSessionId, rootSessionId, workspaceIdentity, workspacePath],
  );
  // 状态面板「沙盒」分区 → 控制台只读 tab。身份补齐与 bash 通道同形；
  // 面板只给会话级意图（无 workId），一会话一 tab。
  const handleOpenSandboxConsoleForPanel = useCallback(
    (request: OpenSandboxConsoleSideTabRequest) => {
      onOpenSandboxConsole?.({
        ...request,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
        rootSessionId: request.rootSessionId ?? rootSessionId ?? request.sessionId,
      });
    },
    [onOpenSandboxConsole, remoteSessionId, rootSessionId, workspaceIdentity, workspacePath],
  );
  const handleOpenPlanDirectory = useCallback(
    (request: OpenScopedPlanDirectorySideTabRequest) => {
      onOpenPlanDirectory?.({
        ...request,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenPlanDirectory, remoteSessionId, workspaceIdentity, workspacePath],
  );

  const handleOpenPlanDirectoryForPanel = useCallback(
    (request: OpenPlanDirectorySideTabRequest) => {
      handleOpenPlanDirectory({
        ...request,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [handleOpenPlanDirectory, remoteSessionId, workspaceIdentity, workspacePath],
  );

  const handleOpenPlanDirectoryFromTool = useCallback(() => {
    if (!sessionId) return;
    handleOpenPlanDirectoryForPanel({ parentSessionId: sessionId });
  }, [handleOpenPlanDirectoryForPanel, sessionId]);

  // 与 plan-detail 完全同构：卡片只发意图（runId + toolCallId + 展示名），
  // 会话与 workspace 身份一律由宿主（这里）补齐，卡片不感知 scope。
  const handleOpenWorkflowRun = useCallback(
    (request: OpenWorkflowRunSideTabRequest) => {
      onOpenWorkflowRun?.({
        ...request,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenWorkflowRun, remoteSessionId, workspaceIdentity, workspacePath],
  );
  // 药丸 → 子代理 transcript：与 plan-detail / workflow-run 同构，卡片只交出实例身份，scope 在这里补。
  const handleOpenWorkflowActorSession = useCallback(
    (request: OpenWorkflowActorSessionSideTabRequest) => {
      onOpenWorkflowActorSession?.({
        ...request,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenWorkflowActorSession, remoteSessionId, workspaceIdentity, workspacePath],
  );
  // 脚本药丸同构：卡片交出 run + 发起行 + 阶段，scope 在这里补。
  const handleOpenWorkflowWorkspace = useCallback(
    (request: OpenWorkflowWorkspaceSideTabRequest) => {
      onOpenWorkflowWorkspace?.({
        ...request,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenWorkflowWorkspace, remoteSessionId, workspaceIdentity, workspacePath],
  );
  // 产物 chip 与 run 详情同构：卡片/通知行只发意图，scope 由这里补齐。
  const handleOpenWorkflowArtifact = useCallback(
    (request: OpenWorkflowArtifactSideTabRequest) => {
      onOpenWorkflowArtifact?.({
        ...request,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenWorkflowArtifact, remoteSessionId, workspaceIdentity, workspacePath],
  );
  // 工具卡 → workflow run 的关联表。权威来源是 workflowRuns 投影里每条 run 的 toolCallId
  // （schema 注释就写着它是「工具卡 → 详情页的关联键」）；工具行自己的 output 在 v4 下
  // 只剩 formatCreateWorkflowModelContent 挑出的那句散文，结构化字段拿不到。
  //
  // 值不只是 runId：run 态的卡片本身要渲染状态词与步数，所以联接一次就把摘要算完
  // （计数规则见 buildWorkflowRunByToolCallId，它的单测穷举 settled / observed 语义）。
  // 重启后投影不再为空：CLI 冷物化把 journal 回放进同一个 reducer，
  // 卡片 join 只读投影，不再合并发现查询。发现查询在这里只剩一个用途——
  //
  // `limit` 与 `refreshKey` 服务的是任务列表那条「已结束的工作流 · N」页脚行：
  // - 深度取 run 目录页的同一个常量，否则页脚行的计数与页面上的行会是两套口径；
  // - 触发器取**同一个派生函数**（run 数 + 已结算数），所以页脚行与它开出来的目录页新鲜度一致；
  //   接投影的 `revision` 则会把一次分页读变成一条跟着节点事件走的流。
  const workflowRunJournalSummaries = useWorkflowRunJournalSummaries({
    sessionId,
    // Bug 根因（2026-08-24 实测）：嵌套只读 transcript（dwf actor / subagent）也是 SessionPane，
    // 无差别发这条查询等于拿子会话 id 去问一条按**父会话**建键的 journal；CLI 的冷会话前置
    // 随即为正在运行的 detached actor 会话物化第二个 runtime（幽灵），双写事件日志，
    // 直播冻结在「已工作 xx 秒」。只读 pane 也不消费 join 回退与任务列表页脚，直接关掉。
    enabled: !readOnly,
    live: state.status === "live",
    limit: WORKFLOW_RUN_DIRECTORY_LIMIT,
    refreshKey: workflowRunDirectoryRefreshKey(snapshot?.workflowRuns?.runs),
  });
  const endedWorkflowRunCount = useMemo(
    () => countEndedWorkflowRuns(workflowRunJournalSummaries),
    [workflowRunJournalSummaries],
  );
  const workflowRunByToolCallId = useMemo(
    () => buildWorkflowRunByToolCallId(snapshot?.workflowRuns?.runs),
    [snapshot?.workflowRuns],
  );
  // runId 键的同源表：ResumeWorkflowRun 工具行的联接入口（display 带 runId，投影的
  // toolCallId 跨 resume 沿用原始 CreateWorkflow 行，resume 行按 toolCallId 查不到）。
  const workflowRunByRunId = useMemo(
    () => buildWorkflowRunByRunId(snapshot?.workflowRuns?.runs),
    [snapshot?.workflowRuns],
  );
  // 发起 toolCallId → 静态图：图是 run 的属性，
  // 三种来源的轮尾 run 卡都到这一张表取图。行窗口一遍建成，随窗口重建。
  const workflowGraphByToolCallId = useMemo(
    () => buildWorkflowGraphByToolCallId(snapshot?.rows.window),
    [snapshot?.rows.window],
  );
  // 工作流工具行 → 草稿位置：稿号与
  // 「后面还有更新的一稿」都只能从行序读出，行窗口一遍建成，随窗口重建。
  const workflowDraftByToolCallId = useMemo(
    () => buildWorkflowDraftByToolCallId(snapshot?.rows.window),
    [snapshot?.rows.window],
  );
  // Workflow 通知 manifest 的升级条目 Waiting→Answered 联查表（runId → 停驻 qid 集合）。
  const workflowRunPendingQuestionsByRunId = useMemo(
    () => buildWorkflowRunPendingQuestionsByRunId(snapshot?.workflowRuns?.runs),
    [snapshot?.workflowRuns],
  );
  // 详情页入口（面板 Workflows 分区的行）。行只把「打开哪个 run」交出来（runId + toolCallId），
  // 会话与 workspace 身份照旧由这里补齐——与工具卡走的是同一个 handler，不存在第二条打开路径。
  const handleOpenWorkflowRunFromPanel = useCallback(
    (target: ConversationStatusPanelWorkflowRunTarget) => {
      if (!sessionId) return;
      handleOpenWorkflowRun({ ...target, parentSessionId: sessionId });
    },
    [handleOpenWorkflowRun, sessionId],
  );
  // run 目录页的入口（同一条页脚行）。同样只补 scope，不在这里多造一条打开路径。
  const handleOpenWorkflowRunDirectoryFromPanel = useCallback(
    (request: OpenWorkflowRunDirectorySideTabRequest) => {
      onOpenWorkflowRunDirectory?.({
        ...request,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenWorkflowRunDirectory, remoteSessionId, workspaceIdentity, workspacePath],
  );
  const handleAddSelectionToCurrentTask = useCallback(
    (reference: ConversationSelectionReference) => {
      if (!sessionId) return;
      dispatchConversationSelectionAdd({
        targetSessionId: sessionId,
        workspaceKey,
        reference,
      });
    },
    [sessionId, workspaceKey],
  );
  const handleOpenSelectionSideConversation = useCallback(
    async (reference?: ConversationSelectionReference, forceNew = false) => {
      if (!sessionId || !selectionSideChatKey || !onOpenSelectionSideChat) return;
      try {
        let targetChildSessionId = reference && !forceNew ? activeSelectionSideChatSessionId : null;
        let replacesChildSessionId: string | undefined;
        if (targetChildSessionId) {
          try {
            await zcodeSessionService.readSession({
              workspacePath,
              ...(workspaceIdentity ? { workspaceIdentity } : {}),
              sessionId: targetChildSessionId,
              messageLimit: 1,
            });
          } catch (error) {
            if (!String(error).includes("sessionNotFound")) throw error;
            // 多开后 tab id 包含 child，旧单例实现依靠新 child 覆盖同一个父 tab
            // 来移除失效项已不成立。这里显式携带 replacesChildSessionId，让宿主原子删旧开新。
            replacesChildSessionId = targetChildSessionId;
            clearSelectionSideChat(targetChildSessionId);
            clearConversationSelectionReferenceScope(targetChildSessionId, workspaceKey);
            targetChildSessionId = null;
          }
        }

        if (targetChildSessionId) {
          onOpenSelectionSideChat({
            workspacePath,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
            ...(remoteSessionId ? { remoteSessionId } : {}),
            parentSessionId: sessionId,
            childSessionId: targetChildSessionId,
          });
          if (reference) {
            dispatchConversationSelectionAdd({
              targetSessionId: targetChildSessionId,
              workspaceKey,
              reference,
            });
          }
          return;
        }

        const childSessionId = await createSelectionSideChat(selectionSideChatKey, async () => {
          // side chat 是新建会话：语言按「创建时快照」携带当前界面语言。
          const ack = await dispatchCommand(
            "createSelectionSideSession",
            { language: locale },
            sessionId,
          );
          if (
            (ack.status !== "accepted" && ack.status !== "duplicate") ||
            ack.result?.type !== "createSelectionSideSession"
          ) {
            throw new Error(ack.reasonCode ?? "createSelectionSideSession 被拒绝");
          }
          return ack.result.sessionId;
        });
        onOpenSelectionSideChat({
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...(remoteSessionId ? { remoteSessionId } : {}),
          parentSessionId: sessionId,
          childSessionId,
          ...(replacesChildSessionId ? { replacesChildSessionId } : {}),
        });
        if (reference) {
          dispatchConversationSelectionAdd({
            targetSessionId: childSessionId,
            workspaceKey,
            reference,
          });
        }
      } catch (error) {
        logger.warn("[v4-pane] 创建框选副屏会话失败", {
          error: error instanceof Error ? error.message : String(error),
          parentSessionId: sessionId,
          workspaceKey,
        });
      }
    },
    [
      activeSelectionSideChatSessionId,
      dispatchCommand,
      locale,
      onOpenSelectionSideChat,
      remoteSessionId,
      selectionSideChatKey,
      sessionId,
      workspaceIdentity,
      workspaceKey,
      workspacePath,
      zcodeSessionService,
    ],
  );

  const handleOpenSelectionSideConversationWithPrompt = useCallback(
    async (text: string, telemetrySeed?: ConversationPromptTelemetrySeed): Promise<boolean> => {
      if (!sessionId || !selectionSideChatKey || !onOpenSelectionSideChat) {
        throw new Error("selection side chat is unavailable");
      }
      const inherited = resolveSelectionSideInheritedModel(
        snapshotRef.current?.config,
        modelSelectionView,
      );
      const chosen = inherited ? await recommendStartPlan(inherited) : undefined;
      if (chosen === null) return false;
      const modelSelection = chosen && chosen !== inherited ? chosen : undefined;
      // 参数命令每次都是新 child；同一条文本在 ACK 未回时重试仍复用 pending，
      // 不同文本则不能与 bare `/side` 或另一条 prompt 合并。
      const pendingKey = `${selectionSideChatKey}\u0000prompt\u0000${text}`;
      const childSessionId = await createSelectionSideChat(pendingKey, async () => {
        const ack = await dispatchCommand(
          "createSelectionSideSession",
          {
            language: locale,
            firstInput: {
              text,
              ...(modelSelection ? { modelSelection } : {}),
            },
          },
          sessionId,
          undefined,
          undefined,
          telemetrySeed,
        );
        if (
          (ack.status !== "accepted" && ack.status !== "duplicate") ||
          ack.result?.type !== "createSelectionSideSession"
        ) {
          throw new Error(ack.reasonCode ?? "createSelectionSideSession 被拒绝");
        }
        return ack.result.sessionId;
      });
      onOpenSelectionSideChat({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
        parentSessionId: sessionId,
        childSessionId,
      });
      return true;
    },
    [
      dispatchCommand,
      locale,
      modelSelectionView,
      recommendStartPlan,
      onOpenSelectionSideChat,
      remoteSessionId,
      selectionSideChatKey,
      sessionId,
      workspaceIdentity,
      workspacePath,
    ],
  );

  useEffect(() => {
    if (
      !selectionSideChatKey ||
      !sessionId ||
      readOnly ||
      selectionSideChat ||
      !onOpenSelectionSideChat
    ) {
      return;
    }

    // Side Pane 固定入口没有会话 Provider；这里只注册主 pane 已有的命令编排能力。
    // 父会话即使处于 Permission/AskUser 等阻塞态也保持注册，直接入口仍可创建/激活副屏。
    return registerSelectionSideChatOpener(
      selectionSideChatKey,
      // 合并时曾丢弃 reference，导致 Markdown 入口只建空白副屏；复用现有引用路由。
      (reference) => handleOpenSelectionSideConversation(reference, !reference),
      focused,
      Boolean(blockingInteractionId) || selectionSideActionBlocked,
    );
  }, [
    blockingInteractionId,
    selectionSideActionBlocked,
    focused,
    handleOpenSelectionSideConversation,
    onOpenSelectionSideChat,
    readOnly,
    selectionSideChat,
    selectionSideChatKey,
    sessionId,
  ]);

  const cliSlashCommandNames = useMemo(
    () =>
      new Set(
        (slashCommands ?? []).map((command) =>
          normalizeSlashCommandValue(command.name).toLowerCase(),
        ),
      ),
    [slashCommands],
  );
  // 用户气泡裸 `/name` 白名单：CLI catalog 为权威；内建命令（goal/target/plan/compact）
  // 无目录、散落硬编码，做兜底并集——CLI catalog 降级时 goal 芯片不能整批消失。
  // store 切会话短暂清空为 `[]` 时返回 `undefined`（fail-open），避免 `/init` 芯片闪没。
  const knownCommandNames = useMemo<ReadonlySet<string> | undefined>(() => {
    if (!slashCommands) return undefined;
    return new Set([...cliSlashCommandNames, "goal", "target", "plan", "compact", "compress"]);
  }, [cliSlashCommandNames, slashCommands]);
  const availableSelectionSideSlashCommandNames = useMemo(
    () => ["side", "btw"].filter((name) => !cliSlashCommandNames.has(name)),
    [cliSlashCommandNames],
  );

  // `/side` App 层斜杠命令。命令目录仍以 CLI catalog 为权威，这里只在渲染层
  // 按门禁注入"选中即打开辅助对话"的本地命令；草稿态（无父 session 可挂 child）、
  // 辅助对话自身、只读与手机 viewport 均不提供。
  const appSlashCommands = useMemo<AppSlashCommand[] | undefined>(() => {
    if (
      !sessionId ||
      !onOpenSelectionSideChat ||
      !shouldOfferSideSlashCommand({
        isDraft: sessionId === null,
        selectionSideChat,
        readOnly,
        isMobileViewport: false,
      })
    ) {
      return undefined;
    }
    const openNewSelectionSideChat = () => {
      void handleOpenSelectionSideConversation(undefined, true);
    };
    // 关键词固定同时包含中英文别名，任一 locale 下输入 side / btw / 辅助 都能搜到。
    // `/btw` 是 `/side` 的等价别名，适配不同用户输入习惯，面板中各自独立展示。
    const sharedKeywords = ["side", "btw", "side chat", "auxiliary", "辅助对话", "辅助", "侧边"];
    const description = intl.formatMessage({
      id: "chat.slash.app.side.description",
    });
    return [
      {
        value: "side",
        description,
        keywords: sharedKeywords,
        run: openNewSelectionSideChat,
      },
      {
        value: "btw",
        description,
        keywords: sharedKeywords,
        run: openNewSelectionSideChat,
      },
    ].filter((command) => !cliSlashCommandNames.has(command.value));
  }, [
    cliSlashCommandNames,
    handleOpenSelectionSideConversation,
    intl,
    onOpenSelectionSideChat,
    readOnly,
    selectionSideChat,
    sessionId,
  ]);

  const chatLoadingBlockedByInteraction = hasChatLoadingBlockingInteraction(
    snapshot?.pendingInteractions ?? [],
  );
  // 底部转圈的运行态只由会话控制面给出：它回答的是「这个会话还在跑吗」，不是「窗口里
  // 有没有 turnHeader」。prewarming 与 running 同属「还在跑」。
  const sessionRunning =
    snapshot?.control.phase === "running" || snapshot?.control.phase === "prewarming";
  const chatLoadingBlockedByActiveWork = hasChatLoadingBlockingActiveWork(
    snapshot?.control.activeWorks ?? [],
  );
  // 子智能体详情的会话内容仍只读；文件撤销恢复的是 workspace，必须作为独立能力判断。
  const workspaceFileRewindEnabled = !readOnly || allowWorkspaceFileRewind;
  // cancelBackgroundWork：启动卡 / 后台任务卡的「取消」入口。定义在 rowContext memo 之前，
  // 供其绑定（onOpenWorkflowRun 同样在 memo 前定义）；只读模式下不下发（与 4213 处一致）。
  const handleCancelBackgroundWork = useCallback(
    (workId: string) => {
      if (!sessionId) return;
      void dispatchCommand("cancelBackgroundWork", { workId }, sessionId).then((ack) => {
        if (ack.status !== "accepted" && ack.status !== "noop") {
          logger.warn(
            `[v4-pane] cancelBackgroundWork 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`,
          );
        }
      });
    },
    [dispatchCommand, sessionId],
  );

  // Dynamic Workflow 用户设置投影：只读 store，
  // Root 在 Host policy 同步后发布。未就绪时 enabled 为 false，按未开启处理。
  const { enabled: dynamicWorkflowEnabled } = useDynamicWorkflowAvailability();

  // resumeWorkflowRun：工具卡页脚的 Resume。与详情页
  // 同一条 v4 命令，不携 baseRevision；`name` 喂恢复后完成通知的主题。
  const handleResumeWorkflowRun = useCallback(
    (workId: string, name?: string) => {
      if (!sessionId) return;
      void dispatchCommand(
        "resumeWorkflowRun",
        { workId, ...(name ? { name } : {}) },
        sessionId,
      ).then((ack) => {
        if (ack.status !== "accepted" && ack.status !== "noop") {
          logger.warn(`[v4-pane] resumeWorkflowRun 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
        }
      });
    },
    [dispatchCommand, sessionId],
  );

  // amendWorkflowRunSettings：run 卡的「配置」。回 ACK 给弹层——拒绝理由画在弹层里，不是控制台的一行 warn。门与 Resume 相同。
  const handleAmendWorkflowRunSettings = useCallback(
    (workId: string, change: WorkflowRunSettingsChange): Promise<CommandAck> =>
      dispatchCommand("amendWorkflowRunSettings", { workId, ...change }, sessionId),
    [dispatchCommand, sessionId],
  );
  const workflowSessionModel = useMemo(
    () => workflowSessionModelOf(snapshot?.sessionId === sessionId ? snapshot?.config : undefined),
    [sessionId, snapshot?.config, snapshot?.sessionId],
  );

  // 计划卡「执行计划」的晚绑定入口：它要用到的 handleSendText / handleSwitchMode 都定义在
  // 本文件靠后（见 rowContext 之后），直接引用会踩 TDZ。用 ref 承载最新实现，
  // rowContext 里只放一个稳定的转发函数。
  const executePlanHandlerRef = useRef<(() => void) | null>(null);
  const handleExecutePlanRequest = useCallback(() => {
    executePlanHandlerRef.current?.();
  }, []);

  // 暂停队列二次确认弹窗的唯一所有者（docs/specs/plan-card-execute.md 规则 61/64）：
  // Composer 的常规发送与计划卡「执行计划」的提交都经 replace 上报冻结的继续闭包，
  // 确认/取消都经同一份弹窗落定。
  const heldQueueSendConfirmation = useHeldQueueSendConfirmation();
  // 会话/快照代际切换时丢弃未决的确认请求：继续闭包经 submitRef 晚绑定、读取
  // 的是确认时刻的当前作用域，留着弹窗会把旧队列命令发往新会话（与
  // handleExecutePlan 的迟到守卫同一防线）。丢弃前先调未决请求自带的 cancel
  // 收尾遥测，replace(null) 只关弹窗不清账。控制器经 ref 读取：直接依赖 memo
  // 对象会在弹窗刚打开（request 变化）时重跑本 effect，把新弹窗立即自取消。
  const heldQueueSendConfirmationRef = useRef(heldQueueSendConfirmation);
  heldQueueSendConfirmationRef.current = heldQueueSendConfirmation;
  useEffect(() => {
    const controller = heldQueueSendConfirmationRef.current;
    controller.request?.cancel();
    controller.replace(null);
  }, [sessionId, workspaceKey, snapshot?.logEpoch]);
  // 计划卡执行入口的在途聚合窗口：提交进行中、确认弹窗开着或确认后的继续提交进行中，
  // 卡片按钮一律禁用，防止并发第二份提交。
  const planExecutionBusy =
    planExecutionInFlight ||
    heldQueueSendConfirmation.request !== null ||
    heldQueueSendConfirmation.settling;

  // 用户气泡裸 token 白名单 + Skill 卡片展示名查找表：整个 pane 只取一次目录，
  // 两个视图由同一个 useSkills 实例派生，再经 rowContext 下发给气泡与卡片。
  // 必须收口在 pane 级——`getSkillReferenceCatalog` 无缓存层，放进 memo 行组件会按
  // 消息数放大 RPC；子智能体与会话索引有 store 缓存但同样只取一次。
  // 只读视图不连服务，直接不启用，两个视图都为 undefined（气泡 fail-open，卡片中性占位）。
  const sessionScopeReady = !readOnly && Boolean(workspacePath);
  // getSkillReferenceCatalog 直接 requireSession、不负责冷恢复：必须等当前 lease 的
  // conversation subscribe ACK 为 live，且 lease 仍对应当前 session（切会话过渡帧旧 lease
  // 可能仍 live），才能启用目录；失败不重试、不回退 workspace 扫描。
  const { knownSkillNames, skillDisplayNameByRef } = useSessionSkillCatalogViews({
    workspacePath,
    workspaceIdentity,
    sessionId: sessionId ?? null,
    enabled: isSessionSkillCatalogEnabled({
      sessionScopeReady,
      sessionId: sessionId ?? null,
      conversationStatus: state.status,
      leaseSessionId: lease?.sessionId ?? null,
    }),
  });
  const knownSubagentNames = useSubagentNameWhitelist({
    workspacePath,
    workspaceIdentity,
    provider: provider ?? ZCODE_AGENT_PROVIDER,
    enabled: sessionScopeReady,
  });
  // `#` 只判当前 pane 能读到的会话：跨 workspace 聚合是 `#` 面板的事，气泡只认本 workspace。
  // 单 scope 调用，侧栏已订阅同 workspace 时命中共享 store，代价约 0。
  // SessionPane 位于目标 Workspace 的 ServiceProvider 内（见上注释），直接用 base
  // service；远端场景下 sessions-index registry 按 endpoint 维度复用同一条链路，
  // 与 `#` 面板 `current-workspace` scope 同源。
  // remoteSessionId 是 props 透传的远端 endpoint 标识（见 511 行解构）；判定口径与
  // `shouldEnableWorkspaceRpc` 对齐：远端目标但 endpoint 未就绪时不建 scope，
  // 返回 undefined 走 fail-open。
  const remoteSessionIdReady = shouldEnableWorkspaceRpc({
    workspaceIdentity,
    remoteSessionId: remoteSessionId ?? null,
  });
  const sessionIndexScopes = useMemo(
    () =>
      !sessionScopeReady || !remoteSessionIdReady
        ? []
        : [
            {
              workspacePath,
              ...(workspaceIdentity ? { workspaceIdentity } : {}),
              ...(remoteSessionId ? { endpointKey: remoteSessionId } : {}),
              agentService: baseWorkspaceServices.zcodeAgentService,
            },
          ],
    [
      baseWorkspaceServices,
      remoteSessionId,
      remoteSessionIdReady,
      sessionScopeReady,
      workspaceIdentity,
      workspacePath,
    ],
  );
  const { items: sessionIndexItems, hydratingEndpointKeys } =
    useWorkspaceSessionsIndexItems(sessionIndexScopes);
  // 引用存在性集合（含归档）：sessions-index live 项 + tasks-index 全量任务缓存
  // （timeline+archived+pinned 行，不截断）+ 当前会话 id，全同步内存数据、无异步查询。
  // 中文注释说明原因：归档行必须可渲染（用户明确要求），且缓存是侧栏/搜索已跑过的
  // 同步数据，不新增订阅；首帧未到且缓存为空时 fail-open（undefined = 不校验）。
  const citationScopeTab = useMemo(
    () => ({
      id: `citation-scope:${workspaceIdentity?.trim() || workspacePath}:${workspacePath}`,
      kind: "workspace" as const,
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      label: workspacePath,
      ...(remoteSessionId ? { remoteSessionId } : {}),
    }),
    [remoteSessionId, workspaceIdentity, workspacePath],
  );
  const archivedTasksForCitation = useGlobalTaskList({
    kind: "archived",
    workspaceTabs: sessionScopeReady ? [citationScopeTab] : [],
    sortBy: "updated",
    searchQuery: "",
    expanded: true,
    collapsedLimit: 0,
  });
  const taskQueryCacheForCitation = useTaskQueryCacheStore((state) => state.taskMetaByEntityKey);
  const derivedInputScope = {
    workspaceIdentity,
    workspacePath,
    remoteSessionId,
    sessionId,
  };
  // 来源并集与就绪规则保持不变；scope 也参与依赖，来源引用不变但作用域切换时不能复用旧 Set。
  const knownSessionIdSet = useMemo(
    () =>
      buildKnownSessionIdSet({
        sessionScopeReady,
        sessionIndexScopeCount: sessionIndexScopes.length,
        hydratingEndpointCount: hydratingEndpointKeys.length,
        archivedLoading: archivedTasksForCitation.loading,
        sessionIndexItems,
        taskMetaByEntityKey: taskQueryCacheForCitation,
        archivedItems: archivedTasksForCitation.items,
        sessionId,
      }),
    [
      archivedTasksForCitation.items,
      archivedTasksForCitation.loading,
      hydratingEndpointKeys.length,
      remoteSessionId,
      sessionId,
      sessionIndexItems,
      sessionIndexScopes.length,
      sessionScopeReady,
      taskQueryCacheForCitation,
      workspaceIdentity,
      workspacePath,
    ],
  );
  const knownSessionIds = useStableKnownSessionIdSet(derivedInputScope, knownSessionIdSet);
  const pendingGuideProjection = useStablePendingGuideProjection(
    derivedInputScope,
    snapshot?.queue,
  );

  // 行内编辑卡开合的宿主 state（specs/message-history-edit.md 规则 13）：经 rowContext
  // 下发，Timeline/RowView 据此对其后行做弱化预览，其余编辑卡据此互斥关闭。
  // 切换会话时旧 rowId 失去意义，强制回落。
  const [editingRowId, setEditingRowId] = useState<number | null>(null);
  const handleEditCardOpenChange = useCallback((rowId: number, open: boolean) => {
    // owner 感知：close 只在仍指向自己时清空，避免后开编辑卡被先关卡的延迟通知误清。
    setEditingRowId((current) => (open ? rowId : current === rowId ? null : current));
  }, []);
  useEffect(() => {
    setEditingRowId(null);
  }, [sessionId]);

  // 跟随态从时间线同步到宿主，供可见终态正文确认跨端已读。
  // 编辑冻结期间 followSuspended 会临时解除跟随，这里再与 editingRowId 组合，
  // 避免冻结尾帧把尚未真正展示的新完成标为已读。
  // 记录回调所属 session：切会话后时间线尚未回报前不能沿用上一个会话的跟随值。
  const [timelineFollowingState, setTimelineFollowingState] = useState<{
    sessionId: string | null;
    following: boolean;
  } | null>(null);
  const handleTimelineFollowingChange = useCallback(
    (following: boolean) => {
      setTimelineFollowingState({ sessionId, following });
    },
    [sessionId],
  );
  const timelineFollowing =
    timelineFollowingState?.sessionId === sessionId ? timelineFollowingState.following : false;
  useTaskReadWatermark({
    sessionId,
    snapshot,
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    remoteSessionId,
    visible: telemetryVisible,
    readOnly,
    selectionSideChat,
    contiguousToTail: state.contiguousToTail,
    following: timelineFollowing && editingRowId === null,
  });

  // 半编辑草稿停靠（specs/message-history-edit.md 规则 39）：编辑卡被动关闭时宿主收留
  // 未提交文本，重开同一条消息时恢复。key = sessionId:rowId（rowId 跨会话会重号）；
  // 存 ref Map——读写只发生在开卡/关卡时刻，不参与渲染，也不会因击键触发下行。
  // 回调经 sessionIdRef 转发保持引用稳定，避免 rowContext 引用抖动打破全列 memo。
  const parkedEditDraftsRef = useRef(new Map<string, { base: string; text: string }>());
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const parkEditDraft = useCallback(
    (rowId: number, draft: { base: string; text: string } | null) => {
      const key = `${sessionIdRef.current ?? ""}:${rowId}`;
      if (draft) parkedEditDraftsRef.current.set(key, draft);
      else parkedEditDraftsRef.current.delete(key);
    },
    [],
  );
  const readParkedEditDraft = useCallback((rowId: number) => {
    return parkedEditDraftsRef.current.get(`${sessionIdRef.current ?? ""}:${rowId}`) ?? null;
  }, []);

  // 编辑卡复用 composer 控制簇（V4ComposerModeSwitch / V4ComposerModelControls）的
  // 会话级运行数据。独立 Provider：usage 更新只重渲染打开中的编辑卡，
  // 不打破整列 memo 行对 rowContext 的引用稳定。
  const editControlsRuntime = useMemo<V4EditControlsRuntime>(
    () => ({
      modelSelectionState: modelSelectionRead.state,
      usage: snapshot?.usage ?? null,
    }),
    [modelSelectionRead.state, snapshot?.usage],
  );
  // 运行中子代理身份补位索引（spec: send-message-open-subagent-side-pane.md）：
  // 行派生 agentSessionByIdentity 只认已加载窗口，而 SendMessage 自身不产生
  // SubagentRow，窗口截断/冷恢复后目标行的 SubagentRow 不在窗内，SendMessage 行会
  // 查空退化为「只展开」。conversation 权威投影 snapshot.subagents.running 自带
  // agentId（= SubagentRow.entityId，与 input.to 同源），这里整理成同形索引下发，
  // 由 ConversationTimeline 合并（行派生优先，只补缺）。
  const runningSubagentSessionByIdentity = useMemo(
    () => buildRunningSubagentSessionByIdentity(snapshot?.subagents?.running ?? []),
    [snapshot?.subagents?.running],
  );
  const rowContext = useMemo<ConversationRowRenderContext>(
    () => ({
      workspacePath,
      workspaceHomePath,
      workspaceIdentity,
      workspaceRemoteSessionId: remoteSessionId ?? undefined,
      knownSkillNames,
      skillDisplayNameByRef,
      knownSubagentNames,
      knownCommandNames,
      knownSessionIds,
      modelSelectionView,
      logEpoch: snapshot?.logEpoch,
      theme,
      codePreviewSettings,
      sessionId,
      rootSessionId: rootSessionId ?? sessionId,
      chatLoadingBlockedByActiveWork,
      chatLoadingBlockedByInteraction,
      sessionRunning,
      assistantSectionReadingEnabled,
      runningSubagentSessionByIdentity,
      onNavigateToRow: handleNavigateToRow,
      onOpenBrowserUrl,
      onOpenAutomationsMain,
      onOpenCodeViewer,
      onAutoOpenAssistantPptx: handleAutoOpenAssistantPptx,
      assistantPreviewPptxAutoOpenTarget,
      onOpenFileLink,
      onOpenSessionCitation,
      onOpenSubagentSession: onOpenSubagentSession ? handleOpenSubagentSession : undefined,
      onOpenPlanDetail: onOpenPlanDetail ? handleOpenPlanDetail : undefined,
      onOpenPlanDirectory: onOpenPlanDirectory ? handleOpenPlanDirectoryFromTool : undefined,
      // 只读/分享视图不给预览入口：侧面板的 Stop 按钮会向会话发取消命令。
      onOpenBackgroundBash: readOnly ? undefined : handleOpenBackgroundBashForRows,
      // 只读/分享视图不给「执行计划」入口：它会把会话切到完全访问并发消息。
      onExecutePlan: readOnly ? undefined : handleExecutePlanRequest,
      planExecutionBusy,
      onOpenWorkflowRun: onOpenWorkflowRun ? handleOpenWorkflowRun : undefined,
      onOpenWorkflowActor: onOpenWorkflowActorSession ? handleOpenWorkflowActorSession : undefined,
      onOpenWorkflowWorkspace: onOpenWorkflowWorkspace ? handleOpenWorkflowWorkspace : undefined,
      onOpenWorkflowArtifact: onOpenWorkflowArtifact ? handleOpenWorkflowArtifact : undefined,
      onCancelBackgroundWork: readOnly ? undefined : handleCancelBackgroundWork,
      // Resume 进入会话上下文的唯一供给点；用户设置与只读两道门都在 resolveWorkflowResumeHandler 里，
      // 断在这里等于工具卡页脚与摘要卡的按钮一起消失。
      onResumeWorkflowRun: resolveWorkflowResumeHandler({
        readOnly,
        dynamicWorkflowEnabled,
        handler: handleResumeWorkflowRun,
      }),
      onAmendWorkflowRunSettings: sessionId
        ? resolveWorkflowResumeHandler({
            readOnly,
            dynamicWorkflowEnabled,
            handler: handleAmendWorkflowRunSettings,
          })
        : undefined,
      ...(workflowSessionModel === undefined ? {} : { workflowSessionModel }),
      workflowRunByToolCallId,
      workflowRunByRunId,
      workflowRunPendingQuestionsByRunId,
      workflowGraphByToolCallId,
      workflowDraftByToolCallId,
      fetchFileChanges: handleFetchFileChanges,
      previewFileRewind: workspaceFileRewindEnabled ? handlePreviewFileRewind : undefined,
      applyFileRewind: workspaceFileRewindEnabled ? handleApplyFileRewind : undefined,
      readAttachment: attachmentRead,
      readAttachmentRange: attachmentReadRange,
      // 中间轮编辑的弱化预览（specs/message-history-edit.md 规则 13）：只读/分享视图
      // 没有编辑入口，自然也不会有编辑卡开合通知。
      editingRowId: readOnly ? null : editingRowId,
      onEditCardOpenChange: readOnly ? undefined : handleEditCardOpenChange,
      // 半编辑草稿停靠（规则 39）：只读/分享视图没有编辑入口，不提供停靠接口。
      parkEditDraft: readOnly ? undefined : parkEditDraft,
      readParkedEditDraft: readOnly ? undefined : readParkedEditDraft,
      // 编辑卡新增附件上传依赖（specs/message-history-edit.md 规则 41）：与主 composer
      // 同源的面板值，attachmentPut 等来自 useV4Conversation 的稳定 useMemo。只读/分享
      // 视图与未绑定会话（编辑入口本就不存在）不注入，编辑卡退回只能删除原附件。
      editCardAttachments:
        readOnly || !sessionId
          ? undefined
          : {
              attachmentSessionId: sessionId,
              attachmentPut,
              onRuntimeRestart,
              onRuntimeLifecycle,
            },
    }),
    [
      workspacePath,
      workspaceHomePath,
      workspaceIdentity,
      remoteSessionId,
      knownSkillNames,
      skillDisplayNameByRef,
      knownSubagentNames,
      knownCommandNames,
      knownSessionIds,
      modelSelectionView,
      snapshot?.logEpoch,
      theme,
      codePreviewSettings,
      sessionId,
      rootSessionId,
      chatLoadingBlockedByActiveWork,
      chatLoadingBlockedByInteraction,
      sessionRunning,
      assistantSectionReadingEnabled,
      runningSubagentSessionByIdentity,
      handleNavigateToRow,
      onOpenBrowserUrl,
      onOpenAutomationsMain,
      onOpenCodeViewer,
      handleAutoOpenAssistantPptx,
      assistantPreviewPptxAutoOpenTarget,
      onOpenFileLink,
      onOpenSessionCitation,
      onOpenSubagentSession,
      handleOpenSubagentSession,
      onOpenPlanDetail,
      handleOpenPlanDetail,
      onOpenPlanDirectory,
      handleOpenPlanDirectoryFromTool,
      handleOpenBackgroundBashForRows,
      handleExecutePlanRequest,
      planExecutionBusy,
      onOpenWorkflowRun,
      handleOpenWorkflowRun,
      onOpenWorkflowActorSession,
      handleOpenWorkflowActorSession,
      onOpenWorkflowWorkspace,
      handleOpenWorkflowWorkspace,
      onOpenWorkflowArtifact,
      handleOpenWorkflowArtifact,
      readOnly,
      handleCancelBackgroundWork,
      editingRowId,
      handleEditCardOpenChange,
      parkEditDraft,
      readParkedEditDraft,
      dynamicWorkflowEnabled,
      handleResumeWorkflowRun,
      handleAmendWorkflowRunSettings,
      workflowSessionModel,
      workflowRunByToolCallId,
      workflowRunByRunId,
      workflowRunPendingQuestionsByRunId,
      workflowGraphByToolCallId,
      workflowDraftByToolCallId,
      workspaceFileRewindEnabled,
      handleFetchFileChanges,
      handlePreviewFileRewind,
      handleApplyFileRewind,
      attachmentRead,
      attachmentReadRange,
      attachmentPut,
      onRuntimeRestart,
      onRuntimeLifecycle,
    ],
  );

  // ── 草稿态 v4 draft session 预热（m5）──
  // pane 未绑定会话时后台建 phase=draft 会话作预热载体：配置写 CAS 直达、首发复用。
  // 对外绑定语义不变（shell activeTaskId 仍 null），预热会话只是 pane 内部 effective 订阅目标。
  const { binding: prewarmBinding } = useDraftSessionPrewarm({
    enabled: sessionId === null && draftAgentStartupAllowed,
    workspaceKey,
    paneId,
    invalidationVersion: draftRuntimeInvalidationVersion,
    // SessionDataLayer 来自 workspace connection registry：同 transport generation 的 pane/remount
    // 共享 identity；provider wrapper 重建产生的新 sendCommand 函数不能误判为 transport 换代。
    transportIdentity: layer,
    dispatchCommand,
    // 预热会话只消费当前 Root Composer Draft 的一次性初始化结果。
    resolveInitialConfig: resolveInitialDraftConfig,
  });
  const prewarmBindingRef = useRef(prewarmBinding);
  prewarmBindingRef.current = prewarmBinding;
  const prewarmSessionId = prewarmBinding?.sessionId ?? null;
  // runtime 换代（CUA Helper 就绪、liveness 恢复等触发 workspace-dispose）会冲掉草稿态尚未
  // 持久化的预热会话。重建期间禁止发送，否则附件会挂在已消失的会话上（sessionNotFound）。
  const { rebuilding: draftRuntimeRebuilding } = useDraftRuntimeRebuildGate({
    enabled: sessionId === null,
    onRuntimeRestart,
    onRuntimeLifecycle,
    prewarmSessionId,
    workspaceIdentity,
    workspacePath,
  });
  const ensureDraftPrewarmConfigBeforeSendRef = useRef<(targetSessionId: string) => Promise<void>>(
    async () => undefined,
  );
  const effectiveSessionId = sessionId ?? prewarmSessionId;
  const showModelChangeNotice = useCallback(
    (sourceModel: ModelSelectionSource | null, targetModel: ModelSelectionSource) => {
      // Bug 原因：草稿尚未形成实际会话，模型选择本身已经在 composer 中可见；
      // 若此时重复弹出切换结果，会把初始化或 prewarm fallback 误报成一次会话内切换。
      if (sessionId === null) {
        return;
      }

      const fromProviderId = sourceModel?.provider ?? "";
      const fromModelId = sourceModel?.model ?? "";
      const providerChanged = Boolean(
        fromProviderId && targetModel.provider && fromProviderId !== targetModel.provider,
      );
      if (
        !fromModelId ||
        !targetModel.model ||
        (fromModelId === targetModel.model && !providerChanged)
      ) {
        return;
      }

      const fromProvider = resolveProviderLabel(fromProviderId, modelSelectionView);
      const toProvider = resolveProviderLabel(targetModel.provider, modelSelectionView);
      const fromModel = formatModelChangeLabel(fromProviderId, fromProvider, fromModelId, intl);
      const toModel = formatModelChangeLabel(
        targetModel.provider,
        toProvider,
        targetModel.model,
        intl,
      );
      toast(intl.formatMessage({ id: "chat.modelChangeNotice.changed" }, { fromModel, toModel }));
    },
    [intl, modelSelectionView, sessionId],
  );

  const handleOnlineModelTransition = useCallback(
    (
      subscribedSessionId: string,
      _store: SessionLease["store"],
      transition: SessionModelTransition,
    ) => {
      if (!focused || subscribedSessionId !== effectiveSessionId) return;
      // Bug 原因：自动 fallback 的提示与偏好晋升过去分别由 online 事件和任意
      // snapshot 差异驱动，recovery/历史投影可能静默改写下一草稿。现在两者都只
      // 消费 store 已按 deliveryKind 去重后的同一 realtime online 事件。
      showModelChangeNotice(transition.from, transition.to);
    },
    [
      effectiveSessionId,
      focused,
      provider,
      sessionId,
      showModelChangeNotice,
      workspaceIdentity,
      workspaceKey,
      workspacePath,
    ],
  );
  const onlineModelTransitionHandlerRef = useRef(handleOnlineModelTransition);
  useLayoutEffect(() => {
    onlineModelTransitionHandlerRef.current = handleOnlineModelTransition;
  }, [handleOnlineModelTransition]);

  usePendingCommandRecovery({
    layer,
    sessionId: effectiveSessionId,
    snapshot,
    status: state.status,
    subscriptionId: state.subscriptionId,
  });

  useEffect(() => {
    if (!effectiveSessionId) {
      setLease(null);
      return;
    }
    const nextLease = layer.acquire(effectiveSessionId);
    // Bug 原因：acquire 会立即启动 connect，activation 可能在下一轮 effect 前释放
    // 一次性 online 帧；必须在 acquire 返回后同步监听，不能靠 snapshot 重放补偿。
    const offOnlineModelTransition = nextLease.store.onOnlineModelTransition((transition) => {
      onlineModelTransitionHandlerRef.current(effectiveSessionId, nextLease.store, transition);
    });
    setLease(nextLease);
    return () => {
      offOnlineModelTransition();
      nextLease.release();
    };
  }, [layer, effectiveSessionId]);

  useEffect(() => {
    if (!sessionId || !lease || snapshot?.sessionId !== sessionId) return;
    void lease.store.refreshPlans();
  }, [lease, sessionId, snapshot?.sessionId, state.planDirectoryRevision]);

  // 预热会话订阅失败（CLI 重启内存会话消失等）→ 丢弃回落无预热路径，不进错误 UI。
  useEffect(() => {
    if (sessionId === null && prewarmBinding && state.status === "error") {
      logger.warn("[v4-draft-prewarm] 预热会话订阅失败，丢弃回落", {
        prewarmSessionId: prewarmBinding.sessionId,
        lastError: state.lastError ?? null,
      });
      prewarmBinding.discard();
    }
  }, [prewarmBinding, sessionId, state.lastError, state.status]);

  // ── Agent worktree 隔离意图消费（docs/specs/agent-worktree-isolation.md）──
  // 预热会话就绪后立即补挂 attachAgentWorktree：绑定必须发生在首轮工具之前，
  // 提升后执行根冻结。accepted/noop（重复 attach）都算消费完成；被拒时 toast
  // 对应文案（稳定码 → i18n），用户工作区不动，之后可重新从菜单发起。
  // 无预热回落路径由首发 createSession.config 携带意图（见发送漏斗）。
  const agentWorktreeIntentBranchRef = useRef(agentWorktreeIntent?.branch ?? null);
  agentWorktreeIntentBranchRef.current = agentWorktreeIntent?.branch ?? null;
  const consumedAgentWorktreeBranchRef = useRef<string | null>(null);
  useEffect(() => {
    const branch = agentWorktreeIntentBranchRef.current;
    if (!branch || sessionId !== null || !prewarmSessionId) return;
    // 同一意图只发一次；binding 抖动 / snapshot 重放不重复发命令。
    if (consumedAgentWorktreeBranchRef.current === branch) return;
    consumedAgentWorktreeBranchRef.current = branch;
    void dispatchCommand("attachAgentWorktree", { branch }, prewarmSessionId)
      .then((ack) => {
        if (ack.status === "accepted" || ack.status === "noop") {
          logger.info("[v4-agent-worktree] 草稿隔离已挂载", {
            branch,
            prewarmSessionId,
            status: ack.status,
          });
          onAgentWorktreeIntentConsumed?.();
          return;
        }
        logger.warn("[v4-agent-worktree] attach 被拒", {
          branch,
          prewarmSessionId,
          reasonCode: ack.reasonCode ?? ack.status,
        });
        toast(
          intl.formatMessage({
            id: agentWorktreeRejectionMessageId(ack.reasonCode),
          }),
        );
        onAgentWorktreeIntentConsumed?.();
      })
      .catch((error) => {
        logger.warn("[v4-agent-worktree] attach 未确认成功", {
          branch,
          prewarmSessionId,
          error: error instanceof Error ? error.message : String(error),
        });
        toast(intl.formatMessage({ id: "git.worktreeNotice.rejected.fallback" }));
        onAgentWorktreeIntentConsumed?.();
      });
  }, [dispatchCommand, intl, onAgentWorktreeIntentConsumed, prewarmSessionId, sessionId]);

  useEffect(() => {
    if (
      !selectionSideChat ||
      state.status !== "error" ||
      !state.lastError?.includes("sessionNotFound")
    ) {
      return;
    }
    // 副屏是临时 UI 绑定；持久 child 丢失后清 tab，下一次框选按父会话重建。
    onSelectionSideChatUnavailable?.();
  }, [onSelectionSideChatUnavailable, selectionSideChat, state.lastError, state.status]);

  const settleCurrentQueueInputs = useCallback((targetSessionId: string) => {
    const current = snapshotRef.current;
    if (!current || current.sessionId !== targetSessionId) return;
    for (const item of current.queue.items) {
      pendingCommandRegistry.settle(targetSessionId, item.sourceCommandId);
    }
  }, []);

  const dispatchSlashCommand = useCallback(
    async (
      command: V4VisibleSlashCommand,
      targetSessionId: string,
      baseRevision: number | undefined,
      heldQueueDisposition: "clearQueueAndSend" | "keepQueueAndSend" | undefined,
      expectedHeldQueueItemIds?: readonly string[],
      submission?: ComposerSubmissionConfig,
      onAccepted?: (messageId: string) => void,
    ): Promise<boolean | "confirmationRequired" | "blocked"> => {
      let type: CommandType | null = null;
      let payload: Record<string, unknown> = {};
      // compact 是可排队 input command，不走 CAS；resumeGoal 仍是 CAS。
      let withBaseRevision = false;
      const currentRoutingMode = snapshotRef.current?.inputRouting.mode;
      const compactExpectedToQueue =
        command.kind === "compact" &&
        currentRoutingMode !== undefined &&
        currentRoutingMode !== "startNow";
      switch (command.kind) {
        case "compact":
          type = "compact";
          // 压缩同样按发送语义显式声明模型：仍等于绑定默认 → 仅本轮；用户改过 → 用改后的
          // 选择并正常写回。上下文栏的压缩入口不经过输入框、没有 submission，保持空载荷。
          // instructions 与模型绑定正交：用户跟在 /compact 后面的摘要指令原样下发。
          if (submission) {
            payload = {
              modelSelection: submission.modelSelection,
              ...(shouldDeclareCommandBindingExecution(
                composerDraftRef.current,
                submission.modelSelection,
              )
                ? { modelExecution: { selectionScope: "execution" as const } }
                : {}),
              ...(command.instructions ? { instructions: command.instructions } : {}),
            };
          }
          break;
        case "sendGoalCommand":
          type = "sendGoalCommand";
          // 人工合并曾让 /goal 在准备完成后重新读取 Composer，覆盖点击时已冻结的档位。
          // 与 sendText 一样沿用本次 Submission；后续菜单修改只影响下一次发送。
          if (!submission) return false;
          payload = {
            text: command.objective,
            displayText: command.displayText,
            ...submission,
            ...(heldQueueDisposition ? { heldQueueDisposition } : {}),
            ...(expectedHeldQueueItemIds ? { expectedHeldQueueItemIds } : {}),
          };
          break;
        case "resumeGoal":
          type = "resumeGoal";
          withBaseRevision = true;
          break;
        case "emptyGoal":
          logger.warn("[v4-pane] /goal 需要目标文本");
          return true;
        case "unsupportedGoal":
          logger.warn(`[v4-pane] 暂不支持 /goal ${command.action}`);
          return true;
        case "unsupportedGoalAttachments":
          // 发送入口已经 toast 并 blocked。落到这里也不能退化成普通文本。
          return true;
        default:
          return false;
      }
      if (withBaseRevision && baseRevision === undefined) {
        logger.warn(`[v4-pane] slash ${command.kind} 缺少 baseRevision`);
        return true;
      }
      const ack = await dispatchCommand(
        type,
        payload,
        targetSessionId,
        withBaseRevision ? baseRevision : undefined,
      );
      if (ack.status === "accepted") onAccepted?.(ack.commandId);
      if (ack.reasonCode === "guard.heldQueueConfirmationStale") {
        return "confirmationRequired";
      }
      if (ack.status !== "accepted" && ack.status !== "noop") {
        logger.warn(
          `[v4-pane] slash ${command.kind} 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`,
        );
        if (command.kind === "compact" && ack.reasonCode === "compactOperationLock") {
          toast(intl.formatMessage({ id: "chat.compact.duplicateBlocked" }));
        } else if (command.kind === "compact" && ack.reasonCode === "activeTurn") {
          // 兼容尚未升级的 CLI：旧端仍会返回 activeTurn，不能再次无声清空命令。
          toast(intl.formatMessage({ id: "chat.compact.runningBlocked" }));
        } else if (command.kind === "sendGoalCommand" || command.kind === "resumeGoal") {
          // Goal 被拒必须用户可见且保留草稿（docs/specs/agent-mode-axis.md
          // 「Goal 拒绝必须用户可见」）：过去这里只写日志然后 return true，
          // Composer 走成功路径清空输入框，用户看到的是「像发出去了实际没发出去」。
          // 档位互斥复用入口门禁的既有提示；其余 reasonCode 落 pane-local 错误横幅
          // （同 resumeSuspendedTurn 的 setSendSubmissionError 写法）。
          const reasonCode = ack.reasonCode;
          if (reasonCode === "guard.planGoalMutuallyExclusive") {
            toast(intl.formatMessage({ id: "chat.goal.planModeBlocked" }));
          } else if (reasonCode === "guard.readOnlyGoalMutuallyExclusive") {
            toast(intl.formatMessage({ id: "chat.goal.readOnlyModeBlocked" }));
          } else {
            const detail = `${ack.status}${reasonCode ? ` ${reasonCode}` : ""}`;
            setSendSubmissionError({
              code: "GOAL_COMMAND_REJECTED",
              message: intl.formatMessage({ id: "chat.error.sendFailed" }),
              detail,
              taskId: targetSessionId,
            });
          }
          return "blocked";
        }
      } else if (command.kind === "compact" && compactExpectedToQueue) {
        toast(intl.formatMessage({ id: "chat.compact.queued" }));
      } else if (heldQueueDisposition === "clearQueueAndSend") {
        settleCurrentQueueInputs(targetSessionId);
      }
      return true;
    },
    [composerDraftRef, dispatchCommand, intl, setSendSubmissionError, settleCurrentQueueInputs],
  );

  const dispatchSendTextAfterConfig = useCallback(
    async (
      text: string,
      options: ConversationComposerSendOptions | undefined,
      createSourceAtSend: SessionCreateSource,
    ) => {
      let onAcceptedSelection: (() => void) | undefined;
      const dispatchSubmissionCommand = async (...args: Parameters<typeof dispatchCommand>) => {
        const ack = await dispatchCommand(...args);
        // 在原 accepted 边界写回推荐选择，早于新 Session 的草稿转移；失败不改用户意图。
        if (ack.status === "accepted" && submissionConfigFromCommand(args[0], args[1]))
          onAcceptedSelection?.();
        return ack;
      };
      // 命令绑定的「仅本轮」声明（docs/specs/command-model-binding.md）。按插入时锁定的
      // 着色快照比较本次冻结的 submission：仍等于绑定默认才声明 execution 作用域，
      // 用户改过模型或思考深度则不声明，交给正常写回。发送被接纳后清着色复原。
      const commandBindingExecutionOnly = (currentSubmission: ComposerSubmissionConfig) =>
        shouldDeclareCommandBindingExecution(
          composerDraftRef.current,
          currentSubmission.modelSelection,
          // 组意图（docs/specs/model-group.md）：组绑定同样按插入锁定值比较声明 execution。
          currentSubmission.modelGroupIntent,
        )
          ? { modelExecution: { selectionScope: "execution" as const } }
          : {};
      const settleCommandBinding = () => {
        clearCommandBinding();
      };
      /**
       * 新会话首发时 createSession 的 config 就是会话模型。仅本轮执行不能把绑定模型
       * 写成新会话的持久模型，否则输入框复原到进入前的选择、会话却停在绑定模型上。
       * 组意图时保持 undefined：config 里的 modelGroupIntent 已表达模型身份，
       * 再塞 modelSelection 会撞协议互斥校验。
       */
      const sessionModelSelectionForCreate = (currentSubmission: ComposerSubmissionConfig) =>
        currentSubmission.modelGroupIntent && !currentSubmission.modelSelection
          ? undefined
          : shouldDeclareCommandBindingExecution(
                composerDraftRef.current,
                currentSubmission.modelSelection,
                currentSubmission.modelGroupIntent,
              )
            ? resolveCommandBindingRestore(composerDraftRef.current)
            : currentSubmission.modelSelection;
      /**
       * 组意图创建恢复（docs/specs/model-group.md）：仅本轮组绑定不写入新会话持久组意图，
       * 会话 config 沿用进入前快照；用户改过组则保留显式组意图。
       */
      const sessionModelGroupIntentForCreate = (currentSubmission: ComposerSubmissionConfig) =>
        currentSubmission.modelGroupIntent && !currentSubmission.modelSelection
          ? shouldDeclareCommandBindingExecution(
              composerDraftRef.current,
              currentSubmission.modelSelection,
              currentSubmission.modelGroupIntent,
            )
            ? resolveCommandGroupBindingRestore(composerDraftRef.current)
            : currentSubmission.modelGroupIntent
          : currentSubmission.modelGroupIntent;
      // 进入 barrier 前已经冻结；等待配置/附件期间不再回读 Composer 或 Session。
      let submission = options?.submission ?? null;
      const heldQueueDisposition = options?.heldQueueDisposition;
      const expectedHeldQueueItemIds = options?.expectedHeldQueueItemIds;
      const readyAttachments = options?.attachments ?? [];
      const sharedContextRefs = options?.sharedContextRefs;
      const contextAttachmentCount = options?.contextAttachmentCount ?? 0;
      let slashCommand = parseV4VisibleSlashCommand(text, readyAttachments, {
        contextAttachmentCount,
      });

      // `/plan` 首版只消费纯文本。必须在 provider readiness 和任何 command admission 之前
      // 拒绝附件/context，否则原始 `/plan ...` 会退化成普通 prompt，既绕过产品边界又清空草稿。
      if (slashCommand?.kind === "unsupportedPlanShortcut") {
        toast(intl.formatMessage({ id: "chat.plan.attachmentsBlocked" }));
        return "blocked" as const;
      }
      if (slashCommand?.kind === "unsupportedGoalAttachments") {
        toast(intl.formatMessage({ id: "chat.goal.attachmentsBlocked" }));
        return "blocked" as const;
      }

      // 空 /plan 与模式菜单相同，只编辑当前 Composer，不提前改写 Agent 执行状态。
      if (slashCommand?.kind === "planShortcut") {
        handleDraftSwitchMode("plan");
        // /plan 与菜单选计划模式同路：模式是一根轴，直接切档即可。
        if (submission) submission = { ...submission, mode: "plan" };
        if (!slashCommand.task) return "sent" as const;
      }

      if (!(await ensureDraftModelReadyForSend())) {
        return "blocked" as const;
      }

      let effectiveText = text;
      if (slashCommand?.kind === "planShortcut") {
        // 命令显式指定本次 Submission 的模式，不能靠另一条 CAS 的先后顺序保证。
        effectiveText = slashCommand.task;
        // 命令只负责配置 shortcut；后续必须走普通 sendText，不能进入 goal/compact command 分支。
        slashCommand = null;
      }
      // create/send ACK 期间用户可能切换任务或创建另一份 draft。
      // placement 必须绑定发送开始时的稳定 identity，不能在完成回调里读取当前 workspace 草稿。
      const groupedDraftTaskAtSend =
        sessionId === null
          ? useZCodeSessionStore.getState().getWorkspaceState(workspacePath, workspaceIdentity)
              .groupedDraftTask
          : null;
      const selectionSideSlashCommand =
        sessionId && (appSlashCommands?.length ?? 0) > 0
          ? parseSelectionSideSlashCommand(text, readyAttachments, {
              contextAttachmentCount,
              enabledCommandNames: availableSelectionSideSlashCommandNames,
            })
          : null;
      if (sessionId && selectionSideSlashCommand) {
        const created = await handleOpenSelectionSideConversationWithPrompt(
          selectionSideSlashCommand.text,
          options?.telemetrySeed,
        );
        return created ? ("sent" as const) : ("blocked" as const);
      }
      if (
        submission !== null &&
        (submission.mode === "plan" || submission.mode === "readonly") &&
        slashCommand !== null &&
        (slashCommand.kind === "sendGoalCommand" ||
          slashCommand.kind === "resumeGoal" ||
          slashCommand.kind === "emptyGoal" ||
          slashCommand.kind === "unsupportedGoal")
      ) {
        // Plan / 只读模式不能创建、更新或恢复 goal。必须在 draft promotion / command dispatch
        // 之前拒绝，否则即使 CLI 后续拒绝，composer 也会误以为发送成功并清空用户输入。
        // 只读会让 Goal 的自主循环无法落盘、卡死在原地，因此与计划模式同形拦截。
        // Goal 不自行切档：自主循环必须在 Agent 下跑，要发 Goal 得用户自己先切档。
        toast(
          intl.formatMessage({
            id:
              submission.mode === "readonly"
                ? "chat.goal.readOnlyModeBlocked"
                : "chat.goal.planModeBlocked",
          }),
        );
        return "blocked" as const;
      }
      if (!submission) {
        logger.warn("[v4-pane] Submission 缺少完整模型或模式配置");
        return "blocked" as const;
      }
      const currentRoutingMode = snapshotRef.current?.inputRouting.mode;
      if (
        currentRoutingMode === "choice" &&
        !heldQueueDisposition &&
        (slashCommand === null || slashCommand.kind === "sendGoalCommand")
      ) {
        // UI choice 只对普通输入和 /goal <新目标> 生效；/compact 直接追加暂停队列，
        // resumeGoal 等控制命令也不应被发送消息确认框截获。
        return "confirmationRequired" as const;
      }
      if (slashCommand === null || slashCommand.kind === "sendGoalCommand") {
        const original = submission.modelSelection;
        // 组意图没有具体模型可推荐（docs/specs/model-group.md）：身份由 admission 钉死，
        // Start Plan 推荐只对具体选择生效，跳过以免把组意图改写成具体模型。
        if (original) {
          const chosen = await recommendStartPlan(original);
          if (!chosen) return "blocked" as const;
          if (chosen !== original) {
            onAcceptedSelection = captureAcceptedModelSelection(chosen, original);
            submission = { ...submission, modelSelection: chosen };
          }
        }
      }
      const prewarmTargetBeforeSend =
        sessionId === null ? prewarmBindingRef.current?.sessionId : null;
      if (prewarmTargetBeforeSend) {
        // 屏障只保证已经入队的命令完成；若点击配置时预热 session/snapshot 尚未
        // 就绪，命令可能当时没有目标。首发绑定确定的预热 session 前再同步一次
        // 草稿权威配置，禁止 UI 新值与 runtime 旧值分叉。
        await ensureDraftPrewarmConfigBeforeSendRef.current(prewarmTargetBeforeSend);
      }
      // slash 命令优先：已有 session 直接消费；draft 首发 /goal 先建空会话再发命令。
      // `/goal` 带附件或上下文已在上方拦住，不得再落到 sendText。
      if (sessionId && slashCommand) {
        const consumed = await dispatchSlashCommand(
          slashCommand,
          sessionId,
          snapshotRef.current?.revision,
          heldQueueDisposition,
          expectedHeldQueueItemIds,
          submission,
        );
        if (consumed === "confirmationRequired") return consumed;
        // Goal 命令被 CLI 拒绝时返回 blocked：草稿必须留在输入框，不能继续落成
        // sendText（那会把 /goal 正文当普通 prompt 静默发出去）。
        if (consumed === "blocked") return consumed;
        if (consumed) {
          onAcceptedSelection?.();
          settleCommandBinding();
          return;
        }
      }
      const draftSlashCommand =
        slashCommand?.kind === "sendGoalCommand" ||
        slashCommand?.kind === "resumeGoal" ||
        slashCommand?.kind === "emptyGoal" ||
        slashCommand?.kind === "unsupportedGoal"
          ? slashCommand
          : null;
      if (!sessionId && draftSlashCommand) {
        if (
          draftSlashCommand.kind === "emptyGoal" ||
          draftSlashCommand.kind === "unsupportedGoal"
        ) {
          await dispatchSlashCommand(
            draftSlashCommand,
            prewarmBindingRef.current?.sessionId ?? "__draft__",
            undefined,
            heldQueueDisposition,
            expectedHeldQueueItemIds,
            submission,
          );
          return;
        }
        const prewarm = prewarmBindingRef.current;
        if (prewarm?.beginPromotion()) {
          try {
            const consumed = await dispatchSlashCommand(
              draftSlashCommand,
              prewarm.sessionId,
              0,
              heldQueueDisposition,
              expectedHeldQueueItemIds,
              submission,
              (messageId) => reportDraftCreated(prewarm.sessionId, createSourceAtSend, messageId),
            );
            if (consumed === "confirmationRequired") return consumed;
            // 同上：Goal 被拒时不能 promote 预热会话、也不能继续走 createSession 重发。
            if (consumed === "blocked") return consumed;
            if (consumed) {
              onAcceptedSelection?.();
              settleCommandBinding();
              prewarm.promote();
              handleDraftSessionCreated(
                prewarm.sessionId,
                groupedDraftTaskAtSend,
                createSourceAtSend,
              );
              return;
            }
          } catch (error) {
            if (isProviderNotReadyError(error)) throw error;
            // 与普通首发相同：slash command 写出后的 transport error 也是 admission
            // 结果未知，不能 discard 后换 session/command 再执行一次。
            logger.warn(
              `[v4-draft-prewarm] 预热会话 slash 结果未知，保留原 command 禁止自动重发: ${String(error)}`,
            );
            throw error;
          }
        }
        const draftConfigPayload = buildDraftCreateConfigPayload(
          {
            ...draftConfigRef.current,
            modelSelection: sessionModelSelectionForCreate(submission),
            // 组意图创建恢复（docs/specs/model-group.md）：仅本轮组绑定不写入新会话持久组意图。
            modelGroupIntent: sessionModelGroupIntentForCreate(submission),
          },
          appFollowupMode,
          // 会话语言在创建这一刻快照，之后改全局界面语言不影响这个会话。
          locale,
        );
        const createAck = await dispatchSubmissionCommand(
          "createSession",
          { workspaceId: workspaceKey, ...draftConfigPayload },
          null,
        );
        if (createAck.status !== "accepted") {
          throw new Error(createAck.reasonCode ?? "createSession 被拒绝");
        }
        const createResult = createAck.result;
        if (!createResult || createResult.type !== "createSession") {
          throw new Error("createSession 缺少 sessionId");
        }
        const newSessionId = createResult.sessionId;
        handleDraftSessionCreated(newSessionId, groupedDraftTaskAtSend, createSourceAtSend);
        const consumed = await dispatchSlashCommand(
          draftSlashCommand,
          newSessionId,
          0,
          heldQueueDisposition,
          expectedHeldQueueItemIds,
          submission,
          (messageId) => reportDraftCreated(newSessionId, createSourceAtSend, messageId),
        );
        // 会话已建但 Goal 命令被拒：不能 settle 命令绑定、也不能让 Composer 清空草稿。
        // 会话本身保留（已经 createSession 成功），用户改档后可在同一会话重发。
        if (consumed === "blocked") return consumed;
        settleCommandBinding();
        return;
      }
      if (!sessionId) {
        // 草稿附件在 composer 中已绑定预热 session 完成预传。
        // 这里只提交 ready ref，禁止在 send click 内再启动上传。
        const prewarm = prewarmBindingRef.current;
        if (prewarm?.beginPromotion()) {
          try {
            const ack = await dispatchSubmissionCommand(
              "sendText",
              {
                text: effectiveText,
                ...submission,
                ...commandBindingExecutionOnly(submission),
                ...(readyAttachments.length > 0 ? { attachments: readyAttachments } : {}),
                ...(sharedContextRefs?.length ? { context_refs: sharedContextRefs } : {}),
              },
              prewarm.sessionId,
              undefined,
              undefined,
              options?.telemetrySeed,
            );
            if (ack.status === "accepted") {
              settleCommandBinding();
              prewarm.promote();
              handleDraftSessionCreated(
                prewarm.sessionId,
                groupedDraftTaskAtSend,
                createSourceAtSend,
                ack.commandId,
              );
              return;
            }
            // failed ACK 也可能发生在 runtime 已启动、但 TurnStarted projection commit
            // 超时之后；模型工具副作用无法靠 failed ACK 回滚，不能自动换 command 重跑。
            logger.warn(
              `[v4-draft-prewarm] 预热会话首发未 accepted（${ack.reasonCode ?? ack.status}），禁止自动重发`,
            );
            throw new Error(ack.reasonCode ?? "预热会话首发未 accepted");
          } catch (error) {
            if (isProviderNotReadyError(error)) throw error;
            if (readyAttachments.length > 0) throw error;
            // Bug 原因：transport error 不能证明 Agent 没有 admission；failed ACK 也可能
            // 晚于 runtime 启动和工具副作用。旧逻辑统一 discard 预热会话并自动
            // createSession(firstInput)，会把同一次提交跑两遍。保留 pending 生命周期和
            // command 对账线索，异常交给 composer 保留草稿，禁止自动换 command 重发。
            logger.warn(
              `[v4-draft-prewarm] 预热会话首发未确认成功，保留原 command 禁止自动重发: ${String(error)}`,
            );
            throw error;
          }
        }
        // fallback：无预热（创建失败/已丢弃）时现场建会话。草稿已选 config 随
        // createSession 携带（CLI 归并请求与 runtime 缺省，首发即用草稿选择）。
        // fallback 有 prewarm 投影时必须以 Agent 当前配置为 base；只有从未拿到投影
        // 才使用冻结的初始化元组。否则 provider fallback 后会把 localStorage 旧模型重新写回。
        const draftConfigPayload = buildDraftCreateConfigPayload(
          {
            ...draftConfigRef.current,
            modelSelection: submission.modelSelection,
          },
          appFollowupMode,
          // 会话语言在创建这一刻快照，之后改全局界面语言不影响这个会话。
          locale,
        );
        // 无预热回落路径：没有预热会话可 attach，隔离意图随 createSession.config
        // 一次性携带（CLI 建树失败会拒绝整个 createSession 并清理草稿会话）。
        const draftAgentWorktreeBranch = agentWorktreeIntentBranchRef.current;
        const draftCreateConfig = draftAgentWorktreeBranch
          ? {
              ...(draftConfigPayload.config ?? {}),
              agentWorktree: { branch: draftAgentWorktreeBranch },
            }
          : draftConfigPayload.config;
        if (readyAttachments.length === 0 && !sharedContextRefs?.length) {
          const ack = await dispatchSubmissionCommand(
            "createSession",
            {
              workspaceId: workspaceKey,
              firstInput: {
                text: effectiveText,
                ...submission,
                ...commandBindingExecutionOnly(submission),
              },
              ...(draftCreateConfig ? { config: draftCreateConfig } : {}),
            },
            null,
            undefined,
            undefined,
            options?.telemetrySeed,
            undefined,
            createSourceAtSend,
          );
          if (ack.status !== "accepted") {
            throw new Error(ack.reasonCode ?? "createSession 被拒绝");
          }
          const result = ack.result;
          if (!result || result.type !== "createSession") {
            throw new Error("createSession 缺少 sessionId");
          }
          if (draftAgentWorktreeBranch) {
            onAgentWorktreeIntentConsumed?.();
          }
          settleCommandBinding();
          handleDraftSessionCreated(
            result.sessionId,
            groupedDraftTaskAtSend,
            createSourceAtSend,
            ack.commandId,
          );
          return;
        }
        // 本地 desktop localPath 是零拷贝 ready，不依赖 attachment transaction；极短窗口内
        // 预热 session 可能还未返回。此时仍可先创建空 session，再提交现成 ref，发送点击内
        // 不做任何附件上传，也不会让非 ready 附件绕过 composer 门禁。
        const createAck = await dispatchSubmissionCommand(
          "createSession",
          {
            workspaceId: workspaceKey,
            ...(draftCreateConfig ? { config: draftCreateConfig } : {}),
          },
          null,
        );
        if (createAck.status !== "accepted") {
          throw new Error(createAck.reasonCode ?? "createSession 被拒绝");
        }
        const createResult = createAck.result;
        if (!createResult || createResult.type !== "createSession") {
          throw new Error("createSession 缺少 sessionId");
        }
        if (draftAgentWorktreeBranch) {
          onAgentWorktreeIntentConsumed?.();
        }
        const newSessionId = createResult.sessionId;
        const sendAck = await dispatchSubmissionCommand(
          "sendText",
          {
            text: effectiveText,
            attachments: readyAttachments,
            ...submission,
            ...commandBindingExecutionOnly(submission),
            ...(sharedContextRefs?.length ? { context_refs: sharedContextRefs } : {}),
          },
          newSessionId,
          undefined,
          undefined,
          options?.telemetrySeed,
        );
        if (sendAck.status !== "accepted") {
          throw new Error(sendAck.reasonCode ?? "sendText 被拒绝");
        }
        settleCommandBinding();
        handleDraftSessionCreated(
          newSessionId,
          groupedDraftTaskAtSend,
          createSourceAtSend,
          sendAck.commandId,
        );
        return;
      }
      // 附件 ref 已在 composer 预传状态机中收口。
      const ack = await dispatchSubmissionCommand(
        "sendText",
        {
          text: effectiveText,
          ...submission,
          ...commandBindingExecutionOnly(submission),
          ...(readyAttachments.length > 0 ? { attachments: readyAttachments } : {}),
          ...(options?.requestedDelivery
            ? {
                // 立即发送曾先投影 QueueItem，再等待二次
                // sendQueuedNow，导致队列中间态外泄且输入框延迟清空。现在由
                // CLI 原子 stop + start，accepted ACK 即是 Composer 清空边界。
                requestedDelivery: options.requestedDelivery,
              }
            : {}),
          ...(heldQueueDisposition ? { heldQueueDisposition } : {}),
          ...(expectedHeldQueueItemIds ? { expectedHeldQueueItemIds } : {}),
          ...(sharedContextRefs?.length ? { context_refs: sharedContextRefs } : {}),
        },
        sessionId,
        undefined,
        undefined,
        options?.telemetrySeed,
      );
      if (ack.reasonCode === "guard.heldQueueConfirmationStale") {
        return "confirmationRequired" as const;
      }
      if (ack.status !== "accepted") {
        throw new Error(ack.reasonCode ?? "sendText 被拒绝");
      }
      settleCommandBinding();
      if (heldQueueDisposition === "clearQueueAndSend") {
        settleCurrentQueueInputs(sessionId);
      }
    },
    [
      dispatchCommand,
      recommendStartPlan,
      captureAcceptedModelSelection,
      clearCommandBinding,
      composerDraftRef,
      dispatchSlashCommand,
      ensureDraftModelReadyForSend,
      availableSelectionSideSlashCommandNames,
      appSlashCommands,
      appFollowupMode,
      handleDraftSessionCreated,
      reportDraftCreated,
      handleDraftSwitchMode,
      handleOpenSelectionSideConversationWithPrompt,
      intl,
      locale,
      lease,
      resolveInitialDraftConfig,
      createSubmissionFromComposer,
      sessionId,
      settleCurrentQueueInputs,
      workspaceIdentity,
      workspaceKey,
      workspacePath,
    ],
  );

  const dispatchSendText = useCallback(
    (text: string, options?: ConversationComposerSendOptions) => {
      const createSource = useZCodeSessionStore
        .getState()
        .getWorkspaceState(workspacePath, workspaceIdentity).draftCreateSource;
      const submissionOptions = {
        ...options,
        submission:
          options?.submission === undefined ? createSubmissionFromComposer() : options.submission,
      };
      // followupMode 仍通过 Session CAS 同步；模型和模式已封装进 Submission，不再
      // 依赖“配置命令先到、sendText 后到”的跨命令时序。
      return configCommandBarrier.enqueue(async () => {
        try {
          return await dispatchSendTextAfterConfig(text, submissionOptions, createSource);
        } catch (error) {
          if (sessionId === null && isProviderNotReadyError(error)) {
            // UI 预检查与 Host getClient 之间 registry 仍可能失效。竞态命中时收敛成
            // 同一个正常等待态，不走异常发送路径，也不清空 composer。
            markDraftProviderNotReady();
            return "blocked" as const;
          }
          throw error;
        }
      });
    },
    [
      configCommandBarrier,
      createSubmissionFromComposer,
      dispatchSendTextAfterConfig,
      markDraftProviderNotReady,
      sessionId,
      workspacePath,
      workspaceIdentity,
    ],
  );

  const focusTimelineToLatest = useCallback(() => {
    timelineScrollToBottomRef.current?.();
  }, []);

  const handleSendText = useCallback(
    async (
      text: string,
      options?: ConversationComposerSendOptions,
    ): Promise<ConversationComposerSendResult> => {
      // 发送前冻结本次 admission 预期：command ACK 回来时 projection 可能已经切到 running，
      // 不能用更新后的 enqueue mode 反推刚提交的 prompt 是否原本立即发送。
      const shouldFocusLatest = shouldFocusTimelineAfterComposerSend({
        draftMode: sessionId === null,
        inputRoutingMode: snapshotRef.current?.inputRouting.mode ?? null,
        heldQueueDisposition: options?.heldQueueDisposition,
      });
      try {
        const sendResult = await dispatchSendText(text, options);
        if (sendResult === "blocked" || sendResult === "confirmationRequired") {
          return sendResult;
        }
        setSendSubmissionError(null);
        if (shouldFocusLatest) {
          focusTimelineToLatest();
        }
        return "sent";
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const runtimeModelUnavailable = detail.includes("provider.notInRegistry");
        // 模型组失败（docs/specs/model-group.md）：admission 拒绝只按 reasonCode 抛到这里，
        // 需要映射成用户能行动的文案；组意图保留在草稿，失败不改选择。
        const modelGroupFailure =
          detail === "modelGroup.deleted"
            ? intl.formatMessage({ id: "chat.modelGroup.sendFailedDeleted" })
            : detail === "modelGroup.noMembers"
              ? intl.formatMessage({ id: "chat.modelGroup.sendFailedNoMembers" })
              : null;
        // 首发前 switchModelConfig 失败只会抛回 Composer；Composer 为了保留草稿
        // 仅写日志，不会生成 snapshot.control.lastError，用户看到的结果就是“点击没反应”。
        // 这里把 admission 前失败收口为 pane-local 错误横幅，不改变 desktop continuous 或
        // Web remote replayable 的发送/恢复语义，草稿仍由 Composer 原路径保留。
        setSendSubmissionError({
          code: runtimeModelUnavailable ? "ZCODE_RUNTIME_MODEL_UNAVAILABLE" : "SEND_FAILED",
          message: runtimeModelUnavailable
            ? detail
            : (modelGroupFailure ?? intl.formatMessage({ id: "chat.error.sendFailed" })),
          detail,
          ...(sessionId ? { taskId: sessionId } : {}),
        });
        throw error;
      }
    },
    [dispatchSendText, focusTimelineToLatest, intl, sessionId],
  );

  const handleComposerDraftStateChange = useCallback(
    (state: { hasContent: boolean; busy: boolean }) => {
      composerDraftStateRef.current = state;
    },
    [],
  );
  const clearQueueEditOperation = useCallback(() => {
    queueEditOperationRef.current = null;
    setQueueEditOperation(null);
  }, []);
  const handleComposerRestoreApplied = useCallback(
    (requestId: number) => {
      // 预览 URL 的所有权交给 composer 附件 store：chip 被移除或附件区被清空时
      // 由既有的 revokeChatComposerAttachment 路径回收，这里不再撤销。
      if (pendingRestorePreviewsRef.current?.requestId === requestId) {
        pendingRestorePreviewsRef.current = null;
      }
      setComposerRestoreRequest((current) => (current?.requestId === requestId ? null : current));
      clearQueueEditOperation();
    },
    [clearQueueEditOperation],
  );

  const handleFork = useCallback(
    (target: ConversationRowTarget) => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return;
      // forkAssistant 仍携带当前投影 revision 作审计；准入不以它相等为前提，
      // 否则父会话运行中 Fork 已完成的旧消息会被全局 revision 推进误判为 stale。
      // fork 是「延续对话 + 重新加载环境」的新会话：语言随 fork 重新快照当前界面语言，
      // 不继承父会话——与 MCP/subagent 等 fork 时重新加载的环境配置同一语义。
      void dispatchCommand(
        "forkAssistant",
        { target, language: locale },
        sessionId,
        current.revision,
        current.logEpoch,
      )
        .then((ack) => {
          if (ack.status !== "accepted" && ack.status !== "duplicate") {
            // reasonCode 只是 fault 命名空间（如 fault.command.executionFailed），
            // message 才携带具体失败原因；诊断优先展示后者。
            const detail = ack.message ?? ack.reasonCode ?? ack.status;
            logger.warn(`[v4-pane] fork 被拒绝: ${ack.status} ${detail}`);
            toast(intl.formatMessage({ id: "chat.message.fork.failed" }, { error: detail }));
            return;
          }
          if (ack.result?.type === "forkAssistant") {
            // 原地切到 child session（与新建会话同一选择路径）。
            onSessionCreated?.(ack.result.sessionId);
          }
        })
        .catch((error: unknown) => {
          const detail = error instanceof Error ? error.message : String(error);
          logger.warn("[v4-pane] fork 提交失败", { error: detail });
          toast(intl.formatMessage({ id: "chat.message.fork.failed" }, { error: detail }));
        });
    },
    [dispatchCommand, intl, locale, onSessionCreated, sessionId],
  );

  const handleEdit = useCallback(
    async (
      target: ConversationRowTarget,
      newText: string,
      attachments?: readonly AttachmentRef[],
      workspaceMode: "preserve" | "rewind" = "preserve",
      // 执行参数覆盖（specs/message-history-edit.md 规则 5-7）：编辑卡控件缺省
      // 当年值，未改动时与继承等价；payload 缺省字段由 CLI 按「继承当年值」处理。
      overrides?: {
        mode?: UserInputRow["admissionMode"];
        modelSelection?: UserInputRow["admissionModelSelection"];
        // 模型组身份（docs/specs/model-group.md）：与 modelSelection 互斥，编辑卡
        // 二选一带出；CLI 在 rewind 之前裁决组，失败即拒绝。
        modelGroupIntent?: UserInputRow["admissionModelGroupIntent"];
        // 文件回滚冲突策略（specs/message-history-edit.md 规则 26）：仅 workspaceMode
        // = rewind 且弹窗判定「仍然恢复文件并重发」时传 overwrite；缺省 block。
        fileRewindConflict?: "block" | "overwrite";
      },
    ) => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return false;
      if (!newText.trim() && (!attachments || attachments.length === 0)) {
        logger.warn("[v4-pane] edit 跳过：行内编辑内容为空且无附件");
        return false;
      }
      const ack = await dispatchCommand(
        "editUserQuery",
        {
          target,
          newText,
          workspaceMode,
          // editUserQuery 的 attachments 缺省表示保留 canonical 原附件；
          // 只有显式透传 []，CLI 才能区分“用户删除全部”与“调用方未修改附件”。
          ...(attachments ? { attachments: [...attachments] } : {}),
          ...(overrides?.mode ? { mode: overrides.mode } : {}),
          // 组意图与具体模型互斥（协议 superRefine 同款校验）：编辑卡二选一带出。
          ...(overrides?.modelGroupIntent ? { modelGroupIntent: overrides.modelGroupIntent } : {}),
          ...(overrides?.modelSelection ? { modelSelection: overrides.modelSelection } : {}),
          ...(overrides?.fileRewindConflict
            ? { fileRewindConflict: overrides.fileRewindConflict }
            : {}),
        },
        sessionId,
        current.revision,
        current.logEpoch,
      );
      if (ack.status !== "accepted" && ack.status !== "duplicate") {
        logger.warn(`[v4-pane] edit 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
        return false;
      }
      // fork ACK 只做旧协议解码兼容；新 edit 永不导航 child。blocked 由行内冲突弹窗处理。
      return ack;
    },
    [dispatchCommand, sessionId],
  );

  const dispatchRetryTurn = useCallback(
    async (target: ConversationRowTarget): Promise<CommandAck> => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) {
        throw new Error("retryTurn 缺少当前 session 投影");
      }
      // retryTurn 是 CAS 命令：baseRevision 取当前投影 revision。
      return dispatchCommand(
        "retryTurn",
        { target },
        sessionId,
        current.revision,
        current.logEpoch,
      );
    },
    [dispatchCommand, sessionId],
  );

  const handleRetry = useCallback(
    (target: ConversationRowTarget) => {
      void dispatchRetryTurn(target)
        .then((ack) => {
          if (ack.status !== "accepted") {
            logger.warn(`[v4-pane] retry 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
          }
        })
        .catch((error: unknown) => {
          logger.warn("[v4-pane] retry 提交失败", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
    },
    [dispatchRetryTurn],
  );

  const handleAssistantFeedback = useCallback(
    async (
      target: ConversationRowTarget,
      feedback: "like" | "dislike" | null,
    ): Promise<boolean> => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return false;
      const ack = await dispatchCommand(
        "setAssistantFeedback",
        { target, feedback },
        sessionId,
        current.revision,
        current.logEpoch,
      );
      const accepted = ack.status === "accepted" || ack.status === "duplicate";
      if (!accepted) {
        logger.warn(`[v4-pane] assistant 反馈被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
      }
      return accepted;
    },
    [dispatchCommand, sessionId],
  );

  const handleDeleteQueueItem = useCallback(
    (queueItemId: string) => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return;
      const sourceCommandId = current.queue.items.find(
        (item) => item.queueItemId === queueItemId,
      )?.sourceCommandId;
      void dispatchCommand("deleteQueueItem", { queueItemId }, sessionId, current.revision).then(
        (ack) => {
          if (ack.status !== "accepted" && ack.status !== "noop") {
            logger.warn(`[v4-pane] deleteQueueItem 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
            return;
          }
          if (sourceCommandId) pendingCommandRegistry.settle(sessionId, sourceCommandId);
        },
      );
    },
    [dispatchCommand, sessionId],
  );

  const handleEditQueueItem = useCallback(
    async (queueItemId: string): Promise<void> => {
      const current = snapshotRef.current;
      if (!sessionId || current === null || queueEditOperationRef.current) return;
      if (composerDraftStateRef.current.hasContent || composerDraftStateRef.current.busy) {
        toast(intl.formatMessage({ id: "chat.queue.editDraftConflict" }));
        return;
      }
      const restoreTarget = resolveQueuedComposerRestore(current, queueItemId);
      if (!restoreTarget) {
        logger.warn(`[v4-pane] queue 撤回编辑跳过：queue item 不存在或不可编辑 ${queueItemId}`);
        return;
      }
      const operation = { queueItemId, sessionId, workspaceKey };
      queueEditOperationRef.current = operation;
      setQueueEditOperation(operation);
      const requestId = nextComposerRestoreRequestIdRef.current++;
      let attachmentPreviews: Map<string, string> | null = null;
      try {
        // 预览必须在删除队列项之前读回：队列项被删除后 CLI 不再持有这些引用，
        // 读取授权随即失效（见 docs/specs/conversation-queue-edit-attachment-preview.md）。
        attachmentPreviews = await prepareSessionAttachmentPreviews({
          attachments: restoreTarget.attachments,
          readAttachment: attachmentRead,
          sessionId,
        });
        // 上一轮若还有未交付的预览，先回收，避免 blob URL 泄漏。
        if (pendingRestorePreviewsRef.current) {
          revokeSessionAttachmentPreviews(pendingRestorePreviewsRef.current.previews);
        }
        pendingRestorePreviewsRef.current = { requestId, previews: attachmentPreviews };
        const ack = await dispatchCommand(
          "deleteQueueItem",
          { queueItemId },
          sessionId,
          restoreTarget.baseRevision,
        );
        if (!shouldRestoreQueuedComposerFromAck(ack.status)) {
          logger.warn(`[v4-pane] queue 撤回编辑被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
          toast(intl.formatMessage({ id: "chat.queue.editRestoreFailed" }));
          revokeSessionAttachmentPreviews(attachmentPreviews);
          pendingRestorePreviewsRef.current = null;
          clearQueueEditOperation();
          return;
        }
        pendingCommandRegistry.settle(sessionId, restoreTarget.sourceCommandId);
        const currentBinding = composerBindingRef.current;
        if (
          currentBinding.sessionId !== sessionId ||
          currentBinding.workspaceKey !== workspaceKey
        ) {
          // delete ACK 异步返回时 pane 可能已切 task；旧实现若直接 setText，
          // 会把原 session 的 queue payload 写进新 task。权威删除保留，但本地恢复必须放弃。
          logger.warn("[v4-pane] queue 撤回编辑未恢复：ACK 返回前 composer 已切换", {
            queueItemId,
            sessionId,
            workspaceKey,
          });
          revokeSessionAttachmentPreviews(attachmentPreviews);
          pendingRestorePreviewsRef.current = null;
          clearQueueEditOperation();
          return;
        }
        setComposerRestoreRequest({
          requestId,
          sessionId,
          workspaceKey,
          inputKind: restoreTarget.inputKind,
          text: restoreTarget.text,
          attachments: restoreTarget.attachments,
          attachmentPreviews,
          config: restoreTarget.config,
        });
      } catch (error) {
        logger.warn("[v4-pane] queue 撤回编辑命令失败", error);
        toast(intl.formatMessage({ id: "chat.queue.editRestoreFailed" }));
        if (attachmentPreviews) {
          revokeSessionAttachmentPreviews(attachmentPreviews);
          if (pendingRestorePreviewsRef.current?.previews === attachmentPreviews) {
            pendingRestorePreviewsRef.current = null;
          }
        }
        clearQueueEditOperation();
      }
    },
    [attachmentRead, clearQueueEditOperation, dispatchCommand, intl, sessionId, workspaceKey],
  );

  const handleSendQueuedNow = useCallback(
    (queueItemId: string) => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return;
      // 用户明确点击“立即发送”时，视觉意图等价于点击“滚动到底部”；command 的
      // reserve/stop/promote 生命周期仍由 CLI 裁决，不把滚动状态混入协议。
      focusTimelineToLatest();
      void dispatchCommand("sendQueuedNow", { queueItemId }, sessionId, current.revision)
        .then((ack) => {
          if (ack.status !== "accepted" && ack.status !== "noop") {
            logger.warn(`[v4-pane] sendQueuedNow 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
            // 失败必须可见：此前只写日志，用户点「立即」无任何反应（队列卡死报告的
            // 核心体验）。reasonCode 由 Core 准入结果映射而来，按真实原因给文案。
            toast(intl.formatMessage({ id: sendNowFailureMessageId(ack.reasonCode) }));
          }
        })
        .catch((error: unknown) => {
          // 通信失败同样必须可见（此前是 unhandled rejection，点「立即」无任何反应）：
          // dispatchCommand 已把传输断开包装成带本地化文案的 Error（未发送/结果未知），
          // 直接展示其消息；非 Error 抛出回落通用提示。
          logger.warn(`[v4-pane] sendQueuedNow 提交失败: ${String(error)}`);
          toast(
            error instanceof Error && error.message
              ? error.message
              : intl.formatMessage({ id: "chat.queue.sendNowFailed.generic" }),
          );
        });
    },
    [dispatchCommand, focusTimelineToLatest, intl, sessionId],
  );

  const handleReorderQueueItem = useCallback(
    (queueItemId: string, beforeQueueItemId: string | null) => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return;
      void dispatchCommand(
        "reorderQueueItem",
        { queueItemId, beforeQueueItemId },
        sessionId,
        current.revision,
      ).then((ack) => {
        if (ack.status !== "accepted" && ack.status !== "noop") {
          logger.warn(`[v4-pane] reorderQueueItem 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
        }
      });
    },
    [dispatchCommand, sessionId],
  );

  const handleResumeQueue = useCallback(async () => {
    const current = snapshotRef.current;
    if (!sessionId || !current || current.queue.autoDrain || current.queue.items.length === 0) {
      return;
    }
    try {
      const ack = await dispatchCommand(
        "setAutoDrain",
        { autoDrain: true },
        sessionId,
        current.revision,
      );
      if (ack.status !== "accepted" && ack.status !== "noop") {
        logger.warn(`[v4-pane] 恢复暂停队列被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
        toast(intl.formatMessage({ id: "chat.queue.resumeFailed" }));
      }
    } catch (error) {
      // 通信失败必须可见（此前 await 异常会变成 unhandled rejection）：传输断开
      // 的 Error 自带本地化文案（未发送/结果未知），非 Error 抛出回落通用提示。
      logger.warn(`[v4-pane] 恢复队列提交失败: ${String(error)}`);
      toast(
        error instanceof Error && error.message
          ? error.message
          : intl.formatMessage({ id: "chat.queue.resumeFailed" }),
      );
    }
  }, [dispatchCommand, intl, sessionId]);

  // 配置面 CAS 命令的 stale 重试。模型→思考深度→模式连续操作时，前一条命令的
  // revision bump 可能尚未回流到本地投影，直接用本地 revision 会被 CAS 判 stale。
  // stale ack 带 revisionAtDecision（CLI 当前 revision），用它重试即可收敛（有界 3 次）。
  // m5：目标 = effective session（已绑定会话或草稿预热会话）；投影必须与目标
  // 同源（snapshot.sessionId 校验），防止预热切换瞬间用错 revision。
  const dispatchConfigCas = useCallback(
    async (
      type: CommandType,
      payload: Record<string, unknown>,
      options?: { initialBaseRevision?: number; targetSessionId?: string },
    ): Promise<CommandAck | null> => {
      const targetSessionId =
        options?.targetSessionId ?? sessionId ?? prewarmBindingRef.current?.sessionId ?? null;
      const current = snapshotRef.current;
      if (!targetSessionId) {
        recordV4CommandAck({
          type: `ui:${type}`,
          status: "skipped",
          reasonCode: "no-session",
          at: Date.now(),
        });
        return null;
      }
      // draft 预热会话已经创建、snapshot 尚未投影时，旧逻辑直接跳过
      // 配置 CAS；首发随后沿用 runtime 的 build 缺省。CAS 本身支持 stale revision
      // 回包重试，因此无 snapshot 时从 0 起步也能确定收敛，不能把“未投影”当成功。
      let baseRevision =
        options?.initialBaseRevision ??
        (current?.sessionId === targetSessionId ? current.revision : 0);
      let lastAck: CommandAck | null = null;
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          const ack = await dispatchCommand(type, payload, targetSessionId, baseRevision);
          lastAck = ack;
          if (ack.status === "stale") {
            baseRevision = ack.revisionAtDecision;
            continue;
          }
          if (ack.status !== "accepted" && ack.status !== "noop") {
            logger.warn(`[v4-pane] ${type} 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
          }
          return ack;
        }
        logger.warn(`[v4-pane] ${type} 连续 stale，放弃重试`);
        return lastAck;
      } catch (error) {
        if (isProviderNotReadyError(error)) {
          // provider readiness 竞态被配置 CAS 吞成 null 后，首发会改写成
          // missing-ack，草稿页无法恢复成模型配置引导。确定性启动门禁必须原样上抛。
          throw error;
        }
        // 生产 renderer 日志关闭，异常也进 ack 调试缓冲，避免静默丢失。
        recordV4CommandAck({
          type: `ui:${type}`,
          status: "dispatch-error",
          reasonCode: String(error),
          at: Date.now(),
        });
        logger.warn(`[v4-pane] ${type} 失败: ${String(error)}`);
        return null;
      }
    },
    [dispatchCommand, sessionId],
  );
  const telemetryDraftConfig = draftConfig;
  const ensureDraftPrewarmConfigBeforeSend = useCallback(
    async (targetSessionId: string) => {
      // followupMode 仍是 Session 行为设置；模型与模式属于本次 Submission，随 sendText
      // 原子提交，不能在发送前通过 CAS 改写共享 Session。
      const desiredConfig = buildDraftCreateConfigPayload(
        draftConfigRef.current,
        appFollowupMode,
      ).config;
      if (!desiredConfig) return;
      const projectedConfig =
        snapshotRef.current?.sessionId === targetSessionId ? snapshotRef.current.config : null;

      const requireAcceptedConfigAck = (type: CommandType, ack: CommandAck | null) => {
        if (
          ack &&
          (ack.status === "accepted" || ack.status === "noop" || ack.status === "duplicate")
        ) {
          return;
        }
        throw new Error(
          `${type} 未在首发前收敛: ${ack?.status ?? "missing-ack"} ${ack?.reasonCode ?? ""}`,
        );
      };

      if (
        desiredConfig.followupMode &&
        desiredConfig.followupMode !== projectedConfig?.followupMode
      ) {
        const ack = await dispatchConfigCas(
          "setFollowupMode",
          { mode: desiredConfig.followupMode },
          { targetSessionId },
        );
        requireAcceptedConfigAck("setFollowupMode", ack);
      }
    },
    [appFollowupMode, dispatchConfigCas, draftConfigRef],
  );
  ensureDraftPrewarmConfigBeforeSendRef.current = ensureDraftPrewarmConfigBeforeSend;

  const followupModeSyncKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const targetSessionId = sessionId ?? prewarmSessionId;
    if (!targetSessionId || !appFollowupMode || snapshotRevision === null) return;
    if (snapshotSessionId !== targetSessionId) return;
    if (snapshotFollowupMode === appFollowupMode) {
      followupModeSyncKeyRef.current = `${targetSessionId}:${appFollowupMode}:synced`;
      return;
    }
    const syncKey = `${targetSessionId}:${appFollowupMode}:${snapshotRevision}`;
    if (followupModeSyncKeyRef.current === syncKey) return;
    followupModeSyncKeyRef.current = syncKey;
    // 交互行为的用户事实源是 app 设置页；v4 投影 followupMode 只是
    // CLI/runtime 同步结果。这里把设置变更补发成既有 setFollowupMode 命令，
    // 避免 composer 再暴露一个同义“追加模式”入口造成上下游分叉。
    void configCommandBarrier.enqueue(() =>
      dispatchConfigCas("setFollowupMode", { mode: appFollowupMode }),
    );
  }, [
    appFollowupMode,
    configCommandBarrier,
    dispatchConfigCas,
    prewarmSessionId,
    sessionId,
    snapshotFollowupMode,
    snapshotRevision,
    snapshotSessionId,
  ]);

  // Composer 选择表达“下一次提交”。点击只更新 renderer intent；Session Selection
  // 在 Submission 真正开跑（Guide 为下一次 model-step）时由 CLI/Core 更新。
  const handleSelectModel = useCallback(
    (modelProvider: string, model: string, sourceModel: ModelSelectionSource | null) => {
      const resolvedProvider =
        modelProvider || draftConfigRef.current.provider || sourceModel?.provider || "";
      logger.debug("[v4-pane] onSelectModel", {
        modelProvider: resolvedProvider,
        model,
        branch: "composer-submission-intent",
      });
      handleDraftSelectModel(resolvedProvider, model);
    },
    [draftConfigRef, handleDraftSelectModel],
  );

  const handleSelectThought = useCallback(
    (thought: string, _modelContext: { provider: string; model: string }) => {
      handleDraftSelectThought(thought);
    },
    [handleDraftSelectThought],
  );

  // 模式与模型一样属于下一次 Submission；选择时只更新 Composer。
  const handleSwitchMode = useCallback(
    (mode: string) => {
      handleDraftSwitchMode(mode);
    },
    [handleDraftSwitchMode],
  );

  // 选模型组（docs/specs/model-group.md）：菜单点组只写组意图草稿；钉死成员与默认档
  // 在发送 admission 由 CLI 裁决，Renderer 不做可用性预判。
  const handleSelectModelGroup = useCallback(
    (groupId: string, groupName: string) => {
      handleDraftSelectModelGroup(groupId, groupName);
    },
    [handleDraftSelectModelGroup],
  );

  // 计划卡「执行计划」：目标档由快照/草稿按 spec 优先级解析（不硬编码 yolo、不读历史），
  // 再在同一同步栈内先切档后发送——dispatchSendText 用 draftConfigRef 冻结本次 submission，
  // 分两帧会让发送带上旧的计划档。点击时经 ref 读最新快照与草稿，避免旧闭包。
  // 正文与按钮文案取同一个 key，随界面语言走。目标档随同一次 sendText 上行，不单独切档。
  const handleExecutePlan = useCallback(() => {
    // 一次在途动作一次提交（docs/specs/plan-card-execute.md 规则 24）：上一份提交未落定
    // 或确认弹窗开着时，点击不再产生第二份提交。
    if (planExecutionInFlight || heldQueueSendConfirmation.request !== null) return;
    const executedAtSessionId = sessionIdRef.current;
    const executedAtLogEpoch = snapshotRef.current?.logEpoch ?? null;
    const start = executePlanSubmission({
      snapshotConfig: snapshotRef.current?.config,
      draftMode: draftConfigRef.current.mode,
      switchMode: handleSwitchMode,
      sendText: () => handleSendText(intl.formatMessage({ id: "planTool.panel.execute" })),
    });
    setPlanExecutionInFlight(true);
    const buildConfirmationRequest = (
      queueItemIds: readonly string[],
    ): HeldQueueSendConfirmationRequest => ({
      queueItemIds,
      continueWithDisposition: (disposition) =>
        handleSendText(intl.formatMessage({ id: "planTool.panel.execute" }), {
          heldQueueDisposition: disposition,
          expectedHeldQueueItemIds: queueItemIds,
        }).then((result) => {
          if (result === "confirmationRequired") {
            // stale 重确认：队列在用户确认期间被跨端增删，用最新投影替换请求，
            // 要求基于新队列再确认一轮（与 Composer 路径同形）。
            const latestIds =
              snapshotRef.current?.queue.items.map((item) => item.queueItemId) ?? [];
            heldQueueSendConfirmation.replace(buildConfirmationRequest(latestIds));
            return;
          }
          if (result === "blocked") {
            // 提交结果不静默（规则 61）：blocked 没有草稿可回滚，复用 pane-local 横幅。
            setSendSubmissionError({
              code: "SEND_FAILED",
              message: intl.formatMessage({ id: "chat.error.sendFailed" }),
              ...(sessionId ? { taskId: sessionId } : {}),
            });
          }
          // sent：消息进时间线即呈现；blocked：横幅呈现。两者都关闭弹窗。
          heldQueueSendConfirmation.replace(null);
        }),
      cancel: () => undefined,
    });
    void start.outcome.then((outcome) => {
      // 任何结果都解除在途窗口；确认路径的互斥由 heldQueueSendConfirmation 接管。
      setPlanExecutionInFlight(false);
      // 迟到守卫：结果回来时已切会话/快照代际，横幅与确认都不再对当前 pane 生效。
      if (
        sessionIdRef.current !== executedAtSessionId ||
        (snapshotRef.current?.logEpoch ?? null) !== executedAtLogEpoch
      ) {
        return;
      }
      if (outcome.status === "error" || outcome.status === "blocked") {
        setSendSubmissionError({
          code: "SEND_FAILED",
          message: intl.formatMessage({ id: "chat.error.sendFailed" }),
          // error 才有异常 detail；blocked 是正常拒绝路径。
          ...(outcome.status === "error" ? { detail: outcome.message } : {}),
          ...(sessionId ? { taskId: sessionId } : {}),
        });
        return;
      }
      if (outcome.status === "confirmationRequired") {
        const queueItemIds = snapshotRef.current?.queue.items.map((item) => item.queueItemId) ?? [];
        heldQueueSendConfirmation.replace(buildConfirmationRequest(queueItemIds));
      }
      // sent：handleSendText 成功路径已清横幅并聚焦时间线，无需额外呈现。
    });
  }, [
    draftConfigRef,
    handleSendText,
    handleSwitchMode,
    heldQueueSendConfirmation,
    intl,
    planExecutionInFlight,
    sessionId,
  ]);

  useEffect(() => {
    executePlanHandlerRef.current = handleExecutePlan;
    return () => {
      executePlanHandlerRef.current = null;
    };
  }, [handleExecutePlan]);

  // context usage 面板的压缩入口（命令文本 = "/compact"，复用 slash 解析路径）。
  const handleSendCompressionCommand = useCallback(
    (command: string) => {
      if (!sessionId) return;
      const parsed = parseV4VisibleSlashCommand(command);
      if (!parsed) return;
      void dispatchSlashCommand(parsed, sessionId, snapshotRef.current?.revision, undefined);
    },
    [dispatchSlashCommand, sessionId],
  );

  // 误停排障需要区分按钮与快捷键；普通 info 在生产禁用，必须走生命周期日志。
  const handleStop = useCallback(
    (source: "button" | "shortcut") => {
      const current = snapshotRef.current;
      if (!sessionId || lease?.sessionId !== sessionId || !current?.control.canStop) {
        logger.lifecycle.info("[v4-pane] stop 命令被跳过（无可停执行）", {
          source,
          sessionId: sessionId ?? "",
        });
        return;
      }
      const foregroundExecutionId = current.control.activeWorks.find(
        (work) => work.foregroundExecutionId,
      )?.foregroundExecutionId;
      logger.lifecycle.info("[v4-pane] stop 命令发出", {
        source,
        sessionId,
        foregroundExecutionId: foregroundExecutionId ?? "",
      });
      const onStopAck = lease.store.captureStopAck(foregroundExecutionId);
      void dispatchCommand(
        "stop",
        foregroundExecutionId ? { expectedForegroundExecutionId: foregroundExecutionId } : {},
        sessionId,
      )
        .then(onStopAck)
        .catch((error) => {
          logger.lifecycle.warn(`[v4-pane] stop 失败: ${String(error)}`);
        });
    },
    [dispatchCommand, lease, sessionId],
  );

  const handlePauseGoal = useCallback(() => {
    const current = snapshotRef.current;
    if (!sessionId || !current?.availability.pauseGoal.allowed) return;
    void dispatchCommand("pauseGoal", {}, sessionId, current.revision).then((ack) => {
      if (ack.status !== "accepted" && ack.status !== "noop") {
        logger.warn(`[v4-pane] pauseGoal 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
      }
    });
  }, [dispatchCommand, sessionId]);

  const handleResumeGoal = useCallback(() => {
    const current = snapshotRef.current;
    if (!sessionId || !current?.availability.resumeGoal.allowed) return;
    void dispatchCommand("resumeGoal", {}, sessionId, current.revision).then((ack) => {
      if (ack.status !== "accepted" && ack.status !== "noop") {
        logger.warn(`[v4-pane] resumeGoal 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
      }
    });
  }, [dispatchCommand, sessionId]);

  // 停止生成快捷键：SessionPane 是 pane-local owner，只有当前 focused pane
  // 可以消费生效 binding；清除 stopGeneration 后不注册监听，停止按钮不受影响。
  useEffect(() => {
    if (!focused || readOnly) return;
    if (!sessionId || !snapshot?.control.canStop) return;
    if (stopGenerationBindings.length === 0) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!stopGenerationBindings.some((binding) => matchesShortcutBinding(event, binding))) return;
      if (shouldIgnoreStopGenerationShortcut(event)) return;
      event.preventDefault();
      handleStop("shortcut");
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [focused, handleStop, readOnly, sessionId, snapshot?.control.canStop, stopGenerationBindings]);

  // handleStop 带 source 参数（button / shortcut 两个调用点），但 ConversationComposer 是 memo：
  // 直接写 onStop={() => handleStop("button")} 每次 render 都换引用，memo 白做，而 composer
  // 恰好是每次输入都可能重渲染的组件。这里固定 button 版的引用，不动 handleStop 的双入口设计。
  const handleStopFromButton = useCallback(() => handleStop("button"), [handleStop]);

  const handleRetrySubscribe = useCallback(() => {
    void lease?.store.retry();
  }, [lease]);

  // loadOlder 触发（接近顶部自动预取）。store 内部单飞防重入。
  const handleLoadOlder = useCallback(() => {
    return lease?.store.loadOlder();
  }, [lease]);

  // 补页提交桥：store 的 loadOlder 只取数进 pendingOlder 缓冲，必须由这里转调
  // commitPendingOlder 才并入窗口、loadingOlder 才回落。「到顶且滚动已锁」的提交
  // 时机闸门在 Timeline 内部，SessionPane 只做无判定的转发；游标失效时返回
  // retry=true，由 Timeline 重新拉取。
  const handleCommitPendingOlder = useCallback((): PendingOlderCommitResult => {
    const store = lease?.store;
    return store ? store.commitPendingOlder() : { committed: false, retry: false };
  }, [lease]);

  const handleLoadAllOlder = useCallback(() => {
    return lease
      ? lease.store.loadAllOlder()
      : Promise.resolve({
          status: "stale" as const,
          logEpoch: snapshot?.logEpoch ?? "unknown",
        });
  }, [lease, snapshot?.logEpoch]);

  // 问题导航目录刷新：queryDirectoryRevision 递增（realUser query 增删/snapshot 整换）
  // 即重查。目录与窗口解耦——长会话的 rail 不再要求整段历史进 renderer。
  useEffect(() => {
    if (!sessionId || !lease?.store) return;
    void lease.store.refreshQueryDirectory().catch((error) => {
      logger.warn("[conversation-turn-navigator] 目录刷新失败", {
        error,
        sessionId,
      });
    });
  }, [lease, sessionId, state.queryDirectoryRevision]);

  // rail 跳转：目标行不在本窗口时先换窗（around 一次往返），再按 rowId 精确落点。
  // 换窗后 Timeline 的 windowEpoch 复位 prepend 块与滚动记忆，rAF 对齐循环等窗口
  // 到达后由 scrollToQuery 按已挂载 row 定位——这里只负责把窗口搬过去。
  const handleJumpToDirectoryEntry = useCallback(
    async (target: { rowId: number; turnId: string }) => {
      const store = lease?.store;
      if (!store) return;
      const windowRows = store.getState().snapshot?.rows.window ?? [];
      if (windowRows.some((row) => row.rowId === target.rowId)) {
        timelineScrollToQueryRef.current?.(target);
        return;
      }
      const moved = await store.loadWindowAround(target.rowId);
      if (!moved) return;
      timelineScrollToQueryRef.current?.(target);
    },
    [lease],
  );

  const handleOpenForegroundBash = useCallback(
    (work: ConversationStatusPanelTerminalWork) => {
      const currentSnapshot = lease?.store.getState().snapshot;
      if (!currentSnapshot || currentSnapshot.sessionId !== sessionId) return;
      const row = currentSnapshot.rows.window.find(
        (candidate) => candidate.rowId === work.anchorRowId,
      );
      // 点击时重新核对身份与生命周期，避免过期条目把已转后台的调用当作前台输出。
      if (
        row?.kind !== "toolCall" ||
        row.toolCallId !== work.workId ||
        row.status !== "running" ||
        row.backgrounded ||
        row.workId
      )
        return;
      timelineScrollToQueryRef.current?.({
        rowId: row.rowId,
        turnId: row.turnId,
        revealTool: true,
      });
    },
    [lease, sessionId],
  );

  // 向下补页（中部窗口未连尾部时）与回到尾部：只转发 store，触发时机在 Timeline 底边。
  const handleLoadNewer = useCallback(() => {
    return lease?.store.loadNewer();
  }, [lease]);
  const handleLoadTailWindow = useCallback(() => {
    return lease?.store.loadTailWindow();
  }, [lease]);

  useEffect(() => {
    if (!shareActive || !sessionId || !hasOlderRows(snapshot)) return;
    const key = `${sessionId}:${snapshot?.logEpoch ?? "unknown"}`;
    if (shareHydratedSessionRef.current === key) return;
    shareHydratedSessionRef.current = key;
    void handleLoadAllOlder().catch((error) => {
      shareHydratedSessionRef.current = null;
      logger.warn("[conversation-share] 补齐分享目录失败", { error });
    });
  }, [handleLoadAllOlder, sessionId, shareActive, snapshot]);

  // 「冷快照首轮不完整 → 自动补拉」这条旁路已退役：rowsRange 与尾窗按整轮交付，
  // 窗口首轮必带 turnHeader；补齐的唯一入口是 Timeline 的静默补齐循环
  // （折叠铺满一屏才挂载，见 conversation-timeline-turn-window-fill.md）。

  // subscribe ACK 会先把 store 置 live，initial snapshot 稍后才到；只看
  // status 会在无投影窗口提前启用编辑器。正式 session 必须等首个 snapshot 才可输入。
  // transport 断线时 store 可能仍保留旧 live 状态，必须同时关闭新 command 入口，
  // 否则用户会在 facade fail-closed 前创建新的 unknown 账本项。
  const connecting =
    !serviceConnection.rpcReady ||
    (sessionId !== null && (state.status === "connecting" || snapshot === null));
  const queueEditActiveForCurrentComposer =
    queueEditOperation?.sessionId === sessionId && queueEditOperation.workspaceKey === workspaceKey;
  const errored = sessionId !== null && state.status === "error";
  useSessionSubscriptionErrorTelemetry({
    supervisor: conversationTelemetry,
    sessionId,
    lastError: state.lastError,
    visible: errored && telemetryVisible && conversationTelemetryForegroundEnabled,
  });
  // retry 的产品裁决属于行级权威投影。这里仅提供命令能力，入口是否展示
  // 完全读取 row.actions.canRetry，禁止再用 pane phase 形成第二套 guard。
  // errored 是唯一的例外：transport 已断，此刻下发任何命令都会在 facade
  // fail-closed 前创建新的 unknown 账本项，行级命令入口随只读一起关闭；
  // 订阅恢复 live 后可用性仍完全读 row 投影，这里不做语义裁决。
  const retryActionsEnabled = !readOnly && !selectionSideChat && Boolean(sessionId) && !errored;
  // fork 可用性完全由 row.actions.canFork（CLI stable resolver 投影）裁决；pane 只提供命令回调。
  const forkActionsEnabled = !readOnly && !selectionSideChat && Boolean(sessionId) && !errored;
  // editUserQuery 已由 command 层防御 latest real user query，并在 running
  // 提交时先 stop barrier 再 rewind/rerun；UI 不应再用 completed gate 把入口整轮隐藏。
  const editActionsEnabled = !readOnly && !selectionSideChat && Boolean(sessionId) && !errored;
  const isDraft = sessionId === null;
  // 滚动恢复必须使用与 sessionId 匹配的 lease projection。切换 session 的 render 与
  // passive effect 不在同一时刻，旧 lease 的 rows 若提前交给 timeline，会让新记忆按旧
  // 内容高度 clamp，后续目标 rows 到达时也无法区分这次临时落点。
  const timelineSnapshot =
    !isDraft && (lease === null || sessionLeaseReady) && snapshot?.sessionId === sessionId
      ? snapshot
      : null;
  // errored 且 store 仍持有本会话 snapshot（换代退避耗尽、断线重连失败）：
  // 历史按只读保留在 timeline 里，错误以紧凑横幅附在历史之后，不再整块替换
  // （docs/specs/session-subscription-error-panel.md）。无 snapshot 的冷会话
  // 首次订阅失败才走完整空态面板。
  const erroredWithHistory = errored && timelineSnapshot !== null;
  const shareHandoverContext =
    snapshot?.sharedContextImport && "contextId" in snapshot.sharedContextImport
      ? snapshot.sharedContextImport
      : null;
  // 导入的分享对话：读取落盘的公开 rows 用于会话顶部的只读块。
  // 分享页可能过期或未上线，所以只读本地副本，不回源。
  const [importedShare, setImportedShare] = useState<ImportedConversationShare | null>(null);
  const importedShareContextId =
    shareHandoverContext && shareHandoverContext.status !== "discarded"
      ? shareHandoverContext.contextId
      : null;
  useEffect(() => {
    if (!importedShareContextId) {
      setImportedShare(null);
      return;
    }
    let disposed = false;
    void conversationShareService
      .getImportedConversation({
        workspacePath,
        contextId: importedShareContextId,
      })
      .then((imported) => {
        if (disposed) return;
        setImportedShare(imported);
      })
      .catch((error: unknown) => {
        if (disposed) return;
        // 只读块是增强，读不到就不渲染，不打断会话。
        logger.warn("[conversation-share] 读取导入的分享对话失败", { error });
        setImportedShare(null);
      });
    return () => {
      disposed = true;
    };
  }, [conversationShareService, importedShareContextId, workspacePath]);
  // normalizeConversationShareMarkdown 在 artifactNames 里找不到匹配名字时，会把正文里的
  // 文件引用替换成空字符串（直接删掉）。不接这份映射，只读块里的文件引用会静默消失。
  const importedShareArtifactNames = useMemo(
    () =>
      new Map(
        (importedShare?.artifacts ?? []).map((artifact) => [
          artifact.artifactId,
          artifact.displayName,
        ]),
      ),
    [importedShare],
  );
  const importedShareArtifactWorkspaceRelativePaths = useMemo(() => {
    const entries: Array<[string, string]> = [];
    for (const artifact of importedShare?.artifacts ?? []) {
      if (artifact.workspaceRelativePath) {
        entries.push([artifact.artifactId, artifact.workspaceRelativePath]);
      }
    }
    return new Map(entries);
  }, [importedShare]);
  useLayoutEffect(() => {
    if (
      !timelineBottomRequest ||
      timelineBottomRequest.taskId !== sessionId ||
      !importedShare ||
      importedShare.contextId !== importedShareContextId
    ) {
      return;
    }
    // 分享块是异步挂载的；请求保留到目标 task 与本地副本都就绪，再在布局稳定后消费。
    const scrollToBottom = () => {
      const action = timelineScrollToBottomRef.current;
      if (!action) return false;
      action();
      return true;
    };
    let secondFrame: number | null = null;
    const firstFrame = window.requestAnimationFrame(() => {
      scrollToBottom();
      secondFrame = window.requestAnimationFrame(() => {
        if (!scrollToBottom()) return;
        useZCodeSessionStore
          .getState()
          .clearTimelineBottomRequest(
            workspacePath,
            timelineBottomRequest.requestId,
            workspaceIdentity,
          );
      });
    });
    return () => {
      window.cancelAnimationFrame(firstFrame);
      if (secondFrame !== null) window.cancelAnimationFrame(secondFrame);
    };
  }, [
    importedShare,
    importedShareContextId,
    sessionId,
    timelineBottomRequest,
    workspaceIdentity,
    workspacePath,
  ]);
  const handleOpenImportedShareUrl = useCallback(() => {
    if (!shareHandoverContext || !onOpenBrowserUrl) return;
    // 持久化的是规范 /cn/share/ 路径；展示/打开时才按界面语言本地化。
    onOpenBrowserUrl(localizeConversationShareUrl(shareHandoverContext.shareUrl, locale));
  }, [locale, onOpenBrowserUrl, shareHandoverContext]);
  const initialDraftConfigForDiagnostics = isDraft ? resolveInitialDraftConfig() : undefined;
  // CLI V4 projection 是 running/count/manifest 的唯一权威；renderer 不再在 spawn
  // 事件后另发查询拼接第二份状态，避免并发 child 的 in-flight refresh 丢更新。
  const subagents = snapshot?.subagents ?? EMPTY_SUBAGENT_PROJECTION;
  // 沙盒实例存在性同样读会话投影（docs/specs/sandbox-projection-push.md）：
  // 三态 alive=true（已确认活着）/ false（已确认死亡）/ null（未观测——
  // 新 CLI 初始态或旧 CLI 快照缺席键）。null 绝不能被读成死亡，由面板门控
  // 回退到工具卡证据旧语义。
  const sandboxProjection = snapshot?.sandbox ?? EMPTY_SANDBOX_PROJECTION;
  useEffect(() => {
    if (!sessionId || subagents.revision === 0 || !onSyncSubagentSessionTabs) return;
    // 归属必须是"投影所属 root 会话"：嵌套子代理会话不写，避免把孙页面记到当前 child 上。
    if (rootSessionId && rootSessionId !== sessionId) return;
    const childTitles: Record<string, string> = {};
    for (const child of subagents.running) {
      const title = child.title.trim();
      if (title) childTitles[child.childSessionId] = title;
    }
    onSyncSubagentSessionTabs({
      rootSessionId: rootSessionId ?? sessionId,
      parentSessionId: sessionId,
      validChildSessionIds: subagents.childSessionIds,
      // 投影来源 scope 随请求一起送达：browser-use tab 的查看归属要与根会话同一
      // workspace/remote，才不会被别的 scope 串用。
      workspaceKey: workspaceIdentity?.trim() || workspacePath,
      remoteSessionId: remoteSessionId ?? null,
      ...(Object.keys(childTitles).length > 0 ? { childTitles } : {}),
    });
  }, [
    onSyncSubagentSessionTabs,
    remoteSessionId,
    rootSessionId,
    sessionId,
    subagents.childSessionIds,
    subagents.revision,
    subagents.running,
    workspaceIdentity,
    workspacePath,
  ]);
  useEffect(() => {
    if (!selectionSideChat || !sessionId) return;
    setSelectionSideChatBlocked(sessionId, Boolean(blockingInteractionId));
    return () => setSelectionSideChatBlocked(sessionId, false);
  }, [blockingInteractionId, selectionSideChat, sessionId]);
  const isOfficeMode = useIsOfficeMode();
  const statusPanelModel = useMemo(
    () =>
      buildConversationStatusPanelModel({
        isOfficeMode,
        gitSummary,
        gitDirtyFileCount,
        gitWorktreeChangeSummary,
        goal: selectionSideChat ? null : (snapshot?.goal ?? null),
        sessionPlans: state.sessionPlans,
        plan: snapshot?.plan ?? null,
        backgroundWorks: snapshot?.backgroundWorks ?? [],
        runningSubagents: subagents.running,
        workflowRuns: snapshot?.workflowRuns?.runs ?? [],
      }),
    [
      isOfficeMode,
      gitDirtyFileCount,
      gitSummary,
      gitWorktreeChangeSummary,
      snapshot?.backgroundWorks,
      snapshot?.goal,
      snapshot?.plan,
      snapshot?.workflowRuns,
      state.sessionPlans,
      selectionSideChat,
      subagents.running,
    ],
  );
  const sandboxToolEvidence = conversationHasSandboxToolEvidence(snapshot?.rows.window);
  const runningBackgroundWorkCount =
    statusPanelModel.runningBashWorks.length +
    statusPanelModel.runningSubagentWorks.length +
    statusPanelModel.runningWorkflowRuns.length;
  const runningTerminalCount = statusPanelModel.runningBashWorks.length;
  const runningAgentCount = statusPanelModel.runningSubagentWorks.length;
  const runningWorkflowCount = statusPanelModel.runningWorkflowRuns.length;
  useEffect(() => {
    setTerminalSectionOpen(false);
    setAgentSectionOpen(false);
    setWorkflowSectionOpen(false);
  }, [sessionId]);
  useEffect(() => {
    if (runningTerminalCount === 0) {
      setTerminalSectionOpen(false);
    }
  }, [runningTerminalCount]);
  useEffect(() => {
    if (runningWorkflowCount === 0) {
      setWorkflowSectionOpen(false);
    }
  }, [runningWorkflowCount]);
  useEffect(() => {
    if (runningAgentCount === 0) {
      setAgentSectionOpen(false);
    }
  }, [runningAgentCount]);
  // composer 徽标直达：唯一在跑的是一条可开
  // 详情页的 workflow run 时，徽标点击直接开它的 side tab，胶囊不动。判定吃胶囊的同一份模型；
  // 宿主没给 onOpenWorkflowRun（面板行同样不可点）时不直达。
  const soleRunningWorkflowRunTarget = useMemo(
    () => (onOpenWorkflowRun ? resolveSoleRunningWorkflowRunTarget(statusPanelModel) : null),
    [onOpenWorkflowRun, statusPanelModel],
  );
  const handleOpenRunningBackgroundWorks = useCallback(() => {
    if (runningBackgroundWorkCount === 0) return;
    if (soleRunningWorkflowRunTarget) {
      // 与面板行同一个 handler：不存在第二条打开路径。
      handleOpenWorkflowRunFromPanel(soleRunningWorkflowRunTarget);
      return;
    }
    // 产品规则：Composer 是全部实时活动的入口；分区拆开后一次点击仍要展开所有非空类型，
    // 但三个区块后续保持独立折叠状态，不能再共享一个 open 布尔值。
    setTerminalSectionOpen(runningTerminalCount > 0);
    setAgentSectionOpen(runningAgentCount > 0);
    setWorkflowSectionOpen(runningWorkflowCount > 0);
    handleSummaryPanelVariantChange("panel");
  }, [
    handleOpenWorkflowRunFromPanel,
    handleSummaryPanelVariantChange,
    runningAgentCount,
    runningBackgroundWorkCount,
    runningTerminalCount,
    runningWorkflowCount,
    soleRunningWorkflowRunTarget,
  ]);
  const statusPanelVariant = resolveConversationStatusPanelVariant({
    variantOverride: effectiveSummaryPanelVariantOverride,
  });
  // 若只有 status panel 内部知道自动展开态，而 timeline/composer 未同步调整布局，
  // 宽屏下就会出现面板覆盖内容。因此外层布局也必须使用同一展开状态。
  const shouldUseStatusPanelInlineLayout =
    !isDraft &&
    shouldUseConversationStatusPanelInlineLayout({
      hasContent: statusPanelModel.hasContent,
      variant: statusPanelVariant,
    });
  const statusPanelLayout = !shouldUseStatusPanelInlineLayout
    ? "none"
    : statusPanelVariant === "auto"
      ? "auto"
      : "inline";
  const controlLastError = snapshot?.control.lastError ?? null;
  const controlLastErrorKey = controlLastError
    ? createSessionErrorKey(snapshot?.sessionId ?? sessionId, controlLastError)
    : null;
  const projectedComposerError =
    controlLastError && controlLastErrorKey && !dismissedErrorKeys.includes(controlLastErrorKey)
      ? toComposerUiError(snapshot?.sessionId ?? sessionId, controlLastError)
      : null;
  // 官方 Server MCP 不可用（额度耗尽 / 无 Coding Plan）：事实来自 tool row 上的结构化标识，
  // 与模型额度是两条独立信息通道，这里只做投影。
  const mcpUnavailableNotice = useMemo(
    () => resolveMcpUnavailableNotice(snapshot?.rows.window),
    [snapshot?.rows.window],
  );
  const quotaBanner = useV4SessionQuotaBanner({
    sessionId: snapshot?.sessionId ?? sessionId,
    error: controlLastError,
    errorKey: controlLastErrorKey,
    phase: snapshot?.control.phase ?? null,
    providerId: snapshot?.config.provider ?? null,
    modelId: snapshot?.config.model ?? null,
    usageStatsService: baseWorkspaceServices.usageStatsService,
    mcpUnavailableNotice,
  });
  // 草稿态才把 workspace 目录水合失败投影进 composerError；已有会话的同类失败
  // 仍归工具条错误态，不重复弹横幅（spec composer-model-switch-continuity.md）。
  const draftCatalogError = isDraft ? workspaceDraftError : null;
  const composerError =
    draftModelReadinessError ??
    sendSubmissionError ??
    draftCatalogError ??
    (quotaBanner.takesOverError ? null : projectedComposerError);
  useEffect(() => {
    setSendSubmissionError(null);
  }, [sessionId]);
  const handleDismissComposerError = useCallback(() => {
    if (draftModelReadinessError) {
      dismissDraftModelReadinessError();
      return;
    }
    if (sendSubmissionError) {
      setSendSubmissionError(null);
      return;
    }
    if (draftCatalogError) {
      // 草稿目录水合失败是事实投影，关闭横幅即清除 draftError；
      // 若失败仍然存在，下一次水合会重新写入。
      useZCodeSessionStore.getState().setDraftError(workspacePath, null, workspaceIdentity);
      return;
    }
    if (!controlLastErrorKey) return;
    // v4 control.lastError 是投影事实，单纯关闭 banner 不会改投影。
    // 这里只记录当前错误指纹，避免下一次 render 把同一条错误立刻重新顶回来；新错误 at/message 变化仍会显示。
    setDismissedErrorKeys((keys) =>
      keys.includes(controlLastErrorKey) ? keys : [...keys.slice(-19), controlLastErrorKey],
    );
  }, [
    controlLastErrorKey,
    dismissDraftModelReadinessError,
    draftCatalogError,
    draftModelReadinessError,
    sendSubmissionError,
    workspaceIdentity,
    workspacePath,
  ]);
  // 错误横幅“继续”（spec session-error-banner-continue.md §4）：任何会话中断
  // （control.lastError，不按错误文案筛）且 quota 未接管时，找最后一条 failed
  // turnHeader——同轮必须留下过可复用的上下文（下方有 transcript 行），否则无上下文
  // 可复用，不显示按钮。发 resumeSuspendedTurn 空载体命令，只带失败轮 id；
  // running/提交中禁用防连点。
  const continuableFailedTurnId = useMemo(() => {
    if (!controlLastError || quotaBanner.takesOverError) return null;
    const rows = snapshot?.rows.window ?? [];
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const row = rows[index];
      if (row?.kind !== "turnHeader" || row.state !== "failed") continue;
      // 可续跑的判据是「这一轮留下过可复用的上下文」，不是「这一轮有没有用户气泡」。
      // 续跑是原地复活：core 按失败轮从转录取回请求上下文重跑，输入侧零写入，所以
      // model-only 维护轮（/goal 自动续跑、后台唤醒）同样能续 —— 它们没有 userInput 行，
      // 按气泡判据会把按钮藏掉。反过来，header 下面一行都没有的失败（模型都没建起来）
      // 没有上下文可复用，不显示按钮；CLI 也会以 reasonCode 明确拒绝。
      const headerIndex = rows.findIndex((candidate) => candidate?.rowId === row.rowId);
      const hasTranscriptRows = rows.slice(headerIndex + 1).some((candidate) => {
        if (!candidate || candidate.turnId !== row.turnId) return false;
        return (
          candidate.kind === "assistantText" ||
          candidate.kind === "toolCall" ||
          candidate.kind === "userInput"
        );
      });
      return hasTranscriptRows ? row.turnId : null;
    }
    return null;
  }, [controlLastError, quotaBanner.takesOverError, snapshot?.rows.window]);
  // 横幅动作跟当前展示的最高优先级错误走（docs/specs/composer-model-switch-continuity.md）：
  // 草稿目录水合失败给「重试」，可续跑的会话中断给「继续」，二者不叠加。
  const composerErrorBannerAction = resolveComposerErrorBannerAction({
    hasDraftModelReadinessError: draftModelReadinessError !== null,
    hasSendSubmissionError: sendSubmissionError !== null,
    hasWorkspaceDraftError: draftCatalogError !== null,
    continuableFailedTurnId,
  });
  const [resumeSuspendedPending, setResumeSuspendedPending] = useState(false);
  const handleContinueSuspendedTurn = useCallback(() => {
    const current = snapshotRef.current;
    if (!sessionId || current === null || !continuableFailedTurnId || resumeSuspendedPending) {
      return;
    }
    const phase = current.control.phase;
    if (phase === "running" || phase === "prewarming") return;
    setResumeSuspendedPending(true);
    void dispatchCommand(
      "resumeSuspendedTurn",
      { failedTurnId: continuableFailedTurnId },
      sessionId,
      current.revision,
    )
      .then((ack) => {
        if (ack.status !== "accepted" && ack.status !== "duplicate") {
          // 拒绝必须用户可见（spec session-error-banner-continue.md §4.3 不变量）：上一版只写日志静默吞掉，
          // 是“点了没反应”的一半根因。收口到 pane-local 错误横幅。
          const detail = `${ack.status}${ack.reasonCode ? ` ${ack.reasonCode}` : ""}`;
          logger.warn(`[v4-pane] resumeSuspended 被拒绝: ${detail}`);
          setSendSubmissionError({
            code: "CONTINUE_FAILED",
            message: intl.formatMessage({ id: "chat.error.continueFailed" }),
            detail,
            taskId: sessionId,
          });
        }
      })
      .catch((error: unknown) => {
        logger.warn("[v4-pane] resumeSuspended 提交失败", {
          error: error instanceof Error ? error.message : String(error),
        });
        setSendSubmissionError({
          code: "CONTINUE_FAILED",
          message: intl.formatMessage({ id: "chat.error.continueFailed" }),
          detail: error instanceof Error ? error.message : String(error),
          taskId: sessionId,
        });
      })
      .finally(() => {
        setResumeSuspendedPending(false);
      });
  }, [continuableFailedTurnId, dispatchCommand, intl, resumeSuspendedPending, sessionId]);
  const handleOpenModelSettings = useCallback(() => {
    setPendingSettingsSectionIntent("modelProvider");
    openSettingsTab();
  }, [openSettingsTab]);
  const handleOpenStorageManagement = useCallback(() => {
    setPendingSettingsSectionIntent("storage");
    openSettingsTab();
  }, [openSettingsTab]);
  // 存储管理入口由当前连接宿主提供：Desktop、独立 Web、手机远控都能用，
  // 只有会话跑在远端工作区主机时，宿主数据根才覆盖不到该会话产物。
  const storageManagementBlockReason = resolveSessionStorageManagementBlockReason({
    hasStorageCapability: Boolean(platform?.storage),
    isRemoteWorkspaceSession: Boolean(remoteSessionId),
  });
  const handleConfirmShareDisclosure = useCallback(async () => {
    if (!sessionId || !shareDraft || sharePublishing) return;
    const productTurnIds = getConversationShareSelectedProductTurnIds(
      useConversationShareSelectionStore.getState(),
      sessionId,
    );
    if (productTurnIds.length === 0 || !shareTitle.trim()) return;
    const attemptKey = JSON.stringify({
      title: shareTitle.trim(),
      accessMode: shareDraft.accessMode,
      productTurnIds,
      revision: snapshot?.revision ?? null,
      logEpoch: snapshot?.logEpoch ?? null,
    });
    const shareAttempt = ensureConversationShareAttempt(
      getConversationShareDockState(useConversationShareSelectionStore.getState(), sessionId)
        .attempt,
      attemptKey,
      sessionId,
      { randomUUID: () => globalThis.crypto?.randomUUID?.() },
    );
    const operationId = `share-operation-${globalThis.crypto?.randomUUID?.() ?? Date.now()}`;
    let activePhase = "collecting";
    let collectedWarnings: ConversationShareDisplayWarnings | null = null;
    const progressSubscription = conversationShareService.onDynamicPublishProgress(operationId)((
      progress,
    ) => {
      activePhase = progress.phase;
      updateShareDockState(sessionId, {
        progress: progress.phase === "complete" ? "checking" : progress.phase,
        completedArtifacts: progress.completedArtifacts,
        totalArtifacts: progress.totalArtifacts,
      });
      const warnings = sanitizeConversationShareWarnings(progress.warnings);
      if (warnings.length > 0) {
        collectedWarnings = {
          issues: warnings,
          issueCount: warnings.length,
          ...(progress.omittedWarningCount
            ? { omittedIssueCount: progress.omittedWarningCount }
            : {}),
        };
      }
    });
    updateShareDockState(sessionId, {
      attempt: shareAttempt,
      publishing: true,
      progress: "collecting",
      completedArtifacts: 0,
      totalArtifacts: 0,
      publishedShareUrl: null,
      error: null,
      warnings: null,
    });
    try {
      const share = await conversationShareService.publish(
        {
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...(remoteSessionId ? { remoteSessionId } : {}),
          sessionId,
          title: shareTitle.trim(),
          accessMode: shareDraft.accessMode,
          selection: { kind: "productTurns", productTurnIds },
          clientRequestId: shareAttempt.clientRequestId,
          disclosureAcceptedAt: shareAttempt.disclosureAcceptedAt,
          locale,
        },
        operationId,
      );
      const warnings = collectedWarnings as ConversationShareDisplayWarnings | null;
      updateShareDockState(sessionId, {
        publishedShareUrl: share.share_url,
        warnings,
      });
      // collectedWarnings 只在 progress 回调里赋值，TS 的控制流分析看不到跨闭包写入，
      // 会把它收窄成 null，这里显式还原真实类型。
      if (warnings) {
        toast(
          intl.formatMessage(
            { id: "conversationShare.publishSucceededWithSkips" },
            { count: warnings.issueCount },
          ),
        );
      } else {
        toast(intl.formatMessage({ id: "conversationShare.publishSucceeded" }));
      }
    } catch (error) {
      const details = getConversationShareErrorDetails(error);
      // 401 等传输错误通常没有服务端 issues，不能再降级成 collecting 阶段的通用文案。
      const resolvedMessageId = resolveConversationSharePublishErrorMessageId(error);
      const messageId =
        resolvedMessageId === "conversationShare.publishFailed" ? undefined : resolvedMessageId;
      updateShareDockState(sessionId, {
        error:
          details.issues && details.issues.length > 0
            ? {
                issues: details.issues,
                issueCount: details.issueCount ?? details.issues.length,
                omittedIssueCount: details.omittedIssueCount,
                requestId: details.requestId,
              }
            : {
                issues: [
                  {
                    code: resolveConversationShareFallbackIssueCode(details),
                    scope: "transport",
                    phase: activePhase as "collecting" | "uploading" | "checking" | "complete",
                  },
                ],
                issueCount: 1,
                requestId: details.requestId,
                messageId,
              },
      });
      logger.warn("[conversation-share] 会话发布失败", {
        sessionId,
        operationId,
        phase: activePhase,
        accessMode: shareDraft.accessMode,
        selectedProductTurnCount: productTurnIds.length,
        remoteWorkspace: Boolean(workspaceIdentity || remoteSessionId),
        errorName: details.name,
        kind: details.kind,
        ...(details.reasonCode === undefined ? {} : { reasonCode: details.reasonCode }),
        ...(details.diagnostics === undefined ? {} : { diagnostics: details.diagnostics }),
        ...(details.status === undefined ? {} : { status: details.status }),
        ...(details.code === undefined ? {} : { code: details.code }),
        ...(details.requestId === undefined ? {} : { requestId: details.requestId }),
      });
    } finally {
      progressSubscription.dispose();
      updateShareDockState(sessionId, { publishing: false });
    }
  }, [
    conversationShareService,
    intl,
    remoteSessionId,
    sessionId,
    shareDraft,
    sharePublishing,
    shareTitle,
    snapshot?.logEpoch,
    snapshot?.revision,
    updateShareDockState,
    workspaceIdentity,
    workspacePath,
  ]);

  const handleCopyPublishedShare = useCallback(() => {
    if (!publishedShareUrl) return;
    void writeTextToClipboard(publishedShareUrl).then(
      () => toast(intl.formatMessage({ id: "conversationShare.copySucceeded" })),
      () =>
        toast(intl.formatMessage({ id: "conversationShare.copyFailed" }), {
          variant: "warning",
        }),
    );
  }, [intl, publishedShareUrl]);

  const handleOpenPublishedShare = useCallback(() => {
    if (!publishedShareUrl || !onOpenBrowserUrl) return;
    // 服务端保存规范 /cn/share/ 路径；打开时再按当前界面语言切换落地页路径。
    onOpenBrowserUrl(localizeConversationShareUrl(publishedShareUrl, locale));
  }, [locale, onOpenBrowserUrl, publishedShareUrl]);

  const handleCopyShareRequestId = useCallback(() => {
    const requestId = shareError?.requestId;
    if (!requestId) {
      toast(intl.formatMessage({ id: "conversationShare.copyFailed" }));
      return;
    }
    void writeTextToClipboard(requestId).then(
      () => toast(intl.formatMessage({ id: "conversationShare.copySucceeded" })),
      () =>
        toast(intl.formatMessage({ id: "conversationShare.copyFailed" }), {
          variant: "warning",
        }),
    );
  }, [intl, shareError?.requestId]);

  const handleShareCancel = useCallback(() => {
    if (sharePublishing || !sessionId) return;
    finishShare(sessionId);
  }, [finishShare, sessionId, sharePublishing]);

  const handleShareNext = useCallback(() => {
    if (sharePublishing || !sessionId) return;
    if (
      sharePreflight.status === "idle" ||
      sharePreflight.status === "checking" ||
      sharePreflight.status === "stale" ||
      ("blockingIssues" in sharePreflight && sharePreflight.blockingIssues.length > 0)
    ) {
      return;
    }
    // 预检 warning 已由选择 Dock 的状态入口展示；shareWarnings 只接收发布最终结果，
    // 避免把“分享已完成”文案提前带入尚未发布的确认阶段。
    updateShareDockState(sessionId, { error: null });
    goToShareConfiguration(sessionId);
  }, [goToShareConfiguration, sessionId, sharePreflight, sharePublishing, updateShareDockState]);

  const handleShareSelectAll = useCallback(() => {
    if (!sessionId) return;
    setAllShareRowsSelected(sessionId, true);
    updateShareDockState(sessionId, { disclosureAccepted: false, error: null });
  }, [sessionId, setAllShareRowsSelected, updateShareDockState]);

  const handleShareDeselectAll = useCallback(() => {
    if (!sessionId) return;
    setAllShareRowsSelected(sessionId, false);
    updateShareDockState(sessionId, { disclosureAccepted: false, error: null });
  }, [sessionId, setAllShareRowsSelected, updateShareDockState]);

  const handleDismissShareError = useCallback(() => {
    if (sessionId) updateShareDockState(sessionId, { error: null });
  }, [sessionId, updateShareDockState]);
  const handleDismissShareWarnings = useCallback(() => {
    if (sessionId) updateShareDockState(sessionId, { warnings: null });
  }, [sessionId, updateShareDockState]);

  const handleDeselectShareTurn = useCallback(
    (productTurnId: string) => {
      if (!sessionId || !productTurnId) return;
      // 按 product turn 身份整轮移除：service 的 issue 已带 productTurnId，
      // 不再用 turnOrdinal 索引 UI 的 per-query 列表（两套编号会错位）。
      deselectShareProductTurn(sessionId, productTurnId);
      updateShareDockState(sessionId, {
        disclosureAccepted: false,
        error: null,
      });
    },
    [deselectShareProductTurn, sessionId, updateShareDockState],
  );

  const handleShareTitleChange = useCallback(
    (value: string) => {
      if (!sessionId) return;
      updateShareDockState(sessionId, {
        title: value,
        disclosureAccepted: false,
        publishedShareUrl: null,
        error: null,
        warnings: null,
      });
    },
    [sessionId, updateShareDockState],
  );

  const handleShareAccessModeChange = useCallback(
    (accessMode: ConversationShareAccessMode) => {
      if (!sessionId) return;
      setShareAccessMode(sessionId, accessMode);
      updateShareDockState(sessionId, {
        disclosureAccepted: false,
        publishedShareUrl: null,
        error: null,
        warnings: null,
      });
    },
    [sessionId, setShareAccessMode, updateShareDockState],
  );

  // 内联回调会让 memo 确认 Dock 每次重渲染；依赖当前 session，避免切换后写回旧会话。
  const handleShareDisclosureAcceptedChange = useCallback(
    (accepted: boolean) => {
      if (sessionId) {
        updateShareDockState(sessionId, { disclosureAccepted: accepted });
      }
    },
    [sessionId, updateShareDockState],
  );

  const handleShareBack = useCallback(() => {
    if (sharePublishing || publishedShareUrl || !sessionId) return;
    updateShareDockState(sessionId, { error: null });
    goToShareSelection(sessionId);
  }, [goToShareSelection, publishedShareUrl, sessionId, sharePublishing, updateShareDockState]);

  const handleShareConfirm = useCallback(() => {
    if (!shareDisclosureAccepted) return;
    void handleConfirmShareDisclosure();
  }, [handleConfirmShareDisclosure, shareDisclosureAccepted]);

  const handleShareSelectionToggle = useCallback(
    (rowId: number) => {
      if (sessionId) toggleShareRow(sessionId, rowId);
      if (sessionId) {
        updateShareDockState(sessionId, {
          disclosureAccepted: false,
          error: null,
        });
      }
    },
    [sessionId, toggleShareRow, updateShareDockState],
  );

  const handleShareSelectionInspect = useCallback(
    (target: { unitIndex?: number; rowId: number; turnId?: string }) => {
      timelineScrollToQueryRef.current?.(target);
    },
    [],
  );

  // subagent 右侧 child tab 是观察视图；复用普通 SessionPane 时
  // 若仍创建 composer，会让用户误以为可以直接向 child session 继续输入。
  const composerNode = readOnly ? null : (
    <ConversationComposer
      key="conversation-composer"
      // Snapshot 仍服务用量、路由与运行态；工具栏的 mode/model 只读下方 Composer Draft。
      snapshot={snapshot}
      sessionId={sessionId}
      // 草稿 taskId 仍为 null，但 prewarm 已经拥有独立 AgentRuntime。
      // 只给 Skill catalog 下发 effective id，避免 UI 扫到 prewarm runtime 尚未加载的新 Skill。
      skillCatalogSessionId={effectiveSessionId}
      draftMode={isDraft}
      draftConfig={draftConfig}
      composerDraft={composerDraft}
      replaceComposerDraft={replaceComposerDraft}
      submissionReady={composerSubmissionReady}
      updateComposerContent={updateComposerContent}
      createSubmissionFromComposer={createSubmissionFromComposer}
      contextHeader={isDraft ? draftComposerHeader : undefined}
      centered={isDraft}
      blockingRequestId={blockingInteractionId}
      listenAddToChatEvents={focused}
      externalTextInsertRequest={focused && sessionId === null ? composerTextInsertRequest : null}
      onExternalTextInsertApplied={handleExternalTextInsertApplied}
      autoFocusEnabled={focused}
      // 行内编辑卡打开时主 composer 工具条热键让位（规则 38）：Ctrl+M / Ctrl+Shift+M /
      // Ctrl+T 改由编辑卡内同款控件接管，否则先注册的主 composer 监听先赢。
      editCardHotkeysSuppressed={editingRowId !== null}
      disabled={
        // errored 与 connecting 同样关闭输入：断线时提交命令只会落在 facade
        // fail-closed 前，用户看到的发出去的东西其实一个都没到 CLI。
        connecting ||
        errored ||
        draftRuntimeRebuilding ||
        queueEditActiveForCurrentComposer ||
        quotaBanner.state.blocksSubmit
      }
      workspacePath={workspacePath}
      workspaceIdentity={workspaceIdentity}
      remoteSessionId={remoteSessionId ?? undefined}
      modelSelectionView={modelSelectionView}
      modelSelectionState={modelSelectionRead.state}
      modelSelectionReload={modelSelectionRead.reload}
      attachmentSessionId={effectiveSessionId}
      attachmentPut={attachmentPut}
      onRuntimeRestart={onRuntimeRestart}
      onRuntimeLifecycle={onRuntimeLifecycle}
      provider={provider}
      telemetryDraftConfig={telemetryDraftConfig}
      telemetryVisible={telemetryVisible && conversationTelemetryForegroundEnabled}
      readPlanIdentitySnapshot={readPlanIdentitySnapshot}
      onSendText={handleSendText}
      onHeldQueueConfirmationRequest={heldQueueSendConfirmation.replace}
      onDraftStateChange={handleComposerDraftStateChange}
      composerRestoreRequest={composerRestoreRequest}
      onComposerRestoreApplied={handleComposerRestoreApplied}
      onStop={handleStopFromButton}
      onSendQueuedNow={handleSendQueuedNow}
      onSelectModel={handleSelectModel}
      onSelectModelGroup={handleSelectModelGroup}
      onSelectThought={handleSelectThought}
      onSwitchMode={handleSwitchMode}
      onOpenRunningBackgroundWorks={
        sessionId && runningBackgroundWorkCount > 0 ? handleOpenRunningBackgroundWorks : undefined
      }
      backgroundWorkOpenTarget={soleRunningWorkflowRunTarget ? "workflow-run" : "panel"}
      // 父轮结束后 subagents.running 的目录投影可能短暂落后于仍为 running 的
      // backgroundWorks；Composer 若直接读目录会提前隐藏 Agent 入口。这里复用状态面板按
      // childSessionId 精确回退后的计数，让两个入口共享同一份运行态真值。
      runningSubagentCount={runningAgentCount}
      onSendCompressionCommand={handleSendCompressionCommand}
      error={composerError}
      onDismissError={handleDismissComposerError}
      onContinueError={
        composerErrorBannerAction.kind === "continueSuspendedTurn"
          ? handleContinueSuspendedTurn
          : undefined
      }
      onRetryError={
        composerErrorBannerAction.kind === "retryDraftCatalogHydration"
          ? retryWorkspaceCatalogHydration
          : undefined
      }
      continueErrorDisabled={
        resumeSuspendedPending ||
        snapshot?.control.phase === "running" ||
        snapshot?.control.phase === "prewarming"
      }
      onOpenModelSettings={handleOpenModelSettings}
      onOpenCodeViewer={onOpenCodeViewer}
      suppressGoalCommands={selectionSideChat}
      appSlashCommands={appSlashCommands}
      onCommandMentionChange={handleCommandMentionChange}
      onDropTargetControllerChange={handleDropTargetControllerChange}
    />
  );
  const conversationBottomDockContent = readOnly ? null : shareActive && sessionId ? (
    shareInSelectionStage ? (
      <ConversationShareSelectionDock
        selectedCount={selectedShareRowIds.size}
        totalCount={eligibleShareItems.length}
        pending={sharePublishing}
        preflight={sharePreflight}
        onCancel={handleShareCancel}
        onNext={handleShareNext}
        onSelectAll={handleShareSelectAll}
        onDeselectAll={handleShareDeselectAll}
        onDeselectTurn={handleDeselectShareTurn}
        onRetryPreflight={retrySharePreflight}
      />
    ) : publishedShareUrl ? (
      <ConversationShareSuccessDock
        title={shareTitle}
        warnings={shareWarnings}
        onOpen={handleOpenPublishedShare}
        onCopy={handleCopyPublishedShare}
        onDismiss={handleShareCancel}
      />
    ) : (
      <ConversationShareConfirmationDock
        selectedCount={selectedShareProductTurnIds.length}
        totalCount={eligibleShareProductTurnIds.length}
        title={shareTitle}
        accessMode={shareDraft?.accessMode ?? DEFAULT_CONVERSATION_SHARE_ACCESS_MODE}
        progressLabel={intl.formatMessage({
          id:
            shareProgress === "uploading"
              ? "conversationShare.progress.uploading"
              : shareProgress === "checking"
                ? "conversationShare.progress.checking"
                : "conversationShare.progress.collecting",
        })}
        progressPhase={shareProgress}
        completedArtifacts={shareCompletedArtifacts}
        totalArtifacts={shareTotalArtifacts}
        pending={sharePublishing}
        error={shareError}
        warnings={shareWarnings}
        onDismissError={handleDismissShareError}
        onDismissWarnings={handleDismissShareWarnings}
        onCopyRequestId={handleCopyShareRequestId}
        onDeselectTurn={handleDeselectShareTurn}
        onTitleChange={handleShareTitleChange}
        onAccessModeChange={handleShareAccessModeChange}
        disclosureAccepted={shareDisclosureAccepted}
        onDisclosureAcceptedChange={handleShareDisclosureAcceptedChange}
        onCancel={handleShareCancel}
        onBack={handleShareBack}
        onConfirm={handleShareConfirm}
      />
    )
  ) : (
    <>
      {sessionId && snapshot?.workspaceHookAdmission ? (
        <WorkspaceHookPendingBanner
          sessionId={sessionId}
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
          admission={snapshot.workspaceHookAdmission}
        />
      ) : null}
      {sessionId && snapshot ? (
        <ConversationQueuePanel
          key="conversation-queue"
          queue={pendingGuideProjection?.visibleQueue ?? snapshot.queue}
          onDeleteItem={handleDeleteQueueItem}
          onEditItem={handleEditQueueItem}
          pendingEditQueueItemId={
            queueEditActiveForCurrentComposer ? queueEditOperation.queueItemId : null
          }
          onSendNow={handleSendQueuedNow}
          onMoveItem={handleReorderQueueItem}
          onResume={handleResumeQueue}
        />
      ) : null}
      {/* v4 权限/问答等待态只是 runtime 的阻塞交互，必须和 composer
          共享 timeline bottom dock；渲染在 SessionPane 外层会脱离主列宽度并挤占下半屏。 */}
      {sessionId && snapshot ? (
        <V4InteractionDialogs
          key="conversation-interactions"
          sessionId={sessionId}
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
          remoteSessionId={remoteSessionId ?? undefined}
          provider={provider}
          snapshot={snapshot}
          skillDisplayNameByRef={skillDisplayNameByRef}
        />
      ) : null}
      {composerNode}
      {/* 暂停队列二次确认弹窗的唯一渲染处（docs/specs/plan-card-execute.md 规则 61/64）：
          Composer 与计划卡的提交都把冻结的继续闭包上报到 pane，这里统一确认/取消。 */}
      <HeldQueueSendConfirmationDialog
        request={heldQueueSendConfirmation.request}
        settling={heldQueueSendConfirmation.settling}
        onSettle={heldQueueSendConfirmation.settleWith}
        onCancel={heldQueueSendConfirmation.cancelAndClose}
      />
    </>
  );
  // 进入/退出分享时 chat dock 与分享 dock 高度不同；共享同一个 grid 单元做上下位移淡入淡出，
  // 避免父高度突变导致的硬跳。prefers-reduced-motion 由 transition 组件内部降级为立即切换。
  const conversationBottomDock = conversationBottomDockContent ? (
    <ConversationBottomDockTransition mode={shareActive && sessionId ? "confirmation" : "chat"}>
      {conversationBottomDockContent}
    </ConversationBottomDockTransition>
  ) : null;

  const paneRoot = (
    <div
      data-testid={testId(TID_V4_SESSION_PANE, paneId)}
      data-session-id={sessionId ?? "draft"}
      data-initial-draft-provider={initialDraftConfigForDiagnostics?.provider ?? ""}
      data-initial-draft-model={initialDraftConfigForDiagnostics?.model ?? ""}
      data-projection-seq={snapshot?.seq ?? ""}
      data-running-subagent-ids={subagents.running.map((item) => item.childSessionId).join(",")}
      data-running-subagent-work-ids={(snapshot?.backgroundWorks ?? [])
        .filter((work) => work.kind === "subagent" && work.status === "running")
        .map((work) => work.childSessionId ?? work.workId)
        .join(",")}
      data-v4-conversation-drop-target="true"
      onDragOver={effectiveDropTargetController?.onDragOver}
      onDragLeave={effectiveDropTargetController?.onDragLeave}
      onDrop={effectiveDropTargetController?.onDrop}
      className="relative flex h-full min-h-0 flex-col"
    >
      {effectiveDropTargetController?.active ? (
        <div className="pointer-events-none absolute inset-0 z-50 flex items-center justify-center bg-accent/55 backdrop-blur-sm">
          <div className="flex items-center gap-2 rounded-full border border-border bg-accent px-4 py-2 text-ui-base text-foreground shadow-sm">
            <Hand className="size-4 text-foreground" />
            <span>
              {intl.formatMessage({
                id:
                  effectiveDropTargetController.kind === "workspace"
                    ? "chat.composer.workspaceFileDragHint"
                    : "chat.attachments.dragHint",
              })}
            </span>
          </div>
        </div>
      ) : null}
      <ConversationHeader
        title={snapshot?.meta.title ?? ""}
        onSplitRight={onSplitRight}
        onSplitDown={onSplitDown}
        onClosePane={onClosePane}
        workspaceBadge={workspaceBadge}
      />

      <div
        ref={conversationLayoutContainerRef}
        className="@container/conversation relative flex min-h-0 flex-1 flex-col"
      >
        {sessionId && snapshot && !readOnly && !selectionSideChat ? (
          <SessionStorageWarning
            key={sessionId}
            sessionId={sessionId}
            sessionPhase={snapshot.control.phase}
            backgroundWorks={snapshot.backgroundWorks}
            canManageStorage={storageManagementBlockReason === null}
            storageBlockedReason={storageManagementBlockReason}
            enabled={sessionStorageWarningEnabled}
            onOpenStorageManagement={handleOpenStorageManagement}
          />
        ) : null}
        <ConversationShareSelectionScrim
          visible={shareSelectionPanelVisible}
          interactive
          onBackdropClick={dismissShareSelectionPanel}
        />
        <ConversationShareSelectionPanel
          visible={shareSelectionPanelVisible}
          items={shareItems}
          selectedRowIds={selectedShareRowIds}
          onToggle={handleShareSelectionToggle}
          onInspect={handleShareSelectionInspect}
        />
        {shareActive && shareInSelectionStage && shareDraft?.view === "timeline" && sessionId ? (
          <ConversationShareSelectionReopenTab onOpen={() => showShareSelectionPanel(sessionId)} />
        ) : null}
        {!isDraft ? (
          <ConversationStatusPanel
            workspacePath={workspacePath}
            workspaceIdentity={workspaceIdentity}
            remoteSessionId={remoteSessionId ?? undefined}
            gitSummary={gitSummary}
            gitDirtyFileCount={gitDirtyFileCount}
            gitWorktreeReviewSourceId={gitWorktreeReviewSourceId}
            gitWorktreeChangeSummary={gitWorktreeChangeSummary}
            agentWorktreeBranch={snapshot?.agentWorktree?.branch ?? null}
            activeTaskChangeSummary={activeTaskChangeSummary}
            goal={selectionSideChat ? null : (snapshot?.goal ?? null)}
            sessionPlans={state.sessionPlans}
            plan={snapshot?.plan ?? null}
            // 不要在这里补 `?? []`：内联空数组每次渲染都是新引用，会击穿 memo
            // 并让面板的测量 effect 随父级每帧重跑。缺省值由面板内的稳定空数组承接。
            backgroundWorks={snapshot?.backgroundWorks}
            // 前台运行中的 Bash 工具调用与后台任务同列终端分区
            // （docs/specs/conversation-status-panel-terminals.md）。
            conversationRows={snapshot?.rows.window}
            runningSubagents={subagents.running}
            workflowRuns={snapshot?.workflowRuns?.runs}
            endedSubagentCount={subagents.endedTotal}
            sandboxAlive={sandboxProjection.alive}
            rootSessionId={rootSessionId ?? sessionId ?? undefined}
            parentSessionId={sessionId ?? undefined}
            layoutMode={statusPanelLayout}
            summaryPanelVariantOverride={effectiveSummaryPanelVariantOverride}
            onVariantChange={handleSummaryPanelVariantChange}
            terminalSectionOpen={terminalSectionOpen}
            onTerminalSectionOpenChange={setTerminalSectionOpen}
            agentSectionOpen={agentSectionOpen}
            onAgentSectionOpenChange={setAgentSectionOpen}
            workflowSectionOpen={workflowSectionOpen}
            onWorkflowSectionOpenChange={setWorkflowSectionOpen}
            onRefreshGit={onRefreshGit}
            onOpenGitReview={onOpenGitReview}
            onPauseGoal={
              !readOnly &&
              !selectionSideChat &&
              !errored &&
              snapshot?.availability.pauseGoal.allowed
                ? handlePauseGoal
                : undefined
            }
            onResumeGoal={
              !readOnly &&
              !selectionSideChat &&
              !errored &&
              snapshot?.availability.resumeGoal.allowed
                ? handleResumeGoal
                : undefined
            }
            onOpenPlanDirectory={onOpenPlanDirectory ? handleOpenPlanDirectoryForPanel : undefined}
            onOpenForegroundBash={handleOpenForegroundBash}
            onOpenBackgroundBash={
              onOpenBackgroundBash && sessionId
                ? (work) =>
                    onOpenBackgroundBash({
                      workspacePath,
                      workspaceIdentity: workspaceIdentity ?? undefined,
                      remoteSessionId: remoteSessionId ?? undefined,
                      rootSessionId: rootSessionId ?? sessionId,
                      sessionId,
                      workId: work.workId,
                      title: work.title,
                    })
                : undefined
            }
            onOpenSandboxConsole={
              onOpenSandboxConsole ? handleOpenSandboxConsoleForPanel : undefined
            }
            sandboxToolEvidence={sandboxToolEvidence}
            onCancelBackgroundWork={readOnly ? undefined : handleCancelBackgroundWork}
            onOpenSubagentSession={onOpenSubagentSession ? handleOpenSubagentSession : undefined}
            onOpenSubagentDirectory={
              onOpenSubagentDirectory ? handleOpenSubagentDirectory : undefined
            }
            onOpenWorkflowRun={
              onOpenWorkflowRun && sessionId ? handleOpenWorkflowRunFromPanel : undefined
            }
            endedWorkflowRunCount={endedWorkflowRunCount}
            onOpenWorkflowRunDirectory={
              onOpenWorkflowRunDirectory ? handleOpenWorkflowRunDirectoryFromPanel : undefined
            }
          />
        ) : null}

        {readOnly && controlLastError ? (
          <div
            role="alert"
            data-testid="v4-subagent-readonly-error"
            className="mx-4 mt-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-hover)] px-3 py-2 text-ui-base text-[var(--color-danger)]"
          >
            {controlLastError.message}
          </div>
        ) : null}

        {errored && !erroredWithHistory ? (
          <SessionSubscriptionErrorPanel
            error={state.lastError ?? intl.formatMessage({ id: "chat.error.connectionLost" })}
            sessionId={sessionId}
            workspacePath={workspacePath}
            onReconnect={handleRetrySubscribe}
          />
        ) : (
          <SessionPluginReferenceIconBoundary
            enabled={pluginReferenceIconsEnabled}
            remoteSessionId={remoteSessionId}
            sessionId={sessionId}
            workspaceIdentity={workspaceIdentity}
            workspacePath={workspacePath}
          >
            <V4EditControlsRuntimeContext.Provider value={editControlsRuntime}>
              <ConversationTimeline
                scrollToBottomActionRef={timelineScrollToBottomRef}
                scrollToQueryActionRef={timelineScrollToQueryRef}
                // 编辑冻结（规则 42）：编辑卡打开期间暂停时间线自动跟随吸底，
                // 新消息只增长内容不抢视口。切会话时 editingRowId 已先行回落为
                // null，冻结随正常退出路径解除，不在旧会话残留。
                followSuspended={editingRowId !== null}
                onFollowingChange={handleTimelineFollowingChange}
                selectionPanelLayoutContainerRef={conversationLayoutContainerRef}
                rows={timelineSnapshot?.rows.window ?? EMPTY_CONVERSATION_ROWS}
                pendingGuides={
                  timelineSnapshot ? pendingGuideProjection?.pendingGuides : EMPTY_PENDING_GUIDES
                }
                apiRetry={timelineSnapshot?.control.apiRetry ?? null}
                totalCount={timelineSnapshot?.rows.totalCount ?? 0}
                sessionKey={sessionId ?? "draft"}
                scrollMemoryKey={timelineScrollMemoryKey}
                rowContext={rowContext}
                onFork={forkActionsEnabled ? handleFork : undefined}
                onRetry={retryActionsEnabled ? handleRetry : undefined}
                onFeedbackChange={
                  !readOnly && !selectionSideChat && sessionId && !errored
                    ? handleAssistantFeedback
                    : undefined
                }
                onEdit={editActionsEnabled ? handleEdit : undefined}
                onWithdrawPendingGuide={editActionsEnabled ? handleEditQueueItem : undefined}
                withdrawPendingGuideDisabled={queueEditOperation !== null}
                canLoadOlder={timelineSnapshot ? hasOlderRows(timelineSnapshot) : false}
                loadingOlder={timelineSnapshot ? state.loadingOlder : false}
                // 补齐停止条件读的是「最后一页有没有报还有更早」，不是「窗口首行之前还有
                // 没有行」：一次补齐取到真实顶部之后 canLoadOlder 仍为真，拿它当停止条件
                // 会永远补下去。无事务在途时两者同义。
                hasMoreOlder={
                  timelineSnapshot
                    ? (state.pendingOlder?.hasMoreOlder ?? hasOlderRows(timelineSnapshot))
                    : false
                }
                fetchingOlder={timelineSnapshot ? state.fetchingOlder : false}
                onLoadOlder={handleLoadOlder}
                onCommitPendingOlder={handleCommitPendingOlder}
                hasPendingOlder={timelineSnapshot ? state.pendingOlder !== null : false}
                olderFillInterruptedSeq={state.olderFillInterruptedSeq}
                olderFillInterruptKind={state.olderFillInterruptKind}
                pendingOlderRows={timelineSnapshot ? state.pendingOlder?.rows : undefined}
                olderFillPageCount={timelineSnapshot ? state.olderFillPageCount : 0}
                queryDirectoryLoading={state.queryDirectoryLoading}
                turnNavigatorDirectory={state.queryDirectory}
                windowEpoch={state.windowEpoch}
                windowReplaceEpoch={state.windowReplaceEpoch}
                canLoadNewer={!state.contiguousToTail}
                onLoadNewer={handleLoadNewer}
                onLoadTailWindow={handleLoadTailWindow}
                onJumpToDirectoryEntry={handleJumpToDirectoryEntry}
                bottomDock={conversationBottomDock}
                hideTurnNavigator={shareActive && shareInSelectionStage}
                backgroundScrollLocked={resolveConversationShareBackgroundScrollLocked({
                  partialShareActive: shareActive,
                  stage: shareDraft?.stage ?? "selection",
                  view: shareDraft?.view,
                })}
                headerSlot={
                  // unsupportedRowCount 也要开这个门：整份副本的行都被本 build 跳过时
                  // rows 为空，但只读块必须留下来显示「需要更新 ZCode」，不能整块消失。
                  importedShare &&
                  (importedShare.rows.length > 0 || importedShare.unsupportedRowCount > 0) ? (
                    <ConversationShareImportNotice
                      rows={importedShare.rows}
                      unsupportedRowCount={importedShare.unsupportedRowCount}
                      artifactNames={importedShareArtifactNames}
                      artifactWorkspaceRelativePaths={importedShareArtifactWorkspaceRelativePaths}
                      workspacePath={workspacePath}
                      {...(workspaceIdentity ? { workspaceIdentity } : {})}
                      {...(remoteSessionId ? { workspaceRemoteSessionId: remoteSessionId } : {})}
                      locale={locale}
                      theme={theme}
                      codePreviewSettings={codePreviewSettings}
                      onOpenShareUrl={onOpenBrowserUrl ? handleOpenImportedShareUrl : undefined}
                      onOpenFileLink={onOpenFileLink}
                      onOpenCodeViewer={onOpenCodeViewer}
                    />
                  ) : null
                }
                // 草稿空态不渲染问候语/水印（draft-empty-state-watermark.md）：
                // 空态槽位为 null，只保留底部 Dock 居中布局。
                emptyState={null}
                centerEmptyStateWithDock={isDraft}
                summaryPanelLayout={statusPanelLayout}
                conversationFindQuery={!isDraft && focused ? conversationFindQuery : ""}
                conversationFindActiveIndex={!isDraft && focused ? conversationFindActiveIndex : -1}
                conversationFindNavigationRequestId={
                  !isDraft && focused ? conversationFindNavigationRequestId : 0
                }
                onConversationFindMatchStateChange={
                  !isDraft && focused ? onConversationFindMatchStateChange : undefined
                }
                searchResultHighlightRequest={isDraft ? null : searchResultHighlightRequest}
                onSearchResultHighlightDone={onSearchResultHighlightDone}
                sessionPhase={isDraft ? undefined : snapshot?.control.phase}
                shareSelection={
                  shareActive &&
                  shareInSelectionStage &&
                  shareDraft?.view === "timeline" &&
                  sessionId
                    ? {
                        eligibleRowIds: eligibleShareRowIds,
                        selectedRowIds: selectedShareRowIds,
                        onToggle: handleShareSelectionToggle,
                      }
                    : undefined
                }
                selectionActions={
                  !isDraft && sessionId && !readOnly && !selectionSideChat && !errored
                    ? {
                        enabled: resolveConversationSelectionTooltipEnabled({
                          selectionActionsEnabled: focused && !blockingInteractionId,
                          partialShareActive: shareActive,
                        }),
                        sideActionDisabled: selectionSideActionBlocked,
                        onAddToCurrentTask: handleAddSelectionToCurrentTask,
                        onAskInSideChat: handleOpenSelectionSideConversation,
                      }
                    : undefined
                }
              />
            </V4EditControlsRuntimeContext.Provider>
          </SessionPluginReferenceIconBoundary>
        )}

        {/* 订阅失败但历史仍在（换代退避耗尽、断线重连失败）：紧凑横幅挂在
            timeline 之后的 shrink-0 行，不随内容滚动、不遮挡底部 Dock。 */}
        {erroredWithHistory ? (
          <SessionSubscriptionErrorNotice
            error={state.lastError ?? intl.formatMessage({ id: "chat.error.connectionLost" })}
            sessionId={sessionId}
            workspacePath={workspacePath}
            onReconnect={handleRetrySubscribe}
          />
        ) : null}
      </div>
      {/* 子代理只读面板底部常驻状态行：timeline 之下的 shrink-0 行，不参与滚动。
          滚动到底部按钮挂在 timeline 根的 absolute bottom-3，天然落在 footer 之上，
          不重叠、不改滚动跟随语义。 */}
      {readOnlyStatusFooter ? (
        <SubagentStatusFooter
          snapshot={snapshot}
          sessionId={sessionId}
          modelSelectionView={modelSelectionView}
        />
      ) : null}
    </div>
  );
  return <SessionPaneRenderProfiler>{paneRoot}</SessionPaneRenderProfiler>;
}
