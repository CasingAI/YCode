# Spec: 超长会话全链路性能治理

## 目标

超长会话（数万行历史、百 MB 级工具产物、深子代理树）的打开、实时运行、翻页、后台扫描与计划执行不因历史规模退化到不可用。本 spec 是这些链路性能改造的总纲：定义指标口径、阶段计时归属、扫描与恢复的调度规则、编码计量的精确性要求，以及性能验收方式。各链路的细节规则分布在既有 spec 中（见「关联 spec」），本文件只保留跨链路的公共契约，不重复它们的产品规则。

## 性能指标口径

- 指标按**操作类别**测量，不按全局平均：冷打开（进程或 Host 无该会话驻留时首次订阅）、热打开（已驻留会话再次订阅）、实时事件 ingest（工具/推理/模型事件到达）、历史翻页（rowsRange 四方向）、存储扫描（自动与详情）、计划执行提交、断线重连恢复。
- wall time 报告 P50/P95 与采样次数；CPU 报告累计与单事件 P95；另有 JSON 序列化调用次数、目录读取次数、SQL 查询次数、峰值内存与 GC 次数。不把不同分母的改善率相加成单一数字。
- 基线与优化版本在同一数据快照、同一机器、同一 Node 版本（`mise.toml` 固定的 24.14.0）上交替运行至少 7 次取中位数；预热不计入样本。
- 性能 wall-time 数值不进普通单测断言（脆弱）；单测用**可计数的代理证据**证明复杂度：访问行数、序列化调用次数、目录读取次数、消息查询次数、共享扫描只执行一次等。绝对数值由独立基准 harness 验收。

## 阶段计时归属

每个跨进程操作被拆成互不重叠的阶段段，每段有唯一所有者，禁止嵌套重复计时（内层段的时间不得再计进外层段的「自身耗时」）：

| 阶段           | 所有者            | 说明                                                               |
| -------------- | ----------------- | ------------------------------------------------------------------ |
| 请求排队       | CLI transport     | 请求帧到达 → 进入执行通道开始                                      |
| 授权与驻留等待 | protocol server   | handler 开始前的 sessionResidentPool 等待                          |
| 恢复读取       | resume 协调器     | 代次有界读取（尾窗/范围页/ID 集合/窄字段）、分支合成、artifact 摘要、usage/subagent seeds |
| 会话快照装配   | protocol server   | 活动分支投影、`buildSessionSnapshot` 内的投影获取、消息映射、图片内联、设置映射与命令发现 |
| 响应编码       | CLI transport     | 普通 NDJSON 响应的 JSON 序列化；与 v4 topic 的 wire 分片编码是两条不同路径，不得混称或互换归因 |
| 投影物化       | ProductProjection | merge、hydration replay、派生物化                                  |
| 编码           | wire codec        | 取窗、字节计量、分片编码                                           |
| 传输           | transport         | 帧写出与网络/stdio                                                 |
| 渲染           | renderer          | 建帧、React commit、布局、首屏内容 commit                          |

