import { formatModelChangeThoughtLabel } from "@/v4/modelChangeThoughtLabel.js";
/* oxlint-disable eslint(max-lines) -- v4 逐行 row 渲染分发集中收口（每种 row 一个 memo 叶子 + timelineMarker 分隔线），拆分会打散行类型对照。 */
import { useIsOfficeMode } from "@/hooks/useInterfaceMode.js";
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ArchiveIcon,
  ArrowRightLeftIcon,
  BotIcon,
  CheckIcon,
  CopyIcon,
  FileIcon,
  GitBranchIcon,
  GoalIcon,
  InfoIcon,
  NotepadTextIcon,
  PencilIcon,
  RotateCcwIcon,
  TrendingUpDownIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import {
  TID_CHAT_ATTACHMENT_BUTTON,
  TID_CHAT_ATTACHMENT_MENU_ITEM,
  TID_V4_ATTACHMENT,
  TID_V4_ATTACHMENT_UPLOAD_PROGRESS,
  TID_V4_ATTACHMENT_UPLOAD_RETRY,
  TID_V4_EDIT,
  TID_V4_EDIT_ATTACHMENT_REMOVE,
  TID_V4_EDIT_CANCEL,
  TID_V4_EDIT_INPUT,
  TID_V4_EDIT_SUBMIT,
  TID_V4_EDIT_SUBMIT_REJECTED,
  TID_V4_EDIT_UNDO_CONFIRM_DIALOG,
  TID_V4_FORK,
  TID_V4_ROW,
  TID_V4_ROW_ATTACHMENTS,
  TID_V4_SEND_MESSAGE_OPEN_SIDE_PANE,
  normalizeZCodeToolName,
  testId,
  ZCODE_AGENT_PROVIDER,
} from "@zcode/shared";
import type {
  SessionConfigState,
  AttachmentRef,
  ArtifactRow,
  AssistantTextRow,
  CommandAck,
  ConversationRow,
  ConversationRowTarget,
  HookInvocationRow,
  ReasoningRow,
  SubagentRow,
  TimelineMarkerRow,
  ToolCallRow,
  TurnHeaderRow,
  UserInputRow,
  V4ConversationFileRewindPreviewResult,
} from "@zcode/shared/zcode-protocol-v4";
import { completeNewModelSelection } from "@zcode/provider";
import { V4ComposerModelControls } from "@/v4/composer/V4ComposerToolbar.js";
import { V4ComposerModeSwitch } from "@/v4/composer/V4ComposerModeControls.js";
import type { V4ComposerConfigPicker } from "@/v4/composer/configPickerState.js";
import type { ModelSelectionState } from "@/hooks/useModelSelectionView.js";
import {
  V4EditControlsRuntimeContext,
  type ConversationRowRenderContext,
} from "@/v4/conversationRowContext.js";
// 编辑卡新增附件（specs/message-history-edit.md 规则 41）：类型标签与上传态 chip 渲染
// 与主 composer 同构，直接复用其导出，避免两处口径漂移。
import { getComposerAttachmentTypeLabel } from "@/v4/ConversationComposer.js";
import { useComposerAttachments } from "@/v4/composer/useComposerAttachments.js";
import type { ComposerAttachmentUploadItem } from "@/v4/composer/useComposerAttachments.js";
import type { AttachmentPutFn } from "@/v4/composer/attachmentUpload.js";
import { Button } from "@/components/ui/button.js";
import {
  isMediaChatComposerAttachment,
  isPdfChatComposerAttachment,
  isVideoChatComposerAttachment,
} from "@/lib/chatAttachments.js";
import {
  resolveEditFileRewindDialogDecision,
  resolveUndoWorkspaceMode,
} from "@/v4/conversationEditFileRewindDialog.js";
import { useConfirmDialogStore, type ConfirmDialogHandle } from "@/store/confirmDialogStore.js";
import { AssistantPreviewCards } from "@/AssistantPreviewCards.js";
import { AssistantCodeCommentCards } from "@/AssistantCodeCommentCards.js";
import { useAssistantCodeCommentFeatureEnabled } from "@/AssistantCodeCommentFeatureProvider.js";
import {
  Attachment,
  AttachmentPreview,
  AttachmentRemove,
  Attachments,
} from "@/components/ai-elements/attachments.js";
import { ImagePreviewDialog } from "@/components/ai-elements/image-preview-dialog.js";
import {
  ChatMediaAttachmentPreviewDialog,
  type ChatMediaAttachmentPreviewTarget,
} from "@/ChatMediaAttachmentPreviewDialog.js";
import type { PdfViewerRangeSource } from "@/components/ui/pdf-viewer.js";
import {
  MessageAction,
  MessageActions,
  MessageResponse,
} from "@/components/ai-elements/message.js";
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
} from "@/components/ai-elements/reasoning.js";
import { cn } from "@/components/lib/utils.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { WorkflowToolSummary } from "@/v4/WorkflowToolSummary.js";
import { readWorkflowName } from "@/ToolCallBlocks/renderers/createWorkflowInput.js";
import { isAmendWorkflowToolCall } from "@/lib/workflowToolNames.js";
import { ToolCallBlock } from "@/ToolCallBlocks.js";
import { ToolLayout } from "@/ToolCallBlocks/ToolLayout.js";
import { formatAgentMessage } from "@/ToolCallBlocks/renderers/agentHelpers.js";
import { isSafeVisibleToolTitle } from "@/ToolCallBlocks/renderers/visibleToolIdentity.js";
import { resolveSendMessageTargetTitle } from "@/ToolCallBlocks/renderers/send-message.js";
import { resolveBuiltInSubagentChatTypeLabel } from "@/lib/builtInSubagentDisplay.js";
import { resolveSubagentColorFromName, SUBAGENT_TEXT_COLOR_CLASS } from "@/lib/subagentColors.js";
import { buildSubagentSummaryAction } from "@/v4/ConversationAgentToolCallRow.js";
import { resolveWorkflowRunOpenToolCallId } from "@/v4/workflowRunCardJoin.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { runUserAction, runUserActionAsync } from "@/lib/userActionTelemetry.js";
import { writeTextToClipboard } from "@/lib/clipboard.js";
import { toast } from "@/components/ui/toast.js";
import { logger } from "@/logger.js";
import type { AssistantPreviewCard } from "@/lib/assistantPreviewCards.js";
import {
  FileDisplayIcon,
  FileDisplayInline,
  resolveFileDisplayDescriptor,
} from "@/lib/fileDisplay.js";
import {
  projectAssistantCodeComments,
  type AssistantCodeCommentCard,
} from "@/lib/assistantCodeComment.js";
import { resolveProviderLabel } from "@/lib/registryProviderView.js";
import type { LexicalChatInputHandle } from "@/LexicalChatInput.js";
import { ChatPromptEditor } from "@/prompt-editor/ChatPromptEditor.js";
import { buildAssistantSectionDocument } from "@/lib/assistantSectionReading.js";
import {
  createAssistantSectionReadingRowKey,
  markAssistantSectionRowPresented,
} from "@/store/assistantSectionReadingStore.js";
import { AssistantReadAloudAction } from "@/v4/AssistantReadAloudAction.js";
import { AssistantSectionReading } from "@/v4/AssistantSectionReading.js";
import {
  findMountedTimelineRowElement,
  isHiddenTimelineTurnNode,
} from "@/v4/timelineStagedTurnDom.js";

import {
  isSuccessfulEnterPlanModeToolCallRow,
  toolCallRowToLegacyNode,
} from "@/v4/toolCallRowAdapter.js";
import { CodeCommentAttachmentChip } from "@/v4/composer/CodeCommentAttachmentChip.js";
import { modeRestrictsGoalCommands } from "@/v4/goalCommandSendGate.js";
import {
  countComposerPromptContexts,
  parseComposerPromptContexts,
  serializeComposerPromptContexts,
} from "@/v4/composer/composerPromptContexts.js";
import { WebElementContextAttachmentChip } from "@/v4/composer/WebElementContextAttachmentChip.js";
import { ConversationSelectionReferenceChip } from "@/v4/composer/ConversationSelectionReferenceChip.js";
import { PptxElementReferenceChip } from "@/v4/composer/PptxElementReferenceChip.js";
import { useOpenPptxElementReference } from "@/v4/composer/useOpenPptxElementReference.js";
import { ConversationFileRewindDialog } from "@/v4/ConversationFileRewindDialog.js";
import { ConversationUserInputBody } from "@/v4/ConversationUserInputBody.js";
import { ConversationUserInputContent } from "@/v4/ConversationUserInputContent.js";
import {
  ConversationUserInputEpilogue,
  splitUserInputEpilogue,
} from "@/v4/ConversationUserInputEpilogue.js";
import { ConversationHookDetailsAction } from "@/v4/ConversationHookDetailsAction.js";

import { formatMessageTimeLabel } from "@/v4/messageTimeLabel.js";
import { parseConversationShareContext } from "@/lib/conversationShareContext.js";

function RowShell({
  rowId,
  children,
  className = "",
}: {
  rowId: number;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      data-row-id={rowId}
      data-testid={testId(TID_V4_ROW, String(rowId))}
      className={cn(className)}
    >
      {children}
    </div>
  );
}

const ArtifactRowView = memo(function ArtifactRowView({ row }: { row: ArtifactRow }) {
  return (
    <RowShell rowId={row.rowId} className="px-4 py-1">
      <div className="flex items-center gap-2 rounded-lg border border-card-border bg-card px-3 py-2">
        <FileIcon className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-ui-base text-foreground">{row.displayName}</p>
          <p className="text-ui-sm text-foreground-subtle">
            {row.artifactType.toUpperCase()} · {row.sizeBytes} bytes
          </p>
        </div>
      </div>
    </RowShell>
  );
});

/** 复制行文本：图标 ghost 按钮 + 1200ms 打勾态（对齐旧版 message copy）。
 *  label/tooltip 必须由调用方传入 i18n 文案，禁止硬编码语言。 */
const CopyRowAction = memo(function CopyRowAction({
  text,
  rowId,
  label,
  tooltip = label,
}: {
  text: string;
  rowId: number;
  label: string;
  tooltip?: string;
}) {
  const { intl } = useZCodeIntl();
  const [copied, setCopied] = useState(false);
  const handleCopy = useCallback(() => {
    if (!text) return;
    // 失败必须让用户看见：runUserActionAsync 失败时是 re-throw 的，
    // 不挂 .catch() 的话既不打勾也不提示，表现为「点了没反应」。
    void runUserActionAsync({
      input: {
        featureId: "conversation.history.feedback",
        action: "copy",
        trigger: "button",
      },
      operation: () => writeTextToClipboard(text),
      completed: { resultSource: "platform_result" },
      failureStage: "clipboard_write",
    })
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1200);
      })
      .catch((error: unknown) => {
        toast(
          intl.formatMessage(
            { id: "chat.message.copy.failed" },
            { error: error instanceof Error ? error.message : String(error) },
          ),
        );
      });
  }, [intl, text]);
  return (
    <MessageAction
      aria-label={label}
      label={label}
      tooltip={tooltip}
      data-testid={`v4-copy-${rowId}`}
      disabled={text.length === 0}
      onClick={handleCopy}
    >
      {copied ? <CheckIcon className="size-3.5 text-success" /> : <CopyIcon className="size-3.5" />}
    </MessageAction>
  );
});

/**
 * 编辑重发的执行参数覆盖（specs/message-history-edit.md 规则 5-7）。
 * 字段缺省 undefined = CLI 继承目标轮当年 admission 冻结值；编辑卡的控件
 * 初始值即当年值，用户未改动时提交与旧行为等价。
 */
export interface EditExecutionOverrides {
  mode?: UserInputRow["admissionMode"];
  modelSelection?: UserInputRow["admissionModelSelection"];
  // 模型组身份（docs/specs/model-group.md「编辑历史消息的组语义」）：与 modelSelection
  // 互斥——编辑卡二选一，提交时只带其中一项。
  modelGroupIntent?: UserInputRow["admissionModelGroupIntent"];
  // 文件回滚冲突策略（specs/message-history-edit.md 规则 26）：仅 workspaceMode=rewind
  // 且冲突弹窗选择「仍然恢复文件并重发」时传 overwrite；缺省 block=现状兜底。
  fileRewindConflict?: "block" | "overwrite";
}

type UserInputEditHandler = (
  target: ConversationRowTarget,
  newText: string,
  attachments?: readonly AttachmentRef[],
  workspaceMode?: "preserve" | "rewind",
  overrides?: EditExecutionOverrides,
) => Promise<CommandAck | boolean | void> | CommandAck | boolean | void;

type AssistantMessageFeedback = "like" | "dislike";

function getAttachmentTypeLabel(filename: string, mimeType: string): string {
  const leaf = filename.split(/[\\/]/u).at(-1) ?? filename;
  const dotIndex = leaf.lastIndexOf(".");
  if (dotIndex > 0 && dotIndex < leaf.length - 1) {
    return leaf.slice(dotIndex + 1).toUpperCase();
  }
  return (mimeType.split("/").at(-1) ?? mimeType).toUpperCase();
}

export type AssistantFeedbackHandler = (
  target: ConversationRowTarget,
  feedback: AssistantMessageFeedback | null,
) => Promise<boolean | void> | boolean | void;

export function readAssistantFeedback(row: AssistantTextRow): AssistantMessageFeedback | null {
  // feedback 是 additive V4 row 字段；兼容旧 CLI 的 row 时缺省为 null。
  const feedback = row.feedback;
  return feedback === "like" || feedback === "dislike" ? feedback : null;
}

interface ConversationRowViewProps {
  row: ConversationRow;
  /** 渲染上下文（theme/codePreviewSettings/workspacePath）；宿主保证引用稳定。 */
  context: ConversationRowRenderContext;
  /** 完成态 assistant 行的 fork 入口（forkAssistant command）。 */
  onFork?: (target: ConversationRowTarget) => void;
  /** assistant entity 反馈 CAS；UI 先乐观更新，命令失败时回滚。 */
  onFeedbackChange?: AssistantFeedbackHandler;
  /** 协议兼容：上层仍可提供 retryTurn capability，但产品 UI 不渲染普通重试入口。 */
  onRetry?: (target: ConversationRowTarget) => void;
  /** user 行的 edit 入口（editUserQuery command，用行内编辑文本替换该轮）。 */
  onEdit?: UserInputEditHandler;
  /** 撤回待引导消息；与历史 onEdit 语义不同，不编辑已发送轮次。 */
  onWithdraw?: () => void;
  withdrawDisabled?: boolean;
  /** 嵌套在工具 Group 内时去掉 Reasoning 内容的重复左导线与缩进。 */
  reasoningContentVariant?: "default" | "nested";
  /** renderer-only 提交状态；不写入协议 row，也不冒充已 drain 的历史事实。 */
  userInputStatus?: string;
  /**
   * 一轮对用户是一个回复：非最后一段 text 不显示任何
   * action（复制/fork 都没有），入口只在轮尾段。
   */
  hideAssistantActions?: boolean;
  /** TurnGroup 需要把轮级 action 延后到文件 summary 后渲染。 */
  deferAssistantActions?: boolean;
  /** 轮尾段的复制内容 = 整轮全部 text 段合并（不是只复制最后一段）。 */
  assistantCopyText?: string;
  /** Assistant Preview Cards 只由 TurnGroup 为轮尾 terminal assistant text 计算后下发。 */
  assistantPreviewCards?: AssistantPreviewCard[];
  /** 仅当前 renderer 观察到 running -> complete 时下发的一次性自动打开身份。 */
  assistantPreviewCardsAutoOpenKey?: string;
  /** Assistant code-comment cards 只由 TurnGroup 为轮尾终态 assistant text 计算后下发。 */
  assistantCodeCommentCards?: AssistantCodeCommentCard[];
  /** 由 TurnGroup 统一裁决整轮正文是否隐藏 code-comment 协议原文。 */
  assistantCodeCommentProjectionEnabled?: boolean;
}

// ── 每种行拆成独立 memo 叶子：虚拟列表下父级重渲染时，只有 props 真变的行重渲染；
// 需要 hook 的行类型（assistantText/toolCall）hook 调用留在各自组件内，避免
// switch 分发组件里出现条件 hook。──

/**
 * 附件渲染：row 仍只保存 AttachmentRef；图片挂载时按 session/ref 分块读取缩略图，点击后复用已加载 URL 进入共享预览。
 * 非图片与失败后的图片保持纯展示，避免无动作的假手型。
 */
