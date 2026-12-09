import assert from "node:assert/strict";
import test from "node:test";
import type {
  ConversationRow,
  ConversationSnapshot,
  ConversationTopicFrame,
  V4ConversationRowsRangeResult,
} from "@zcode/shared/zcode-protocol-v4";
import { conversationTopic } from "@zcode/shared/zcode-protocol-v4";
import { ConversationProjectionStore } from "@/v4/conversationProjectionStore.js";
import type { ConversationTransport } from "@/v4/transport.js";

// 整窗替换代际与换窗 latest-wins 回归（specs/conversation-timeline-turn-window-fill.md
// 规则 9c/9e）：普通 snapshot 只递增 windowEpoch（数据代际），不递增
// windowReplaceEpoch（挂载身份）；跳转/回尾换窗递增两者；在途换窗结果被更新意图作废。

const SESSION_ID = "sess-window-replace";
const TOPIC = conversationTopic(SESSION_ID);

async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

function makeRow(rowId: number, seq: number): ConversationRow {
  return { rowId, kind: "userInput", origin: "realUser", createdAt: seq, createdAtSeq: seq };
}

function makeSnapshot(seq: number, window: ConversationRow[]): ConversationSnapshot {
  return {
    protocolVersion: 1,
    sessionId: SESSION_ID,
    logEpoch: "epoch-1",
    seq,
    revision: 1,
    sandbox: null,
    rows: { window, totalCount: window.length, firstRowId: window[0]?.rowId ?? null },
    queue: { items: [] },
    modelTransition: null,
  } as unknown as ConversationSnapshot;
}

function snapshotFrame(seq: number, window: ConversationRow[]): ConversationTopicFrame {
  return {
    topic: TOPIC,
    subscriptionId: "sub-1",
    fromSeq: seq,
    toSeq: seq,
    sentAt: 1_000,
    payload: { kind: "snapshot", snapshot: makeSnapshot(seq, window) },
  } as unknown as ConversationTopicFrame;
}

interface PendingRowsRange {
  resolve: (result: V4ConversationRowsRangeResult) => void;
  reject: (error: Error) => void;
  params: Record<string, unknown>;
}

interface WindowReplaceHarness {
  store: ConversationProjectionStore;
  deliver: (frame: ConversationTopicFrame) => void;
  ranges: PendingRowsRange[];
}

async function createHarness(): Promise<WindowReplaceHarness> {
  const ranges: PendingRowsRange[] = [];
  const transport = {
    subscribe: async () => ({ ack: { subscriptionId: "sub-1", logEpoch: "epoch-1", mode: "snapshot" } }),
    activate: () => {},
    unsubscribe: async () => {},
    resync: async () => ({ ack: { subscriptionId: "sub-1", mode: "resume" } }),
    rowsRange: (params: Record<string, unknown>) =>
      new Promise((resolve, reject) => {
        ranges.push({ resolve, reject, params });
      }),
    onFrame: () => () => {},
    onAssemblyFault: () => () => {},
    onRuntimeRestart: () => () => {},
  } as unknown as ConversationTransport;
  const store = new ConversationProjectionStore(TOPIC, transport);
  await store.connect();
  return {
    store,
    deliver: (frame) => store.handleFrame(frame),
    ranges,
  };
}

function rowsRangeResult(rowIds: number[]): V4ConversationRowsRangeResult {
  return {
    rows: rowIds.map((rowId, index) => makeRow(rowId, index + 1)),
    atLogEpoch: "epoch-1",
    hasMore: false,
    hasMoreNewer: false,
  } as unknown as V4ConversationRowsRangeResult;
}

test("订阅 snapshot 只递增数据代际，不递增整窗替换代际", async () => {
  const h = await createHarness();
  try {
    h.deliver(snapshotFrame(10, [makeRow(1, 1)]));
    let state = h.store.getState();
    assert.equal(state.windowEpoch, 1);
    assert.equal(state.windowReplaceEpoch, 0);
    // 流式期间的 overflow / recovery 快照是权威内容更新，不是换窗。
    h.deliver(snapshotFrame(20, [makeRow(1, 1), makeRow(2, 2)]));
    state = h.store.getState();
    assert.equal(state.windowEpoch, 2);
    assert.equal(state.windowReplaceEpoch, 0, "快照不得把已挂载正文打回 staging");
  } finally {
    await h.store.close();
  }
});

test("跳转换窗递增两个代际并整替换窗口", async () => {
  const h = await createHarness();
  try {
    h.deliver(snapshotFrame(10, [makeRow(1, 1)]));
    const pending = h.store.loadWindowAround(500);
    assert.equal(h.ranges.length, 1);
    h.ranges[0].resolve(rowsRangeResult([400, 500, 600]));
    assert.equal(await pending, true);
    await settle();
    const state = h.store.getState();
    assert.equal(state.windowEpoch, 2);
    assert.equal(state.windowReplaceEpoch, 1);
    assert.deepEqual(
      state.snapshot?.rows.window.map((row) => row.rowId),
      [400, 500, 600],
    );
  } finally {
    await h.store.close();
  }
});

test("回尾换窗递增两个代际", async () => {
  const h = await createHarness();
  try {
    h.deliver(snapshotFrame(10, [makeRow(1, 1)]));
    const pending = h.store.loadTailWindow();
    h.ranges[0].resolve(rowsRangeResult([900, 901]));
    await pending;
    await settle();
    const state = h.store.getState();
    assert.equal(state.windowEpoch, 2);
    assert.equal(state.windowReplaceEpoch, 1);
  } finally {
    await h.store.close();
  }
});

test("换窗 latest-wins：旧跳转结果被新回尾意图作废", async () => {
  const h = await createHarness();
  try {
    h.deliver(snapshotFrame(10, [makeRow(1, 1)]));
    const aroundPromise = h.store.loadWindowAround(500);
    const tailPromise = h.store.loadTailWindow();
    assert.equal(h.ranges.length, 2);
    // 新意图（回尾）先返回并生效。
    h.ranges[1].resolve(rowsRangeResult([900, 901]));
    await tailPromise;
    await settle();
    // 旧跳转随后返回：请求序已变，整批作废，不得覆盖新窗口。
    h.ranges[0].resolve(rowsRangeResult([400, 500, 600]));
    assert.equal(await aroundPromise, false, "旧跳转必须交还定位失败");
    await settle();
    const state = h.store.getState();
    assert.deepEqual(
      state.snapshot?.rows.window.map((row) => row.rowId),
      [900, 901],
      "旧跳转结果不得覆盖最新的回尾窗口",
    );
    assert.equal(state.windowReplaceEpoch, 1, "作废请求不递增代际");
  } finally {
    await h.store.close();
  }
});

test("换窗 latest-wins：跳转之后的旧回尾同样作废", async () => {
  const h = await createHarness();
  try {
    h.deliver(snapshotFrame(10, [makeRow(1, 1)]));
    const tailPromise = h.store.loadTailWindow();
    const aroundPromise = h.store.loadWindowAround(500);
    h.ranges[1].resolve(rowsRangeResult([400, 500, 600]));
    assert.equal(await aroundPromise, true);
    await settle();
    h.ranges[0].resolve(rowsRangeResult([900, 901]));
    await tailPromise;
    await settle();
    const state = h.store.getState();
    assert.deepEqual(
      state.snapshot?.rows.window.map((row) => row.rowId),
      [400, 500, 600],
      "旧回尾结果不得覆盖最新的跳转窗口",
    );
  } finally {
    await h.store.close();
  }
});