- 计时使用各进程自己的单调时钟，分别计段；跨进程关联靠请求/帧标识，**不得直接相减未对齐的跨进程时钟**。
- CLI transport 的 `request_lane` 阶段计时必须拆出 `queueMs`（请求帧到达 → handler 开始）与 `handlingMs`（handler 执行耗时），二者之和即 `durationMs`；只记总耗时不满足本节归属要求。慢请求（≥ 1000ms）的 warn 记录必须带阶段组成，可区分「排队等前序」与「handler 执行慢」。handler 返回到响应完成 JSON 编码与写出 admission 不得隐含在 handling 中：慢请求必须另记响应编码耗时、响应字节数与写后 admission 事实；`Writable.write()` 同步接受只证明进入本进程写队列，不证明对端已经收到或完成解析。
- `session/read` 等慢快照除现有阶段时长外，必须记录活动分支投影耗时、消息与 part 数、图片 artifact 读取次数与总字节、设置映射及命令发现耗时，以及请求来源和运行实例标识。`Promise.all` 并行阶段允许时间重叠，子阶段不得简单相加冒充总耗时；等待型阶段还要记录事件循环延迟证据，以区分本请求同步工作、异步等待与前序同步任务阻塞回调。
- 主链路（`v4/conversation/subscribe` 与 `v4/command`）以及 `session/read`、`fileRewindPreview` 等需要跨 Host/CLI 对账的请求必须携带协议 trace（`traceId` 32 位 hex / `spanId` 16 位 hex，Host 生成）；CLI 的 `request_lane` 日志与 Host 的 `subscribe completed` / `command slow` 日志按同一 `traceId` 互查。关联字段有界：不含输入正文、工具输出、凭据与内部服务地址。
- 同一会话冷热路径的快照慢日志必须能区分：冷构建一次后，后续暖快照的投影装配已经恢复正常。此时若普通请求仍长时间占用串行车道，必须继续归因到响应编码、宿主解析或事件循环阻塞等后续阶段，不得仅凭总时长把 wire 分片编码写成已确认根因；legacy NDJSON 的 `session/read` 不经过 v4 topic 分片发布链路。诊断结论必须区分已确认、强吻合待验证与仅时间邻近三种证据强度。
- 诊断日志分级：高频逐事件明细走 `debug`（生产不落盘）；生产只保留有界聚合或慢请求摘要（超过阈值的请求记录阶段组成）。日志不含输入正文、工具输出、凭据与内部服务地址。
- renderer 侧诊断能把用户动作、请求接受、首个权威 frame、首屏内容 commit、输入可响应关联成时间线；现有 rendererPerformanceDiagnostics 是它的数据源之一。renderer 侧发送分段（点击 → 下发 → ACK → 投影回流）由既有 localTtft 观测承载，与 Host/CLI 分段靠 commandId 关联，不重复建测量。

## 请求通道与扫描调度

- transport 按请求类别分通道执行：**串行通道**（默认，保持既有 FIFO 与顺序语义）、**控制旁路**（既有 stop/cancel 特例，不变）、**受限只读通道**（仅 `v4/conversation/sessionStorageUsage`）、**命令对账旁路**（仅 `v4/commands/query`：在 transport 层旁路出串行链，顺序约束由网关的按会话 ready 屏障与 `CommandInbox` 接纳事实承担）。只读通道必须等前序请求真正开始执行后才可并行（不越过初始化），不得越过 server 授权与 residency operation lease，也不承载任何会改变状态的方法；`unsubscribe`、`rowsRange`、`subscribe`、`dismissStorageWarning`、cleanup 一律留在原通道。
- 只读通道的存在理由是存储扫描属于长耗时 IO，不应阻塞发送与退订；它不是通用并行化。新增通道成员必须先在本 spec 记录类别、理由与风险。
- `v4/commands/query` **不直接加入只读存储通道**：它依赖目标会话 ready 屏障与 `CommandInbox` 的接纳事实（in-flight/live/settled 与持久化查找顺序），属于业务对账而非纯存储读取。它的验收标准是分会话隔离：已 ready 的独立会话对账不得因不相关会话的耗时快照装配而等到装配结束；同一会话必须等对应屏障，不得把已接受命令误报为不存在（`unknown`）。慢快照不得再以「整条串行链」形式拖住无关会话的对账——装配移出全局串行占用的方式见下条。
- `session/read` 仍留在串行通道准入：它会修改 `record.deliveryKind` 并受 residency/会话驻留约束，不能整体搬进只读通道。允许把已证明不访问可变运行时状态的耗时装配段（持久材料已固定、水位已捕获之后）移到受限执行路径；后续有顺序依赖的请求只在对应会话上等待，装配完成或取消后释放。有顺序依赖的段不能安全固定材料时保留原顺序，先缩小该段工作量再验证，不以读到旧数据换速度。V4 主链路沿用 `rowsRange` 与整轮取窗语义，不新建第二套分页协议。数据库入口登记、独立只读分流与回退规则见 `database-execution-governance.md`。
- 存储扫描在 Host 内按会话合并：同一会话的并发查询共享同一个在途 promise，settle 即释放，不做长寿命结果缓存；全 Host 同时至多运行一个实际目录扫描，其余会话的查询排队合并，避免 IO 洪峰。
- 扫描 30 秒预算覆盖**准备（会话与后代解析）、排队等待与实际遍历**全程；超时后当前遍历在最近一次文件系统调用返回后停止，不返回部分统计当完整结果。预算不用于掩盖同步阻塞：扫描实现必须是有界异步工作 + 每次调用后检查取消信号，保证事件循环可响应。
- 自动扫描与详情扫描共用同一请求入口：详情点击加入在途扫描；没有在途时发起新扫描。扫描期间新到达的终态事件合并为一次补扫，不被共享 promise 吞掉。
- 连接断开、Host dispose、超时、队列取消都释放 waiter；一个客户端离开不取消其他调用方仍在等待的共享扫描。
- UI 侧扫描状态仍归当前 SessionPane（见 `session-storage-warning.md`），本次只统一**请求发起**入口，不改横幅与详情的产品规则。

