import assert from "node:assert/strict";
import test from "node:test";
import type { TaskNotificationPayload } from "@zcode/shared";
import type { SessionSummary, SessionsIndexTopicFrame } from "@zcode/shared/zcode-protocol-v4";
import type { IntlInstance } from "../src/i18n/index.js";
import { collectTerminalTaskNotificationPayloads } from "../src/lib/taskNotificationOrchestrator.js";
import { subscribeTerminalTaskNotifications } from "../src/lib/terminalTaskNotifications.js";
import type { SessionsIndexTransport } from "../src/v4/agentSessionsIndexTransport.js";
import { applySessionsIndexFrame, SessionsIndexStore } from "../src/v4/sessionsIndexStore.js";

const formatMessage: IntlInstance["formatMessage"] = (({ id }: { id: string }) =>
  `i18n:${id}`) as unknown as IntlInstance["formatMessage"];

const WORKSPACE_ID = "workspace-1";
const TOPIC = `sessions-index/${WORKSPACE_ID}`;
const SUBSCRIPTION_ID = "subscription-1";

type SessionsIndexState = Parameters<typeof applySessionsIndexFrame>[0];

function summary(overrides: Partial<SessionSummary>): SessionSummary {
  return {
    sessionId: "session-1",
    workspaceId: WORKSPACE_ID,
    title: "任务",
    phase: "running",
    sessionEnded: false,
    hasBackgroundWork: false,
    lastActivityAt: 1,
    createdAt: 1,
    ...overrides,
  };
}

function emptyIndexState(): SessionsIndexState {
  return {
    workspaceId: null,
    logEpoch: null,
    seq: 0,
    sessions: new Map(),
  };
}

function snapshotFrame(seq: number, sessions: readonly SessionSummary[]): SessionsIndexTopicFrame {
  return {
    topic: TOPIC,
    subscriptionId: SUBSCRIPTION_ID,
    fromSeq: 0,
    toSeq: seq,
    sentAt: seq,
    payload: {
      kind: "snapshot",
      snapshot: {
        protocolVersion: 1,
        workspaceId: WORKSPACE_ID,
        logEpoch: "epoch-1",
        sessions: [...sessions],
      },
    },
  };
}

function upsertFrame(
  fromSeq: number,
  toSeq: number,
  sessions: readonly SessionSummary[],
): SessionsIndexTopicFrame {
  return {
    topic: TOPIC,
    subscriptionId: SUBSCRIPTION_ID,
    fromSeq,
    toSeq,
    sentAt: toSeq,
    payload: {
      kind: "deltas",
      deltas: sessions.map((session) => ({ op: "session.upserted", session })),
    },
  };
}

function applyFrame(
  current: SessionsIndexState,
  frame: SessionsIndexTopicFrame,
): SessionsIndexState {
  const { state, gap } = applySessionsIndexFrame(current, frame);
  assert.equal(gap, false);
  return state;
}

function startIndex(sessions: readonly SessionSummary[]): SessionsIndexState {
  return applyFrame(emptyIndexState(), snapshotFrame(1, sessions));
}

function applyUpsert(
  current: SessionsIndexState,
  toSeq: number,
  sessions: readonly SessionSummary[],
): SessionsIndexState {
  return applyFrame(current, upsertFrame(current.seq, toSeq, sessions));
}

function payloadsBetween(
  previous: SessionsIndexState,
  next: SessionsIndexState,
): ReturnType<typeof collectTerminalTaskNotificationPayloads> {
  return collectTerminalTaskNotificationPayloads({
    previousBySessionId: previous.sessions,
    sessions: [...next.sessions.values()],
    formatMessage,
  });
}

