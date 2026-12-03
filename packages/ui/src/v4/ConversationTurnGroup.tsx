/* eslint-disable max-lines -- turn group 需要在同一处维护普通 assistant 与后台结果的严格行序，拆分会重复 actions/preview/tail 协议。 */
import { useIsOfficeMode } from "@/hooks/useInterfaceMode.js";
import { Fragment, memo, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { BoxesIcon, ChevronRightIcon, NotepadTextIcon, PencilIcon, SearchIcon } from "lucide-react";
import {
  TID_CHAT_ASSISTANT_HISTORY_CONTENT,
  TID_CHAT_ASSISTANT_HISTORY_TRIGGER,
  TID_CHAT_BACKGROUND_RESULT_TITLE,
  TID_CHAT_LOADING,
  TID_V4_ROW,
  testId,
  type ZCodeApiRetryStatus,
} from "@zcode/shared";
import type {
  ApiRetryState,
  AttachmentRef,
  CommandAck,
  ConversationRowTarget,
  ToolCallRow,
  WorkflowNotificationMeta,
} from "@zcode/shared/zcode-protocol-v4";
import { ChatLoading } from "@/components/ai-elements/chat-loading.js";
import { ChatApiRetryStatus } from "@/chat-input-toolbar/display.js";
import { cn } from "@/components/lib/utils.js";
import {
  TIMELINE_COLLAPSIBLE_SCROLL_MARGIN_TOP_CLASS,
  preventTimelineCollapsibleFocusScroll,
} from "@/lib/timelineCollapsibleTriggerDom.js";
import {
  resolveTurnTopPaddingClass,
  turnStartsWithWorkflowNotificationCard,
} from "@/v4/timelineTopOcclusion.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { MessageActions } from "@/components/ai-elements/message.js";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible.js";
import { ToolCallBlock } from "@/ToolCallBlocks.js";
import {
  CronCreateAutomationCard,
  isCronAutomationCardToolCall,
  readCronCreateAutomationSummary,
  type CronCreateAutomationSummary,
} from "@/ToolCallBlocks/renderers/cron-create.js";
import {
  isOffPeakCreateToolCall,
  OffPeakCreateTaskCard,
  readOffPeakCreateTaskSummary,
  type OffPeakCreateTaskSummary,
} from "@/ToolCallBlocks/renderers/offpeak-create.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { AssistantPreviewCard } from "@/lib/assistantPreviewCards.js";
import { useAssistantCodeCommentFeatureEnabled } from "@/AssistantCodeCommentFeatureProvider.js";
import {
  buildAssistantCodeCommentCards,
  projectAssistantCodeComments,
  type AssistantCodeCommentCard,
} from "@/lib/assistantCodeComment.js";
import { useAssistantPreviewCardsForAssistantTextRow } from "@/v4/useAssistantPreviewCardsForRow.js";
import { shouldShowTurnChatLoading } from "@/v4/chatLoadingVisibility.js";
import {
  buildAssistantWorkRenderItems,
  buildAgentSessionByIdentity,
  buildAgentTitleByIdentity,
  ENABLE_CUA_TOOL_CALL_GROUPING,
  ENABLE_TURN_PROCESS,
  type ConversationAssistantWorkRenderItem,
} from "@/v4/conversationAssistantWorkItems.js";
import { formatProcessText } from "@/v4/conversationProcess.js";
import {
  summarizeFileActivityChanges,
  type ConversationFileActivityRenderItem,
  type ConversationProcessChildItem,
} from "@/v4/conversationFileActivity.js";
import {
  buildFileActivityPersistOpenKey,
  buildProcessPersistOpenKey,
} from "@/v4/conversationProcessOpenKey.js";
import {
  conversationFlowGapSides,
  flowGapPaddingClass,
  flowItemGapClass,
  HISTORY_CONTENT_DEFAULT_PADDING_CLASS,
  lastRenderedFlowItemEndsWithBorderedShell,
  TURN_PROCESS_CONTENT_GAP_CLASS,
  workItemGapClass,
} from "@/v4/conversationWorkItemGap.js";
import { ToolLayout } from "@/ToolCallBlocks/ToolLayout.js";
import {
  getEditKindLabelMessageId,
  renderDiffCount,
  renderFileChip,
  renderFilePath,
} from "@/ToolCallBlocks/renderers.js";
import { resolveFileDisplayDescriptor } from "@/lib/fileDisplay.js";
import { extractPlanToolCallContent, getPlanDirectoryTitle } from "@/lib/planToolCall.js";
import { resolveToolCallIdentity } from "@/lib/toolIdentity.js";
import type { ConversationCuaGroupEvent } from "@/v4/conversationCuaGroups.js";
import { ConversationAgentToolCallRow } from "@/v4/ConversationAgentToolCallRow.js";
import { ConversationFileSummaryPanel } from "@/v4/ConversationFileSummaryPanel.js";
import { WorkflowNotificationToolRow } from "@/v4/WorkflowNotificationToolRow.js";
import { ConversationWorkflowDigests } from "@/v4/ConversationWorkflowDigests.js";
import { ConversationWorkflowCompletion } from "@/v4/ConversationWorkflowCompletion.js";
import { resolveWorkflowTurnDigests } from "@/v4/workflowTurnDigests.js";
import { resolveWorkflowTurnCompletion } from "@/v4/workflowTurnCompletion.js";
import { ConversationAssistantTextActions } from "@/v4/ConversationRowView.js";
import { readAssistantFeedback } from "@/v4/ConversationRowView.js";
import type { AssistantFeedbackHandler } from "@/v4/ConversationRowView.js";
import type { ConversationRowRenderContext } from "@/v4/conversationRowContext.js";
import type {
  AssistantWorkRow,
  ConversationTurnFlowItem,
  ConversationTurnRenderUnit,
  ConversationTurnWorkSegment,
} from "@/v4/conversationTurnRenderUnits.js";
import { formatConversationWorkDuration } from "@/v4/conversationWorkDuration.js";
import {
  formatWorkSegmentUsage,
  resolveWorkSegmentUsage,
} from "@/v4/conversationWorkSegmentUsage.js";
import { ConversationTurnRow, resolveAssistantCopyText } from "@/v4/ConversationTurnRow.js";
import { ConversationHookDetailsAction } from "@/v4/ConversationHookDetailsAction.js";
import { ConversationTurnInfoAction } from "@/v4/ConversationTurnInfoAction.js";
import { toolCallRowToLegacyNode } from "@/v4/toolCallRowAdapter.js";

interface ConversationTurnGroupProps {
  unit: ConversationTurnRenderUnit;
  /** 仅由 Timeline 注入给当前 live turn；历史 turn 永远不携带运行时 retry。 */
  apiRetry?: ApiRetryState | null;
  context: ConversationRowRenderContext;
  onFork?: (target: ConversationRowTarget) => void;
  onRetry?: (target: ConversationRowTarget) => void;
  onFeedbackChange?: AssistantFeedbackHandler;
  onEdit?: (
    target: ConversationRowTarget,
    newText: string,
    attachments?: readonly AttachmentRef[],
    workspaceMode?: "preserve" | "rewind",
  ) => Promise<CommandAck | boolean | void> | CommandAck | boolean | void;
  /** 分享选择阶段在正文左侧显示本轮勾选入口。 */
  shareSelection?: {
    eligibleRowIds: ReadonlySet<number>;
    selectedRowIds: ReadonlySet<number>;
    onToggle: (rowId: number) => void;
  };
}

interface CronAutomationTurnCard {
  rowId: number;
  toolCallId: string;
  automation: CronCreateAutomationSummary;
}

interface OffPeakTurnCard {
  rowId: number;
  toolCallId: string;
  task: OffPeakCreateTaskSummary;
}

const MIN_VISIBLE_API_RETRY_ATTEMPT = 3;

function toRetryStatus(apiRetry: ApiRetryState): ZCodeApiRetryStatus {
  const attempt = Math.max(1, Math.floor(apiRetry.attempt));
  // v4 maxAttempts 包含首次请求，而展示口径是重试次数；直接展示会把
  // 默认 10 次重试写成 1/11。
  const maxRetries = Math.max(Math.floor(apiRetry.maxAttempts) - 1, attempt);
  return {
    kind: "api_retry",
    attempt,
    maxRetries,
    retryDelayMs: 0,
    errorStatus: null,
    error: apiRetry.reasonCode,
  };
}

function TurnChatLoadingSlot({
  apiRetry,
  eligible,
}: {
  apiRetry: ApiRetryState | null;
  eligible: boolean;
}) {
  const { intl, locale } = useZCodeIntl();
  const retryStatus = useMemo(() => (apiRetry ? toRetryStatus(apiRetry) : null), [apiRetry]);
  // 前两次短暂恢复对用户等价于普通加载；保留 apiRetry 运行态，但只在
  // 第三次重试开始后显示计数。必须在 retry/loading 分支前收敛，否则会留下空 slot，
  // 而不是回退到 ChatLoading。
  const visibleRetryStatus =
    retryStatus && retryStatus.attempt >= MIN_VISIBLE_API_RETRY_ATTEMPT ? retryStatus : null;
  if (!visibleRetryStatus && !eligible) return null;
  return (
    <div data-zcode-chat-loading-slot="true" className="min-h-5">
      {visibleRetryStatus ? (
        <ChatApiRetryStatus apiRetry={visibleRetryStatus} intl={intl} locale={locale} />
      ) : (
        // running 是 ChatLoading 的权威事实；额外静默计时会让 projection
        // 更新反复重启可见性，并使 UI 晚于真实状态。
        <ChatLoading loading data-testid={TID_CHAT_LOADING} size="sm" />
      )}
    </div>
  );
}

function ConversationToolGroupRow({
  item,
  context,
}: {
  item: Extract<ConversationAssistantWorkRenderItem, { kind: "cuaGroup" }>;
  context: ConversationRowRenderContext;
}) {
  const renderAssistantMessage = useCallback(
    (event: Extract<ConversationCuaGroupEvent, { kind: "assistantMessage" }>) => (
      <ConversationTurnRow
        row={event.row}
        context={context}
        hideAssistantActions
        assistantCodeCommentProjectionEnabled={false}
      />
    ),
    [context],
  );
  const renderReasoning = useCallback(
    (event: Extract<ConversationCuaGroupEvent, { kind: "reasoning" }>) => (
      <ConversationTurnRow row={event.row} context={context} reasoningContentVariant="nested" />
    ),
    [context],
  );
  const visibleCuaEvents = item.events;
  return (
    <div
      data-row-id={item.rowId}
      data-conversation-selectable="true"
      data-testid={testId(TID_V4_ROW, String(item.rowId))}
    >
      <ToolCallBlock
        toolCallNode={item.node}
        workspacePath={context.workspacePath}
        theme={context.theme}
        codePreviewSettings={context.codePreviewSettings}
        onOpenCodeViewer={context.onOpenCodeViewer}
        onOpenFileLink={context.onOpenFileLink}
        onOpenBrowserUrl={context.onOpenBrowserUrl}
        onOpenAutomationsMain={context.onOpenAutomationsMain}
        // history/background 兼容路径只传虚拟父节点时，已被分组投影消费的
        // Assistant message / reasoning 没有交给 renderer，展开后会永久丢失。
        cuaGroupEvents={visibleCuaEvents}
        renderCuaAssistantMessage={item.kind === "cuaGroup" ? renderAssistantMessage : undefined}
        renderCuaReasoning={item.kind === "cuaGroup" ? renderReasoning : undefined}
      />
    </div>
  );
}

function ConversationCuaGroupRow({
  item,
  context,
}: {
  item: Extract<ConversationTurnFlowItem, { kind: "cuaGroup" }>;
  context: ConversationRowRenderContext;
}) {
  const renderAssistantMessage = useCallback(
    (event: Extract<(typeof item.events)[number], { kind: "assistantMessage" }>) => (
      <ConversationTurnRow
        row={event.row}
        context={context}
        hideAssistantActions
        assistantCodeCommentProjectionEnabled={false}
      />
    ),
    [context],
  );
  const renderReasoning = useCallback(
    (event: Extract<(typeof item.events)[number], { kind: "reasoning" }>) => (
      <ConversationTurnRow row={event.row} context={context} reasoningContentVariant="nested" />
    ),
    [context],
  );
  const visibleCuaEvents = item.events;
  return (
    <div
      data-row-id={item.rowId}
      data-conversation-selectable="true"
      data-testid={testId(TID_V4_ROW, String(item.rowId))}
    >
      <ToolCallBlock
        toolCallNode={item.node}
        workspacePath={context.workspacePath}
        theme={context.theme}
        codePreviewSettings={context.codePreviewSettings}
        onOpenCodeViewer={context.onOpenCodeViewer}
        onOpenFileLink={context.onOpenFileLink}
        onOpenBrowserUrl={context.onOpenBrowserUrl}
        onOpenAutomationsMain={context.onOpenAutomationsMain}
        cuaGroupEvents={visibleCuaEvents}
        renderCuaAssistantMessage={renderAssistantMessage}
        renderCuaReasoning={renderReasoning}
      />
    </div>
  );
}

/**
 * 单个未折叠渲染项的 kind 分发。顶层列表与过程行内容共用一份，避免两处分发漂移。
 */
function ConversationWorkRenderItem({
  item,
  context,
  assistantCodeCommentProjectionEnabled = false,
}: {
  item: ConversationProcessChildItem;
  context: ConversationRowRenderContext;
  assistantCodeCommentProjectionEnabled?: boolean;
}) {
  if (item.kind === "row") {
    return (
      <ConversationTurnRow
        row={item.row}
        context={context}
        hideAssistantActions={item.row.kind === "assistantText"}
        assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
      />
    );
  }
  if (item.kind === "agentToolCall") {
    return <ConversationAgentToolCallRow item={item} context={context} />;
  }
  if (item.kind === "fileActivity") {
    return <ConversationFileActivityRow item={item} context={context} />;
  }
  return <ConversationToolGroupRow item={item} context={context} />;
}

const TURN_PROCESS_ICON = (
  <BoxesIcon className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
);

/**
 * 回合过程行：连续的过程行（查阅 / 终端 / 编辑 / 思考）收成一行计数，展开后回到原有各行。
 * 运行中用 forceOpen 而不是 autoOpen + autoCollapseOnComplete：后者依赖 isRunning 的
 * true→false 跳变，而回合结束时 flow item 的 key 会变、整个列表重挂载，模块级展开态表里
 * autoOpen 写下的「开」会被新实例恢复，跳变却再也不会发生，该组就永远展开了。
 * forceOpen 只是「默认展开」（forceOpenDismissible）：运行中用户仍可手动收起，不必等回合结束。
 */
function ConversationProcessRow({
  item,
  context,
}: {
  item: Extract<ConversationAssistantWorkRenderItem, { kind: "process" }>;
  context: ConversationRowRenderContext;
}) {
  const { intl } = useZCodeIntl();
  const { nodes } = item;
  const summaryText = useMemo(() => formatProcessText(intl, item.counts), [intl, item.counts]);
  const renderContent = useCallback(
    () => (
      <div className={cn("ml-2 border-border border-l pl-3.5", TURN_PROCESS_CONTENT_GAP_CLASS)}>
        {nodes.map((node) => (
          <ConversationWorkRenderItem key={node.key} item={node} context={context} />
        ))}
      </div>
    ),
    [context, nodes],
  );
  return (
    // 不打 data-row-id：过程行内展开后子行会各自带上锚点，外层再标一次会让同一 rowId 出现两个
    // 命中点，find 定位与选择提示都会锚到整块而非具体行。行锚点仍由子行自己提供。
    // 行首不带类别词：这一行的内容本身就是「查阅/终端/编辑/思考」的计数，再顶一个「过程」
    // 只是重复，还会把计数挤到分隔点之后。类别词缺席时分隔点也一并省掉。
    <ToolLayout
      toolId={item.key}
      persistOpenKey={buildProcessPersistOpenKey(context.sessionId, context.logEpoch, item.key)}
      icon={TURN_PROCESS_ICON}
      canToggle
      forceOpen={item.running}
      forceOpenDismissible
      isRunning={item.running}
      kindLabel={null}
      primaryText={summaryText}
      expandedPrimaryText={summaryText}
      animateSummaryContent
      summaryContentKey={`${item.key}:${nodes.length}:${item.running ? "running" : "done"}`}
      renderContent={renderContent}
    />
  );
}

const FILE_ACTIVITY_READ_ICON = (
  <SearchIcon className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
);
const FILE_ACTIVITY_EDIT_ICON = (
  <PencilIcon className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
);

/**
 * 文件活动行：过程段内部连续、同文件、同动作、同终态的读取/编辑合成一条摘要。
 * 摘要行默认收起；展开后按原序渲染组内每一行，复用现有 row 分发，因此每条仍带自己的
 * data-row-id、展开态与错误详情。摘要行本身不挂 data-row-id，避免同一 rowId 出现两个锚点。
 */
function ConversationFileActivityRow({
  item,
  context,
}: {
  item: ConversationFileActivityRenderItem;
  context: ConversationRowRenderContext;
}) {
  const { intl } = useZCodeIntl();
  const descriptor = useMemo(
    () => resolveFileDisplayDescriptor(item.path, { basePath: context.workspacePath }),
    [context.workspacePath, item.path],
  );
  // diff 聚合只在摘要行真正渲染时算；流式期间未展开的组不反复解析 patch。
  const changeSummary = useMemo(
    () => (item.bucket === "changes" ? summarizeFileActivityChanges(item.rows, item.path) : null),
    [item.bucket, item.path, item.rows],
  );

  const kindLabel = useMemo(() => {
    if (item.bucket !== "changes") {
      return intl.formatMessage({ id: `chat.toolCall.activity.${item.bucket}` });
    }
    const lastRow = item.rows[item.rows.length - 1];
    const source = lastRow ? toolCallRowToLegacyNode(lastRow).toolCall : undefined;
    return intl.formatMessage({
      id: getEditKindLabelMessageId(
        changeSummary?.operationKinds ?? [],
        changeSummary?.actionLabels ?? [],
        false,
        source,
      ),
    });
  }, [changeSummary, intl, item.bucket, item.rows]);

  const openFile = useCallback(() => {
    context.onOpenCodeViewer?.({
      type: "file",
      title: descriptor.fileName,
      path: item.path,
    });
  }, [context.onOpenCodeViewer, descriptor.fileName, item.path]);

  const primaryText = useMemo(
    () =>
      renderFileChip({
        summary: {
          path: item.path,
          actionLabel: "Edited",
          operationKind: "edit",
          fileName: descriptor.fileName,
          filePath: descriptor.filePath,
          fileIconSrc: descriptor.fileIconSrc,
        },
        clickable: Boolean(context.onOpenCodeViewer),
        onClick: openFile,
        basePath: context.workspacePath,
      }),
    [context.onOpenCodeViewer, context.workspacePath, descriptor, item.path, openFile],
  );

  const countLabel = intl.formatMessage(
    { id: "chat.toolCall.fileActivity.calls" },
    { count: item.rows.length },
  );
  const diffCount = useMemo(() => {
    const countNode = (
      <span
        className="inline-flex shrink-0 items-center whitespace-nowrap font-mono text-foreground-subtle tabular-nums"
        title={countLabel}
        aria-label={countLabel}
      >
        ×{item.rows.length}
      </span>
    );
    if (item.bucket !== "changes") {
      return countNode;
    }
    return (
      <span className="inline-flex items-center gap-1.5">
        {renderDiffCount(changeSummary?.changeStat ?? undefined)}
        {countNode}
      </span>
    );
  }, [changeSummary, countLabel, item.bucket, item.rows.length]);

  const statusLabel = useMemo(() => {
    switch (item.status) {
      case "error":
        return intl.formatMessage({ id: "chat.toolCall.status.failed" });
      case "cancelled":
        return intl.formatMessage({ id: "chat.toolCall.status.stopped" });
      case "denied":
        return intl.formatMessage({ id: "chat.toolCall.status.denied" });
      default:
        return undefined;
    }
  }, [intl, item.status]);

  const renderContent = useCallback(
    () => (
      <div className={cn("ml-2 border-border border-l pl-3.5", TURN_PROCESS_CONTENT_GAP_CLASS)}>
        {item.rows.map((row) => (
          <ConversationWorkRenderItem
            key={`row:${row.rowId}`}
            item={{ kind: "row", key: `row:${row.rowId}`, row }}
            context={context}
          />
        ))}
      </div>
    ),
    [context, item.rows],
  );

  return (
    <ToolLayout
      toolId={item.key}
      persistOpenKey={buildFileActivityPersistOpenKey(
        context.sessionId,
        context.logEpoch,
        item.key,
      )}
      icon={item.bucket === "changes" ? FILE_ACTIVITY_EDIT_ICON : FILE_ACTIVITY_READ_ICON}
      canToggle
      kindLabel={kindLabel}
      primaryText={primaryText}
      secondaryText={renderFilePath(descriptor.filePath, context.workspacePath)}
      diffCount={diffCount}
      statusLabel={statusLabel}
      statusTooltip={statusLabel}
      showFailureStatus={item.status === "error" || item.status === "denied"}
      showStatusLabel={item.status === "cancelled" || item.status === "denied"}
      title={descriptor.normalizedPath}
      renderContent={renderContent}
    />
  );
}

const PLAN_CALL_RECORD_ICON = (
  <NotepadTextIcon className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
);

/**
 * 脱流后留在原位的紧凑 CreatePlan 调用记录。
 *
 * 这条渲染路径必须独立于 `resolveRenderer`：`SwitchModeToolCallBlock` 的三个分支全部由
 * 内容有无决定，计划行的内容是在场的，走分发链必然重新渲染出完整卡片——原位一张、轮末
 * 一张，重复渲染比不脱流更糟。这里直接用 `ToolLayout` 出一条平铺行，与同文件的
 * `ConversationProcessRow` 同款。
 */
export function ConversationPlanCallRecordRow({ row }: { row: ToolCallRow }) {
  const { intl } = useZCodeIntl();
  const toolCall = useMemo(() => toolCallRowToLegacyNode(row).toolCall, [row]);
  const identity = useMemo(() => resolveToolCallIdentity(toolCall), [toolCall]);
  const { markdown, overview, title } = useMemo(
    () => extractPlanToolCallContent(toolCall, ""),
    [toolCall],
  );
  // 标题解析与折叠卡同一条规则：显式 title 优先，回退正文首个 H1 / 首个非空行。
  const primaryText =
    title ??
    (markdown ? getPlanDirectoryTitle(markdown) : undefined) ??
    overview ??
    identity.toolName;
  // 摘要行是单行盒子，标题不能折行把 border-b 分隔线顶下去。标题按定义是短标题，
  // 但拿不到显式 title 时会回退正文首个非空行，那可能是一整段话——超出部分收成省略号，
  // 全文交给 title 悬停看。min-w-0 不能省：它是 flex 子项，不给就压不下宽度。
  // 用 useMemo 保住 ToolLayout 的 memo，每次渲染现造元素会让浅比较永远不成立。
  const primaryTextNode = useMemo(
    () => <span className="min-w-0 truncate">{primaryText}</span>,
    [primaryText],
  );
  const isRunning =
    row.status === "inputStreaming" || row.status === "pendingApproval" || row.status === "running";
  return (
    <ToolLayout
      toolId={toolCall.toolId}
      icon={PLAN_CALL_RECORD_ICON}
      canToggle={false}
      kindLabel={intl.formatMessage({ id: "planTool.panel.planTab" })}
      primaryText={primaryTextNode}
      title={primaryText ?? undefined}
      isRunning={isRunning}
    />
  );
}

/**
 * flow 容器里分类过的项退出默认 20px 规则的标记。必须与间距 class 同时出现：
 * 只有 class 没有标记时，容器那条同权重的 `[&>*+*]:mt-3` 会按样式表顺序盖掉它。
 */
function flowGapProps(gapClassName: string | undefined): { "data-flow-gap"?: string } {
  return gapClassName === undefined ? {} : { "data-flow-gap": "true" };
}

function ConversationAssistantWorkItems({
  rows,
  context,
  stageTailIsRunning = false,
  assistantCodeCommentProjectionEnabled = false,
  historyContainer,
  gapClassName,
}: {
  rows: readonly AssistantWorkRow[];
  context: ConversationRowRenderContext;
  stageTailIsRunning?: boolean;
  /** running turn 的正文可能暂时落在 history renderer，仍需隐藏特化协议原文。 */
  assistantCodeCommentProjectionEnabled?: boolean;
  historyContainer?: {
    chunkKey: string;
    open: boolean;
  };
  /** 作为 flow 直接子元素时的外边距（`flowItemGapClass`）；history 外壳里改放进动画层内部。 */
  gapClassName?: string;
}) {
  const items = useMemo(
    () =>
      buildAssistantWorkRenderItems(rows, {
        stageTailIsRunning,
        enableCuaGrouping: ENABLE_CUA_TOOL_CALL_GROUPING,
        enableProcess: ENABLE_TURN_PROCESS,
      }),
    [stageTailIsRunning, rows],
  );

  // history 外壳不能在这层投影前创建：当 CUA 消费原 message
  // 或运行中 shell 被延迟分类时，会留下 pt-5 和空的工作项容器。只有确认
  // 内层存在可渲染项后才创建 CollapsibleContent，让外壳与内容一起消失。
  if (items.length === 0) {
    return null;
  }

  // 连续工作项容器的间距按相邻两项的类型给：两侧都不是带边框外壳的块才 2px 连成一片，
  // 只要有一侧是（计划卡、自动化卡等）就沿用收紧前的 16px（块上下对称）。详见 workItemGapClass。
  //
  // history 外壳里间距不能挂在外层根上（会多算一段外壳高度），改由下面的 pt-* 承担，
  // 因此这一层只在普通块上挂间距 class 与 data-flow-gap 标记（退出 flow 容器的默认间距）。
  const rootGapClassName = historyContainer === undefined ? gapClassName : undefined;
  const content = (
    <div className={cn("flex flex-col", rootGapClassName)} {...flowGapProps(rootGapClassName)}>
      {items.map((item, index) => (
        <div key={item.key} className={workItemGapClass(index, items)}>
          {item.kind === "process" ? (
            <ConversationProcessRow item={item} context={context} />
          ) : (
            <ConversationWorkRenderItem
              item={item}
              context={context}
              assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
            />
          )}
        </div>
      ))}
    </div>
  );

  if (!historyContainer) {
    return content;
  }

  return (
    <CollapsibleContent
      data-testid={testId(TID_CHAT_ASSISTANT_HISTORY_CONTENT, historyContainer.chunkKey)}
      data-history-open={String(historyContainer.open)}
    >
      <div className={flowGapPaddingClass(gapClassName) ?? HISTORY_CONTENT_DEFAULT_PADDING_CLASS}>
        {content}
      </div>
    </CollapsibleContent>
  );
}

function resolveCronAutomationTurnCards(
  rows: readonly AssistantWorkRow[],
): CronAutomationTurnCard[] {
  let cards: CronAutomationTurnCard[] = [];

  for (const row of rows) {
    if (row.kind !== "toolCall" || row.status !== "success") {
      continue;
    }

    const normalizedToolName = row.toolName.toLowerCase().replace(/[^a-z0-9]/gu, "");
    if (normalizedToolName === "crondelete") {
      const deletedAutomationId = readCronDeleteAutomationId(row);
      if (deletedAutomationId) {
        // 只累计本轮成功的 Create/Update 会忽略后续 CronDelete，导致已经
        // 撤销的中间结果仍被提升成轮尾成功卡片。
        cards = cards.filter((card) => card.automation.automationId !== deletedAutomationId);
      }
      continue;
    }

    const node = toolCallRowToLegacyNode(row);
    if (!isCronAutomationCardToolCall(node.toolCall)) {
      continue;
    }

    const automation = readCronCreateAutomationSummary(node.toolCall);
    if (!automation) {
      continue;
    }

    if (automation.automationId) {
      cards = cards.filter((card) => card.automation.automationId !== automation.automationId);
    }
    cards.push({
      rowId: row.rowId,
      toolCallId: row.toolCallId,
      automation,
    });
  }

  return cards;
}

// 只收本轮 status==="success" 的 OffPeakCreate；同 id 重复输出保留最新一次。
// 刻意不复用 resolveCronAutomationTurnCards——那套带 CronDelete 撤销过滤语义，闲时无对应工具。
function resolveOffPeakTurnCards(rows: readonly AssistantWorkRow[]): OffPeakTurnCard[] {
  let cards: OffPeakTurnCard[] = [];

  for (const row of rows) {
    if (row.kind !== "toolCall" || row.status !== "success") {
      continue;
    }
    const node = toolCallRowToLegacyNode(row);
    if (!isOffPeakCreateToolCall(node.toolCall)) {
      continue;
    }
    const task = readOffPeakCreateTaskSummary(node.toolCall);
    if (!task) {
      continue;
    }
    if (task.offPeakTaskId) {
      cards = cards.filter((card) => card.task.offPeakTaskId !== task.offPeakTaskId);
    }
    cards.push({
      rowId: row.rowId,
      toolCallId: row.toolCallId,
      task,
    });
  }

  return cards;
}

function parseJsonRecord(value: unknown): Record<string, unknown> | null {
  let candidate = value;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate) as unknown;
    } catch {
      return null;
    }
  }
  return typeof candidate === "object" && candidate !== null && !Array.isArray(candidate)
    ? (candidate as Record<string, unknown>)
    : null;
}

