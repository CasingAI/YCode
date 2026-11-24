import assert from "node:assert/strict";
import test from "node:test";
import type { ZCodeTaskMeta } from "@zcode/shared";
import {
  archiveTaskWithRunningGate,
  resolveArchiveGatePlan,
  sendBackgroundRetainedNotification,
} from "../src/lib/archiveRunningGate.js";
import { attachTaskListRowActivity } from "../src/v4/taskListRowActivity.js";

function buildTask(
  activity?: Parameters<typeof attachTaskListRowActivity>[1],
): ZCodeTaskMeta {
  const base: ZCodeTaskMeta = {
    taskId: "sess-1",
    traceId: "trace-1" as ZCodeTaskMeta["traceId"],
    title: "修复弹窗",
    workspacePath: "C:/work/demo",
    createdAt: 1,
    updatedAt: 1,
    mode: "edit",
  };
  return activity ? attachTaskListRowActivity(base, activity) : base;
}

type RequestChoice = (payload: unknown) => Promise<"confirm" | "cancel" | "dismiss">;

function buildGateParams(overrides: {
  task: ZCodeTaskMeta;
  requestChoice: RequestChoice;
  requestConfirmation: (payload: unknown) => Promise<boolean>;
  platform?: { showTaskNotification: (payload: unknown) => void } | null;
  archiveTask?: () => Promise<unknown>;
  stopGeneration?: () => Promise<unknown>;
}) {
  return {
    task: overrides.task,
    taskId: overrides.task.taskId,
    taskTitle: overrides.task.title ?? "",
    formatMessage: ((args: { id: string }, values?: Record<string, unknown>) =>
      `${args.id}${values ? `:${JSON.stringify(values)}` : ""}`) as never,
    requestChoice: overrides.requestChoice as never,
    requestConfirmation: overrides.requestConfirmation as never,
    platform: overrides.platform as never,
    archiveTask: overrides.archiveTask ?? (async () => undefined),
    stopGeneration: overrides.stopGeneration,
  };
}

test("resolveArchiveGatePlan：无 sidecar 按不活跃降级为直接归档", () => {
  assert.deepEqual(resolveArchiveGatePlan(buildTask()), { kind: "archive-direct" });
});

test("resolveArchiveGatePlan：回合在跑触发知情确认，并区分有无后台工作", () => {
  assert.deepEqual(
    resolveArchiveGatePlan(
      buildTask({ phase: "running", lastActivityAt: 1, hasBackgroundWork: false }),
    ),
    { kind: "confirm-running", hasBackgroundWork: false },
  );
  assert.deepEqual(
    resolveArchiveGatePlan(
      buildTask({ phase: "prewarming", lastActivityAt: 1, hasBackgroundWork: true }),
    ),
    { kind: "confirm-running", hasBackgroundWork: true },
  );
});

test("resolveArchiveGatePlan：仅后台工作触发告知确认；不活跃保持直接归档", () => {
  assert.deepEqual(
    resolveArchiveGatePlan(
      buildTask({ phase: "completedSuccess", lastActivityAt: 1, hasBackgroundWork: true }),
    ),
    { kind: "confirm-background-only" },
  );
  assert.deepEqual(
    resolveArchiveGatePlan(
      buildTask({ phase: "completedSuccess", lastActivityAt: 1, hasBackgroundWork: false }),
    ),
    { kind: "archive-direct" },
  );
});

test("archive-direct：直接归档，不弹确认、不发通知", async () => {
  let confirmCalls = 0;
  let notified = 0;
  let archived = 0;
  const outcome = await archiveTaskWithRunningGate(
    buildGateParams({
      task: buildTask(),
      requestChoice: async () => {
        confirmCalls += 1;
        return "confirm";
      },
      requestConfirmation: async () => {
        confirmCalls += 1;
        return true;
      },
      platform: { showTaskNotification: () => void (notified += 1) },
      archiveTask: async () => void (archived += 1),
    }),
  );
  assert.equal(outcome, "archived");
  assert.equal(confirmCalls, 0);
  assert.equal(archived, 1);
  assert.equal(notified, 0);
});

test("仅后台工作：确认后归档并发残留通知；取消则两者都不发生", async () => {
  const task = buildTask({
    phase: "completedSuccess",
    lastActivityAt: 1,
    hasBackgroundWork: true,
  });
  const events: string[] = [];
  const archived = await archiveTaskWithRunningGate(
    buildGateParams({
      task,
      requestChoice: async () => "dismiss",
      requestConfirmation: async () => true,
      platform: { showTaskNotification: () => void events.push("notify") },
      archiveTask: async () => void events.push("archive"),
    }),
  );
  assert.equal(archived, "archived-with-retained-work");
  assert.deepEqual(events, ["archive", "notify"]);

  events.length = 0;
  const cancelled = await archiveTaskWithRunningGate(
    buildGateParams({
      task,
      requestChoice: async () => "dismiss",
      requestConfirmation: async () => false,
      platform: { showTaskNotification: () => void events.push("notify") },
      archiveTask: async () => void events.push("archive"),
    }),
  );
  assert.equal(cancelled, "cancelled");
  assert.deepEqual(events, []);
});

