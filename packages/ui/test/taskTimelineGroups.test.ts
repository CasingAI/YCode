import assert from "node:assert/strict";
import test from "node:test";
import { groupTaskTimelineItems } from "../src/lib/taskTimelineGroups.js";

// NOW 取 2026-11-29（周日）：zh-CN 周制（周一起始）下本周一为 11-23，
// 上周一为 11-16，所有分组 kind（today…older）都能在该基准下出现。
const NOW = new Date(2026, 10, 29, 12, 0, 0).getTime();

const DAY_MS = 24 * 60 * 60 * 1000;

function daysAgoBeforeNow(days: number): number {
  return NOW - days * DAY_MS;
}

interface TimelineTaskItem {
  taskId: string;
  createdAt: number;
  updatedAt: number;
}

function item(taskId: string, createdAt: number, updatedAt: number = createdAt): TimelineTaskItem {
  return { taskId, createdAt, updatedAt };
}

test("运行中的昨日会话不把「昨天」组顶到「今天」前面（回归）", () => {
  // 行序模拟上游合并后的一种跨组乱序输入（时间序被局部打乱），
  // 组序仍必须按分组语义从新到旧，不跟随输入行序。
  const groups = groupTaskTimelineItems(
    [
      item("running-yesterday", daysAgoBeforeNow(1)),
      item("today-a", daysAgoBeforeNow(0)),
      item("yesterday-b", daysAgoBeforeNow(1) - 3600_000),
      item("last-week-c", daysAgoBeforeNow(9)),
    ],
    { sortBy: "created", now: NOW, locale: "zh-CN" },
  );

  assert.deepEqual(
    groups.map((group) => group.key),
    ["today", "yesterday", "lastWeek"],
  );
  // 组内行序保持输入序。
  assert.deepEqual(
    groups.find((group) => group.key === "yesterday")?.items.map((item) => item.taskId),
    ["running-yesterday", "yesterday-b"],
  );
});

test("sortBy=updated 时组序同样从新到旧", () => {
  const groups = groupTaskTimelineItems(
    [
      item("yesterday-active", daysAgoBeforeNow(5), daysAgoBeforeNow(1)),
      item("today-a", daysAgoBeforeNow(6), daysAgoBeforeNow(0)),
      item("today-b", daysAgoBeforeNow(7), daysAgoBeforeNow(0) - 60_000),
    ],
    { sortBy: "updated", now: NOW, locale: "zh-CN" },
  );

  assert.deepEqual(
    groups.map((group) => group.key),
    ["today", "yesterday"],
  );
});

test("组间顺序固定为分组语义序，与输入行序无关", () => {
  const groups = groupTaskTimelineItems(
    [
      item("older", daysAgoBeforeNow(70)),
      item("lastMonth", daysAgoBeforeNow(45)),
      item("thisMonth", daysAgoBeforeNow(16)),
      item("lastWeek", daysAgoBeforeNow(9)),
      item("thisWeek", daysAgoBeforeNow(4)),
      item("daysAgo3", daysAgoBeforeNow(3)),
      item("daysAgo2", daysAgoBeforeNow(2)),
      item("yesterday", daysAgoBeforeNow(1)),
      item("today", daysAgoBeforeNow(0)),
    ],
    { sortBy: "created", now: NOW, locale: "zh-CN" },
  );

  assert.deepEqual(
    groups.map((group) => group.key),
    [
      "today",
      "yesterday",
      "daysAgo:2",
      "daysAgo:3",
      "thisWeek",
      "lastWeek",
      "thisMonth",
      "lastMonth",
      "older",
    ],
  );
});

test("单组不重排，组内行序与输入一致", () => {
  const groups = groupTaskTimelineItems(
    [item("b", daysAgoBeforeNow(0) - 3600_000), item("a", daysAgoBeforeNow(0))],
    { sortBy: "created", now: NOW, locale: "zh-CN" },
  );

  assert.equal(groups.length, 1);
  assert.equal(groups[0]?.key, "today");
  assert.deepEqual(
    groups[0]?.items.map((item) => item.taskId),
    ["b", "a"],
  );
});

test("空输入返回空数组", () => {
  assert.deepEqual(
    groupTaskTimelineItems([], {
      sortBy: "created",
      now: NOW,
      locale: "zh-CN",
    }),
    [],
  );
});

test("sortBy=updated 分组用有效时间线时间：流式推进不跨组", () => {
  // 通用 updatedAt 已推进到今天，但时间线时间仍停在昨天时，必须分到昨天组。
  const streaming = {
    taskId: "streaming-yesterday",
    createdAt: daysAgoBeforeNow(5),
    updatedAt: daysAgoBeforeNow(0),
    timelineActivityAt: daysAgoBeforeNow(1),
  };
  const groups = groupTaskTimelineItems([streaming], {
    sortBy: "updated",
    now: NOW,
    locale: "zh-CN",
  });
  assert.deepEqual(
    groups.map((group) => group.key),
    ["yesterday"],
  );
});
