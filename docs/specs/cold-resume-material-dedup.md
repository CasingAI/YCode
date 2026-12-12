# Spec: 冷恢复有界代次读取与产物定位索引

## 目标

超长会话冷恢复（activation/resume → 首次 READY hydrate → 投影种子）曾对同一份持久材料多次全量读取：父 transcript 在 resume、首次 hydrate、subagent seeds 三处可各自执行一次完整 `store.messages`（单次 660–730ms、part JSON 约 104MB）；artifact 摘要为每条 checkpoint 重新 `readdir` 会话目录（约 900 条时 0.78–0.82s，目录单次索引 0.25–0.26s 且结果等价）。2026-12-11 修订：恢复权威材料不再是「每代次一次完整 `store.messages`」，改为代次绑定、单飞的有界读取器（按用途取尾窗、范围页、ID 集合与窄字段），并给产物定位建作用域内目录索引。全量遍历只允许入口清单（`unbounded-history-read-inventory.md`）登记的显式批处理。同日口径再修订：普通打开也唤起会话（订阅即唤起），唤起成本由「从最后一个有效压缩边界起分块读入模型上下文」的窄读边界收敛，不再登记冷观察只读尾窗路径；代次材料暂存作用域在 close/deactivate/dispose 时必须显式释放，不只靠成功消费删除。

## 产品规则

### 回退并压缩后重新打开

界面历史与模型续聊范围不同。持久层完整有序 ID → 桥接层只裁剪一次回退分支 → 按 ID 复用同代次原始消息，缺失部分每批最多 32 条补读 → 对话和子任务共用同一主线 → 桌面连续推送 / 手机快照与补发。缺行报错，不发布残缺历史。代次释放规则不变，无数据迁移。

模型只读取压缩边界之后和保留段。保留段按恢复页大小分批读取，插在锚点紧后，缺锚点时插在首条之后。仅模型使用清零副本。验收覆盖回退后追加、再压缩、无复用材料、跨页、两种客户端，旧分支不可复活，压缩前和回退后消息均可见。

### 代次有界读取（取代「父 transcript 只读一次」）

