# Spec 附表：无界历史读取入口清单

本文件是「超大会话全链路治理」的可核对入口清单（总纲见 `long-conversation-performance.md`）。它逐项登记当前生产代码中会整包读取会话历史或事件的调用点、实际使用的字段、迁移目标与状态；结项条件是下表每项关闭，或进入文末「显式批处理登记表」并写明所有者、无界理由与守门豁免。清单以 2026-12-11 全仓检索为准（`.messages(` 生产调用 50 处、事件 `getEvents(` 生产调用约 30 处），行号是登记时快照，复核时用检索命令重新定位：

```text
rg -n "\.messages\(" apps packages --glob '*.ts' --glob '!**/dist*/**' --glob '!**/*.test.*' --glob '!**/test/**' --glob '!**/tests/**'
rg -n "getEvents\(|getEventsAfter\(" apps packages --glob '*.ts' --glob '!**/dist*/**' --glob '!**/*.test.*' --glob '!**/test/**' --glob '!**/tests/**'
```

## 分类与目标能力

- **点读 / 存在性**：只用一条消息或一个布尔。目标：仓储点查（`messageWithParts`、按锚点/元数据的查找、存在性查询），禁止整包后 `find`。
- **尾窗 / 范围页**：只用尾部、锚点之后或指定集合。目标：`messagesPage`（SQL 内定序裁剪后解码；提供 `messageIds` 时键查询按 id 分批 IN 点查成员集并用与 `messages()` 逐字一致的比较器重排，不扫全会话键）。
- **ID 范围**：只需要有序 ID 集合或区间。目标：`orderedMessageIds` + SQL 范围/序位查询。
- **索引派生事实**：只需要模型、标题材料、可见性、搜索正文。目标：`sessionIndexFacts`（Agent 侧派生，协议不传原始 `messages`）。
- **计数**：只需要条数。目标：`sessionMessageCounts`。
- **显式批处理**：确实需要遍历全部历史（分叉拷贝、导入、修复、完整分享/导出）。目标：流式或分批执行，内存峰值不随历史增长；逐项登记在文末，不使用无界数组接口作为常规路径。

## `messages()` 调用点登记