## 恢复读取去重（有界代次材料）

- 冷恢复不再以「一次完整 `store.messages`」为权威材料。恢复协调器（`ColdSessionResumeCoordinator`）持有一次代次绑定、单飞的有界读取器：按用途向存储层取尾窗、范围页、ID 集合与窄字段（`messagesPage` / `orderedMessageIds` / `sessionIndexFacts`、`sessionSnapshotDerivedFacts` 等，见 `unbounded-history-read-inventory.md`），首次 READY hydrate、usage 统计与 subagent seeds 共用这份代次材料，不再各自整包重读。需要全量遍历的恢复步骤（分支合成、压缩边界后上下文）按显式批处理登记执行，单批字节与解码峰值不随历史增长。
- 普通打开、切换会话与定位与续聊走同一完整激活语义（订阅即唤起）：`ensureResumed` 单飞唤起 runtime 后再首次 READY hydrate，不再区分「冷观察只读尾窗不激活」。结构化投影依赖全序归约（`totalCount`/`firstRowId`、pendingInteractions、目录与锚点查找），订阅尾窗化须另建冷观察 publisher 态，本批不立项；唤起成本改由窄读边界收敛（先定活动分支有序 id 集并定位最后一个有效 compact boundary、自 boundary 起按序分块读入，preserved segment 保留段为例外回读；无有效压缩且超模型预算时走既有有界输入/压缩策略，禁止静默只取末尾）。唤起不创建第二个 runtime、队列或已接受命令事实。`rowsRange`/`queryDirectory` 冷查询复用同一恢复管线与代次材料。本节只约束持久读取与解码峰值：未压缩会话的 provider 可见 active 分支驻留面不收窄。细节见 `cold-resume-material-dedup.md`。
- 材料交接有一次性、代次绑定的作用域：成功 hydrate、分支更改（revert/rewind）、消息持久变更（补投、compact 修复）、会话关闭/deactivate、失败、Host dispose 时消费或失效；无 TTL、无永久缓存，不保留第二份百 MB 历史。网关在会话运行时清理与 `dispose()` 时须经宿主钩子回调删除 bridge 暂存作用域，deactivate 后下一次订阅走全新恢复，不只靠成功消费删除。分页跨批不得拼接两个分支版本：同一代次材料绑定稳定序键与可验证代次，遇到相关变更按操作契约重取或返回 stale，并限制重试次数。
- 没有真实持久变更时 resume→首次 subscribe 不重复扫描同一历史；恢复补投、compact timeline 修复等明确改变持久数据时允许按受影响范围刷新并记录原因（日志事件，非性能数字）。
- raw seq 缺口回填是**轻量通道**：只读持久 raw events（保留原始 seq/id），不得为补 seq 触发完整冷物化（transcript、artifact、usage、subagent 全量合并），也不得把冷合成 1..N 当 raw seq。
- 同一次 legacy 快照装配内，协议序号、rewind 事件与 context usage 派生不再共用一份整包事件数组：rewind 与 usage 两路各按类型走 `eventsByType` 窄查（缺能力时沿既有定位口径显式报错或按类型窄查 helper 的降级语义处理，不回落整包后过滤）；协议序号路必须按 append 全序分块喂入既有投影状态机（页间不重置 delta 合并与协议序号分配状态），因协议 seq 由 `mapProtocolSessionEvent` 按可见事件首现顺序分配，不得用 raw seq、类型子集或事件总数代替。三路结果须与逐次整包读取路径逐字段一致。复用只限本次装配作用域，不形成跨请求历史缓存。runtime 自身投影（`rebuildProjection` 等）同样受无界入口清单约束：热路径按本轮变化量增量折叠，整包重建仅在显式批处理登记下执行。

## 旧协议快照有界口径（显式上限源端裁剪）

