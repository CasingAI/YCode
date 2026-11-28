/* eslint-disable max-lines -- Command 层是 v4 命令全集的单一 schema 收口（信封/ACK/payload），
   按命令拆文件会让 commandPayloadSchemas 的映射与 superRefine 互斥校验跨文件分叉。 */
import { localTtftContextSchema, localTtftClockSchema } from "../localTtft.js";
// Command 层：信封 / ACK / 命令全集 payload。
// conversation rewind 无独立命令（裁决：= editUserQuery 的 UI 入口）；
// workspace-only 文件撤销走 applyFileRewind，不截断聊天历史。
import { z } from "zod";
import { conversationRowTargetSchema, timestampSchema } from "./core.js";
import { attachmentRefSchema } from "./attachment-ref.js";
import { v4ConversationFileRewindPreviewResultSchema } from "./transport.js";
import { modelGroupIntentSchema, modelSelectionSchema } from "../model-selection.js";
import { modelExecutionSchema } from "../model-execution.js";
import { sessionLanguageSchema } from "./session-config.js";
import { sandboxEvalResultSchema, sandboxResetResultSchema } from "./sandbox-eval-result.js";
import { submissionModeSchema } from "./submission.js";
import {
  amendWorkflowRunSettingsPayloadSchema,
  amendWorkflowRunSettingsResultSchema,
} from "./workflow-run-settings-command.js";
import {
  workspaceHookReviewCommandTargetSchema,
  workspaceHookReviewDecisionSchema,
  workspaceHookTrustRevokeTargetSchema,
  requestWorkspaceHookReviewTargetSchema,
} from "./workspace-hook-review.js";
import {
  zcodeBrowserAmbientContextSchema,
  zcodeProtocolMcpServerSchema,
} from "../zcode-protocol/index.js";
import { sharedContextRefSchema } from "./shared-context-ref.js";
export type { SharedContextRef } from "./shared-context-ref.js";

const createSessionRequestedConfigSchema = z.object({
  modelSelection: modelSelectionSchema.optional(),
  // 模型组意图（docs/specs/model-group.md）：与 modelSelection 互斥的选择面。
  modelGroupIntent: modelGroupIntentSchema.optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  thought: z.string().optional(),
  followupMode: z.enum(["queue", "guide"]).optional(),
  // createSession.config 表达“请求覆盖字段”，不能复用 snapshot 的
  // sessionConfigStateSchema.partial()；snapshot 为兼容旧快照给 mode 设了 default("build")，
  // 会把“没传 mode”误变成“请求切回 build”，覆盖 workspace 默认 yolo。
  mode: z.string().optional(),
  planEnabled: z.boolean().optional(),
  readOnlyEnabled: z.boolean().optional(),
  // 会话语言：创建时的界面语言快照，驱动 Bash 工具 description 字段提示。
  // 缺省表示发送端未提供，runtime 保持「未知」，不在请求侧补默认值。
  language: sessionLanguageSchema.optional(),
  // Agent worktree 隔离意图（docs/specs/agent-worktree-isolation.md）：随创建请求
  // 从当前 HEAD 建新分支并迁移该会话执行根，用户工作区不动。预热会话已就绪的
  // 路径不走这里，改发 attachAgentWorktree 对已有草稿补挂。
  agentWorktree: z.object({ branch: z.string().trim().min(1) }).optional(),
});