const UserInputAttachmentList = memo(function UserInputAttachmentList({
  attachments,
  attachmentIndices,
  entityId,
  attachmentKind = "all",
  directItems = false,
  onRemove,
  rowId,
  sessionId,
  readAttachment,
  readAttachmentRange,
}: {
  attachments: readonly AttachmentRef[] | undefined;
  /** 编辑态删除附件后仍保留其在持久 FilePart 列表中的原序号。 */
  attachmentIndices?: readonly number[];
  entityId?: string;
  attachmentKind?: "all" | "media" | "file";
  directItems?: boolean;
  onRemove?: (index: number) => void;
  rowId: number;
  sessionId?: string;
  readAttachment?: NonNullable<ConversationRowRenderContext["readAttachment"]>;
  readAttachmentRange?: NonNullable<ConversationRowRenderContext["readAttachmentRange"]>;
}) {
  const { intl } = useZCodeIntl();
  const [previewIndex, setPreviewIndex] = useState(0);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [failedRefs, setFailedRefs] = useState<ReadonlySet<string>>(() => new Set());
  const [thumbnailUrls, setThumbnailUrls] = useState<ReadonlyMap<string, string>>(() => new Map());
  // 可见消息行预取 image/video Blob：图片直接显示，视频由无控件播放器展示首帧；
  // video URL 同时供 gallery 复用，避免用户点击后再次读取大文件。
  const [videoPreview, setVideoPreview] = useState<ChatMediaAttachmentPreviewTarget | null>(null);
  const [videoPreviewRef, setVideoPreviewRef] = useState<string | null>(null);
  const [videoPreviewLoading, setVideoPreviewLoading] = useState(false);
  const [videoPreviewError, setVideoPreviewError] = useState(false);
  const [pdfPreview, setPdfPreview] = useState<ChatMediaAttachmentPreviewTarget | null>(null);
  const [pdfPreviewLoading, setPdfPreviewLoading] = useState(false);
  const [pdfPreviewError, setPdfPreviewError] = useState(false);
  const [pdfPreviewRef, setPdfPreviewRef] = useState<string | null>(null);
  const pdfPreviewUrlRef = useRef<string | null>(null);
  const pdfPreviewRequestRef = useRef(0);
  const pdfPreviewAbortRef = useRef<AbortController | null>(null);
  const videoPreviewUrlRef = useRef<string | null>(null);
  const videoPreviewRequestRef = useRef(0);
  const videoPreviewAbortRef = useRef<AbortController | null>(null);
  const thumbnailUrlsRef = useRef<Map<string, string>>(new Map());
  const thumbnailObjectUrlsRef = useRef<Set<string>>(new Set());
  const previewOpenLabel = intl.formatMessage({
    id: "chat.attachments.preview.open",
  });
  const previewVideoOpenLabel = intl.formatMessage({
    id: "chat.attachments.preview.openVideo",
  });
  const previewPdfOpenLabel = intl.formatMessage({
    id: "chat.attachments.preview.openPdf",
  });
  const previewUnavailableLabel = intl.formatMessage({
    id: "chat.attachments.preview.unavailable",
  });

  useEffect(() => {
    if (attachmentKind === "file" || !attachments || !sessionId || !readAttachment) {
      return;
    }
    let cancelled = false;
    // 只丢弃读取结果不会停止底层分块传输，消息行卸载后仍可能拉取完整视频。
    // 预取生命周期必须通过 AbortSignal 贯穿 transport，及时释放文件 IO 与 IPC 资源。
    const controller = new AbortController();
    const mediaAttachments = attachments.flatMap((attachment, index) =>
      attachment.mime.startsWith("image/") || attachment.mime.startsWith("video/")
        ? [{ attachment, index }]
        : [],
    );

    // V4 虚拟列表只挂载可见行，避免扫描整段历史。视频仍使用稳定 row target，
    // 保证同一路径多次发送时缩略图来自当前消息的 durable artifact。
    void Promise.all(
      mediaAttachments.map(async ({ attachment, index }) => {
        const ref = attachment.previewRef ?? attachment.ref;
        const isVideo = attachment.mime.startsWith("video/");
        try {
          const result = await readAttachment({
            sessionId,
            ref,
            signal: controller.signal,
            ...(isVideo ? { mediaType: attachment.mime } : {}),
            ...(isVideo && entityId
              ? {
                  target: { rowId, entityId },
                  attachmentIndex: attachmentIndices?.[index] ?? index,
                }
              : {}),
          });
          if (cancelled) return;
          const isLocalUrl = "url" in result;
          const url = isLocalUrl
            ? result.url
            : URL.createObjectURL(
                new Blob([Uint8Array.from(result.bytes)], {
                  type: result.mediaType,
                }),
              );
          if (!isLocalUrl) thumbnailObjectUrlsRef.current.add(url);
          if (cancelled) {
            if (!isLocalUrl) {
              thumbnailObjectUrlsRef.current.delete(url);
              URL.revokeObjectURL(url);
            }
            return;
          }
          thumbnailUrlsRef.current.set(ref, url);
          setThumbnailUrls(new Map(thumbnailUrlsRef.current));
        } catch (error) {
          if (cancelled || controller.signal.aborted) return;
          if (!isVideo) setFailedRefs((current) => new Set(current).add(ref));
          logger.warn(
            `[v4-attachment-preview] failed to read sent ${isVideo ? "video" : "image"} thumbnail`,
            error,
          );
        }
      }),
    );

    return () => {
      controller.abort();
      cancelled = true;
      // Desktop local video 返回自定义协议 URL，不是 renderer 创建的 Blob；
      // 只释放本 effect 创建的 object URL，避免把本地媒体 URL 当成 Blob 生命周期管理。
      for (const url of thumbnailObjectUrlsRef.current) URL.revokeObjectURL(url);
      thumbnailObjectUrlsRef.current.clear();
      thumbnailUrlsRef.current.clear();
    };
  }, [attachmentIndices, attachmentKind, attachments, entityId, readAttachment, rowId, sessionId]);

  // ── sent video 预览读取：staging 语义原样保留 ──
  const releaseVideoPreviewUrl = useCallback(() => {
    if (!videoPreviewUrlRef.current) return;
    URL.revokeObjectURL(videoPreviewUrlRef.current);
    videoPreviewUrlRef.current = null;
  }, []);

  const cancelVideoPreviewRead = useCallback(() => {
    videoPreviewRequestRef.current += 1;
    videoPreviewAbortRef.current?.abort();
    videoPreviewAbortRef.current = null;
  }, []);

  useEffect(
    () => () => {
      cancelVideoPreviewRead();
      releaseVideoPreviewUrl();
    },
    [cancelVideoPreviewRead, releaseVideoPreviewUrl],
  );

  const closeVideoPreview = useCallback(() => {
    cancelVideoPreviewRead();
    releaseVideoPreviewUrl();
    setVideoPreview(null);
    setVideoPreviewRef(null);
    setVideoPreviewLoading(false);
    setVideoPreviewError(false);
  }, [cancelVideoPreviewRead, releaseVideoPreviewUrl]);

  const closePdfPreview = useCallback(() => {
    pdfPreviewRequestRef.current += 1;
    pdfPreviewAbortRef.current?.abort();
    pdfPreviewAbortRef.current = null;
    if (pdfPreviewUrlRef.current) URL.revokeObjectURL(pdfPreviewUrlRef.current);
    pdfPreviewUrlRef.current = null;
    setPdfPreview(null);
    setPdfPreviewRef(null);
    setPdfPreviewLoading(false);
    setPdfPreviewError(false);
  }, []);

  useEffect(
    () => () => {
      closePdfPreview();
    },
    [closePdfPreview],
  );

  const openVideoPreview = useCallback(
    async (attachment: AttachmentRef, attachmentIndex: number, galleryIndex: number) => {
      if (!sessionId || !readAttachment) return;
      const ref = attachment.previewRef ?? attachment.ref;
      cancelVideoPreviewRead();
      const thumbnailUrl = thumbnailUrlsRef.current.get(ref);
      if (thumbnailUrl) {
        releaseVideoPreviewUrl();
        setPreviewIndex(galleryIndex);
        setPreviewOpen(true);
        setVideoPreviewRef(ref);
        setVideoPreview({
          filename: attachment.fileName,
          mediaType: attachment.mime,
          url: thumbnailUrl,
        });
        setVideoPreviewLoading(false);
        setVideoPreviewError(false);
        return;
      }
      const requestId = videoPreviewRequestRef.current;
      const abortController = new AbortController();
      videoPreviewAbortRef.current = abortController;
      releaseVideoPreviewUrl();
      setPreviewIndex(galleryIndex);
      setPreviewOpen(true);
      setVideoPreviewRef(ref);
      setVideoPreview({
        filename: attachment.fileName,
        mediaType: attachment.mime,
      });
      setVideoPreviewLoading(true);
      setVideoPreviewError(false);
      try {
        const result = await readAttachment({
          sessionId,
          ref,
          mediaType: attachment.mime,
          // 有 entityId 时按稳定 row target 精确读取；否则退回按 ref 匹配。
          ...(entityId ? { target: { rowId, entityId }, attachmentIndex } : {}),
          signal: abortController.signal,
        });
        if (videoPreviewRequestRef.current !== requestId) return;
        const isLocalUrl = "url" in result;
        const url = isLocalUrl
          ? result.url
          : URL.createObjectURL(
              new Blob([Uint8Array.from(result.bytes)], {
                type: result.mediaType,
              }),
            );
        if (videoPreviewRequestRef.current !== requestId) {
          if (!isLocalUrl) URL.revokeObjectURL(url);
          return;
        }
        videoPreviewUrlRef.current = isLocalUrl ? null : url;
        setVideoPreview({
          filename: attachment.fileName,
          mediaType: result.mediaType,
          url,
        });
      } catch (error) {
        if (videoPreviewRequestRef.current !== requestId) return;
        // 一次 read 失败曾永久禁用附件入口，把可否打开 Dialog 错绑到读取结果。
        // 失败只属于本次预览；保留入口，让每次打开都重新读取并在 Dialog 内展示错误。
        setVideoPreviewError(true);
        logger.warn("[v4-attachment-preview] failed to read sent media", error);
      } finally {
        if (videoPreviewRequestRef.current === requestId) {
          videoPreviewAbortRef.current = null;
          setVideoPreviewLoading(false);
        }
      }
    },
    [cancelVideoPreviewRead, entityId, readAttachment, releaseVideoPreviewUrl, rowId, sessionId],
  );

  const openPdfPreview = useCallback(
    async (attachment: AttachmentRef, attachmentIndex: number) => {
      if (!sessionId || (!readAttachment && !readAttachmentRange)) return;
      const ref = attachment.previewRef ?? attachment.ref;
      pdfPreviewRequestRef.current += 1;
      const requestId = pdfPreviewRequestRef.current;
      pdfPreviewAbortRef.current?.abort();
      const abortController = new AbortController();
      pdfPreviewAbortRef.current = abortController;
      if (pdfPreviewUrlRef.current) URL.revokeObjectURL(pdfPreviewUrlRef.current);
      pdfPreviewUrlRef.current = null;
      setPdfPreviewRef(ref);
      setPdfPreview({
        filename: attachment.fileName,
        mediaType: "application/pdf",
      });
      setPdfPreviewLoading(true);
      setPdfPreviewError(false);
      try {
        const target = entityId ? { target: { rowId, entityId }, attachmentIndex } : {};
        if (readAttachmentRange) {
          const firstRange = await readAttachmentRange({
            sessionId,
            ref,
            ...target,
            offset: 0,
            limit: 256 * 1024,
            signal: abortController.signal,
          });
          const source: PdfViewerRangeSource = {
            totalBytes: firstRange.totalBytes,
            initialData: firstRange.bytes,
            requestRange: async (offset, limit) => {
              const range = await readAttachmentRange({
                sessionId,
                ref,
                ...target,
                offset,
                limit,
                signal: abortController.signal,
              });
              return range.bytes;
            },
          };
          if (pdfPreviewRequestRef.current !== requestId) return;
          setPdfPreview({
            filename: attachment.fileName,
            mediaType: firstRange.mediaType,
            pdfSource: source,
          });
          return;
        }
        if (!readAttachment) return;
        const result = await readAttachment({
          sessionId,
          ref,
          ...target,
          signal: abortController.signal,
        });
        if (pdfPreviewRequestRef.current !== requestId) return;
        const url =
          "url" in result
            ? result.url
            : URL.createObjectURL(
                new Blob([Uint8Array.from(result.bytes)], {
                  type: result.mediaType,
                }),
              );
        if (!("url" in result)) pdfPreviewUrlRef.current = url;
        setPdfPreview({
          filename: attachment.fileName,
          mediaType: result.mediaType,
          url,
        });
      } catch (error) {
        if (pdfPreviewRequestRef.current !== requestId) return;
        setPdfPreviewError(true);
        logger.warn("[v4-attachment-preview] failed to read sent PDF", error);
      } finally {
        if (pdfPreviewRequestRef.current === requestId) {
          pdfPreviewAbortRef.current = null;
          setPdfPreviewLoading(false);
        }
      }
    },
    [entityId, readAttachment, readAttachmentRange, rowId, sessionId],
  );

  const visibleAttachments = (attachments ?? [])
    .map((attachment, index) => ({ attachment, index }))
    .filter(({ attachment }) => {
      if (attachmentKind === "all") return true;
      const isMedia = attachment.mime.startsWith("image/") || attachment.mime.startsWith("video/");
      return attachmentKind === "media" ? isMedia : !isMedia;
    });
  if (attachmentKind === "all") {
    // 行内编辑器过去直接沿用只读消息的通用附件列表，既没有按输入框的
    // “媒体 → 文件”视觉顺序排列，也误用了已发送消息的 pill。排序只改变渲染顺序，
    // index 仍指向原数组，避免删除后提交错误的附件。
    visibleAttachments.sort(
      ({ attachment: left }, { attachment: right }) =>
        Number(right.mime.startsWith("image/") || right.mime.startsWith("video/")) -
        Number(left.mime.startsWith("image/") || left.mime.startsWith("video/")),
    );
  }
  if (visibleAttachments.length === 0) return null;
  const previewEntries = (attachments ?? []).flatMap((attachment, index) => {
    const isImage = attachment.mime.startsWith("image/");
    const isVideo = attachment.mime.startsWith("video/");
    if (!isImage && !isVideo) return [];
    const ref = attachment.previewRef ?? attachment.ref;
    const src = thumbnailUrls.get(ref);
    if (isImage && !src) return [];
    return [
      {
        attachment,
        index,
        persistedAttachmentIndex: attachmentIndices?.[index] ?? index,
      },
    ];
  });
  const previewItems = previewEntries.map(({ attachment }) => {
    const ref = attachment.previewRef ?? attachment.ref;
    const isVideo = attachment.mime.startsWith("video/");
    return {
      alt: attachment.fileName,
      filename: attachment.fileName,
      mediaType: attachment.mime,
      src: isVideo && videoPreviewRef === ref ? videoPreview?.url : thumbnailUrls.get(ref),
      loading: isVideo && videoPreviewRef === ref && videoPreviewLoading,
      error: isVideo && videoPreviewRef === ref && videoPreviewError,
    };
  });
  const selectPreviewItem = (galleryIndex: number) => {
    const entry = previewEntries[galleryIndex];
    if (!entry) return;
    if (entry.attachment.mime.startsWith("video/")) {
      void openVideoPreview(entry.attachment, entry.persistedAttachmentIndex, galleryIndex);
      return;
    }
    cancelVideoPreviewRead();
    releaseVideoPreviewUrl();
    setVideoPreview(null);
    setVideoPreviewRef(null);
    setVideoPreviewLoading(false);
    setVideoPreviewError(false);
    setPreviewIndex(galleryIndex);
    setPreviewOpen(true);
  };
  const items = visibleAttachments.map(({ attachment, index }) => {
    const ref = attachment.previewRef ?? attachment.ref;
    const isImage = attachment.mime.startsWith("image/");
    const isVideo = attachment.mime.startsWith("video/");
    const isPdf = attachment.mime.split(";", 1)[0]?.trim().toLowerCase() === "application/pdf";
    const isMedia = isImage || isVideo;
    const isEditingAttachment = attachmentKind === "all";
    const isThumbnail = attachmentKind === "media" || (isEditingAttachment && isMedia);
    const fileDisplayDescriptor = resolveFileDisplayDescriptor(attachment.fileName);
    const isUnavailable = failedRefs.has(ref);
    const thumbnailUrl = thumbnailUrls.get(ref) ?? "";
    const previewItemIndex = previewEntries.findIndex((entry) => entry.index === index);
    // 图片与视频共用当前消息的媒体 gallery；video 首次成为 active item 时再读取。
    const canOpen =
      (isImage && !isUnavailable && previewItemIndex >= 0) ||
      (isVideo && Boolean(sessionId && readAttachment)) ||
      (isPdf && Boolean(sessionId && (readAttachment || readAttachmentRange)));
    return (
      <Attachment
        key={`${attachment.ref}-${index}`}
        variant={isThumbnail ? "grid" : "inline"}
        data-v4-user-edit-attachment-kind={
          isEditingAttachment
            ? isImage
              ? "image"
              : isVideo
                ? "video"
                : isPdf
                  ? "pdf"
                  : "file"
            : undefined
        }
        data-v4-user-input-attachment-pill={isThumbnail ? undefined : "true"}
        data-v4-user-input-media-attachment={isThumbnail ? "true" : undefined}
        className={cn(
          isThumbnail &&
            (isEditingAttachment
              ? "relative size-12 overflow-hidden rounded-lg bg-surface p-0 after:pointer-events-none after:absolute after:inset-0 after:rounded-lg after:border after:border-border after:content-[''] hover:bg-surface-hover"
              : "relative size-20 overflow-hidden rounded-xl bg-surface p-0 after:pointer-events-none after:absolute after:inset-0 after:rounded-xl after:border after:border-border after:content-[''] hover:bg-surface-hover"),
          !isThumbnail &&
            (isEditingAttachment
              ? "h-12 w-fit max-w-full min-w-0 gap-2 rounded-lg border border-border bg-surface p-1.5 pr-6 [--attachment-bg:var(--color-surface)] hover:bg-surface-hover"
              : "rounded-full border-0 bg-surface px-3 py-1.5 hover:bg-surface-hover"),
        )}
        onRemove={onRemove ? () => onRemove(index) : undefined}
        onOpen={
          canOpen
            ? () =>
                isPdf
                  ? void openPdfPreview(attachment, attachmentIndices?.[index] ?? index)
                  : selectPreviewItem(previewItemIndex)
            : undefined
        }
        openLabel={
          canOpen
            ? isVideo
              ? previewVideoOpenLabel
              : isPdf
                ? previewPdfOpenLabel
                : previewOpenLabel
            : undefined
        }
        title={isUnavailable ? previewUnavailableLabel : undefined}
        data={{
          id: `${rowId}-${index}`,
          type: "file",
          filename: attachment.fileName,
          mediaType: attachment.mime,
          url: thumbnailUrl,
        }}
      >
        {isThumbnail ? (
          <div className="relative size-full">
            <AttachmentPreview className="size-full rounded-none" />
          </div>
        ) : isEditingAttachment ? (
          <>
            <div className="flex size-9 shrink-0 items-center justify-center rounded-md bg-background">
              <FileDisplayIcon
                src={fileDisplayDescriptor.fileIconSrc}
                size={16}
                className="size-4 shrink-0"
              />
            </div>
            <div className="min-w-0 max-w-40 flex-1">
              <span
                className="block truncate text-ui-base font-medium text-foreground"
                title={attachment.fileName}
              >
                {attachment.fileName}
              </span>
              <span className="block truncate text-ui-sm font-normal text-foreground-subtle">
                {getAttachmentTypeLabel(attachment.fileName, attachment.mime)}
              </span>
            </div>
          </>
        ) : (
          <FileDisplayInline
            path={attachment.fileName}
            options={{
              className: "inline-flex min-w-0 max-w-40 items-center gap-1.5",
              iconSize: 16,
              fileNameClassName: "truncate text-ui-base font-medium text-foreground",
            }}
          />
        )}
        {onRemove && isEditingAttachment ? (
          <AttachmentRemove
            placement="corner"
            size="icon"
            variant="default"
            aria-label={intl.formatMessage({ id: "chat.attachments.remove" })}
            label={intl.formatMessage({ id: "chat.attachments.remove" })}
            data-testid={testId(TID_V4_EDIT_ATTACHMENT_REMOVE, `${rowId}-${index}`)}
            className="absolute top-0.5 right-0.5 z-10 size-3.5 rounded-full p-0 text-foreground opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
          >
            <XIcon className="size-2.5" />
          </AttachmentRemove>
        ) : null}
      </Attachment>
    );
  });
  return (
    <>
      {directItems ? (
        items
      ) : (
        <Attachments
          variant="inline"
          data-testid={testId(TID_V4_ROW_ATTACHMENTS, String(rowId))}
          className="max-w-full gap-2"
        >
          {items}
        </Attachments>
      )}
      <ImagePreviewDialog
        initialIndex={previewIndex}
        items={previewItems}
        onActiveIndexChange={selectPreviewItem}
        onOpenChange={(open) => {
          if (open) {
            setPreviewOpen(true);
            return;
          }
          setPreviewOpen(false);
          closeVideoPreview();
        }}
        open={previewOpen}
      />
      <ChatMediaAttachmentPreviewDialog
        attachment={pdfPreview}
        open={pdfPreviewRef !== null}
        loading={pdfPreviewLoading}
        error={pdfPreviewError}
        onOpenChange={(open) => {
          if (!open) closePdfPreview();
        }}
      />
    </>
  );
});