- **同一恢复代次一份有界读取器**：`activateSessionForResume` 建立代次绑定的有界读取器并显式传递，不再把完整消息数组当权威材料。首次 READY hydrate（`cold-event-merge` 的分支合成）、usage 统计与 subagent seeds（`v4-bridge` 构造的 subagent 目录种子）按各自用途向读取器取尾窗、范围页、ID 集合或窄字段（`messagesPage` / `orderedMessageIds` / `sessionIndexFacts`、`sessionSnapshotDerivedFacts` 等，能力形状见入口清单），不得各自再整包读 store。确实需要遍历全部历史的步骤按显式批处理登记分批执行，单批字节与内存峰值不随历史增长。
- **订阅即唤起**：普通打开、切换会话与定位与续聊走同一完整激活语义（`ColdSessionResumeCoordinator.ensureResumed` 单飞 → runtime resume → 首次 READY hydrate），不再区分「冷观察只读尾窗不激活」。依据：结构化投影（`totalCount`/`firstRowId` 全序口径、pendingInteractions、目录骨架与锚点查找）依赖全序归约，订阅尾窗化须另建冷观察 publisher 态，成本与风险高于收益，本批不立项；唤起的持久读取成本改由下一条窄读边界收敛。`rowsRange`/`queryDirectory` 冷查询复用同一冷恢复管线与同一代次材料，与订阅共用单飞，不另建观察通道。唤起不创建第二个 runtime、队列或已接受命令事实；既有 owner/lease、运行时代次与 attachment 代次校验不变。
- **唤起窄读边界（模型上下文）**：唤起拼模型上下文时先在存储层定活动分支有序 id 集并定位最后一个有效 compact boundary，从该 boundary 起用 `messagesPage` 按序分块读入（preserved segment 保留段为唯一例外回读段），不得先整包解码全部历史再在内存裁剪。补投升格、compact timeline 修复等持久变更后按受影响范围窄刷新（升格只补新消息 id、compact 修复只读 compaction part 子集），禁止整包重读冒充范围刷新。没有有效压缩且超出模型预算时走既有有界输入/压缩策略，禁止静默只取末尾；未压缩会话的模型历史驻留面不因本次改造收窄（provider 可见 active 分支仍须完整驻留内存），本条只约束持久读取与解码峰值，不承诺驻留有界。分支合成、usage 与 seeds 需要的全历史步骤按显式批处理分块执行（id 集、窄字段或逐页喂入），单批峰值不随历史增长；每种窄字段的使用点登记在入口清单。
- **覆盖 live-未-READY 路径**：前一请求已完成 resume、下一请求看到会话已 live 但 READY 协调未收口时，同样消费该代次读取器与暂存作用域（`resumeMaterialScope`），成功物化消费后即删；协调入口（`ColdSessionResumeCoordinator`）的既有单飞语义不变。live-未-READY 不得触发第二次整包读取。
- **dispose 显式清理**：网关 `disposeSession`/`deactivateSession` 清理会话运行时、以及 gateway `dispose()` 时，经新增宿主可选钩子回调 bridge 删除对应会话的暂存作用域（`resumeMaterialScope`）。deactivate（Resident 回收）后下一次订阅走全新恢复，与成功消费删除同口径清理；不靠 TTL、不靠下次覆盖写入。生产 bridge 必须注册该钩子；未注册时仅保留既有成功消费删除语义以兼容测试夹具。
- **有效分支材料共享**：分支合成（裁剪、raw seq 对齐）每代次只做一次，基于稳定序键与有序 ID 集合，产物（合成后的分支视图）同时供 hydrate 与 seeds 使用；不得出现「hydrate 用裁剪后分支、seeds 用全量原始消息」的口径分裂。分页跨批不得拼接两个分支版本：同一代次材料绑定可验证代次，遇到相关变更按操作契约重取或返回 stale，并限制重试次数。
- **材料失效条件（全部失效，无 TTL、无永久缓存）**：成功 hydrate 消费后、分支更改（revert/rewind）、消息持久变更（补投 `collectRecoverableUserInputs` 升格、compact timeline 修复）、持久变更触发的范围刷新、会话关闭/deactivate、恢复失败、Host dispose（经上条钩子显式删除）。失效即丢弃引用，不保留第二份百 MB 历史。
- **冷恢复代次内每条消息只解码一遍**：同一恢复代次内，同一消息行不得被分段读取多次——runtime 恢复（读文件状态与模型上下文水合）、订阅即唤起登记的代次读取器、子代理种子父候选收集三处是一次恢复的同一材料，各自消费同一份已解码活动分支数组，不得再启动第二遍整包解码、不得把「每次调用各自整读一次」当作回落。每条消息只在恢复开始时解码一次并喂入各消费者；各消费者只保留自身需要的归约结果（读文件状态表、模型历史登记、活动分支数组即归约结果本身），不得各自保留第二份百 MB 对象图。恢复期写后失效点（补投升格、compact timeline 修复）在归约之前整代次作废并重算，不保留「写前已归约、写后半刷新」中间态；写后读不一致按代次失效全量重算，不做点读补丁。代次读取器的页长是冻结的解码批次，不代表重复解码计数——验收按「每条业务消息在存储层解码一次」计数（可计数 store 夹具记录每个 message id 的解码次数），同一代次内不得>1，写后失效重算代次才允许为 2。worker 回源与订阅 hydrate 必须是同一消费者的同一份代码路径，不得 core 与桥接层各写一份分支合成。
- **冷恢复代次内派生事实只算一遍**：恢复段的 cache 聚合与桥接段的 usage 种子消费的是同一批 `sessionSnapshotDerivedFacts` 派生事实（cache 累计、尾部候选等）。同一恢复代次内派生事实只计算一次：runtime 恢复段算出后经恢复结果同代次交付给桥接层，桥接层直接消费该派生事实组装 usage 种子，不得再调用第二遍 `sessionSnapshotDerivedFacts`；代次失效条件与消息材料同一套（成功消费、分支更改、持久变更、close/deactivate/dispose、恢复失败），派生事实不得跨代次留存。缺派生事实的旧调用方按既有口径整段回落窄链自算（旧 adapter/test double 兼容），生产冷路径有派生事实在场时不得再算第二遍（可计数仓储证明同代次派生调用次数 ≤1）。派生事实的计算面为恢复代次已解码活动分支的内存材料（cache 累计与 context usage 尾候选均为对消息 info 的纯内存迭代，与仓储窄链逐字段同口径）：恢复段优先在内存材料上计算并交付，仓储 `sessionSnapshotDerivedFacts` 只在内存材料不可用时回落，不得为派生事实对同一批消息行再启一次仓储扫描。
- **允许的刷新**：真实持久变更（补投升格、`persistedMessagesReloadRequired` 同类触发）、恢复失败重试、compact 修复后的再对齐——按受影响范围刷新代次材料并记录日志事件（原因，非性能数字）。无持久变更时不重复扫描同一历史；除此之外的重复整包读取都是缺陷。
- **断言口径**：无持久变更的冷恢复全链路对无界 `store.messages` 的调用次数必须为 0（测试用可计数 store 夹具证明，不仅比较展示内容），断言覆盖 V4 冷订阅、`rowsRange` 冷查询与旧协议 resume 三个入口；有界读取由协调器单飞，同代次同一范围只取一次。冷路径 usage 改走 `sessionSnapshotDerivedFacts` 窄链（不传整包）；生产 store 均已实现窄查，缺窄查能力时显式报错（fail-closed），禁止回落全量整包——该口径与旧协议快照「能力缺席回落全量」不同，因为冷恢复已有专用代次契约，不存在旧调用方兼容需求。

