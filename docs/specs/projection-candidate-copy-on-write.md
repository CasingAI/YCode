# 投影候选事务按需复制（copy-on-write）

`ProductProjection.applyEventAtomically` 在独立候选投影上归约事件、校验通过后才
adopt。wire 快照计量拒绝（logical frame assembly 上限）依赖「拒绝时已发布状态零
污染」。本 spec 约束候选复制策略；资格语义见
`command-row-actions-incremental-materialization.md` 与各领域 spec。

## 现状与目标

- 旧实现 `cloneProjection` 对约 30 张 side-map/set 做全量复制（其中
  `rowsByTurnId`、`entityIdByRowId`、`rowIndexById` 等与行数同阶），每次
  TurnComplete / TurnError / 超上界事件都要付 O(总状态) 复制。
- 目标：候选与已发布投影共享集合对象，**候选第一次写某张表时才复制该表**
  （copy-on-write）。复制成本从 O(总状态) 降到 O(脏表)，接受时按表物化。

## 机制

- `CowMap` / `CowSet`（`copy-on-write-collections.ts`）实现完整 `Map` / `Set`
  接口：读路径走 `own ?? base`（base 为共享的已发布表，候选不得原地修改），
  写路径（`set` / `delete` / `clear` / `add`）先 `ensureOwn()` 把 base 整表
  复制为 own 再改。投影字段保持 `Map<K,V>` / `Set<T>` 类型——原生集合与 Cow
  包装结构兼容，约 7000 行 reducer 的直接 `this.x.set(...)` 调用点零改动。
- 整表重赋值的位点（`rowIndexById` / `rowsByTurnId` /
  `latestAssistantRowIdByTurnId` 重建、`editableEntityIds` 重算等）直接赋
  原生集合：候选从此拥有独立表，语义与首写复制一致。
- **值对象整值替换不变量**：所有集合条目的值都不原地改写。get→原地改值的
  位点会把改动直接打进已发布投影的共享值对象，绕过首写复制。审计改造的两处：
  `rowsByTurnId` 的轮下标分组从 `bucket.push` 改为整组替换（直播路径只付该轮
  数组的拷贝，不复制全表）；`fileToolInputPreviewByCallId` 的 pending 累计与
  发布时间戳改写副本。其余深表（subagent usage/续跑基线、hook pending）本就
  以整值 `set` 写入。新增字段或改值路径必须保持该约定。
- 小对象与标量字段（`contextWindowState`、`normalizationDiagnostics`、流式
  行 id 游标等）保持旧 eager 复制：体积 O(1)，不值得引入包装。

## 所有权与物化

- `adoptProjection` 对每个集合字段物化：`CowMap` 取 `own ?? base`（原生集合），
  原生集合直接转移。已发布投影此后不再持有任何 Cow 包装。
- 拒绝路径直接丢弃候选：已发布投影的字段从未离开 base（首写复制保证了 base
  的只读性），零污染。
- hydration 批量路径不经候选包装：候选自己 `beginHydrationReplay` 时把字段
  指向 accumulator 的原生表（原地推进），收口后随 adopt 整体转移，语义不变。

## 等价与零污染不变量

- 同一事件序列下，accept 路径的终态（快照 + 全部 side 表）与旧全量复制实现
  逐字段一致。
- 任意事件在 always-reject 的原子应用后，已发布投影的快照与 side 表与其应用
  前逐字段一致（differential 测试逐事件类型覆盖）。
- Cow 包装只存在于候选生命周期内；`CowMap`/`CowSet` 不进入 wire 协议、不对外
  发布，诊断计数器除外。

## 验证

- `test/projectionCandidateCopyOnWrite.test.ts`：构造覆盖行结构、工具、子代理、
  hook、compact、turn 终态的事件序列，逐事件以 always-reject 原子应用并深比较
  已发布状态（零污染），再以 accept 应用并与非原子 `applyEvent` 终态对比
  （等价）；断言接受路径下 Cow 表被物化为原生集合。
- 回归：`executionModelIdentityProjection.test.ts`（含既有原子拒绝用例）、
  `productProjectionLifecycle.test.ts`、publisher/wire 相关测试。
