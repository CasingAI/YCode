# Spec: 工作段工具与思考总览

## 目标

在会话工作段的“已工作 X”状态行中，紧接工作时长显示两个聚合指标：

```text
已工作 1 时 18 分 · 工具 7 次 · 思考 18 秒
```

工具来源统一按正式工具调用计数；子代理委派本身算一次工具调用，委派会话内部以及更深层子代理的工具调用和思考耗时继续合并到总数。

## 产品规则

- 指标属于当前 `TurnWorkSegment`，不是整个 session 或整个 product turn；guide 产生的多个工作段分别统计。
- 工具次数按唯一 `ToolCallRow` 计数，终端、MCP、读取、编辑、浏览器、CUA 和其他工具不再按类别拆分。形成正式 `ToolCallRow` 的失败、取消和权限拒绝调用也计数。
- Agent/Task/subagent 委派对应的 `ToolCallRow` 计一次；配对的 `SubagentRow` 不再额外计数。子会话中的正式 `ToolCallRow` 以及嵌套子代理的调用递归合并。
- 思考耗时为所有有效 `ReasoningRow` 的 `durationMs` 之和，父会话和后代会话都计入。并行子代理按各 reasoning 区间累加，表示累计实际思考量，不表示 wall-clock 经过时间。Responses 的明确空思考阶段与其后续真实摘要合并为同一行，只按该行阶段窗口计一次，不另加被关联 reasoning part 的时间。
- `durationMs` 缺失且行已结束时不得猜测结束时间；运行中由 projection 提供当前有效耗时。空文本但有有效耗时的 reasoning 仍计入思考耗时——状态行答的是「花了多久思考」，展开区的「思考 N 次」答的是「用户看见几段思考」，两者口径本就不同（见 [`reasoning-duration.md`](./reasoning-duration.md)）。
- 聚合按 `sessionId + toolCallId` 幂等，迟到、重复和并发更新不能重复计数或使总数回退。子代理终态后冻结其已知用量。
- **运行中的子代理按节拍回传累计用量**：子代理执行期间，父工作段状态行必须随子代理的工具调用与思考闭合实时递增，不能冻结在「只有父侧 Agent launcher 那一次」直到子代理结束。终态数字是权威值，运行中的数字是它的单调前缀。
- 新 usage 字段是可选的。旧 snapshot 缺少字段时只显示当前段可证明的直接统计，不为了补齐子代理数据发起额外会话订阅。
- **「未知」不等于「0」**：任何一层拿不到可证明的用量时都缺席该字段，不补 0。否则重启后冷恢复会把终态前没统计到的子代理显示成「工具 0 次」。`AgentFailedOutput` / `AgentCancelledOutput` 的 `totalToolUseCount` 因此是可选字段。
- **两个用量字段各自独立、可缺**：`WorkSegmentUsage.toolCallCount` 与 `reasoningDurationMs` 均为可选。不发 reasoning 事件的模型/子代理上报的载荷天然不含 `totalReasoningDurationMs`——此时工具数必须照常计入表头，缺席的推理字段保持缺席，不得写成 0。反之只有推理时长、没有工具数时同理。两个字段都没有才算完全未知，整段 `usage` 缺席。
- **每一项独立隐藏**：工具次数为 0 就不显示该项，思考耗时为 0 也不显示该项；两项都为 0 时整段隐藏。0 次工具和 0 秒思考都不是对「做了多少事」的回答，显示出来只会让人以为统计坏了——工作段在 agent 轮次开始时就已经存在，那个时刻显示一行零值尤其容易误读。
- **三个终态都显示工时，只换状态词**：running 显示 `工作中 {duration}`、completed 显示 `已工作 {duration}`、interrupted 显示 `已停止 · 工作 {duration}`。取消是正常收口路径——`TurnComplete` 的 `cancelled` 与 `success` 走同一处 `upsertTurnHeader`，同样给 header 写 `endedAt`、给末段 `workSegments` 写 `activeMs`，所以中断段本来就带权威工时，没有理由把它藏起来。只在 `durationMs` 缺失（旧 snapshot、冷恢复窗口）时才回退裸词 `chat.history.stopped`；缺失就是缺失，不补 0、不拿本地时钟推算。

## 所有权与时序

递归 usage 分两层归属，缺一不可：