function readCronDeleteAutomationId(
  row: Extract<AssistantWorkRow, { kind: "toolCall" }>,
): string | undefined {
  for (const candidate of [row.output?.text, row.input, row.inputText]) {
    const record = parseJsonRecord(candidate);
    const id = record?.id;
    if (typeof id === "string" && id.trim()) {
      return id.trim();
    }
  }
  return undefined;
}

function CronAutomationTurnCards({
  cards,
  context,
}: {
  cards: readonly CronAutomationTurnCard[];
  context: ConversationRowRenderContext;
}) {
  if (cards.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-col gap-3">
      {cards.map((card) => (
        <CronCreateAutomationCard
          key={`${card.rowId}:${card.toolCallId}`}
          automation={card.automation}
          onOpenAutomationsMain={context.onOpenAutomationsMain}
        />
      ))}
    </div>
  );
}

function OffPeakTurnCards({
  cards,
  context,
}: {
  cards: readonly OffPeakTurnCard[];
  context: ConversationRowRenderContext;
}) {
  if (cards.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-col gap-3">
      {cards.map((card) => (
        <OffPeakCreateTaskCard
          key={`${card.rowId}:${card.toolCallId}`}
          task={card.task}
          onOpenAutomationsMain={context.onOpenAutomationsMain}
        />
      ))}
    </div>
  );
}

