# Spec: 计划卡接管执行（CreatePlan 恒成功 + 查看/执行计划）

## 目标

模型在 Plan 档调用 `CreatePlan` 提交计划后，**直接成功、直接停轮，不经过任何批准询问**。用户唯一的批准与执行入口是对话里计划卡片底部的「执行计划」按钮——用户先看计划，再决定要不要执行。Ask / Agent 档收到实施计划请求时，模型留在当前档位完成调研、澄清和拟定，直到计划可以提交才切进 Plan。`CreatePlan` 仍只接受 Plan 档提交；直接调用返回可读错误，不落盘、不走权限拒绝。

`CreatePlan` 只做一件事：提交计划（落盘 + 返回成功结果）。它不切档、不询问、不还原任何档位。本 spec 的前身是「批准弹窗静默拒绝」方案（九月）：当时 `ExitPlanMode` 把提交计划、退出模式、请求批准绑在一个 `needsApproval` 工具上，而批准弹窗早已被计划卡取代，询问链空转并把必然发生的 decline 物化成 `PermissionDenied` 喂给模型。本次把整条询问链删除，根因链路不再存在。

计划卡片同时承担两个入口：

- 右上角「查看」：打开右侧计划详情 tab（等价于改造前卡片底部的「查看完整计划」）。
- 底部「执行计划」：把当前会话切到**本次计划的执行目标档位**（Team 来源为 Team；Agent / Ask / 新建或无来源 Plan 为完全访问），并向 AI 发送「执行计划」。

卡片本体不再是按钮，点击正文不再跳转计划详情。

## 产品规则

- **模型只在计划可以提交时切档。** 用户在 Ask / Agent 档要求实施计划时，模型按当前档位的权限完成调研、必要的澄清和拟定，不开始实施。若需要问用户，留在当前档位调用 `AskUserQuestion`。计划准备好后才调用 `EnterPlanMode`；切档成功后，本轮下一次工具调用直接使用 `CreatePlan`，不另开回合、不在对话正文贴完整计划。切档失败时不调用 `CreatePlan`，沿用现有失败语义。用户主动选择 Plan 时，从一开始就在 Plan 下调研；普通调研请求不切档。系统 Prompt、工具说明和模型可见回执必须遵循此顺序。这是模型引导，不新增时机门禁；档位仍由 runtime 持有，协议、权限、落盘和历史数据均不变。

  ```text
  Ask / Agent：调研 → 必要时澄清 → 拟定计划
      → EnterPlanMode（runtime 切档，Plan 权限立即生效）
      → CreatePlan（保存计划、停轮，等待用户批准）
  ```

- **没有批准弹窗，也没有静默拒绝。** `CreatePlan` 设 `needsApproval:false`、`requiresUserInteraction:false`，运行时不发任何 `plan_approval` 交互，UI 侧无弹窗、无自动 decline、无重试、无 `pendingInteraction` 槽位。`usePlanApprovalAutoDecline`、`planApprovalDecline.ts`、broker 的 `requestExitPlanModeApproval` 分支、投影的 `plan_approval` 分支、sessions-index 槽位优先规则、计划批准通知与对应 i18n、`V4InteractionDialogs` 的跳过判定——全部删除，不留残桩。
- **调用即成功（仅 Plan 档）。** handler 内落盘（见 `session-plan-files.md`），返回 `{ approved:false, mode, previousMode, planFile }` 的成功结果（`approved` 为 boolean，`false` 表示"已创建、待用户在卡片上批准"，不是失败）。成功结果只含元数据，**不回显计划正文**：正文的唯一事实是工具调用 `input` 与已落盘文件，模型可见文本只有「已创建、等待批准」的确认和 `Plan file: <路径>`（未保存时只说明文件未保存），避免重复占用上下文。仅 Plan 档调用后 `turnControl` 以 `plan_created` 停轮、等用户在计划卡上批准；Ask / Agent 档直接调用不落盘，返回可读错误，指引模型仅在计划准备好提交时切档，再重试，不走权限拒绝。模型不再看到 `Permission denied for CreatePlan`。
- **仅 Plan 档可调用。** `mode.plan.exitOnly` 硬拦已删除，但 `CreatePlan` 收归 Plan 专属：仅 plan 档成功落盘；readonly / yolo 档调用由 handler 返回可读错误重试指引。plan 档的硬只读门禁（`checkReadOnlyScope`、`mode.plan.nonReadOnly`）不动：Write/Edit 照旧被拒；Plan 档的 `CreatePlan` 经 `allowedInPlanMode: true` + `sideEffectScope: session` + `needsApproval: false` 走只读域的显式会话控制放行分支（与 `RespondToCoordinator`、`Compact` 同口径），不是把门禁改成只读放行。
- **计划卡是唯一执行入口，执行目标由 runtime 权威给出。** 用户点卡片底部「执行计划」时，客户端做两件事，且必须在同一 tick 内先切档再发送：按「点击旧计划时的执行目标读取优先级」取得目标（Plan 内取快照权威 `config.planExecuteMode ?? "yolo"`；非 Plan 取草稿/会话的 `team` / `yolo`，否则 `yolo`），把 composer 草稿模式置为该值，然后发一条正文为「执行计划」的普通用户消息。目标只由 runtime 在进入 Plan 时派生（来源 Team → `team`，含从 Team 手动选 Plan；其余 → `yolo`）、随既有 execution-state 持久化/事件/快照投影，离开 Plan 即清除；UI 不得自行推断来源、读 `previousMode` 或硬编码 `yolo`。该档位随这次 `sendText` 的 submission mode 上行（`resolveSubmittedExecutionState`），**不额外发 `switchCollaborationMode` 命令**；草稿模式持久化，后续提交也保持该档位。模型可调的切档工具只有一个 `EnterPlanMode`（Ask / Agent / Team 切进 Plan 用），不做 `SwitchMode` 工具，不加回 `ExitPlanMode`。
- **点击旧计划时的执行目标读取优先级。** 目标只取当前会话快照与 composer 草稿的档位，不按计划行历史、`previousMode` 或草稿历史推断来源，按以下顺序裁决：
  1. `snapshot.config.mode === "plan"`：使用快照权威 `config.planExecuteMode ?? "yolo"`，忽略草稿；
  2. 非 Plan 且草稿档为 `team` / `yolo`：保留草稿档；
  3. 非 Plan 且草稿档为 `plan` / `readonly` / 缺失：回退当前会话档；会话档为 `team` / `yolo` 时使用它；
  4. 仍无法得到 `team` / `yolo` 时用 `yolo`。
     该优先级保证：从 Team 执行计划后再次点击旧计划仍为 Team，不会从 Team 降为 Agent；任何分支都不恢复 `readonly`。