- **`core/subagent/runner.ts` 负责单个 child session 内部**的统计，并把嵌套子代理的合计（`SubagentStopped` 载荷里的 `totalToolUseCount` / `totalReasoningDurationMs`）递归进本 child 的合计。成功、失败、取消与运行中进度统一上报**整个 child session 的累计值**：成功路径与失败/取消一样通过 `readChildSessionEvents` 端口回读子会话已落库事件，读不到时回退本次 `childResult.events` 的直接统计。已知边界：回退值是单次运行值，父侧按累计口径处理会少算，不回退不猜测。
- **运行中进度也由 runner 负责**，口径与终态共用同一对 `resolveSubagentToolUseCount` / `resolveSubagentReasoningDurationMs`，因此直播数字与终态数字按构造一致。触发源是子代理自身的每条事件（`reportActivity`），经 1500ms 节流后由 `SubagentProgress` 事件上报父会话；累计值未变化时不发事件，空闲子代理不产生任何写入。projection 不轮询、不订阅 child session，进度事件与终态事件走同一条 `emitParentEvent` 通道。
- **子代理的工具计数是 scheduled 语义，不是 completed 语义。** `TurnComplete.toolCallCount` 在工具进入执行器之前累加（`turn-model-step.ts` 的 `state.toolCallCount += executableToolCalls.length`），而 `ToolCallRow` 也正是由 `ToolCallScheduled` 创建。运行中读数走不到 `TurnComplete`，必须落到兜底分支，该分支同样按 scheduled 语义计数：把 `ToolCallScheduled` / `ToolCallStarted` / `ToolCallResult` / `ToolCallError` 四类事件的 `payload.toolCallId` 收进 `Set` 去重后取大小。四类都在，缺 `ToolCallScheduled` 的旧 transcript 形态靠其余三类兜住；缺 `toolCallId` 的事件跳过，不猜。**只数结果事件会让并行工具的数字等到最慢那个跑完才跳**——子代理界面早已出行，父状态行却不动，用户看到的是"外面不同步"。
- 由此产生一条已知边界：有工具 `Scheduled` 了但没真正进执行器（被自动化上限截断、启动失败等），运行中会数它、终态 `TurnComplete` 不数。projection 的 `max` 单调守卫会让终态无法向下修正，偏高 1~2 会留着。权限拒绝的工具不受影响——它在两条路径里都算，因为 `executableToolCalls` 在权限闸门之前累加。这条边界不额外开分支修复。
- **CLI `ProductProjection` 负责会话内归属与合并**：把 child 上报的合计按发起调用的行回写，再合并到 `TurnWorkSegment.usage`。父 snapshot 不内嵌 child rows，projection 也不订阅 child session。进度事件与终态事件的合并口径必须一致：都经同一份逐字段 `max` 单调守卫——中途读数与终态读数来自不同事件序列，取 max 才能同时满足「不重复计数」与「不使数字回退」。进度事件不写 `endedAt`、不改 `status`。
- **用量按子代理运行归属到发起该运行的工作段**。一次运行由父侧工具调用发起；`SubagentRow` 始终保持派生时的 `turnId` 与 `parentToolCallId`（UI 关联不迁移），用量跟着发起调用的行走：
  - **Agent 调用发起的首个运行**：累计值写入 `SubagentRow.usage`，计入 Agent 调用行所在工作段；该段的 `TurnWorkSegment.usage` 另含 launcher 这一次工具调用。
  - **SendMessage 续跑（`SubagentSpawned.resumed === true`）**：projection 在该事件到达时记录该 agent 的累计基线（上一次运行结束时的累计值）与发送调用 id。此后该 agent 的上报按「累计值 − 基线」得到本次运行的增量，逐字段 `max` 写入该 SendMessage 的 `ToolCallRow.delegatedUsage`，计入发送工具行所在工作段。续跑运行期间**不再改写 `SubagentRow.usage`**，同一份工作不会同时计入两轮。
  - **终态推进基线**：运行终态到达时把基线推进到终态累计值；迟到的进度事件增量恒为 0，既不回退也不重复计数。下一次续跑以新的基线重新起算。
  - **基线未知不写增量**：读不到前序运行的累计值时，增量字段保持缺席，不按 0 起算。
  - **投递给运行中子代理不发起新运行**：该运行仍按发起它的那次调用归属；SendMessage 自身仍计 1 次工具调用。

