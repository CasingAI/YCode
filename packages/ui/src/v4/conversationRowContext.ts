// v4 行渲染上下文（ai-elements / ToolCallBlocks 回接所需的宿主注入面）。
// 注入模式对齐 PermissionDialog（store 耦合剥离）：展示组件不自取 store，
// theme / codePreviewSettings 在宿主（SessionPane）处取，向下走稳定 props。
import { createContext } from "react";
import type { CodePreviewSettings } from "@/lib/codePreviewSettings.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import type { AssistantPreviewCardsAutoOpenRequest } from "@/lib/assistantPreviewCards.js";
import type { OpenAutomationsMain } from "@/lib/taskNavigationHistory.js";
import type { MessageFileLinkTarget } from "@/components/ai-elements/message.js";
import type { MessageSessionCitationTarget } from "@/components/ai-elements/message.js";
import type { WorkflowCausalityGraphData } from "@/components/workflow-graph/types.js";
import type { WorkflowRunSettingsChange } from "@/components/workflow-timeline/workflowRunSettings.js";
import type { WorkflowDraftPosition, WorkflowRunCardSummary } from "@/ToolCallBlocks/shared.js";
import type { Theme } from "@/useTheme.js";
import type { ModelSelectionView } from "@zcode/services";
import type { ModelSelectionState } from "@/hooks/useModelSelectionView.js";
import type { SessionUsageState } from "@zcode/shared/zcode-protocol-v4";
import type { ConversationAttachmentReadParams, ConversationTransport } from "@/v4/transport.js";
import type { AttachmentPutFn } from "@/v4/composer/attachmentUpload.js";
import type {
  OpenBackgroundBashSideTabRequest,
  OpenPlanDetailSideTabRequest,
  OpenWorkflowActorSessionSideTabRequest,
  OpenWorkflowArtifactSideTabRequest,
  OpenWorkflowRunSideTabRequest,
  OpenWorkflowWorkspaceSideTabRequest,
  OpenSubagentSideTabRequest,
} from "@/lib/workspaceSidePane.js";
import type {
  CommandAck,
  ConversationRowTarget,
  TurnHeaderRow,
  V4ConversationFileChangesResult,
  V4ConversationFileRewindPreviewResult,
} from "@zcode/shared/zcode-protocol-v4";

export type ConversationFileChangesState = Exclude<
  NonNullable<TurnHeaderRow["fileChanges"]>["state"],
  undefined
>;

/**
 * 历史消息编辑卡新增附件的上传依赖（specs/message-history-edit.md 规则 41）。
 * 宿主从与主 composer 同源的面板值注入；编辑目标行所在会话即上传目标会话。
 * 缺席（只读/分享视图/无绑定会话）= 编辑卡没有新增附件入口，退回只能删除原附件。
 */
export interface ConversationRowEditCardAttachments {
  attachmentSessionId?: string | null;
  attachmentPut: AttachmentPutFn;
  onRuntimeRestart?: (listener: () => void) => () => void;
  onRuntimeLifecycle?: (listener: (state: "available" | "unavailable") => void) => () => void;
}

/** 正文只报告已提交布局；跨子树重挂的结算记录和纵向滚动由 Timeline 持有。 */
export interface AssistantSectionReadingLayout {
  scopeKey: string;
  rowKey: string;
  rowId: number;
  documentVersion: string | null;
  headerHeightPx: number;
  preserveContinuousPosition: boolean;
  navigationElement: HTMLElement;
}