// 编辑卡上传依赖缺席（只读/分享视图）时的兜底：hook 必须在行组件内无条件挂载以保持
// hooks 顺序恒定，而该兜底不可能被触达——无 attachmentSessionId 时上传停在
// waitingSession，runUpload 在读 attachmentPut 之前就会返回。
const editCardNoopAttachmentPut: AttachmentPutFn = () =>
  Promise.reject(new Error("edit card attachment upload is unavailable"));

// 编辑卡新增附件 chip（规则 41）：渲染与主 composer 同构（媒体网格/文件行、上传进度、
// 失败重试、移除），但不带点击预览——编辑卡是临时态，缩略图已够定位，预览入口留给主输入框。
const EditUploadAttachmentChip = memo(function EditUploadAttachmentChip({
  attachment,
  onRemove,
  onRetry,
}: {
  attachment: ComposerAttachmentUploadItem;
  onRemove: (attachmentId: string) => void;
  onRetry: (attachmentId: string) => void;
}) {
  const { intl } = useZCodeIntl();
  const isMediaAttachment = isMediaChatComposerAttachment(attachment);
  const isVideoAttachment = isVideoChatComposerAttachment(attachment);
  const isPdfAttachment = isPdfChatComposerAttachment(attachment);
  const uploadStatusLabel =
    attachment.uploadStatus === "uploading"
      ? intl.formatMessage(
          { id: "chat.attachments.upload.uploading" },
          { progress: String(attachment.uploadProgress) },
        )
      : attachment.uploadStatus === "failed"
        ? intl.formatMessage(
            { id: "chat.attachments.upload.failed" },
            { message: attachment.uploadError ?? "unknown" },
          )
        : intl.formatMessage({
            id: `chat.attachments.upload.${attachment.uploadStatus}`,
          });
  const showUploadStatus =
    !attachment.localZeroCopy && (attachment.uploadStatus !== "ready" || attachment.showComplete);
  const fileDisplayDescriptor = resolveFileDisplayDescriptor(
    attachment.localPath ?? attachment.filename,
  );
  return (
    <Attachment
      variant={isMediaAttachment ? "grid" : "inline"}
      data-composer-attachment-kind={
        isVideoAttachment ? "video" : isMediaAttachment ? "image" : isPdfAttachment ? "pdf" : "file"
      }
      data-testid={testId(TID_V4_ATTACHMENT, attachment.id)}
      data-upload-status={attachment.uploadStatus}
      className={
        isMediaAttachment
          ? "relative size-12 overflow-hidden rounded-lg bg-surface after:pointer-events-none after:absolute after:inset-0 after:rounded-lg after:border after:border-border after:content-['']"
          : "h-12 w-fit max-w-full min-w-0 gap-2 rounded-lg border border-border bg-surface p-1.5 pr-6 [--attachment-bg:var(--color-surface)] hover:bg-surface-hover"
      }
      data={{
        id: attachment.id,
        type: "file",
        filename: attachment.filename,
        mediaType: attachment.objectUrl
          ? attachment.mimeType
          : attachment.mimeType.startsWith("image/")
            ? "application/octet-stream"
            : attachment.mimeType,
        url: attachment.objectUrl ?? "",
      }}
      onRemove={() => onRemove(attachment.id)}
    >
      <div
        className={cn(
          "relative shrink-0",
          isMediaAttachment ? "size-full" : "size-9 rounded-md bg-background",
        )}
      >
        <AttachmentPreview
          className={cn(isMediaAttachment ? "size-full rounded-none" : "size-9 rounded-md")}
          fallbackIcon={
            <FileDisplayIcon
              src={fileDisplayDescriptor.fileIconSrc}
              size={16}
              className="size-4 shrink-0"
            />
          }
        />
        {showUploadStatus && isMediaAttachment ? (
          <span
            data-testid={testId(TID_V4_ATTACHMENT_UPLOAD_PROGRESS, attachment.id)}
            role={attachment.uploadStatus === "failed" ? "alert" : "status"}
            aria-label={uploadStatusLabel}
            className="absolute inset-0 grid place-items-center rounded-lg bg-background/85 text-[7px] font-semibold text-foreground"
          >
            {attachment.uploadStatus === "failed" ? "!" : `${attachment.uploadProgress}%`}
          </span>
        ) : null}
      </div>
      {!isMediaAttachment ? (
        <div className="min-w-0 max-w-40 flex-1">
          <span
            className="block truncate text-ui-base font-medium text-foreground"
            title={attachment.filename}
          >
            {attachment.filename}
          </span>
          <span className="block truncate text-ui-sm font-normal text-foreground-subtle">
            {getComposerAttachmentTypeLabel(attachment.filename, attachment.mimeType)}
          </span>
        </div>
      ) : null}
      {showUploadStatus && !isMediaAttachment ? (
        <span
          data-testid={testId(TID_V4_ATTACHMENT_UPLOAD_PROGRESS, attachment.id)}
          role={attachment.uploadStatus === "failed" ? "alert" : "status"}
          title={uploadStatusLabel}
          className={cn(
            "max-w-28 truncate text-ui-sm font-normal text-foreground-subtle",
            attachment.uploadStatus === "failed" && "text-destructive",
          )}
        >
          {attachment.uploadStatus === "uploading" || attachment.uploadStatus === "preparing"
            ? `${attachment.uploadProgress}%`
            : uploadStatusLabel}
        </span>
      ) : null}
      {attachment.uploadStatus === "failed" ? (
        <button
          type="button"
          data-testid={testId(TID_V4_ATTACHMENT_UPLOAD_RETRY, attachment.id)}
          aria-label={intl.formatMessage({
            id: "chat.attachments.upload.retry",
          })}
          title={uploadStatusLabel}
          className="grid size-5 shrink-0 place-items-center rounded-md text-destructive hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onRetry(attachment.id);
          }}
        >
          <RotateCcwIcon className="size-3" />
        </button>
      ) : null}
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        data-composer-attachment-remove={attachment.id}
        aria-label={intl.formatMessage({ id: "chat.attachments.remove" })}
        className="absolute right-0.5 top-0.5 z-20 size-3.5 rounded-full bg-primary p-0 text-primary-foreground opacity-0 transition-opacity hover:bg-primary/80 hover:text-primary-foreground group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onRemove(attachment.id);
        }}
      >
        <XIcon className="size-2.5" />
      </Button>
    </Attachment>
  );
});