test("回合在跑：停止并归档调用 stopGeneration；无后台工作时不发通知", async () => {
  const task = buildTask({ phase: "running", lastActivityAt: 1, hasBackgroundWork: false });
  const events: string[] = [];
  const outcome = await archiveTaskWithRunningGate(
    buildGateParams({
      task,
      requestChoice: async () => "confirm",
      requestConfirmation: async () => true,
      platform: { showTaskNotification: () => void events.push("notify") },
      archiveTask: async () => void events.push("archive"),
      stopGeneration: async () => void events.push("stop"),
    }),
  );
  assert.equal(outcome, "archived");
  assert.deepEqual(events, ["stop", "archive"]);
});

test("回合在跑且有后台工作：停止并归档后仍发残留通知", async () => {
  const task = buildTask({ phase: "running", lastActivityAt: 1, hasBackgroundWork: true });
  const events: string[] = [];
  await archiveTaskWithRunningGate(
    buildGateParams({
      task,
      requestChoice: async () => "confirm",
      requestConfirmation: async () => true,
      platform: { showTaskNotification: () => void events.push("notify") },
      archiveTask: async () => void events.push("archive"),
      stopGeneration: async () => void events.push("stop"),
    }),
  );
  assert.deepEqual(events, ["stop", "archive", "notify"]);
});

test("归档并保留运行：仍挂后台工作时归档并发通知", async () => {
  const task = buildTask({ phase: "running", lastActivityAt: 1, hasBackgroundWork: true });
  const events: string[] = [];
  const outcome = await archiveTaskWithRunningGate(
    buildGateParams({
      task,
      requestChoice: async () => "cancel",
      requestConfirmation: async () => true,
      platform: { showTaskNotification: () => void events.push("notify") },
      archiveTask: async () => void events.push("archive"),
      stopGeneration: async () => void events.push("stop"),
    }),
  );
  assert.equal(outcome, "archived-with-retained-work");
  assert.deepEqual(events, ["archive", "notify"]);
});

test("dismiss 取消整个归档：不归档、不停止、不通知", async () => {
  const task = buildTask({ phase: "running", lastActivityAt: 1, hasBackgroundWork: true });
  const events: string[] = [];
  const outcome = await archiveTaskWithRunningGate(
    buildGateParams({
      task,
      requestChoice: async () => "dismiss",
      requestConfirmation: async () => true,
      platform: { showTaskNotification: () => void events.push("notify") },
      archiveTask: async () => void events.push("archive"),
      stopGeneration: async () => void events.push("stop"),
    }),
  );
  assert.equal(outcome, "cancelled");
  assert.deepEqual(events, []);
});

test("stopGeneration 失败不阻断归档", async () => {
  const task = buildTask({ phase: "running", lastActivityAt: 1, hasBackgroundWork: false });
  let archived = 0;
  const outcome = await archiveTaskWithRunningGate(
    buildGateParams({
      task,
      requestChoice: async () => "confirm",
      requestConfirmation: async () => true,
      platform: null,
      archiveTask: async () => void (archived += 1),
      stopGeneration: async () => {
        throw new Error("stop failed");
      },
    }),
  );
  assert.equal(outcome, "archived");
  assert.equal(archived, 1);
});

test("残留通知携带 background_retained 与标题；空标题回退未命名", () => {
  const payloads: unknown[] = [];
  const formatMessage = ((args: { id: string }, values?: Record<string, unknown>) =>
    `${args.id}${values ? `:${JSON.stringify(values)}` : ""}`) as never;
  sendBackgroundRetainedNotification(
    { showTaskNotification: (payload) => void payloads.push(payload) },
    formatMessage,
    { taskId: "sess-9", taskTitle: "修复弹窗" },
  );
  sendBackgroundRetainedNotification(
    { showTaskNotification: (payload) => void payloads.push(payload) },
    formatMessage,
    { taskId: "sess-10", taskTitle: "  " },
  );
  assert.equal(payloads.length, 2);
  const [first, second] = payloads as Array<{ taskId: string; status: string; body: string }>;
  assert.equal(first.status, "background_retained");
  assert.equal(first.taskId, "sess-9");
  assert.match(first.body, /修复弹窗/);
  assert.match(second.body, /taskList\.untitled/);
});