function AssistantHistoryStatus({
  segment,
  open,
  turnId,
}: {
  segment: ConversationTurnWorkSegment;
  open: boolean;
  turnId: string;
}) {
  const { intl, locale } = useZCodeIntl();
  const durationLabel = formatConversationWorkDuration(
    segment.workStatus?.durationMs,
    intl,
    locale,
  );
  const label =
    segment.workStatus?.state === "interrupted"
      ? durationLabel
        ? intl.formatMessage({ id: "chat.history.stoppedFor" }, { duration: durationLabel })
        : intl.formatMessage({ id: "chat.history.stopped" })
      : segment.workStatus?.state === "running"
        ? intl.formatMessage({ id: "chat.history.workingFor" }, { duration: durationLabel ?? "" })
        : durationLabel
          ? intl.formatMessage({ id: "chat.history.workedFor" }, { duration: durationLabel })
          : intl.formatMessage({ id: "chat.history.worked" });
  const usageLabel = formatWorkSegmentUsage(
    resolveWorkSegmentUsage({ usage: segment.usage, rows: segment.assistantWorkRows }),
    intl,
    locale,
  );

  return (
    // mt-0 + data-flow-gap：工作段表头退出 Collapsible 那条默认兄弟间距，紧贴上方块。
    // 它自带 border-b 分隔线，上方是用户气泡这类已有边框的独立盒子，再叠一段外边距
    // 只是重复分段。下方那一段（表头与首个助手块之间）仍走容器默认，两者不要一起归零。
    <div
      data-flow-gap="true"
      className="mt-0 flex w-full items-center border-b border-[var(--color-border)]/50 pb-1"
    >
      <CollapsibleTrigger asChild>
        <button
          type="button"
          data-testid={testId(TID_CHAT_ASSISTANT_HISTORY_TRIGGER, segment.key)}
          data-history-open={String(open)}
          // 鼠标点击不抢焦点：button 聚焦会触发浏览器 scroll-into-view，把刚点的行
          // 对齐到滚动容器顶边，展开内容开头被悬浮顶栏（h-14）盖住；键盘 Tab 聚焦不变。
          onMouseDown={preventTimelineCollapsibleFocusScroll}
          className={cn(
            TIMELINE_COLLAPSIBLE_SCROLL_MARGIN_TOP_CLASS,
            "group/history-message inline-flex min-w-0 max-w-full items-center gap-2 text-left text-ui-base text-foreground-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-input-border-focused)]",
          )}
        >
          <span className="truncate">{label}</span>
          {usageLabel ? (
            <span className="shrink-0 text-ui-sm text-foreground-subtlest">· {usageLabel}</span>
          ) : null}
          {!segment.assistantHistoryDefaultOpen ? (
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-4 shrink-0 text-[var(--color-foreground-subtlest)] opacity-70 transition-transform",
                open ? "rotate-90" : "rotate-0",
              )}
            />
          ) : null}
        </button>
      </CollapsibleTrigger>
      <ConversationTurnInfoAction segment={segment} turnId={turnId} className="ml-auto shrink-0" />
    </div>
  );
}