const UserInputRowView = memo(function UserInputRowView({
  row,
  context,
  onEdit,
  onWithdraw,
  withdrawDisabled,
  status,
}: {
  row: UserInputRow;
  context: ConversationRowRenderContext;
  onEdit?: UserInputEditHandler;
  onWithdraw?: () => void;
  withdrawDisabled?: boolean;
  status?: string;
}) {
  const { intl } = useZCodeIntl();
  // 撤销确认走全局通用确认框（specs/conversation-edit-undo-confirm.md）：打开/结算
  // 状态归 ConfirmDialogStore 单例，行组件只在 await 结果后决定提交或清理。
  const requestConfirmationTracked = useConfirmDialogStore(
    (state) => state.requestConfirmationTracked,
  );
  const requestChoiceTracked = useConfirmDialogStore((state) => state.requestChoiceTracked);
  const dismissConfirmRequest = useConfirmDialogStore((state) => state.dismissRequest);
  // 引擎尾注折叠：正文只到 epilogueStart，
  // 之后的引擎文本折进气泡底部的披露。提示词上下文解析也只看正文——尾注里没有用户引用。
  const { body: bodyText, epilogue } = splitUserInputEpilogue(row.text, row.epilogueStart);
  const parsedPrompt = useMemo(
    () =>
      parseComposerPromptContexts(bodyText, {
        workspacePath: context.workspacePath,
        workspaceIdentity: context.workspaceIdentity,
      }),
    [bodyText, context.workspaceIdentity, context.workspacePath],
  );
  // 只用于把历史消息里的 share URL 尾块从可见正文里剥掉。
  // 该块已不再产出（见 ConversationComposer 的 promptText 注释）；这里保留解析，是为了让
  // 接线修复到本次删除之间发出的消息不至于把裸 markup 当正文显示出来。
  const parsedShareContext = useMemo(
    () => parseConversationShareContext(parsedPrompt.visibleContent),
    [parsedPrompt.visibleContent],
  );
  const [editing, setEditing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  // 规则 37：编辑提交被拒（ack rejected/stale）时置位，卡内行内提示；再提交或重开编辑卡即清除。
  // 存消息 id 而非布尔：ack 被拒（会话内容已更新）与连接中断（dispatch 抛错）文案不同。
  const [submitRejectedMessageId, setSubmitRejectedMessageId] = useState<string | null>(null);
  const [draft, setDraft] = useState(row.text);
  // 规则 39：编辑卡 initialValue 在开卡时定格（停靠恢复或原文），编辑会话内不再随 props 漂移。
  const [editInitialValue, setEditInitialValue] = useState(() => parsedPrompt.visibleContent);
  // 规则 39：draftRef 供关闭时刻读取最新草稿（关闭路径的 effect 闭包不含 draft）；
  // draftBaseRef 记录开卡时的行原文；closeReasonRef 区分被动关闭（失焦/被顶掉/虚拟化
  // 卸载 → 停靠草稿）与显式取消/提交成功（丢弃），初始 discard 与挂载复位路径对齐。
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const draftBaseRef = useRef(parsedShareContext.visibleContent);
  const closeReasonRef = useRef<"auto" | "discard">("discard");
  const [editAttachments, setEditAttachments] = useState<AttachmentRef[]>(() => [
    ...(row.attachments ?? []),
  ]);
  // 编辑态删除附件后，持久 FilePart 列表仍保留全部附件；序号数组把可见列表
  // 映射回原 index，避免 video 预览等按 attachmentIndex 的读取指错分块。
  const [editAttachmentIndices, setEditAttachmentIndices] = useState<number[]>(() =>
    (row.attachments ?? []).map((_, index) => index),
  );
  // 编辑卡新增附件（specs/message-history-edit.md 规则 41）：行级上传实例与主 composer
  // 草稿 scope 隔离。每条 user 行都会挂本实例，但附件 UI/事件只在编辑卡打开的行接线；
  // 不消费 add-to-chat 事件（多行并存时会争抢白板引用），不覆盖 E2E scope owner，
  // 上限按「原附件 + 新增」合计（reservedSlotCount）。宿主缺席注入时依赖为兜底值，
  // 上传停在 waitingSession，入口不渲染（见 editCardUploadAvailable）。
  const editCardUploadDeps = context.editCardAttachments;
  const editUploads = useComposerAttachments({
    workspacePath: context.workspacePath,
    ...(context.workspaceIdentity ? { workspaceIdentity: context.workspaceIdentity } : {}),
    ...(context.workspaceRemoteSessionId
      ? { remoteSessionId: context.workspaceRemoteSessionId }
      : {}),
    scopeId: `edit:${row.rowId}`,
    attachmentSessionId: editCardUploadDeps?.attachmentSessionId ?? null,
    attachmentPut: editCardUploadDeps?.attachmentPut ?? editCardNoopAttachmentPut,
    ...(editCardUploadDeps?.onRuntimeRestart
      ? { onRuntimeRestart: editCardUploadDeps.onRuntimeRestart }
      : {}),
    ...(editCardUploadDeps?.onRuntimeLifecycle
      ? { onRuntimeLifecycle: editCardUploadDeps.onRuntimeLifecycle }
      : {}),
    listenAddToChatEvents: false,
    exposeE2EScopeKey: false,
    reservedSlotCount: editAttachments.length,
  });
  // 新增件入口（选择器/粘贴/拖放）只在宿主注入上传依赖时可用。
  const editCardUploadAvailable = editCardUploadDeps !== undefined;
  const [editPromptContexts, setEditPromptContexts] = useState(() => parsedPrompt);
  const [conflictPreview, setConflictPreview] =
    useState<V4ConversationFileRewindPreviewResult | null>(null);
  const [conflictOpen, setConflictOpen] = useState(false);
  // 编辑重发的执行参数覆盖（specs/message-history-edit.md 规则 5-7）：初始值即
  // 该轮当年 admission 冻结值；中间轮提交时先经通用撤销确认（pendingSubmit 暂存）。
  const [editMode, setEditMode] = useState<UserInputRow["admissionMode"]>(() => row.admissionMode);
  const [editModelSelection, setEditModelSelection] = useState<
    UserInputRow["admissionModelSelection"]
  >(() => row.admissionModelSelection);
  // 模型组身份（docs/specs/model-group.md「编辑历史消息的组语义」）：配置意图层，
  // 与 editModelSelection（钉死后的实际模型）互斥二选一。开卡回填该轮当年的组，
  // 选具体模型清掉它、选组清掉具体选择。
  const [editModelGroupIntent, setEditModelGroupIntent] = useState<
    UserInputRow["admissionModelGroupIntent"]
  >(() => row.admissionModelGroupIntent);
  // 编辑卡复用 composer 控制簇（V4ComposerModeSwitch / V4ComposerModelControls）：
  // 菜单互斥 owner 与 draft 投影；draft 只承载覆盖值，提交路径不变（规则 5/30）。
  const [editConfigPicker, setEditConfigPicker] = useState<V4ComposerConfigPicker | null>(null);
  const editDraftConfig = useMemo<Partial<SessionConfigState>>(
    () => ({
      mode: editMode ?? "ask",
      // 组意图与具体选择互斥（与 Composer 草稿同口径）：有组意图时清掉具体选择，
      // 档位控件随空选择隐藏——档位跟钉死成员走，不跟组意图走。
      ...(editModelGroupIntent
        ? { modelGroupIntent: editModelGroupIntent }
        : { modelSelection: editModelSelection ?? undefined }),
    }),
    [editMode, editModelGroupIntent, editModelSelection],
  );
  const editControlsRuntime = useContext(V4EditControlsRuntimeContext);
  const editModelSelectionState: ModelSelectionState =
    editControlsRuntime?.modelSelectionState ??
    (context.modelSelectionView
      ? { status: "ready", view: context.modelSelectionView }
      : { status: "loading" });
  const handleEditSelectModel = useCallback(
    (providerId: string, modelId: string) => {
      // 改选具体模型即退出组意图（与 Composer 草稿同口径）：组与具体模型互斥。
      setEditModelGroupIntent(undefined);
      setEditModelSelection((current) => {
        if (current?.providerId === providerId && current?.modelId === modelId) return current;
        const view = context.modelSelectionView;
        const completed = view
          ? completeNewModelSelection(view, { providerId, modelId })
          : undefined;
        return completed ?? { providerId, modelId };
      });
    },
    [context.modelSelectionView],
  );
  // 选中模型组（docs/specs/model-group.md）：组名取菜单当下的名做快照；组已删的候选
  // 不会出现在菜单里。选组清掉具体选择——钉死成员与档位由 CLI 在重发时裁决。
  const handleEditSelectModelGroup = useCallback((groupId: string, groupName: string) => {
    setEditModelSelection(undefined);
    setEditModelGroupIntent({ groupId, groupNameSnapshot: groupName });
  }, []);
  const handleEditSelectThought = useCallback(
    (thought: string, modelContext: { provider: string; model: string }) => {
      setEditModelSelection((current) => {
        if (
          !current ||
          current.providerId !== modelContext.provider ||
          current.modelId !== modelContext.model
        ) {
          return current;
        }
        const { reasoningLevel: _dropped, ...restOptions } = current.options ?? {};
        return {
          ...current,
          ...(thought
            ? { options: { ...restOptions, reasoningLevel: thought } }
            : { options: { ...restOptions } }),
        };
      });
    },
    [],
  );
  // 规则 40（唯一提交入口）：workspaceMode 不再由工具条按钮预选，恒在弹窗动作上
  // 决定，暂存只携带文本。确认框的打开/结算是通用 ConfirmDialogStore 单例拥有，
  // 行组件只保留待提交文本与冲突路径的 preview 状态。
  const [pendingSubmit, setPendingSubmit] = useState<{
    text: string;
  } | null>(null);
  // rewind 提交的 preview 弹窗三态判定结果（specs/message-history-edit.md 规则 23-26）：
  // conversationOnly 直接走通用纯对话确认；withFiles 走带 Checkbox 的通用确认；
  // conflict 走冲突弹窗。preview 失败置 null，降级为通用纯对话确认。
  const [pendingFileRewind, setPendingFileRewind] = useState<{
    variant: "withFiles" | "conflict";
    allowOverwrite: boolean;
  } | null>(null);
  // 冲突弹窗仍需 preview 全量（blocked 兜底与提交前冲突共用）；撤销确认不再读它，
  // 变量本身只保留 setter 供写入与复位。
  const [, setFileRewindPreview] = useState<V4ConversationFileRewindPreviewResult | null>(null);
  const [fileRewindPreviewLoading, setFileRewindPreviewLoading] = useState(false);
  // 一次提交尝试的代次（docs/specs/conversation-edit-undo-confirm.md 规则 9）：preview 与
  // 确认的每个 await 返回后都校验本代次仍有效且编辑卡仍打开，失效尝试的迟到结果不得
  // 弹窗、提交或清理新尝试的暂存。失效只丢弃 UI 结果，不代表服务端计算已取消。
  const submitAttemptCounterRef = useRef(0);
  const activeSubmitAttemptRef = useRef(0);
  const submitAttemptInFlightRef = useRef(false);
  const submitConfirmHandleRef = useRef<ConfirmDialogHandle | null>(null);
  // 冲突弹窗归属的尝试代次（提交前 preview 冲突与提交后 blocked 兜底共用）：
  // executeConflictSubmit 只接受代次仍有效的那一单，弹窗期间在途标志保持阻挡重入。
  const conflictSubmitAttemptRef = useRef(0);
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const isCurrentSubmitAttempt = useCallback((attemptId: number) => {
    return attemptId !== 0 && activeSubmitAttemptRef.current === attemptId && editingRef.current;
  }, []);
  // 使当前尝试失效并定向关闭它自己那一单确认：句柄不匹配时 store 侧 no-op，
  // 不会误关其他来源正在进行的确认弹窗。
  const invalidateSubmitAttempt = useCallback(() => {
    activeSubmitAttemptRef.current = 0;
    conflictSubmitAttemptRef.current = 0;
    submitAttemptInFlightRef.current = false;
    const handle = submitConfirmHandleRef.current;
    submitConfirmHandleRef.current = null;
    if (handle !== null) {
      dismissConfirmRequest(handle);
    }
    setPendingSubmit(null);
    setPendingFileRewind(null);
    setFileRewindPreviewLoading(false);
    setConflictOpen(false);
  }, [dismissConfirmRequest]);
  // 中间轮判定：投影在 actions 上给出的截断轮数（row 自包含，UI 不数轮）。
  const editTruncateTurns = row.actions?.editTruncateTurns ?? 0;
  const inputApiRef = useRef<LexicalChatInputHandle | null>(null);
  const editContextCount = countComposerPromptContexts(editPromptContexts);
  const canSubmit =
    draft.trim().length > 0 ||
    editAttachments.length > 0 ||
    editUploads.attachments.length > 0 ||
    editContextCount > 0;
  const submitLabel = intl.formatMessage({ id: "chat.send" });
  const cancelLabel = intl.formatMessage({ id: "common.cancel" });
  const visibleText = parsedShareContext.visibleContent;
  const codeCommentContexts = parsedPrompt.codeComments;
  const webElementContexts = parsedPrompt.webElements;
  const pptxElementReferences = parsedPrompt.pptxElements;
  const conversationSelections = parsedPrompt.conversationSelections;
  // 白名单对象引用稳定化：context 的四个集合各自引用稳定，但每次行渲染都拼新对象会
  // 让 memo 气泡逐行重渲染。这里按集合引用 memo，集合不变则对象引用不变。
  const mentionWhitelist = useMemo(
    () => ({
      skillNames: context.knownSkillNames,
      subagentNames: context.knownSubagentNames,
      commandNames: context.knownCommandNames,
      sessionIds: context.knownSessionIds,
    }),
    [
      context.knownSkillNames,
      context.knownSubagentNames,
      context.knownCommandNames,
      context.knownSessionIds,
    ],
  );
  const hasAttachments = (row.attachments?.length ?? 0) > 0;
  const hasMediaAttachments =
    row.attachments?.some(
      (attachment) => attachment.mime.startsWith("image/") || attachment.mime.startsWith("video/"),
    ) ?? false;
  const hasFileAttachments =
    row.attachments?.some(
      (attachment) =>
        !attachment.mime.startsWith("image/") && !attachment.mime.startsWith("video/"),
    ) ?? false;
  const hasVisibleText = visibleText.trim().length > 0;
  // nudge 轮整条都是引擎文本：正文为空但气泡仍要画，里面只有那一枚披露。
  const hasBubble = hasVisibleText || epilogue !== undefined;
  const hasContextReferences =
    codeCommentContexts.length > 0 ||
    webElementContexts.length > 0 ||
    pptxElementReferences.length > 0 ||
    conversationSelections.length > 0;
  const hasAttachmentArea = hasAttachments || hasContextReferences;
  const hasAttachmentPills = hasFileAttachments || hasContextReferences;
  const openPptxElementReference = useOpenPptxElementReference({
    workspacePath: context.workspacePath,
    workspaceIdentity: context.workspaceIdentity,
    remoteSessionId: context.workspaceRemoteSessionId,
    onOpenCodeViewer: context.onOpenCodeViewer,
  });

  useEffect(() => {
    if (!editing) {
      // 规则 9：编辑卡关闭即令在途提交尝试失效（含定向关闭本尝试的确认框），
      // 迟到的预览/确认结果此后不得弹窗、提交或触碰新尝试的暂存。
      invalidateSubmitAttempt();
      // 规则 39：被动关闭（失焦/被顶掉）不清文本草稿，其余卡片状态照常复位；
      // 显式取消/提交成功（discard）仍全量复位。
      if (closeReasonRef.current === "auto") {
        setEditAttachments([...(row.attachments ?? [])]);
        setEditAttachmentIndices((row.attachments ?? []).map((_, index) => index));
        setEditPromptContexts(parsedPrompt);
        setEditMode(row.admissionMode);
        setEditModelSelection(row.admissionModelSelection);
        setEditModelGroupIntent(row.admissionModelGroupIntent);
        setPendingSubmit(null);
        setPendingFileRewind(null);
        setFileRewindPreview(null);
        return;
      }
      setDraft(parsedShareContext.visibleContent);
      setEditAttachments([...(row.attachments ?? [])]);
      setEditAttachmentIndices((row.attachments ?? []).map((_, index) => index));
      setEditPromptContexts(parsedPrompt);
      setEditMode(row.admissionMode);
      setEditModelSelection(row.admissionModelSelection);
      setEditModelGroupIntent(row.admissionModelGroupIntent);
      setPendingSubmit(null);
      setPendingFileRewind(null);
      setFileRewindPreview(null);
      return;
    }
    const focusEditor = () => inputApiRef.current?.focus();
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(focusEditor);
      return;
    }
    focusEditor();
  }, [editing, invalidateSubmitAttempt, parsedPrompt, row.attachments]);

  useEffect(() => {
    if (!onEdit) {
      invalidateSubmitAttempt();
      setEditing(false);
      setSubmitting(false);
    }
  }, [invalidateSubmitAttempt, onEdit]);

  // 组件卸载时同样使本次尝试失效：此时 editing=false 的复位 effect 不会再运行，
  // 已发出的预览迟到 resolve 不得在卸载后弹窗或提交。
  useEffect(() => {
    return () => {
      invalidateSubmitAttempt();
    };
  }, [invalidateSubmitAttempt]);

  // 编辑卡开合通知宿主（specs/message-history-edit.md 规则 13）：宿主据此对其后
  // 时间线行做弱化预览并裁决单卡互斥。close 携带 rowId 交宿主做所有权校验。
  // hostConfirmedRef：宿主 state 已回流确认本卡为 owner（editingRowId === rowId）。
  const onEditCardOpenChange = context.onEditCardOpenChange;
  const contextParkEditDraft = context.parkEditDraft;
  const contextReadParkedEditDraft = context.readParkedEditDraft;
  const hostConfirmedRef = useRef(false);
  useEffect(() => {
    if (!onEditCardOpenChange) return;
    if (editing) onEditCardOpenChange(row.rowId, true);
    else {
      onEditCardOpenChange(row.rowId, false);
      hostConfirmedRef.current = false;
    }
    return () => {
      onEditCardOpenChange(row.rowId, false);
      // 规则 39：编辑卡关闭/卸载（含虚拟化卸载，此时本 effect 的 cleanup 是唯一
      // 收尾机会）按关闭原因处理半编辑草稿——被动关闭停靠待重开恢复，显式丢弃清除。
      if (!editing) return;
      if (closeReasonRef.current === "auto" && contextParkEditDraft) {
        contextParkEditDraft(row.rowId, {
          base: draftBaseRef.current,
          text: draftRef.current,
        });
      } else {
        contextParkEditDraft?.(row.rowId, null);
      }
    };
  }, [editing, onEditCardOpenChange, contextParkEditDraft, row.rowId]);

  // 规则 41：新增附件不进停靠——编辑卡任何关闭/卸载路径丢弃未提交的新增件（撤
  // in-flight 上传、回收 objectUrl）。提交成功路径已在 adopt 后先行清空，此处幂等。
  // 独立于上面的开合通知 effect：宿主缺席通知（旧宿主兼容）时清理仍要执行。
  const clearEditUploads = editUploads.clearAttachments;
  useEffect(() => {
    if (!editing) return;
    return () => clearEditUploads();
  }, [editing, clearEditUploads]);

  // 单卡互斥（规则 38）：宿主 editingRowId 被另一张编辑卡占用时，本卡自动退出。
  // 依赖宿主裁决而非行间直接通信，保证互斥状态只有一个所有者。
  // 竞态防护：本卡 setEditing(true) 的渲染先于宿主 state 回流（新卡打开瞬间
  // context 里还是旧卡的 rowId），此时互斥 effect 不得自关——等宿主确认后再裁决。
  const contextEditingRowId = context.editingRowId;
  useEffect(() => {
    if (editing && typeof contextEditingRowId === "number") {
      if (contextEditingRowId === row.rowId) {
        hostConfirmedRef.current = true;
      } else if (hostConfirmedRef.current) {
        setEditing(false);
      }
    }
  }, [editing, contextEditingRowId, row.rowId]);

  // 失焦退出（规则 38）：编辑态下点击卡片以外任意处即退出，与「可同时编辑多张卡」的
  // 旧行为一起移除。Radix 弹层（模型选择、tooltip、确认弹窗）挂在 body 直下的 portal，
  // 不属于卡片但也不算失焦——从 target 向上先碰到 #root 才视为落在应用内。
  useEffect(() => {
    if (!editing || submitting) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      let node: Element | null = target;
      while (node && node !== document.body) {
        if (node.id === "root") break;
        node = node.parentElement;
      }
      // 循环结束仍没碰到 #root：portal 内容或已脱离文档，不算失焦。
      if (!node || node === document.body) return;
      if (target.closest(`[data-row-id="${row.rowId}"]`)) return;
      setEditing(false);
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => document.removeEventListener("pointerdown", handlePointerDown, true);
  }, [editing, submitting, row.rowId]);

  const handleOpenEdit = useCallback(() => {
    // v4 迁移时把 user query 编辑误接成“直接读取主 composer 提交”，
    // 主 composer 为空时点击只会 warn。这里恢复旧行内编辑态。
    // 规则 39：重开优先恢复停靠的半编辑草稿；base 与当前原文不一致（行内容已变，
    // 如上次提交成功后）则丢弃停靠，回到原文。开卡默认按被动关闭预期（auto）停靠。
    const parked = contextReadParkedEditDraft?.(row.rowId) ?? null;
    const parkedText =
      parked && parked.base === parsedShareContext.visibleContent ? parked.text : null;
    closeReasonRef.current = "auto";
    draftBaseRef.current = parsedShareContext.visibleContent;
    setDraft(parkedText ?? parsedShareContext.visibleContent);
    setEditInitialValue(parkedText ?? parsedPrompt.visibleContent);
    setEditAttachments([...(row.attachments ?? [])]);
    setEditAttachmentIndices((row.attachments ?? []).map((_, index) => index));
    setEditPromptContexts(parsedPrompt);
    setEditMode(row.admissionMode);
    setEditModelSelection(row.admissionModelSelection);
    setEditModelGroupIntent(row.admissionModelGroupIntent);
    setSubmitRejectedMessageId(null);
    setEditing(true);
  }, [
    contextReadParkedEditDraft,
    parsedPrompt,
    parsedShareContext,
    row.admissionMode,
    row.admissionModelGroupIntent,
    row.admissionModelSelection,
    row.attachments,
    row.rowId,
  ]);

  const handleCancelEdit = useCallback(() => {
    // 规则 9：显式取消先使在途提交尝试失效并定向关闭本尝试的确认框，
    // 迟到的预览/确认结果不得再弹窗或提交。
    invalidateSubmitAttempt();
    // 规则 39：显式取消是丢弃语义——清停靠草稿并复位卡片状态。
    closeReasonRef.current = "discard";
    setDraft(parsedShareContext.visibleContent);
    setEditAttachments([...(row.attachments ?? [])]);
    setEditAttachmentIndices((row.attachments ?? []).map((_, index) => index));
    setEditPromptContexts(parsedPrompt);
    setEditMode(row.admissionMode);
    setEditModelSelection(row.admissionModelSelection);
    setEditModelGroupIntent(row.admissionModelGroupIntent);
    setEditing(false);
  }, [
    invalidateSubmitAttempt,
    parsedPrompt,
    parsedShareContext,
    row.admissionMode,
    row.admissionModelGroupIntent,
    row.admissionModelSelection,
    row.attachments,
  ]);

  const handleRemoveEditAttachment = useCallback((index: number) => {
    setEditAttachments((current) => current.filter((_, itemIndex) => itemIndex !== index));
    setEditAttachmentIndices((current) => current.filter((_, itemIndex) => itemIndex !== index));
  }, []);

  const handleSubmitEdit = useCallback(
    async (
      nextText: string,
      workspaceMode: "preserve" | "rewind" = "preserve",
      overrides?: EditExecutionOverrides,
    ) => {
      if (!onEdit) return;
      if (
        !nextText.trim() &&
        editAttachments.length === 0 &&
        editUploads.attachments.length === 0 &&
        editContextCount === 0
      ) {
        return;
      }
      setSubmitRejectedMessageId(null);
      setSubmitting(true);
      try {
        // 规则 41：先把新增附件转成 refs（未就绪返回 null 阻塞提交），与保留的原附件
        // 合并为完整列表——「显式 [] 才表示删除全部」的协议语义只认这个合并结果。
        const newAttachmentRefs = await editUploads.prepareForSend();
        if (newAttachmentRefs === null) {
          setSubmitRejectedMessageId("chat.edit.attachmentUploadPending");
          return;
        }
        const editUploadItemIds = editUploads.attachments.map((item) => item.id);
        const result = await onEdit(
          { rowId: row.rowId, entityId: row.entityId! },
          // 不再回写 share URL 尾块：它没有任何消费者，编辑历史消息时顺手清掉。
          serializeComposerPromptContexts(nextText, editPromptContexts),
          // 省略空数组会让 CLI 按 attachments 缺省语义恢复 canonical 原附件，
          // 因此 edit 必须始终提交当前完整列表，显式 [] 才能表达“删除全部”。
          [...editAttachments, ...newAttachmentRefs],
          workspaceMode,
          overrides,
        );
        if (
          typeof result === "object" &&
          result !== null &&
          result.result?.type === "editUserQuery" &&
          result.result.disposition === "blocked"
        ) {
          // 规则 9：blocked 兜底同样服从代次——编辑卡已关/已切换时迟到的 CLI 结果
          // 不得再打开冲突弹窗（在途标志被提交中守卫拦住时此分支也不会进入）。
          if (!editingRef.current) {
            return;
          }
          if (result.result.preview) {
            // 竞态兜底（specs/message-history-edit.md 规则 26）：提交时 preview 已变化
            // 被 CLI blocked。用返回的 preview 直接驱动冲突弹窗（含覆盖判定），
            // 与提交前 preview 弹窗共用同一套动作。
            const blockedPreview = result.result.preview;
            const decision = resolveEditFileRewindDialogDecision(blockedPreview);
            setFileRewindPreview(blockedPreview);
            setPendingFileRewind(
              decision.variant === "conversationOnly"
                ? null
                : {
                    variant: decision.variant,
                    allowOverwrite:
                      decision.variant === "conflict" ? decision.allowOverwrite : false,
                  },
            );
            // blocked 兜底是新的待决尝试：分配新代次并保持在途阻挡重入，
            // executeConflictSubmit 凭此代次执行、onOpenChange 关闭凭此代次收尾。
            submitAttemptCounterRef.current += 1;
            const blockedAttemptId = submitAttemptCounterRef.current;
            activeSubmitAttemptRef.current = blockedAttemptId;
            conflictSubmitAttemptRef.current = blockedAttemptId;
            submitAttemptInFlightRef.current = true;
            setConflictPreview(blockedPreview);
            setConflictOpen(true);
            return;
          }
          // Goal 门禁拒绝（规则 32 重判）：CLI 前置门禁在 rewind 之前，历史未被回退；
          // 编辑卡保持打开、文本保留，原因行内展示——goal 各 reasonCode 复用发送时
          // 同款文案，空目标是编辑路径独有场景，单独成键。
          // 组失败（modelGroup.deleted / modelGroup.noMembers）同样在 rewind 之前
          // 拒绝，文案复用主 composer 发送失败的同款键。
          const reasonCode = result.result.reasonCode;
          setSubmitRejectedMessageId(
            reasonCode === "guard.planGoalMutuallyExclusive"
              ? "chat.goal.planModeBlocked"
              : reasonCode === "guard.readOnlyGoalMutuallyExclusive"
                ? "chat.goal.readOnlyModeBlocked"
                : reasonCode === "guard.goalAttachmentsBlocked"
                  ? "chat.goal.attachmentsBlocked"
                  : reasonCode === "emptyObjective"
                    ? "chat.edit.goalEmptyObjective"
                    : reasonCode === "modelGroup.deleted"
                      ? "chat.modelGroup.sendFailedDeleted"
                      : reasonCode === "modelGroup.noMembers"
                        ? "chat.modelGroup.sendFailedNoMembers"
                        : "chat.edit.submitRejected",
          );
          return;
        }
        if (result !== false) {
          // 规则 39：提交成功 = 丢弃语义，清除停靠（行原文已变，残留停靠也会被 base 校验拦下）。
          // 规则 41：新增附件先移交会话（远端 staged 的 adopt）再清行级 scope——顺序
          // 反了会把已随重发落库的附件暂存一起清掉。
          if (editUploadItemIds.length > 0) {
            await editUploads.adoptSentAttachments(editUploadItemIds);
          }
          editUploads.clearAttachments();
          closeReasonRef.current = "discard";
          setEditing(false);
          setConflictOpen(false);
        } else {
          // 规则 37：被拒不静默（生产 renderer 日志 no-op，此前用户只看到「点了没反应」）。
          setSubmitRejectedMessageId("chat.edit.submitRejected");
        }
      } catch (error) {
        // 规则 37：命令未送达也是被拒（dispatchCommand 在连接未就绪时抛 ConnectionClosed）。
        // 文案单独区分连接类失败；不再让异常逃逸成 unhandled rejection（修复前即如此，纯静默）。
        setSubmitRejectedMessageId("chat.edit.submitRejectedConnection");
        logger.warn("[v4-edit] 提交未送达（连接未就绪或已中断）", { error });
      } finally {
        setSubmitting(false);
      }
    },
    [
      editAttachments,
      editContextCount,
      editPromptContexts,
      editUploads.adoptSentAttachments,
      editUploads.attachments,
      editUploads.clearAttachments,
      editUploads.prepareForSend,
      onEdit,
      row.entityId,
      row.rowId,
    ],
  );
  // 中间轮提交的唯一入口（specs/conversation-edit-undo-confirm.md）：
  // 所有编辑提交一律先走通用确认框（ConfirmDialogHost，规则 40 的确认要求不变，
  // 只是换了弹窗载体）：↑ 是唯一提交入口，不再有末轮直发捷径。提交先做
  // fileRewindPreview 三态分流：无文件→纯对话确认（末轮走末轮文案变体）；
  // 有可恢复文件→带「同时恢复文件」Checkbox 的确认（默认不勾选=不动文件，
  // 规则 4）；有冲突→冲突弹窗三选。preview 不可用或失败时降级为纯对话确认
  // （提交后 blocked 兜底保留）。键盘手势继承通用框：Enter 确认 / Esc 关闭。
  const requestSubmitEdit = useCallback(
    async (nextText: string) => {
      // 规则 9 同步重入保护：同一 tick 内 Enter + 点击双发只接受第一单，
      // 上一尝试未失效（仍在预览/确认/冲突中）时第二单直接拒绝。
      if (submitAttemptInFlightRef.current) {
        return;
      }
      submitAttemptCounterRef.current += 1;
      const attemptId = submitAttemptCounterRef.current;
      activeSubmitAttemptRef.current = attemptId;
      submitAttemptInFlightRef.current = true;
      const finishAttempt = () => {
        if (activeSubmitAttemptRef.current === attemptId) {
          activeSubmitAttemptRef.current = 0;
          submitAttemptInFlightRef.current = false;
          submitConfirmHandleRef.current = null;
        }
      };
      const clearAttemptStaging = () => {
        if (!isCurrentSubmitAttempt(attemptId)) {
          return;
        }
        setPendingFileRewind(null);
        setPendingSubmit(null);
      };
      setPendingSubmit({ text: nextText });
      // 末轮没有截断轮数，description 改述重发后果（丢弃当前回复重新生成）；
      // 中间轮保持「将删除 N 轮」口径。
      const descriptionId =
        editTruncateTurns > 0
          ? "chat.edit.undoConfirm.description"
          : "chat.edit.undoConfirm.descriptionLastTurn";
      const requestUndoConfirmation = async (
        fileCount?: number,
      ): Promise<"preserve" | "rewind" | null> => {
        if (!isCurrentSubmitAttempt(attemptId)) {
          return null;
        }
        if (fileCount === undefined) {
          const tracked = requestConfirmationTracked({
            testId: TID_V4_EDIT_UNDO_CONFIRM_DIALOG,
            title: intl.formatMessage({ id: "chat.edit.undoConfirm.title" }),
            description: intl.formatMessage({ id: descriptionId }, { count: editTruncateTurns }),
            confirmLabel: intl.formatMessage({
              id: "chat.edit.undoConfirm.confirm",
            }),
            confirmVariant: "destructive",
          });
          submitConfirmHandleRef.current = tracked.handle;
          const confirmed = await tracked.result;
          if (submitConfirmHandleRef.current === tracked.handle) {
            submitConfirmHandleRef.current = null;
          }
          // 规则 9：尝试已失效时迟到结果只结算、不清理不提交。
          if (!isCurrentSubmitAttempt(attemptId)) {
            return null;
          }
          // 取消/关闭一律清理暂存，不提交。
          if (!confirmed) {
            clearAttemptStaging();
            return null;
          }
          return "preserve";
        }
        // 有可恢复文件：描述只提示数量（不再列清单），是否恢复收敛为 Checkbox
        // 副选项。confirm/dismiss 三态经 requestChoice 区分；取消一律清理不提交。
        let restoreChecked = false;
        const tracked = requestChoiceTracked({
          testId: TID_V4_EDIT_UNDO_CONFIRM_DIALOG,
          title: intl.formatMessage({ id: "chat.edit.undoConfirm.title" }),
          description: `${intl.formatMessage({ id: descriptionId }, { count: editTruncateTurns })}\n${intl.formatMessage({ id: "chat.edit.undoConfirm.descriptionWithFiles" }, { count: fileCount })}`,
          confirmLabel: intl.formatMessage({
            id: "chat.edit.undoConfirm.confirm",
          }),
          confirmVariant: "destructive",
          checkbox: {
            label: intl.formatMessage(
              { id: "chat.edit.undoConfirm.restoreFiles" },
              { count: fileCount },
            ),
            onCheckedChange: (checked) => {
              restoreChecked = checked;
            },
          },
        });
        submitConfirmHandleRef.current = tracked.handle;
        const choice = await tracked.result;
        if (submitConfirmHandleRef.current === tracked.handle) {
          submitConfirmHandleRef.current = null;
        }
        if (!isCurrentSubmitAttempt(attemptId)) {
          return null;
        }
        if (choice !== "confirm") {
          clearAttemptStaging();
          return null;
        }
        return resolveUndoWorkspaceMode(restoreChecked);
      };
      const submitUndoConfirmed = (workspaceMode: "preserve" | "rewind") => {
        // 规则 9：正式提交前再验代次，失效尝试不得进入 handleSubmitEdit。
        if (!isCurrentSubmitAttempt(attemptId)) {
          return;
        }
        finishAttempt();
        setConflictOpen(false);
        setPendingFileRewind(null);
        setPendingSubmit(null);
        void handleSubmitEdit(nextText, workspaceMode, {
          mode: editMode,
          // 组意图与具体模型互斥（docs/specs/model-group.md）：有组只带组，
          // 无组才带具体选择——两项同传会被协议 superRefine 拒绝。
          ...(editModelGroupIntent
            ? { modelGroupIntent: editModelGroupIntent }
            : { modelSelection: editModelSelection }),
        });
      };
      const previewTarget = row.entityId
        ? context.previewFileRewind?.({
            rowId: row.rowId,
            entityId: row.entityId,
          })
        : undefined;
      // preserve（普通发送）也要做 preview 分流：编辑点之后有文件变更时，
      // 用户必须在弹窗里确认文件后果（只对 rewind 做 preview 会让
      // withFiles 形态永远打不开）。无 preview 目标（无 entityId/接口缺失）才直接
      // 降级纯对话确认。
      if (!previewTarget) {
        const workspaceMode = await requestUndoConfirmation();
        if (!isCurrentSubmitAttempt(attemptId)) {
          return;
        }
        if (workspaceMode) submitUndoConfirmed(workspaceMode);
        else finishAttempt();
        return;
      }
      setFileRewindPreviewLoading(true);
      try {
        const preview = await previewTarget;
        // 规则 9：预览在途期间卡片关闭/切换/取消后，迟到结果只结算，
        // 不得置位冲突状态或进入确认/提交。
        if (!isCurrentSubmitAttempt(attemptId)) {
          return;
        }
        const decision = resolveEditFileRewindDialogDecision(preview);
        if (decision.variant === "conversationOnly") {
          const workspaceMode = await requestUndoConfirmation();
          if (!isCurrentSubmitAttempt(attemptId)) {
            return;
          }
          if (workspaceMode) submitUndoConfirmed(workspaceMode);
          else finishAttempt();
          return;
        }
        setFileRewindPreview(preview);
        setPendingFileRewind({
          variant: decision.variant,
          allowOverwrite: decision.variant === "conflict" ? decision.allowOverwrite : false,
        });
        if (decision.variant === "conflict") {
          conflictSubmitAttemptRef.current = attemptId;
          setConflictPreview(preview);
          setConflictOpen(true);
          return;
        }
        const workspaceMode = await requestUndoConfirmation(decision.preview.safeFiles.length);
        if (!isCurrentSubmitAttempt(attemptId)) {
          return;
        }
        if (workspaceMode) submitUndoConfirmed(workspaceMode);
        else finishAttempt();
      } catch {
        // 规则 9：已失效尝试的预览异常不得降级弹窗，只结算不生效。
        if (!isCurrentSubmitAttempt(attemptId)) {
          return;
        }
        // preview 失败不阻塞编辑：降级为纯对话确认，文件冲突由提交后
        // blocked 兜底（handleSubmitEdit 的 conflict 分支）接管。
        const workspaceMode = await requestUndoConfirmation();
        if (!isCurrentSubmitAttempt(attemptId)) {
          return;
        }
        if (workspaceMode) submitUndoConfirmed(workspaceMode);
        else finishAttempt();
      } finally {
        // 旧尝试的 finally 不得关掉新尝试的预览加载态（规则 9）。
        if (isCurrentSubmitAttempt(attemptId)) {
          setFileRewindPreviewLoading(false);
        }
      }
    },
    [
      context,
      editMode,
      editModelGroupIntent,
      editModelSelection,
      editTruncateTurns,
      handleSubmitEdit,
      intl,
      isCurrentSubmitAttempt,
      requestChoiceTracked,
      requestConfirmationTracked,
      row.entityId,
      row.rowId,
    ],
  );
  // 冲突弹窗的平级动作（specs/message-history-edit.md 规则 26）：用户已确认意图，
  // 直接执行，不再回退到 Undo 二次弹窗；blocked 兜底路径（pendingSubmit 为空）
  // 用当前草稿文本。
  const executeConflictSubmit = useCallback(
    (workspaceMode: "preserve" | "rewind", fileRewindConflict?: "overwrite") => {
      // 规则 9：只有归属代次仍有效的冲突弹窗才能执行；失效弹窗的动作只结算不提交。
      const attemptId = conflictSubmitAttemptRef.current;
      if (!isCurrentSubmitAttempt(attemptId)) {
        return;
      }
      conflictSubmitAttemptRef.current = 0;
      activeSubmitAttemptRef.current = 0;
      submitAttemptInFlightRef.current = false;
      setConflictOpen(false);
      setPendingFileRewind(null);
      setPendingSubmit(null);
      void handleSubmitEdit(pendingSubmit?.text ?? draft, workspaceMode, {
        mode: editMode,
        ...(editModelGroupIntent
          ? { modelGroupIntent: editModelGroupIntent }
          : { modelSelection: editModelSelection }),
        ...(fileRewindConflict ? { fileRewindConflict } : {}),
      });
    },
    [
      draft,
      editMode,
      editModelGroupIntent,
      editModelSelection,
      handleSubmitEdit,
      isCurrentSubmitAttempt,
      pendingSubmit,
    ],
  );

  if (editing) {
    return (
      <RowShell rowId={row.rowId} className="flex flex-col items-end">
        {submitRejectedMessageId ? (
          <p
            data-testid={testId(TID_V4_EDIT_SUBMIT_REJECTED, String(row.rowId))}
            className="mb-2 max-w-xl rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-1.5 text-ui-sm text-destructive"
          >
            {intl.formatMessage({ id: submitRejectedMessageId })}
          </p>
        ) : null}
        <ChatPromptEditor
          workspacePath={context.workspacePath}
          taskId={context.sessionId ?? null}
          // 规则 39：开卡时定格的 initialValue——停靠恢复的半编辑草稿或原文。
          initialValue={editInitialValue}
          submitting={submitting}
          // 规则 9：预览/确认在途时发送键显示等待指示（独立于 submitting，
          // 不禁用取消键、不阻断 Esc），点击到加载态同帧可见。
          submitPending={fileRewindPreviewLoading || pendingSubmit !== null}
          // 新增附件未就绪（上传中/失败）时禁用发送，与主 composer attachmentsReady 同口径。
          // pendingSubmit 非空 = 撤销确认在途：禁掉第二次提交，避免同一份草稿走两条写入路径
          //（确认框是全局单例，第二次请求会被 store 直接判为 dismiss，反手清掉待提交暂存）。
          submitDisabled={
            !canSubmit || editUploads.hasUnreadyAttachments || submitting || pendingSubmit !== null
          }
          allowSubmitWhenEmpty={
            editAttachments.length > 0 || editUploads.attachments.length > 0 || editContextCount > 0
          }
          submitLabel={submitLabel}
          cancelLabel={cancelLabel}
          showMentionButton
          showSlashButton
          // 命令目录完整来自 CLI workspace slash catalog；编辑卡与发送框同一规则：
          // 受限档（编辑卡档位开关）下不提供 goal/target 候选（goal-command-scope-and-decoration.md）。
          excludedSlashCommandNames={
            modeRestrictsGoalCommands(editMode) ? ["goal", "target"] : undefined
          }
          // 规则 41：新增附件三入口（选择器/粘贴/外部拖放）。工作区文件树拖入仍由
          // enableWorkspaceFileDrop 优先转 @mention，两分支在 ChatPromptEditor 内互斥。
          attachmentAction={
            editCardUploadAvailable
              ? {
                  label: intl.formatMessage({ id: "chat.composer.attachment" }),
                  menuItemTestId: TID_CHAT_ATTACHMENT_MENU_ITEM,
                  testId: TID_CHAT_ATTACHMENT_BUTTON,
                  onSelect: () => {
                    editUploads.openAttachmentPicker();
                  },
                }
              : undefined
          }
          onPaste={editCardUploadAvailable ? editUploads.handlePaste : undefined}
          enableExternalFileDrop={editCardUploadAvailable}
          isDraggingOver={editUploads.isDraggingOverComposer}
          dragAttachmentHint={
            editCardUploadAvailable
              ? intl.formatMessage({ id: "chat.attachments.dragHint" })
              : undefined
          }
          onDragOver={editUploads.handleDragOverComposer}
          onDragLeave={editUploads.handleDragLeaveComposer}
          onDrop={editUploads.handleDropComposer}
          restoreMentionNodes
          // 编辑卡预填形态（goal-command-scope-and-decoration.md「编辑卡预填形态」）：
          // 气泡的 goal 芯片权威是行 commandKind；sendGoalCommand 行回填把 token 还原成
          // 同形态命令芯片，sendText/旧 snapshot 维持纯文本（文本染色照旧）。
          restoreGoalCommandChip={row.commandKind === "sendGoalCommand"}
          topContent={
            editAttachments.length > 0 ||
            editUploads.attachments.length > 0 ||
            editContextCount > 0 ? (
              <div className="flex max-w-full flex-col items-start gap-2">
                {editAttachments.length > 0 ? (
                  <UserInputAttachmentList
                    attachments={editAttachments}
                    attachmentIndices={editAttachmentIndices}
                    entityId={row.entityId}
                    rowId={row.rowId}
                    onRemove={handleRemoveEditAttachment}
                    sessionId={context.sessionId ?? undefined}
                    readAttachment={context.readAttachment}
                    readAttachmentRange={context.readAttachmentRange}
                  />
                ) : null}
                {editUploads.attachments.length > 0 ? (
                  <Attachments variant="inline" className="flex max-w-full flex-wrap gap-2">
                    {editUploads.attachments.map((attachment) => (
                      <EditUploadAttachmentChip
                        key={attachment.id}
                        attachment={attachment}
                        onRemove={editUploads.removeAttachment}
                        onRetry={editUploads.retryAttachment}
                      />
                    ))}
                  </Attachments>
                ) : null}
                {editContextCount > 0 ? (
                  <div
                    className="flex max-w-full flex-wrap items-center gap-2"
                    data-v4-user-edit-context-attachments-row="true"
                  >
                    <CodeCommentAttachmentChip
                      comments={editPromptContexts.codeComments}
                      onRemove={(comment) =>
                        setEditPromptContexts((current) => ({
                          ...current,
                          codeComments: current.codeComments.filter((item) => item !== comment),
                        }))
                      }
                      onRemoveAll={() =>
                        setEditPromptContexts((current) => ({
                          ...current,
                          codeComments: [],
                        }))
                      }
                    />
                    <WebElementContextAttachmentChip
                      contexts={editPromptContexts.webElements}
                      onRemove={(id) =>
                        setEditPromptContexts((current) => ({
                          ...current,
                          webElements: current.webElements.filter((item) => item.id !== id),
                        }))
                      }
                      onRemoveAll={() =>
                        setEditPromptContexts((current) => ({
                          ...current,
                          webElements: [],
                        }))
                      }
                    />
                    <PptxElementReferenceChip
                      references={editPromptContexts.pptxElements}
                      onOpen={context.onOpenCodeViewer ? openPptxElementReference : undefined}
                      onRemove={(id) =>
                        setEditPromptContexts((current) => ({
                          ...current,
                          pptxElements: current.pptxElements.filter((item) => item.id !== id),
                        }))
                      }
                      onRemoveAll={() =>
                        setEditPromptContexts((current) => ({
                          ...current,
                          pptxElements: [],
                        }))
                      }
                    />
                    <ConversationSelectionReferenceChip
                      references={editPromptContexts.conversationSelections}
                      onRemove={(id) =>
                        setEditPromptContexts((current) => ({
                          ...current,
                          conversationSelections: current.conversationSelections.filter(
                            (item) => !("id" in item) || item.id !== id,
                          ),
                        }))
                      }
                      onRemoveAll={() =>
                        setEditPromptContexts((current) => ({
                          ...current,
                          conversationSelections: [],
                        }))
                      }
                    />
                  </div>
                ) : null}
              </div>
            ) : null
          }
          inputApiRef={inputApiRef}
          inputTestId={testId(TID_V4_EDIT_INPUT, String(row.rowId))}
          submitTestId={testId(TID_V4_EDIT_SUBMIT, String(row.rowId))}
          cancelTestId={testId(TID_V4_EDIT_CANCEL, String(row.rowId))}
          // × 落在模型名与 rewind 之后、与发送键相邻；Esc 快捷键走编辑器独立 keydown，不受位置影响。
          cancelPosition="afterBetween"
          // trailing 弹性填满工具条剩余宽度：冻结标签向左伸展吃掉中部空白（见
          // conversationEditFrozenDisplay.ts）。正式大输入框不传，布局零变化。
          trailingFlexible
          leadingActions={
            <V4ComposerModeSwitch
              provider={ZCODE_AGENT_PROVIDER}
              draftConfig={editDraftConfig}
              disabled={false}
              activeConfigPicker={editConfigPicker}
              // 签名是 (picker, open)：直接传 setState 会把关闭事件写成
              // "model"/"thought"，菜单永远关不上并把 body 锁在 pointer-events:none。
              onConfigPickerOpenChange={(picker, open) => setEditConfigPicker(open ? picker : null)}
              onSwitchMode={(mode) => setEditMode(mode as UserInputRow["admissionMode"])}
            />
          }
          betweenCancelAndSubmitAction={
            <>
              <V4ComposerModelControls
                sessionId={context.sessionId ?? null}
                phase={null}
                modelSelectionView={context.modelSelectionView ?? null}
                modelSelectionState={editModelSelectionState}
                provider={ZCODE_AGENT_PROVIDER}
                draftConfig={editDraftConfig}
                usage={editControlsRuntime?.usage ?? null}
                disabled={false}
                activeConfigPicker={editConfigPicker}
                onConfigPickerOpenChange={(picker, open) =>
                  setEditConfigPicker(open ? picker : null)
                }
                onSelectModel={handleEditSelectModel}
                onSelectModelGroup={handleEditSelectModelGroup}
                onSelectThought={handleEditSelectThought}
                onSwitchMode={(mode) => setEditMode(mode as UserInputRow["admissionMode"])}
                hideConfigAnchor
                // 编辑卡窄于主 composer：模型 trigger 恒为图标态，provider/model
                // 名称只留 tooltip 与菜单（用户决定，省工具条横向空间）。
                forceCompactModelTrigger
                // 思考控件钉死「灯塔 + 档位竖条」，任何宽度不出现文字与箭头
                // （docs/specs/composer-edit-thought-level-bar.md）。
                thoughtVariant="levelBar"
              />
            </>
          }
          className="w-full max-w-xl"
          shellClassName="min-h-32"
          onChange={setDraft}
          onSubmit={(nextText) => {
            // 规则 43：编辑提交是「延迟提交」——先弹撤销确认（异步），确认后才真正发命令。
            // 期间草稿必须留在编辑器里：返回 false 表示业务层延迟/拒绝了本次提交，
            // Lexical 不自行 reset（与主 composer handleEditorSubmit 同一约定）。
            // 修复前这里返回 undefined，Enter 路径的 shouldResetLexicalEditorAfterSubmit
            // 判定为「要清空」，提交瞬间就把草稿抹掉：确认框一关，输入框只剩空壳，
            // 用户改好的文字连同 draft 状态一起消失（提交被拒的兜底路径还会因此发空文本）。
            // 编辑器只在提交成功时清空——成功路径会 setEditing(false) 卸载编辑卡。
            void requestSubmitEdit(nextText);
            return false;
          }}
          onCancel={handleCancelEdit}
        />
        {editUploads.attachmentError ? (
          <p className="flex max-w-xl items-start gap-2 text-ui-base text-warning">
            <InfoIcon className="mt-0.5 size-4 shrink-0" />
            <span>{editUploads.attachmentError}</span>
          </p>
        ) : null}
        {/* 撤销确认走全局通用确认框（ConfirmDialogHost）：行内不再挂载定制弹窗。
            冲突三选仍走下面的 ConversationFileRewindDialog。 */}
        <ConversationFileRewindDialog
          variant="editConflict"
          open={conflictOpen}
          onOpenChange={(open) => {
            setConflictOpen(open);
            // 规则 43/9：关闭冲突弹窗 = 本次提交被放弃——只收尾归属本弹窗的尝试，
            // 不清新尝试的暂存；漏清会让 pendingSubmit 一直挂着，发送键再也不可用。
            if (!open) {
              const attemptId = conflictSubmitAttemptRef.current;
              if (isCurrentSubmitAttempt(attemptId)) {
                activeSubmitAttemptRef.current = 0;
                conflictSubmitAttemptRef.current = 0;
                submitAttemptInFlightRef.current = false;
                setPendingFileRewind(null);
                setPendingSubmit(null);
              }
            }
          }}
          preview={conflictPreview}
          previewLoading={fileRewindPreviewLoading}
          applying={submitting}
          error={null}
          onApply={() => {}}
          allowOverwrite={
            pendingFileRewind?.variant === "conflict" ? pendingFileRewind.allowOverwrite : false
          }
          onConversationOnly={() => executeConflictSubmit("preserve")}
          onOverwrite={
            pendingFileRewind?.allowOverwrite
              ? () => executeConflictSubmit("rewind", "overwrite")
              : undefined
          }
        />
      </RowShell>
    );
  }

  return (
    <RowShell rowId={row.rowId} className="group/user-row flex flex-col items-end">
      {hasAttachmentArea ? (
        <div
          data-v4-user-input-attachments="true"
          data-testid={testId(TID_V4_ROW_ATTACHMENTS, String(row.rowId))}
          className="mb-2 flex max-w-xl flex-col items-end gap-2"
        >
          {hasMediaAttachments ? (
            <div
              data-v4-user-input-media-attachments="true"
              className="flex max-w-full flex-wrap justify-end gap-2"
            >
              <UserInputAttachmentList
                attachments={row.attachments}
                entityId={row.entityId}
                attachmentKind="media"
                directItems
                rowId={row.rowId}
                sessionId={context.sessionId ?? undefined}
                readAttachment={context.readAttachment}
                readAttachmentRange={context.readAttachmentRange}
              />
            </div>
          ) : null}
          {hasAttachmentPills ? (
            <div
              data-v4-user-input-attachment-pills="true"
              // 非媒体文件与上下文引用必须共享这一层，才能在换行时
              // 保持“文件→评论→网页→PPT→对话引用”的顺序和统一右对齐。
              className="flex max-w-full flex-wrap justify-end gap-2"
            >
              {hasFileAttachments ? (
                <UserInputAttachmentList
                  attachments={row.attachments}
                  entityId={row.entityId}
                  attachmentKind="file"
                  directItems
                  rowId={row.rowId}
                  sessionId={context.sessionId ?? undefined}
                  readAttachment={context.readAttachment}
                  readAttachmentRange={context.readAttachmentRange}
                />
              ) : null}
              <CodeCommentAttachmentChip comments={codeCommentContexts} contentAlign="end" />
              <WebElementContextAttachmentChip contexts={webElementContexts} contentAlign="end" />
              <PptxElementReferenceChip
                references={pptxElementReferences}
                contentAlign="end"
                onOpen={context.onOpenCodeViewer ? openPptxElementReference : undefined}
              />
              <ConversationSelectionReferenceChip
                references={conversationSelections}
                contentAlign="end"
              />
            </div>
          ) : null}
        </div>
      ) : null}
      {hasBubble ? (
        <>
          <div
            data-v4-user-input-bubble="true"
            className="flex max-w-full flex-col gap-2 rounded-xl rounded-tr-xs border border-border-contrast bg-surface px-4 py-3 text-ui-base text-foreground @min-[624px]/conversation:max-w-xl"
          >
            {hasVisibleText ? (
              <ConversationUserInputBody contentText={visibleText} rowId={row.rowId}>
                <ConversationUserInputContent
                  text={visibleText}
                  attachments={row.attachments}
                  contextAttachmentCount={countComposerPromptContexts(parsedPrompt)}
                  whitelist={mentionWhitelist}
                  commandKind={row.commandKind}
                />
              </ConversationUserInputBody>
            ) : null}
            {epilogue === undefined ? null : <ConversationUserInputEpilogue text={epilogue} />}
          </div>
        </>
      ) : null}
      {status ? (
        <div
          data-v4-user-input-status="true"
          className="mt-1 text-right text-ui-sm text-foreground-subtlest"
          aria-live="polite"
        >
          {status}
        </div>
      ) : null}
      {/* 手机远控没有 hover 也没有 Tab 键，group-hover 与 focus-within 两条显形路径
          都不成立，复制和编辑入口会永久停在 opacity-0。触屏端由 [@media(hover:none)]
          变体常驻，桌面端继续通过 hover/focus 降噪，两条规则并存。
          不加 mt-*：这一行常态 opacity-0 仍占 24px（变体常驻后填的就是这 24px，
          不产生位移），再叠一段上边距就是纯浪费，贴住气泡底边即可。 */}
      <MessageActions className="opacity-0 transition-opacity group-hover/user-row:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
        <CopyRowAction
          text={row.text}
          rowId={row.rowId}
          label={intl.formatMessage({ id: "chat.message.copy" })}
        />
        {onEdit && row.entityId ? (
          <MessageAction
            label={intl.formatMessage({ id: "chat.message.edit" })}
            tooltip={intl.formatMessage({ id: "chat.message.edit" })}
            data-testid={testId(TID_V4_EDIT, String(row.rowId))}
            onClick={handleOpenEdit}
          >
            <PencilIcon className="size-3.5" />
          </MessageAction>
        ) : null}
        {onWithdraw ? (
          <MessageAction
            label={intl.formatMessage({ id: "chat.message.turnSteer.withdraw" })}
            tooltip={intl.formatMessage({ id: "chat.message.turnSteer.withdraw" })}
            data-testid={`v4-withdraw-${row.rowId}`}
            disabled={withdrawDisabled}
            onClick={onWithdraw}
          >
            <Undo2Icon className="size-3.5" />
          </MessageAction>
        ) : null}
      </MessageActions>
    </RowShell>
  );
});