```text
父 Turn N（派发轮）                          父 Turn N+1（SendMessage 续跑轮）
─────────────────────                        ─────────────────────────────
Agent 调用行（计 1 次）                          SendMessage 调用行（计 1 次）
  └─ SubagentSpawned（turnId=N）                  └─ SubagentSpawned(resumed, turnId=N+1)
child 运行 1 → 累计 C1                                projection 记基线 C1 + 发送调用 id
  └─ SubagentRow.usage ← C1（之后不变）              child 运行 2 → 累计 C2
                                                      └─ 增量 C2−C1 → ToolCallRow.delegatedUsage
表头 N = 直接工具 + C1                               表头 N+1 = 直接工具 + 1 + (C2−C1)
```

UI 只读取工作段摘要，不读取全局 store、不打开 child session、不重新累计。

```text
child session 事件 → runner 递归合并（含嵌套子代理合计）→ terminal output / SubagentStopped
                                                                        ↓
父会话 rows ─────────────→ ProductProjection 幂等聚合 ─────────→ SubagentRow.usage
                                                                        ↓
                                                          TurnWorkSegment.usage
                                                                        ↓
                                                    conversation snapshot / delta
                                                                        ↓
                                                  Desktop / Web / Share 只读展示
```

`transcript-hydration` 必须使用同一套规则重建直播和冷恢复数据。分享投影只保留聚合数字，不公开 child rows、`childSessionId` 或子代理内部输入输出。

### 冷恢复批量重放的收口不变量

- **批量期间跳过逐事件 usage 物化**：冷恢复把整段历史重放进未发布的候选投影（`beginHydrationReplay → applyHydrationEvent×N`）时，结构 delta 照常推进候选快照，但工作段 usage 不逐事件重算。中途 usage delta 本来就不会发布给任何客户端——批量成功后 delta log 清空、改走 snapshot recovery 边界——逐事件全窗口重算只对大会话制造 O(事件数×行数) 的同步停顿，是纯浪费。
- **收口统一重算一次**：`completeHydrationReplay` 在候选快照上（accumulator 仍存活时原地写入）从最终行集合强制重算全部 turnHeader 的 `workSegments[].usage`。该重算是派生物化，与 command row actions 同规：不经 `attachRevision`、不递增修订号、不产生独立 delta 发布。
- **终态逐字段一致**：同一事件序列，直播逐事件收敛与冷恢复收口重算后，所有 turnHeader 的 `workSegments[].usage`（`toolCallCount` / `reasoningDurationMs`）必须相等。usage 由最终行集合唯一决定，两条路径只允许在不发布的中间态上不同。
- **运行中思考耗时的时刻口径**：`durationMs` 缺失且行仍在 streaming 时，耗时取「触发重算那一刻」的事件时间；直播用当前触发事件时间，冷恢复收口用最后一条事件时间。已闭合行带 `durationMs`，两条路径同值——等价性断言只对已闭合行成立。
- **严格回退路径不受益**：批量路径体积校验失败时走逐事件 `ingest`（live 语义），usage 逐事件物化照旧；该回退是慢路径保护，不改变正确性。

### 直播逐事件物化的增量契约

- **逐事件物化按受影响轮次增量计算**（性能契约见 `long-conversation-performance.md`）：projection 维护 turn→行 的索引（与 hydration accumulator、rowIndexById 同生命周期），事件到达时只对其实际写入的轮次重算 usage，不遍历全部历史行。委托归并、reasoning 求和、工作段拆分与重叠归属的计算规则不变——增量的只是参与计算的行集合。
- **索引与快照同步演进**：hydration replay 的可变 accumulator 期间索引随写入原地更新；候选被接受或克隆时索引随行集合一致迁移，不允许出现指向已替换行对象的 stale 引用。拒绝（校验失败回滚）后索引与快照一同恢复，零污染。
- **收口重算保持整窗**：`completeHydrationReplay` 的收口重算维持「全部 turnHeader 一次统一重算」不变，但按轮分组参与——每个 turnHeader 只遍历自己那一轮的行，不构成 headers×全部 rows 的乘积。
- 等价不变量不变：同一事件序列，逐事件增量物化与收口整窗重算的最终 usage 逐字段一致（`workSegmentUsageHydrationEquivalence` 测试继续钉住）。

## 接口

