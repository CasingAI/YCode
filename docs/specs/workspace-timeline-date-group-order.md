# Spec: 时间线日期分组的组间顺序

## 目标

侧栏时间线（`WorkspaceTimelineTasksSection`）按「今天 / 昨天 / N 天前 / 本周 / …」分组展示时，组与组之间必须按时间从新到旧排列，不随列表行的排序策略漂移。已确认的缺陷：按创建时间排序时，「昨天」组会渲染在「今天」组前面。

## 现象与根因

列表行在进入分组前经过两层排序（`compareZCodeTaskListItems`）：运行中或带后台工作的会话整体置顶（运行层，按 createdAt 降序），其余行再按用户时间偏好排。而 `groupTaskTimelineItems` 按输入行序建组——组只在首次遇到所属行时创建，之后同组行追加进已有组，函数从不给组排序。

```
sortBy=created 的行序（运行层置顶）
  [ 昨天创建·仍在运行 ]   ← createdAt 是昨天，排全列表最前
  [ 今天创建 ]  [ 昨天·不活跃 ]  [ 前天 ]
        │ groupTaskTimelineItems 按首次出现建组
        ▼
  渲染顺序：昨天 → 今天 → 2 天前   ✗
```

昨天创建、现在仍在运行（或挂着后台工作残留）的会话被置顶，它先把「昨天」组建出来；后续非运行层的昨天会话被并进同一个组，于是整个「昨天」块出现在「今天」上方。sortBy=updated 时不显现：活跃行的 `updatedAt` 已被 sessions-index overlay 覆盖为 `lastActivityAt`（今天），置顶行落入「今天」组（时间字段链路见 `task-index-activity-time.md`）。

## 产品规则

- **组序唯一 owner 是 `groupTaskTimelineItems`。** 组间顺序由分组语义唯一决定，调用方不得再次排序，也不得依赖输入行序。
- 组间按时间从新到旧固定为：`today` → `yesterday` → `daysAgo:N`（N 升序）→ `thisWeek` → `lastWeek` → `thisMonth` → `lastMonth` → `older`。分组阈值本身不变（`daysAgo` 上限 3，其后按周/月界归组）。
- **组内行序保持现有行排序结果不变**：运行层置顶与用户时间偏好只作用于组内。分组视图下，运行中的旧会话归入它的时间组，不再把整个旧组顶到最前——组序优先于运行层置顶。
- 不分组视图（`groupByDate=false`）不经过该函数，行为不变；时间分组阈值、文案（`taskTimeline.*`）不变。

## 接口

`groupTaskTimelineItems`（`packages/ui/src/lib/taskTimelineGroups.ts`）签名与返回结构不变，新增组间排序键比较：

```ts
// kind 的固定时间序（新 → 旧）；daysAgo 组内再按天数升序
compareTaskTimelineGroupKeys(left, right): number
```

排序键为 `(kindOrder, daysAgo ?? 0)`，升序即从新到旧。`daysAgo` 的天数上界（3）小于 `thisWeek` 组内行的最小天数差（4），序号衔接无重叠。

## 不变量

- 同一输入产生的组集合与组成员不变，仅组间顺序确定化。
- 组内元素相对顺序与输入一致（依赖 JS sort 的稳定性）。
- 组 key（`serializeTaskTimelineGroupKey`）与文案映射（`getTaskTimelineGroupMessage`）不变。

## 验收场景

1. sortBy=created，行序为 [昨天创建·运行中, 今天, 昨天, 前天]：渲染组序为 今天 → 昨天 → 2 天前；运行中的行位于「昨天」组内行首。
2. sortBy=updated 时组序同样正确。
3. 跨周/月边界：daysAgo:2 在 daysAgo:3 前，thisWeek、lastWeek、thisMonth、lastMonth、older 依次排列。
4. 单组与空输入不重排、不报错。

## 验证

- 新增纯函数单测 `packages/ui/test/taskTimelineGroups.test.ts`，运行：
  `cd packages/ui && pnpm test -- test/taskTimelineGroups.test.ts`（或 `node --import tsx --test test/taskTimelineGroups.test.ts`）。
- `pnpm typecheck`、`pnpm lint`、`pnpm architecture:check --changed` 通过。
- 交互层不新增 E2E：组序是纯函数行为，组件只按返回顺序渲染。