| # | 调用点 | 实际使用字段 | 分类 | 目标能力 | 状态 |
|---|---|---|---|---|---|
| 1 | `contracts/src/tools/history-query.ts` HistoryRead | 全部消息拼段、工具计数、分页渲染 | 尾窗/范围页 | 按段游标的文本页（只读 text 片段）+ 工具计数窄查询 | 已完成：改走仓储 `historyTextPage`（两遍有界读、段序按消息稳定序重排），无能力返回明确局部错误、禁止全量回退；与 `buildTurns`/`renderTurnsPage` 真源差分测试通过（`boundedMessageReads`、`session-history-tools`）；`maxChars:0` 仍按默认 24000 字符有界分页 |
| 2 | `contracts/src/tools/history-query.ts` HistorySearch 无旁路回退 | 全部消息拼段搜索 | — | 删除全量回退；无 `historyTextMessages` 时返回明确局部错误 | 已完成：删除内存全量回退分支；无 `historyTextMessages` 返回 `failed` 局部错误，下推窗口与段号坐标经差分测试等价 |
| 3 | `core/src/runtime/methods/promote-orphaned-user-input.ts` | 按 `anchor.sourceCommandId` 查重一条 user 消息 | 点读 | `findUserMessageIdBySourceCommandId` | 已完成：改走窄查点读（缺能力时 null 即未命中） |
| 4 | `bootstrap/src/zcode-protocol-v4/assistant-feedback-persistence.ts` | 按 messageId 找一条 assistant 并改 metadata | 点读 | 既有 `messageWithParts` | 已完成：改走 `messageWithParts` 点读 |
| 5 | `bootstrap/src/app/workflow-actor-transcript.ts:55` | 只要消息总数 `.length` | 计数 | `sessionMessageCounts` | 已完成：计数改存储层计数窄查（落库全会话口径不变，与前缀复制及 core 重水化三处同口径）；源不足校验改尾窗存在性、目标幂等跳过改尾窗取第 N 条，缺窄查能力 fail-closed |
| 6 | `adapters/.../sqlite-session-store.ts` `transitionSharedContextImport` | 按 `metadata.contextId` 找一条消息 | 点读 | `findMessageIdByMetadataValue` + `messageWithParts` | 已完成：事务内点查改状态，语义不变 |
| 7 | `core/src/runtime/methods/stable-fork-boundary.ts` | boundary/start 定位、有序 ID 区间、前缀 ID 集合 | ID 范围 | `orderedMessageIds` + 点读 boundary | 已完成：点读 exact segment + id 列定序切段，前缀判定前序位；缺窄读能力保留全量回落（旧 adapter/test double） |
| 8 | `core/src/runtime/methods/session-title.ts` `hasEditedFirstVisibleUserQuery` | kept 集合中是否存在可见真实 user 消息 | 存在性 | `hasVisibleRealUserMessageAmong` | 已完成：改走存在性窄查，缺能力回落全量 |
| 9 | `core/src/runtime/methods/session-title.ts` `buildSessionTitleRegenerationMaterial` | 最新可见 user 锚点 + 向前回填 1200 字符文本 | 尾窗/范围页 | 尾部文本页（只读 text 片段，倒序分页直至预算满足） | 已完成：`messagesPage` 尾窗逐页回填至预算满足；缺能力回落全量，锚点/回填语义不变 |
| 10 | `bootstrap/src/zcode-protocol/server-operations.ts:4045`（`readSessionMessages`） | 旧协议 read/messages/events 与索引快照的共同源 | 尾窗/范围页 + 索引事实 | `messagesPage`（按 active ID 集）/ `sessionIndexFacts` | 部分完成：显式 `messageLimit` 源端尾窗 + 快照派生窄查（`sessionSnapshotDerivedFacts`，ack 存储层排除）；`resolveTurnMessageId` 已改分块扫描（`resolveTurnMessageIdBounded.test.ts`）；read/resume/subscribe 缺省未传上限时按 200 条源端取尾窗并回填协议 `history`（与显式上限共用尾窗实现），`session/messages` 无 `limit` 同样按缺省 200 条源端取尾窗收敛（显式 `limit` 优先，确需全量必须显式传 `limit`）；动作 ACK（fork/compact/goal/setModel/setThoughtLevel/setMode 等）经同一通用快照进入缺省口径，stop 只回空对象不内联快照；`resume` 激活材料仍登记残留（见长会话 spec「旧协议快照有界口径」），快照事件材料已按 E1 改分块与类型窄查 |
| 11 | `bootstrap/src/zcode-protocol/server-operations.ts:1994` 任务索引回源 | 标题、最近模型、可见性、搜索正文 | 索引派生事实 | `sessionIndexFacts`；协议删除 `messages` | 已完成：协议删 `messages` 改 `indexFacts`（latestModel/hasUserVisibleContent/hasCompletedVisibleAssistantTurn/derivedTitleText/searchableText 均带上限）；Agent 侧按活动分支 id 集调 `sessionIndexFacts`，store 缺能力直接抛错拒绝无界回源；Host 标题/可见性/搜索/模型四处派生改走派生事实；仓储、bootstrap 轻读、Host 对账三层等价测试通过 |
| 12 | `core/src/runtime/helpers/project-memory-extraction.ts:53` | 调度器评估用持久快照（按边界前缀截取后喂给游标/直写/正文判定） | 显式批处理（收窄） | 按上次抽取游标 + 稳定回合增量 + 字节预算；未迁移前登记豁免并限制发送字节 | 已完成（快照侧）：从活动分支 id 前缀分块读并含边界行，与旧整包前缀逐项一致；调度器只看游标之后增量的游标语义不变。执行侧发送给抽取模型的运行时上下文仍是内存事实本身，本批不收窄，继续按 #12 登记在案 |
| 13 | `core/src/tool/handlers/task-output.ts:199` | 子会话最近 assistant 文本 + tool part 总数（持久终态快照） | 尾窗文本 + 分块计数 | 自尾向前分块找首条 assistant 文本、逐页累加 tool 计数 | 已完成：`messagesPage`/`orderedMessageIds` 分块扫描与旧整包倒序+累加逐项等价；缺窄查能力保留整包回退（旧替身兼容），生产 store 走分块路径 |
| 14 | `core/src/runtime/helpers/compact-preservation.ts:21` | 压缩保留轮次材料（尾部分组后只读保留轮次范围） | 显式批处理（收窄） | 只读保留轮次范围 | 已完成：先在 id 集上定保留轮次范围，再分块读该范围；整包读与回落分支已消除，缺窄查能力 fail-closed |
| 15 | `core/src/runtime/methods/rewind-message.ts:204/:462` | 分支前缀、锚点定位、被剪后缀、派生重建双集（timeline/provider） | ID 范围 | `orderedMessageIds` + 序位范围 | 已完成：计划走 id 集定位 + 点读目标行 + 分块水合 kept 前缀；派生重建按 timeline 集喂 readFileState、provider 集（含保留段克隆）水合历史，cache 走 `sessionSnapshotDerivedFacts` 窄链成员集，缺窄查能力 fail-closed |
| 16 | `core/src/runtime/methods/resume.ts:120/:182` | 冷恢复权威材料 | 显式批处理 | 代次有界读取器（见 `cold-resume-material-dedup.md`）订阅即唤起、唤起自最后一个有效 compact boundary 起分块读入（保留段例外回读），无有效压缩超预算走既有有界输入策略；补投后按升格 id 窄刷新、compact 修复只读 compaction part 子集 | 已完成（Todo 9b，`8238172df`；冷恢复一遍解码批次）：同一恢复代次每条消息只解码一遍，读文件状态/记忆水合/provider 归约共用同一页序；cache 聚合与 usage 尾候选在内存材料上算出后同代次交付桥接层，仓储派生窄链只在内存不可用时回落 |
| 17 | `core/src/runtime/methods/events.ts:611/:694` | `rebuildProjection` 全量事件折叠与消息配对（时间线活动尾段、timing part 定位） | 显式批处理 | 已知 base 上增量折叠；异常恢复走检查点/事件页 | 已完成：`rebuildProjection` 改运行时增量折叠缓存（缓存基点保证已折叠序号连续、增量事件序号连续无缺口才增量折叠，缺口整段回退全量重折叠，与 `reduce(getEvents())` 逐事件等价）；时间线活动与 timing 两处改自尾向前分块扫描/定位，与旧整包逐项等价。瞬态事件注释已按实际 reducer 消费纠正（`StreamingToolLedgerUpdated` 台账无清理，增量缓存保留已折叠事实）。事件读的分页/类型过滤仍属 E2/E3 登记残留 |
| 18 | `core/src/runtime/methods/session-fork.ts` | 副屏、legacy、稳定分叉和输入前分叉 | 显式批处理 | 冻结边界、后台分批、原子发布 | 已完成（主分支流水线与内存峰值）：三个原子入口只冻结有序 ID 集，Core 第一遍按页收集身份与派生事实、第二遍按页克隆经 `messagesSource` 交存储层边拉边分批暂存，存储层流式复核引用闭合后原子发布；legacy 路径保留分块组装。子代理检查点历史仍按检查点快照整包复制，属检查点恢复路径登记项；Todo 4 进程内隔离证据（120/300 MiB 车道基准与 transport 屏障）已取得，独立进程真实 stdio E2E 待补测（见登记表分叉行） |
| 19 | `core/src/runtime/methods/workspace-fork.ts:111` | 工作区 fork 的父会话材料 | 显式批处理 | 同 #18 | 已完成（core 侧组装峰值）：改 id 集定位 + 分块读，与 #18 同口径；存储层复制仍为显式批处理登记项 |
| 20 | `core/src/runtime/methods/turn.ts:511` | shared_context 导入回源读取（按 metadata.contextId 找一条 user 消息取正文） | 点读 | `findMessageIdByMetadataValue` + `messageWithParts` 点读并复验 user/source | 已完成：点查 id 后点读一条并复验 `role==="user" && source==="shared_context"`，与旧整包 find 首命中等价（同一 contextId 只落一条导入消息）；缺窄查能力视为未命中走说明注入，禁止整包回退 |
| 21 | `core/src/runtime/methods/turn-resume.ts:179` | 失败轮定位与续跑材料（失败轮序位、组装续跑消息） | ID 范围/点读 | 点读 + 分块正序扫描替代整包 | 已完成：存储层失败轮定位用点读 + 分块正序扫描，纯函数保留作预言机对照 |
| 22 | `core/src/runtime/methods/workspace-checkpoints.ts:211/:343` | checkpoint 对应消息定位（fork 历史组装）与列表材料（消息预览） | ID 范围 + 分块预览 | id 集定位 + 分块读组装、逐页喂入预览 | 已完成（消息读）：fork 历史改 id 集定位 + 分块组装，预览改逐页喂入收集（与旧整包逐字一致）。同文件事件 `getEvents`（102/159 行）按类型/序位窄读仍属 E3 登记残留 |
| 23 | `bootstrap/src/session-transcript.ts:49` | 会话转录导出/展示材料 | 显式批处理 | 流式逐行/逐页输出 | 已完成：新增分块喂入入口逐页投影拼装，输出与整包投影逐条一致；解码峰值不随历史增长，返回数组本身仍是调用契约 |
| 24 | `bootstrap/src/zcode-protocol-v4/cold-event-merge.ts:74` | 冷恢复分支合成 | 尾窗/范围页 + 显式批处理 | 消费代次有界读取器；`?? store.messages` 兜底删除，缺代次材料显式报错 | 已完成（Todo 9b，`8238172df`；冷恢复一遍解码批次）：`loadPersistedEvents` 经恢复代次已解码活动分支物化（同一恢复代次每条消息只解码一遍，见 `cold-resume-material-dedup.md`），`?? store.messages` 兜底已删除；代次材料成功消费即删，失败保留待重试 |
| 25 | `bootstrap/src/app/dynamic-workflow-import.ts:362` | 工作流导入源会话转录 | 显式批处理 | 分页读取 | 已完成：改计数窄查（读失败仍降级为不兑现） |
| 26 | `bootstrap/src/zcode-protocol-v4/persistent-command-facts.ts:25` | 命令对账持久事实 | 点读（待逐行确认） | 按命令 ID 窄查 | 已完成：新增窄查端口与仓储实现（timeline 末覆盖、anchor 首命中，与全量迭代逐字等价）；缺能力 fail-closed |
| 27 | `bootstrap/src/app/script-workflow-utils.ts:151` | 脚本工作流 seed 材料 | 以实际使用为准 | 范围页或点读 | 已完成：按有序 id 集分块读入逐页累加，与旧整包归约逐字段一致；不改走派生行以免 rawTokens 默认化漂移 |
| 28 | `bootstrap/src/zcode-protocol/server-operations.ts:1033/:1849/:1867` | fork/子代理种子装配 | 显式批处理 | 按目标前缀范围读取 | 已完成（导入清理）：分块扫描 + 点读判定 + 逐条删除；同文件 readSessionMessages 共同源（#10）的 read/resume/subscribe 缺省全量已按 200 条尾窗收敛，`session/messages` 无 `limit` 同样按缺省 200 条尾窗收敛 |
| 29 | `bootstrap/src/zcode-protocol/server-operations.ts:3678` 附近快照装配 | 快照消息材料 | 尾窗/范围页 | `messageLimit` 下推源端 | 已完成：显式 `messageLimit` 时尾窗与派生均下推存储层（与 #10 同批）；未传上限时按缺省 200 条源端取尾窗并回填协议 `history`（`totalMessages` 为活动分支 wire 口径总数），Host 透传并按总数续算本地裁剪 |
| 30 | `bootstrap/src/app/subagent-observation.ts:41/:55/:101` | 子代理观察的父/子会话材料 | 以实际使用为准 | 点读/尾窗/范围页逐项定类 | 已完成：转录改分块喂入投影；父事件关系提取改 `eventsByType` 两类窄查、子会话终态改 `eventsPage` 分块归约、转录事件改 `eventsPage` 分块收集（见 E5） |
| 31 | `bootstrap/src/app/workflow-actor-transcript.ts:85/:88` | 目标/源会话存在性与 seed | 点读/范围页 | 按 ID 点查与范围页 | 已完成：目标幂等判断与源长度校验改尾窗存在性，复制改按序位分块读目标前缀逐条落库 |
| 32 | `bootstrap/src/zcode-protocol/v4-bridge.ts:2220`（冷恢复材料/usage/seeds）+ `:1223/:1246/:1265/:1459/:1508`（定位型读取） | 冷恢复、usage、seeds 走代次材料；定位型读取（stable fork 目标、行→user 消息、turn prompt 定位）归 #15/Todo 10 的序位/点读迁移，桥侧只影响 adapter 形状，不在此重复认领 | 尾窗/范围页 + 显式批处理 | 2220 消费代次已解码材料与同代次派生事实（cache 累计与 usage 尾候选在内存材料上计算，只算一遍；内存不可用才回落 `sessionSnapshotDerivedFacts` 窄链）；定位行改点读/序位窄查（见 #15） | 2220 部分已完成（Todo 9b；冷恢复一遍解码批次：材料与派生事实同代次交付、成功消费删除）；定位行已完成：四处改单条点读（turn prompt 双点读、stable boundary、fork-before-input target）、行→user 改自尾向前分块扫描首命中、stable fork 目标改点读 + id 集序位校验（纯函数保留作预言机）；fork-before-input 事件面归 E3 |
| 33 | `adapters/.../history-read-lane-store.ts:12`、`sqlite-session-store.ts:1038` | 端口实现本身 | 基础设施 | 保留实现；生产调用方禁止直调无界入口（由架构守门约束） | 守门对象 |

