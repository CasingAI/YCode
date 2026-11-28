import assert from "node:assert/strict";
import test from "node:test";
import type { ResourceUsageProcess } from "@zcode/shared";
import {
  groupSessionUsage,
  managedTargetKey,
} from "../src/resource-manager/resourceManagerSessionView.js";

// 资源管理器会话页派生视图（specs/resource-manager-ui.md）：
// 只按当前快照的 sessionId 分组，不缓存第二份进程表；可终止目标只认行上已核验的标注，
// 不从 PID、名称或父子关系推断。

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

test("无 sessionId 的行不进会话页", () => {
  const sessions = groupSessionUsage([
    processRow({ pid: 10 }),
    processRow({ pid: 11, sessionId: "s1" }),
  ]);

  assert.deepEqual(
    sessions.map((session) => session.sessionId),
    ["s1"],
  );
  assert.equal(sessions[0]?.processCount, 1);
});

test("按会话聚合资源、进程数与未采样标记", () => {
  const sessions = groupSessionUsage([
    processRow({
      pid: 10,
      sessionId: "s1",
      sessionTitle: "修复弹窗",
      cpuPercent: 1.25,
      memoryBytes: 100,
    }),
    processRow({ pid: 11, sessionId: "s1", cpuPercent: 1.25, memoryBytes: 50, sampled: false }),
    processRow({ pid: 12, sessionId: "s2", cpuPercent: 0.5, memoryBytes: 900 }),
  ]);

  const byId = new Map(sessions.map((session) => [session.sessionId, session]));
  const first = byId.get("s1");
  assert.equal(first?.sessionTitle, "修复弹窗");
  assert.equal(first?.processCount, 2);
  // 每次累加都按 0.1 精度取整（1.25 → 1.3，两次为 2.6），与 CPU 分组合计同规则。
  assert.equal(first?.cpuPercent, 2.6);
  assert.equal(first?.memoryBytes, 150);
  assert.equal(first?.hasUnsampled, true);
  // 资源大户排前面。
  assert.deepEqual(
    sessions.map((session) => session.sessionId),
    ["s2", "s1"],
  );
});

test("目标只在带 managedExecution 的根行出现，并按 workId 去重", () => {
  const sessions = groupSessionUsage([
    processRow({
      pid: 10,
      sessionId: "s1",
      managedExecution: { workId: "w1", target: "i1" },
    }),
    processRow({ pid: 11, sessionId: "s1" }),
  ]);

  assert.deepEqual(sessions[0]?.targets, [{ workId: "w1", target: "i1" }]);
});

test("没有可终止目标时 targets 为空数组（会话照样显示）", () => {
  const sessions = groupSessionUsage([processRow({ pid: 10, sessionId: "s1" })]);

  assert.deepEqual(sessions[0]?.targets, []);
});

test("已归档是会话级事实：任一行标注即整组归档", () => {
  const sessions = groupSessionUsage([
    processRow({ pid: 10, sessionId: "s1" }),
    processRow({ pid: 11, sessionId: "s1", sessionArchived: true }),
  ]);

  assert.equal(sessions[0]?.archived, true);
});

test("组内进程按 CPU、内存、PID 排序", () => {
  const sessions = groupSessionUsage([
    processRow({ pid: 30, sessionId: "s1", cpuPercent: 0.1, memoryBytes: 10 }),
    processRow({ pid: 10, sessionId: "s1", cpuPercent: 5, memoryBytes: 10 }),
    processRow({ pid: 20, sessionId: "s1", cpuPercent: 0.1, memoryBytes: 99 }),
  ]);

  assert.deepEqual(
    sessions[0]?.processes.map((process) => process.pid),
    [10, 20, 30],
  );
});

test("目标键按会话 + workId 区分，跨会话同 workId 不相等", () => {
  assert.notEqual(managedTargetKey("s1", "w1"), managedTargetKey("s2", "w1"));
  assert.equal(managedTargetKey("s1", "w1"), managedTargetKey("s1", "w1"));
});