function ConversationWorkSegmentFlow({
  segment,
  context,
  turnId,
  onFork,
  onRetry,
  onEdit,
  assistantCopyText,
  assistantPreviewCards,
  assistantPreviewCardsAutoOpenKey,
  assistantCodeCommentCards,
  assistantCodeCommentProjectionEnabled,
  canForkLatestAssistant,
  canRetryLatestAssistant,
  shareSelectionToggle,
  shareSelectionRowId,
}: {
  segment: ConversationTurnWorkSegment;
  context: ConversationRowRenderContext;
  turnId: string;
  onFork?: (target: ConversationRowTarget) => void;
  onRetry?: (target: ConversationRowTarget) => void;
  onEdit?: ConversationTurnGroupProps["onEdit"];
  assistantCopyText?: string;
  assistantPreviewCards: AssistantPreviewCard[];
  assistantPreviewCardsAutoOpenKey?: string;
  assistantCodeCommentCards: AssistantCodeCommentCard[];
  assistantCodeCommentProjectionEnabled: boolean;
  canForkLatestAssistant: boolean;
  canRetryLatestAssistant: boolean;
  shareSelectionToggle?: ReactNode;
  shareSelectionRowId?: number;
}) {
  const [historyOpen, setHistoryOpen] = useState(segment.assistantHistoryDefaultOpen);
  useEffect(() => {
    setHistoryOpen(segment.assistantHistoryDefaultOpen);
  }, [segment.assistantHistoryDefaultOpen, segment.key]);

  const shouldShowHistoryStatus = segment.workStatus !== undefined;
  const firstAssistantFlowItemIndex = segment.flowItems.findIndex(
    (item) => item.kind !== "userInput",
  );
  let historyChunkIndex = 0;
  const open = segment.assistantHistoryDefaultOpen ? true : historyOpen;
  const flowGapSides = useMemo(
    () => conversationFlowGapSides(segment.flowItems),
    [segment.flowItems],
  );

  return (
    <Collapsible
      open={open}
      onOpenChange={segment.assistantHistoryDefaultOpen ? undefined : setHistoryOpen}
      // 外层 flex gap 不属于 Radix 测量的 content 高度，收起到 0 后会在
      // display:none 的最后一帧再少一整段。普通兄弟用外边距保持原盒模型，history
      // 的间距则放进动画层。
      //
      // 默认 12px 只留给用户气泡与其后第一个助手块——这两处是分界，气泡要独立成段。
      // 助手侧内容之间的间距由 flowItemGapClass 算在项自己身上，带 data-flow-gap 的项
      // 退出这条默认规则，否则同权重的 mt-* 会被它盖掉；工作段表头（AssistantHistoryStatus）
      // 也走这条退出通道：它自带 border-b 分隔线，上方紧贴，不吃这 12px。
      className="history-message flex flex-col [&>*+*:not([data-slot='collapsible-content']):not([data-flow-gap])]:mt-3"
    >
      {segment.flowItems.map((item, index) => {
        const stageTailIsRunning =
          segment.workStatus?.state === "running" &&
          index === segment.flowItems.length - 1 &&
          (item.kind === "assistantHistory" || item.kind === "assistantWork");
        const showHistoryStatus = shouldShowHistoryStatus && index === firstAssistantFlowItemIndex;
        const gapClassName = flowItemGapClass(index, flowGapSides);
        const itemKey =
          item.kind === "userInput" ||
          item.kind === "assistantText" ||
          item.kind === "inlineBoundary" ||
          item.kind === "planCallRecord" ||
          item.kind === "planCard"
            ? `${item.kind}:${item.row.rowId}`
            : `${item.kind}:${item.rows[0]?.rowId ?? index}`;
        let content: React.ReactNode;

        if (item.kind === "userInput") {
          const userRow = (
            <ConversationTurnRow
              row={item.row}
              context={context}
              onEdit={item.row.actions?.canEdit === true ? onEdit : undefined}
            />
          );
          content =
            shareSelectionToggle && item.row.rowId === shareSelectionRowId ? (
              <div className="relative">
                {shareSelectionToggle}
                {userRow}
              </div>
            ) : (
              userRow
            );
        } else if (item.kind === "cuaGroup") {
          const group = <ConversationCuaGroupRow item={item} context={context} />;
          if (item.flowKind === "assistantHistory") {
            const chunkKey =
              historyChunkIndex === 0 ? segment.key : `${segment.key}:chunk-${historyChunkIndex}`;
            historyChunkIndex += 1;
            content = (
              <CollapsibleContent
                data-testid={testId(TID_CHAT_ASSISTANT_HISTORY_CONTENT, chunkKey)}
                data-history-open={String(open)}
              >
                <div
                  className={
                    flowGapPaddingClass(gapClassName) ?? HISTORY_CONTENT_DEFAULT_PADDING_CLASS
                  }
                >
                  {group}
                </div>
              </CollapsibleContent>
            );
          } else {
            content = (
              <div className={gapClassName} {...flowGapProps(gapClassName)}>
                {group}
              </div>
            );
          }
        } else if (item.kind === "assistantHistory") {
          const chunkKey =
            historyChunkIndex === 0 ? segment.key : `${segment.key}:chunk-${historyChunkIndex}`;
          historyChunkIndex += 1;
          content = (
            <ConversationAssistantWorkItems
              rows={item.rows}
              context={context}
              stageTailIsRunning={stageTailIsRunning}
              assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
              historyContainer={{ chunkKey, open }}
              gapClassName={gapClassName}
            />
          );
        } else if (item.kind === "assistantText") {
          // 正文段是独立 flow 项，直接作为容器子元素渲染：间距必须自己带，
          // 否则会吃到容器默认的 20px，把过程流在正文处切成两截。
          content = (
            <div className={gapClassName} {...flowGapProps(gapClassName)}>
              <ConversationTurnRow
                row={item.row}
                context={context}
                onFork={item.latest && canForkLatestAssistant ? onFork : undefined}
                onRetry={item.latest && canRetryLatestAssistant ? onRetry : undefined}
                hideAssistantActions={!item.latest}
                deferAssistantActions={item.latest}
                assistantCopyText={item.latest ? assistantCopyText : undefined}
                assistantPreviewCards={item.latest ? assistantPreviewCards : undefined}
                assistantPreviewCardsAutoOpenKey={
                  item.latest ? assistantPreviewCardsAutoOpenKey : undefined
                }
                assistantCodeCommentCards={item.latest ? assistantCodeCommentCards : undefined}
                assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
              />
            </div>
          );
        } else if (item.kind === "planCallRecord") {
          // 原位只留「这里调用过」：紧凑平铺行，不带展开态，也不带任何动作入口。
          content = (
            <div className={gapClassName} {...flowGapProps(gapClassName)}>
              <ConversationPlanCallRecordRow row={item.row} />
            </div>
          );
        } else if (item.kind === "inlineBoundary") {
          content = (
            <div className={gapClassName} {...flowGapProps(gapClassName)}>
              <ConversationTurnRow row={item.row} context={context} />
            </div>
          );
        } else if (item.kind === "planCard") {
          // 脱流到轮末的完整计划卡仍走 ConversationTurnRow：它最终落到
          // ToolCallBlock，`onOpenPlanDetail` / `onExecutePlan` 两个入口与行锚点
          // 都与计划卡还在原位时完全一致。
          content = (
            <div className={gapClassName} {...flowGapProps(gapClassName)}>
              <ConversationTurnRow row={item.row} context={context} />
            </div>
          );
        } else {
          content = (
            <ConversationAssistantWorkItems
              rows={item.rows}
              context={context}
              stageTailIsRunning={stageTailIsRunning}
              assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
              gapClassName={gapClassName}
            />
          );
        }

        return (
          <Fragment key={itemKey}>
            {showHistoryStatus ? (
              <AssistantHistoryStatus segment={segment} open={open} turnId={turnId} />
            ) : null}
            {content}
          </Fragment>
        );
      })}
      {shouldShowHistoryStatus && firstAssistantFlowItemIndex < 0 ? (
        <AssistantHistoryStatus segment={segment} open={open} turnId={turnId} />
      ) : null}
    </Collapsible>
  );
}

