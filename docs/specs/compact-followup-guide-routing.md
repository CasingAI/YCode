# 压缩期间保留当前任务的引导意图

## 产品规则

- 当前普通任务在 `pre_request`、`mid_turn` 或 `reactive` 阶段压缩上下文时，普通发送继续遵循会话的 `followupMode`：`guide` 引导当前任务，`queue` 排队执行下一轮。不得因为压缩标记存在而把引导静默转换为队列。
- 独立手动 `/compact`（`standalone_turn`）没有可引导的普通任务，仍接受未来输入并入队。
- 缺失压缩阶段、没有活动普通任务、目标验证中等无法确认可引导的状态继续入队，不猜测运行时能力。
- 引导不取消、不抢占压缩。压缩结束后由既有运行时安全边界消费引导；异常终结时沿用既有 guide 转 queue 的显式事件，不丢失已接受输入。
- 压缩操作锁不变：不能重复压缩，也不开放队列项的“立即发送”。本次不改变修饰键的显式投递选择。

## 状态所有者、接口与边界

- Core 的活动 turn 是已接受输入的唯一所有者，沿用 `pendingInputs`、`TurnSteerQueued` 和既有 guide drain。Renderer 不新增压缩中的待引导队列。
- `CompactStarted` 已有 `phase` 是压缩阶段的事实来源。ProductProjection 将它投影为 `activeWorks[].compactPhase`（可选枚举 `standalone_turn | pre_request | mid_turn | reactive`），保留 retry 期间已知阶段，终态随 compact work 移除。
- ProductProjection 从同一组 `activeWorks` 派生可引导的任务内压缩状态；普通任务必须仍处于 running 且有 `primaryTurn` 或可引导的 `goalContinuation`，并且不能处于 goal verifier。设置切换和队列更新重算同一个路由，不维护第二份状态。
- 普通 `sendText` 仍通过现有 CommandInbox admission 与 `requestedDelivery` 解析进入 Core；不新增命令、不改变 owner/lease、workspace identity、跨 Host 路由或 stale run 防护。
- 可选协议字段兼容旧快照；缺少字段时安全退化为队列。无持久化迁移。共享 v4 snapshot schema 提供类型与运行时校验。
- 形式化规则表区分任务内可引导压缩和独立压缩；旧上下文不带新字段时保持既有队列规则。

## 事件顺序

```text
Core 活动普通 turn（唯一 pendingInputs 所有者）
  → CompactStarted(phase=pre_request|mid_turn|reactive)
  → ProductProjection.activeWorks(compactPhase) → inputRouting=guide
  → UI 普通发送 → 既有 sendText / CommandInbox → Core.pendingInputs(guide)
  → CompactCompleted → 摘要写回（不修改 pendingInputs）
  → 既有 guide drain 安全边界 → 当前任务消费引导

Desktop continuous ──实时事件─────────────┐
                                        ├─ 同一投影规则、同一运行时 owner
手机 replayable ──snapshot / 事件回放─────┘
```

事件 id、命令 id、执行 lease 和重放去重沿用既有机制。重试不创建新的输入所有者；旧 turn 终结后不得把压缩阶段用于新 turn 的能力推断。

## 验收场景

1. 普通 turn 运行且 followupMode=guide，分别进入 pre_request、mid_turn、reactive 压缩：路由始终 guide；普通发送不生成 queue 投递。
2. 同样的压缩阶段在 followupMode=queue 下仍为 enqueue；压缩期间切换设置立即重算路由。
3. 独立 standalone_turn、阶段缺失、无 primaryTurn/goalContinuation 的压缩在 guide 设置下仍为 enqueue；目标续跑的普通 turn 与 primaryTurn 一致保留 guide。
4. 压缩 retry 保留阶段；完成、失败和取消清除 compact work，恢复普通任务路由；重复压缩和 sendQueuedNow 仍受 compactOperationLock 限制。
5. Live 与 cold replay 得到相同 compactPhase 和输入路由；共享 snapshot schema 解析后字段不丢失。
6. Core 在压缩进行中接收 guide，压缩写回后引导仍在 pendingInputs，随后通过既有消费边界交付而非队列执行。
7. 交互回归场景：会话设为引导，任务内自动压缩时点击发送；消息投递为 guide 且不进入队列面板。独立 /compact 时发送仍进入队列。不得为本测试自动操作正在运行的 YCode；可用投影/命令集成测试验证链路，真实 GUI 未运行时明确报告。
