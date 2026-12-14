import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationSnapshot, ConversationTopicFrame } from "@zcode/shared/zcode-protocol-v4";
import { conversationTopic } from "@zcode/shared/zcode-protocol-v4";
import { ConversationProjectionStore } from "@/v4/conversationProjectionStore.js";
import type { ConversationTransport } from "@/v4/transport.js";

const SESSION_ID = "sess-delta-batching";
const TOPIC = conversationTopic(SESSION_ID);

/**
 * 流式 delta 帧按渲染帧合并的回归测试（specs/renderer-jank-hot-paths.md）。
 *
 * Node 测试环境无 requestAnimationFrame，缓冲提交走 queueMicrotask 回退；
 * 断言前用 setImmediate 让微任务队列与定时器边界稳定下来。
 */
async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

function makeSnapshot(seq: number): ConversationSnapshot {
  return {
    protocolVersion: 1,
    sessionId: SESSION_ID,
    logEpoch: "epoch-1",
    seq,
    revision: 1,
    sandbox: null,
    rows: { window: [], totalCount: 0, firstRowId: null },
    queue: { items: [] },
    modelTransition: null,
  } as unknown as ConversationSnapshot;
}

function snapshotFrame(seq: number): ConversationTopicFrame {
  return {
    topic: TOPIC,
    subscriptionId: "sub-1",
    fromSeq: seq,
    toSeq: seq,
    sentAt: 1_000,
    payload: { kind: "snapshot", snapshot: makeSnapshot(seq) },
  } as unknown as ConversationTopicFrame;
}

function executionFrame(
  fromSeq: number,
  toSeq: number,
  executionId: string | null | undefined,
): ConversationTopicFrame {
  const running = executionId !== null;
  return {
    ...snapshotFrame(toSeq),
    fromSeq,
    payload: {
      kind: "deltas",
      deltas: [
        {
          op: "state.updated",
          patch: {
            control: {
              phase: running ? "running" : "completedInterrupted",
              sessionEnded: !running,
              canStop: running,
              stopState: running ? "stoppable" : "idle",
              stopTargetKind: running ? "assistant" : "unknown",
              activeWorks: running
                ? [{ kind: "primaryTurn", foregroundExecutionId: executionId, startedAt: 1 }]
                : [],
              lastError: null,
              apiRetry: null,
            },
          },
        },
      ],
    },
  };
}

function appendFrame(fromSeq: number, toSeq: number, rowId: number): ConversationTopicFrame {
  return {
    topic: TOPIC,
    subscriptionId: "sub-1",
    fromSeq,
    toSeq,
    sentAt: 1_000,
    payload: {
      kind: "deltas",
      deltas: [
        {
          op: "row.appended",
          row: { rowId, kind: "userInput", origin: "realUser" },
        },
      ],
    },
  } as unknown as ConversationTopicFrame;
}

function exitPlanModeFrame(fromSeq: number, toSeq: number, rowId: number): ConversationTopicFrame {
  return {
    topic: TOPIC,
    subscriptionId: "sub-1",
    fromSeq,
    toSeq,
    sentAt: 1_000,
    payload: {
      kind: "deltas",
      deltas: [
        {
          op: "row.appended",
          row: { rowId, kind: "toolCall", toolName: "ExitPlanMode" },
        },
      ],
    },
  } as unknown as ConversationTopicFrame;
}

interface Harness {
  store: ConversationProjectionStore;
  deliver: (frame: ConversationTopicFrame) => void;
  resyncCalls: Array<{ base: { logEpoch: string; seq: number } | null; forceSnapshot?: boolean }>;
  /** 改写下一次 connect 的 ACK mode（模拟服务端裁决 resume）。 */
  setAckMode: (mode: "snapshot" | "resume") => void;
}

async function createStore(): Promise<Harness> {
  const resyncCalls: Harness["resyncCalls"] = [];
  let ackMode: "snapshot" | "resume" = "snapshot";
  const transport = {
    subscribe: async () => ({
      ack: { subscriptionId: "sub-1", logEpoch: "epoch-1", mode: ackMode },
    }),
    activate: () => {},
    unsubscribe: async () => {},
    resync: async (request: {
      subscriptionId: string;
      base: { logEpoch: string; seq: number } | null;
      forceSnapshot?: boolean;
    }) => {
      resyncCalls.push({ base: request.base, forceSnapshot: request.forceSnapshot });
      return { ack: { subscriptionId: request.subscriptionId, mode: "resume" } };
    },
    rowsRange: async () => ({ rows: [], atSeq: 1, atRevision: 1, atLogEpoch: "epoch-1" }),
    onFrame: () => () => {},
    onAssemblyFault: () => () => {},
    onRuntimeRestart: () => () => {},
  } as unknown as ConversationTransport;
  const store = new ConversationProjectionStore(TOPIC, transport);
  await store.connect();
  return {
    store,
    deliver: (frame) => store.handleFrame(frame),
    resyncCalls,
    setAckMode: (mode) => {
      ackMode = mode;
    },
  };
}