export const ConversationAssistantTextActions = memo(function ConversationAssistantTextActions({
  rowId,
  entityId,
  text,
  createdAt,
  hookInvocations,
  turnId,
  onFork,
  className,
}: {
  rowId: number;
  entityId?: string;
  text: string;
  createdAt: number;
  feedback?: AssistantMessageFeedback | null;
  hookInvocations?: readonly HookInvocationRow[];
  sessionId?: string | null;
  turnId?: string;
  onFork?: (target: ConversationRowTarget) => void;
  onRetry?: (target: ConversationRowTarget) => void;
  onFeedbackChange?: AssistantFeedbackHandler;
  className?: string;
}) {
  const { intl, locale } = useZCodeIntl();
  const copyLabel = intl.formatMessage({ id: "chat.message.copy" });
  const forkLabel = intl.formatMessage({ id: "chat.message.fork" });
  const timeLabel = formatMessageTimeLabel(createdAt, locale, intl);
  const resolveTooltip = (label: string): string | undefined => label;

  const handleFork = useCallback(() => {
    if (entityId) {
      runUserAction({
        input: {
          featureId: "conversation.history.branch",
          action: "fork",
          trigger: "button",
        },
        operation: () => onFork?.({ rowId, entityId }),
        completed: { resultSource: "optimistic_projection" },
        failureStage: "fork",
      });
    }
  }, [entityId, onFork, rowId]);
  return (
    <MessageActions className={cn(className)}>
      <CopyRowAction
        text={text}
        rowId={rowId}
        label={copyLabel}
        tooltip={resolveTooltip(copyLabel)}
      />
      <AssistantReadAloudAction rowId={rowId} text={text} />
      {onFork && entityId ? (
        <MessageAction
          aria-label={forkLabel}
          label={forkLabel}
          tooltip={resolveTooltip(forkLabel)}
          data-testid={testId(TID_V4_FORK, String(rowId))}
          onClick={handleFork}
        >
          <TrendingUpDownIcon className="size-3.5" />
        </MessageAction>
      ) : null}
      {turnId && hookInvocations ? (
        <ConversationHookDetailsAction rows={hookInvocations} turnId={turnId} />
      ) : null}
      {/* 旧 conversation surface 删除后，V4 动作栏漏掉了消息创建时间；
          时间是 row.createdAt 的只读派生展示，不新增 renderer 状态。 */}
      {timeLabel ? (
        <span className="select-none text-ui-sm text-foreground-subtlest">{timeLabel}</span>
      ) : null}
    </MessageActions>
  );
});