export interface ConversationRowRenderContext {
  logEpoch?: string;
  workspacePath: string;
  /** 当前 workspace Host 的用户 Home，用于解析 Assistant 输出中的 ~/ 路径。 */
  workspaceHomePath?: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
  /** SessionPane 传入实验开关；章节视图与滚动意图由当前 Timeline 持有。 */
  assistantSectionReadingEnabled?: boolean;
  assistantSectionReading?: {
    enabled: boolean;
    scopeKey: string;
    turnId?: string;
    finalRowId?: number;
    finalRowEligible?: boolean;
    turnRunning?: boolean;
    getScrollRoot?: () => HTMLElement | null;
    /** Timeline 登记真实头部布局，并一次性补偿完成态新增占位。 */
    preserveReadingPosition?: (layout: AssistantSectionReadingLayout) => void;
  };
  /**
   * 当前会话裸 token 存在性白名单，由 SessionPane 取一次后下发：用户气泡据此判定裸
   * `$name`/`@name`/`/name`/`#sess_xxx` 是否画成芯片，未命中的按普通文本显示。
   * 任一集合为 `undefined` 表示对应目录未就绪，气泡对该类别退回无过滤显示。
   *
   * 需保持引用稳定——它是 memo 行组件的 props 依赖，逐行变更会拖垮整个消息列表。
   */
  knownSkillNames?: ReadonlySet<string>;
  /**
   * 会话级「技能引用 → 展示名」查找表（skill-title.md），与 knownSkillNames 同源：
   * 键为 `name`/`plugin:name`，值为本地化标题或 frontmatter title。
   * Skill 卡片据此显示友好名；undefined 表示目录未就绪/失败/只读视图，卡片显示
   * 中性占位而不是原始 ref；只有空表/未命中才回退原始 ref。
   * 同样需保持引用稳定（memo 行 props 依赖）。
   */
  skillDisplayNameByRef?: ReadonlyMap<string, string>;
  /** `@name` 子智能体名（小写）。 */
  knownSubagentNames?: ReadonlySet<string>;
  /** `/name` 命令名（小写，含 goal/target/plan/compact 内建兜底）。 */
  knownCommandNames?: ReadonlySet<string>;
  /** `#sess_xxx` 会话 id（原文大小写，精确匹配）。 */
  knownSessionIds?: ReadonlySet<string>;
  /** SessionPane 从目标 Host 读取的同一份模型选择 View。 */
  modelSelectionView?: ModelSelectionView | null;
  theme: Theme;
  /** 需保持引用稳定（MessageResponse/ToolCallBlock 的 memo 依赖）。 */
  codePreviewSettings: CodePreviewSettings;
  /** 当前 pane 绑定的父 session；subagent 右侧 tab 用它做父任务分组。 */
  sessionId?: string | null;
  /** 当前下钻树的顶层 session；详情 tab 跨嵌套层级按该 id 分组。 */
  rootSessionId?: string | null;
  /** @deprecated 旧内联下钻标记；新的子会话统一打开侧栏详情。 */
  inSubagentDrilldown?: boolean;
  /** 手机 /remote 紧凑模式：隐藏外部 App 打开下拉，只保留应用内预览。 */
  /** 当前 session 正在 compact 或 goal verify；专用状态 UI 独占进度反馈。 */
  chatLoadingBlockedByActiveWork?: boolean;
  /** 当前 session 正在等待权限确认或 AskUserQuestion 回答，隐藏底部 ChatLoading。 */
  chatLoadingBlockedByInteraction?: boolean;
  /**
   * 会话控制面判定的运行态（`session.control.phase ∈ {running, prewarming}`）。
   *
   * 底部转圈只回答「这个会话还在跑吗」，因此必须是会话级信号：按「窗口末轮且它自己在跑」
   * 判会在跳转换窗后立刻熄灭，而会话尾部正在跑。
   */
  sessionRunning?: boolean;
  /** 当前会话已联接的 Agent 友好标题；键为 SubagentRow.entityId，renderer 只读。 */
  agentTitleByIdentity?: ReadonlyMap<string, string>;
  /**
   * 当前会话已联接的子代理可打开身份；键为 SubagentRow.entityId，renderer 只读。
   *
   * 与 `agentTitleByIdentity` 同源同形（都只从已加载的会话 SubagentRow 派生），
   * 但值不同：这里是打开侧边视图所需的真实身份（childSessionId + subagentType），
   * 由 `buildAgentSessionByIdentity` 建立。无 childSessionId 的行不入索引，
   * 对应卡片按缺席处理（不可点），不在这里编造。
   */
  agentSessionByIdentity?: ReadonlyMap<string, { childSessionId: string; subagentType: string }>;
  /**
   * 会话权威投影（`snapshot.subagents.running`）的运行中子代理身份补位索引；
   * 键为 `running[].agentId`，renderer 只读。
   *
   * 来源是 conversation 权威投影而不是已加载行：行窗口截断/冷恢复后 SubagentRow
   * 不在窗内，行派生的 `agentSessionByIdentity` 会查空（SendMessage 自身不产生
   * SubagentRow）。SessionPane 经 `buildRunningSubagentSessionByIdentity` 构造下发，
   * 仅 ConversationTimeline 用 `mergeAgentSessionByIdentity` 合并进
   * `agentSessionByIdentity`（行派生命中的键永远以行为准），不直接下发到行。
   */
  runningSubagentSessionByIdentity?: ReadonlyMap<
    string,
    { childSessionId: string; subagentType: string }
  >;
  /**
   * 当前会话后台任务的描述索引；键为 ToolCallRow.workId（与 TaskOutput 的 input.task_id
   * 同源），供任务类卡片在工具结果返回前显示真实任务用途。
   */
  workTitleByIdentity?: ReadonlyMap<string, string>;
  /**
   * Tier 1 fork 跳转：把当前 pane 切到目标会话（forkNotice → 父会话，复用 onSessionCreated
   * 原地切换）。rowId 预留 Tier 2 精确滚动——当前 forkNotice.parentRowId 恒为 0 占位、暂忽略。
   * 需保持引用稳定（rowContext 的 memo 依赖）。
   */
  onNavigateToRow?: (sessionId: string, rowId: number) => void;
  /** Assistant Preview Cards：Website 卡片预览入口，由 app shell 注入 side pane 行为。 */
  onOpenBrowserUrl?: (url: string) => void;
  onOpenAutomationsMain?: OpenAutomationsMain;
  /** Assistant Preview Cards：Markdown/文件卡片预览入口，由 app shell 注入 code viewer 行为。 */
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  /** Desktop 完成态 PPTX：由 shell 原子创建多个右侧 Preview Tab。 */
  onAutoOpenAssistantPptx?: (request: AssistantPreviewCardsAutoOpenRequest) => void;
  /** 当前 renderer 观察到 running → completedSuccess 后，锁定到具体 turn。 */
  assistantPreviewPptxAutoOpenTarget?: { turnId: string; key: string } | null;
  /** Assistant markdown 本地文件链接入口：由 shell 统一 stat 后分流到预览或文件树。 */
  onOpenFileLink?: (target: MessageFileLinkTarget) => void;
  /**
   * Assistant markdown 会话引用芯片入口：由顶层 shell 注入跳转（切会话 + 按原文高亮）。
   * 存在性校验在宿主侧完成——MessageResponse 只负责渲染芯片与上报点击。
   */
  onOpenSessionCitation?: (target: MessageSessionCitationTarget) => void;
  onOpenSubagentSession?: (request: OpenSubagentSideTabRequest) => void;
  onOpenPlanDetail?: (request: OpenPlanDetailSideTabRequest) => void;
  onOpenPlanDirectory?: () => void;
  /** 计划卡片「执行计划」：由 SessionPane 注入「切完全访问 + 发送执行计划」；只读视图不注入。 */
  onExecutePlan?: () => void;
  /**
   * 计划卡「执行计划」的在途窗口：提交进行中或二次确认弹窗开着时为 true，
   * 卡片按钮随之禁用（docs/specs/plan-card-execute.md 规则 24：一次在途动作一次提交）。
   */
  planExecutionBusy?: boolean;
  onOpenWorkflowRun?: (request: OpenWorkflowRunSideTabRequest) => void;
  /**
   * 后台任务输出预览入口：TaskOutput 卡片点它打开既有的 Bash 输出 Side Pane。
   *
   * 与 `onOpenWorkflowRun` 同构：行只交 `workId`（就是 TaskOutput 的 `task_id`）与 `title`，
   * workspace 与会话身份由 SessionPane 补齐。**不注入即卡片不显示该入口**。
   */
  onOpenBackgroundBash?: (request: OpenBackgroundBashSideTabRequest) => void;
  /**
   * 产物的全尺寸查看 tab 入口。
   *
   * ⚠ 术语：这里的 artifact 是脚本经 `artifact.*` 发布给用户看的产出，不是引擎内部那个
   * 「脚本顶层返回值」的同名词。
   *
   * 与 `onOpenWorkflowRun` 同构：行只发意图（哪个 run 的哪个产物），会话与 workspace 身份
   * 由宿主补齐。**不带版本号**——chip 的语义是「让我看这个产物」，落点恒为最新版。
   */
  onOpenWorkflowArtifact?: (request: OpenWorkflowArtifactSideTabRequest) => void;
  /**
   * 取消一项后台工作（`cancelBackgroundWork{workId}`），由宿主绑定 dispatchCommand + sessionId。
   *
   * 轮尾 run 卡用它做「Stop run」：run 的
   * `runId ≡ workId`，与详情侧板 / 任务列表同一条取消路径。通知行已是终态、不需要
   * 取消入口，所以该能力在 context 上缺席；run 卡是第一个在 running 态就渲染停止按钮的
   * 转写行，故新增此可选字段。宿主（SessionPane）在只读会话下不注入即整卡无取消。
   */
  onCancelBackgroundWork?: (workId: string) => void;
  /**
   * 工具卡页脚的 Resume：与详情页同一条
   * v4 `resumeWorkflowRun {workId ≡ runId}`。只读会话下宿主不注入。
   */
  onResumeWorkflowRun?: (workId: string, name?: string) => void;
  /**
   * run 卡的「配置」：v4
   * `amendWorkflowRunSettings {workId ≡ runId, ...改过的设置}`，回 ACK 给弹层显示拒绝理由。与 Resume
   * 同两道门（只读、用户设置）：缺席即卡上没有 Configure。
   */
  onAmendWorkflowRunSettings?: (
    workId: string,
    change: WorkflowRunSettingsChange,
  ) => Promise<CommandAck>;
  /** 会话当前模型（「配置」弹层首项「会话模型」的名字）；读不到即缺席，首项只写「会话模型」。 */
  workflowSessionModel?: { providerId: string; modelId: string };
  /**
   * 当前打开的行内编辑卡 rowId（specs/message-history-edit.md 规则 13）：宿主 state 下发，
   * 双消费方——Timeline/RowView 对 rowId 之后的行做弱化预览（删除范围可视化），
   * 其余 UserInputRow 据此关闭自己已打开的编辑卡（单卡互斥）。
   * null/缺席 = 无编辑卡。变化会更换 rowContext 引用（编辑卡开合各触发一次全行重渲染，可接受）。
   */
  editingRowId?: number | null;
  /**
   * 行内编辑卡开合通知：由 UserInputRow 在编辑态进出时回调 (rowId, open)。
   * close 必须携带 rowId 做所有权校验（owner-aware）：后开卡已把宿主 state 指向新卡时，
   * 旧卡的延迟 close 不得把新卡的开合状态清掉。需保持引用稳定（SessionPane useCallback）；
   * 缺席 = 宿主不参与互斥与弱化（旧宿主兼容）。
   */
  onEditCardOpenChange?: (rowId: number, open: boolean) => void;
  /**
   * 行内编辑卡半编辑草稿停靠（specs/message-history-edit.md 规则 39）：编辑卡被动关闭
   * （失焦/被顶掉/虚拟化卸载）时宿主停靠 {base, text}，重开同一条消息时恢复。
   * base = 打开卡时的行原文，恢复时校验原文未变（提交成功后原文已变即自然失效）。
   * 显式取消/提交成功由行侧以 null 清除。读写只发生在开卡/关卡时刻，不参与渲染；
   * 两个回调引用需保持稳定（SessionPane 经 ref 转发）；缺席 = 宿主不提供停靠（行为回退现状）。
   */
  readParkedEditDraft?: (rowId: number) => { base: string; text: string } | null;
  parkEditDraft?: (rowId: number, draft: { base: string; text: string } | null) => void;
  /**
   * 编辑卡新增附件上传依赖（specs/message-history-edit.md 规则 41）：宿主注入后由
   * UserInputRowView 接到行级 useComposerAttachments 实例（scope=`edit:<rowId>`）。
   * 需保持引用稳定（SessionPane useMemo，rowContext 的 memo 依赖）；缺席 = 无新增附件入口。
   */
  editCardAttachments?: ConversationRowEditCardAttachments;
  /**
   * 工具卡上的子代理药丸 → 该子代理的 transcript tab：与详情页子代理行同一条打开路径，宿主补齐 workspace 身份。
   */
  onOpenWorkflowActor?: (request: OpenWorkflowActorSessionSideTabRequest) => void;
  /**
   * 工具卡上的脚本药丸 → 该 run 的脚本 transcript tab：
   * 与详情页脊线上的脚本行同一条打开路径，宿主补齐 workspace 身份。
   */
  onOpenWorkflowWorkspace?: (request: OpenWorkflowWorkspaceSideTabRequest) => void;
  /**
   * CreateWorkflow 工具调用 → workflow run 摘要的解析表，由宿主从 `workflowRuns` 投影建立。
   *
   * run 身份必须走投影而不是工具输出：`workflowRunSchema.toolCallId` 就是为这个关联而存在的
   * （「工具卡 → 详情页的关联键」），而 v4 工具行的 output 只剩一句散文，
   * `status` / `backgroundTaskId` 这些结构化字段被 formatModelContent 丢掉了。
   *
   * 值带状态与步数而不只是 runId：命中即卡片进入 run 态（紧凑可点卡），那张卡要渲染
   * 实时状态词与进度，联接一次就把它们算完（`workflowRunCardJoin.ts`）。
   */
  workflowRunByToolCallId?: ReadonlyMap<string, WorkflowRunCardSummary>;
  /**
   * runId 键的同源联接表（`workflowRunCardJoin.buildWorkflowRunByRunId`）。给
   * ResumeWorkflowRun 的工具行用：投影里 run.toolCallId 跨 resume 沿用**原始
   * CreateWorkflow 行**（join 不断链的刻意语义），resume 行按 toolCallId 永远查不到，
   * 但它的 display 载荷带着 runId——按 runId 联接同一份投影。
   */
  workflowRunByRunId?: ReadonlyMap<string, WorkflowRunCardSummary>;
  /**
   * runId → 该 run 当前停驻的 qid 集合，由宿主从**活投影**（不掺 journal 兜底）建立
   * （`workflowRunCardJoin.buildWorkflowRunPendingQuestionsByRunId`）。Workflow 通知 manifest
   * 的升级条目据此做 Waiting→Answered 翻转：键在场 ⟺ run 在活投影里，值含 qid = Waiting、
   * 不含 = Answered、整键缺席 = run 不在场（中性 Question）。
   */
  workflowRunPendingQuestionsByRunId?: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * 发起 toolCallId → 该 run 的静态图（`workflowRunCardJoin.buildWorkflowGraphByToolCallId`），由宿主
   * 从行窗口建立。图是 run 的属性：轮尾 run 卡不论挂在 CreateWorkflow 行、ResumeWorkflowRun 行还是
   * 直接启动轮上，都按 run 的发起 toolCallId 到这张表取图。
   */
  workflowGraphByToolCallId?: ReadonlyMap<string, WorkflowCausalityGraphData>;
  /**
   * CreateWorkflow / AmendWorkflow 行 → 草稿位置（稿号、是否已被替代），由宿主从行窗口一遍建立
   * （`workflowDraftJoin.buildWorkflowDraftByToolCallId`）。编译反馈行据此写「第 n 稿」并决定空环灯的
   * 颜色；缺席时卡片不编号。
   */
  workflowDraftByToolCallId?: ReadonlyMap<string, WorkflowDraftPosition>;
  fetchFileChanges?: (
    target: ConversationRowTarget,
    options: ConversationFileChangesRequestOptions,
  ) => Promise<V4ConversationFileChangesResult>;
  previewFileRewind?: (
    target: ConversationRowTarget,
  ) => Promise<V4ConversationFileRewindPreviewResult>;
  applyFileRewind?: (target: ConversationRowTarget) => Promise<CommandAck>;
  /** 已发送 image/video 预览；由 pane 绑定的 workspace transport 注入。 */
  readAttachment?: (
    params: ConversationAttachmentReadParams,
  ) => ReturnType<ConversationTransport["attachmentRead"]>;
  readAttachmentRange?: (
    params: Parameters<ConversationTransport["attachmentReadRange"]>[0],
  ) => ReturnType<ConversationTransport["attachmentReadRange"]>;
}

export interface ConversationFileChangesRequestOptions {
  /**
   * 运行中 turn 的结果仍会随 projection revision 增长，只能复用进行中的请求；
   * 终态 turn 才允许在虚拟行复挂载后继续复用成功结果。
   */
  cachePolicy: "in-flight" | "terminal";
  /** rewind 会在同一 logEpoch 内切换 active/reverted，终态缓存必须按该语义状态隔离。 */
  fileChangesState?: ConversationFileChangesState;
}

/**
 * 行内编辑卡复用 composer 控制簇（V4ComposerModeSwitch / V4ComposerModelControls）
 * 所需的会话级运行数据。独立于 ConversationRowRenderContext：usage 随请求频次更新，
 * 单独走 Provider 只让打开中的编辑卡重渲染，不打破整列 memo 行对 rowContext 的引用稳定。
 */
export interface V4EditControlsRuntime {
  modelSelectionState: ModelSelectionState;
  usage: SessionUsageState | null;
}

// eslint-disable-next-line react-refresh/only-export-components
export const V4EditControlsRuntimeContext = createContext<V4EditControlsRuntime | null>(null);
