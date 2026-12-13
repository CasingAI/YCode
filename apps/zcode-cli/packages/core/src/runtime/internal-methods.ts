import type {
  CollaborationMode,
  Model,
  ModelInputMessage,
  ModelSelection,
  ModelSelectionOrigin,
  ModelUsageSummary,
  ModelStreamingPayload,
  ModelToolCall,
  ModelToolContract,
  MessageId,
  ProjectId,
  SessionEvent,
  SessionEventSink,
  SkillLoadOutcome,
  SubagentPort,
  TodoItem,
  SessionGoal,
  McpConnectionSnapshot,
  TargetChangedPayload,
  DynamicWorkflowRunProgressPayload,
  UserInputAutoResolutionUpdatedPayload,
  TraceContext,
  TurnSteerInput,
  TurnInputIntentMetadata,
  TurnSteerRejectReason,
  PendingInputReservationOutcome,
  TurnSteerResult,
  TurnId,
  ContextSourceSnapshot,
  TurnState,
  ToolSchedule,
  ToolExecutor,
  ToolRegistry,
  ContextBuilder,
  ExecutionShellSelection,
} from "./deps.js";
import type { BackgroundResultOriginMeta, ContextUsageBreakdownItem } from "@zcode/contracts";
import type { PlanExecuteMode } from "@zcode/shared";
import type { RuntimeCommand, RuntimeCommandId } from "./command-queue.js";
import type { RuntimeMessageEntry } from "../agent/message-history.js";
import type {
  ActiveTurnInfo,
  AcquireForegroundPromotionLeaseResult,
  ActiveTurnKind,
  ActiveTurnSteeringState,
  AgentRuntimeConfig,
  AgentRuntimeDeps,
  ContextUsageCategory,
  ContextUsageConfidence,
  ContextUsageMetric,
  ContextUsageMessageRoleBreakdown,
  ContextUsageSkillDetail,
  ContextUsageToolDetail,
  ContinueActiveTargetLoopOptions,
  DrainedPendingInputDiagnostics,
  ForegroundPromotionLeaseMode,
  EnqueueSubagentMessageInput,
  ResumeSessionOptions,
  ResumeSessionResult,
  RunModelTextRequestOptions,
  RuntimeModelTextResult,
  SealBackgroundTaskNotificationsInput,
  SessionModelGroupState,
  StopActiveForegroundExecutionOptions,
  StopActiveForegroundExecutionResult,
  TurnResult,
} from "./types.js";
import type {
  SessionPlanEntry,
  SessionPlanFileWrittenFact,
} from "./helpers/plan-file-continuity.js";