const AssistantTextRowView = memo(function AssistantTextRowView({
  row,
  context,
  onFork,
  onRetry,
  onFeedbackChange,
  hideActions,
  deferActions,
  copyText,
  previewCards,
  previewCardsAutoOpenKey,
  codeCommentCards,
  codeCommentProjectionEnabled,
}: {
  row: AssistantTextRow;
  context: ConversationRowRenderContext;
  onFork?: (target: ConversationRowTarget) => void;
  onRetry?: (target: ConversationRowTarget) => void;
  onFeedbackChange?: AssistantFeedbackHandler;
  hideActions?: boolean;
  deferActions?: boolean;
  copyText?: string;
  previewCards?: AssistantPreviewCard[];
  previewCardsAutoOpenKey?: string;
  codeCommentCards?: AssistantCodeCommentCard[];
  codeCommentProjectionEnabled?: boolean;
}) {
  const streaming = row.state === "streaming";
  const isOfficeMode = useIsOfficeMode();
  const codeCommentCardsEnabled = useAssistantCodeCommentFeatureEnabled();
  const projectsCodeComments = codeCommentCardsEnabled && codeCommentProjectionEnabled === true;
  const visibleText = useMemo(
    () =>
      projectsCodeComments
        ? projectAssistantCodeComments(row.text, { streaming }).visibleText
        : row.text,
    [projectsCodeComments, row.text, streaming],
  );
  const sectionReading = context.assistantSectionReading;
  const sectionReadingEligible =
    sectionReading?.enabled === true &&
    typeof sectionReading.turnId === "string" &&
    sectionReading.finalRowEligible === true &&
    sectionReading.finalRowId === row.rowId &&
    !streaming;
  const sectionDocument = useMemo(
    () => (sectionReadingEligible ? buildAssistantSectionDocument(visibleText) : undefined),
    [sectionReadingEligible, visibleText],
  );
  const presentationRef = useRef<HTMLDivElement>(null);
  const presentationRowKey = useMemo(
    () =>
      sectionReading?.turnId
        ? createAssistantSectionReadingRowKey({
            turnId: sectionReading.turnId,
            rowId: row.rowId,
            entityId: row.entityId,
          })
        : undefined,
    [row.entityId, row.rowId, sectionReading?.turnId],
  );
  useLayoutEffect(() => {
    if (
      sectionReading?.enabled !== true ||
      sectionReading.turnRunning !== true ||
      !sectionReading.scopeKey ||
      !presentationRowKey
    ) {
      return;
    }
    const node = presentationRef.current;
    const root = sectionReading.getScrollRoot?.();
    if (!node || !root) return;

    const recordVisiblePresentation = () => {
      const rowElement = node.closest<HTMLElement>("[data-row-id]");
      if (
        !rowElement ||
        !root.contains(rowElement) ||
        isHiddenTimelineTurnNode(rowElement) ||
        findMountedTimelineRowElement(root, row.rowId) !== rowElement ||
        window.getComputedStyle(node).visibility === "hidden"
      ) {
        return false;
      }
      const viewport = root.getBoundingClientRect();
      const body = node.getBoundingClientRect();
      if (
        body.bottom <= viewport.top ||
        body.top >= viewport.bottom ||
        body.right <= viewport.left ||
        body.left >= viewport.right
      ) {
        return false;
      }
      markAssistantSectionRowPresented(sectionReading.scopeKey, presentationRowKey);
      return true;
    };

    // 同步核对首帧，避免短回答在 IntersectionObserver 回调前就完成而误判为后台首次呈现。
    if (recordVisiblePresentation() || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting && entry.intersectionRect.height > 0)) {
          recordVisiblePresentation();
        }
      },
      { root, threshold: 0 },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [
    presentationRowKey,
    row.rowId,
    sectionReading?.enabled,
    sectionReading?.getScrollRoot,
    sectionReading?.scopeKey,
    sectionReading?.turnRunning,
  ]);
  const visiblePreviewCards = previewCards && previewCards.length > 0 ? previewCards : null;
  return (
    <RowShell rowId={row.rowId} className="group/assistant-row">
      {/* assistant 文本走 streamdown（MessageResponse），
          markdown/代码块正式渲染；streaming 模式对未闭合 markdown 容错。 */}
      {/* MessageResponse 只消费自身声明的 props，不会把 data-* 透传到真实 DOM，
          导致 assistant 正文虽然在 JSX 上标了 selectable，框选逻辑却永远找不到该区域。
          selectable 语义必须放在稳定的 DOM 包装层上，完成态和 streaming 共用同一路径。 */}
      <div ref={presentationRef} className="w-full text-ui-base">
        {sectionReading?.enabled === true && sectionReading.turnId ? (
          <AssistantSectionReading
            rowId={row.rowId}
            entityId={row.entityId}
            turnId={sectionReading.turnId}
            scopeKey={sectionReading.scopeKey}
            document={sectionDocument}
            markdown={visibleText}
            streaming={streaming}
            turnRunning={sectionReading.turnRunning === true}
            getScrollRoot={sectionReading.getScrollRoot}
            preserveReadingPosition={sectionReading.preserveReadingPosition}
            renderMarkdown={(markdown, isStreaming) => (
              <MessageResponse
                renderZCodeFileCitations
                renderZCodeSessionCitations
                sessionCitationExistingSessionIds={context.knownSessionIds}
                streaming={isStreaming}
                workspacePath={context.workspacePath}
                workspaceIdentity={context.workspaceIdentity}
                workspaceRemoteSessionId={context.workspaceRemoteSessionId}
                theme={context.theme}
                codePreviewSettings={context.codePreviewSettings}
                forceCodeWrap={isOfficeMode}
                onOpenCodeViewer={context.onOpenCodeViewer}
                onOpenFileLink={context.onOpenFileLink}
                onOpenSessionCitation={context.onOpenSessionCitation}
                onOpenExternalUrl={context.onOpenBrowserUrl}
                sessionId={context.sessionId ?? undefined}
                readAttachment={context.readAttachment}
              >
                {markdown}
              </MessageResponse>
            )}
          />
        ) : (
          <div data-conversation-selectable="true">
            <MessageResponse
              renderZCodeFileCitations
              renderZCodeSessionCitations
              sessionCitationExistingSessionIds={context.knownSessionIds}
              streaming={streaming}
              workspacePath={context.workspacePath}
              workspaceIdentity={context.workspaceIdentity}
              workspaceRemoteSessionId={context.workspaceRemoteSessionId}
              theme={context.theme}
              codePreviewSettings={context.codePreviewSettings}
              forceCodeWrap={isOfficeMode}
              onOpenCodeViewer={context.onOpenCodeViewer}
              onOpenFileLink={context.onOpenFileLink}
              onOpenSessionCitation={context.onOpenSessionCitation}
              onOpenExternalUrl={context.onOpenBrowserUrl}
              sessionId={context.sessionId ?? undefined}
              readAttachment={context.readAttachment}
            >
              {visibleText}
            </MessageResponse>
          </div>
        )}
      </div>
      {codeCommentCardsEnabled && codeCommentCards && codeCommentCards.length > 0 ? (
        <div className="mt-3">
          <AssistantCodeCommentCards
            cards={codeCommentCards}
            workspacePath={context.workspacePath}
            workspaceIdentity={context.workspaceIdentity}
            workspaceRemoteSessionId={context.workspaceRemoteSessionId}
            onOpenCodeViewer={context.onOpenCodeViewer}
          />
        </div>
      ) : null}
      {visiblePreviewCards ? (
        <div className="mt-3">
          <AssistantPreviewCards
            cards={visiblePreviewCards}
            workspacePath={context.workspacePath}
            workspaceIdentity={context.workspaceIdentity}
            workspaceRemoteSessionId={context.workspaceRemoteSessionId}
            onOpenBrowserUrl={context.onOpenBrowserUrl}
            onOpenCodeViewer={context.onOpenCodeViewer}
            onOpenFileLink={context.onOpenFileLink}
            autoOpenPptxKey={previewCardsAutoOpenKey}
            onAutoOpenPptx={context.onAutoOpenAssistantPptx}
          />
        </div>
      ) : null}
      {/* 完成态动作行悬停显现（对齐旧 MessageActions）：复制 + fork（图标 ghost）。
          一轮对用户是一个回复：action 只在轮尾段（hideActions 由 TurnGroup 裁决），
          复制内容 = 整轮全部 text 段合并（copyText 覆盖）。
          [@media(hover:none)] 与轮级 turnTailActionsClassName 同源：触屏端常驻，
          否则本路径与轮组路径的显隐行为会漂。 */}
      {row.state === "complete" && !hideActions && !deferActions ? (
        <ConversationAssistantTextActions
          rowId={row.rowId}
          entityId={row.entityId}
          text={copyText ?? row.text}
          createdAt={row.createdAt}
          feedback={readAssistantFeedback(row)}
          sessionId={context.sessionId}
          onFork={onFork}
          onRetry={onRetry}
          onFeedbackChange={onFeedbackChange}
          className="opacity-0 transition-opacity group-hover/assistant-row:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100"
        />
      ) : null}
    </RowShell>
  );
});