// ── 命令 payload 全集 ──
export const commandPayloadSchemas = {
  // firstInput 缺省 → phase=draft 空会话；携带 → 直接 turnHeader+userInput rows。
  createSession: z.object({
    workspaceId: z.string(),
    firstInput: z
      .object({
        text: z.string(),
        attachments: z.array(attachmentRefSchema).optional(),
        modelSelection: modelSelectionSchema.optional(),
        modelGroupIntent: modelGroupIntentSchema.optional(),
        mode: submissionModeSchema.optional(),
        planEnabled: z.boolean().optional(),
        readOnlyEnabled: z.boolean().optional(),
        // 命令绑定「未改即发送」的仅本轮执行语义（docs/specs/command-model-binding.md）：
        // 新会话首条输入是命令芯片时，与 sendText 一样可携带 execution scope。
        modelExecution: modelExecutionSchema.optional(),
      })
      .superRefine((payload, context) => {
        if (payload.modelSelection && payload.modelGroupIntent) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            message: "modelSelection and modelGroupIntent are mutually exclusive",
            path: ["modelGroupIntent"],
          });
        }
      })
      .optional(),
    config: createSessionRequestedConfigSchema.optional(),
    // MCP 是 runtime 启动期配置，必须随 create 一次性进入 record，不能在首发后补写。
    mcpServers: z.array(zcodeProtocolMcpServerSchema).optional(),
    // Off-Peak 工具面 flag，与 legacy session/create 等价——V4 createSession 是桌面
    // 新会话的实际创建路径，不透传则 OffPeakCreate/OffPeakList 永不注册。additive，
    // 旧 CLI 的 z.object 会静默丢弃该键（fail-closed）。
    offPeakToolEnabled: z.boolean().optional(),
    // Dynamic Workflow 会话工具开关，与 offPeakToolEnabled 同一模式。
    dynamicWorkflowEnabled: z.boolean().optional(),
    // 定时任务（Cron）会话工具开关，与 dynamicWorkflowEnabled 同一模式。
    automationEnabled: z.boolean().optional(),
  }),
  // 父会话由 envelope.sessionId 指定；服务端从父 record 派生完整运行配置。
  // firstInput 存在时，child 创建完成后立即启动首条普通输入；缺省则保持空副屏。
  createSelectionSideSession: z.object({
    // side chat 是显式新建的会话：语言同 createSession 一样按「创建时快照」由 UI 携带；
    // 缺省由 Host 回退继承父会话语言（旧客户端）。
    language: sessionLanguageSchema.optional(),
    firstInput: z
      .object({
        text: z.string().trim().min(1),
        // 提交推荐只覆盖新 child 的完整选择，缺省保留父 runtime 继承。
        modelSelection: modelSelectionSchema.optional(),
        modelExecution: modelExecutionSchema.optional(),
      })
      .optional(),
  }),
  // 按 inputRouting 裁决：startNow / enqueue / guide / choice。
  // heldQueueDisposition：held 状态（inputRouting.mode=choice）下必带；
  // clear→清空 queue 后 startNow，keep→保留 queue 立即 startNow。
  sendText: z
    .object({
      text: z.string(),
      attachments: z.array(attachmentRefSchema).optional(),
      // Desktop Cmd/Ctrl+Enter 只覆盖本次 busy input，不改 session followupMode。
      // startNow 由 CLI 原子抢占当前 turn，不经过 queue admission。
      requestedDelivery: z.enum(["startNow", "queue", "guide"]).optional(),
      browserAmbientContext: zcodeBrowserAmbientContextSchema.optional(),
      // Share handover 只允许当前 session 的一个已导入上下文；完整正文由 runtime 从
      // 持久化 provenance 解析，不能随 command 从 renderer 传入。
      context_refs: z.array(sharedContextRefSchema).max(1).optional(),
      heldQueueDisposition: z.enum(["clearQueueAndSend", "keepQueueAndSend"]).optional(),
      // 暂停队列确认框打开时看到的 queueItemId 集合。CLI 在执行 clear/keep 前校验，
      // 防止桌面/手机并发增删后把用户没确认过的新队列一并处置。
      expectedHeldQueueItemIds: z.array(z.string().min(1)).optional(),
      // 迁移期允许旧发送端缺省；CLI admission 会把当前 Session Selection 固定进
      // canonical intent。Renderer 切换完成后，第一方用户提交始终显式携带这两项。
      modelSelection: modelSelectionSchema.optional(),
      // 模型组意图（docs/specs/model-group.md）：与 modelSelection 互斥；显式携带表示
      // 用户本轮改选/确认了组。admission 在 session gate 内完成沿用/重钉或拒绝。
      modelGroupIntent: modelGroupIntentSchema.optional(),
      mode: submissionModeSchema.optional(),
      planEnabled: z.boolean().optional(),
      readOnlyEnabled: z.boolean().optional(),
      // 本次执行仍使用上面的标准 Selection；这里只携带不持久化语义、动态鉴权和 child 策略。
      // 仅 idle startNow 接受，防止 Secret/Ticket 进入普通 CommandInbox。
      modelExecution: modelExecutionSchema.optional(),
      automationId: z.string().min(1).optional(),
      offPeakTaskId: z.string().min(1).optional(),
      offPeakRunType: z.enum(["init", "resume"]).optional(),
      // 定时任务会话的后续用户输入也必须保持 turn-scoped 工具面隔离；不能借用
      // automationId，否则会把普通用户输入误标成一次 automation 派发。
      toolDisallowlist: z.array(z.string().min(1)).optional(),
    })
    .superRefine((payload, context) => {
      if (payload.automationId && payload.offPeakTaskId) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "automationId and offPeakTaskId are mutually exclusive",
        });
      }
      if (payload.offPeakRunType && !payload.offPeakTaskId) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "offPeakRunType requires offPeakTaskId",
          path: ["offPeakRunType"],
        });
      }
      if (payload.modelExecution && !payload.modelSelection) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "modelExecution requires modelSelection",
          path: ["modelExecution"],
        });
      }
      if (payload.modelSelection && payload.modelGroupIntent) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "modelSelection and modelGroupIntent are mutually exclusive",
          path: ["modelGroupIntent"],
        });
      }
    }),
  sendGoalCommand: z.object({
    text: z.string(),
    displayText: z.string().optional(),
    modelSelection: modelSelectionSchema.optional(),
    mode: submissionModeSchema.optional(),
    planEnabled: z.boolean().optional(),
    readOnlyEnabled: z.boolean().optional(),
    heldQueueDisposition: z.enum(["clearQueueAndSend", "keepQueueAndSend"]).optional(),
    expectedHeldQueueItemIds: z.array(z.string().min(1)).optional(),
  }),
  stop: z.object({
    // 来自 activeWorks；CLI 用它拒绝会误杀后续无关执行的迟到 Stop。
    expectedForegroundExecutionId: z.string().min(1).optional(),
  }),
  // compact 是输入型维护命令：idle 时立即执行，busy/held 时进入 FIFO。
  // 因为 admission 与当前 revision 无关，不走 CAS；sourceCommandId 提供幂等边界。
  // modelSelection / modelExecution（additive）：命令绑定模型（或用户改后的选择），
  // 与 sendText 一样由发送端按插入锁定的着色快照显式声明「是否仅本轮」；
  // 缺省 = 用会话模型并写回，执行侧不自行推导。
  // instructions（additive）：用户跟在 /compact 后面的摘要指令，与模型绑定正交；
  // 缺省（旧客户端）等价无参。执行侧拼成 canonical 文本后走 core 文本链路。
  compact: z.object({
    modelSelection: modelSelectionSchema.optional(),
    modelExecution: modelExecutionSchema.optional(),
    instructions: z.string().trim().min(1).optional(),
  }),
  // running 时对稳定 assistant row 可用。
  // language：fork 那一刻的界面语言快照。fork 是「延续对话 + 重新加载环境」的新会话，
  // 会话语言属环境配置（与 MCP/subagent 同类），随 fork 重新快照而不是继承父会话；
  // 缺省（旧客户端）由 Host 回退继承父会话语言。
  forkAssistant: z.object({
    target: conversationRowTargetSchema,
    language: sessionLanguageSchema.optional(),
  }),
  applyFileRewind: z.object({ target: conversationRowTargetSchema }),
  editUserQuery: z
    .object({
      target: conversationRowTargetSchema,
      newText: z.string(),
      attachments: z.array(attachmentRefSchema).optional(),
      // 缺省 preserve：仅切 conversation branch；rewind 会先安全恢复该轮文件。
      workspaceMode: z.enum(["preserve", "rewind"]).optional(),
      // 执行参数覆盖（specs/message-history-edit.md 规则 5-7）：编辑任意历史消息时
      // 允许改用其他执行参数，缺省 undefined = 继承目标轮当年 admission 冻结值。
      // 旧客户端不发这些字段，CLI 侧行为与之前完全一致。
      mode: submissionModeSchema.optional(),
      modelSelection: modelSelectionSchema.optional(),
      // 模型组意图（docs/specs/model-group.md「编辑历史消息的组语义」）：编辑卡选中
      // 模型组时携带，与 modelSelection 互斥；组裁决与失败拒绝都在 rewind 之前完成。
      modelGroupIntent: modelGroupIntentSchema.optional(),
      planEnabled: z.boolean().optional(),
      readOnlyEnabled: z.boolean().optional(),
      // 文件回滚冲突策略（specs/message-history-edit.md 规则 26/29）：仅 workspaceMode=rewind
      // 时生效。缺省 block=fail-closed 现状；overwrite 允许覆盖 external_modified 类冲突，
      // core 在覆盖前把当前磁盘状态持久化为 checkpoint 保证可逆。
      fileRewindConflict: z.enum(["block", "overwrite"]).optional(),
    })
    .superRefine((payload, context) => {
      if (payload.modelSelection && payload.modelGroupIntent) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "modelSelection and modelGroupIntent are mutually exclusive",
          path: ["modelGroupIntent"],
        });
      }
    }),
  retryTurn: z.object({ target: conversationRowTargetSchema }),
  // resumeSuspendedTurn：错误横幅“继续”（spec session-error-banner-continue.md §4）。
  // 只带失败轮 turnId + baseRevision CAS；不新增 prompt/turn，不复用 retryTurn（rewind destructive）。
  // core 把失败的那个 turn 原地复活：不发 TurnStarted、不写用户消息、不递增 turnNumber，
  // 失败轮自己由 failed 翻回 running 再到终态。
  resumeSuspendedTurn: z.object({ failedTurnId: z.string().min(1) }),
  setAssistantFeedback: z.object({
    target: conversationRowTargetSchema,
    feedback: z.enum(["like", "dislike"]).nullable(),
  }),
  sendQueuedNow: z.object({ queueItemId: z.string() }),
  editQueueItem: z.object({ queueItemId: z.string(), newText: z.string() }),
  // beforeQueueItemId = null → 移到队尾。
  reorderQueueItem: z.object({
    queueItemId: z.string(),
    beforeQueueItemId: z.string().nullable(),
  }),
  deleteQueueItem: z.object({ queueItemId: z.string() }),
  setAutoDrain: z.object({ autoDrain: z.boolean() }),
  // 先到先得，晚到 noop（reasonCode=proto.alreadyResolved）。
  resolveInteraction: z.object({
    interactionId: z.string(),
    answer: z.object({
      optionId: z.string().optional(),
      freeText: z.string().optional(),
      // （elicitation 回执收敛）：AskUserQuestion/plan-approval 的
      // 多题答案与注解无损承载。action 存在时 CLI broker 按 accept/decline/cancel
      // 精确映射（content 直传旧 userInput response 语义）；缺省沿用
      // optionId/freeText 兼容路径，旧客户端行为不变。
      action: z.enum(["accept", "decline", "cancel"]).optional(),
      content: z.record(z.string(), z.unknown()).optional(),
    }),
  }),
  respondWorkspaceHookReview: workspaceHookReviewCommandTargetSchema.extend({
    decision: workspaceHookReviewDecisionSchema,
  }),
  toggleWorkspaceHookReviewItem: workspaceHookReviewCommandTargetSchema.extend({
    reviewItemId: z.string().trim().min(1),
    enabled: z.boolean(),
  }),
  revokeWorkspaceHookTrust: z.union([
    workspaceHookReviewCommandTargetSchema.extend({
      reviewItemIds: z.array(z.string().trim().min(1)).min(1),
    }),
    workspaceHookTrustRevokeTargetSchema,
  ]),
  // 软门禁：按需开审核 flow,克隆 revoke non-flow target 但不带 hookDeclarationDigests。
  requestWorkspaceHookReview: requestWorkspaceHookReviewTargetSchema,
  // AskUserQuestion 首次有效操作永久暂停本次自动结束；重复/迟到调用为幂等 noop。
  snoozeInteractionAutoResolution: z.object({
    interactionId: z.string(),
  }),
  switchModelConfig: z.object({
    provider: z.string(),
    model: z.string(),
    thought: z.string(),
  }),
  // additive（冻结面按黄金测试背书演进）：agent 协作模式切换。
  // 值域 = 权限轴四档；build / edit / auto 已删除，旧客户端的这些值不再进命令面。
  switchCollaborationMode: z.object({
    mode: z.enum(["plan", "readonly", "yolo", "team"]),
  }),
  setFollowupMode: z.object({ mode: z.enum(["queue", "guide"]) }),
  pauseGoal: z.object({}),
  resumeGoal: z.object({}),
  cancelBackgroundWork: z.object({ workId: z.string() }),
  // stopManagedExecution：资源管理器「会话」页签的终止入口。targets 来自同一轮采样中
  // 已核验的受管执行（workId + 实例标识）；空列表不是「全部」的省略写法。
  // 与 cancelBackgroundWork 同类：不携 baseRevision（结算类命令）。
  stopManagedExecution: z.object({
    targets: z
      .array(z.object({ workId: z.string().min(1), target: z.string().min(1) }))
      .min(1)
      .max(256),
  }),
  // sandboxEval：控制台用户输入一行立刻 eval（阶段8可交互面）。
  // 不是 Sandbox 工具：不受工具必填说明 / return 协议约束；仍进同一活实例。
  // 不写聊天 transcript，不给模型新实例类提示。失败态用协议 kind（见
  // sandbox-eval-result），不靠抛错——网关对领域错误原样上行 ACK result。
  sandboxEval: z.object({ code: z.string().min(1).max(65536) }),
  // sandboxReset：销毁实例、LocalStorage 留下；在途 Sandbox 按失败结算，
  // 后台 ID 全失效。与 workflowRuns 面同类：不携 baseRevision。
  sandboxReset: z.object({}),
  // cancel & resume：恢复一个已取消 / 被进程死亡
  // 打断的 dwf run。workId ≡ runId（与 cancelBackgroundWork 同一个身份等式）；`name` 可选，
  // 喂恢复后完成通知的主题（重启后原 CreateWorkflow 工具 input 不可得）。刻意不携
  // baseRevision：与 cancelBackgroundWork 同类（workflowRuns 面免 revision，假 CAS 失败
  // 只会误伤）。门在 CLI 侧（可恢复集 = cancelled ∪ failed+Interrupted），拒绝以
  // fault.command.workflowRunResumeRejected.<reason> 回 ACK。
  resumeWorkflowRun: z.object({ workId: z.string(), name: z.string().optional() }),
  // startSavedWorkflow：中枢「运行」不再合成
  // 对话文案，直接请 agent 在新会话里启动已保存工作流。与 cancelBackgroundWork / resumeWorkflowRun
  // 同类：不携 baseRevision（workflowRuns 面免 revision，假 CAS 失败只会误伤）。name 由 agent 从
  // 解析结果填（不变式 6），命令不收 name 覆盖。
  // 拒绝以 fault.command.savedWorkflowStartRejected.<reason> 回 ACK（词表见下方
  // savedWorkflowStartRejectionReasonSchema）；能力缺席（无 dwf 端口）→ V4CapabilityUnsupportedError
  // （与 resumeWorkflowRun 同一条错误）。
  startSavedWorkflow: z.object({
    name: z.string().min(1),
    scope: z.enum(["project", "global"]).optional(),
    args: z.record(z.string(), z.unknown()).optional(),
  }),
  // amendWorkflowRunSettings：run 卡 / 详情页的「配置」直接请 agent 以新设置修订 run，不经模型轮。载荷、结果与拒绝
  // 词表见 workflow-run-settings-command.ts；能力缺席 → V4CapabilityUnsupportedError。
  amendWorkflowRunSettings: amendWorkflowRunSettingsPayloadSchema,
  renameSession: z.object({ title: z.string() }),
  // regenerateSessionTitle：菜单「重新生成标题」。无载荷——素材由 agent 从会话
  // 消息库自取，客户端此刻还不知道新标题，没有可传的参数。结果经
  // SessionTitleUpdated(source=generated) 事件回流，命令本身不回传标题。
  regenerateSessionTitle: z.object({}),
  deleteSession: z.object({}),
  // attachAgentWorktree：草稿会话补挂 Agent worktree 隔离（docs/specs/agent-worktree-isolation.md）。
  // 准入只看 CLI 侧 record.persistence=deferred；提升后执行根冻结，拒绝 session_promoted。
  // 幂等边界：同分支重复 attach → noop；已挂别的分支 → rejected session_bound。
  // 不进 COMMANDS_REQUIRING_BASE_REVISION：草稿期无投影 revision 竞争。
  attachAgentWorktree: z.object({ branch: z.string().trim().min(1) }),
  discardSharedContext: z.object({ contextId: z.string().trim().min(1) }).strict(),
  // startAiHistorySearch：命令中心一次性 AI 历史搜索（docs/specs/command-center-ai-history-search.md）。
  // 工作区级命令：由 Host/CLI 内部创建隐藏 ai_history_search 会话、跑一轮 History 工具回合、
  // 对外只流式回答与引用。浮层禁止自己拼「创建会话 → 发文本 → 再删」（那条路径容易漏进侧栏）。
  // 成功以 { type: "startAiHistorySearch", sessionId } 回 ACK.result：隐藏会话 id 仅供浮层订阅
  // 投影渲染回答与引用，不挂完整会话页；关闭/取消/结束时由 cancelAiHistorySearch 回收。
  startAiHistorySearch: z
    .object({
      workspaceId: z.string().min(1),
      query: z.string().trim().min(1).max(4000),
      language: sessionLanguageSchema.optional(),
      // 发起时工作区会话的当前模型（UI 侧 modelSelectionService.getView() 的
      // effectiveSelection 单向随命令下发）。缺席时沿旧行为走 CLI 配置默认；
      // CLI 侧 Registry 校验失败也回退默认、不让整轮失败。
      // 原因：CLI 是另一个进程，读不到 UI 进程的模型目录，只能 UI 随命令带。
      model: modelSelectionSchema.optional(),
      // 模型组意图（docs/specs/model-group.md「命令中心 AI 历史搜索的组输入」）：
      // 「最后展示的模型」是组时随命令下发；与 model 严格互斥，两者都缺席沿用旧默认。
      // 隐藏会话在 CLI 侧按普通 admission 钉死成员并压到最低成本档，不在 UI 抽选。
      modelGroupIntent: modelGroupIntentSchema.optional(),
    })
    .superRefine((payload, context) => {
      if (payload.model && payload.modelGroupIntent) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "model and modelGroupIntent are mutually exclusive",
          path: ["modelGroupIntent"],
        });
      }
    }),
  // cancelAiHistorySearch：中止一次性搜索运行并删除隐藏会话（关浮层 / Esc / 改字时）。
  // 工作区级命令（信封 sessionId 为 null，路由键在 payload.searchSessionId）。
  // 幂等：会话已回收时为 noop 成功，不报错。
  cancelAiHistorySearch: z.object({
    searchSessionId: z.string().min(1),
  }),
} as const;