/**
 * 这一轮渲染成 work 段的那份分段。
 *
 * 提到模块级是因为间距判定（`turnFlowEndsWithBorderedShell`）也要读「flow 的最后
 * 一项是谁」。两边各推一遍，早晚会漂：判定说末尾是张卡、渲染说末尾是正文，工具栏
 * 的容器内边距就会按错的档位补，卡片下方重新压成 0。
 */
function resolveTurnWorkSegments(unit: ConversationTurnRenderUnit): ConversationTurnWorkSegment[] {
  const projectedWorkSegments = unit.workSegments ?? [];
  if (projectedWorkSegments.length === 0) {
    return [
      {
        key: unit.key,
        flowItems: unit.flowItems,
        assistantWorkRows: unit.assistantWorkRows,
        assistantHistoryRows: unit.assistantHistoryRows,
        assistantFollowingRows: unit.assistantFollowingRows,
        assistantHistoryDefaultOpen: unit.assistantHistoryDefaultOpen,
        ...(unit.workStatus ? { workStatus: unit.workStatus } : {}),
      },
    ];
  }
  if (projectedWorkSegments.length > 1) {
    return projectedWorkSegments;
  }
  return [
    {
      ...projectedWorkSegments[0]!,
      // 兼容仍直接构造/覆写旧 render unit 的调用方；真实 guide 多段不走这个分支。
      assistantHistoryDefaultOpen: unit.assistantHistoryDefaultOpen,
    },
  ];
}

function ConversationTurnFlow({
  unit,
  apiRetry,
  context,
  onFork,
  onRetry,
  onEdit,
  assistantCopyText,
  assistantCodeCommentCards,
  assistantCodeCommentProjectionEnabled,
  assistantPreviewCardsAutoOpenKey,
  shareSelectionToggle,
  shareSelectionRowId,
}: {
  unit: ConversationTurnRenderUnit;
  apiRetry: ApiRetryState | null;
  context: ConversationRowRenderContext;
  onFork?: (target: ConversationRowTarget) => void;
  onRetry?: (target: ConversationRowTarget) => void;
  onEdit?: ConversationTurnGroupProps["onEdit"];
  assistantCopyText?: string;
  assistantCodeCommentCards: AssistantCodeCommentCard[];
  assistantCodeCommentProjectionEnabled: boolean;
  assistantPreviewCardsAutoOpenKey?: string;
  shareSelectionToggle?: ReactNode;
  shareSelectionRowId?: number;
}) {
  // 产品语义：可见正文或工具不代表主轮已经结束；ChatLoading 跟随**会话**运行态，
  // 但等待用户回答/授权时由交互 UI 独占进度反馈。
  const showLoading = shouldShowTurnChatLoading({
    // isLastTurn 是放置约束（只有末轮允许亮，否则每轮都亮），与显隐判据分两层。
    isLastTurn: unit.isLastTurn,
    blockedByActiveWork: context.chatLoadingBlockedByActiveWork === true,
    blockedByInteraction: context.chatLoadingBlockedByInteraction === true,
    sessionRunning: context.sessionRunning === true,
    rows: unit.assistantWorkRows,
  });
  const assistantPreviewCards = useAssistantPreviewCardsForAssistantTextRow({
    row: unit.latestAssistantTextRow,
    assistantTextRows: unit.assistantTextRows,
    latestAssistantTextRow: unit.latestAssistantTextRow,
    workspacePath: context.workspacePath,
    workspaceHomePath: context.workspaceHomePath,
    fileChangesTarget: unit.header?.entityId
      ? { rowId: unit.header.rowId, entityId: unit.header.entityId }
      : null,
    fileChangesState: unit.header?.fileChanges?.state,
    fetchFileChanges: context.fetchFileChanges,
  });

  if (unit.timelineOnly) {
    return (
      <div className="flex flex-col gap-2">
        <ConversationAssistantWorkItems
          rows={unit.assistantWorkRows}
          context={context}
          stageTailIsRunning={unit.isRunning}
          assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
        />
        <TurnChatLoadingSlot apiRetry={apiRetry} eligible={showLoading} />
      </div>
    );
  }

  const workSegments = resolveTurnWorkSegments(unit);
  if (
    workSegments.every(
      (segment) => segment.flowItems.length === 0 && segment.workStatus === undefined,
    ) &&
    !showLoading
  ) {
    return null;
  }

  const latestAssistantTextRow = unit.latestAssistantTextRow;
  const canRetryLatestAssistant = latestAssistantTextRow?.actions?.canRetry === true;
  const canForkLatestAssistant = latestAssistantTextRow?.actions?.canFork === true;

  // 即使恢复了 guide 的 row 全序，也不能让所有 history chunk 共享同一个
  // Collapsible。accepted guide 现在由 CLI workSegments 定界，每段组件自行维护折叠状态。
  return (
    <div className="flex flex-col gap-3">
      {workSegments.map((segment) => (
        <ConversationWorkSegmentFlow
          key={segment.key}
          segment={segment}
          context={context}
          turnId={unit.turnId}
          onFork={onFork}
          onRetry={onRetry}
          onEdit={onEdit}
          assistantCopyText={assistantCopyText}
          assistantPreviewCards={assistantPreviewCards}
          assistantPreviewCardsAutoOpenKey={assistantPreviewCardsAutoOpenKey}
          assistantCodeCommentCards={assistantCodeCommentCards}
          assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
          canForkLatestAssistant={canForkLatestAssistant}
          canRetryLatestAssistant={canRetryLatestAssistant}
          shareSelectionToggle={shareSelectionToggle}
          shareSelectionRowId={shareSelectionRowId}
        />
      ))}
      <TurnChatLoadingSlot apiRetry={apiRetry} eligible={showLoading} />
    </div>
  );
}

/**
 * 能撑起「后台结果头」这套渲染的来源白名单。
 *
 * 这里刻意仍是白名单而不是直接信任 schema：`originMeta` 在 userInputRow 上是 optional，
 * 跨版本仍可能出现第四个取值，而没见过的来源拿不到合适的标题语义，退回普通 assistant
 * 分支比谎报一个标题好。
 *
 * workflow run 的 `backgroundSource` 是 `"workflow"`（CLI 侧
 * `background-tasks.ts` 在 CreateWorkflow 终态上报，title 由 `workflowTaskSubject` 铸造），
 * 原本落在白名单外，于是一条 run 跑完之后那一轮**既没有标题、也退化成按工时折叠的普通
 * assistant 段落**——后台结果分组整个消失。标题不需要本地化：它由 CLI 权威给出，
 * bash / subagent 同样直接透传。
 */
const BACKGROUND_RESULT_TITLE_SOURCES: ReadonlySet<string> = new Set([
  "bash",
  "subagent",
  "workflow",
]);

function resolveBackgroundResultTitle(unit: ConversationTurnRenderUnit): string | undefined {
  if (unit.header?.origin !== "backgroundResult") return undefined;
  const originMeta = unit.header.originMeta;
  if (!originMeta?.workId.trim() || !originMeta.title.trim()) return undefined;
  if (!BACKGROUND_RESULT_TITLE_SOURCES.has(originMeta.backgroundSource)) {
    return undefined;
  }
  return originMeta.title.trim();
}

/**
 * 该轮是否以 workflow 通知卡（ToolLayout 行）开头。
 *
 * 用于两处：`ConversationBackgroundResultWork` 决定渲染通知行还是裸标题行；轮容器决定是否
 * 去掉轮顶 `pt-14`。后台结果轮没有可见的 user 行，通知卡就是轮内第一个节点——若照常保留
 * 轮顶 padding，卡片上方会叠出一整段轮顶留白 + 上一轮 pb-2，用户判为多余。
 */
function resolveWorkflowNotification(
  unit: ConversationTurnRenderUnit,
): WorkflowNotificationMeta | undefined {
  if (unit.header?.origin !== "backgroundResult") return undefined;
  const originMeta = unit.header.originMeta;
  return originMeta?.backgroundSource === "workflow" ? originMeta.workflowNotification : undefined;
}

/**
 * 后台结果轮的标题行，同时是该轮过程行折叠的触发器。
 *
 * 与工作段表头 `AssistantHistoryStatus` 共用同一套外壳（`border-b` + 无图标文本行），所以
 * chevron 的出没规则也照抄那边：默认展开（该轮运行中）时不画、点不动；收起后才画，并随
 * `open` 旋转。
 *
 * `canCollapse=false`（该轮没有任何过程行）走纯 div 形态，class 与折叠能力都不渲染——
 * 不给用户一个点开是空的入口。
 */
