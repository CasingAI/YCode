// rebuildProjection 增量投影的直接回归：
// 旧实现用 getEventsAfter(cachedSeq) 的 seq 过滤取尾部增量，append 允许预分配
// 低序/重复序号（seq 不是 append 全序），这类后追加事件会被过滤永久漏掉——
// 投影静默缺失最新状态。现实现按追加位置（eventsPage 无筛选切片）消费尾部，
// raw seq 只作连续性校验，不连续即整段回退全量重折叠，保证与
// reduce(getEvents()) 逐事件等价。这里直接调用真实生产方法对照全量折叠。
import assert from "node:assert/strict";
import test from "node:test";
import {
  EventReducer,
  InMemorySessionEventStore,
  SessionEventType,
  createSessionEvent,
  createSessionId,
  type SessionEventStorePort,
  type SessionId,
  type SessionProjection,
} from "@zcode/contracts";
import { rebuildProjection } from "../src/runtime/methods/message-persistence.js";

function createHost(sessionId: SessionId, eventStore: SessionEventStorePort) {
  return {
    sessionId,
    eventStore,
    eventReducer: new EventReducer(),
    cachedProjection: undefined as {
      projection: SessionProjection;
      foldedSequenceNumber: number;
      appendedCount: number;
    } | undefined,
  };
}

const rebuildBound = (host: unknown) =>
  (rebuildProjection as unknown as (this: unknown) => Promise<SessionProjection>).bind(host);

async function appendSequence(
  store: InMemorySessionEventStore,
  sessionId: SessionId,
  types: SessionEventType[],
): Promise<void> {
  for (const type of types) {
    await store.append(createSessionEvent(type, sessionId, {}));
  }
}

test("增量折叠多页推进后与全量 reduce 逐事件一致", async () => {
  const sessionId = createSessionId("sess_rebuild_incremental");
  const store = new InMemorySessionEventStore({ retention: "unbounded" });
  await appendSequence(store, sessionId, [
    SessionEventType.SessionCreated,
    SessionEventType.TurnStarted,
    SessionEventType.SessionModeChanged,
    SessionEventType.TurnComplete,
  ]);
  const host = createHost(sessionId, store);

  const first = await rebuildBound(host)();
  const firstFull = new EventReducer().reduce(await store.getEvents(sessionId));
  assert.deepEqual(first, firstFull);
  assert.equal(host.cachedProjection?.appendedCount, 4);

  // 追加 300 条跨多页（页大小 256）+ 短页收尾的连续事件，增量路径必须仍与
  // 全量折叠一致，且缓存消费位推进到数组长度。
  for (let index = 0; index < 300; index++) {
    await store.append(createSessionEvent(SessionEventType.SessionModeChanged, sessionId, {}));
  }
  const second = await rebuildBound(host)();
  const secondFull = new EventReducer().reduce(await store.getEvents(sessionId));
  assert.deepEqual(second, secondFull);
  assert.equal(host.cachedProjection?.appendedCount, 304);

  // 无新事件时重复调用返回缓存投影且游标不再变化。
  const third = await rebuildBound(host)();
  assert.deepEqual(third, secondFull);
  assert.equal(host.cachedProjection?.appendedCount, 304);
});

test("后追加低序/重复序号事件不再被 seq 过滤静默漏掉", async () => {
  const sessionId = createSessionId("sess_rebuild_lowseq");
  const store = new InMemorySessionEventStore({ retention: "unbounded" });
  await appendSequence(store, sessionId, [
    SessionEventType.SessionCreated,
    SessionEventType.TurnStarted,
    SessionEventType.TurnComplete,
  ]);
  const host = createHost(sessionId, store);
  const cached = await rebuildBound(host)();
  assert.equal(host.cachedProjection?.appendedCount, 3);

  // 预分配 seq=1 的后追加事件：旧 getEventsAfter(3) 会把它永久漏在增量之外。
  const late = createSessionEvent(SessionEventType.SessionModeChanged, sessionId, {});
  await store.append({ ...late, sequenceNumber: 1 });

  const rebuilt = await rebuildBound(host)();
  const full = new EventReducer().reduce(await store.getEvents(sessionId));
  assert.deepEqual(rebuilt, full);
  // 不连续触发整段回退全量重折叠并刷新缓存：消费位与折叠序号都按新事实落位。
  assert.equal(host.cachedProjection?.appendedCount, 4);
  assert.equal(host.cachedProjection?.foldedSequenceNumber, 1);
  assert.ok(rebuilt.updatedAt >= cached.updatedAt);
});

test("store 缺 eventsPage 能力时丢弃缓存回退全量重折叠", async () => {
  const sessionId = createSessionId("sess_rebuild_nopage");
  const store = new InMemorySessionEventStore({ retention: "unbounded" });
  await appendSequence(store, sessionId, [
    SessionEventType.SessionCreated,
    SessionEventType.SessionModeChanged,
  ]);
  const staleProjection = new EventReducer().reduce([]);
  const host = createHost(sessionId, {
    getEvents: async () => store.getEvents(sessionId),
    getEventsAfter: async () => [],
  } as unknown as SessionEventStorePort);
  host.cachedProjection = {
    projection: staleProjection,
    foldedSequenceNumber: 99,
    appendedCount: 99,
  };

  const rebuilt = await rebuildBound(host)();
  const full = new EventReducer().reduce(await store.getEvents(sessionId));
  assert.deepEqual(rebuilt, full);
  assert.equal(host.cachedProjection?.appendedCount, 2);
});