- `packages/shared/src/zcode-protocol-v4/rows.ts`
  - 新增 `WorkSegmentUsage` schema/type。
  - `turnWorkSegmentSchema.usage` 与 `subagentRowSchema.usage` 均为可选非负整数/毫秒字段。
  - `toolCallRowSchema.delegatedUsage` 为可选 `WorkSegmentUsage`：承载该调用（SendMessage 续跑）发起的那次子代理运行的用量增量；普通调用不带该字段。
  - `SubagentRow.usage` 不包含父侧 launcher；`TurnWorkSegment.usage` 包含直接工具、launcher、`delegatedUsage` 和 descendant usage。
- `apps/zcode-cli/packages/contracts/src/events/session.events.ts`
  - 新增 `SessionEventType.SubagentProgress`，载荷字段与 `SubagentStopped` 对齐（`agentId` / `childSessionId` / `totalToolUseCount` / `totalReasoningDurationMs`），使两者共用 `resolveSubagentRowUsage`。
  - 该类型不是瞬态事件：进度要进冷恢复，分类为 **memory-only 权威**（`cold-event-merge.ts` 的 `MEMORY_ONLY_EVENT_TYPES`）。durable transcript 只从 Agent tool output 合成终态 `SubagentStopped`，从不合成进度事件；归进 `TRANSCRIPT_DERIVED_EVENT_TYPES` 会被冷恢复压制，重启后运行中的数字退回「只有父侧 launcher 那一次」。
- `apps/zcode-cli/packages/core/src/subagent/runner.ts`
  - `resolveSubagentToolUseCount` / `resolveSubagentReasoningDurationMs` 负责 child session 内部统计，两者都递归累加嵌套 `SubagentStopped` 的合计，口径对称。
  - `recoverSubagentUsage` + `ExploreSubagentPortOptions.readChildSessionEvents`：失败/取消终态回读子会话已落库事件；读不到返回 `undefined`。
  - `runAgentToCompletion` 在子代理挂起期间挂节流上报闭包，由 `reportActivity` 驱动，值未变不发事件，终态与异常路径收尾。
- `apps/zcode-cli/packages/contracts/src/tools/agent.ts`
  - `AgentFailedOutput` / `AgentCancelledOutput.totalToolUseCount` 可选（成功路径仍必填）。
- `packages/ui/src/v4/conversationWorkSegmentUsage.ts`
  - 提供统一计数、兼容旧 snapshot 的 direct fallback 和状态行格式化纯函数。
- `ConversationTurnGroup` 与 `ConversationShareReadonlyTimeline`
  - 在原有工作状态行中追加 `工具 N 次 · 思考 Y`，不删除或替换展开区的详细过程摘要；每个为 0 的指标各自隐藏，两项都为 0 时整段不渲染。
- 中英文 locale 增加对应文案。

## 验收场景

1. 一个工作段有终端、MCP、编辑共 4 次工具调用和 12 秒 reasoning，显示 `工具 4 次 · 思考 12 秒`。
2. 父段直接调用 2 次、父 Agent 委派 1 次、child 内部调用 3 次，父 reasoning 10 秒、child reasoning 20 秒，显示 `工具 6 次 · 思考 30 秒`。
3. grandchild 的用量进入 child，再进入 parent；工具次数与思考耗时两条口径都必须递归，缺一不可。同一 child usage 重放两次不会重复，父先终态时 child 后到达也不会使数字回退。
4. 子代理失败或取消时，已产生的正式工具和 reasoning 计入，未发生的调用不推断；回读不到子会话事件时终态与事件都不带用量字段，不落盘伪造的 0。
5. 旧 snapshot 没有 usage 字段时显示可证明的直接统计，且不发起 child session 请求。
6. 分享页显示同一聚合数字，但不包含 child rows、childSessionId 或子代理内部内容。
7. 窄屏保留两个指标，不通过隐藏数据解决宽度问题；现有详细过程摘要的折叠行为保持不变。
8. 工具 0 次、思考 2 秒时显示 `已工作 7 秒 · 思考 2 秒`，不出现「工具」字样；工具 2 次、思考 0 秒时同理只显示 `工具 2 次`；两项都为 0 时状态行不出现这两个指标。
9. 子代理**运行中**：父工作段状态行的工具次数与思考耗时随子代理的工具调用与思考闭合递增，不冻结在「工具 1 次」直到子代理结束。子代理结束后，数字与展开区可见过程之和（父侧 launcher 单独计 1）对齐。
10. 空闲子代理（无新事件）持续十秒以上：状态行数字不变，父会话事件流中没有新增 `SubagentProgress`。重复投递同一条进度事件幂等；进度事件的数字之后到达的终态数字覆盖，不回退。
11. 用户中途点「停止生成」：状态行显示 `已停止 · 工作 1 分 12 秒 · 工具 N 次 · 思考 Y`，与运行中的 `工作中 1 分 12 秒` 结构一致；桌面端与分享只读页文案相同。
12. 中断轮次拿不到 `durationMs`（旧 snapshot、冷恢复窗口）：回退裸词 `已停止`，不追加「· 工作」，也不把缺失的工时补成 0。
13. 子代理只上报工具数、不产生任何思考事件时，父表头照常显示 `工具 N 次`，不出现思考项；反之只有思考耗时、工具数为未知时，照常显示 `思考 Y`，不出现工具项。缺席字段永不写 0。
14. 子代理进度/终态载荷两个用量字段都没有时，不产生 `usage`，不改写已有统计，不落盘伪造的 0。
15. 同一事件序列经直播逐事件收敛与冷恢复批量收口后，所有 turnHeader 的 `workSegments[].usage` 逐字段一致——含单字段缺席形态（缺席对缺席、值对值）。
16. 单轮只调用了 SendMessage 时，表头出现工具项且数字正确：SendMessage 自身 `ToolCallRow` 计 1，叠加该轮子代理新增用量。跨轮续跑同样成立：子代理在 Turn N 由 Agent 发起并在 N 内结束，Turn N+1 用 SendMessage 续跑同一子代理并等待其完成，则 N 的表头只含首个运行用量，N+1 的表头 = 1 + 本次运行增量，两段之和等于子代理累计用量；子代理行仍留在 Turn N，其 `usage` 在续跑期间不变。

