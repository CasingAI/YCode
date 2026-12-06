import assert from "node:assert/strict";
import test from "node:test";
import type { ZCodeTaskMeta } from "@zcode/shared";
import { compareZCodeTaskListItems } from "../src/lib/taskListOrdering.js";

function buildTask(
  taskId: string,
  createdAt: number,
  updatedAt: number = createdAt,
): ZCodeTaskMeta {
  return {
    taskId,
    traceId: `trace-${taskId}` as ZCodeTaskMeta["traceId"],
    title: taskId,
    workspacePath: "C:/work/demo",
    createdAt,
    updatedAt,
    mode: "edit",
  };
}

function sortIds(items: ZCodeTaskMeta[], sortBy: "created" | "updated"): string[] {
  return [...items]
    .sort((left, right) => compareZCodeTaskListItems(left, right, sortBy))
    .map((item) => item.taskId);
}

test("sortBy=updated：最后活动的会话排最前，运行层不再置顶（回归）", () => {
  // 旧实现把运行中/带后台工作的会话按创建时间整体置顶，出现「1小时排在刚刚前面」
  // 的乱序观感（spec: docs/specs/sidebar-timeline-task-ordering.md）。排序器不感知
  // 运行状态：刚活动的旧会话必须排在很久没活动的新会话前面。
  const order = sortIds(
    [
      buildTask("stale-recently-created", 3000, 1000),
      buildTask("fresh-long-lived", 1000, 4000),
    ],
    "updated",
  );
  assert.deepEqual(order, ["fresh-long-lived", "stale-recently-created"]);
});

test("sortBy=updated：按 updatedAt 降序，updatedAt 相等按 createdAt 决胜", () => {
  const order = sortIds(
    [
      buildTask("older-created", 1000, 3000),
      buildTask("newer-created", 2000, 3000),
      buildTask("most-recent-activity", 500, 5000),
    ],
    "updated",
  );
  assert.deepEqual(order, ["most-recent-activity", "newer-created", "older-created"]);
});

test("sortBy=created：按 createdAt 降序，createdAt 相等按 updatedAt 决胜", () => {
  const order = sortIds(
    [
      buildTask("older-updated", 2000, 1000),
      buildTask("newer-updated", 2000, 3000),
      buildTask("newest-created", 5000, 4000),
    ],
    "created",
  );
  assert.deepEqual(order, ["newest-created", "newer-updated", "older-updated"]);
});

test("时间字段全部相等时按 taskId 降序稳定决胜", () => {
  const order = sortIds(
    [
      buildTask("task-a", 1000),
      buildTask("task-b", 1000),
      buildTask("task-c", 1000),
    ],
    "updated",
  );
  assert.deepEqual(order, ["task-c", "task-b", "task-a"]);
});

test("activity sidecar 等附加字段不参与排序", () => {
  // 排序器只读 taskId/createdAt/updatedAt：行上是否挂着运行中 sidecar
  // （phase=running / hasBackgroundWork）都不改变相对顺序。
  const running = {
    ...buildTask("running", 2000, 1000),
    __zcodeSessionActivity: { phase: "running", lastActivityAt: 1000, hasBackgroundWork: false },
  } as ZCodeTaskMeta;
  const idle = buildTask("idle", 1000, 2000);
  assert.deepEqual(sortIds([running, idle], "updated"), ["idle", "running"]);
  assert.deepEqual(sortIds([running, idle], "created"), ["running", "idle"]);
});