export type CommandType = keyof typeof commandPayloadSchemas;

// startAiHistorySearch 能力缺席时的失败码：UI 据此前缀显示「运行时不可用」。
// 两侧共享此常量避免漂移（CLI 铸 fault code，UI 前缀匹配）。
export const AI_HISTORY_SEARCH_UNSUPPORTED_FAULT_PREFIX =
  "fault.command.aiHistorySearchUnsupported." as const;

export type CommandPayloadMap = {
  [T in CommandType]: T extends "sendText"
    ? z.infer<(typeof commandPayloadSchemas)[T]> &
        import("../zcode-task-types-core.js").ZCodeBackgroundTurnAttribution
    : z.infer<(typeof commandPayloadSchemas)[T]>;
};

export const commandTypeSchema = z.enum(
  Object.keys(commandPayloadSchemas) as [CommandType, ...CommandType[]],
);

// startSavedWorkflow 拒绝词表：
// bootstrap handler 铸造 fault code，ui launcher 反查 i18n 文案，两侧共享此枚举避免漂移。
// invalid_name / not_found：解析阶段；invalid_args：实参校验；compile_failed：analyzeScript 诊断；
// session_busy：会话有活动 turn；start_failed：port.submit 之前的其它启动失败。
export const savedWorkflowStartRejectionReasonSchema = z.enum([
  "invalid_name",
  "not_found",
  "invalid_args",
  "compile_failed",
  "session_busy",
  "start_failed",
]);
export type SavedWorkflowStartRejectionReason = z.infer<
  typeof savedWorkflowStartRejectionReasonSchema
