# Spec: 运行中轮冷恢复的压缩与模型标记落位

> 恢复期的 transcript 材料去重与产物目录索引见 `cold-resume-material-dedup.md`；本 spec 的 marker 落位规则在该改造中保持不变（材料只读一次不改变合并语义）。

## 目标

子智能体 / 主会话的轮**运行中**订阅会话 tab（hydration 重放）后，时间线必须与 live 投影同形：
轮顶只有一个 `modelChange`「正在使用」marker，`compact` marker 停留在轮内工具行之间。
本 spec 消除冷恢复把 `[正在使用][上下文已自动压缩][正在使用]` 三条 marker 堆在用户消息上方的错位
（2026-11-24 sess_subagent_agent_d73bc238 实测复现，该问题多次修复后仍复发）。

```
live（连续链路）                          冷恢复（本 spec 之前）
────────────────                        ─────────────────────
model_selected（∅→X 边界）                 合成 model_selected（无 anchor 载体）
turn_started → [正在使用 X] + 气泡         合成 hydrate-turn-1（幻影轮）→ [正在使用 X]
工具行…                                   [compact @错误时间戳]（合成副本，挂幻影轮）
compact → [compact marker]（轮中）        [正在使用 X] + 气泡（内存 turn_started，排在最后）
工具行…                                   工具行…（compact 消失于轮中）
```

## 现状与根因（三层叠加，单修任何一层都会复发）

1. **幻影 preface 轮**：compact 载体消息（`semantics.kind=timeline_event`，无 anchor）在
   durableMessages 头部命中 `assistantMessageHasSynthesizableContent` 的 preface 开轮门槛，
   合成出 `hydrate-turn-1`；其 TurnStarted 按 sourceLess 基线落出多余「正在使用」marker。
2. **合成 compact 时间戳缺失**：`synthesizeCompactPart` 的 push 未传 `sourceTimestampMs`，
   事件时间退化为 baseMs+序号，marker 的 createdAt 落在轮启动附近而非真实压缩时刻。
3. **合并抑制方向反了**：内存 `CompactStarted/Completed` 事件带有真实 turnId、时间戳与
   轮内顺序，是运行中轮压缩落位的唯一权威；但 `mergeColdConversationEvents` 按
   operationId key 命中 durable compact part 时**丢弃内存事件**，留下挂幻影轮、时间戳失真的
   合成副本顶替。

## 产品规则

- **运行中（authority）轮的 compact 生命周期以内存事件为落位权威**：即使 durable part 有
  同 operationId，也不抑制内存 `CompactStarted/Completed/Failed`；同时在组装时丢弃同 key
  的合成副本，防止双写。已完成轮（有 durable starter，非 authority）维持现状：transcript 合成
  事件是权威，内存副本按 key 抑制。
- **`timeline_event` 宿主不开 preface 轮**：`assistantMessageHasSynthesizableContent` 对
  `semantics.kind=timeline_event` 的宿主，`compaction` part 与 `timeline/context_compaction`
  part 不计为可合成内容（goal_verification 语义不变）。compact 载体的 marker 由生命周期事件
  本身投影，不需要宿主开轮。
- **合成 compact 事件携带真实时间戳**：started/retrying 取 `part.time.start`（payload
  `startedAt`），终态取 `part.time.end ?? start`（payload `endedAt ?? startedAt`）。

## 状态所有者与事件顺序

```
所有者：runtime compact 生命周期（写 timeline/compaction part + 内存事件）
        → 持久 transcript（part 权威：内容）
        → mergeColdConversationEvents（运行中轮：内存事件权威：turnId/时序/时间戳）
        → ProductProjection（marker 行按事件应用顺序创建）

运行中轮订阅：
  durableMessages（无 anchor 载体）→ 合成 [model_selected]（不再开幻影轮）
  memoryEvents → supplements 保序追加（model_selected / turn_started / model_request / 工具 / compact 对）
  投影：header → 气泡 → [正在使用 X，lane=lightBoundary] → 工具 → [compact @真实时间] → 工具 …
  展示：[正在使用 X] → 气泡 → 工具 → [compact @真实时间] → 工具 …

重启后冷恢复（无内存事件）：
  全量消息按 transcript 序合成；compact 载体在轮中被 collectTurnOutput 消费，
  合成 compact 事件带真实时间戳、挂所属轮。
```

## 验收场景

1. 运行中轮 + 轮中 auto compact + 轮前 model_change 事实（本次截图场景）：合并重放后
   `userInput` 行之前恰一个 `modelChange` marker；`compact` marker 的 `createdAt` 为
   part.time 的真实压缩时刻，且行序位于该轮工具行之间，不在用户消息上方。
2. 重启后（无内存事件）同一 transcript：`compact` marker 在所属轮内、时间戳真实；
   无幻影 turnHeader。
3. 已完成轮的 compact（transcript 合成）：行为与现状一致，内存副本仍按 key 抑制。

## 接口

- `apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/cold-event-merge.ts`
  - boundary 分支：compact 生命周期事件挂在 authority 轮上时不按 key 抑制，保序进
    supplements；组装前按收集到的 operationId 丢弃同 key 合成副本。
- `apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/transcript-hydration.ts`
  - `assistantMessageHasSynthesizableContent`：`timeline_event` 宿主的 compaction /
    context_compaction part 不触发 preface 轮。
  - `synthesizeCompactPart`：push 传入 `startedAt`/`endedAt` 作为事件时间戳。
- 不改协议、不改 runtime 落库格式、不改 UI。