- **「执行计划」文案即发送正文。** 按钮 label 与发送正文取同一个 i18n key（`planTool.panel.execute`），随界面语言走；中文即「执行计划」。
- **卡片点击不再是入口。** 卡片退化为纯展示：去掉 `role="button"` / `tabIndex` / 整卡 `onClick` / `onKeyDown`，键盘与鼠标都只能通过「查看」「执行计划」两个真实按钮进入。
- **复制能力收敛为路径复制，且路径文本不再展示。** 卡片右上角原复制按钮删除，整份计划**不提供**一键复制（正文可直接框选）；复制能力收敛为详情面板头部右上角的「…」菜单里的「复制绝对路径 / 复制相对路径」两个菜单项，以及「在 {editor} 中打开」按钮。**路径只作为操作目标存在**：折叠卡头部与详情面板头部都不再渲染任何路径文本（文件名、相对路径都不显示），`planFilePath` 字段仍随行下发，仅供复制与打开操作使用。
- **只读场景不给执行入口。** `readOnly`（分享只读、子代理观察等）会话不注入 `onExecutePlan`，卡片底部的「执行计划」按钮随之不渲染；「查看」仍可用。
- **系统通知删除。** 计划批准交互已不存在，不再发 `planApprovalRequired` / `planApprovalBody` 通知。计划生成后用户在对话里直接看到计划卡，不需要通知引流。
- **卡片折叠为「标题 + 概述」（参考 Cursor 的 Created Plan 卡）。** 计划提交时必带 `overview`（`CreatePlan` 必填字段，见 `session-plan-files.md`；缺失在入参校验门被打回模型重试），卡片正文不渲染计划全文，只显示：标题行（小标签 + 图标）→ 加粗标题（`title`，显式输入优先）→ 概述段落（`overview`，限 3 行截断）→ 底部右侧操作区（「查看」ghost +「执行计划」primary）。完整内容只能通过「查看」打开的计划详情侧栏阅读。标题限 2 行截断：标题按定义是一行短标题，超过两行只可能是回退抓错了东西。任一字段未流到就少渲染那一行，**不改变卡片形态**。
- **`CreatePlan` 的入参字段顺序是产品事实：短字段在前、长正文在后。** schema 声明顺序为 `title` → `overview` → `plan`，`toToolJsonSchema` 按 shape 键序产出 provider 可见的 `properties`/`required`，模型照这个顺序流式吐 JSON，UI 再从半截 JSON 里按字段名回收。`plan` 是整个输出期最长的一段（实测可达上万字符），放在最前会让卡片在整段输出期都拿不到标题与概述，只能拿计划正文首行当标题渲染——正文不以 H1 开头时那是一整句话，会被灌进大字标题槽。schema 顺序是结构信号，`CREATE_PLAN_MODEL_INSTRUCTIONS` 的 `## Title and Overview` 段另有一句显式顺序指令，两者共同兜住不严格遵循 schema 顺序的 provider。顺序被改回时有单测钉住（`session-plan-files.test.ts`）。`allowedPrompts` 已删除，无 Cursor 等价物。
- **历史拒绝行不是失败：被拒绝的老行不携带失败标记，天然渲染计划卡。** 九月静默拒绝时期留下的 `ExitPlanMode` 拒绝行是预期的搁置终态，不是工具失败。桥接层（`toolCallRowAdapter`）对计划批准拒绝保留豁免：`legacyStatus` 不判 `denied`，`error` 为空，reason 只留在 `raw` 里可查（新行在 `raw.permissionDenial`，旧行在 `raw.error`/`rawOutput`）。于是该行自然走计划卡分支：折叠卡形态、查看与执行计划入口、无 failed 徽标、无报错 tooltip。判据只用「工具名 + 拒绝语义」，不用 reason 文案（文案易碎）；其余工具的拒绝与计划工具自身的真失败不受豁免影响。新 `CreatePlan` 行恒成功，永远走不到这条豁免。
- **旧拒绝行兼容：落盘前已拒绝的行同样视为搁置，但系统入参校验失败除外。** 落盘缺口（`completedToolPartMetadata` 未写出 `permissionDenial`）导致重启前的拒绝行恢复后退化成普通 `error` 失败：`permissionDenial` 缺席、`error/output` 里是拒绝文案，但 `input` 里计划完好。桥接层对这类旧形状（工具名命中 + `status=error` + `permissionDenial` 缺席 + `input` 里有 `title/overview/plan` 任一）同样清掉失败标记：`legacyStatus` 判 `stopped`（旧行无 wire `cancelled` 可回落，`stopped` 是唯一非失败终态），`error` 置空。`input` 为空的仍是真失败，不受兼容影响。**系统侧入参校验失败（如把正文写进 `plan_text` 导致缺 `plan`）不在兼容之列**：它的 `input` 同样非空（`title/overview` 齐备），但它从未走到权限门。桥接层按框架错误码（`tool_execution_failed`）与固定签名（`inputSchema validation` / `InputValidationError`，见 `toolCallRowAdapter.ts` 的 `isSystemToolValidationFailure`）排除，只认框架字面量、不认用户反馈文案。
- **失败且没有计划内容时，渲染为通用失败工具行，而不是裸错误块。** 计划工具成功时「计划卡就是这一行」（不套 `ToolLayout`），但这条豁免只对有计划可展示的调用有意义。当调用真失败、且入参里没有 `title`/`overview`/`plan` 可渲染时（入参校验失败、被上游降级成空对象等），这一行没有任何「计划」特有的东西可展示，此时它就是一个失败的工具调用，必须复用其它工具的失败态呈现：工具图标 + 工具名 + 「failed」徽标 + 可折叠 + 失败原因 tooltip。不得只吐一个无工具名、不可折叠的裸 `Error` 块——用户看不出是哪个工具挂了、也点不开看详情。
- **失败判据必须先于内容分支执行，且内容提取层必须对真失败短路。** 失败行的报错文本与计划正文共享 `output.text`/`raw.content` 字段：不先拦截，`extractPlanToolCallContent` 的优先级链（input 空对象 → 落到 output 分支）会把报错回收成 `markdown`，全文预览分支抢先 return，失败分支永远不可达——线上已复现为「报错渲染成带可点『执行计划』按钮的假计划卡」。所以两层都要修：渲染器里 `if (errorText)` 必须在折叠卡/全文预览两个内容分支之前；`extractPlanToolCallContent` 入口对真失败源（`status` 为 `failed/denied` 或 `error` 非空）直接返回空内容，让详情面板、assistant 复制、间距判定等其他消费方也不再把报错当计划读。历史搁置的计划拒绝行到不了这两条分支（桥接层已豁免，`errorText` 恒为空），短路误伤不到它们。