>;

// 完整 fault code = 前缀 + reason（如 fault.command.savedWorkflowStartRejected.not_found）。
// 与 workflowRunResumeRejected 命名空间同族；导出常量供 bootstrap 拼接、ui 前缀匹配。
export const SAVED_WORKFLOW_START_REJECTED_FAULT_PREFIX =
  "fault.command.savedWorkflowStartRejected." as const;

// resumeWorkflowRun 的拒绝：前缀 + 端口 reason（not_found / not_resumable / superseded /
// already_running / script_missing / script_mismatch / compile_failed）；`ack.message` 携带
// compile_failed 的有界诊断。
export const WORKFLOW_RUN_RESUME_REJECTED_FAULT_PREFIX =
  "fault.command.workflowRunResumeRejected." as const;

// cancelBackgroundWork 的拒绝：core 明确回「没有取消任何东西」时（任务不存在 / 已终结 / 类型不支持）
// 以前缀 + reason 上行，而不是一个假装成功的 accepted——详情页据此告诉用户这个 run 并不在跑。
// reason 即 core 的 stopBackgroundTask reason 去掉 `background_task_` 前缀：not_found /
// not_running / cancel_not_supported。
export const BACKGROUND_WORK_CANCEL_REJECTED_FAULT_PREFIX =
  "fault.command.backgroundWorkCancelRejected." as const;

