# 队列项命令的准入判据

> 状态：已实现。适用面：`apps/zcode-cli` 的 v4 队列命令组（`deleteQueueItem` / `editQueueItem` /
> `reorderQueueItem` / `sendQueuedNow`）与 `packages/ui` 的 v4 队列面板。

## 1. 问题

队列面板上的「移除 / 编辑 / 立即 / 拖拽排序」四类操作，目标是**某个队列项**，不是整张会话投影。
但它们此前和其它 CAS 命令一样，要求信封里的 `baseRevision` 等于 CLI 当前的会话 revision。

会话 revision 的递进规则是封闭的（`apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/projection-state.ts`
的 `REVISION_BEARING_PATCH_KEYS`）：行结构变化 + A 区（control / availability / inputRouting / meta /
config / queue / pendingInteractions / backgroundWorks / subagents / sandbox / goal / plan / agentWorktree）
任一变化各 +1。其中绝大多数与「我要删的那一条排队消息」无关——别的消息入队、当前轮的控制态切换、
子代理状态迁移都会推进它。

客户端手里的 `baseRevision` 来自最近一次收到的投影快照。桌面 continuous 链路推送密集，快照通常只
落后一两个 revision；Web / 手机 replayable 链路的推送间隔明显长于一次命令往返，客户端的
`baseRevision` 天然落后于 CLI 当前 revision。

结果是：一条**仍然好好躺在队列里**的消息，删除与编辑都被判 `proto.staleRevision` 拒绝。删除是
fire-and-forget，失败只落 warn 日志，用户看到「点了没反应」；编辑要把正文退回输入框，被拒后弹
「未能把排队消息退回输入框，请重试。」

## 2. 产品规则

1. **以目标队列项为准入条件。** 队列项命令的准入只看目标项自身是否仍可操作，不再要求整会话
   revision 相等。与 `forkAssistant` 的处理同构：目标是一个稳定边界时，全局 revision 推进不构成
   拒绝理由。
2. **`baseRevision` 仍然必带**，只作审计用途，不再参与裁决。协议信封不变：
   `COMMANDS_REQUIRING_BASE_REVISION` 仍含这些命令，`parseCommandEnvelope` 的校验不变。
3. **代际与行目标校验不变。** `baseLogEpoch` 与 row target 语义不变；本规则只放宽 revision 相等这一项。
4. **保护不丢。** 目标项不可操作时必须拒绝或幂等收口，不能把「已经不在队列里」的旧投影当成可删除项。

## 3. 状态所有者与判据

| 事实                   | 所有者                                  | 判据                                                         |
| ---------------------- | --------------------------------------- | ------------------------------------------------------------ |
| 队列项是否存在         | v4 投影 `snapshot.queue.items`          | `host.getQueueItem(sessionId, queueItemId)`                  |
| 队列项是否正在派发     | v4 投影 `queueItem.dispatch`            | `"queued"` = 可操作；`"reserved"` / `"promoting"` = 正在派发 |
| runtime 侧是否已被占用 | core runtime `pendingInputReservations` | `removePendingInputById` 在被他人预留时返回 false            |

所有者分层（三层各管一段，不得互相代替）：

- **Core runtime**持有预留与执行事实：`pendingInputReservations`（进程内存，防多端/防 drain
  重复提升）、`foregroundPromotionLease`、排队项事件本身。准入结果只由它给出。
- **CLI bootstrap**负责自动发送策略（auto-drain 授权位、promotion lease 编排、失败重暂停），
  把 Core 的准入结果映射成带 `reasonCode` 的拒绝。
- **UI 只展示结果**：队列面板与暂停横幅只读投影 `queue.pauseReason` / `queue.autoDrain`，
  不本地推导失败原因；命令拒绝通过 toast 反馈（见 §5）。

裁决顺序（`apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/commands/handlers/queue.ts`）：

```text
投影里没有该项         → noop(queue.itemMissing)              // 已消费 / 已删除
dispatch.state ≠ queued → 拒绝(guard.queueItemReserved)        // 正在派发，删除会与派发竞争
removeQueueItem 失败    → noop(queue.itemMissing)               // 竞态：已被并发消费
```

`sendQueuedNow` 不走上面这条链：它有更强的 reserve → promote → remove 协议，准入判据由该协议
自己给。Core 的 `reservePendingInputById` / `markPendingInputPromoting` 返回可判别结果
（`PendingInputReservationOutcome`，`@zcode/contracts`），拒绝原因不再压成 boolean：

```text
granted                                   → 继续
rejected: alreadyReserved / ownerChanged  → guard.queueItemReserved        // 已被占用或预留归属已变
rejected: permissionPending               → guard.queueItemPermissionPending // 完全访问授权挂起
rejected: targetNotFound                  → guard.queueItemUnavailable     // 投影查不到目标轮次
```

历史教训：boolean 返回曾把三种失败压成同一个 false，bootstrap 统一误报
`guard.queueItemReserved` 并暂停队列——与投影丢项（见 §5）叠加后，用户看到的是
「点『立即』没反应、队列卡死」。UI 按 `reasonCode` 给 toast 文案
（`chat.queue.sendNowFailed.*`），未知 reasonCode 回落通用提示。例外：
`fault.command.queuePromotionCommitFailed`（start 已 admitted、仅队列项移除失败）有专属
文案，明确告知已开始发送并阻止重试——该场景下重试会双执行。