- 派生面与 wire 面分离：`buildSessionSnapshot` 的标题回退、context usage/cache、goal stats 与 todo groups 过去从全量 active 消息推导，wire 消息则在内存中按 `messageLimit` 切尾。调用方显式传入 `messageLimit` 时禁止「全量解码再切片」：服务端先按活动分支合成出有序 active id 集，再由存储层 `sessionSnapshotDerivedFacts` 在该集上窄查派生事实（首条 user、context usage 尾部候选、cache 累计、goal 轮次原始行、TodoWrite 行与被排除的 rewind ack id），wire 消息由 `messagesPage` 在「active 集排除 ack」后源端取尾窗，mapper 只消费派生事实与尾窗。ack 排除在存储层精确判定：assistant 的 `parentID` 命中 rewind 的 `createdMessageId`，且其 text 片段实际 join 后 trim 等于或以换行结尾 ack 文案，与 `isRewindCommandAckMessage` 逐分支一致；触发 ack 的 rewind 目标随窄查入参下推，不在 Host 侧另行猜测。
- 缺省有界（协议 `history` 元数据契约）：协议快照 schema 增加可选 `history`（与任务层 `ZCodeTaskSnapshotHistory` 同字段：`truncatedBefore` + `totalMessages`），strict 结构下旧客户端忽略未知可选字段的兼容由 zod 剥离保证。`session/read`、`session/resume`、`session/subscribe`（含快照）未显式传 `messageLimit` 时，CLI 按缺省上限源端取尾窗并在快照回填 `history`；显式传参仍按既有显式上限口径。缺省上限为 200 条 wire 消息（与 Renderer 单会话窗口的可见轮数同量级；archive/导出等显式全量场景走显式批处理登记，不用缺省通道），只约束 wire 消息数量与解码峰值，不改变派生面取数：派生面继续走 `sessionSnapshotDerivedFacts` 窄查或全量投影的既有分工，wire 面缺省上限与显式上限共用同一源端尾窗实现（`readTailWindowMessages`）。`history.totalMessages` 为活动分支 wire 口径总数（排除 ack 后），`truncatedBefore` 为总数大于实际返回条数。`resumeSession` 参数增加可选 `messageLimit`，Host 的 `getTaskConfigOptions` 等只读 settings 路径显式传 `messageLimit: 1`。动作 ACK 快照（fork/compact/goal/stop/setModel 等）逐项核对：只回确认与有界状态的已走有界通道，仍内联全量快照的登记在清单 #29 并按同一缺省口径收敛，不静默裁剪。Host 消费口径：`snapshotToZCode` 透传协议 `history` 到任务层快照；`limitTaskSnapshotMessages` 在协议已截断时只补齐 Host 侧字节预算裁剪结果，不得二次按本地条数猜测截断标记。只读 settings 的 Host 调用点（draft 复用、当前模型查询、思考档位切换前读当前模型）必须显式传 `messageLimit: 1`，它们只读 `settings.model.current/thoughtLevel.current`，尾窗第一条足够。
- `readSessionContextUsage` 无 `persistedMessages` 入参时在窄查能力齐备时走派生事实路径，并保留「先固定持久事实（窄查、会话、事件）再读 projection」的取数顺序；有入参时保持现状（入参是 V4 冷恢复代次材料，归「恢复读取去重」一节与清单 #16/Todo 9；Todo 9 冷恢复代次化后冷路径改走 `sessionSnapshotDerivedFacts` 窄链、不再传整包，缺窄查能力显式报错，禁止回落全量）。`session/messages` 带 `limit` 时改走源端范围读（active 集排除 ack 后按 `afterMessageId` 取序位再尾窗）；无 `limit` 时按与快照相同的缺省上限（200 条 wire 消息）源端取尾窗收敛，确需全量历史的调用方必须显式传 `limit` 或走显式批处理登记通道，不得依赖缺省全量。
- 事件协议序号口径（清单 E1）：协议 seq 由 `mapProtocolSessionEvent` 从可见事件流头部首次出现时分配，源端按 raw seq 裁剪或按类型子集计算都会改变冷进程的序号分配起点；事件存储的 raw seq 不等于协议 seq。events 与快照序号路按 append 全序分块喂入同一投影状态机，分块解码峰值不随历史增长，但可见事件投影结果数组本身仍是返回契约；不得把 raw seq、类型子集长度或 raw 水位冒充协议序号。在序号分配状态可由水位确定性重建之前，不另建按水位直算协议序号的路径。
- 事件窄读端口（清单 E1-E5 收敛批）：事件存储端口新增可选窄读能力 `eventsByType`（按类型取全部匹配，稳定序返回）、`eventsPage`（按追加位置而非可能重复或倒退的原始序号分页，可按类型筛选；非正页长返回空页，连续读取不重复扫描前缀）与 `latestEventOfTypes`（自尾向前取最近匹配）。内存实现维护按类型引用列表（与主数组同一批对象，append 与瞬态淘汰两处同步维护）：无筛选与单类型分页按切片跳页（每页 O(页长)），多类型回退主数组顺序扫描；不复制整会话事件数组（旧 `getEvents` 拷贝整数组、`getEventsAfter` filter 拷贝剩余引用的形状保留兼容）。迁移口径：只消费单类或少数类型事件的调用点（checkpoint/rewind 定位、usage 派生过滤、权限与终态存在性判定）改走窄查，输出与旧「全量读后过滤」逐条一致；需要全序归约的调用点（协议事件投影 `projectProtocolSessionEvents`、全量冷合并材料 `loadConversationMemoryEventSnapshot`）不得把类型过滤后的子集冒充全序材料：前者按 append 序分块喂入同一投影状态机（缺页能力回落全量读取兼容旧替身），后者继续走全量并登记残留。清单 E5 三处子代理/桥接事件读按同一口径收窄：观察面父事件只消费 `SubagentSpawned`/`SubagentStopped` 两类关系事件，改走 `eventsByType` 窄查（通知关系提取与排序键口径不变）；观察面子会话终态投影只读归约后的 `status` 三类取值，改走 `eventsPage` 按 append 序分块喂入 `EventReducer.apply` 同一状态机（基点与 `reduce` 同口径，最后一页不满即停）；文件变更读取只消费 `CheckpointCreated` 与 `ModelComplete` 两类，改走 `eventsByType` 窄查后喂既有纯函数；转录事件数组本身是 TUI 返回契约，仍返回全量事件，但改走 `eventsPage` 分块收集并同次收集 `ModelStreaming` 的 `assistantMessageId`，解码峰值不随历史增长，结果与整包读取逐条一致。四处缺窄查能力时 fail-closed 或按本调用点既有降级语义处理，禁止回落全量整包后过滤。`readProtocolSessionEvents` 与快照序号路共用该分块口径（页间不得重置 delta 合并与协议序号分配状态，afterSeq/limit 仍在投影后裁剪），与整包投影逐字段等价；快照内 rewind 与 usage 两路各走 `eventsByType` 窄查，不再共用整包材料。缺窄查能力时定位类调用显式报错（fail-closed），禁止回落全量整包。
- 增量投影（清单 #17/E2）：runtime 缓存「已折叠投影 + 已折叠序号 + 已消费追加位」，尾部按 `eventsPage` 无筛选切片分页消费，raw seq 只作 cachedSeq+1 起的连续性校验；`getEventsAfter` 的 seq 过滤不得用于增量取尾——预分配低序/重复序号的后追加事件会被过滤永久漏掉。出现缺口（瞬态淘汰移动追加位置、交错 append 乱序 seq）或 store 缺分页能力时整段回退全量重折叠并刷新缓存，保证与 `reduce(getEvents())` 逐事件等价；已折叠的 `StreamingToolLedgerUpdated` 台账事实随缓存保留，不因源瞬态事件淘汰而丢弃。检查点恢复仍走全量并登记。
- 能力缺席回落口径：旧 adapter/test double 缺 `sessionSnapshotDerivedFacts`/`messagesPage`/`orderedMessageIds` 任一能力时，显式上限路径回落既有全量路径（全量读活动分支投影后内存切尾），保证兼容面不破；这与任务索引回源「缺能力直接抛错」不同，因为索引回源已有专用窄协议且无旧调用方。回落只允许发生在能力缺席分支，能力齐备时全量读该会话即为实现错误。
- 等价不变量：窄查派生事实（标题回退首条 user、context usage used/cache、四项 goal 桶原始行、TodoWrite 行）与全量 `messages()` 经同一组 mapper 纯函数推导逐字段一致；显式尾窗 wire 与旧「全量投影含 ack 过滤后切尾」逐条一致（含 ack 落在尾窗内时向前补位）。仓储只传原始 JSON 值（tokens/boundary/state 原样），取整与合法性二次判定仍在 mapper 的既有纯函数中完成。
- 文件回退预览的 checkpoint artifact 读取与当前文件状态读取采用有界并发（上限 8）、单次计划内同 URI／同路径只读一次；结果按 checkpoint 与 operations 原顺序回填，unsafe／ignored 分类、冲突判定与 apply 复检语义不变；不按 revision 缓存预览结果，执行时文件状态复检保留。
- 恢复读取是短生命周期派生材料，不是第二份会话状态；重放、owner/lease、stale run、raw seq 水位与分支裁剪的所有者不变。
- 显式批处理（导入/修复与全会话分享）：导入源文件逐行流读并逐行喂入同一归约器（`parseClaudeNativeSessionRecords` 逐行归约），不再整文件记录数组驻留；源端双上限（总量与单行字节）保持不变，空行跳过、物理行号与错误信息口径不变，归约结果与整包归约逐条一致。归约后消息数组是协议 `importedHistory` 整包契约本身，长落库逐条写入、失败清理半初始化 record 不留可见半会话；完整流式落库须先改协议契约，继续按清单显式批处理登记执行。分享侧分页拉取与选区下推已收窄（页长上限 20000、水位一致性守门），确认载荷与制品字节整包驻留受服务端能力上限约束、超限在发送前拒绝；逐页输出落盘或流式上传须改确认契约，继续登记。各源端上限与协议边界见 `unbounded-history-read-inventory.md` 显式批处理登记表。