// attachAgentWorktree（及 createSession.config.agentWorktree 建树失败）的拒绝词表：
// bootstrap handler 铸 fault code，ui 反查 i18n 文案，两侧共享此枚举避免漂移。
// invalid_branch_name：分支名不过 git check-ref-format 规则；branch_already_exists /
// not_a_git_repository / worktree_path_conflict：建树阶段；create_failed：建树其它失败
// （git 超时等）；session_promoted：会话已提升（执行根冻结）；session_bound：会话已挂
// 别的隔离分支。
export const agentWorktreeAttachRejectedReasonSchema = z.enum([
  "invalid_branch_name",
  "branch_already_exists",
  "not_a_git_repository",
  "worktree_path_conflict",
  "create_failed",
  "session_promoted",
  "session_bound",
]);
export type AgentWorktreeAttachRejectedReason = z.infer<
  typeof agentWorktreeAttachRejectedReasonSchema
>;

// 完整 fault code = 前缀 + reason（如 fault.command.agentWorktreeAttachRejected.session_promoted）。
// 导出常量供 bootstrap 拼接、ui 前缀匹配。
export const AGENT_WORKTREE_ATTACH_REJECTED_FAULT_PREFIX =
  "fault.command.agentWorktreeAttachRejected." as const;

// 信封必带 baseRevision 的命令。多数命令还要求 baseRevision 与当前 revision 相等；
// forkAssistant 与队列项命令（deleteQueueItem / editQueueItem / reorderQueueItem /
// sendQueuedNow）除外——它们以目标自身（历史稳定边界 / 单个队列项）的可解析性与可操作性
// 为准入条件，revision 只作审计（见 command-inbox 的 COMMANDS_WITHOUT_REVISION_CAS，
// 规则见 docs/specs/queue-item-command-admission.md）。
export const COMMANDS_REQUIRING_BASE_REVISION: ReadonlySet<CommandType> = new Set([
  "applyFileRewind",
  "forkAssistant",
  "editUserQuery",
  "retryTurn",
  "resumeSuspendedTurn",
  "setAssistantFeedback",
  "sendQueuedNow",
  "editQueueItem",
  "reorderQueueItem",
  "deleteQueueItem",
  "setAutoDrain",
  "switchModelConfig",
  "switchCollaborationMode",
  "setFollowupMode",
  "pauseGoal",
  "resumeGoal",
]);