- **卡片形态由调用状态决定，不由 `overview` 有没有值决定。** 三种状态各自有明确的形态：

  | 调用状态                                        | `overview`                   | 卡片形态                            |
  | ----------------------------------------------- | ---------------------------- | ----------------------------------- |
  | 流式中（`inputStreaming`，`input` 尚未解析）    | 通常已有（先于 `plan` 流出） | 折叠卡                              |
  | 定稿，`overview` 在入参里                       | 有                           | 折叠卡                              |
  | 定稿，入参里没有 `overview`（该字段之前的版本） | 没有                         | 全文渐隐预览 + 底部悬浮「执行计划」 |

  `overview` 是 schema 必填，**定稿后必然存在**；它的缺席只有「还在流式」和「旧调用」两种含义。用「有没有 `overview`」当形态判据会把这两者混为一谈，定稿瞬间就会翻牌。**历史数据回退只针对定稿且入参无 `overview` 的旧调用**，老数据不劣化，新提交不翻牌。

- **「有内容」不只看正文。** 折叠卡的成形条件是「有正文**或**有标题/概述」：模型按 `title` → `overview` → `plan` 流出，流式早期正文还没到，但标题与概述已经能让卡片成形。若要求正文在场，那一段窗口里卡片是空白的——而旧实现恰恰是靠「整句摘要当标题」来填补它的。**「查看」按钮以正文为门禁**：正文没到之前不渲染（详情面板读的是正文，此时打开是空面板），不留点了没反应的死按钮。

- **流式期间「执行计划」置为加载态且不可点。** 计划还没写完就谈不上执行，所以按钮**保留原位、保留文案**，只把右侧箭头换成 spinner（`LoaderIcon` + `animate-spin`）并加 `disabled` + `aria-busy`（仓库既有约定，见 `DeleteAllArchivedTasksButton.tsx`）。定稿后自动恢复可点。保留文案与位置是为了让状态切换不发生位移——「执行计划」的 label 同时就是发送正文（见上），不能换成「生成中」之类的新词。两种卡片形态（折叠卡与旧全文预览卡）的执行按钮适用同一加载态规则。
- **提交结果不静默：一次点击必须有一个可见结果。** 执行计划提交经 `executePlanSubmission` 返回完整提交结果（`sent` / `blocked` / `confirmationRequired`，与 composer 发送结果同构），调用方不得丢弃：
  - `sent`：走既有发送呈现（用户气泡、optimistic overlay、accepted/queued 状态），不新增第二份成功标记。
  - `blocked`：本次提交被本地条件拦下（如发送通道未就绪）时，在会话面板给出可见的失败反馈与重试入口（横幅），不得静默吞掉——用户点了按钮却没有任何反应是行为缺陷。原因文案指向既有的错误/配置入口，不新造一套诊断体系。
  - `confirmationRequired`：会话处于暂停队列确认态时，提交被暂停队列拦下并需要用户确认。确认弹窗状态由**唯一的所有者**持有（pane 级确认控制器），计划卡与 composer 输入条共用同一控制器、同一份弹窗状态；计划卡不得因为拿不到 composer 内部状态而表现为「点了没反应」。确认后继续该次冻结的提交；取消则不发送、不丢草稿、不残留加载态。
- **一次在途动作只形成一次提交。** 从点击到提交结果明确（发出、被拦下或进入确认流）期间，执行按钮进入本次动作的在途态（busy/disabled + aria-busy），重复点击不产生第二次提交；确认弹窗打开期间再次点击复用当前确认，不叠加。这是**防重复提交**，不是「提交条件未就绪」门禁——后者仍按负面边界保持不加。结果明确后立即解除在途态；accepted/queued 之后不再保持禁用（用户可以再次点击旧计划，按既有规则允许）。
- **提交反馈复用既有 pending/optimistic 机制。** 提交后的权威接受呈现走既有 pending command 与 optimistic overlay 通道，本规则只补「本地拦截类结果不再静默」的缺口，不新增协议字段、不新增全局提交状态。
- **「查看」流式期间照常可用。** 详情面板读的是投影实时值，计划还在写的时候打开也能看，且随流更新，不需要门禁。
- **卡片数据来源仍是 transcript。** 标题/概述从计划工具行的 input 读取（`extractPlanToolCallContent` 扩展返回 `title`/`overview`）；`planFilePath` 也随行下发——运行时在落盘后经 `plan_file_written` 事件补到这个字段（见 `session-plan-files.md`），不是 UI 算出来的——但卡片**不渲染**它，只透传给详情面板作复制与打开的操作目标。两侧都不读落盘文件，frontmatter 也不进 UI。
- **计划目录不是计划卡的展开态。** 状态面板、侧边栏启动器和 `ListPlans` 工具摘要打开的是会话级 `plan-directory` side-pane tab，目录数据来自 `state.sessionPlans`，详情行再按 `toolCallId` 打开现有 `PlanDetailSidePane`。`ListPlans` 的模型输出不注入目录；目录页不提供"执行计划"。
- **计划详情与目录按会话和 remote scope 隔离。** `plan-detail` 与 `plan-directory` tab 的身份包含 `workspaceKey`、`parentSessionId` 和 `remoteSessionId`；远端重连产生的新 scope 不会复用旧详情或目录 tab，详情正文仍只来自对应计划工具 transcript 行。
- **脱流到气泡末尾只属于最后一个 turn 的计划卡。** 一个消息气泡里，一次模型请求产出一条助手响应，这次响应产出的所有行共享同一个 `assistantResponseId`（`rows.ts` 的行级注释原文：「同一模型 response 的正文与工具共享此 ID」）；气泡里的**最后一个 turn = 最后一次模型请求产出的那次响应**。计划卡只有由这最后一次响应产出时，才脱流到气泡末尾显示（原位留紧凑调用记录，完整卡片统一在段末）。其余位置的计划行随过程行一起折叠，不做任何外提——中段过程里的计划调用在收起态下既不留孤儿小字行，也不在段末重复出卡。
- **段末计划行直接作为完整卡渲染，不进任何折叠桶。** Plan 档 `CreatePlan` 一成功就 `plan_created` 停轮，计划行天然落在段末。一次 product turn 被 steer 拆成多个视觉工作段时，末段没有最终正文，整段过程行默认收起；若段末计划行跟着进 history 桶，卡片会整张消失，界面上只剩一行「已工作 X」。因此段末计划行产出唯一的 `planCard`（原位即段末，不补 `planCallRecord`，也不落进 history / assistantWork 桶）；同一段里的过程行照旧折叠。