## 存储层隔离验收

- 用临时 SQLite 库生成确定性历史。10、120、300 MiB 按消息和片段的 JSON UTF-8 字节之和计量，不用含索引和空闲页的文件尺寸代替。每档包含可定位的末轮；大档包含超出单页预算的 UTF-8 工具输出。搜索限定会话并断言末轮命中，不能以空候选成功作为扫描完成的证据。
- 只读旁路作业由 HistoryReadLane 持有，主连接独立处理其他会话的读写。单测验证先后顺序、窄读选中范围和结果，不断言墙钟阈值。独立基准在同一库交替测空载与旁路负载，报告样本量、中位数、P95、返回 JSON 字节及主线程延迟、内存采样。此项不代表 CLI stdio 或 Host 端到端验收。

## 产物定位与历史读取

- artifact 定位在同一次恢复作用域内按目录建一次索引（artifactId→文件名），read/stat 共用；索引随恢复作用域结束释放，写入/删除按 exact miss 刷新，不用定时器。URI、文件名与持久格式不变。
- 恢复权威材料是代次绑定的有界读取器（见「恢复读取去重（有界代次材料）」），不是单次完整 `store.messages`；数据库读取优化（排序键前置、减少大 JSON 参与临时排序）必须有前后查询计划、输出等价与峰值内存数据支持，message/part 的 sequence 与 tie-break 顺序不得改变。无界全量读取只允许显式批处理登记（见 `unbounded-history-read-inventory.md`）。

