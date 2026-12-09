# Spec: 会话订阅的 runtime 生命周期不变量

## 背景

CLI runtime 会因 workspace dispose、常驻池回收或懒启动换代而消失再重建。renderer
侧 `ConversationProjectionStore` 通过 `onRuntimeLifecycle` 接收 `unavailable` /
`available` 事件并重订阅。当前实现存在一条已复现的停滞路径：

```text
connect() 发起订阅（generation G1，在途）
  → unavailable：generation 升到 G2，安排 250ms 退避重连 timer
  → available：清掉唯一退避 timer；因 connectInFlight > 0 直接 return
  → 旧 ACK 迟到：G1 ≠ G2，被丢弃退订；finally 只把计数减回 0
  → 终态：status="connecting"、subscriptionId=null、无 timer、无在途请求
```

结果面板永久转圈，无正文、无错误入口、无自愈。隔离夹具（真实 store + 内存
transport）已复现：`unavailable → available → 旧 ACK` 交错后只发生一次
subscribe，store 停在 connecting。

本 spec 定义订阅生命周期的确定性不变量与修复规则。它**扩展**了
`session-subscription-error-panel.md` 中「不改 store 状态机」的历史边界：本 spec
修改的正是 store 的连接生命周期；错误分级、面板展示与只读门禁继续沿用该 spec
的规则，不受本文影响。

## 核心不变量

**I1 connecting 必有后继。** 任何时刻 `status === "connecting"`，必须满足以下
之一，不允许三者皆空：

1. 一个属于**当前代**（generation 等于当前值）的在途 connect；
2. 一个已安排、未被消费的重连 timer；
3. 立即转入 `"error"`（退避额度耗尽等终态失败）。

「在途请求数量」不等于「当前代有效请求」。旧代 connect 在 unavailable 后已是
死请求，其存在不能作为「有人负责启动」的证据。

**I2 available 只让位于当前代在途 connect。** `available` 到达时：

- 若存在当前代在途 connect（冷启动 spawn 在首次 ACK 前广播 available 的场景），
  本次事件合并入该请求，不得重复 connect，也不得清掉它依赖的状态；
- 否则（在途 connect 属旧代，或没有在途 connect）立即重订阅。旧代请求的迟到
  ACK 由代际防护丢弃退订，不构成等待理由。

**I3 旧代 ACK 只作废旧请求自身。** 迟到 ACK 退订的是它自己创建的
subscriptionId，不得触碰当前订阅；其 finally 只结算自己的代际身份，不得清除新
代 connect 的在途标记。

**I4 重复 available 合并。** 当前代在途 connect 存在时，连续多个 available 只
保留一次等待，不叠加新 connect，也不清退避计数以外的重要状态。

## 状态所有权

| 状态 | 所有者 |
| --- | --- |
| generation 单调计数、当前代在途连接身份 | ConversationProjectionStore |
| unavailable/available/restart 事件的产生与顺序 | ConversationTransport 实现 |
| 退避节奏（250/1000/3000ms、3 次额度） | store 既有的 RUNTIME_RECYCLE_RETRY 机制 |
| 错误分级与面板展示 | sessionSubscriptionError（不变） |

## 实现规则

1. store 以**代际绑定的在途连接身份**（`activeConnectGeneration`）替代纯计数
   （`connectInFlight`）判断「是否已有当前代 connect 在途」：
   - `connect()` 开始时记录自己的 generation 为最新在途身份；
   - ACK/异常收尾的 finally 中，仅当该身份仍是自己的 generation 才清除；
   - 新 connect 开始会自然取代旧身份，旧 finally 不误清新代的标记。
2. `handleRuntimeAvailable` 改为：当前代在途 → return（合并）；否则走
   `handleRuntimeRestart("runtimeRestart")` 立即重订阅。退避 timer 的清理由
   即时重订阅取代，不再出现「清了 timer 又无人接棒」。
3. `handleRuntimeUnavailable` 语义不变：升代、置 connecting、安排有界退避；
   退避额度耗尽仍落 `error` + `RUNTIME_RECYCLED_ERROR`，暴露手动重连入口。
4. stale ACK 路径不变：退订迟到 ACK 自己的 subscriptionId，当前订阅不受影响。
5. 重订阅走 start-if-needed，自身可拉起懒启动 runtime；保留旧 snapshot 直到
   新 snapshot 原子替换（snapshot replacement 规则不变）。

## 失败与边界

- available 永不到达（agent 懒启动且无人拉起）：退避 timer 是唯一自愈路径，
  该路径不变。
- runtime 反复回收导致退避额度耗尽：落 error，不无限重试。
- close 后一切生命周期事件 no-op；迟到 ACK 退订自己后不再产生新状态。
- 本 spec 不改变错误面板、只读门禁、recovery/resync、帧应用与 delta 规则。

## 验收场景

单测（`packages/ui/test/conversationRuntimeLifecycle.test.ts`，deferred
transport，无真实 IO）：

1. **复现竞态**：connect 在途 → unavailable → available → 旧 ACK 迟到。必须出现
   第二次 subscribe；新 ACK 后 status=live、subscriptionId 为新 id、旧 id 已退订。
2. **冷启动合并**：connect 在途时连续 available；只保留一次在途 subscribe，
   ACK 后 live。
3. **迟到 ACK 不碰当前订阅**：新订阅 live 后旧 ACK 才到；旧 id 退订，当前
   subscriptionId 保持不变。
4. **退避自愈**：无在途请求时 unavailable；退避到期后自动 connect，ACK 后
   live。
5. **退避额度耗尽**：连续 unavailable 耗尽 3 次额度后落 error +
   `RUNTIME_RECYCLED_ERROR`，无残留 timer。
6. **close 后静默**：close 后生命周期事件与迟到 ACK 不产生新 subscribe、不改变
   状态。

以上用 deferred/受控时钟断言，不依赖生产 sleep；退避路径仅对被测 timer 本身
等待其名义时长。