const ReasoningRowView = memo(function ReasoningRowView({
  row,
  contentVariant,
}: {
  row: ReasoningRow;
  contentVariant?: "default" | "nested";
}) {
  const streaming = row.state === "streaming";
  // 外观对齐旧 ThoughtBlock（旧版 chatMessageParts）：ai-elements Reasoning
  // 折叠组件。交互调整原因：流式 reasoning 默认展开会持续挤压工具和正文空间；
  // 现在 streaming/complete 都默认收起，只保留运行态文案，用户可手动展开。
  // autoCollapseKey 仍保证状态边界不会覆盖已经发生过的用户交互。
  // 普通空 reasoning（包括签名/密文块）继续隐藏；只有显式阶段标记的行允许展示标题态。
  if (row.text.length === 0 && row.responsesThinkingPhase !== true) {
    return null;
  }
  return (
    <RowShell rowId={row.rowId}>
      <Reasoning
        className="w-full"
        isStreaming={streaming}
        autoCollapseKey={streaming ? null : row.state}
        // 思考中的秒数以行的 createdAt 为起点现算，与闭合时投影写入的 durationMs 同量；
        // 起点来自行数据，组件重建（切会话、列表回收）不会让数字归零。
        startedAt={row.createdAt}
        // 直接传毫秒：毫秒 → 秒的换算只在 Reasoning 内部的 reasoningDurationSeconds 做一次。
        durationMs={row.durationMs}
        canExpand={row.text.length > 0}
        interrupted={row.state === "interrupted"}
      >
        {/* 附件重构合并时误丢了 streamingText 接线，导致摘要组件仍在但永远收到空文本。 */}
        <ReasoningTrigger streamingText={row.text} />
        <div data-conversation-selectable="true">
          <ReasoningContent variant={contentVariant}>{row.text}</ReasoningContent>
        </div>
      </Reasoning>
    </RowShell>
  );
});

const TurnHeaderRowView = memo(function TurnHeaderRowView({ row }: { row: TurnHeaderRow }) {
  return (
    <RowShell
      rowId={row.rowId}
      className="border-b border-[var(--color-border)] py-1 text-ui-sm text-[var(--color-foreground-subtle)]"
    >
      turn · {row.origin} · {row.state}
    </RowShell>
  );
});

/** 分隔线图标（对齐旧版 synthetic-timeline dividers：size-3.5 subtle）。 */
const MARKER_ARCHIVE_ICON = (
  <ArchiveIcon
    aria-hidden="true"
    className="size-3.5 shrink-0 text-[var(--color-foreground-subtle)]"
  />
);
const MARKER_FORK_ICON = (
  <GitBranchIcon
    aria-hidden="true"
    className="size-3.5 shrink-0 text-[var(--color-foreground-subtle)]"
  />
);
const MARKER_GOAL_ICON = (
  <GoalIcon
    aria-hidden="true"
    className="size-3.5 shrink-0 text-[var(--color-foreground-subtle)]"
  />
);
const MARKER_MODEL_ICON = (
  <ArrowRightLeftIcon
    aria-hidden="true"
    className="size-3.5 shrink-0 text-[var(--color-foreground-subtle)]"
  />
);
const MARKER_PLAN_ICON = (
  <NotepadTextIcon
    aria-hidden="true"
    className="size-3.5 shrink-0 text-[var(--color-foreground-subtle)]"
  />
);

// 校验器自身故障只对已知固定原因给出本地化说明；未知供应商异常可能携带响应正文、
// 地址或凭据，统一收敛为通用文案，不把原始异常渲染进会话。
const GOAL_VERIFICATION_FAILURE_DETAILS: ReadonlyArray<readonly [needle: string, id: string]> = [
  [
    "The completion verifier did not return a valid result with a reason.",
    "chat.goalVerification.failureDetailNoValidResult",
  ],
  [
    "The completion verifier attempted to call tools instead of returning a result.",
    "chat.goalVerification.failureDetailToolCall",
  ],
];

/**
 * 系统标记分隔线壳：两侧细横线 + 居中「图标 + 文案」pill，视觉对齐旧版
 * ChatMessage synthetic-timeline dividers（fork / compaction / goal 同款）。
 * running（压缩/校验进行中）隐藏图标、文案走 animated-gradient-text 流光（同旧版）。
 */
function MarkerDividerRow({
  rowId,
  markerType,
  markerStatus,
  markerOrigin,
  markerSourceCommandId,
  icon,
  label,
  detail,
  running = false,
  onClick,
}: {
  rowId: number;
  /** enterPlanMode 是 UI 派生摘要，不是协议 timelineMarker；两者共用本组件呈现。 */
  markerType: TimelineMarkerRow["marker"]["type"] | "enterPlanMode";
  markerStatus: string;
  markerOrigin?: string;
  markerSourceCommandId?: string;
  icon: React.ReactNode;
  label: React.ReactNode;
  /** 行内可见的第二行说明（校验失败原因）；窄屏随容器换行。 */
  detail?: React.ReactNode;
  running?: boolean;
  /** 传入即整行可点（fork→跳父会话）；不传为静态分隔线。 */
  onClick?: () => void;
}) {
  const clickable = Boolean(onClick);
  const rowClassName =
    // 水平边距归轮 <section>（px-4 @md:px-6），分隔线顶满容器宽度，不再自加 px-4。
    // 见 docs/specs/conversation-timeline-marker-divider-padding.md。
    "flex w-full items-center gap-3 py-2 text-ui-base text-[var(--color-foreground-subtle)]";
  const labelContent = (
    <>
      {running ? null : icon}
      <span
        className={`min-w-0 break-words${running ? " animated-gradient-text font-medium" : ""}${clickable ? " underline-offset-4 group-hover/marker:underline" : ""}`}
      >
        {label}
      </span>
    </>
  );
  const inner = (
    <>
      <div aria-hidden="true" className="h-px min-w-8 flex-1 bg-border/50" />
      {detail ? (
        <span className="inline-flex min-w-0 shrink flex-col items-center justify-center gap-1 text-center leading-5">
          <span className="inline-flex min-w-0 items-center justify-center gap-1.5">
            {labelContent}
          </span>
          <span className="max-w-md break-words text-ui-sm text-[var(--color-foreground-subtlest)]">
            {detail}
          </span>
        </span>
      ) : (
        <span className="inline-flex min-w-0 shrink items-center justify-center gap-1.5 text-center leading-5">
          {labelContent}
        </span>
      )}
      <div aria-hidden="true" className="h-px min-w-8 flex-1 bg-border/50" />
    </>
  );
  if (onClick) {
    // 整行 <button>（对齐旧版 fork divider）：hover 变亮 + 文案下划线示意可点。
    return (
      <button
        type="button"
        data-row-id={rowId}
        data-row-kind="timelineMarker"
        data-marker-type={markerType}
        data-status={markerStatus}
        data-origin={markerOrigin}
        data-source-command-id={markerSourceCommandId}
        data-testid={testId(TID_V4_ROW, String(rowId))}
        onClick={onClick}
        className={`group/marker ${rowClassName} text-left transition-colors hover:text-[var(--color-foreground)]`}
      >
        {inner}
      </button>
    );
  }
  return (
    <div
      data-row-id={rowId}
      data-row-kind="timelineMarker"
      data-marker-type={markerType}
      data-status={markerStatus}
      data-origin={markerOrigin}
      data-source-command-id={markerSourceCommandId}
      data-testid={testId(TID_V4_ROW, String(rowId))}
      className={rowClassName}
    >
      {inner}
    </div>
  );
}

/**
 * 成功后行仍保留 toolCall 协议身份；通用工具卡可展开，不能承载成功状态摘要，
 * 因此复用不可展开的分隔线。
 */
const EnterPlanModeSummaryRow = memo(function EnterPlanModeSummaryRow({
  row,
}: {
  row: ToolCallRow;
}) {
  const { intl } = useZCodeIntl();
  return (
    <MarkerDividerRow
      rowId={row.rowId}
      markerType="enterPlanMode"
      markerStatus="success"
      icon={MARKER_PLAN_ICON}
      label={intl.formatMessage({ id: "chat.toolCall.enterPlanMode.entered" })}
    />
  );
});

/**
 * timelineMarker 行渲染：系统边界使用分隔线；replyWithdrawn 仅显示一行弱提示。
 * modelChange 可见化 = 裁决（切换后实际发送出去的轮才落分隔，含
 * model-only 续跑轮）；goalSet/forkCreated 已在投影层停产（隐形行清零），
 * retryNotice·checkpointRestored 无 UI，default 分支兜底不渲染。
 */
const TimelineMarkerRowView = memo(function TimelineMarkerRowView({
  row,
  context,
}: {
  row: TimelineMarkerRow;
  context: ConversationRowRenderContext;
}) {
  const { intl } = useZCodeIntl();
  const isOfficeMode = useIsOfficeMode();
  const marker = row.marker;
  const modelSelectionView = context.modelSelectionView ?? null;
  const view = useMemo((): {
    icon: React.ReactNode;
    label: React.ReactNode;
    detail?: React.ReactNode;
    running: boolean;
  } | null => {
    switch (marker.type) {
      case "compact": {
        const running = marker.status === "running";
        const automaticOptimization = isOfficeMode && marker.origin === "auto";
        const scope = automaticOptimization ? "chat.contextOptimization" : "chat.contextCompaction";
        const statusMessage =
          marker.status === "running"
            ? "started"
            : marker.status === "noop"
              ? "skipped"
              : marker.status === "cancelled"
                ? "interrupted"
                : marker.status === "failed"
                  ? "failed"
                  : marker.origin === "auto" && !automaticOptimization
                    ? "completedAuto"
                    : "completed";
        return {
          icon: MARKER_ARCHIVE_ICON,
          label: intl.formatMessage({ id: `${scope}.${statusMessage}` }),
          running,
        };
      }
      case "forkNotice":
        return {
          icon: MARKER_FORK_ICON,
          label: intl.formatMessage({ id: "chat.message.fork.derivedFrom" }),
          running: false,
        };
      case "modelChange": {
        let fromLabel = marker.fromModel;
        let toLabel = marker.toModel;
        // 同名模型换供应商时，只显示模型名会让实际切换看起来没有发生。
        if (
          marker.fromProvider &&
          marker.fromProvider !== marker.toProvider &&
          fromLabel === toLabel
        ) {
          const fromProvider = resolveProviderLabel(marker.fromProvider, modelSelectionView);
          const toProvider = resolveProviderLabel(marker.toProvider, modelSelectionView);
          const sameProviderLabel = fromProvider === toProvider;
          fromLabel = `${sameProviderLabel ? marker.fromProvider : fromProvider}/${fromLabel}`;
          toLabel = `${sameProviderLabel ? marker.toProvider : toProvider}/${toLabel}`;
        }
        const to = formatModelChangeThoughtLabel({
          modelLabel: toLabel,
          thought: marker.toThought,
          intl,
        });
        if (marker.fromProvider === undefined || marker.fromModel === undefined) {
          return {
            // source-less 表示首次使用的模型事实，不是模型切换，因此不显示切换箭头。
            icon: null,
            label: intl.formatMessage({ id: "chat.modelChange.using" }, { model: to }),
            running: false,
          };
        }
        return {
          icon: MARKER_MODEL_ICON,
          label: intl.formatMessage(
            { id: "chat.modelChange.switched" },
            {
              from: fromLabel ?? marker.fromModel,
              to,
            },
          ),
          running: false,
        };
      }
      case "goalVerify": {
        const running = marker.outcome === "running";
        // 投影把用户中断编码为 failed + detail="cancelled"，它不是校验故障。
        const cancelled = marker.outcome === "failed" && marker.detail === "cancelled";
        // 未通过结论按 Core 的实际续跑事实分三支：有下一步→任务继续；确认无下一步→
        // 未自动继续；旧主机帧缺字段→中性文案，不替 Core 猜。
        const statusId =
          marker.outcome === "running"
            ? "chat.goalVerification.checking"
            : marker.outcome === "pass"
              ? "chat.goalVerification.complete"
              : cancelled
                ? "chat.goalVerification.cancelled"
                : marker.outcome === "failed"
                  ? "chat.goalVerification.failed"
                  : marker.hasNextAction === true
                    ? "chat.goalVerification.incomplete"
                    : marker.hasNextAction === false
                      ? "chat.goalVerification.incompleteStopped"
                      : "chat.goalVerification.incompleteUnknown";
        const failureDetailId =
          marker.outcome === "failed" && !cancelled
            ? (GOAL_VERIFICATION_FAILURE_DETAILS.find(([needle]) =>
                marker.detail?.includes(needle),
              )?.[1] ?? "chat.goalVerification.failureDetailGeneric")
            : undefined;
        return {
          icon: MARKER_GOAL_ICON,
          running,
          // innerText 形如「第 1 次迭代 · 目标校验中」，对齐 goal-timeline 待命 e2e 断言。
          label: (
            <>
              <span>
                {intl.formatMessage(
                  { id: "chat.summaryPanel.goalIterationValue" },
                  { count: String(marker.iteration) },
                )}
              </span>
              <span aria-hidden="true"> · </span>
              {intl.formatMessage({ id: statusId })}
            </>
          ),
          ...(failureDetailId ? { detail: intl.formatMessage({ id: failureDetailId }) } : {}),
        };
      }
      case "replyWithdrawn":
        return {
          icon: null,
          label: intl.formatMessage({ id: "chat.replyWithdrawn" }),
          running: false,
        };
      default:
        return null;
    }
  }, [intl, isOfficeMode, marker, modelSelectionView]);

  // fork 跳父会话（Tier 1）：仅 forkNotice 且宿主提供 onNavigateToRow 时可点，
  // 切到 marker.parentSessionId（rowId 预留 Tier 2 精确滚动，当前恒 0 占位）。
  const onNavigate = context.onNavigateToRow;
  const handleClick = useMemo(() => {
    if (marker.type !== "forkNotice" || !onNavigate) {
      return undefined;
    }
    return () => onNavigate(marker.parentSessionId, marker.parentRowId);
  }, [marker, onNavigate]);

  if (!view) {
    return null;
  }
  if (marker.type === "replyWithdrawn") {
    return (
      <div
        data-row-id={row.rowId}
        data-row-kind="timelineMarker"
        data-marker-type={marker.type}
        data-testid={testId(TID_V4_ROW, String(row.rowId))}
        className="w-full py-1 text-ui-xs text-[var(--color-foreground-subtlest)]"
      >
        {view.label}
      </div>
    );
  }
  return (
    <MarkerDividerRow
      rowId={row.rowId}
      markerType={marker.type}
      markerStatus={
        marker.type === "compact"
          ? marker.status
          : marker.type === "goalVerify"
            ? marker.outcome
            : marker.type === "forkNotice"
              ? "created"
              : "applied"
      }
      markerOrigin={marker.type === "compact" ? marker.origin : undefined}
      markerSourceCommandId={row.sourceCommandId}
      icon={view.icon}
      label={view.label}
      detail={view.detail}
      running={view.running}
      onClick={handleClick}
    />
  );
});