## 取窗与编码计量

- 取窗字节计量只测实际候选区间，不从索引 0 起点全量前缀测量；行字节缓存以不可变行对象身份为键，hydration 可变行未冻结不得复用缓存。四方向（before/after/around/tail）返回的窗口、拆轮、hasMore 与游标语义逐字节不变（规则见 `conversation-timeline-turn-window-fill.md`）。
- wire 编码的分片预算使用闭式精确公式（固定 envelope + Base64 ASCII 长度），不再生成大占位字符串反复 JSON 序列化；最终帧保留逐片 fail-closed 实测，任何一层物理上限不可绕过。wire 格式、checksum、分片顺序、ACK/重传与 assembly 上限不变（先补黄金测试再改算法）。
- 实时投影派生物（usage、command row actions、克隆）按受影响轮次增量维护，以按轮行索引替代全历史扫描；候选状态复制按写入集合局部化。等价不变量：同一事件序列直播与冷恢复的 usage 逐字段一致；原子拒绝零污染；派生物化不递增修订号（细节见 `conversation-work-segment-usage.md` 与 `command-row-actions-incremental-materialization.md`）。

## 计划执行反馈

- 「执行计划」点击后有完整的提交反馈：进行中防连点、blocked 有可见原因与重试入口、confirmationRequired 走唯一确认控制器、accepted/queued 复用既有呈现。规则细节在 `plan-card-execute.md`；本 spec 只约束「不允许静默吞掉提交结果」这一性能无关的行为契约。