## 负面边界

- 不修改现有 `explore / terminal / changes / reasoning` 过程折叠分类。
- 不把 `SubagentRow` 作为第二次工具调用；不把旧 session store 的 token 或 cost 字段接入这里。
- 不在 React 组件中订阅、轮询或递归加载子会话。
- 不把 child rows 嵌入父 snapshot，不新增公开 usage row kind。
- 不改变既有 owner/lease、stale run、command admission 或工作段边界协议。
- 不用客户端本地时钟推算 streaming 耗时：协议时间戳一律是 CLI 时钟。
- 不动子代理工具事件镜像白名单（`tool-event-mirror.ts` 的 ToolCall + Permission）：其中不含 reasoning，补进去会让主时间线显示 child 的 Read/Bash，那是已修复过的错误行为。
- 不把 `SubagentProgress` 加进 TUI 子代理目录的 `DIRECTORY_EVENTS`：该集合触发目录重扫，秒级进度事件会让它持续抖动。
- 不改终态口径：`SubagentStopped` 三态输出、`recoverSubagentUsage` 的失败/取消回读、`AgentFailedOutput` / `AgentCancelledOutput` 的 optional 用量字段全部保留。
- `WorkSegmentUsage` 不扩字段：本次只有 `toolCallCount` 与 `reasoningDurationMs`，不引入 token 或 cost。
- 不新增子代理行 kind，也不给 `SubagentRow` 增加第二个用量字段；续跑增量只落在发起调用的 `ToolCallRow.delegatedUsage` 上。
- 不把 `delegatedUsage` 写进子代理镜像白名单或 child rows：父投影仍只消费生命周期事件与进度/终态载荷。

## 验证

- `pnpm architecture:check --changed`
- `pnpm typecheck`
- `pnpm lint`
- `pnpm fmt:check`
- 定向运行 shared protocol、bootstrap projection/hydration、UI work segment、分享投影、reasoning duration 和 turn summary 测试。
- 使用现有 Desktop/Web 渲染或 E2E 入口检查桌面、手机宽度和分享只读页；当前 checkout 没有可用 E2E runner 时如实记录限制。

## 未覆盖 / 已知取舍

- 工作段状态词的三支判定留在 `ConversationTurnGroup` 与 `ConversationShareReadonlyTimeline` 两个组件内，没有抽公共纯函数。两者是同一段逻辑的拷贝，改文案必须两处同步——本规则缺失正是漏改一处留下的症状。统一留待单独改动，不在本次顺带重构。
- 因此 interrupted 态的**实际渲染结果**没有自动化覆盖：仓库没有 React 渲染测试基建（无 vitest / playwright，也没有包定义 `test` script）。单测只覆盖语言包模板与 `formatConversationWorkDuration` 的前提，实际文案靠手动验收。