## 事件 `getEvents()` 调用点登记

| # | 调用点组 | 实际使用 | 分类 | 目标能力 | 状态 |
|---|---|---|---|---|---|
| E1 | `server-operations.ts` 旧协议 events、快照装配、索引回源 | 按 afterSeq/limit 分页、rewind 事件、usage 派生 | 范围页 | `eventsPage` 分块喂入投影状态机；单类型派生走 `eventsByType` | 部分完成：快照内 usage 派生（ModelComplete）与 rewind 事件（RewindTriggered）各走 `eventsByType` 窄查，缺能力时沿既有窄查 helper 口径报错或降级，不回落整包后过滤；`readProtocolSessionEvents` 与快照序号路均已改 `eventsPage` 按 append 全序分块喂入同一投影状态机（页间不重置 delta 合并与协议序号分配，afterSeq/limit 投影后裁剪，分块与全量逐字段等价，见 `protocolEventProjection.test.ts`、`snapshotEventMaterialReuse.test.ts`），缺页能力回落全量读取兼容旧替身；索引回源与 `resume` 激活材料仍按 #10/#11 残留登记，冷合并全序材料归 E5 |
| E2 | `core/src/runtime/methods/events.ts:583`、`resume.ts:231`、`turn-resume` 相关 | 投影重建/恢复 | 显式批处理 | 增量折叠 + 检查点 | 部分完成：resume 模式恢复（SessionCreated/SessionModeChanged）与标题同步（SessionTitleUpdated）改 `eventsByType` 窄查（缺能力降级为无事件，与落 session.permission 既有降级同口径）；时间线活动定位改 `eventsPage` 按追加位置扫描并保留最后一个匹配，预分配序号乱序或重复时也须等价于旧 reverse().find；`rebuildProjection` 改按追加位分页增量折叠、raw seq 仅作连续性校验，缺口或缺分页能力时回退全量重折叠（message-persistence.ts），与 `reduce(getEvents())` 逐事件等价，检查点恢复仍待迁移，保留登记 |
| E3 | `rewind.ts:247`、`rewind-message.ts:131/:162`、`file-rewind.ts:435`、`workspace-checkpoints.ts:102/:159`、`workspace-fork.ts:130`、`workspace-checkpoint-persistence.ts:127/:198` | 按类型/时点定位少量事件 | 窄查 | 按类型或序位窄读（新增仓储能力时登记） | 已完成：checkpoint/rewind 定位九处（rewind、rewind-message 两处、file-rewind、workspace-checkpoints 两处、workspace-fork、v4-bridge fork-before-input 的 TurnStarted/TargetChanged 定位）改 `eventsByType` 窄查；定位类缺能力 fail-closed，冷恢复逐条 restore（workspace-checkpoint-persistence 两处）缺能力按空集降级（与既有逐条容错同口径）；查空保留既有「不可用」语义不变 |
| E4 | `message-persistence.ts:425`、`success-terminal-admission.ts:77`、`permission-full-access.ts:106` | 终态/权限判定只需少量事件 | 窄查 | 按类型取最近/存在性窄查 | 已完成：permission-full-access 与 success-terminal-admission 改 `findEventById` 点查（缺能力按未提交处理，沿用既有降级语义）；`latestEventOfTypes` 端口与内存实现已就绪供终态判定（当前定位类均走点查，无新增全量调用） |
| E5 | `subagent.ts:87`、`v4-bridge.ts:329/:431/:1521`、`subagent-observation.ts:42/:56/:102` | 子代理事件与冷合并材料 | 范围页/显式批处理 | 按子会话序位分页；冷合并走代次材料 | 已完成（冷合并除外）：`readChildSessionEvents` 回调契约收窄为三类（TurnComplete/ModelStreaming/SubagentStopped）源端窄查，缺能力返回空走既有无统计降级；观察面父事件改 `eventsByType` 两类窄查、子会话终态改 `eventsPage` 分块喂入 `EventReducer.apply`、转录事件改 `eventsPage` 分块收集，输出与旧整包逐条一致；v4-bridge 文件变更改 `eventsByType` 两类窄查后喂既有纯函数；冷合并快照（`loadConversationMemoryEventSnapshot`）仍走全量：其全部事件须完整进入 cold merge 返回契约且与水位在同一同步快照取到，保留内存实现并登记残留（事件存储仅内存实现时内存峰值即返回数组本身；未来落库须按 append 序分块并保持水位同快照语义） |