## 验收场景

1. 固定样本会话（约 1.4 万行、百 MB 工具产物）冷打开端到端耗时较基线中位数改善 ≥ 35%；未达标时按新的阶段计时继续定位最大剩余阶段，不以局部优化通过结项。
2. 同一 60 事件批量在相同大历史上 ingest，累计 CPU 较基线降低 ≥ 85%；单事件 P95 与最长同步阻塞一并报告。
3. 存储扫描挂起期间，发送与退订请求在扫描释放前进入 handler；同会话并发查询 Host 只执行一次扫描；跨会话扫描并发有界；超时后无持续遍历。
4. 慢速 monkeypatch 证明：冷恢复全链路对无界 `store.messages` 的调用次数为 0（无持久变更时走代次有界读取器）；artifact 摘要的目录枚举次数等于目录数，不与 checkpoint 数相乘。
5. 取窗加入无关历史前缀后，新增行的序列化调用次数不增加；四方向输出与参考实现随机差分一致。
6. wire 黄金向量（多字节 UTF-8、Base64 余数、VQL 跨位、接近上限、坏 CRC、缺片/重片/乱序）在新旧实现间逐字节一致；分片编码中位数改善 ≥ 40%。
7. 计划卡在确认/阻止/失败场景下都有可见结果；一次在途动作只形成一次提交。
8. 构造大会话与附件 fixture：计数证明同次快照目标派生只消费一份事件材料；事件序号、活动分支与 usage 输出和参考路径逐字段一致，冷恢复 read-once 不回归。
9. 独立基准以相同数据、相同机器和固定 Node 24.14.0 交替运行基线与改进版，报告 `session/read`、任务索引回源以及“点击编辑 → 确认框”三段端到端 P50/P95、样本量、响应字节、最长事件循环阻塞和峰值内存；单测只断言调用次数、并发上限与输出等价，不写脆弱的绝对耗时阈值。
12. 独立进程真实 stdio 冷打开对照（第 1 项 ≥35% 门槛的正式核对口径）：harness（`apps/zcode-cli/packages/bootstrap/scripts/stdio-cold-open.bench.mjs`）以源码入口（`node --import <tsx loader> <cli>/src/main.ts app-server --stdio`）拉起每样本一个新子进程，隔离变量覆盖数据根、会话库与日志目录（`ZCODE_DATA_BASE_DIR`、`ZCODE_DESKTOP_HOME_DIR`、`ZCODE_STORAGE_DIR`、`ZCODE_SESSION_DB_PATH`/`ZCODE_SESSION_DB`、`ZCODE_LOG_DIR`、`YCODE_INDEPENDENT_DATABASE=false`，删除 `NODE_ENV`）。内置/个人 Provider Config 必须同批钉进样本隔离目录：显式设置 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 与 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 双路径（前者指向从被测变体仓库 `config/provider/zcode-builtin.json` 复制到样本 `provider-config/` 目录的副本，两版各用各的仓库配置，与各自解码器同源兼容），不设则缺省解析落到真实用户目录的 Active 缓存，被用户正在运行的正式 CLI 在线刷新后（含仓库解码器不认识的新协议类型）子进程启动必挂，前后基准也不可比。帧按协议 strict schema 发送（`{ id, method, params }`，不得带 `jsonrpc`）；冷唤起时子进程向 Host 发起的反向请求 `session/requestRuntimePreferences` 由 harness 按 Host 本地权威口径自动应答最小三字段。计时起点为收到 `startup/storageState` 的 `ready` 帧之后（storageState ready 后进程仍需完成启动资源才开始读 stdin，起点不得早于 ready），每样本先完成一次 `session/list` 确认库可读，再执行冷订阅；冷打开耗时双口径报告：墙钟（订阅发出至 ACK 到达、至首帧 `v4/conversation/frame` 到达）与协议内计时（ACK `openTiming.cliSessionRestoreMs`/`initialFrameEncodeMs`/`sessionRuntimeState`/`snapshotRowCount`），两口径不得混称。基线为 `c6efef4b` 进程（同合成 fixture 库内容、同一隔离口径；源码形态运行依赖在工作树内构建基线包 dist 并将工作树内包的 `@zcode/*` 链接重指向基线工作树，第三方依赖复用当前安装），与当前版交替采样、每版至少 7 次、预热不计入样本；每样本使用同一 fixture 库的独立复制件（迁移与页缓存冷热不得由先行版本传给后行版本），报告两口径中位数、P95、改善率、子进程峰值 RSS（父进程采样）与事件循环最长延迟（子进程 `request_lane` 日志的 `eventLoopDelayMaxMs` 字段，缺失时如实记为未采集）。障碍面在同一 harness 内断言：大会话冷订阅进行中，他会话 `session/read`、`session/list`、`v4/commands/query` 对账旁路与 `sessionStorageUsage` 只读通道须先于屏障释放完成，`v4/conversation/unsubscribe` 与 stop 通道有界释放，stdin EOF 后子进程正常退出；冷 `rowsRange` 冷查询在屏障期与同一唤起单飞的预期关系如实记录。斜杠菜单、模拟额度查询与同 Host Web 首包属于 Host/UI 面，不在 CLI stdio 进程内覆盖，登记为 Host 侧未覆盖项与补测路径，不得以 CLI 进程内结果冒充覆盖。