## 计划详情面板

「查看」与状态面板「会话计划」列表打开的是同一个 `PlanDetailSidePane`。它由**固定不滚的头部**与**独立滚动的正文区**两段组成，两段同套一列宽度对齐。用 flex 分栏而不是 `sticky`：根节点自己就是滚动容器，`sticky` 会和 markdown 的 margin 折叠打架。

头部自上而下两行，每行**独立降级**——字段缺席就不渲染那一行，不留空行：

1. 标题行：左侧小标签「计划」+ 图标（与折叠卡同款，复用 `planTool.panel.planTab`），右侧是操作区——「…」菜单里的「复制绝对路径 / 复制相对路径」，以及「在 {editor} 中打开」（`platform.openInEditor`，交给系统编辑器，不是应用内代码查看器）。
2. 加粗标题，与折叠卡、运行时 frontmatter 同一条优先级链：显式 `title` 优先，回退正文首个 H1/首个非空行（`getPlanDirectoryTitle`）。

**头部不渲染概述。** 概述只出现在折叠卡上（3 行截断）；详情面板是完整正文的阅读处，正文自己会讲到概述说的那件事，再顶一行只会把头部撑高。因此 `PlanDetailSidePaneTab` 与打开请求**不再携带 `overview`**——这个字段只剩卡片一个消费方。

两条配套规则：

- **正文 H1 去重。** 头部标题的来源常常就是正文首个 H1（优先级链的第 2 档），此时正文不再重复渲染该 H1；仅当正文首个非空块与标题**完全相同**时才删，其余正文逐字保留。
- **数据源仍是 transcript，路径是行级字段但不展示。** 标题取工具行 input（`extractPlanToolCallContent`）；路径取工具行的 `planFilePath`，仅供「…」复制与「在编辑器中打开」使用，不再渲染任何路径文本（运行时落盘后由 `plan_file_written` 事件补齐，优先级链最后一位：入参/输出里没有它，也不覆盖既有值）。投影窗口里找不到那条工具行时回退到打开时冻结的 tab 字段——所以 `PlanDetailSidePaneTab` 与打开请求都必须带 `title`/`planFilePath`，否则窗口滚动后头部会当场空掉。**UI 不读计划文件**：不解析 frontmatter，正文也只从工具行来。

路径复制复用 `useFileContextActions`（全应用同一份复制实现与日志，复制相对路径用行级字段按 workspace 算出的相对路径），「在外部打开」复用代码预览面板那套 `useWorkspaceOpenInEditorTarget` + `resolveWorkspaceEditorSelection`：远程工作区解不出可用编辑器时按钮禁用，不退化成用本机编辑器打开远端路径。两者都只在有 `planFilePath` 时渲染，行级相对路径在复制时按 workspace 现算，不需要新管道。

## 状态所有者与事件顺序

计划工具的**判定**只有一份实现：`packages/shared/src/zcode-protocol-v4/plan-approval.ts` 的 `isPlanApprovalToolName`（同时接受 `CreatePlan` 与历史 `ExitPlanMode`，大小写不敏感）。它必须在 shared 而不是 UI：fork 继承、计划目录、行过滤等多处都要判断"这一行是不是计划工具"，两边各写一份字面量迟早漂移。历史 `isPlanApprovalUserInputRequest` / `isPlanApprovalPendingSummary` 随交互链删除。消费方：桥接层拒绝豁免（仅历史行）、`plan-file-continuity` 的 fork 复制、`toolIdentity` 的 legacy 映射、`resolveRenderer` 的计划工具兜底。`EnterPlanMode` 不在该判定内（见 `agent-mode-axis.md`）：运行中、失败/拒绝仍按普通工具行展示；成功态只在 UI 派生层收敛为「已进入计划模式」的不可展开分隔线摘要，复用「上下文已压缩」的呈现路径。两种形态都不因计划工作流被过滤、改写或替换成计划卡。

**渲染分发走同一判定，但分发器必须双认新旧工具名。** 聊天区的行分发是三段：`resolveToolCallIdentity`（`packages/ui/src/lib/toolIdentity.ts`）解析工具身份 → `resolveRenderer`（`packages/ui/src/ToolCallBlocks/resolveRenderer.ts`）按 family 选 renderer → `renderers/switch-mode.tsx` 渲染计划卡。`switch-mode` 是 UI 的**展示 family**（`ToolCallPresentationFamily`），不属于跨端 `ZCodeToolFamily`，所以 shared 工具注册表登记 `CreatePlan` 时**只登记名字、不指定 family**——family 判空后由 UI 侧兜底接住。判定仍只有 `isPlanApprovalToolName` 一份实现，注册表与 legacy 分支都只是接入点，两者都不得写字面量：任一接入点漏认新名，family 就落到 `unknown`，行会被分发进 `FallbackToolCallBlock`（通用扳手行），卡片代码本身再正确也渲染不到。