export function ConversationBackgroundResultTitle({
  title,
  testIdKey,
  open,
  canCollapse,
  defaultOpen,
}: {
  title: string;
  testIdKey: string;
  open: boolean;
  canCollapse: boolean;
  defaultOpen: boolean;
}) {
  const titleText = (
    <span
      data-testid={testId(TID_CHAT_BACKGROUND_RESULT_TITLE, testIdKey)}
      className="min-w-0 whitespace-pre-wrap break-words text-left text-ui-base text-[var(--color-foreground-subtle)]"
    >
      {title}
    </span>
  );

  if (!canCollapse) {
    return (
      <div className="flex w-full border-b border-[var(--color-border)]/50 pb-1">{titleText}</div>
    );
  }

  return (
    <CollapsibleTrigger asChild>
      <button
        type="button"
        data-history-open={String(open)}
        // 与工作段表头同一个理由：button 聚焦会触发浏览器 scroll-into-view，把刚点的行
        // 对齐到滚动容器顶边，展开内容开头被悬浮顶栏（h-14）盖住；键盘 Tab 聚焦不变。
        onMouseDown={preventTimelineCollapsibleFocusScroll}
        className={cn(
          TIMELINE_COLLAPSIBLE_SCROLL_MARGIN_TOP_CLASS,
          "flex w-full items-start gap-2 border-b border-[var(--color-border)]/50 pb-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-input-border-focused)]",
        )}
      >
        {titleText}
        {!defaultOpen ? (
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "mt-1 size-4 shrink-0 text-[var(--color-foreground-subtlest)] opacity-70 transition-transform",
              open ? "rotate-90" : "rotate-0",
            )}
          />
        ) : null}
      </button>
    </CollapsibleTrigger>
  );
}

function ConversationBackgroundResultWork({
  unit,
  apiRetry,
  context,
  onFork,
  onRetry,
  title,
  assistantCopyText,
  assistantCodeCommentCards,
  assistantCodeCommentProjectionEnabled,
  assistantPreviewCardsAutoOpenKey,
}: {
  unit: ConversationTurnRenderUnit;
  apiRetry: ApiRetryState | null;
  context: ConversationRowRenderContext;
  onFork?: (target: ConversationRowTarget) => void;
  onRetry?: (target: ConversationRowTarget) => void;
  title: string;
  assistantCopyText?: string;
  assistantCodeCommentCards: AssistantCodeCommentCard[];
  assistantCodeCommentProjectionEnabled: boolean;
  assistantPreviewCardsAutoOpenKey?: string;
}) {
  const hasHistory = unit.assistantHistoryRows.length > 0;
  const hasFollowing = unit.assistantFollowingRows.length > 0;
  // 唤醒轮仍在运行时默认展开：唤醒过程要实时可见，且这一态不提供收起入口（chevron 也不画）。
  // 轮次收口后自动收起。状态机与工作段表头同款——本地 state + 按默认值/key 复位，
  // 因此用户在运行中的手动选择会被收口那一刻的自动收起覆盖，与工作段表头一致。
  const historyDefaultOpen = unit.isRunning;
  const [historyOpen, setHistoryOpen] = useState(historyDefaultOpen);
  useEffect(() => {
    setHistoryOpen(historyDefaultOpen);
  }, [historyDefaultOpen, unit.key]);
  const historyExpanded = historyDefaultOpen || historyOpen;
  const showLoading = shouldShowTurnChatLoading({
    // isLastTurn 是放置约束（只有末轮允许亮，否则每轮都亮），与显隐判据分两层。
    isLastTurn: unit.isLastTurn,
    blockedByActiveWork: context.chatLoadingBlockedByActiveWork === true,
    blockedByInteraction: context.chatLoadingBlockedByInteraction === true,
    sessionRunning: context.sessionRunning === true,
    rows: unit.assistantWorkRows,
  });
  const latestAssistantTextRow = unit.latestAssistantTextRow;
  const assistantPreviewCards = useAssistantPreviewCardsForAssistantTextRow({
    row: latestAssistantTextRow,
    assistantTextRows: unit.assistantTextRows,
    latestAssistantTextRow,
    workspacePath: context.workspacePath,
    workspaceHomePath: context.workspaceHomePath,
    fileChangesTarget: unit.header?.entityId
      ? { rowId: unit.header.rowId, entityId: unit.header.entityId }
      : null,
    fileChangesState: unit.header?.fileChanges?.state,
    fetchFileChanges: context.fetchFileChanges,
  });

  // 后台结果已经由独立唤醒轮总结过；复用普通 assistant 的工时折叠
  // 会显示不准确的分段耗时，并让一段短总结产生没有意义的收起状态。
  //
  // workflow run 的 workflow 通知带结构化载荷时改渲染既有工具卡语法的通知行（替换裸标题行）；
  // 载荷缺席（批量轮、旧 transcript、bash/subagent）→ 原样退回标题行。
  const workflowNotification = resolveWorkflowNotification(unit);
  const workflowRunId = unit.header?.originMeta?.workId;
  // 打开 run 详情：宿主注入 onOpenWorkflowRun + 联查到 toolCallId 才可点；冷恢复查不到时
  // 展开体内不渲染链接。toolCallId 走投影/journal 联查表，与 CreateWorkflow 工具卡同一条打开路径。
  const workflowRunSummary =
    workflowNotification && workflowRunId
      ? context.workflowRunByRunId?.get(workflowRunId)
      : undefined;
  const openWorkflowRun =
    workflowNotification &&
    workflowRunId &&
    context.onOpenWorkflowRun &&
    context.sessionId &&
    workflowRunSummary?.toolCallId
      ? () =>
          context.onOpenWorkflowRun?.({
            parentSessionId: context.sessionId!,
            toolCallId: workflowRunSummary.toolCallId!,
            runId: workflowRunId,
            workflowName: title,
          })
      : undefined;
  const workflowPendingQids =
    workflowNotification && workflowRunId
      ? context.workflowRunPendingQuestionsByRunId?.get(workflowRunId)
      : undefined;
  // 产物 chip → 全尺寸查看 tab。门比 `openWorkflowRun` 松一格：产物 tab 只需要
  // (parentSessionId, runId, artifactId)，**不需要** toolCallId——它不画因果图，也就不必
  // 回到那条 CreateWorkflow 工具行。冷恢复后联查不到 toolCallId 的通知行因此仍能开产物。
  const openWorkflowArtifact =
    workflowNotification && workflowRunId && context.onOpenWorkflowArtifact && context.sessionId
      ? (artifactId: string) => {
          // 载荷里那一枚的 `contentType`（终态通知才有产物清单）：宿主据它决定 html 产物
          // 直接开浏览器 tab 还是开产物 tab，所以这里带得到就带上。载荷刻意不带 `sourcePath`
          // （状态帧体积），宿主缺席时自己查 journal 补。
          const contentType =
            workflowNotification.kind === "terminal"
              ? workflowNotification.artifacts?.find((candidate) => candidate.id === artifactId)
                  ?.contentType
              : undefined;
          context.onOpenWorkflowArtifact?.({
            parentSessionId: context.sessionId!,
            runId: workflowRunId,
            artifactId,
            ...(contentType === undefined ? {} : { contentType }),
          });
        }
      : undefined;

  return (
    <div className="flex flex-col gap-3">
      {workflowNotification ? (
        <WorkflowNotificationToolRow
          notification={workflowNotification}
          runName={title}
          testIdKey={unit.key}
          theme={context.theme}
          onOpenRun={openWorkflowRun}
          onOpenArtifact={openWorkflowArtifact}
          pendingQids={workflowPendingQids}
        />
      ) : (
        // 标题行与过程行合成一个 Collapsible：唤醒轮和普通工作段表头观感对齐。
        // 外层 flex gap 不承担标题↔过程行那一段——它不属于 Radix 测量的 content 高度，
        // 收起到 0 后会在最后一帧多留一整段。间距因此放进 CollapsibleContent 内部。
        <Collapsible
          open={historyExpanded}
          onOpenChange={historyDefaultOpen ? undefined : setHistoryOpen}
          className="flex flex-col"
        >
          <ConversationBackgroundResultTitle
            title={title}
            testIdKey={unit.key}
            open={historyExpanded}
            canCollapse={hasHistory}
            defaultOpen={historyDefaultOpen}
          />
          {hasHistory ? (
            <CollapsibleContent>
              <div className={cn("flex flex-col gap-2", HISTORY_CONTENT_DEFAULT_PADDING_CLASS)}>
                <ConversationAssistantWorkItems
                  rows={unit.assistantHistoryRows}
                  context={context}
                  assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
                />
              </div>
            </CollapsibleContent>
          ) : null}
        </Collapsible>
      )}
      {latestAssistantTextRow ? (
        <ConversationTurnRow
          key={`${latestAssistantTextRow.rowId}:${latestAssistantTextRow.entityId ?? ""}`}
          row={latestAssistantTextRow}
          context={context}
          onFork={latestAssistantTextRow.actions?.canFork === true ? onFork : undefined}
          onRetry={latestAssistantTextRow.actions?.canRetry === true ? onRetry : undefined}
          deferAssistantActions
          assistantCopyText={assistantCopyText}
          assistantPreviewCards={assistantPreviewCards}
          assistantPreviewCardsAutoOpenKey={assistantPreviewCardsAutoOpenKey}
          assistantCodeCommentCards={assistantCodeCommentCards}
          assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
        />
      ) : null}
      {hasFollowing ? (
        <ConversationAssistantWorkItems
          rows={unit.assistantFollowingRows}
          context={context}
          assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
        />
      ) : null}
      <TurnChatLoadingSlot apiRetry={apiRetry} eligible={showLoading} />
    </div>
  );
}