## 其他无界形态登记

| 形态 | 位置 | 目标 |
|---|---|---|
| 协议快照内联 `messages` 数组 | `packages/shared/src/zcode-protocol/index.ts` 的 `zcodeSessionIndexSnapshotResultSchema`；legacy read/resume/subscribe/messages/events 及 fork/compact/goal/stop/setModel 的内联快照 | 索引快照删除 `messages` 改派生字段；参数显式上限时源端裁剪，未传上限时按缺省 200 条取尾窗并回填可选 `history`，Host 透传并按 `totalMessages` 续算；stop 只回空对象不内联快照，fork/compact/goal/setModel/setThoughtLevel/setMode 经同一通用快照进入缺省口径；`session/messages` 无 `limit` 按缺省 200 条尾窗收敛（显式 `limit` 优先） |
| 全文件 `readFile` + `JSON.parse` | 分享导入索引/marker/`shared-conversation.json`、Claude JSONL（已流式化，见 `conversation-share-ui.md` 增补） | 保留已落地的字节守门；`shared-conversation.json` 等整读解析按体积上限与流式解析继续收窄 |
| `rowsRange` 聚合后全量驻留 | V4 投影冷恢复与 Renderer 翻页 | 存储端分页 + Renderer 窗口驻留预算（已落地单会话 8 MiB 窗口预算；跨会话总预算与 `loadAllOlder` 水合继续收窄） |
| 模型请求组装整历史 | 项目记忆抽取（#12）、冷恢复 hydrate | 按预算与游标增量组装，禁止整包复制进第二请求 |