```mermaid
flowchart TD
  A["CreatePlan 工具<br/>needsApproval:false"] --> B["handler 内落盘<br/>plan_file_written 事件"]
  B --> C["返回 approved:false 成功结果"]
  C --> D["仅 Plan 档 turnControl: plan_created<br/>停轮，档位不变"]
  D --> E["计划卡渲染<br/>查看 + 执行计划"]
  E --> L["计划卡「执行计划」按钮"]
  L --> M["onExecutePlan（SessionPane 注入）"]
  M --> N["handleSwitchMode(target)<br/>target = config.planExecuteMode ?? 'yolo'"]
  N --> O["handleSendText('执行计划')<br/>sendText.mode = target"]
  O --> P["resolveSubmittedExecutionState<br/>本回合意图 mode=target"]
```

事件顺序（提交计划）：handler 落盘 → `call-runner` 统一发布 `plan_file_written`（唯一发布点）→ v4 投影按 `toolCallId` 把路径补到工具行 `planFilePath` 上 → 仅 Plan 档工具成功结果经 `plan_created` 停轮 → 用户点「执行计划」→ 同一同步栈内先切档后发送。

事件顺序（执行计划）：按钮点击 → 按「点击旧计划时的执行目标读取优先级」得到 `target`（Plan 内取 `config.planExecuteMode ?? "yolo"`；非 Plan 取草稿/会话的 `team` / `yolo`，否则 `yolo`）→ `handleSwitchMode(target)` 同步更新 `draftConfigRef.current` → 同一同步栈内 `handleSendText("执行计划")` 由该 ref 冻结本次 submission → 提交 `sendText`；runtime 在接纳这次 submission 的 mode 后按既有写入点离开 Plan 并清空目标。

## 接口

- **判定（跨端唯一实现）**：`packages/shared/src/zcode-protocol-v4/plan-approval.ts` — `isPlanApprovalToolName(value)`（`CreatePlan` 或 `ExitPlanMode`，大小写不敏感）。`isPlanApprovalUserInputRequest` 与 `isPlanApprovalPendingSummary` 已随交互链删除。`packages/ui/src/lib/planApproval.ts` 如仍存在，只做 re-export，不再持有实现。
- **执行目标（runtime 权威）**：`ExecutionState.planExecuteMode?: "team" | "yolo"`（`packages/shared/src/execution-state.ts`）；持久化仍用 `SESSION_ENTRY_EXECUTION_STATE`；事件 `SessionModeChangedPayload.planExecuteMode?`（`apps/zcode-cli/packages/contracts/src/events/session.events.ts`）；v4 快照 `sessionConfigStateSchema.planExecuteMode?`（`packages/shared/src/zcode-protocol-v4/session-config.ts`）。投影由 `product-projection.ts` 的 `onSessionModeChanged` 写事件值、`seedConfig` 写冷启动种子；种子来源是 runtime `getPlanExecuteMode()`（`v4-bridge.ts` 的 `getSessionConfigSeed`）。UI 只读，不直接设置。
- **UI（执行入口）**：`ToolCallBlockRenderContext.onExecutePlan?: () => void`，与 `onOpenPlanDetail` 同构，由会话宿主（`SessionPane`）绑定会话与发送能力；缺席即不渲染按钮。同接口的 `planExecutionBusy?: boolean` 是规则 65 的在途窗口（提交进行中或确认弹窗开着），两个执行按钮据此禁用并转加载态，由会话宿主与 `onExecutePlan` 一同注入。
- **UI（提交结果）**：`executePlanSubmission`（`packages/ui/src/lib/planExecutionMode.ts`）在既有 target 之外回传完整提交结果（`sent` / `blocked` / `confirmationRequired`，与 composer 发送结果类型同构，异常归一为 `error` 结果）；`SessionPane` 持有结果处理与暂停队列确认控制器（`packages/ui/src/v4/composer/heldQueueSendConfirmation.ts`，弹窗渲染为 `HeldQueueSendConfirmationDialog`，全组件树唯一渲染处），`ConversationComposer` 经 `onHeldQueueConfirmationRequest` 上报冻结的继续闭包复用同一控制器，双方不再各持一份确认状态。控制器保证一次确认只继续一次（settling 期间吞重复点击）；stale 重确认以新请求整体替换；会话/快照代际切换时未决请求作废——`SessionPane` 在 `sessionId`/`workspaceKey` 变化时主动调用未决请求自带的 `cancel` 收尾并清空弹窗（settling 进行中一并复位）。作废必须由 pane 主动执行：确认的继续闭包经 `submitRef` 晚绑定、读取的是确认时刻的当前作用域，切走后留着弹窗会把旧队列命令发往新会话；draft 首发的 promotion 不带未决确认（草稿/新会话没有暂停队列），无需豁免。
- **UI（卡片渲染）**：`packages/ui/src/ToolCallBlocks/renderers/switch-mode.tsx`（计划工具行，新老工具名都走同一渲染分支）；`extractPlanToolCallContent` 返回扩展 `title`/`overview`（正文缺席时仍返回这两个字段），形态判定抽成纯函数 `isPlanToolCallInputStreaming` / `shouldRenderCollapsedPlanCard`（`packages/ui/src/lib/planToolCall.ts`），规则由单测锁定。正文提取读 `plan`/`text`/`content` 三选一，`title`/`overview` 可选读——V1 无 `title`/`overview` 的旧行零额外成本。
- **UI（流式预览字段）**：`packages/shared/src/streaming-tool-input-preview.ts` 的半截 JSON 字段白名单已纳入 `title`/`overview`/`plan`，让折叠卡的三个字段都能在 `input_end` 之前随流补进卡片。该白名单的消费方是 UI 适配层与 services 的工具名推断（只看文件路径/Edit/Write 字段），加这两个字段对后者无影响。字段**回收时机**由上一条的入参顺序决定，不由白名单决定。
- **UI（详情面板）**：`packages/ui/src/app-shell/PlanDetailSidePane.tsx`（固定头部：标题行左标签右操作 + 加粗标题；纯函数 `stripLeadingPlanTitleHeading`）；`planFilePath` 仍随行下发，仅作为「…」复制与「在编辑器中打开」的操作目标，不再渲染任何路径文本。
- **UI（tab 字段）**：`PlanDetailSidePaneTab` 与 `OpenPlanDetailSideTabRequest` 加可选 `title`/`overview`（`packages/ui/src/lib/workspaceSidePane.ts`）；状态面板的 `ConversationStatusPanelSessionPlanItem` 同步补 `overview`。
- **i18n**：`planTool.panel.view`、`planTool.panel.execute`；`planTool.panel.open`（保留为「查看」的 aria-label）；`planTool.panel.copy` / `copied` / `viewFull`（删除）。折叠卡复用同一组键，不新增。详情面板头部另加 `planTool.panel.copyPath` / `pathCopied` / `openFile`。计划批准通知的 `planApprovalRequired` / `planApprovalBody` 已删除。
- **UI（行级路径）**：`ToolCallRow.planFilePath`（`packages/shared/src/zcode-protocol-v4/rows.ts`，可选）经 `packages/ui/src/v4/toolCallRowAdapter.ts` 带进 `extractPlanToolCallContent`（`packages/ui/src/lib/planToolCall.ts`）。字段的**生产者**在运行时与 v4 投影：`plan_file_written` 事件、`AgentRuntime.listSessionPlanFileWrittenFacts` 与冷恢复合成（`bootstrap/src/zcode-protocol-v4/plan-file-hydration.ts`），全部记在 `session-plan-files.md`。
- **interaction-broker、v4 的命令与 elicitation 适配已删询问分支**；`product-projection` 的 `plan_approval` 投影分支已删除；`ElicitationDialog` 的 plan-approval 渲染分支随交互删除（组件仍被 AskUserQuestion 复用）。
- **UI（脱流判据）**：`packages/ui/src/v4/conversationTurnFlowItems.ts` — `isPlanCardToolCallRow` 认「这行是完整计划卡」，shared `resolveLastAssistantResponseId` 认「本气泡最后一次模型响应的身份」（段内最后一条非 tail 助手工作行的 `assistantResponseId`）。三者同时成立——是卡、本行 `assistantResponseId` 等于该值、且不在段末——才产出 `planCallRecord`（原位紧凑记录）与 `planCard`（段末完整卡）。本行就是段末（`row.rowId === lastSegmentFlowRowId`）时只产出唯一的 `planCard`，不补 `planCallRecord`，也不落进 history / assistantWork 桶。
- **同一判据被侧栏摘要复用。** 上述「这行是不是有效计划卡」与「最后一次响应锚点」的纯实现位于 `packages/shared/src/zcode-protocol-v4/plan-card.ts`（`isPlanCardToolCallRow` / `resolveLastAssistantResponseId`）；CLI 的 sessions-index 摘要用 `hasPlanCardInLastAssistantResponse` 决定列表圆点描边（见 `conversation-interaction-session-list-lifecycle.md` 展示规则）。不得在 CLI 或 UI 另一侧重写一套内容/失败/流式语义。锚点只看 `assistantResponseId`（来源是 transcript `assistantMessageId`），不按 UI 可见行过滤；空的 text/reasoning 占位与 `EnterPlanMode` 行只要带 id 就是新响应证据。`reasoning_phase_start` 行也以 `assistantMessageId` 为准，provider `responseId` 只在旧事件缺 `assistantMessageId` 时兜底。