## 4. 事件顺序（删除）

```text
UI 点「移除」
  → deleteQueueItem 命令（baseRevision 仅审计）
  → CommandInbox：baseRevision 必带；不再比较 revision 相等
  → handler：目标项可操作性判定
  → runtime.removeQueueItem → TurnSteerDiscarded 事件
  → 投影 queue patch → 客户端快照更新
```

编辑（把队列消息撤回输入框）复用同一条删除命令：

```text
UI 点「编辑」
  → deleteQueueItem（同一命令）
  → ACK accepted → 才把正文恢复到 composer
  → ACK noop / 其它 → 不恢复，弹 chat.queue.editRestoreFailed
```

**关键不变量：只有 CLI 真的删掉了那一项，composer 才会拿到那份正文。** 已消费的旧投影不得被恢复
成草稿——否则用户会重发一条模型已经看过的消息。

撤回待引导（guide）消息复用同一条命令，准入边界不变：

```text
guide 项在投影中（delivery.admitted = guide）且 dispatch.state = queued
  → deleteQueueItem 允许
  → runtime.removePendingInputById 在首次 await 前用 pendingInputReservations 落锁，
    drainPendingInput 看到占用即放弃，撤回与消费只能有一方获胜
  → ACK accepted → 正文/附件恢复到 composer
drain 已 splice、TurnSteerDrained 未提交 → runtime 命中 pendingInputDrainIds，noop，不按 held 撤销
已 drain / 投影无该项 / runtime 未命中 → noop(queue.itemMissing)，不回填
reserved / promoting                    → guard.queueItemReserved，不回填
```

guide 与 queue 共用 `queueItemId` 与 `pendingInputId`，不新增命令。完整语义见
`docs/specs/pending-guide-withdraw.md`。

## 4.1 事件顺序（立即发送）

`sendQueuedNow`（`apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/commands/handlers/queue.ts`）：

```text
UI 点「立即」
  → sendQueuedNow 命令
  → reserveQueueItem → Core append dispatch=reserved 事件（失败 → 按 reasonCode 拒绝，无事件）
  → promotion lease（auto-drain 用 idle-only；手动提升用 after-current）
  → stop barrier（手动提升才抢占；goal-pause → abort，只 abort 不 await）
  → markQueueItemPromoting → Core append dispatch=promoting 事件
  → startPromptTurn / startManualCompact / applyGoalCommand
  → start admitted → removeQueueItem（TurnSteerDiscarded / session_input settled）
  → 投影 queue patch → 客户端快照更新

失败回滚：start 之前任一步失败 → releaseQueueItemReservation
  → Core append dispatch=queued 事件，原项原位保留；
  start admitted 之后不得 release（否则 remove 异常时另一端会重复执行），
  保持 promoting 供显式 resync/故障处理。
```

预留归属的异步复查（`apps/zcode-cli/packages/core/src/runtime/methods/steering.ts`）：
`markPendingInputPromoting` / `releasePendingInputReservation` / `discardHeldPendingInputById`
都在归属检查与落事件/落锁之间隔着 await（held 项反查 targetTurnId 或投影要走
`rebuildProjection`）；期间预留可能被另一端释放并重新预留。三者在 await 返回后、
不可逆变更（append dispatch 事件 / delete 预留 / TurnSteerDiscarded）之前必须复查归属，
不通过分别返回 `ownerChanged` / `false`，由调用方按拒绝处理。

自动发送（auto-drain，`apps/zcode-cli/packages/bootstrap/src/zcode-protocol/v4-bridge.ts`）失败时
重新 `setQueueAutoDrain(false, { pauseReason: "drainFailed" })`，失败原因随
`QueueAutoDrainChanged` 事件进投影并写入快照 `queue.pauseReason`，UI 展示专属文案（§6），
保留原项交用户显式恢复；只有 promotion lease 忙（`guard.queuePromotionBusy`，
`V4QueuePromotionLeaseUnavailableError`）才走 `scheduleAutoDrainRetry` 延迟重试，不暂停。
Stop / compact 失败后的 hold 与用户主动暂停不携带档位（投影按 manual 处理，向后兼容旧事件）。

## 5. 事件保留与投影完整性（游标钳点）

排队项的准入依赖 Core 投影里的 `pendingSteerInputs`（`targetTurnId` 推导、drain 顺序都以它为
准）。Core 投影由内存事件库增量折叠（`rebuildProjection`，缓存「已折叠投影 + 已折叠序号 +
已消费追加序位」），而事件库按 turn-window 保留策略淘汰瞬态事件——这引入过一条数据丢失链：