### raw seq 回填轻量通道

- raw seq 缺口回填（`backfillEvents`）只读**持久 raw events**（保留原始 seq/id），不得为补 seq 走完整激活入口（transcript 读取、artifact 摘要、usage 统计、subagent seeds 全量合并）。
- 回填不得把冷合成 1..N 的序号当 raw seq 使用；raw seq 水位与缺口判定的既有所有者不变。
- 完整激活与 raw 回填是两个显式不同的入口；后者消费前者已物化的结果时必须显式传递，不得隐式回退到重新物化。

### 产物定位目录索引

- artifact 读取在同一次恢复作用域内按（存储根、scheme、会话目录）建一次目录索引（artifactId→文件名映射），后续 `read`/`stat` 共用该索引定位，不再逐条 `readdir`。
- 索引由当前恢复作用域持有，作用域结束即释放；不跨会话、不跨恢复代次留存。
- 目录内容变化（恢复期间新写入、删除的产物）按 **exact miss** 处理：索引未命中时刷新一次目录枚举再查找；不用定时刷新。
- URI、磁盘文件名与历史持久格式全部不变；旧两种 URI scheme 可读；不扩大目录根、不跟随不受控 symlink、路径分段净化与大小写语义按平台保持。
- 摘要聚合继续使用现有最多 8 worker 的分组；结果按排序归一后与逐条读取逐字节等价（含错误语义）。

### 压缩片段窄读索引（存储侧）

- 压缩片段子集窄读（定位最后一个有效 compact boundary、compact timeline 修复）走部分索引（migration `0029_compaction_part_index`，只收录 `type='compaction'` 的片段，键序与会话内稳定序一致）；此前 json_extract 过滤逐行解析整表片段数据，120MB 级会话约百毫秒，多数会话压缩片段为零、扫描纯属浪费。
- 与 0026 文本片段索引同形：由 SQLite 在既有写路径上自动维护，不新增写入口，不改变查询语义与返回顺序；查询计划未命中该索引时属于回归（验收用 `explain query plan` 断言）。

## 状态所有者与事件顺序

```text
activateSessionForResume
  └─ 建立代次有界读取器（单飞、代次绑定）
       └─ 恢复材料作用域（代次绑定）
            ├─ record.app.resume({ boundedReader })
            ├─ 首次 READY hydrate ← 读取器（尾窗/范围页/窄字段，不再整包重读）
            ├─ usage 统计 / artifact 摘要 ← 同一读取器 + 目录索引作用域
            └─ subagent seeds ← 同一读取器（同一分支代次）
普通打开/切换/定位：订阅即唤起（ensureResumed），唤起窄读从最后一个有效 compact boundary 起分块读入（保留段例外回读），无有效压缩超预算走既有有界策略、禁止静默截尾
无效化：hydrate 消费 / 分支更改 / 持久变更 / close / deactivate / 失败 / dispose（网关经宿主钩子回调删除暂存作用域）
```