export const ROW_TARGETING_COMMANDS: ReadonlySet<CommandType> = new Set([
  "applyFileRewind",
  "forkAssistant",
  "editUserQuery",
  "retryTurn",
  "setAssistantFeedback",
]);

// ── 信封 ──
export const commandEnvelopeSchema = z.object({
  ttft: localTtftContextSchema.optional(),
  // uuid v7，客户端生成，重试不变。
  commandId: z.string(),
  clientId: z.string(),
  // createSession 时为 null。
  sessionId: z.string().nullable(),
  baseRevision: z.number().optional(),
  baseLogEpoch: z.string().trim().min(1).optional(),
  type: commandTypeSchema,
  payload: z.unknown(),
  // 客户端时钟，仅遥测；服务端不用于任何裁决。
  issuedAt: timestampSchema,
});
export type CommandEnvelope = z.infer<typeof commandEnvelopeSchema>;

/** 校验信封并按 type 校验 payload（信封 schema 无法静态关联 payload，收口在这里）。 */
export function parseCommandEnvelope(
  value: unknown,
): { ok: true; envelope: CommandEnvelope } | { ok: false; error: z.ZodError } {
  const envelope = commandEnvelopeSchema.safeParse(value);
  if (!envelope.success) return { ok: false, error: envelope.error };
  const payload = commandPayloadSchemas[envelope.data.type].safeParse(envelope.data.payload);
  if (!payload.success) return { ok: false, error: payload.error };
  if (
    (COMMANDS_REQUIRING_BASE_REVISION.has(envelope.data.type) &&
      envelope.data.baseRevision === undefined) ||
    (ROW_TARGETING_COMMANDS.has(envelope.data.type) && envelope.data.baseLogEpoch === undefined)
  ) {
    return {
      ok: false,
      error: new z.ZodError([
        {
          code: "custom",
          path: [envelope.data.baseRevision === undefined ? "baseRevision" : "baseLogEpoch"],
          message: "CAS commands require baseRevision and baseLogEpoch",
        },
      ]),
    };
  }
  return {
    ok: true,
    envelope: { ...envelope.data, payload: payload.data },
  };
}