async function runningStore() {
  const harness = await createStore();
  harness.store.handleFrame(snapshotFrame(9), { deliveryKind: "initial" });
  harness.deliver(executionFrame(9, 10, "A"));
  await settle();
  return harness;
}

test("stop accepted 后最后一帧静默：只读续传，直至权威终态才撤下停止按钮", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { store, resyncCalls } = await runningStore();
  t.after(() => store.close());
  const ack = store.captureStopAck("A");
  ack({ status: "accepted" });
  t.mock.timers.tick(1_500);
  ack({ status: "duplicate" });
  assert.equal(resyncCalls.length, 0);
  t.mock.timers.tick(500);
  assert.deepEqual(resyncCalls, [
    { base: { logEpoch: "epoch-1", seq: 10 }, forceSnapshot: undefined },
  ]);
  assert.equal(store.getState().snapshot?.control.canStop, true);
  store.handleFrame(executionFrame(10, 11, null), { deliveryKind: "recovery" });
  await settle();
  assert.equal(store.getState().snapshot?.control.canStop, false);
  t.mock.timers.tick(10_000);
  assert.equal(resyncCalls.length, 1);
});

for (const reasonCode of ["guard.stopTargetChanged", "proto.alreadyResolved"]) {
  test(`stop noop ${reasonCode}：立即校准，重复回执合并，不能误停新执行`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { store, resyncCalls } = await runningStore();
    t.after(() => store.close());
    const ack = store.captureStopAck("A");
    ack({ status: "accepted" });
    ack({ status: "noop", reasonCode });
    ack({ status: "noop", reasonCode });
    assert.equal(resyncCalls.length, 1);
    store.handleFrame(executionFrame(10, 12, "B"), { deliveryKind: "recovery" });
    await settle();
    ack({ status: "noop", reasonCode });
    t.mock.timers.tick(5_000);
    assert.equal(resyncCalls.length, 1);
    assert.equal(store.getState().snapshot?.control.activeWorks[0]?.foregroundExecutionId, "B");
    assert.equal(store.getState().snapshot?.control.canStop, true);
  });
}

test("停止回执先到或后到，正常终态和新执行都无需读回", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { store, deliver, resyncCalls } = await runningStore();
  t.after(() => store.close());
  const ack = store.captureStopAck("A");
  ack({ status: "duplicate" });
  deliver(executionFrame(10, 11, null));
  await settle();
  ack({ status: "accepted" });
  deliver(executionFrame(11, 12, "B"));
  await settle();
  ack({ status: "noop", reasonCode: "guard.stopTargetChanged" });
  store.captureStopAck("B")({ status: "rejected" });
  t.mock.timers.tick(5_000);
  assert.equal(resyncCalls.length, 0);
});

test("stop 确认不跨订阅代际，即使新订阅复用同一 ID", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { store, resyncCalls, setAckMode } = await runningStore();
  const ack = store.captureStopAck("A");
  ack({ status: "accepted" });
  setAckMode("resume");
  await store.connect();
  ack({ status: "noop", reasonCode: "guard.stopTargetChanged" });
  t.mock.timers.tick(5_000);
  assert.equal(resyncCalls.length, 0);
  store.captureStopAck("A")({ status: "accepted" });
  await store.close();
  t.mock.timers.tick(5_000);
  assert.equal(resyncCalls.length, 0);
});

test("停止与已有恢复重叠：旧结果仍显示原执行才补读一次", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const target of ["A", "B", null]) {
    const { store, resyncCalls } = await runningStore();
    t.after(() => store.close());
    store.recoverFromStaleAuthority();
    await settle();
    const ack = store.captureStopAck("A");
    ack({ status: "accepted" });
    t.mock.timers.tick(2_000);
    assert.equal(resyncCalls.length, 1);
    store.handleFrame(executionFrame(10, 11, target), { deliveryKind: "recovery" });
    if (target === "A") {
      assert.equal(resyncCalls[1]?.base?.seq, 11);
      store.handleFrame(executionFrame(11, 12, "A"), { deliveryKind: "recovery" });
    }
    await settle();
    t.mock.timers.tick(10_000);
    assert.equal(resyncCalls.length, target === "A" ? 2 : 1);
    assert.equal(
      store.getState().snapshot?.control.activeWorks[0]?.foregroundExecutionId,
      target ?? undefined,
    );
  }
});