```text
turn N+1 的 TurnStarted 触发淘汰 turn N 的瞬态流事件
  → 内存 append 数组缩短
  → 增量折叠游标 cached.appendedCount（按淘汰前总数计数）越界
  → eventsPage 返回空页，空页被当作「无新事件」
  → 陈旧缓存被信任，淘汰后追加的事件（含 TurnSteerQueued 排队项）永不进入投影
  → reserve 查不到 targetTurnId 返回 false
  → bootstrap 误报 guard.queueItemReserved 并暂停队列
  → 失败的 reserve 不产生新事件，陈旧永不收敛（重试也失败）
```

修复语义（`apps/zcode-cli/packages/core/src/runtime/methods/message-persistence.ts`）：

1. `SessionEventStorePort` 提供可选 `appendPositionFacts`（单次同源返回驻留数与累计淘汰数，
   O(1)）。`rebuildProjection` 折叠前先做**游标钳点**：累计淘汰数大于缓存记录值，或驻留数
   低于 `cached.appendedCount`，即淘汰发生过，丢弃缓存整段重折叠。两个判据缺一不可——
   等长替换（淘汰数 == 追加数）时驻留数恢复游标值，仅凭驻留数识别不了淘汰，只有单调
   递增的累计淘汰数能证明前缀已移位。store 缺该能力时维持现状（不淘汰的 store 游标不会
   越界）。
2. 游标在界内但事件错位时，既有的 raw seq 连续性校验仍然兜底（缺口 → 全量重折叠）。
3. 已折叠的 `StreamingToolLedgerUpdated` 台账事实随缓存保留；淘汰后的全量重折叠会丢失已被
   淘汰源事件的台账——这是与既有 seq 缺口路径一致的刻意取舍（见
   `session-event-retention.ts` 注释），不为此叠加兜底分支。

验收方式：`apps/zcode-cli/packages/core/test/projection-cursor-eviction.test.ts` 以确定性序列
复现（淘汰 ≥1 条 + 追加 1 条排队项，修复前断言失败、修复后通过），另有「淘汰后追加事件数
超过淘汰数时缺口路径自愈」与「等长替换（淘汰 3 条 + 追加 3 条，驻留数恢复游标值）」两个
回归用例。

## 6. 负面边界

- 不放宽其它 CAS 命令：行目标类命令（`editUserQuery` / `retryTurn` / `forkAssistant` /
  `setAssistantFeedback` / `applyFileRewind`）与配置类命令仍按各自的准入规则裁决。
- 不改信封 schema：`baseRevision` 依然必带。
- 不新增 renderer 本地队列状态：队列面板仍然只读投影；暂停横幅按投影 `pauseReason` 选文案
  （stopped / error / drainFailed / generic），drainFailed 是 auto-drain 自动提升失败的专属
  档位（事件 `QueueAutoDrainChangedPayload.pauseReason` 携带，快照 schema 同步放行）。
- 不为删除失败新增 toast：队列面板保持安静，失败仍走 warn 日志；UI 已按
  `dispatch.state !== "queued"` 禁用该行的按钮。「立即」失败与「继续」拒绝例外：二者没有
  按钮禁用等前置可见性，失败必须有 toast 反馈（§3 的 reasonCode 文案与
  `chat.queue.resumeFailed`）；两个 handler 的传输异常（dispatchCommand rethrow）同样
  必须 toast，不得留成 unhandled rejection。

## 7. 验收

1. Web 端：会话运行中排一条消息，等 CLI 侧 revision 推进（再排一条、跑一轮工具）后再点「移除」——
   该项被删除，不出现「点了没反应」。
2. Web 端：同样条件下点「编辑」——正文回到输入框，不弹「未能把排队消息退回输入框」。
3. 目标项已被消费（刚被自动 drain）后再点「编辑」——正文**不**回到输入框，仍弹失败提示。
4. 目标项正在派发（`dispatch.state` 为 `reserved` / `promoting`）时删除——被拒绝，该项不被删除。
5. `deleteQueueItem` 仍必须携带 `baseRevision`；缺失时信封解析即拒（`proto.invalidPayload`）。
6. `editUserQuery` 等行目标命令在 revision 落后时仍判 `proto.staleRevision`，语义不变。
7. 淘汰后追加的排队项必须出现在 Core 投影中（§5 的复现测试）。
8. reserve 拒绝按真实原因映射：`targetNotFound` → `guard.queueItemUnavailable`、
   `permissionPending` → `guard.queueItemPermissionPending`、`alreadyReserved` /
   `ownerChanged` → `guard.queueItemReserved`；UI 对「立即」拒绝显示对应 toast。

单元测试：`apps/zcode-cli/packages/bootstrap/test/queueItemCommandAdmission.test.ts`、
`apps/zcode-cli/packages/bootstrap/test/commandModelBindingCompact.test.ts`（reasonCode 映射）、
`apps/zcode-cli/packages/core/test/projection-cursor-eviction.test.ts`（投影完整性）。

## 8. 非目标

- 不做「客户端重试直到 revision 命中」的通用 CAS 重试机制（配置类命令已有自己的有界重试，
  见 `packages/ui/src/v4/SessionPane.tsx` 的 `dispatchConfigCas`）。
- 不改队列项 id 空间与投影结构。
- 不改 `sendQueuedNow` 的 reserve / promote / remove 生命周期。
