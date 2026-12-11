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
  - `updated`（默认）：优先 `timelineActivityAt` 降序，缺失时回退 `updatedAt`；决胜 `createdAt` 降序，再决胜 `taskId` 降序（`localeCompare`，稳定且不随事件变化）。
  - `created`：`createdAt` 降序，决胜优先 `timelineActivityAt`、其次 `updatedAt`，再决胜 `taskId` 降序。
- **排序键必须与行内展示一致**：默认 `updated` 偏好下，排序键与行内显示时间同为有效时间线时间。有效值优先 `timelineActivityAt`，缺失时回退 `updatedAt`。禁止重新引入与展示字段不一致的第二排序层。
- **运行状态不参与排序**：回合在跑（转圈）与后台工作（徽标）只通过行内状态表达。运行中会话只在消息被确认接收或整轮回答成功完成时刷新时间线时间，无需置顶层。
- **中间进度不换位**：流式输出、单次模型调用完成、工具与子代理进度、自动重试、权限请求、失败和中止只更新运行状态，不推进 `timelineActivityAt`。并发会话因此不会随中间事件反复换位。
- **分组不重排**：`groupTaskTimelineItems` 的组间序仍由分组语义（今天 → 昨天 → …）唯一决定；`updated` 模式按有效时间线时间分组，组内保持输入序。
- **排序偏好不变**：侧栏菜单仍提供「最近更新 / 创建时间」，默认 `updated`，本地持久化（`sidebarTaskPreferences`）。
- **manual 排序不经过该比较器**：`TaskList` 的拖拽手动排序保持原样。
- **分页前先排序**：任务索引与 CLI 轻量列表的 `updated` 查询在取前 N 条之前使用同一有效时间；不能先按旧 `updated_at` 选页，再只在 UI 内重排。
- **数据缺席退化**：没有 `timelineActivityAt` 的旧会话或旧 Agent 继续使用 `updatedAt`，不报错、不缺行。升级前会话固定使用升级时的持久时间作基线，后续合格活动再更新。

## 状态所有者

| 事实                                    | 所有者                                            | 说明                                             |
| --------------------------------------- | ------------------------------------------------- | ------------------------------------------------ |
| `timelineActivityAt`                    | CLI 会话库，经 sessions-index 与任务行元数据投影  | 时间线有效时间的第一事实源                       |
| `updatedAt`（含 `lastActivityAt` 投影） | CLI 记录与 sessions-index                         | 通用活动、驻留和未读水位；时间线字段缺失时回退   |
| `createdAt`                             | tasks-index                                       | 仅作决胜与 `created` 偏好                        |
| 排序偏好                                | `sidebarTaskPreferences`（本地存储）              | `updated` / `created`                            |
| 列表顺序                                | `compareZCodeTaskListItems`（唯一比较器）         | 全部列表表面共用；排序前分页必须使用相同有效时间 |
| 运行状态展示                            | 行内 `phase`（转圈）/ `hasBackgroundWork`（徽标） | 不再参与排序                                     |

## 接口

- `packages/ui/src/lib/taskListOrdering.ts`：单层纯时间比较；`updated` 与 `created` 的决胜均优先有效的 `timelineActivityAt`。
- `packages/ui/src/lib/taskTimelineGroups.ts`：`updated` 分组优先有效的 `timelineActivityAt`。
- `packages/ui/src/TaskListItem.tsx`：行内相对时间与排序使用同一有效时间线时间。
- `packages/ui/src/v4/taskListRowActivity.ts`：`isTaskListRowActive` 保留——归档闸门（`archiveRunningGate`，见 `archive-running-session-gate.md`）仍需要它判定会话活跃；排序不再引用。
- 调用方（`WorkspaceTimelineTasksSection` / `WorkspacePinnedTasksSection` / `TaskList` / `workspaceTaskListOptimisticOverlay` / `useWorkspaceSessionsIndexItems` / `taskQueryCacheStore` / `buildTaskListResultFromSessions`）统一透传字段，不在 UI 生成时间。

## 失败语义

- 比较器是纯函数，无 IO 与时序；`createdAt`/`updatedAt` 缺失按 0 处理（与现状一致）。
- 分页边界：服务端按同一有效时间预排序并在取页前排序；UI 的本地重排序保持集合成员不变。

## 验证

1. 扩展 `packages/ui/test/taskListOrdering.test.ts`：
   - `updated` 只看有效的 `timelineActivityAt`，时间相同再看 `createdAt` 与 `taskId`；
   - `created` 以创建时间为先，决胜优先有效的 `timelineActivityAt`；
   - 排序结果与运行状态无关，字段缺失时回退 `updatedAt`。
2. 扩展 `packages/ui/test/taskTimelineGroups.test.ts`：`updated` 分组优先有效的 `timelineActivityAt`。
3. 执行 `pnpm typecheck`、`pnpm lint`、`pnpm architecture:check --changed`、`packages/ui` 测试。