function ConversationTurnGroupImpl({
  unit,
  apiRetry = null,
  context,
  onFork,
  onRetry,
  onFeedbackChange,
  onEdit,
  shareSelection,
}: ConversationTurnGroupProps) {
  const isOfficeMode = useIsOfficeMode();
  const { intl } = useZCodeIntl();
  const visibleUserRows = useMemo(() => unit.visibleUserInputs, [unit.visibleUserInputs]);
  const agentTitleByIdentity = useMemo(
    () => context.agentTitleByIdentity ?? buildAgentTitleByIdentity(unit.assistantWorkRows),
    [context.agentTitleByIdentity, unit.assistantWorkRows],
  );
  // Timeline 缺席时的本轮回退：SendMessage 行的可打开身份与标题索引同一来源。
  const agentSessionByIdentity = useMemo(
    () => context.agentSessionByIdentity ?? buildAgentSessionByIdentity(unit.assistantWorkRows),
    [context.agentSessionByIdentity, unit.assistantWorkRows],
  );
  const latestAssistantTextRow = unit.latestAssistantTextRow;
  const assistantSectionReading = context.assistantSectionReading;
  const assistantSectionReadingEligible =
    !unit.isRunning &&
    !unit.timelineOnly &&
    unit.header?.state === "completedSuccess" &&
    latestAssistantTextRow?.state === "complete";
  const assistantRowContext = useMemo<ConversationRowRenderContext>(
    () => ({
      ...context,
      agentTitleByIdentity,
      agentSessionByIdentity,
      ...(assistantSectionReading
        ? {
            assistantSectionReading: {
              ...assistantSectionReading,
              turnId: unit.turnId,
              finalRowId: assistantSectionReadingEligible
                ? latestAssistantTextRow?.rowId
                : undefined,
              finalRowEligible: assistantSectionReadingEligible,
              turnRunning: unit.isRunning,
            },
          }
        : {}),
    }),
    [
      agentSessionByIdentity,
      agentTitleByIdentity,
      assistantSectionReading,
      assistantSectionReadingEligible,
      context,
      latestAssistantTextRow?.rowId,
      unit.isRunning,
      unit.turnId,
    ],
  );
  const assistantPreviewPptxAutoOpenTarget = context.assistantPreviewPptxAutoOpenTarget;
  const codeCommentCardsEnabled = useAssistantCodeCommentFeatureEnabled();
  const assistantCodeCommentProjectionEnabled =
    codeCommentCardsEnabled &&
    (unit.isRunning ||
      latestAssistantTextRow?.state === "complete" ||
      latestAssistantTextRow?.state === "interrupted");
  const assistantRawCopyText = useMemo(
    () => resolveAssistantCopyText(unit),
    [unit.assistantTextRows, unit.assistantWorkRows, unit.latestAssistantTextRow],
  );
  const assistantCopyText = useMemo(
    () =>
      assistantCodeCommentProjectionEnabled && assistantRawCopyText !== undefined
        ? projectAssistantCodeComments(assistantRawCopyText, {
            streaming: unit.isRunning,
          }).visibleText
        : assistantRawCopyText,
    [assistantRawCopyText, assistantCodeCommentProjectionEnabled, unit.isRunning],
  );
  const assistantCodeCommentCards = useMemo(
    () =>
      codeCommentCardsEnabled &&
      assistantRawCopyText !== undefined &&
      // 卡片与 zcode-file-citation 的预览卡片保持一致：流式期间只投影正文，
      // 只有终态 row 才生成卡片，避免运行中卡片先出现又因模型续写而回滚。
      (latestAssistantTextRow?.state === "complete" ||
        latestAssistantTextRow?.state === "interrupted")
        ? buildAssistantCodeCommentCards(assistantRawCopyText, context.workspacePath, 50, {
            homePath: context.workspaceHomePath,
          })
        : [],
    [
      assistantRawCopyText,
      codeCommentCardsEnabled,
      context.workspaceHomePath,
      context.workspacePath,
      latestAssistantTextRow?.state,
    ],
  );
  const cronAutomationTurnCards = useMemo(
    () => (unit.isRunning ? [] : resolveCronAutomationTurnCards(unit.assistantWorkRows)),
    [unit.assistantWorkRows, unit.isRunning],
  );
  // 上方已是工具摘要；下方运行卡在联接到 run 后立即显示，不能再等主代理回复结束。
  // 依赖联接表保持实时更新，并由解析器按 runId 去重。直接启动轮
  // 的 run 卡也从这里出：那一轮没有用户气泡、没有助手内容，run 卡就是它的全部呈现。
  const workflowRunByToolCallId = context.workflowRunByToolCallId;
  const workflowRunByRunId = context.workflowRunByRunId;
  const workflowGraphByToolCallId = context.workflowGraphByToolCallId;
  const workflowTurnDigests = useMemo(
    () =>
      resolveWorkflowTurnDigests(unit, {
        byToolCallId: workflowRunByToolCallId,
        byRunId: workflowRunByRunId,
        graphByToolCallId: workflowGraphByToolCallId,
      }),
    [unit, workflowGraphByToolCallId, workflowRunByRunId, workflowRunByToolCallId],
  );
  // 完成卡：主代理消化 completed 通知的那一轮，轮尾落卡。
  // 同一条门（轮结束）；联接只认 byRunId——通知轮里没有 CreateWorkflow 行可按 toolCallId 联。
  const workflowTurnCompletion = useMemo(
    () =>
      unit.isRunning
        ? undefined
        : resolveWorkflowTurnCompletion(unit.header, { byRunId: workflowRunByRunId }),
    [unit.header, unit.isRunning, workflowRunByRunId],
  );
  const offPeakTurnCards = useMemo(
    () => (unit.isRunning ? [] : resolveOffPeakTurnCards(unit.assistantWorkRows)),
    [unit.assistantWorkRows, unit.isRunning],
  );
  const canRenderAssistantActions =
    !unit.timelineOnly &&
    latestAssistantTextRow?.state === "complete" &&
    assistantCopyText !== undefined;
  const hasHookActions =
    // Hook action 与 copy/feedback/fork 共用 turn eligibility；
    // timelineOnly 维护 turn（compact/modelChange marker 轮）即使带历史遗留的
    // didExecute=true Hook row 也不得露出图标，否则 /compact 轮会凭 SessionStart
    // Hook 误挂出一个不可解释的操作栏。
    !unit.timelineOnly &&
    !unit.isRunning &&
    unit.hookInvocations.some((row) => row.executions.some((execution) => execution.didExecute));
  const canRetryLatestAssistant = latestAssistantTextRow?.actions?.canRetry === true;
  const canForkLatestAssistant = latestAssistantTextRow?.actions?.canFork === true;
  // 轮级操作行常态 opacity-0，却在流内实打实占 24px；又因为它是 group/assistant-turn
  // 的最后一个 flex 子项，还额外制造了一条 gap。当且仅当它确实会渲染、且确实是最后
  // 一个子项时（没有轮尾 block 排在它后面），改成绝对定位脱流，高度归零。
  //
  // 四条约束，少一条就是视觉回归：
  // 1. 定位祖先是 group/assistant-turn 上的 relative。group-hover/assistant-turn 判定的是
  //    DOM 后代，绝对定位后按钮仍是同一容器的后代，hover 显隐语义不变。
  // 2. 横向必须用 left-0 而不是 right-0：流内时这一行是 flex-col 的子项，默认
  //    align-items:stretch 把它拉满整宽，而 MessageActions 自己没有 justify-*，按钮是
  //    靠左排的。改成 right-0 会把整条工具栏平移到右侧。
  // 3. 纵向用 bottom-0。它的包含块是本容器（relative）的 **padding box**，所以补的
  //    pb-* 会被工具栏自己吃掉，而不是把它推离最后一块内容：pb-6(24) 时工具栏顶边正好
  //    压在内容底边上（间距 0），pb-9(36) 才顶开 12px。只加定位类不补内边距，工具栏会
  //    往上盖住最后一块内容 24px（文件变更摘要就是这么被盖的）。补多宽见
  //    turnTailActionsPaddingClass。不借下一轮的 pt-*，也就不受 workflow 通知卡轮
  //    pt-0 的影响。
  // 4. 判定必须带上「是否真的会渲染」。只有 assistantTailRows 为空是不够的：
  //    canRenderAssistantActions 与 hasHookActions 都为 false 时根本没有这一行，
  //    此时加定位类和内边距等于凭空多出 24px 空白。
  const rendersTurnTailActions =
    (canRenderAssistantActions && latestAssistantTextRow !== undefined) || hasHookActions;
  const turnTailActionsFloats = rendersTurnTailActions && unit.assistantTailRows.length === 0;
  // [@media(hover:none)] 让触屏端常驻，不会动下面的脱流几何：脱流时容器补的 pb-6/pb-9
  // 是静态计算、不看 hover，24px 空间本来就预留好了，常驻只是把它填上、不产生位移。
  const turnTailActionsClassName = cn(
    "opacity-0 transition-opacity group-hover/assistant-turn:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100",
    turnTailActionsFloats && "absolute bottom-0 left-0",
  );
  // 工具栏上方该留多少，取决于它紧贴的是正文还是一张卡：
  // - 紧贴正文：0。和正文旁边那排消息级小按钮一致，贴在一起反而和谐，正文自己已经
  //   是可辨识的块，再加一段会把工具栏推成独立块。
  // - 紧跟卡片：12px。卡片是独立块，上下都要留白。工具栏脱流后它下方的 gap 一起没了，
  //   不补的话卡片就变成「上面 16、下面 0」，头重脚轻。
  // ⚠️ 往这个容器里加新的**独立组件**轮尾块时必须同步登记进 toolbarFollowsCard，
  // 否则新卡片下方会重新出现 0 间距。flow 内的卡不用登记：末尾是不是卡由
  // lastRenderedFlowItemEndsWithBorderedShell 从 flow 自己算出来。
  const toolbarFollowsCard =
    workflowTurnCompletion !== undefined ||
    workflowTurnDigests.length > 0 ||
    cronAutomationTurnCards.length > 0 ||
    offPeakTurnCards.length > 0 ||
    (!isOfficeMode && Boolean(unit.header?.fileChanges)) ||
    unit.browserTurnEndRows.length > 0 ||
    lastRenderedFlowItemEndsWithBorderedShell(resolveTurnWorkSegments(unit));
  const turnTailActionsPaddingClass = !turnTailActionsFloats
    ? undefined
    : toolbarFollowsCard
      ? "pb-9" // 36 = 卡片下方 12 + 工具栏 24
      : "pb-6"; // 24 = 只有工具栏，贴住正文
  const backgroundResultTitle = resolveBackgroundResultTitle(unit);
  const hasAssistantWorkContent = unit.timelineOnly
    ? unit.assistantWorkRows.length > 0
    : unit.assistantWorkRows.length > 0 ||
      unit.workSegments?.some((segment) => segment.workStatus?.state === "running") === true ||
      unit.workStatus?.state === "running";
  const hasAssistantTurnContent =
    hasAssistantWorkContent ||
    Boolean(unit.header?.fileChanges) ||
    canRenderAssistantActions ||
    hasHookActions ||
    workflowTurnDigests.length > 0;

  // workflow 通知卡开头的轮去掉轮顶 padding：卡片只贴上一轮 pb-2 的常规流内间距。
  const startsWithWorkflowNotificationCard =
    backgroundResultTitle !== undefined && turnStartsWithWorkflowNotificationCard(unit.header);

  const shareSelectionRows = shareSelection
    ? unit.visibleUserInputs.filter(
        (row) => row.origin === "realUser" && shareSelection.eligibleRowIds.has(row.rowId),
      )
    : [];
  // 一个 turn 可以有多条 realUser 输入（steer/排队消息），而这里只渲染一个
  // turn 级 checkbox。用 every() 折叠成布尔值会让部分选中显示为"未选中"，
  // 用户看到未选中却点一下让计数跳 2。半选必须显式呈现为 indeterminate。
  const shareSelectionSelectedCount = shareSelection
    ? shareSelectionRows.filter((row) => shareSelection.selectedRowIds.has(row.rowId)).length
    : 0;
  const shareSelectionChecked: boolean | "indeterminate" =
    shareSelection === undefined || shareSelectionRows.length === 0
      ? false
      : shareSelectionSelectedCount === shareSelectionRows.length
        ? true
        : shareSelectionSelectedCount === 0
          ? false
          : "indeterminate";
  const shareSelectionToggle =
    shareSelectionRows.length > 0 ? (
      <div
        data-conversation-share-turn-toggle="true"
        data-conversation-share-turn-toggle-state={
          shareSelectionChecked === true
            ? "selected"
            : shareSelectionChecked === "indeterminate"
              ? "partial"
              : "unselected"
        }
        className="absolute left-0 top-1/2 z-10 flex size-8 -translate-y-1/2 items-center justify-center"
      >
        <label className="flex size-8 cursor-pointer items-center justify-center">
          <Checkbox
            checked={shareSelectionChecked}
            aria-label={
              shareSelectionRows[0]?.text ||
              intl.formatMessage({ id: "conversationShare.partial.panelLabel" })
            }
            onCheckedChange={(checked) => {
              if (!shareSelection) return;
              // Radix 从 indeterminate 点击后给出 true，半选状态因此会补齐整个 turn。
              if (checked === true) {
                for (const row of shareSelectionRows) {
                  if (!shareSelection.selectedRowIds.has(row.rowId))
                    shareSelection.onToggle(row.rowId);
                }
              } else if (checked === false) {
                for (const row of shareSelectionRows) {
                  if (shareSelection.selectedRowIds.has(row.rowId))
                    shareSelection.onToggle(row.rowId);
                }
              }
            }}
            checkIconStrokeWidth={1.33}
            className="size-4 rounded-sm border-foreground bg-transparent data-[state=checked]:border-foreground data-[state=checked]:bg-foreground data-[state=checked]:text-background data-[state=indeterminate]:border-foreground data-[state=indeterminate]:bg-foreground data-[state=indeterminate]:text-background"
          />
        </label>
      </div>
    ) : null;

  return (
    <section
      data-turn-id={unit.turnId}
      data-turn-key={unit.key}
      className={cn(
        // 轮顶 padding 只负责视觉分段。桌面顶栏避让归跳转路径（见 timelineTopOcclusion.ts），
        // scroll-mt-14 只兜住未来走原生 scrollIntoView 的路径。
        "relative mx-auto flex w-full flex-col gap-3 px-4 @md/conversation:px-6 pb-2",
        TIMELINE_COLLAPSIBLE_SCROLL_MARGIN_TOP_CLASS,
        resolveTurnTopPaddingClass({
          startsTimeline: unit.startsTimeline,
          startsWithWorkflowNotificationCard,
        }),
      )}
    >
      {unit.leadingBoundaryRows.map((row) => (
        <ConversationTurnRow
          key={`${row.rowId}:${row.entityId ?? ""}`}
          row={row}
          context={context}
        />
      ))}
      {hasAssistantTurnContent ? (
        // deferAssistantActions 后工具栏被移到文件 summary 之后，
        // 之前 hover group 只包住工具栏自己，导致必须悬停到不可见按钮位置才出现。
        // 这里把 assistant work、summary 和工具栏放进同一轮 hover 容器，对齐旧版。
        // relative 是轮级操作行脱流的定位祖先，底部内边距是脱流后接住它的那段留白——
        // 两者都由 turnTailActionsFloats 决定，缺一个就出重叠。留白多宽见
        // turnTailActionsPaddingClass 的注释（贴正文还是跟卡片，两者不同）。
        <div
          className={cn(
            "group/assistant-turn relative flex w-full flex-col gap-3",
            turnTailActionsPaddingClass,
          )}
        >
          {backgroundResultTitle ? (
            <>
              {visibleUserRows.map((row) =>
                shareSelectionToggle && row.rowId === shareSelectionRows[0]?.rowId ? (
                  <div className="relative" key={`${row.rowId}:${row.entityId ?? ""}`}>
                    {shareSelectionToggle}
                    <ConversationTurnRow
                      row={row}
                      context={context}
                      onEdit={row.actions?.canEdit === true ? onEdit : undefined}
                    />
                  </div>
                ) : (
                  <ConversationTurnRow
                    key={`${row.rowId}:${row.entityId ?? ""}`}
                    row={row}
                    context={context}
                    onEdit={row.actions?.canEdit === true ? onEdit : undefined}
                  />
                ),
              )}
              <ConversationBackgroundResultWork
                unit={unit}
                apiRetry={apiRetry}
                context={assistantRowContext}
                onFork={canForkLatestAssistant ? onFork : undefined}
                onRetry={onRetry}
                title={backgroundResultTitle}
                assistantCopyText={assistantCopyText}
                assistantCodeCommentCards={assistantCodeCommentCards}
                assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
                assistantPreviewCardsAutoOpenKey={
                  assistantPreviewPptxAutoOpenTarget?.turnId === unit.turnId
                    ? assistantPreviewPptxAutoOpenTarget.key
                    : undefined
                }
              />
            </>
          ) : (
            <ConversationTurnFlow
              unit={unit}
              apiRetry={apiRetry}
              context={assistantRowContext}
              onFork={canForkLatestAssistant ? onFork : undefined}
              onRetry={onRetry}
              onEdit={onEdit}
              shareSelectionToggle={shareSelectionToggle}
              shareSelectionRowId={shareSelectionRows[0]?.rowId}
              assistantCopyText={assistantCopyText}
              assistantCodeCommentCards={assistantCodeCommentCards}
              assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
              assistantPreviewCardsAutoOpenKey={
                assistantPreviewPptxAutoOpenTarget?.turnId === unit.turnId
                  ? assistantPreviewPptxAutoOpenTarget.key
                  : undefined
              }
            />
          )}
          {/* 完成卡：这一轮消化的那条 run 做了什么、花了多少，紧跟最后一段正文。 */}
          {workflowTurnCompletion === undefined ? null : (
            <ConversationWorkflowCompletion
              completion={workflowTurnCompletion}
              context={context}
              turnKey={unit.key}
            />
          )}
          {/* 轮尾摘要：这一轮留下在跑的 run，排在完成卡之后、其余轮尾块之前。 */}
          <ConversationWorkflowDigests
            context={context}
            digests={workflowTurnDigests}
            turnKey={unit.key}
          />
          {/* CronCreate/CronUpdate 工具本身仍按普通工具行展示；成功卡片属于整轮
              完成后的结果摘要，必须等回复结束再跟随最终 assistant 正文收尾。 */}
          <CronAutomationTurnCards cards={cronAutomationTurnCards} context={context} />
          <OffPeakTurnCards cards={offPeakTurnCards} context={context} />
          {!isOfficeMode && unit.header?.fileChanges ? (
            <ConversationFileSummaryPanel header={unit.header} context={context} />
          ) : null}
          {unit.browserTurnEndRows.length > 0 ? (
            // 自动截图表达轮次结束时页面最终状态；放在 assistant work 内会
            // 穿插到 Website 预览和 file diff 摘要之间。它应是操作栏之前的最后一个内容块。
            <ConversationAssistantWorkItems
              rows={unit.browserTurnEndRows}
              context={assistantRowContext}
              assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
            />
          ) : null}
          {canRenderAssistantActions && latestAssistantTextRow ? (
            // 文件 summary 是整轮完成后的聚合结果；轮尾工具栏如果跟着
            // assistant text 内联渲染，会插到 summary 前面，读起来像 summary 不是本轮收尾。
            <ConversationAssistantTextActions
              rowId={latestAssistantTextRow.rowId}
              entityId={latestAssistantTextRow.entityId}
              text={assistantCopyText}
              createdAt={latestAssistantTextRow.createdAt}
              feedback={readAssistantFeedback(latestAssistantTextRow)}
              sessionId={context.sessionId}
              onFork={canForkLatestAssistant ? onFork : undefined}
              onRetry={canRetryLatestAssistant ? onRetry : undefined}
              onFeedbackChange={onFeedbackChange}
              hookInvocations={unit.hookInvocations}
              turnId={unit.turnId}
              className={turnTailActionsClassName}
            />
          ) : hasHookActions ? (
            <MessageActions className={turnTailActionsClassName}>
              <ConversationHookDetailsAction rows={unit.hookInvocations} turnId={unit.turnId} />
            </MessageActions>
          ) : null}
          {unit.assistantTailRows.length > 0 ? (
            // turnTailBoundary 之前虽然从工作历史中拆出，却仍在 flow 内渲染，
            // 使 CronCreate、文件 summary 与操作栏看起来落在 fork 分割线之后。boundary
            // 必须统一收在全部 turn-local 附属 UI 之后，才是真正的 logical turn 结尾。
            <ConversationAssistantWorkItems
              rows={unit.assistantTailRows}
              context={assistantRowContext}
              assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
            />
          ) : null}
        </div>
      ) : (
        <ConversationTurnFlow
          unit={unit}
          apiRetry={apiRetry}
          context={assistantRowContext}
          onEdit={onEdit}
          shareSelectionToggle={shareSelectionToggle}
          shareSelectionRowId={shareSelectionRows[0]?.rowId}
          assistantCopyText={assistantCopyText}
          assistantCodeCommentCards={assistantCodeCommentCards}
          assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
        />
      )}
    </section>
  );
}

export const ConversationTurnGroup = memo(ConversationTurnGroupImpl);
