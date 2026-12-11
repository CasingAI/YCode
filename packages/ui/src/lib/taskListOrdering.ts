import type { ZCodeTaskMeta } from "@zcode/shared";

type TaskListTimeSortBy = "created" | "updated";

interface TaskListSortableItem {
  taskId: string;
  createdAt: number;
  updatedAt: number;
  timelineActivityAt?: number;
}

/**
 * 侧栏有效时间线时间：优先合法的 timelineActivityAt，但不得超过 updatedAt
 * （取较小值，与 Host SQL 的 min 语义一致）；字段缺失或非法时回退 updatedAt。
 * 排序、分组与行内相对时间必须共用这一口径，禁止在各调用点另行比较。
 */
export function getTaskEffectiveTimelineAt(
  task: Pick<TaskListSortableItem, "updatedAt" | "timelineActivityAt">,
): number {
  const timeline = task.timelineActivityAt;
  if (
    timeline !== undefined &&
    Number.isSafeInteger(timeline) &&
    timeline > 0 &&
    timeline < task.updatedAt
  ) {
    return timeline;
  }
  return task.updatedAt;
}

// 单层纯时间排序（新 → 旧）。排序键必须与行内展示的时间字段一致：
// timeline 行内显示有效时间线时间（timelineActivityAt 优先、缺失回退 updatedAt），
// 若排序另用其它字段（如 createdAt），列表在用户眼里永远是乱序。
// 运行状态不参与排序：回合在跑或带后台工作的会话靠行内转圈/徽标表达，
// 其活动时间持续推进，会自然浮到顶部。此前的「运行层按创建时间置顶」
// 即因排序键与展示字段脱节被废除（spec: docs/specs/sidebar-timeline-task-ordering.md）。
// 并发流式会话随事件互相换位是聊天软件同款的预期行为；若抖动不可接受，
// 在 CLI 侧收敛 lastActivityAt 的推进粒度，不在 UI 重新引入第二排序层。
function compareTaskListItemsByTime(
  left: TaskListSortableItem,
  right: TaskListSortableItem,
  sortBy: TaskListTimeSortBy,
): number {
  if (sortBy === "created") {
    if (right.createdAt !== left.createdAt) {
      return right.createdAt - left.createdAt;
    }
    const rightTimeline = getTaskEffectiveTimelineAt(right);
    const leftTimeline = getTaskEffectiveTimelineAt(left);
    if (rightTimeline !== leftTimeline) {
      return rightTimeline - leftTimeline;
    }
    return right.taskId.localeCompare(left.taskId);
  }

  const rightTimeline = getTaskEffectiveTimelineAt(right);
  const leftTimeline = getTaskEffectiveTimelineAt(left);
  if (rightTimeline !== leftTimeline) {
    return rightTimeline - leftTimeline;
  }
  if (right.createdAt !== left.createdAt) {
    return right.createdAt - left.createdAt;
  }
  return right.taskId.localeCompare(left.taskId);
}

export function compareZCodeTaskListItems(
  left: ZCodeTaskMeta,
  right: ZCodeTaskMeta,
  sortBy: TaskListTimeSortBy,
): number {
  return compareTaskListItemsByTime(left, right, sortBy);
}