test("无执行 ID 的停止只读回状态，新执行出现后忽略旧回执", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { store, deliver, resyncCalls } = await runningStore();
  t.after(() => store.close());
  deliver(executionFrame(10, 11, undefined));
  await settle();
  const ack = store.captureStopAck(undefined);
  ack({ status: "duplicate" });
  t.mock.timers.tick(2_000);
  assert.equal(resyncCalls[0]?.base?.seq, 11);
  assert.equal(store.getState().snapshot?.control.canStop, true);
  store.handleFrame(executionFrame(11, 12, "B"), { deliveryKind: "recovery" });
  await settle();
  ack({ status: "noop", reasonCode: "proto.alreadyResolved" });
  assert.equal(resyncCalls.length, 1);
  assert.equal(store.getState().snapshot?.control.activeWorks[0]?.foregroundExecutionId, "B");
});

test("恢复帧到达前收到更新的停止增量：只补齐未被恢复覆盖的序号", async () => {
  for (const covered of [false, true]) {
    const { store, deliver, resyncCalls } = await runningStore();
    store.recoverFromStaleAuthority();
    deliver(executionFrame(11, 12, null));
    store.handleFrame(covered ? executionFrame(10, 12, null) : executionFrame(10, 11, "A"), {
      deliveryKind: "recovery",
    });
    await settle();
    assert.equal(resyncCalls.length, covered ? 1 : 2);
    if (!covered) {
      assert.equal(resyncCalls[1]?.base?.seq, 11);
      store.handleFrame(executionFrame(11, 12, null), { deliveryKind: "recovery" });
    }
    assert.equal(store.getState().snapshot?.control.canStop, false);
    await store.close();
  }
});

test("页面转入后台时，旧缓冲不能在停止帧之后复活原执行", async (t) => {
  const { store, deliver } = await runningStore();
  t.after(() => store.close());
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else Reflect.deleteProperty(globalThis, "document");
  });
  deliver(executionFrame(10, 11, "A"));
  Object.defineProperty(globalThis, "document", { configurable: true, value: { hidden: true } });
  deliver(executionFrame(11, 12, null));
  assert.equal(store.getState().snapshot?.control.canStop, false);
  await settle();
  assert.equal(store.getState().snapshot?.seq, 12);
  assert.equal(store.getState().snapshot?.control.canStop, false);
});

test("连发 delta 帧在同一渲染帧边界合并为一次提交", async () => {
  const { store, deliver } = await createStore();
  deliver(snapshotFrame(10));
  let setStateCount = 0;
  store.subscribe(() => {
    setStateCount += 1;
  });

  deliver(appendFrame(10, 11, 1));
  deliver(appendFrame(11, 12, 2));
  deliver(appendFrame(12, 13, 3));

  // 缓冲未提交时不触发任何 setState。
  assert.equal(setStateCount, 0);

  await settle();
  assert.equal(setStateCount, 1, "三帧必须合并为一次 setState");
  const snapshot = store.getState().snapshot;
  assert.equal(snapshot?.seq, 13);
  assert.equal(snapshot?.rows.window.length, 3);
  assert.equal(snapshot?.rows.totalCount, 3);
  await store.close();
});

test("缓冲未提交时到达 snapshot：缓冲丢弃，snapshot 原子生效", async () => {
  const { store, deliver } = await createStore();
  deliver(snapshotFrame(10));
  deliver(appendFrame(10, 11, 1));

  deliver(snapshotFrame(20));
  const snapshot = store.getState().snapshot;
  assert.equal(snapshot?.seq, 20, "snapshot 直通立即应用");
  assert.equal(snapshot?.rows.window.length, 0, "缓冲帧的行不得随 snapshot 之后的 flush 复活");

  await settle();
  assert.equal(store.getState().snapshot?.seq, 20, "被丢弃的缓冲不得覆盖 snapshot");
  assert.equal(store.getState().snapshot?.rows.window.length, 0);
  await store.close();
});