export interface AgentRuntimeCoreMethods {
  updateConfig(patch: Pick<AgentRuntimeConfig, "mode" | "language" | "outputStyle">): void;
  /** 会话语言（创建时快照的界面语言）；同值早返回，会话已落库时写 session entry。 */
  setSessionLanguage(language: string): Promise<void>;
  initializeSessionShellEnvironmentIfNeeded(
    selection: ExecutionShellSelection | (() => ExecutionShellSelection),
  ): boolean;
  getSessionShellSelection(): ExecutionShellSelection | undefined;
  getMode(): CollaborationMode;
  getPlanEnabled(): boolean;
  getReadOnlyEnabled(): boolean;
  /** 计划卡执行目标（只读）：仅 Plan 内存在，供 bootstrap 投影种子读取。 */
  getPlanExecuteMode(): PlanExecuteMode | undefined;
  getSessionLanguage(): string | undefined;
  grantPermissionFullAccess(interactionId: string, signal?: AbortSignal): Promise<string>;
  setExecutionState(
    input: { mode?: string; planEnabled?: boolean; readOnlyEnabled?: boolean },
    traceContext?: TraceContext,
  ): Promise<void>;
  getSessionModelSelection(): ModelSelection | undefined;
  setSessionModelSelection(selection: ModelSelection | undefined): void;
  /** 会话模型组状态（docs/specs/model-group.md）；undefined = 无组意图。 */
  getSessionModelGroupState(): SessionModelGroupState | undefined;
  setSessionModelGroupState(state: SessionModelGroupState | undefined): void;
  /** admission 唯一组状态写入口：内存 + runtime/model_group entry 同步落。 */
  applySessionModelGroupState(state: SessionModelGroupState | undefined): Promise<void>;
  getProjectId(): ProjectId;
  /**
   * 本会话的计划落盘事实（planId / toolCallId / 路径），读的是运行时自有的计划目录。
   * 冷恢复重推导 `plan_file_written` 事件时用它；没有文件系统通道时返回空数组。
   */
  listSessionPlanFileWrittenFacts(): Promise<SessionPlanFileWrittenFact[]>;
  /**
   * 会话计划目录条目（一条计划文件一条，按创建时间降序）。
   * 协议层用它填 v4/conversation/plans 的结果；没有文件系统通道时返回空数组。
   */
  listSessionPlanEntries(): Promise<SessionPlanEntry[]>;
  setWorkingDirectory(cwd: string): void;
  /** Agent worktree 隔离状态只读投影；undefined = 未隔离。 */
  getAgentWorktree(): { branch: string; path: string } | undefined;
  /**
   * 执行根迁移（docs/specs/agent-worktree-isolation.md）：同时改写 workingDirectory 与
   * workspaceRoot 并记录隔离状态、发 SessionWorktreeChanged。身份路径不参与迁移。
   */
  relocateExecutionRoot(
    cwd: string,
    worktree: { branch: string; path: string },
    traceContext?: TraceContext,
  ): Promise<void>;
  ensureSessionPersistedForExternalActivity(
    input: string,
    options?: {
      traceContext?: TraceContext;
      /** undefined 用 runtime 当前选择；null 明确不写初始选择。 */
      initialModelSelection?: ModelSelection | null;
    },
  ): Promise<void>;
  maybeStartSessionTitleGenerationFromExternalInput(
    input: string,
    options?: { goalSummaryTargetID?: string; traceContext?: TraceContext },
  ): void;
  setCustomSessionTitle(input: { title: string; traceContext: TraceContext }): Promise<void>;
  regenerateSessionTitle(input: { traceContext: TraceContext }): Promise<void>;
  recordUserInputAutoResolutionUpdate(
    input: UserInputAutoResolutionUpdatedPayload & { traceContext?: TraceContext },
  ): Promise<void>;
  recordDynamicWorkflowRunProgress(
    input: DynamicWorkflowRunProgressPayload & { traceContext?: TraceContext },
  ): Promise<void>;
  maybeStartGoalSummaryTitleGeneration(
    input: string,
    targetID: string,
    options?: { traceContext?: TraceContext },
  ): boolean;
  recordExternalUserPrompt(
    input: string,
    options?: {
      goalSummaryTargetID?: string;
      traceContext?: TraceContext;
      intent?: TurnInputIntentMetadata;
    },
  ): Promise<MessageId>;
  getActiveTurnInfo(): ActiveTurnInfo | undefined;
  enqueueDeferredInput(input: string | TurnSteerInput): Promise<TurnSteerResult>;
  steerTurn(input: string | TurnSteerInput): Promise<TurnSteerResult>;
  beginActiveTurn(
    turnId: TurnId,
    traceContext: TraceContext,
    kind: ActiveTurnKind,
    steerable: boolean,
    options?: { inputId?: string },
  ): ActiveTurnSteeringState;
  reserveTurnStart(turnId: TurnId, traceContext: TraceContext, kind: ActiveTurnKind): void;
  releaseTurnStart(turnId: TurnId): void;
  finishActiveTurn(activeTurn: ActiveTurnSteeringState | undefined): void;
  createPendingInputId(turnId: TurnId): string;
  rejectTurnSteer(
    reason: TurnSteerRejectReason,
    options: {
      activeTurn?: ActiveTurnSteeringState;
      expectedTurnId?: TurnId;
      inputPreview?: string;
      inputSize?: number;
      traceContext?: TraceContext;
    },
  ): Promise<TurnSteerResult>;
  hasPendingInput(activeTurn: ActiveTurnSteeringState): boolean;
  hasInlineGuidePendingInput(activeTurn: ActiveTurnSteeringState): boolean;
  fallbackPendingGuidesToQueue(options: {
    activeTurn: ActiveTurnSteeringState;
    events?: SessionEvent[];
    reasonCode: "guide.noToolBoundary" | "guide.turnInterrupted";
    traceContext: TraceContext;
  }): Promise<number>;
  drainPendingInput(options: {
    activeTurn: ActiveTurnSteeringState;
    events: SessionEvent[];
    traceContext: TraceContext;
  }): Promise<DrainedPendingInputDiagnostics | undefined>;
  enqueueRuntimeCommand(command: RuntimeCommand): void;
  drainRuntimeCommandQueue(): Promise<void>;
  hasActiveOrQueuedTurnWork(options?: { excludeForegroundPromotionLeaseId?: string }): boolean;
  hasResidencyBlockingWork(): boolean;
  trackResidencyBlockingWork<T>(work: Promise<T>): Promise<T>;
  getActiveForegroundExecutionId(): string | undefined;
  acquireForegroundPromotionLease(options: {
    leaseId: string;
    mode: ForegroundPromotionLeaseMode;
    promotedInputId: string;
  }): AcquireForegroundPromotionLeaseResult;
  releaseForegroundPromotionLease(leaseId: string): boolean;
  stopActiveForegroundExecution(
    options?: StopActiveForegroundExecutionOptions,
  ): StopActiveForegroundExecutionResult;
  enqueueBackgroundTaskNotification(notification: {
    originMeta?: BackgroundResultOriginMeta;
    taskId?: string;
    text: string;
    toolName?: string;
    traceContext: TraceContext;
  }): void;
  enqueueSubagentMessage(input: EnqueueSubagentMessageInput): undefined;
  drainPendingRuntimeCommandsForActiveLoop(): Promise<{
    backgroundSubagentResultConsumed: boolean;
    workflowResultConsumed: boolean;
    consumedCommandIds: RuntimeCommandId[];
    drained: number;
    messageIds: MessageId[];
    runtimeEntries: readonly RuntimeMessageEntry[];
  }>;
  sealBackgroundTaskNotifications(input: SealBackgroundTaskNotificationsInput): void;
  discardPendingInput(options: {
    activeTurn: ActiveTurnSteeringState;
    events?: SessionEvent[];
    reason: "turn_cancelled" | "turn_failed" | "session_resumed";
    traceContext: TraceContext;
  }): Promise<void>;
  removePendingInputById(options: {
    pendingInputId: string;
    reason: "user_removed" | "promoted";
    reservationId?: string;
    traceContext: TraceContext;
  }): Promise<boolean>;
  reservePendingInputById(options: {
    pendingInputId: string;
    reservationId: string;
    traceContext: TraceContext;
  }): Promise<PendingInputReservationOutcome>;
  markPendingInputPromoting(options: {
    pendingInputId: string;
    reservationId: string;
    traceContext: TraceContext;
  }): Promise<PendingInputReservationOutcome>;
  releasePendingInputReservation(options: {
    pendingInputId: string;
    reservationId: string;
    traceContext: TraceContext;
  }): Promise<boolean>;
  editPendingInputById(options: {
    pendingInputId: string;
    newText: string;
    traceContext: TraceContext;
  }): Promise<boolean>;
  reorderPendingInput(options: {
    pendingInputId: string;
    beforePendingInputId: string | null;
    traceContext: TraceContext;
  }): Promise<boolean>;
  setQueueAutoDrain(options: {
    autoDrain: boolean;
    pauseReason?: "drainFailed";
    traceContext: TraceContext;
  }): Promise<void>;
  completeExternalQueueDrain(): void;
  setFollowupMode(options: { mode: "queue" | "guide"; traceContext: TraceContext }): Promise<void>;
  emitModelSelected(options: {
    modelSelection: ModelSelection;
    model?: Model;
    effectiveReasoningLevel?: string;
    previousModelSelection?: ModelSelection | null;
    origin?: ModelSelectionOrigin;
    supportedThoughtLevels?: readonly string[];
    traceContext: TraceContext;
  }): Promise<void>;
  emitModeChanged(options: {
    mode: CollaborationMode;
    previousMode: CollaborationMode;
    traceContext: TraceContext;
  }): Promise<void>;
  discardPersistedPendingSteerInputs(traceContext: TraceContext): Promise<number>;
  /**
   * 补投升格原语：把孤儿用户输入（已受理未消费、历史丢弃/失败行）原子升格进转录。
   * 冷恢复补投、历史幽灵行捞取、回合逃逸兜底共用；不自动开回合。
   */
  promoteOrphanedUserInput(
    options: import("./methods/promote-orphaned-user-input.js").PromoteOrphanedUserInputOptions,
  ): Promise<import("./methods/promote-orphaned-user-input.js").PromoteOrphanedUserInputResult>;
  /** held 项按 id 丢弃（held 回落）：active turn 结束后经投影定位补 TurnSteerDiscarded。 */
  discardHeldPendingInputById(
    pendingInputId: string,
    traceContext: TraceContext,
    reservationId?: string,
    reason?: "user_removed" | "promoted",
  ): Promise<boolean>;
  /** 清空全部排队输入（clearQueueAndSend 执行件），返回丢弃条数。 */
  clearAllPendingInputs(traceContext: TraceContext): Promise<number>;
  createDefaultSubagentPort(deps: AgentRuntimeDeps): SubagentPort | undefined;
  getTools(model?: Model): ModelToolContract[];
  invalidateToolCache(): void;
  getToolRegistry(): ToolRegistry;
  getToolExecutor(): ToolExecutor;
  subscribeEvents(sink: SessionEventSink): () => void;
  getContextBuilder(): ContextBuilder;
  ensureContextInitialized(traceContext: TraceContext, model?: Model): Promise<void>;
  getSkillCatalog(traceContext: TraceContext): Promise<SkillLoadOutcome>;
  createContextBuilderFromSnapshot(
    snapshot: ContextSourceSnapshot,
    memoryRoot?: string,
    options?: { memoryIndexContent?: string; model?: Model; persistEnvInfo?: boolean },
  ): ContextBuilder;
  loadProjectMemoryRoot(traceContext: TraceContext): Promise<string | undefined>;
  logMemorySkipped(
    traceContext: TraceContext,
    reason: string,
    context?: Record<string, unknown>,
  ): void;
  injectPluginReferenceReminderFromTurn(
    userInput: string,
    traceContext: TraceContext,
    toolDisallowlist?: readonly string[],
  ): Promise<void>;
  startMcpStartup(traceContext: TraceContext): Promise<McpConnectionSnapshot> | undefined;
  initializeMcp(traceContext: TraceContext): Promise<void>;
  discoverSkillsForContext(traceContext: TraceContext): Promise<SkillLoadOutcome | undefined>;
  createConfigOnlyContextSnapshot(workingDirectory: string): ContextSourceSnapshot;
  initializeMessageHistoryFromContext(
    contextBuilder: ContextBuilder,
    traceContext: TraceContext,
  ): void;
  extractToolCallsFromResult(result: any): ModelToolCall[];
  shouldStreamModelText(): boolean;
  runModelTextRequest(options: RunModelTextRequestOptions): Promise<RuntimeModelTextResult>;
  logContextUsageSnapshot(
    options: RunModelTextRequestOptions,
    snapshot?: Record<string, unknown>,
  ): void;
  logModelRequestSteeringContext(options: {
    activeTurn?: ActiveTurnSteeringState;
    drained?: DrainedPendingInputDiagnostics;
    messages: ModelInputMessage[];
    modelStepCount: number;
    traceContext: TraceContext;
  }): void;
  buildModelMessageTailDiagnostics(
    messages: ModelInputMessage[],
    limit?: unknown,
  ): Array<Record<string, unknown>>;
  buildContextUsageSnapshot(options: RunModelTextRequestOptions): Record<string, unknown>;
  buildContextUsageBreakdownFromSnapshot(
    snapshot: Record<string, unknown>,
  ): ContextUsageBreakdownItem[];
  buildContextUsageCategory(
    name: ContextUsageCategory["name"],
    source: ContextUsageCategory["source"],
    metric: ContextUsageMetric,
  ): ContextUsageCategory;
  buildToolUsageDetail(tool: ModelToolContract): ContextUsageToolDetail;
  buildSkillUsageDetails(): ContextUsageSkillDetail[];
  buildMessageRoleBreakdown(
    messages: RunModelTextRequestOptions["messages"],
  ): ContextUsageMessageRoleBreakdown[];
  estimatedMetric(content: string, confidence: ContextUsageConfidence): ContextUsageMetric;
  estimatedMetricFromKnown(
    chars: number,
    tokens: number,
    confidence: ContextUsageConfidence,
  ): ContextUsageMetric;
  sumMetrics(
    values: Array<Pick<ContextUsageMetric, "chars" | "tokens">>,
    confidence: ContextUsageConfidence,
  ): ContextUsageMetric;
  emitModelStreamingEvent(
    payload: ModelStreamingPayload,
    traceContext: TraceContext,
    events: SessionEvent[],
    timestampMs?: number,
  ): Promise<void>;
  isProjectMemoryEnabled(): boolean;
  drainMemoryExtractions(timeoutMs?: number | null): Promise<void>;
  toScheduleState(schedule: ToolSchedule): TurnState["scheduledTools"];
  resumeFromStore(options?: ResumeSessionOptions): Promise<ResumeSessionResult>;
  readSessionTodosForContext(traceContext: TraceContext): Promise<TodoItem[]>;
  readSessionTargetForContext(traceContext: TraceContext): Promise<SessionGoal | null>;
  injectTargetStateIntoMessageHistory(target: SessionGoal | null): void;
  recordTargetChanged(input: TargetChangedPayload & { traceContext: TraceContext }): Promise<void>;
  recordGoalStateChangeReminder(input: {
    text: string;
    traceContext?: TraceContext;
  }): Promise<void>;
  continueActiveTargetIfIdle(options?: {
    traceContext?: TraceContext;
    abortSignal?: AbortSignal;
    inputId?: string;
    intent?: TurnInputIntentMetadata;
    verifyBeforeContinue?: boolean;
  }): Promise<TurnResult | null>;
  continueActiveTargetLoop(options: ContinueActiveTargetLoopOptions): Promise<TurnResult | null>;
  targetContinuationCandidate(traceContext: TraceContext): Promise<SessionGoal | null>;
  accountTargetTurnCompletion(input: {
    inputID: string;
    startedAtMs: number;
    startedTarget: SessionGoal | null;
    traceContext: TraceContext;
    usage?: ModelUsageSummary;
  }): Promise<void>;
  startTargetTurnAccounting(input: {
    inputID: string;
    startedAtMs: number;
    startedTarget: SessionGoal | null;
    traceContext: TraceContext;
  }): Promise<SessionGoal | null>;
  heartbeatTargetTurnAccounting(input: {
    inputID: string;
    seenAtMs: number;
    startedTarget: SessionGoal | null;
    traceContext: TraceContext;
  }): Promise<void>;
  finishTargetTurnAccounting(input: {
    inputID: string;
    endedAtMs: number;
    startedTarget: SessionGoal | null;
    status?: "paused";
    traceContext: TraceContext;
  }): Promise<SessionGoal | null>;
  pauseActiveTargetForCancellation(traceContext: TraceContext): Promise<void>;
  activatePausedTargetAfterResume(traceContext: TraceContext): Promise<SessionGoal | null>;
}