const ToolCallRowView = memo(function ToolCallRowView({
  row,
  context,
}: {
  row: ToolCallRow;
  context: ConversationRowRenderContext;
}) {
  // toolCall 行回接 ToolCallBlocks（execute/read/edit/... renderer 按
  // tool identity 分流）。适配 memo 按 row 引用：row.delta/upserted 换新对象才重建。
  const { intl } = useZCodeIntl();
  const toolCallNode = useMemo(() => toolCallRowToLegacyNode(row), [row]);
  // workflow run 详情入口的门控：run 身份走 workflowRuns 投影（schema 里 toolCallId 就是
  // 「工具卡 → 详情页的关联键」），不从工具输出里读——v4 行的 output 只剩一句散文。
  // 命中的摘要同时决定卡片形态：有 run 就是紧凑可点卡，没有就是可展开卡。
  const workflowRun =
    context.workflowRunByToolCallId?.get(row.toolCallId) ??
    // ResumeWorkflowRun 行按 runId 联接：display 载荷带 runId（≡ backgroundTaskId），而投影
    // 的 run.toolCallId 跨 resume 沿用原始 CreateWorkflow 行——resume 行按 toolCallId 永远
    // 查不到。命中后 onOpenWorkflowRun 的收窄走同一条路径，tab 身份 runId 键、幂等。
    (row.display?.kind === "resume_workflow_run"
      ? context.workflowRunByRunId?.get(row.display.runId)
      : undefined);
  // SendMessage 行只有目标身份、当前会话与宿主回调齐备时才可下钻；
  // 工具调用状态不参与判定（它表示收件人这一轮回复结束，不是消息已投递）。
  const sendMessageTarget = useMemo(() => {
    if (normalizeZCodeToolName(row.toolName) !== "RelayToSubagent") return undefined;
    const input = toolCallNode.toolCall.input;
    if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
    const to = (input as Record<string, unknown>).to;
    return typeof to === "string" && to.trim().length > 0 ? to.trim() : undefined;
  }, [toolCallNode, row.toolName]);
  const sendMessageSession = sendMessageTarget
    ? context.agentSessionByIdentity?.get(sendMessageTarget)
    : undefined;
  const sendMessageTitle = useMemo(
    () =>
      sendMessageTarget
        ? resolveSendMessageTargetTitle(
            sendMessageTarget,
            context.agentTitleByIdentity?.get(sendMessageTarget),
            intl.formatMessage({ id: "chat.toolCall.sendMessage.targetFallback" }),
          )
        : undefined,
    [context.agentTitleByIdentity, intl, sendMessageTarget],
  );
  const handleOpenSendMessageTarget = useCallback(() => {
    const onOpenSubagentSession = context.onOpenSubagentSession;
    const parentSessionId = context.sessionId;
    if (!sendMessageSession || !parentSessionId || !onOpenSubagentSession || !sendMessageTitle) {
      return;
    }
    runUserAction({
      input: {
        featureId: "conversation.subagent",
        action: "open_side_pane",
        trigger: "button",
      },
      operation: () =>
        onOpenSubagentSession({
          rootSessionId: context.rootSessionId ?? parentSessionId,
          parentSessionId,
          childSessionId: sendMessageSession.childSessionId,
          subagentType: sendMessageSession.subagentType,
          title: sendMessageTitle,
        }),
      completed: { resultSource: "local_commit" },
      failureStage: "subagent_open",
    });
  }, [
    context.onOpenSubagentSession,
    context.rootSessionId,
    context.sessionId,
    sendMessageSession,
    sendMessageTitle,
  ]);
  const sendMessageSummaryAction = useMemo(
    () =>
      sendMessageTarget && sendMessageSession && context.sessionId && context.onOpenSubagentSession
        ? {
            onActivate: handleOpenSendMessageTarget,
            testId: testId(TID_V4_SEND_MESSAGE_OPEN_SIDE_PANE, sendMessageSession.childSessionId),
          }
        : undefined,
    [
      context.onOpenSubagentSession,
      context.sessionId,
      handleOpenSendMessageTarget,
      sendMessageSession,
      sendMessageTarget,
    ],
  );
  // 原因：已启动的工具卡与轮尾摘要重复画同一条实时进度；上方改为普通摘要入口。
  // 只替换成功关联的发起行，编译诊断及 Resume 等其他工具仍走原有渲染。
  if (
    workflowRun &&
    context.workflowRunByToolCallId?.has(row.toolCallId) &&
    row.status !== "error"
  ) {
    const workflowName = readWorkflowName(row.input);
    const sessionId = context.sessionId;
    return (
      <RowShell rowId={row.rowId} className="py-0">
        <WorkflowToolSummary
          toolCallId={row.toolCallId}
          summary={workflowRun}
          amend={isAmendWorkflowToolCall(row)}
          onOpen={
            context.onOpenWorkflowRun && sessionId
              ? () =>
                  context.onOpenWorkflowRun?.({
                    parentSessionId: sessionId,
                    toolCallId: resolveWorkflowRunOpenToolCallId(row.toolCallId, workflowRun),
                    runId: workflowRun.runId,
                    ...(workflowName === undefined ? {} : { workflowName }),
                  })
              : undefined
          }
        />
      </RowShell>
    );
  }
  // 工具行去掉纵向内边距（对齐旧版无 per-tool padding）；连续工具间距由
  // ConversationAssistantWorkItems 的 gap-4 组容器统一给。
  return (
    <RowShell rowId={row.rowId} className="py-0">
      <div data-conversation-selectable="true">
        <ToolCallBlock
          toolCallNode={toolCallNode}
          workspacePath={context.workspacePath}
          theme={context.theme}
          codePreviewSettings={context.codePreviewSettings}
          onOpenCodeViewer={context.onOpenCodeViewer}
          onOpenFileLink={context.onOpenFileLink}
          onOpenBrowserUrl={context.onOpenBrowserUrl}
          onOpenAutomationsMain={context.onOpenAutomationsMain}
          agentSummaryAction={sendMessageSummaryAction}
          agentTitleByIdentity={context.agentTitleByIdentity}
          skillDisplayNameByRef={context.skillDisplayNameByRef}
          workTitleByIdentity={context.workTitleByIdentity}
          onOpenPlanDetail={
            context.onOpenPlanDetail && context.sessionId
              ? (request) =>
                  context.onOpenPlanDetail?.({
                    ...request,
                    parentSessionId: context.sessionId!,
                  })
              : undefined
          }
          onOpenPlanDirectory={context.onOpenPlanDirectory}
          onOpenBackgroundBash={
            context.onOpenBackgroundBash && context.sessionId
              ? (request) =>
                  context.onOpenBackgroundBash?.({
                    ...request,
                    sessionId: context.sessionId!,
                    rootSessionId: context.rootSessionId ?? context.sessionId!,
                    workspacePath: context.workspacePath,
                    ...(context.workspaceIdentity
                      ? { workspaceIdentity: context.workspaceIdentity }
                      : {}),
                    ...(context.workspaceRemoteSessionId
                      ? { remoteSessionId: context.workspaceRemoteSessionId }
                      : {}),
                  })
              : undefined
          }
          onExecutePlan={context.onExecutePlan}
          planExecutionBusy={context.planExecutionBusy}
          onOpenWorkflowRun={
            context.onOpenWorkflowRun && context.sessionId && workflowRun
              ? (request) =>
                  context.onOpenWorkflowRun?.({
                    ...request,
                    parentSessionId: context.sessionId!,
                    // 打开请求的关联键是发起行（CreateWorkflow）id，不是点中行的 id——
                    // resume 行点开时两者不同，详情页拿它找 causalityGraph/脚本。
                    toolCallId: resolveWorkflowRunOpenToolCallId(row.toolCallId, workflowRun),
                    runId: workflowRun.runId,
                  })
              : undefined
          }
          onOpenWorkflowActor={
            context.onOpenWorkflowActor && context.sessionId && workflowRun
              ? (request) =>
                  context.onOpenWorkflowActor?.({
                    ...request,
                    parentSessionId: context.sessionId!,
                  })
              : undefined
          }
          // 脚本药丸 → 脚本 transcript：关联键同 onOpenWorkflowRun（发起行 id + runId）。
          onOpenWorkflowWorkspace={
            context.onOpenWorkflowWorkspace && context.sessionId && workflowRun
              ? (request) =>
                  context.onOpenWorkflowWorkspace?.({
                    ...request,
                    parentSessionId: context.sessionId!,
                    toolCallId: resolveWorkflowRunOpenToolCallId(row.toolCallId, workflowRun),
                    runId: workflowRun.runId,
                  })
              : undefined
          }
          onResumeWorkflowRun={
            context.onResumeWorkflowRun && workflowRun?.resumable
              ? (request) => context.onResumeWorkflowRun?.(workflowRun.runId, request.workflowName)
              : undefined
          }
          // 产物药丸 → 产物 tab：与通知行的 chips 同一条打开路径（不带版本号，打开即最新版）。
          onOpenWorkflowArtifact={
            context.onOpenWorkflowArtifact && context.sessionId && workflowRun
              ? (artifactId) => {
                  // 活投影的产物摘要带最新版的 `contentType`（宿主据它把 html 产物直接开成
                  // 浏览器 tab）；`sourcePath` 那份摘要刻意不带，缺席时宿主自己查 journal。
                  const artifact = workflowRun.run?.artifacts?.find(
                    (candidate) => candidate.id === artifactId,
                  );
                  context.onOpenWorkflowArtifact?.({
                    parentSessionId: context.sessionId!,
                    runId: workflowRun.runId,
                    artifactId,
                    ...(artifact?.title === undefined ? {} : { title: artifact.title }),
                    ...(artifact?.contentType === undefined
                      ? {}
                      : { contentType: artifact.contentType }),
                  });
                }
              : undefined
          }
          workflowRun={workflowRun}
          workflowDraft={context.workflowDraftByToolCallId?.get(row.toolCallId)}
        />
      </div>
    </RowShell>
  );
});

const SubagentRowView = memo(function SubagentRowView({
  row,
  context,
}: {
  row: SubagentRow;
  context: ConversationRowRenderContext;
}) {
  const { intl } = useZCodeIntl();
  // 未配对记录仍承载运行状态，不能按重复行隐藏。
  const identity = row.entityId?.trim();
  const indexedTitle = identity ? context.agentTitleByIdentity?.get(identity) : undefined;
  const typeLabel = resolveBuiltInSubagentChatTypeLabel(row.subagentType, (messageId, fallback) =>
    formatAgentMessage(intl, messageId, fallback),
  );
  const primaryTitle =
    [indexedTitle, row.summaryText, typeLabel].find(isSafeVisibleToolTitle)?.trim() ??
    formatAgentMessage(intl, "chat.toolCall.agent.fallback", "SubAgent");
  // 主标题已经退到类型显示名时不再重复同一个词做类型副标题。
  const typeLabelText =
    isSafeVisibleToolTitle(typeLabel) && typeLabel.trim() !== primaryTitle
      ? typeLabel.trim()
      : undefined;
  const kindLabel = formatAgentMessage(intl, "chat.toolCall.agent.fallback", "SubAgent");
  const statusLabel = intl.formatMessage({ id: `subagentDirectory.status.${row.status}` });
  const isRunning = row.status === "running";
  const summaryAction = useMemo(
    () =>
      buildSubagentSummaryAction({
        ariaLabel: formatAgentMessage(
          intl,
          "chat.toolCall.agent.openInSidePane",
          "Open on the right",
        ),
        childSessionId: row.childSessionId,
        context,
        subagentType: row.subagentType,
        title: primaryTitle,
      }),
    [context, intl, primaryTitle, row.childSessionId, row.subagentType],
  );
  const primaryText = useMemo(
    () => <span className="min-w-0 truncate">{primaryTitle}</span>,
    [primaryTitle],
  );
  // 类型名与 Agent 卡同款着色，内置名走 i18n，第三方身份原样显示。
  const kindDetail = useMemo(
    () =>
      typeLabelText ? (
        <span
          className={cn(
            "inline-flex max-w-36 items-center truncate font-mono text-ui-base font-medium leading-[1.5]",
            SUBAGENT_TEXT_COLOR_CLASS[resolveSubagentColorFromName(row.subagentType)],
          )}
          title={typeLabelText}
        >
          {typeLabelText}
        </span>
      ) : undefined,
    [row.subagentType, typeLabelText],
  );

  return (
    <RowShell rowId={row.rowId}>
      {/* 不新挂 data-conversation-selectable：裸兜底行此前不可参与划选，本改动只管标题与下钻。 */}
      <ToolLayout
        toolId={`subagent:${row.rowId}`}
        icon={<BotIcon className="size-4 shrink-0 text-foreground-subtle" />}
        canToggle={false}
        forceOpen={false}
        summaryAction={summaryAction}
        kindLabel={kindLabel}
        kindDetail={kindDetail}
        primaryText={primaryText}
        statusLabel={statusLabel}
        showStatusLabel
        showFailureStatus={row.status === "failed"}
        isRunning={isRunning}
        title={primaryTitle}
      />
    </RowShell>
  );
});

/**
 * v4 row 渲染分发。memo：虚拟列表逐行渲染，父投影变化时只有 props 真正变化的行才重渲染
 * （前提是 onFork/onRetry/onEdit 为稳定引用 + context 引用稳定，见 SessionPane 的
 * useCallback/useMemo）。
 */
function ConversationRowViewImpl({
  row,
  context,
  onFork,
  onRetry,
  onFeedbackChange,
  onEdit,
  onWithdraw,
  withdrawDisabled,
  hideAssistantActions,
  deferAssistantActions,
  assistantCopyText,
  assistantPreviewCards,
  assistantPreviewCardsAutoOpenKey,
  assistantCodeCommentCards,
  assistantCodeCommentProjectionEnabled,
  reasoningContentVariant,
  userInputStatus,
}: ConversationRowViewProps) {
  // 行级弱化预览（规则 13）：编辑卡打开时，rowId 在其后的所有行（含编辑轮自身的回复行）
  // 统一降透明并禁交互，作为「将删除 N 轮」的可视化。收口在分发层这一处，替代此前
  // Timeline 的轮级弱化（轮级盖不住编辑轮内部行，两层叠加还会把后续轮压到 0.16）。
  const editDimmed = typeof context.editingRowId === "number" && row.rowId > context.editingRowId;
  return (
    <div
      data-edit-dimmed={editDimmed || undefined}
      className={cn(
        editDimmed && "pointer-events-none select-none opacity-40 transition-opacity duration-150",
      )}
    >
      <RowViewSwitch
        row={row}
        context={context}
        onFork={onFork}
        onRetry={onRetry}
        onFeedbackChange={onFeedbackChange}
        onEdit={onEdit}
        onWithdraw={onWithdraw}
        withdrawDisabled={withdrawDisabled}
        hideAssistantActions={hideAssistantActions}
        deferAssistantActions={deferAssistantActions}
        assistantCopyText={assistantCopyText}
        assistantPreviewCards={assistantPreviewCards}
        assistantPreviewCardsAutoOpenKey={assistantPreviewCardsAutoOpenKey}
        assistantCodeCommentCards={assistantCodeCommentCards}
        assistantCodeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
        reasoningContentVariant={reasoningContentVariant}
        userInputStatus={userInputStatus}
      />
    </div>
  );
}

function RowViewSwitch({
  row,
  context,
  onFork,
  onRetry,
  onFeedbackChange,
  onEdit,
  onWithdraw,
  withdrawDisabled,
  hideAssistantActions,
  deferAssistantActions,
  assistantCopyText,
  assistantPreviewCards,
  assistantPreviewCardsAutoOpenKey,
  assistantCodeCommentCards,
  assistantCodeCommentProjectionEnabled,
  reasoningContentVariant,
  userInputStatus,
}: ConversationRowViewProps) {
  switch (row.kind) {
    case "userInput":
      return (
        <UserInputRowView
          row={row}
          context={context}
          onEdit={onEdit}
          onWithdraw={onWithdraw}
          withdrawDisabled={withdrawDisabled}
          status={userInputStatus}
        />
      );
    case "assistantText":
      return (
        <AssistantTextRowView
          row={row}
          context={context}
          onFork={onFork}
          onRetry={onRetry}
          onFeedbackChange={onFeedbackChange}
          hideActions={hideAssistantActions}
          deferActions={deferAssistantActions}
          copyText={assistantCopyText}
          previewCards={assistantPreviewCards}
          previewCardsAutoOpenKey={assistantPreviewCardsAutoOpenKey}
          codeCommentCards={assistantCodeCommentCards}
          codeCommentProjectionEnabled={assistantCodeCommentProjectionEnabled}
        />
      );
    case "reasoning":
      return row.text.length === 0 && row.responsesThinkingPhase !== true ? null : (
        <ReasoningRowView row={row} contentVariant={reasoningContentVariant} />
      );
    case "turnHeader":
      return <TurnHeaderRowView row={row} />;
    case "timelineMarker":
      return <TimelineMarkerRowView row={row} context={context} />;
    case "toolCall":
      return isSuccessfulEnterPlanModeToolCallRow(row) ? (
        <EnterPlanModeSummaryRow row={row} />
      ) : (
        <ToolCallRowView row={row} context={context} />
      );
    case "subagent":
      return <SubagentRowView row={row} context={context} />;
    case "artifact":
      return <ArtifactRowView row={row} />;
    default:
      return null;
  }
}

export const ConversationRowView = memo(ConversationRowViewImpl);
