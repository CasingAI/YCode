# Command Row Actions 增量物化

投影（`apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/product-projection.ts`）的
`materializeCommandRowActions` 为 edit/retry/fork/rewind-files 行动入口生成 `row.upserted`
delta。本 spec 只约束物化的时机、准入与等价性；行动资格的业务语义
（canEdit / editTruncateTurns 见 `message-history-edit.md`，canRetry 见
`background-result-turn-collapse.md`，canFork / canRewindFiles 见各自领域 spec）不变。

## 物化时机与展望口径

- 物化运行在快照替换与行索引推进（`updateRowIndexAfterImmutableApply`）**之前**：
  此刻 `snapshot.rows.window` 尚不含本批 appended 行、仍含待删行，
  `rowsByTurnId` / `latestAssistantRowId*` 索引同样滞后。一切派生量以
  「展望行序列」为准：window 裁掉 `row.removed` 后缀、叠加本批 appended、
  upserted 行取本批 overlay 新版本。
- 全量重建禁止再走 `applyConversationDeltas` 整窗不可变复制（冷恢复平方级热点
  的同源问题）；展望序列只复制一份行引用数组。

## 准入（incremental admission）

| 本批 delta 形态 | 路径 |
| --- | --- |
| 仅 `row.delta`（流式文本 chunk） | 直接返回空：任何资格项都不依赖文本内容 |
| 行结构（append/upsert），无新轮、无删行、guard 键未变 | 增量：只重算本批触碰行 + 资格换行波及行 |
| `row.removed`、新轮首行 append、`pendingInteractions` patch、`control.activeWorks` 引用变化 | 全量重建 |

- 增量路径的波及集合：本批触碰行 ∪ 同轮被接棒的旧 latest assistant 行（撤销
  canFork）∪ 上一次实际发布的 retry 入口行（资格换行时撤销 canRetry）。
- 可编辑资格 `editableEntityIds` 在非全量批**只增不减**：target 登记与 userInput
  行登记同批（`registerCanonicalUserRowTarget` / `onAssistantMessageStart`），
  target 撤销只发生在 rewind 删行（走全量）。本批无 userInput 结构行时原样
  复用上次集合，不重算。
- guard 键检测用引用比较：controlPatch 对未变化的数组保留引用，浅合并后
  `activeWorks` 引用不同即视为运行状态切换。
- 新轮 append 必须升级全量：新轮使所有存量可编辑行的 `editTruncateTurns`
  整体 +1，增量路径无法触达存量行。

## 索引维护

- `latestAssistantRowIdByTurnId` / `latestAssistantRowIdOverall`：appended 的
  assistantText 行增量接棒（rowId 单调，appended 总是 window 尾最大）；
  `row.removed` 与 hydration 收口后从快照全量重建
  （`rebuildLatestAssistantIndexes`）。
- `publishedRetryableRowId`：记录上次物化实际发布的 retry 入口，供增量路径
  撤销旧入口；全量重建末尾刷新。
- `cloneProjection` / `adoptProjection` 必须携带上述字段与 `rowsByTurnId`，
  候选事务与已发布状态使用同一套索引契约。

## 等价不变量

- 同一事件序列下，增量物化与「逐事件全量重算」的终态行 actions 逐字段一致；
  直播与冷恢复（批量期间跳过物化、收口一次性全量重建）收敛到同一终态。
- 派生物化不经 `attachRevision`、不递增修订号（与 usage 物化同规）。
- 回归测试：`test/editableUserRowActions.test.ts`、
  `test/editFileRewindProjection.test.ts`、
  `test/editGuideSteerRewindProjection.test.ts`、
  `test/executionModelIdentityProjection.test.ts`、
  `test/workSegmentUsageHydrationEquivalence.test.ts`。
