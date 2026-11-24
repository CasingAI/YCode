import type { Locale, ZCodeTaskMeta } from "@zcode/shared";

const DAY_MS = 24 * 60 * 60 * 1000;

type TaskTimelineGroupKind =
  | "today"
  | "yesterday"
  | "daysAgo"
  | "thisWeek"
  | "lastWeek"
  | "thisMonth"
  | "lastMonth"
  | "older";

interface TaskTimelineGroupKey {
  kind: TaskTimelineGroupKind;
  daysAgo?: number;
}

interface TaskTimelineGroup<TTask> {
  key: string;
  label: TaskTimelineGroupKey;
  items: TTask[];
}

function startOfDay(timestamp: number): number {
  const date = new Date(timestamp);
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  ).getTime();
}

function startOfMonth(timestamp: number): number {
  const date = new Date(timestamp);
  return new Date(date.getFullYear(), date.getMonth(), 1).getTime();
}

function startOfWeek(timestamp: number, locale: Locale): number {
  const date = new Date(startOfDay(timestamp));
  const day = date.getDay();
  const weekStartsOn = locale === "en-US" ? 0 : 1;
  const offset = (day - weekStartsOn + 7) % 7;
  date.setDate(date.getDate() - offset);
  return date.getTime();
}

function resolveTaskTimelineGroupKey(
  timestamp: number,
  now: number,
  locale: Locale,
): TaskTimelineGroupKey {
  const todayStart = startOfDay(now);
  const itemDayStart = startOfDay(timestamp);
  const dayDiff = Math.floor((todayStart - itemDayStart) / DAY_MS);

  if (dayDiff <= 0) {
    return { kind: "today" };
  }
  if (dayDiff === 1) {
    return { kind: "yesterday" };
  }
  if (dayDiff <= 3) {
    return { kind: "daysAgo", daysAgo: dayDiff };
  }

  const thisWeekStart = startOfWeek(now, locale);
  if (itemDayStart >= thisWeekStart) {
    return { kind: "thisWeek" };
  }

  const lastWeekStart = thisWeekStart - 7 * DAY_MS;
  if (itemDayStart >= lastWeekStart) {
    return { kind: "lastWeek" };
  }

  const thisMonthStart = startOfMonth(now);
  if (itemDayStart >= thisMonthStart) {
    return { kind: "thisMonth" };
  }

  const nowDate = new Date(now);
  const lastMonthStart = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth() - 1,
    1,
  ).getTime();
  if (itemDayStart >= lastMonthStart) {
    return { kind: "lastMonth" };
  }

  return { kind: "older" };
}

export function getTaskTimelineGroupMessage(groupKey: TaskTimelineGroupKey): {
  id: string;
  values?: Record<string, string>;
} {
  if (groupKey.kind === "daysAgo") {
    return {
      id: "taskTimeline.daysAgo",
      values: { days: String(groupKey.daysAgo ?? 0) },
    };
  }
  return { id: `taskTimeline.${groupKey.kind}` };
}

function serializeTaskTimelineGroupKey(groupKey: TaskTimelineGroupKey): string {
  return groupKey.kind === "daysAgo"
    ? `${groupKey.kind}:${groupKey.daysAgo ?? 0}`
    : groupKey.kind;
}

// 组间的固定时间序（新 → 旧）。daysAgo 的天数上界是 3，thisWeek 组内行的天数差至少是 4，
// 序号在此衔接，无重叠。
const TASK_TIMELINE_GROUP_KIND_ORDER: Record<TaskTimelineGroupKind, number> = {
  today: 0,
  yesterday: 1,
  daysAgo: 2,
  thisWeek: 3,
  lastWeek: 4,
  thisMonth: 5,
  lastMonth: 6,
  older: 7,
};

function compareTaskTimelineGroupKeys(
  left: TaskTimelineGroupKey,
  right: TaskTimelineGroupKey,
): number {
  const orderDiff =
    TASK_TIMELINE_GROUP_KIND_ORDER[left.kind] -
    TASK_TIMELINE_GROUP_KIND_ORDER[right.kind];
  if (orderDiff !== 0) {
    return orderDiff;
  }
  return (left.daysAgo ?? 0) - (right.daysAgo ?? 0);
}

export function groupTaskTimelineItems<
  TTask extends Pick<ZCodeTaskMeta, "createdAt" | "updatedAt">,
>(
  items: TTask[],
  options: {
    sortBy: "created" | "updated";
    now: number;
    locale: Locale;
  },
): TaskTimelineGroup<TTask>[] {
  const groups: TaskTimelineGroup<TTask>[] = [];
  const groupByKey = new Map<string, TaskTimelineGroup<TTask>>();

  for (const item of items) {
    const timestamp =
      options.sortBy === "created" ? item.createdAt : item.updatedAt;
    const label = resolveTaskTimelineGroupKey(
      timestamp,
      options.now,
      options.locale,
    );
    const key = serializeTaskTimelineGroupKey(label);
    const existingGroup = groupByKey.get(key);
    if (existingGroup) {
      existingGroup.items.push(item);
      continue;
    }
    const group = { key, label, items: [item] };
    groupByKey.set(key, group);
    groups.push(group);
  }

  // 输入行序带运行层置顶（compareTaskListItemsWithRunningFirst），不能作为组序依据：
  // 昨天创建仍在运行的会话会排到全列表最前，组序跟随行序会让「昨天」组顶到「今天」前面。
  // 组序由分组语义唯一决定（新 → 旧），组内行序保持不变。
  groups.sort((left, right) =>
    compareTaskTimelineGroupKeys(left.label, right.label),
  );

  return groups;
}
