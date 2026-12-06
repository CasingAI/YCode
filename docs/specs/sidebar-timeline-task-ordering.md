# Spec: 侧栏会话列表纯时间排序

## 背景与问题

侧栏会话列表（timeline / pinned / TaskList / sessions-index 派生列表等）此前共用一个两层排序器 `compareTaskListItemsWithRunningFirst`：

- **运行层置顶**：`phase` 为 `prewarming`/`running` 或 `hasBackgroundWork === true` 的会话整体排最前，层内按 `createdAt` 降序（刻意不用 `updatedAt`，防两个并发流式会话随事件互换位置）。
- **非运行层**：按用户排序偏好（`created`/`updated`）降序。

该设计解决了一个问题（并发流式会话互相跳动），却引入了更严重的问题：

1. **排序键与展示字段脱节**：行内右侧显示的是最后活动时间（`formatTaskRelativeTime(task.updatedAt)`，其中 `updatedAt` 被 sessions-index 的 `lastActivityAt` 投影覆盖），而置顶层排序用的是 `createdAt`。用户判断「列表有没有按时间排」依据的是行内显示的时间，于是置顶层永远呈现为「1小时排在刚刚前面」的乱序。
2. **置顶成员不可见**：`hasBackgroundWork` 的会话从行上看不出任何痕迹，用户无法理解它为什么浮在最前（2026-12 现场反馈：作者本人也无法辨认顺序规则）。

2026-12 决策：废除运行层，全部列表表面改为单层纯时间排序。

## 产品规则

- **单层纯时间排序**（新 → 旧），排序字段跟随侧栏排序偏好：
  - `updated`（默认）：`updatedAt` 降序，决胜 `createdAt` 降序，再决胜 `taskId` 降序（`localeCompare`，稳定且不随事件变化）。
  - `created`：`createdAt` 降序，决胜 `updatedAt` 降序，再决胜 `taskId` 降序。
- **排序键必须与行内展示一致**：默认 `updated` 偏好下，排序键与行内显示时间同为 `updatedAt`（= sessions-index `lastActivityAt` 投影）。禁止重新引入与展示字段不一致的第二排序层。
- **运行状态不参与排序**：回合在跑（转圈）与后台工作（徽标）只通过行内状态表达。运行中会话因活动时间持续推进，自然浮到顶部，无需置顶层。
- **换位是预期行为**：并发流式会话按「谁刚有输出谁在前」互相换位，与微信/Slack 等聊天列表一致。若实际抖动不可接受，后续在 CLI 侧收敛 `lastActivityAt` 的推进粒度（工具/消息级而非逐 chunk），不在 UI 重新引入排序层或时间量化。
- **分组不重排**：`groupTaskTimelineItems` 的组间序仍由分组语义（今天 → 昨天 → …）唯一决定，组内行序保持输入序（现为纯时间序）。
- **排序偏好不变**：侧栏菜单仍提供「最近更新 / 创建时间」，默认 `updated`，本地持久化（`sidebarTaskPreferences`）。
- **manual 排序不经过该比较器**：`TaskList` 的拖拽手动排序保持原样。
- **数据缺席退化**：行无 activity sidecar 时，`updatedAt`/`createdAt` 即 tasks-index 原值，退化为普通时间排序，不报错、不缺行。

## 状态所有者

| 事实 | 所有者 | 说明 |
| --- | --- | --- |
| `updatedAt`（含 `lastActivityAt` 投影） | sessions-index activity sidecar，经 `mergeTaskListMembershipFields` 合并 | 排序与展示共用的字段 |
| `createdAt` | tasks-index | 仅作决胜与 `created` 偏好 |
| 排序偏好 | `sidebarTaskPreferences`（本地存储） | `updated` / `created` |
| 列表顺序 | `compareZCodeTaskListItems`（唯一比较器） | 全部列表表面共用，不另有排序路径 |
| 运行状态展示 | 行内 `phase`（转圈）/ `hasBackgroundWork`（徽标） | 不再参与排序 |

## 接口

- `packages/ui/src/lib/taskListOrdering.ts`：移除 `compareTaskListItemsWithRunningFirst` 两层结构与 `isTaskListRowActive` 依赖；`compareZCodeTaskListItems` 语义改为单层纯时间排序，签名与调用方不变。
- `packages/ui/src/v4/taskListRowActivity.ts`：`isTaskListRowActive` 保留——归档闸门（`archiveRunningGate`，见 `archive-running-session-gate.md`）仍需要它判定会话活跃；排序不再引用。
- `packages/ui/src/lib/taskTimelineGroups.ts`：仅更新组内序注释，分组逻辑不变。
- 调用方（`WorkspaceTimelineTasksSection` / `WorkspacePinnedTasksSection` / `TaskList` / `workspaceTaskListOptimisticOverlay` / `useWorkspaceSessionsIndexItems` / `taskQueryCacheStore` / `buildTaskListResultFromSessions`）不改代码，统一继承新语义。

## 失败语义

- 比较器是纯函数，无 IO 与时序；`createdAt`/`updatedAt` 缺失按 0 处理（与现状一致）。
- 分页边界：服务端按 `sortBy` 字段预排序返回页内数据，UI 本地重排序不改变页集合成员，只统一页内顺序。

## 验证

1. 新增 `packages/ui/test/taskListOrdering.test.ts`：
   - `updated`：最后活动的非运行会话排在活动时间较旧的会话前（运行层置顶废除的回归）；
   - `updated`/`created` 各自的字段降序与两级决胜、`taskId` 稳定决胜；
   - 排序结果与运行状态无关。
2. `packages/ui/test/taskTimelineGroups.test.ts`：注释与新输入序假设核对，断言不变（组序仍与输入序无关）。
3. `pnpm typecheck`、`pnpm lint`、`pnpm architecture:check --changed`、`packages/ui` 测试。
