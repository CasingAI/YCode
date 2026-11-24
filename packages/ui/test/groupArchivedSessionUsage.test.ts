import assert from "node:assert/strict";
import test from "node:test";
import type { ResourceUsageProcess } from "@zcode/shared";
import { groupArchivedSessionUsage } from "../src/resource-manager/resourceUsageView.js";

/**
 * 资源管理器已归档会话聚合（docs/specs/archive-running-session-gate.md）：
 * 带 sessionArchived 的独占进程行按会话聚组，旧 Host 缺字段按 false 兼容。
 */

function processRow(overrides: Partial<ResourceUsageProcess>): ResourceUsageProcess {
  return {
    pid: 1,
    name: "node",
    category: "base",
    groupKey: "cli",
    groupLabel: "cli",
    cpuPercent: 0,
    memoryBytes: 0,
    sampled: true,
    ...overrides,
  };
}

test("按会话聚合并累加 CPU 与内存，按内存降序", () => {
  const sessions = groupArchivedSessionUsage([
    processRow({
      pid: 10,
      sessionId: "s1",
      sessionTitle: "dev server",
      sessionArchived: true,
      cpuPercent: 1.5,
      memoryBytes: 100,
    }),
    processRow({ pid: 11, sessionId: "s1", sessionArchived: true, cpuPercent: 1, memoryBytes: 50 }),
    processRow({ pid: 12, sessionId: "s2", sessionArchived: true, cpuPercent: 2, memoryBytes: 500 }),
  ]);
  assert.deepEqual(sessions, [
    {
      sessionId: "s2",
      processCount: 1,
      cpuPercent: 2,
      memoryBytes: 500,
    },
    {
      sessionId: "s1",
      sessionTitle: "dev server",
      processCount: 2,
      cpuPercent: 2.5,
      memoryBytes: 150,
    },
  ]);
});

test("未归档行与缺 sessionId 的归档行都忽略", () => {
  const sessions = groupArchivedSessionUsage([
    processRow({ pid: 10, sessionId: "s1", cpuPercent: 9, memoryBytes: 9 }),
    processRow({ pid: 11, sessionArchived: true, cpuPercent: 9, memoryBytes: 9 }),
  ]);
  assert.deepEqual(sessions, []);
});

test("无任何 sessionArchived 标注时为空（旧 Host 兼容）", () => {
  const sessions = groupArchivedSessionUsage([
    processRow({ pid: 10, sessionId: "s1" }),
    processRow({ pid: 11, sessionId: "s2" }),
  ]);
  assert.deepEqual(sessions, []);
});