最新正式对照（2026-12-12，7+7 交替有效样本，120MiB 合成库 2270 消息 / 10213 事件，双版内容摘要一致）：订阅墙钟中位数当前版 1784ms、基线 1812ms（改善 1.5%）；首帧 1788ms 对 1819ms（1.7%）；协议内恢复 1721ms 对 1750ms（1.7%）；子进程 RSS 峰值当前版 824.1MiB、基线 871.9MiB；事件循环最长延迟当前版 684ms，基线未采集（旧版无该日志字段）。第 1 项 ≥35% 门槛未通过。阶段计时归因：当前版订阅段中投影回放约 528ms（折叠 413ms + 计量 114ms，另有快照编码与旁路同线程竞争），恢复段一遍解码约 650ms 量级（分页读取与解码，两版共有）；本轮已收窄并验证生效的三处为压缩片段窄读部分索引（百毫秒级→约 0）、批量水合逐事件序列化改抽样计量（约 -100ms）、工具输出截断消除全文编码（改为头尾片段化，输出经 650 语料逐字节一致验证），合计约 160ms 量级，不足以覆盖 35% 缺口（约 600ms）。最大剩余阶段为恢复段一遍解码与投影全量行驻留（O(事件数) 折叠，属「投影只驻留有界窗口」完成条件，未实施）；按第 1 项口径不以局部优化通过结项，继续推进须另立投影有界驻留改造。
10. `pnpm typecheck`、`pnpm --dir apps/zcode-cli typecheck`、`pnpm lint`、`pnpm fmt:check`、`pnpm architecture:check --changed` 通过；改动涉及的 bootstrap/adapters/shared/services/UI 测试真实执行并报告结果。
11. 用可控屏障暂停一个大会话的快照装配：已 ready 的无关会话 `v4/commands/query` 对账在屏障解除前完成；同一会话的对账等到其屏障通过，不误报 `unknown`。额度上游被卡住时其他来源额度与会话交互照常完成（验收口径见 `database-execution-governance.md`）。

## 关联 spec

- `session-storage-warning.md`：扫描产品规则、超时与取消、UI 状态。
- `conversation-timeline-turn-window-fill.md`：取窗整轮契约与补齐事务。
- `conversation-work-segment-usage.md`：usage 口径、冷恢复收口不变量。
- `plan-card-execute.md`：执行入口、目标档位、确认弹窗。
- `cold-hydration-running-turn-marker-order.md`：冷恢复事件合并顺序。

## 负面边界

- 不删除历史、不迁移新会话、不降低字节安全上限、不跳过校验、不缩短历史内容、不用延时兜底掩盖同步问题。
- 不承诺加快模型推理与工具实际执行；不把纯函数改善宣传为端到端改善。
- 不把所有查询并行化；CommandInbox 准入、owner/lease、stale run、workspaceIdentity 隔离不变。
- 不引入通用持久化集合库或跨模块 COW 框架；不为本项引入数据库迁移。
- 真实会话数据只读测量，诊断与测试写入只发生在临时 fixture；不操作正在运行的 YCode。