## 显式批处理登记表（豁免无界常规路径，仍受守门约束）

下表登记确实需要遍历全部历史的操作。登记不等于豁免内存峰值：每项必须写明执行者、批大小与取消语义，并由架构守门只允许登记文件内的流式/分批入口。

| 操作 | 所有者 | 批次与取消 | 状态 |
|---|---|---|---|
| 会话分叉拷贝（session/workspace fork） | Core 映射身份，存储层发布 | 按行数和字节分批，超大单行独占一批，取消不得发布 | 已完成（主分支流水线）：见 #18/#19；短写锁、批间让出与整图原子发布已落地并有分叉回归覆盖，规则见 `subagent-fork-isolation.md`。Todo 4 进程内隔离证据：存储车道 120/300 MiB 交替基准负载 P95 均 <0.3ms、事件循环最长 <25ms（门槛 500ms/<100ms）；transport 屏障测试覆盖挂起时旁路完成、背压与 1 MiB 帧上限。独立进程真实 stdio E2E 已由总纲第 12 项 harness 落地（formal4，2026-12-12：7+7 交替有效样本全通过障碍面与 EOF 断言），冷打开 ≥35% 门槛未达标（订阅墙钟中位数改善 1.5%，数字与剩余阶段归因见总纲第 12 项最新正式对照段）；子代理检查点历史属检查点恢复路径登记项 |
| 旧数据修复 / 完整导入 | runtime/store 所有者 | 源文件逐行流读（512 MiB 总量 / 16 MiB 单行字节守门）；归约后消息数组为协议 `importedHistory` 契约本身（`zcodeSessionImportHistorySchema.messages` 整包数组），长落库逐条写入且失败清理半初始化 record，不留可见半会话；无用户级中途取消语义 | 部分完成（解析驻留已收窄）：`parseClaudeNativeSessionRecords` 改逐行喂入归约器，不再整文件记录数组驻留；源端双上限、单条消息内容与归约后数组仍随历史线性增长，属协议整包契约（见 Todo 3 判定），完整流式落库须先改协议，保留登记 |
| 全会话分享 / 导出 | 分享服务所有者 | 分页拉取（`conversationRowsRangeV4`，页长上限 20000）逐页投影；部分分享已下推筛选（`loadAllRows`/`forEachRowsPage`）；确认载荷（`buildConversationShareConfirmRequest` 整包 JSON）与制品字节（`Uint8Array`）受服务端 `max_payload_bytes`/`max_rows`/`max_artifact_bytes`/`max_total_artifact_bytes`/`max_artifact_count` 上限约束，超限在发送前拒绝；无独立背压写文件通道 | 部分完成（分页侧已收窄）：选区下推与水位一致性守门已落地（见 `conversationShareRowsFilter.test.ts`）；逐页输出落盘/流式上传须改服务端确认契约，保留登记 |
| 冷恢复物化（activation/resume） | resume 协调器（`ColdSessionResumeCoordinator`） | 代次单飞 + 有界读取器；订阅即唤起，模型上下文自最后一个有效 compact boundary 起分块读入（保留段例外回读） | 已完成（Todo 9b，`8238172df`；冷恢复一遍解码批次）：代次材料不再跨层整包传递；同一恢复代次每条消息只解码一遍、派生事实只算一遍（内存材料计算，仓储窄链只作回落），成功消费删除、失败保留重试，dispose 显式清理 |