## 不变量

- 计划工具判定与新旧工具名兼容的实现只有一份，放在 shared；桥接层的工具名判定复用 `isPlanApprovalToolName`，消费方不得再出现 `ExitPlanMode` / `plan_approval` 字面量。`EnterPlanMode` 的可见性不由本判定控制：运行中与失败/拒绝按普通工具行保留，成功态收敛为不可展开的「已进入计划模式」摘要，不提供展开或详情；显式 `permissionDenial` 优先于 wire status，`success + permissionDenial` 不收敛。
- **不再有任何批准询问链。** 不得把 decline、重试、pendingInteraction 槽位、通知以任何形式加回来。`CreatePlan` 恒成功，失败只可能来自入参校验。
- 计划批准永远不会在 UI 上渲染成可交互弹窗；该交互类型已不存在。
- 「执行计划」不得单独发送模式切换命令：模式必须随同一次 `sendText` 的 submission 上行，避免切档与发送之间的竞态。
- 「执行计划」提交的档位必须按「点击旧计划时的执行目标读取优先级」裁决：Plan 内只能取快照权威 `config.planExecuteMode ?? "yolo"`；非 Plan 取草稿/会话的 `team` / `yolo`，仍无法取得时用 `yolo`。不得在 UI 侧硬编码 `yolo`、不得按 `previousMode` 或历史消息推断来源；任何分支都不恢复 `readonly`。
- 计划卡本体不得再承担跳转/执行语义；两个动作各自绑定到真实按钮。
- 计划卡形态由调用状态决定：流式与「定稿且有 `overview`」都渲染折叠卡，只有「定稿且入参无 `overview`」才退回全文预览；不得用 `overview` 有没有值代替状态判断。
- 失败且无计划内容的计划工具行必须带工具身份（工具名 + failed 徽标 + 可折叠 + 原因），不得退化成无标题的裸错误块。**历史搁置的拒绝行不在此列**：它有完整计划内容，且桥接层已豁免失败标记（含旧形状兼容），天然渲染计划卡。
- 旧拒绝行兼容不得吞掉系统入参校验失败行：该行必须同样带工具名 + failed 徽标 + 原因，且 `input` 是否为空一律不影响判定（`plan_text` 现场形状的 `input` 非空，照样是失败行）。
- 不得以 `errorText` 有无决定计划卡形态：历史搁置行在桥接层之后恒无 `errorText`；不得用 reason 文案区分拒绝来源（旧 reason 可能是默认文案也可能是用户反馈）。
- 卡片形态在一次调用内不得跳变：不得出现「流式期间全文预览 → 定稿后折叠」这种翻牌。
- `CreatePlan` 入参的 provider 可见字段顺序必须是 `title` → `overview` → `plan`：短字段在前，长正文在后。顺序回退会让流式期卡片退化成「正文首行当标题」，有单测钉住。
- 流式期间「执行计划」必须不可点（加载态），不得让用户对还没写完的计划发起执行。折叠卡与旧全文预览卡两种形态都适用。
- 执行计划提交的每个可能结果（sent / blocked / confirmationRequired / 失败）都必须有可见呈现；不得静默吞掉 `blocked` 或 `confirmationRequired`。在途动作期间按钮防连点；确认弹窗状态全组件树只有一份。
- 只读视图不得出现写入性质的执行入口。
- 详情面板头部各行独立降级：字段缺席不渲染空行，不出现「undefined」或空白占位。
- 详情面板与卡片不得读计划文件：标题只来自工具行 input 与 tab 冻结值，路径只来自工具行 `planFilePath` 字段（前端不解析 frontmatter，不从文件正文取任何东西）。
- **路径与卡片同源，且只作操作目标**：卡片与详情面板取的都必须是工具行的 `planFilePath`，不得一处用投影值、另一处另算；两侧头部都不渲染路径文本。`getPlanFileLabel` 随「卡片显示文件名」一并删除（渲染层已无引用）；`getPlanPathLabel` 仍在用——「复制相对路径」的目标就是它算出的 workspace 相对路径。
- 显示层不改名，但分发必须双认：折叠卡不渲染工具名，老行显示旧名无用户可见影响，不做显示映射。工具名只在分发层做新旧双认（shared 注册表登记名字 + UI legacy 分支调共享判定 + renderer 的计划工具兜底），三处判定都走 `isPlanApprovalToolName`；不得因为卡片不显示工具名就跳过分发认领。
- 脱流判据只在气泡内部计算：以「本行 `assistantResponseId` 是否等于段内最后一条非 tail 助手工作行的 `assistantResponseId`」为准，不读「是不是整条会话的最后一轮」、不读后到的消息——新消息到达不得改变任何已有气泡的显示。
- 行缺 `assistantResponseId`（旧 snapshot、`timelineOnly`）时一律不脱流：证不出是最后一个 turn 就不优化，失败向安全侧倒。
- 段末计划卡不得落进任何折叠桶：它是一轮里唯一可执行产出，收起态必须可见；也不得为了露出它把同段过程行默认展开。展开与否由工作段自己的收起态决定，两者互不收买。