test("合帧：运行中暂停 goal 后直接成功，只产生一次完成通知", () => {
  // snapshot 是 running+active；中间 running+paused 帧被背压合帧丢弃，直接到成功终态。
  const before = startIndex([summary({ phase: "running", goalStatus: "active" })]);
  const after = applyUpsert(before, 3, [
    summary({ phase: "completedSuccess", sessionEnded: true, goalStatus: "paused" }),
  ]);

  const payloads = payloadsBetween(before, after);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0]?.status, "completed");
});

test("分帧：运行中暂停 goal 与成功收口分别到达，只在成功帧通知一次", () => {
  const running = startIndex([summary({ phase: "running", goalStatus: "active" })]);
  const paused = applyUpsert(running, 2, [summary({ phase: "running", goalStatus: "paused" })]);
  assert.deepEqual(payloadsBetween(running, paused), []);

  const completed = applyUpsert(paused, 3, [
    summary({ phase: "completedSuccess", sessionEnded: true, goalStatus: "paused" }),
  ]);
  const payloads = payloadsBetween(paused, completed);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0]?.status, "completed");
});

test("单帧取消：已收口迭代轮后 stop 到 completedInterrupted，保持静默", () => {
  const before = startIndex([
    summary({ phase: "completedSuccess", sessionEnded: true, goalStatus: "active" }),
  ]);
  const cancelled = applyUpsert(before, 2, [
    summary({ phase: "completedInterrupted", sessionEnded: true, goalStatus: "paused" }),
  ]);

  assert.deepEqual(payloadsBetween(before, cancelled), []);
});

test("合帧取消：running 直接到 completedInterrupted，保持静默", () => {
  const before = startIndex([summary({ phase: "running", goalStatus: "active" })]);
  // 中间 paused 帧被合帧丢弃，最终摘要仍是取消终态。
  const cancelled = applyUpsert(before, 3, [
    summary({ phase: "completedInterrupted", sessionEnded: true, goalStatus: "paused" }),
  ]);

  assert.deepEqual(payloadsBetween(before, cancelled), []);
});

for (const goalStatus of ["active", "notSatisfied"] as const) {
  test(`合帧：completedSuccess + ${goalStatus} 仅变为 paused，不补发完成通知`, () => {
    const before = startIndex([
      summary({ phase: "completedSuccess", sessionEnded: true, goalStatus }),
    ]);
    const paused = applyUpsert(before, 2, [
      summary({ phase: "completedSuccess", sessionEnded: true, goalStatus: "paused" }),
    ]);

    assert.deepEqual(payloadsBetween(before, paused), []);
  });
}

test("分帧：goal 已 paused 时新回合成功，仍产生完成通知", () => {
  const before = startIndex([summary({ phase: "running", goalStatus: "paused" })]);
  const completed = applyUpsert(before, 2, [
    summary({ phase: "completedSuccess", sessionEnded: true, goalStatus: "paused" }),
  ]);

  const payloads = payloadsBetween(before, completed);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0]?.status, "completed");
});

async function subscribedIndex() {
  const store = new SessionsIndexStore();
  const transport = {
    subscribe: async () => ({
      ack: { subscriptionId: SUBSCRIPTION_ID, logEpoch: "epoch-1", mode: "snapshot" },
    }),
    activate() {},
    unsubscribe: async () => {},
    onFrame: () => () => {},
    onAssemblyFault: () => () => {},
    onRuntimeRestart: () => () => {},
  } as unknown as SessionsIndexTransport;
  await store.connect(transport);
  store.handleFrame(snapshotFrame(1, [summary({})]), { deliveryKind: "initial" });
  return store;
}