- 材料作用域由 resume 协调边界持有（与 `ColdSessionResumeCoordinator` 同层），不是全局缓存；调用方显式传递有界读取器。旧 `?? store.messages` 兜底删除：显式传递链外的调用点必须补传读取器，缺失时显式报错，不再静默整包兜底；材料代次不一致时返回 stale 结果由上层按契约重取，不拼接混合分支。网关侧新增宿主可选钩子，在会话运行时清理（`cleanupSessionRuntime`）与 gateway `dispose()` 时回调删除对应作用域；生产 bridge 必须注册，未注册时保持既有成功消费删除语义。
- raw 回填通道由 v4 gateway/backfill 路径持有；事件顺序：水位缺口判定 → raw events 读取 → 原始 seq 保留合并，不进入投影 revision 发布以外的路径。

## 验收场景

1. 冷恢复（无持久变更）：可计数 store 夹具证明无界 `store.messages` 调用次数为 0，有界读取单飞；hydrate 与 seeds 的分支内容一致（同一裁剪口径、同一分支代次）。断言覆盖 V4 冷订阅、`rowsRange` 冷查询与旧协议 resume。
2. 普通打开/切换/定位：订阅即唤起完整恢复（`ensureResumed` 单飞、runtime resume、首次 READY hydrate），与续聊共用同一管线，不创建第二个 runtime；`rowsRange`/`queryDirectory` 冷查询复用同一管线与代次材料。
3. live-未-READY：resume 后紧接 subscribe，无第二次整包读取；并发首订阅共享同一单飞。
4. 持久变更范围刷新（补投升格 / compact 修复）：允许按受影响范围刷新一次并记录原因（补投只读升格消息 id 的窄刷新、compact 修复只读 compaction part 子集）；禁止整包重读；其余路径不重读。
5. 分支 revert/rewind 后再次恢复：旧材料已失效，按新分支重建，无 stale 引用；分页跨批遇代次变更返回 stale 或按契约重取，不出现混合分支拼接。
6. missing raw event / undelivered 回填：只读 raw events，日志与计数证明未触发 transcript/artifact/usage/subagent 物化；回填行的 raw seq 与持久值一致。
7. 约 900 条 checkpoint 的恢复：目录枚举次数 = 目录数（含 exact miss 刷新），摘要输出与逐条 readdir 基线排序归一后逐字节一致；恢复期间新写入的产物可被 exact miss 找到。
8. 旧 URI scheme、缺失文件、并发写入、Windows 大小写：行为与基线一致，缺失不被伪装成成功。
9. 材料作用域在 close/deactivate/dispose 后释放：网关 `disposeSession`/`deactivateSession`/`dispose()` 经宿主钩子删除 bridge 暂存作用域；再次订阅走全新恢复，不消费旧引用。可计数夹具证明 dispose 后全新恢复重新走有界读取且无界调用仍为 0。
10. 唤起窄读边界：有有效压缩的会话经可计数仓储证明只分块解码 boundary 之后的行（preserved segment 保留段除外）；无有效压缩且超模型预算时走既有有界策略，不静默只取末尾、不新增截断分支。

## 负面边界

- 不改 wire snapshot 语义、不改分支裁剪规则、不改 raw seq 水位协议。
- 不引入订阅尾窗化/冷观察 publisher：普通打开即唤起为既定口径，尾窗仅存在于 wire 打帧边界与 `rowsRange` 分页；不为冷观察另建第二套投影或读取路径。
- 不为已驻留会话建常驻消息缓存；材料只在恢复代次内存在。
- 不新建磁盘索引数据库或持久 artifact 索引文件。
- 窄字段按用途登记：不得为省字节遗漏必需字段（如命令对账、投影合成需要的工具数据），也不得以完整性为由整包读取；每种字段的使用点登记在入口清单。
- 不操作真实会话数据库；测试夹具内存/临时目录。

## 验证

- bootstrap：恢复读取次数测试（可计数 store 夹具，断言无界调用为 0；覆盖 V4 冷订阅、`rowsRange` 冷查询、旧协议 resume 与 dispose 后全新恢复；原「无直传无暂存兜底恰好一次」用例随兜底删除改写为代次材料缺失显式报错）、`commandColdSessionResume.test.ts`、`forkInheritedColdFileChanges.test.ts`、raw gap 回填测试扩展。
- adapters：artifact 索引作用域测试（`toolArtifactStore.test.ts` 扩展，含约 900 条规模计数用例）。
- `mise exec -- node --import tsx --test <上述文件>` + `pnpm typecheck` + `pnpm --dir apps/zcode-cli typecheck` + `pnpm lint` + `pnpm architecture:check --changed`。