// ── ACK ──
export const commandResultSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.enum(["createSession", "createSelectionSideSession", "forkAssistant"]),
    sessionId: z.string(),
    input: z
      .object({
        delivery: z.enum(["startNow", "queue", "guide"]),
        inputId: z.string(),
        // Core admission ACK 不等待 TurnStarted；messageId 可能由后续事件补齐。
        messageId: z.string().optional(),
      })
      .optional(),
  }),
  z.object({
    // startAiHistorySearch accepted ACK：隐藏一次性会话 id，仅供浮层订阅投影
    // 渲染回答与引用；会话本身由 cancelAiHistorySearch / 回合结束回收。
    type: z.literal("startAiHistorySearch"),
    sessionId: z.string().min(1),
  }),
  z.object({
    type: z.literal("resolveInteraction"),
    resolvedBy: z.object({
      clientId: z.string(),
      optionId: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal("applyFileRewind"),
    applied: z.boolean(),
    preview: v4ConversationFileRewindPreviewResultSchema,
    response: z.string(),
  }),
  z.object({
    type: z.literal("editUserQuery"),
    // fork 仅保留旧 ACK 解码兼容；新 editUserQuery 不再生成 child session。
    disposition: z.enum(["rewind", "fork", "blocked"]),
    sessionId: z.string().min(1),
    reasonCode: z.string().min(1).optional(),
    preview: v4ConversationFileRewindPreviewResultSchema.optional(),
  }),
  z.object({
    // startSavedWorkflow accepted ACK：
    // runId 联接启动轮 run 卡状态 / 通知 / 侧板；toolCallId = launch-<uuid>，联接合成 CreateWorkflow 轮。
    type: z.literal("startSavedWorkflow"),
    runId: z.string().min(1),
    toolCallId: z.string().min(1),
  }),
  amendWorkflowRunSettingsResultSchema,
  z.object({
    // messageId 只在 TurnStarted 后作为旁路归因补齐；Core admission ACK 不等待
    // projection commit，不能把 messageId 作为输入 accepted 的必要条件。
    type: z.literal("inputAccepted"),
    delivery: z.enum(["startNow", "queue", "guide"]),
    inputId: z.string(),
    messageId: z.string().optional(),
  }),
  z.object({
    // restart discarded 过去只返回一个无差别 fault，renderer 无法区分
    // runtime-local queue 与仍需人工确认的 startNow。delivery 来自 session_input
    // 持久事实，不能由客户端按当前 UI phase 猜测。
    type: z.literal("inputDisposition"),
    delivery: z.enum(["startNow", "queue", "guide"]),
  }),
  // sandboxEval / sandboxReset：控制台可交互面的命令结果（阶段8）。
  // 结果本身带 kind（completed/failed/reset/...），失败态不靠抛错——
  // handler 只在会话缺席/能力缺席时抛，eval 失败走 result kind。
  z.object({
    type: z.literal("sandboxEval"),
    result: sandboxEvalResultSchema,
  }),
  z.object({
    type: z.literal("sandboxReset"),
    result: sandboxResetResultSchema,
  }),
  z.object({
    // stopManagedExecution accepted ACK：逐项结论（accepted / stale / unsupported），
    // 顺序与请求一致。accepted 只表示已向该执行发出终止，进程退出由后续采样体现。
    type: z.literal("stopManagedExecution"),
    results: z
      .array(
        z.object({
          workId: z.string().min(1),
          outcome: z.enum(["accepted", "stale", "unsupported"]),
        }),
      )
      .max(256),
  }),
]);
export type CommandResult = z.infer<typeof commandResultSchema>;