## 负面边界

- **历史数据一个字不改。** 兼容靠运行时判定（`isPlanApprovalToolName` 双认），不做一次性迁移。`plan_approval` 协议枚举值不删，老会话水合要解析。`plan_approval_feedback` 枚举保留（历史轨迹可读），但不再有生产者。
- **plan 档硬只读门禁不动。** 不改 `mode.plan.nonReadOnly` 只读规则。
- **不加 todos、name、old_str、new_str。** 执行期步骤由 TodoWrite 独立维护；每次提交写新文件、从不覆盖。
- **「执行计划」不进详情面板。** 它仍只挂在折叠卡底部；把会话发送能力与只读门禁穿到 `AnimatedSidePanePanel` 属另一条改动。
- **状态面板「会话计划」列表的渲染不动**，不喂面板任何卡片专属字段。
- **不为「提交未就绪」给「执行计划」加门禁。** 模型未选定之类的提交条件不满足时，点击与点发送按钮同义：本次不发送，不在卡片上再加禁用/加载态。（流式期间禁用是另一条规则，为的是「计划还没写完」，见产品规则。）
- **脱流不做执行按钮文案匹配**，脱流本身不新增协议字段、状态或全局标记；卡片渲染器、折叠归属与 16px / 2px 间距不随判据收窄改动。执行目标字段属于模式轴与快照配置，不属于脱流判据。
- **不删除脱流渲染路径**（`planCallRecord` / `planCard`）：同一次响应内的多个工具调用仍可能触发，本次只收窄门。
- CLI / TUI 的计划批准入口本次不补，这是已知缺口，单独排期。

## 验收场景

1. Plan 档发一条会产出计划的请求：AI 写完计划后**不出现**批准弹窗；计划卡片正常显示；工具结果成功，模型可见结果只有确认与 `Plan file: <路径>`、**不含计划全文**，无 `Permission denied`，无 failed 徽标。Ask / Agent 档直接调 `CreatePlan`：不落盘，返回可读错误指引先调 `EnterPlanMode`；这条是真实工具失败，按失败工具行展示（工具名 + failed 徽标 + 原因），**不渲染计划卡**，但同样无 `Permission denied`。
2. 计划卡片右上角显示「查看」文本按钮；点击后右侧打开该计划的详情 tab。
3. 点击计划卡片正文或空白处：不打开详情、不跳转、无任何副作用。
4. 计划卡片底部显示「执行计划」；点击后 composer 权限档位变为该计划的执行目标档位，对话里出现一条用户消息「执行计划」，AI 开始实施。
   4a. Team 档进入 Plan（`EnterPlanMode` 或从 Team 手动选 Plan）的计划：执行后档位为 Team，不是 Agent。
   4b. Agent / Ask 档进入 Plan、或新建/无来源 Plan 的计划：执行后档位为 Agent（`yolo`），不恢复 Ask。
   4c. Plan 内重启应用 / 远端重连后执行：目标与重启前一致；手动离开 Plan 后再从 Agent 进入新 Plan，执行目标为 Agent，不残留上一次的 Team。
   4d. 从 Team 执行计划后，会话档与草稿均为 Team；再点一条旧计划（当前非 Plan）：保留草稿/会话的 Team，不降为 Agent。
   4e. 非 Plan 且草稿停在 Plan / Ask（或缺失）时点旧计划：用当前会话的 `team` / `yolo`，仍无法取得时用 `yolo`；不恢复 Ask。