const completed = summary({ phase: "completedSuccess", lastActivityAt: 10 });
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("桌面和 Web 已读同一结果时各响一次，声音不等待 Host，也不补发弹窗", async () => {
  const gate = Promise.withResolvers<void>();
  const clients = await Promise.all([subscribedIndex(), subscribedIndex()]);
  const events: TaskNotificationPayload[][] = [[], []];
  let reads = 0;
  const dispose = clients.map((store, i) =>
    subscribeTerminalTaskNotifications({
      store,
      workspacePath: "/work",
      workspaceIdentity: "workspace-remote",
      formatMessage,
      platform: { showTaskNotification: (payload) => events[i]!.push(payload) },
      service: {
        async getTaskMeta() {
          reads++;
          await gate.promise;
          return {
            ...completed,
            taskId: completed.sessionId,
            traceId: "trace",
            workspacePath: "/work",
            mode: "build",
            provider: "test",
            updatedAt: 10,
            lastSeenActivityAt: 10,
          };
        },
      },
    }),
  );
  for (const store of clients) {
    store.handleFrame(upsertFrame(1, 2, [completed]));
    store.handleFrame(upsertFrame(2, 3, [completed]));
  }
  for (const client of events) {
    assert.deepEqual(
      client.map((event) => event.delivery),
      [{ kind: "sound-only", workspaceKey: "workspace-remote", terminalActivityAt: 10 }],
    );
  }
  await tick();
  assert.equal(reads, 2);
  gate.resolve();
  await tick();
  assert.deepEqual(
    events.map((client) => client.length),
    [1, 1],
  );
  dispose.forEach((stop) => stop());
});

test("初始和恢复不补响，连续帧不被渲染合并，未读只补静音弹窗，卸载取消旧查询", async () => {
  const store = await subscribedIndex();
  const events: string[] = [];
  const stop = subscribeTerminalTaskNotifications({
    store,
    workspacePath: "/work",
    formatMessage,
    platform: {
      showTaskNotification: ({ delivery, status }) => events.push(`${delivery?.kind}:${status}`),
    },
    service: { getTaskMeta: async () => null },
  });
  store.handleFrame(upsertFrame(1, 2, [completed]), { deliveryKind: "initial" });
  store.handleFrame(upsertFrame(2, 3, [summary({})]));
  store.handleFrame(snapshotFrame(4, [completed]), { deliveryKind: "recovery" });
  store.handleFrame(upsertFrame(4, 5, [summary({})]));
  store.handleFrame(upsertFrame(5, 6, [completed]), { deliveryKind: "recovery" });
  assert.deepEqual(events, []);
  store.handleFrame(upsertFrame(6, 7, [summary({})]));
  store.handleFrame(upsertFrame(7, 8, [completed]));
  store.handleFrame(upsertFrame(7, 8, [completed]));
  assert.deepEqual(events, ["sound-only:completed"]);
  await tick();
  assert.deepEqual(events, ["sound-only:completed", "popup-only:completed"]);
  store.handleFrame(upsertFrame(8, 9, [summary({ phase: "error" })]));
  stop();
  await tick();
  assert.deepEqual(events, ["sound-only:completed", "popup-only:completed", "sound-only:failed"]);
});

test("实时合帧内重新运行再完成仍响一次，前台不请求弹窗已读裁决", async (t) => {
  const store = await subscribedIndex();
  store.handleFrame(snapshotFrame(2, [completed]), { deliveryKind: "initial" });
  Object.assign(globalThis, { document: { hasFocus: () => true } });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "document");
  });
  const events: TaskNotificationPayload[] = [];
  const getTaskMeta = t.mock.fn(async () => null);
  const stop = subscribeTerminalTaskNotifications({
    store,
    workspacePath: "/work",
    formatMessage,
    platform: { showTaskNotification: (event) => events.push(event) },
    service: { getTaskMeta },
  });
  store.handleFrame(
    upsertFrame(2, 5, [
      summary({}),
      { ...completed, lastActivityAt: 20 },
      { ...completed, lastActivityAt: 21 },
    ]),
  );
  store.handleFrame(upsertFrame(5, 7, [summary({ phase: "error" }), summary({})]));
  await tick();
  assert.deepEqual(
    events.map((event) => event.status),
    ["completed"],
  );
  assert.equal(getTaskMeta.mock.callCount(), 0);
  stop();
});