export const commandAckSchema = z.object({
  /** 会话创建期采用的 App Memory 开关；旧发送端缺省表示未知。 */
  memoryEnabled: z.boolean().optional(),
  ttftExcluded: z.literal("capacity").optional(),
  commandId: z.string(),
  // accepted 不承诺跨 CLI 进程存活；最终收口以权威数据（sourceCommandId）为准。
  status: z.enum(["accepted", "rejected", "stale", "duplicate", "noop", "failed"]),
  // rejected/stale/noop/failed 必带；= guard id 或 fault code（命名空间）。
  reasonCode: z.string().optional(),
  message: z.string().optional(),
  revisionAtDecision: z.number(),
  // duplicate 回放缓存结果；accepted 亦可即时带（fork）。
  result: commandResultSchema.optional(),
});
export type CommandAck = z.infer<typeof commandAckSchema>;

// ── commands/query ──
export const commandKeySchema = z
  .object({
    // null 只属于全局/createSession 幂等桶；session 命令必须携带 sessionId。
    sessionId: z.string().nullable(),
    commandId: z.string().min(1),
  })
  .strict();
export type CommandKey = z.infer<typeof commandKeySchema>;

export const commandsQueryParamsSchema = z
  .object({
    commands: z.array(commandKeySchema).min(1).max(64),
    clock: z.literal(true).optional(),
  })
  .strict()
  .refine(
    (params) => !params.clock || params.commands.every((key) => key.sessionId === null),
    "clock probes cannot query session commands",
  );
export type CommandsQueryParams = z.infer<typeof commandsQueryParamsSchema>;

export const commandQueryItemSchema = z
  .object({
    key: commandKeySchema,
    result: z.union([commandAckSchema, z.literal("unknown")]),
  })
  .strict();
export type CommandQueryItem = z.infer<typeof commandQueryItemSchema>;

export const commandsQueryResultSchema = z
  .object({
    results: z.array(commandQueryItemSchema).min(1).max(64),
    clock: localTtftClockSchema.optional(),
  })
  .strict();
export type CommandsQueryResult = z.infer<typeof commandsQueryResultSchema>;
