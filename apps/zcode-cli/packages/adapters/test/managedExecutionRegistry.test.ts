import assert from "node:assert/strict";
import test from "node:test";
import {
  listManagedExecutions,
  publishManagedExecution,
  resetManagedExecutionRegistry,
  stopManagedExecution,
  unpublishManagedExecution,
} from "../src/exec/managed-execution-registry.js";

// 受管执行登记簿（docs/specs/resource-manager-process-session-attribution.md）：
// 只登记后台 Bash 执行；停止前必须复核实例标识且在复核与停止之间不经过 await。

const INSTANCE = "windows-utc-us:1700000000000000";

function entry(overrides: Partial<{ workId: string; sessionId: string; pid: number; instance: string }> = {}, options: { alive?: boolean; stopped?: string[] } = {}) {
  const stops = options.stopped ?? [];
  return {
    target: {
      sessionId: "sess-1",
      workId: "work-1",
      pid: 4242,
      instance: INSTANCE,
      ...overrides,
    },
    stop: () => stops.push("stopped"),
    isAlive: () => options.alive ?? true,
  };
}

test("登记后列出目标，注销后消失", () => {
  resetManagedExecutionRegistry();
  publishManagedExecution(entry());
  assert.deepEqual(listManagedExecutions(), [
    { sessionId: "sess-1", workId: "work-1", pid: 4242, instance: INSTANCE },
  ]);

  unpublishManagedExecution("work-1");
  assert.deepEqual(listManagedExecutions(), []);
});

test("列表按 workId 稳定排序，避免展示抖动", () => {
  resetManagedExecutionRegistry();
  publishManagedExecution(entry({ workId: "w2" }));
  publishManagedExecution(entry({ workId: "w1" }));
  assert.deepEqual(
    listManagedExecutions().map((target) => target.workId),
    ["w1", "w2"],
  );
});

test("非法目标不登记", () => {
  resetManagedExecutionRegistry();
  publishManagedExecution(entry({ sessionId: "   " }));
  publishManagedExecution(entry({ workId: "" }));
  publishManagedExecution(entry({ instance: " " }));
  publishManagedExecution(entry({ pid: 0 }));
  assert.deepEqual(listManagedExecutions(), []);
});

test("身份一致且存活时停止一次执行", () => {
  resetManagedExecutionRegistry();
  const stopped: string[] = [];
  publishManagedExecution(entry({}, { stopped }));

  const outcome = stopManagedExecution({
    sessionId: "sess-1",
    workId: "work-1",
    instance: INSTANCE,
    readInstance: () => INSTANCE,
  });

  assert.deepEqual(outcome, { workId: "work-1", outcome: "accepted" });
  assert.deepEqual(stopped, ["stopped"]);
});

test("请求的身份与登记不符时 stale，不调用停止闭包", () => {
  resetManagedExecutionRegistry();
  const stopped: string[] = [];
  publishManagedExecution(entry({}, { stopped }));

  const outcome = stopManagedExecution({
    sessionId: "sess-1",
    workId: "work-1",
    instance: "windows-utc-us:other",
    readInstance: () => INSTANCE,
  });

  assert.deepEqual(outcome, { workId: "work-1", outcome: "stale" });
  assert.deepEqual(stopped, []);
});

test("当前进程身份读不到或已变化时 stale（fail closed）", () => {
  resetManagedExecutionRegistry();
  const stopped: string[] = [];
  publishManagedExecution(entry({}, { stopped }));

  const missing = stopManagedExecution({
    sessionId: "sess-1",
    workId: "work-1",
    instance: INSTANCE,
    readInstance: () => undefined,
  });
  const recycled = stopManagedExecution({
    sessionId: "sess-1",
    workId: "work-1",
    instance: INSTANCE,
    readInstance: () => "windows-utc-us:reused",
  });

  assert.deepEqual(missing, { workId: "work-1", outcome: "stale" });
  assert.deepEqual(recycled, { workId: "work-1", outcome: "stale" });
  // 绝不退回按 PID 终止。
  assert.deepEqual(stopped, []);
});

test("执行已不在手里（结算或已被停止）时 stale", () => {
  resetManagedExecutionRegistry();
  const stopped: string[] = [];
  publishManagedExecution(entry({}, { alive: false, stopped }));

  const outcome = stopManagedExecution({
    sessionId: "sess-1",
    workId: "work-1",
    instance: INSTANCE,
    readInstance: () => INSTANCE,
  });

  assert.deepEqual(outcome, { workId: "work-1", outcome: "stale" });
  assert.deepEqual(stopped, []);
});

test("会话不匹配或 workId 未登记时 unsupported，而不是 stale", () => {
  resetManagedExecutionRegistry();
  const stopped: string[] = [];
  publishManagedExecution(entry({}, { stopped }));

  assert.deepEqual(
    stopManagedExecution({
      sessionId: "sess-other",
      workId: "work-1",
      instance: INSTANCE,
      readInstance: () => INSTANCE,
    }),
    { workId: "work-1", outcome: "unsupported" },
  );
  assert.deepEqual(
    stopManagedExecution({
      sessionId: "sess-1",
      workId: "work-missing",
      instance: INSTANCE,
      readInstance: () => INSTANCE,
    }),
    { workId: "work-missing", outcome: "unsupported" },
  );
  assert.deepEqual(stopped, []);
});