test("缓冲期间断档：清空缓冲并按已提交水位重订阅", async () => {
  const { store, deliver, resyncCalls } = await createStore();
  deliver(snapshotFrame(10));
  deliver(appendFrame(10, 11, 1));

  // fromSeq 与缓冲尾（11）不衔接，判为断档。
  deliver(appendFrame(13, 14, 9));

  assert.equal(resyncCalls.length, 1, "断档必须触发 same-sub recovery");
  assert.deepEqual(resyncCalls[0]?.base, { logEpoch: "epoch-1", seq: 10 }, "base 用已提交水位");

  await settle();
  assert.equal(store.getState().snapshot?.seq, 10, "缓冲已丢弃，水位不得推进");
  assert.equal(store.getState().snapshot?.rows.window.length, 0);
  await store.close();
});

test("缓冲期间连发帧与缓冲尾衔接，不误判断档", async () => {
  const { store, deliver, resyncCalls } = await createStore();
  deliver(snapshotFrame(10));
  deliver(appendFrame(10, 11, 1));
  deliver(appendFrame(11, 12, 2));
  deliver(appendFrame(12, 13, 3));

  await settle();
  assert.equal(resyncCalls.length, 0, "已提交水位仍为 10，衔接判定必须用缓冲尾");
  assert.equal(store.getState().snapshot?.seq, 13);
  await store.close();
});

test("缓冲区间的迟到重放帧被静默丢弃", async () => {
  const { store, deliver } = await createStore();
  deliver(snapshotFrame(10));
  deliver(appendFrame(10, 11, 1));

  // 已缓冲区间的重放（toSeq 未超过缓冲尾）：丢弃，不重复入缓冲。
  deliver(appendFrame(9, 10, 0));
  deliver(appendFrame(10, 11, 1));

  await settle();
  const snapshot = store.getState().snapshot;
  assert.equal(snapshot?.seq, 11);
  assert.equal(snapshot?.rows.window.length, 1, "重放帧不得产生重复行");
  await store.close();
});

test("recovery 交付的 delta 帧绕过缓冲同步应用", async () => {
  const { store, deliver } = await createStore();
  deliver(snapshotFrame(10));

  // recovery 帧必须同步落状态，供 recovery deadline 判定 validFrameSeen；
  // 真实链路里 requestRecovery 会先清缓冲，因此 recovery 帧总是同步路径。
  await store.handleFrame(appendFrame(10, 11, 1), { deliveryKind: "recovery" });

  const snapshot = store.getState().snapshot;
  assert.equal(snapshot?.seq, 11, "recovery 帧立即应用，不经缓冲");
  assert.equal(snapshot?.rows.window.length, 1);
  await settle();
  assert.equal(store.getState().snapshot?.seq, 11);
  await store.close();
});

test("initial（resume）delta 帧绕过缓冲同步应用", async () => {
  // resume 模式的 initial 帧必须同步应用：若进缓冲，applied base 迟建立会让
  // 守卫把后续 online delta 帧误判成断档触发 recovery。
  const { store, deliver, setAckMode } = await createStore();
  deliver(snapshotFrame(10));

  // 携 base 重连，服务端裁决 resume，initial 以 delta 帧到达。
  setAckMode("resume");
  await store.connect();
  await store.handleFrame(appendFrame(10, 11, 1), { deliveryKind: "initial" });

  assert.equal(store.getState().snapshot?.seq, 11, "initial 帧同步应用，不经缓冲");

  // 后续 online 帧正常入缓冲提交，水位衔接不断档。
  deliver(appendFrame(11, 12, 2));
  await settle();
  assert.equal(store.getState().snapshot?.seq, 12);
  await store.close();
});

test("合并提交时目录失效只递增一次 revision", async () => {
  const { store, deliver } = await createStore();
  deliver(snapshotFrame(10));
  const revisionBefore = store.getState().planDirectoryRevision;

  // 两帧都命中 ExitPlanMode 失效条件，合并后只递增一次。
  deliver(exitPlanModeFrame(10, 11, 1));
  deliver(exitPlanModeFrame(11, 12, 2));

  await settle();
  assert.equal(store.getState().planDirectoryRevision, revisionBefore + 1);
  assert.equal(store.getState().snapshot?.seq, 12);
  await store.close();
});

test("断档重订阅前丢弃缓冲，目录 revision 不因被丢弃的缓冲帧递增", async () => {
  const { store, deliver } = await createStore();
  deliver(snapshotFrame(10));
  const revisionBefore = store.getState().planDirectoryRevision;

  deliver(exitPlanModeFrame(10, 11, 1));
  deliver(appendFrame(13, 14, 9)); // 断档

  await settle();
  assert.equal(store.getState().planDirectoryRevision, revisionBefore, "丢弃的缓冲不得触发失效");
  await store.close();
});