## 守门规则

- 架构检查新增「生产侧无界历史读取」规则（`scripts/architecture/`，与 `databaseOpenViolations` 同风格独立全文件扫描）：生产代码出现 `.messages(` 调用且文件不在本清单登记的豁免集合（端口实现、历史旁路实现、`SessionStorePort.messages` 定义所在文件）内即违规；新增调用点必须先登记本表并写明分类、目标能力与迁移状态。
- `SessionStorePort.messages` 本身不删除（显式批处理与测试夹具仍需），但新增生产调用一律禁止；存量调用逐项迁移后从豁免集合移除。
- 本表状态在每次迁移完成后同步更新；结项审计逐行核对：状态为「待迁移」的行必须有明确的未完成理由登记，不得静默遗留。

- `unbounded-history-read` 用 TypeScript 语法树检查 CLI 包 `src` 内的直接调用（含可选链、字符串下标），不计注释和字符串。过渡期按文件限制存量调用数：`messages()` 第 7、8、9、10、13 项各一处（第 8 项两处），第 33 项两个端口实现各一处；`getEvents()` 按事件登记残留限制：缺分页/窄查能力时的单次全量回落（`readProtocolSessionEvents` 与快照序号路共用，`server-operations.ts` 一处）、同次装配单份全量材料回落（`server-operations.ts` 一处）、冷合并全量快照（`v4-bridge.ts` 一处）、增量折叠缺口整段重折叠（`message-persistence.ts` 一处）；端口定义与内存实现自身（`session.port.ts`、`in-memory-session-event-store.ts`）登记豁免。同文件超额也失败；移除旧调用时同步下调上限。
- `packages/services` 本批不纳入 `unbounded-history-read` 同形守门，理由：该侧不直连存储端口，而是经协议取得已快照化的 `snapshot.messages` 数组（任务索引正文、标题回退与模型选择等消费点均在协议快照边界之后），无本地 `.messages()`/`.getEvents(` 存储调用存量；同形 AST 规则在该侧只能命中快照字段访问，无法区分合法快照消费与新增无界读取。该侧全量面由协议缺省有界（#10/#29）与显式批处理登记（导入/分享）约束；若将来该侧新增直连存储调用，须先按本节登记再扩展守门。