5. 只读/分享视图下：卡片底部不出现「执行计划」，右上角「查看」仍可用。
6. 提交带 `overview` 的计划 → 卡片显示加粗标题与 3 行内概述（无全文预览）；「查看」打开的详情仍是完整计划。
7. 历史计划（**定稿**且入参无 `overview`）→ 卡片保持全文渐隐预览渲染，不空白。
8. `pnpm typecheck`、`pnpm lint`、`pnpm architecture:check --changed` 通过；`packages/ui/test/planToolCall.test.ts`、`planDetailSidePaneTab.test.ts` 通过（`planApproval*.test.ts` 随交互链删除）。
9. 点「查看」打开详情面板：头部显示小标签「计划」与加粗标题（标题行右侧是「…」与「在 {editor} 中打开」两个按钮），**不出现概述行、不出现任何路径文本**。点「…」→「复制绝对路径」拿到完整绝对路径并提示「已复制路径」（「复制相对路径」拿到 workspace 相对路径）；点「在 {editor} 中打开」在系统编辑器里打开该计划文件（不是应用内代码查看器）。正文若以与标题相同的 H1 开头，不再重复渲染该 H1。
10. 历史计划（无 `planFilePath`）：头部只有标签、标题，复制/打开按钮不渲染，不留空位；正文照常渲染。
11. 滚动会话使该工具行离开投影窗口后仍停在面板里：头部标题与右上操作区不消失（来自 tab 冻结的 `title`/`planFilePath`）。
12. 模型还在写计划（工具调用处于 `inputStreaming`）时，卡片**在第一帧就已经是折叠形态**：标题先逐字长出（`title` 先于 `plan` 流出），随后补上灰色概述行；正文到达前后卡片外观不再变化，定稿时不发生形态跳变。**任何时候都不出现「把计划正文首行当大标题」的样子。**「执行计划」此时为加载态（spinner + 不可点），定稿后自动恢复可点，文案与位置不变。
13. 流式期间点「查看」：详情面板正常打开并随流更新计划正文。**正文尚未流出时「查看」按钮不渲染**（不是点了没反应）。
14. 计划落盘后详情面板右上操作区可用（复制/打开走行级 `planFilePath`）；卡片头部与面板头部都不显示文件名或路径。**重启应用并重开该会话**后照旧（路径来自运行时按计划目录重推导的事件），历史旧计划的操作按钮缺席且不留空位。
15. 折叠卡与旧全文预览卡的头部都不再渲染文件名：只有「计划」小标签 + 图标；详情面板头部也不渲染任何路径文本。
16. **历史拒绝行（`status=cancelled + permissionDenial`，input 完整）**：渲染正常折叠计划卡（标题+概述），有「查看」与「执行计划」按钮，**无「failed」徽标、无报错 tooltip**。
17. **旧拒绝行（`status=error`、无 `permissionDenial`、input 有计划内容）**：同样渲染正常折叠计划卡（`legacyStatus=stopped`、`error` 为空）。判据不认文案：默认拒绝文案与用户反馈文案都兼容；只有标题无正文的行也兼容。系统校验失败的排除判据生效后，真旧拒绝行仍走计划卡。
18. **入参校验失败的计划工具行**（无 `permissionDenial`、报错文本落在 `output.text` 或 `error.message`）：显示计划图标 + 工具名 + 「failed」徽标，可展开查看 `Tool input failed inputSchema validation`；**无「查看」按钮、无「执行计划」按钮、无计划卡边框形态**。夹具有两种：入参被降级成 `{}`，以及 `input:{title,overview,plan_text}` 的现场形状（`title/overview` 齐备、`plan` 缺失）——后者同样是失败行。
19. 成功态回归：折叠卡、全文渐隐预览卡、失败时的通用工具行，三者互不串形——搁置行（含旧形状）走计划卡分支（桥接层已无失败标记），真失败拦截发生在任何内容分支之前。
20. 写端回归：新计划行重启后仍是计划卡（`completedToolPartMetadata` 已写出 `permissionDenial` 的历史行走拒绝重放；新 `CreatePlan` 行恒成功，不依赖该标记）。
21. 分发回归：新会话里 `CreatePlan` 的工具行走 `resolveToolCallIdentity` 得到 `switch-mode` 展示 family、`resolveRenderer` 返回 `SwitchModeToolCallBlock`（不是 `FallbackToolCallBlock`），因此渲染出的是计划卡而不是通用工具行；九月老会话的 `ExitPlanMode` 行仍走同一条卡片分支。
22. 脱流回归：计划行与气泡内最后一次响应同 `assistantResponseId`（如同一响应里的多个工具调用）→ 原位紧凑记录 + 段末完整卡，两者不重复；计划行属于更早的响应、其后还有别次响应产出的工具行与最终正文（长会话形态，即统计标题下不该插队的场景）→ 不脱流，计划行落回过程桶，收起态只有统计标题与最终正文，无孤儿小字行、无段末重复卡；Plan 档段末计划行只产出一份可见的完整卡、不补原位记录；**同一轮被 steer 拆成多个工作段、末段没有最终正文、只以 `CreatePlan` 收口时**，末段过程行默认收起，段末计划卡仍直接可见（不能跟着进折叠桶，也不能因此把前几段展开）；行缺 `assistantResponseId` 时同样不脱流。
23. `EnterPlanMode` 成功调用在时间线与公开分享页收敛为不可展开的「已进入计划模式」分隔线摘要，不显示工具名、「已执行」、展开按钮或详情；运行中 / 失败 / 拒绝仍以普通工具行出现并保留状态，`success + permissionDenial` 也按显式拒绝保留为普通工具行，不会被计划卡替换；同一回合随后的 `CreatePlan` 仍渲染独立计划卡。
24. 提交反馈：正常提交后出现用户消息「执行计划」；被本地条件拦下时面板出现可见失败反馈与重试入口，不再无反应；会话处于暂停队列确认态时点击执行，弹出与 composer 提交相同的确认弹窗——确认后继续发送、取消后既不发送也不丢草稿。
25. 在途防连点：一次点击形成的提交在结果明确前重复点击不产生第二次提交（按钮 busy/disabled + aria-busy）；确认弹窗打开期间再次点击复用当前确认；流式定稿后按钮恢复可点；accepted 后再次点击旧计划按既有规则允许（不被永久禁用）。
