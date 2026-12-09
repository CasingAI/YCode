import assert from "node:assert/strict";
import test from "node:test";
import { conversationTopic } from "@zcode/shared/zcode-protocol-v4";
import { ConversationProjectionStore } from "@/v4/conversationProjectionStore.js";
import type { ConversationTransport } from "@/v4/transport.js";

// 订阅 runtime 生命周期竞态回归（specs/conversation-subscription-lifecycle.md）。
// deferred transport 让 unavailable/available/迟到 ACK 按受控顺序交错，
// 不依赖真实 IO 或 sleep；断言基于代际身份与后继路径，而非 wall-time。

const SESSION_ID = "sess-lifecycle-race";
const TOPIC = conversationTopic(SESSION_ID);

interface PendingSubscribe {
  resolve: (result: { ack: { subscriptionId: string; logEpoch: string; mode: "snapshot" } }) => void;
  reject: (error: Error) => void;
}

function ack(subscriptionId: string): { ack: { subscriptionId: string; logEpoch: string; mode: "snapshot" } } {
  return { ack: { subscriptionId, logEpoch: "epoch-1", mode: "snapshot" } };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

interface LifecycleHarness {
  store: ConversationProjectionStore;
  subscribes: PendingSubscribe[];
  unsubscribed: string[];
  activated: string[];
  lifecycle: (state: "available" | "unavailable") => void;
}

function createLifecycleHarness(): LifecycleHarness {
  const subscribes: PendingSubscribe[] = [];
  const unsubscribed: string[] = [];
  const activated: string[] = [];
  let lifecycle: ((state: "available" | "unavailable") => void) | null = null;
  const transport = {
    subscribe: () =>
      new Promise((resolve, reject) => {
        subscribes.push({ resolve, reject });
      }),
    activate: (subscriptionId: string) => {
      activated.push(subscriptionId);
    },
    unsubscribe: async (subscriptionId: string) => {
      unsubscribed.push(subscriptionId);
    },
    onAssemblyFault: () => () => {},
    onRuntimeRestart: () => () => {},
    onRuntimeLifecycle: (listener: (state: "available" | "unavailable") => void) => {
      lifecycle = listener;
      return () => {};
    },
  } as unknown as ConversationTransport;
  const store = new ConversationProjectionStore(TOPIC, transport);
  return {
    store,
    subscribes,
    unsubscribed,
    activated,
    get lifecycle(): (state: "available" | "unavailable") => void {
      assert.ok(lifecycle !== null, "transport 必须已注册 lifecycle 监听");
      return lifecycle;
    },
  };
}

test("unavailable→available→迟到 ACK 交错后必须重订阅", async () => {
  const h = createLifecycleHarness();
  try {
    const first = h.store.connect();
    assert.equal(h.subscribes.length, 1);
    h.lifecycle("unavailable");
    h.lifecycle("available");
    // 不变量 I2/I1：旧代在途 connect 不是接棒人，available 必须已发起当前代重订阅。
    assert.equal(h.subscribes.length, 2);
    // 旧 ACK 迟到：只退订自己，不碰新订阅。
    h.subscribes[0].resolve(ack("stale-sub"));
    await first;
    h.subscribes[1].resolve(ack("live-sub"));
    await settle();
    const state = h.store.getState();
    assert.equal(state.status, "live");
    assert.equal(state.subscriptionId, "live-sub");
    assert.ok(h.unsubscribed.includes("stale-sub"));
  } finally {
    await h.store.close();
  }
});

test("当前代 connect 在途时重复 available 合并为一次", async () => {
  const h = createLifecycleHarness();
  try {
    const first = h.store.connect();
    h.lifecycle("available");
    h.lifecycle("available");
    // 冷启动 spawn 在首次 ACK 前广播 available：当前代在途，不得重复 connect。
    assert.equal(h.subscribes.length, 1);
    h.subscribes[0].resolve(ack("cold-sub"));
    await first;
    await settle();
    const state = h.store.getState();
    assert.equal(state.status, "live");
    assert.equal(state.subscriptionId, "cold-sub");
    assert.deepEqual(h.unsubscribed, []);
  } finally {
    await h.store.close();
  }
});

test("迟到 ACK 退订自身，不覆盖当前 live 订阅", async () => {
  const h = createLifecycleHarness();
  try {
    const first = h.store.connect();
    h.lifecycle("unavailable");
    h.lifecycle("available");
    assert.equal(h.subscribes.length, 2);
    // 新代先 ACK 建 live，旧 ACK 随后迟到。
    h.subscribes[1].resolve(ack("new-sub"));
    await settle();
    h.subscribes[0].resolve(ack("old-sub"));
    await first;
    await settle();
    const state = h.store.getState();
    assert.equal(state.status, "live");
    assert.equal(state.subscriptionId, "new-sub");
    assert.ok(h.unsubscribed.includes("old-sub"));
    assert.ok(!h.unsubscribed.includes("new-sub"));
  } finally {
    await h.store.close();
  }
});

test("无在途请求时 unavailable 走退避自愈重订阅", async () => {
  const h = createLifecycleHarness();
  try {
    h.lifecycle("unavailable");
    assert.equal(h.store.getState().status, "connecting");
    // 被测机制是退避 timer 本身：等待其名义时长（首档 250ms）加余量，不额外设阈值。
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(h.subscribes.length, 1);
    h.subscribes[0].resolve(ack("backoff-sub"));
    await settle();
    const state = h.store.getState();
    assert.equal(state.status, "live");
    assert.equal(state.subscriptionId, "backoff-sub");
  } finally {
    await h.store.close();
  }
});

test("连续 unavailable 耗尽退避额度后落 error 且无残留 timer", async () => {
  const h = createLifecycleHarness();
  try {
    h.lifecycle("unavailable");
    h.lifecycle("unavailable");
    h.lifecycle("unavailable");
    h.lifecycle("unavailable");
    const state = h.store.getState();
    assert.equal(state.status, "error");
    assert.equal(state.lastError, "ZCode agent runtime 已被回收，重连未成功");
    await settle();
    assert.equal(h.subscribes.length, 0);
  } finally {
    await h.store.close();
  }
});

test("close 后生命周期事件与迟到 ACK 静默且不留孤儿订阅", async () => {
  const h = createLifecycleHarness();
  const first = h.store.connect();
  await h.store.close();
  h.lifecycle("unavailable");
  h.lifecycle("available");
  assert.equal(h.subscribes.length, 1);
  h.subscribes[0].resolve(ack("late-sub"));
  await first;
  await settle();
  const state = h.store.getState();
  assert.equal(state.status, "closed");
  assert.equal(state.subscriptionId, null);
  assert.ok(h.unsubscribed.includes("late-sub"));
});
