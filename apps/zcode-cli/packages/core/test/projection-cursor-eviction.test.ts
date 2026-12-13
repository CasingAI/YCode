import assert from "node:assert/strict";
import test from "node:test";
import {
  EventReducer,
  InMemorySessionEventStore,
  SessionEventType,
  type SessionEvent,
} from "@zcode/contracts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import { rebuildProjection } from "../src/runtime/methods/message-persistence.js";

/**
 * 复现队列「立即」发送误报 already reserved 的根因（docs/specs/queue-item-command-admission.md）：
 * turn-window 保留策略在下一 turn 启动时淘汰上一 sealed turn 的瞬态事件，内存 append
 * 数组缩短，而增量折叠游标 cached.appendedCount 按淘汰前总数计数 → 游标越界 →
 * eventsPage 返回空页，空页被当作「无新事件」→ 陈旧缓存被信任 → 淘汰后追加的
 * TurnSteerQueued（排队输入）永不进入投影 → reserve 查不到 targetTurnId 返回 false。
 */
const SESSION_ID = "sess_projection_cursor";

let seqCounter = 0;
function ev(type: SessionEvent["type"], payload: unknown, turnId?: string): SessionEvent {
  seqCounter += 1;
  return {
    id: `evt_${seqCounter}`,
    sessionId: SESSION_ID,
    ...(turnId ? { turnId } : {}),
    type,
    timestamp: new Date(1_700_000_000_000 + seqCounter * 1_000),
    traceId: "trace_projection_cursor",
    sequenceNumber: 0,
    payload,
  };
}

function queuedEvent(pendingInputId: string, targetTurnId: string): SessionEvent {
  return ev(
    SessionEventType.TurnSteerQueued,
    {
      pendingInputId,
      input: "带图消息",
      inputPreview: "带图消息",
      inputSize: 4,
      targetTurnId,
      queueLength: 1,
    },
    targetTurnId,
  );
}

interface ProjectionCacheFixture {
  sessionId: string;
  eventStore: InMemorySessionEventStore;
  eventReducer: EventReducer;
  cachedProjection?: {
    projection: ReturnType<EventReducer["reduce"]>;
    foldedSequenceNumber: number;
    appendedCount: number;
    evictedTotal?: number;
  };
}

function createFixture() {
  const fixture = {
    sessionId: SESSION_ID,
    eventStore: new InMemorySessionEventStore(),
    eventReducer: new EventReducer(),
    cachedProjection: undefined,
  } as unknown as AgentRuntimeInternal & ProjectionCacheFixture;
  return fixture;
}

/** turn_1 完整生命周期：3 条瞬态流事件会在 turn_2 启动时被 turn-window 策略淘汰。 */
async function appendSealedTurn(store: InMemorySessionEventStore): Promise<void> {
  await store.append(ev(SessionEventType.TurnStarted, {}, "turn_1"));
  for (let i = 0; i < 3; i++) {
    await store.append(
      ev(SessionEventType.ModelStreaming, { delta: `chunk-${i}` }, "turn_1"),
    );
  }
  await store.append(ev(SessionEventType.TurnComplete, { tokenCount: 1 }, "turn_1"));
}

test("淘汰缩短 append 数组后游标越界，不得信任陈旧缓存（排队项不丢）", async () => {
  const fixture = createFixture();
  const store = fixture.eventStore;
  await appendSealedTurn(store);

  // 基线折叠：缓存游标 = 淘汰前驻留总数 5。
  await rebuildProjection.call(fixture);
  assert.equal(fixture.cachedProjection?.appendedCount, 5);

  // 压缩期间入队场景：turn_2 启动淘汰 turn_1 的 3 条瞬态事件，随后排队输入 B 追加。
  await store.append(ev(SessionEventType.TurnStarted, {}, "turn_2"));
  const factsAfterEvict = await store.appendPositionFacts({ sessionID: SESSION_ID });
  assert.equal(factsAfterEvict.residentCount, 3);
  assert.equal(factsAfterEvict.evictedTotal, 3);
  await store.append(queuedEvent("queue_b", "turn_2"));
  assert.equal(
    (await store.appendPositionFacts({ sessionID: SESSION_ID })).residentCount,
    4,
  );

  // 游标 5 已越界（live=4）：修复前空页被当作「无新事件」，陈旧缓存被信任，B 永久丢失，
  // 且失败的 reserve 不产生新事件，陈旧永不收敛。
  const projection = await rebuildProjection.call(fixture);
  assert.equal(
    projection.pendingSteerInputs.some((item) => item.pendingInputId === "queue_b"),
    true,
    "淘汰后追加的排队项必须出现在投影中（游标越界时须回退全量重折叠）",
  );
  assert.equal(fixture.cachedProjection?.appendedCount, 4);
});

test("淘汰后追加事件数超过淘汰数时，既有序号缺口路径回退全量重折叠", async () => {
  const fixture = createFixture();
  const store = fixture.eventStore;
  await appendSealedTurn(store);

  await rebuildProjection.call(fixture);
  assert.equal(fixture.cachedProjection?.appendedCount, 5);

  // 淘汰 3 条后追加 4 条（live 6 > 游标 5）：游标位读到的是第 4 条新事件，
  // 其 seq 与期望不符 → 既有缺口检测触发全量重折叠，B 应在投影中。
  await store.append(ev(SessionEventType.TurnStarted, {}, "turn_2"));
  await store.append(queuedEvent("queue_b", "turn_2"));
  await store.append(ev(SessionEventType.ModelStreaming, { delta: "x" }, "turn_2"));
  await store.append(ev(SessionEventType.TurnComplete, { tokenCount: 1 }, "turn_2"));
  assert.equal(
    (await store.appendPositionFacts({ sessionID: SESSION_ID })).residentCount,
    6,
  );

  const projection = await rebuildProjection.call(fixture);
  assert.equal(
    projection.pendingSteerInputs.some((item) => item.pendingInputId === "queue_b"),
    true,
  );
  assert.equal(fixture.cachedProjection?.appendedCount, 6);
});

test("等长替换（淘汰数 == 追加数）时驻留数恢复游标值，仍不得信任陈旧缓存", async () => {
  const fixture = createFixture();
  const store = fixture.eventStore;
  await appendSealedTurn(store);

  // 基线折叠：游标 = 5，此时累计淘汰数 = 0。
  await rebuildProjection.call(fixture);
  assert.equal(fixture.cachedProjection?.appendedCount, 5);

  // 压缩期间入队的等长变体：turn_2 启动淘汰 turn_1 的 3 条瞬态事件（驻留 3），
  // 随后追加 3 条——排队项 B 加一条瞬态流事件——驻留数回到 5，恰好等于游标。
  // 仅按「live < 游标」钳点无法识别这种等长替换：eventsPage 从游标 5 起返回
  // 空页，空页被当作「无新事件」，陈旧缓存被信任，B 永久丢失且陈旧永不收敛。
  await store.append(ev(SessionEventType.TurnStarted, {}, "turn_2"));
  await store.append(queuedEvent("queue_b", "turn_2"));
  await store.append(ev(SessionEventType.ModelStreaming, { delta: "x" }, "turn_2"));
  // 驻留数 5 恰好恢复游标值：等长替换成立，旧钳点（live < 游标）识别不了。
  assert.equal(
    (await store.appendPositionFacts({ sessionID: SESSION_ID })).residentCount,
    5,
  );
  assert.equal(
    (await store.appendPositionFacts({ sessionID: SESSION_ID })).evictedTotal,
    3,
  );

  const projection = await rebuildProjection.call(fixture);
  assert.equal(
    projection.pendingSteerInputs.some((item) => item.pendingInputId === "queue_b"),
    true,
    "等长替换后必须重折叠：驻留数回到游标值不代表没有淘汰发生",
  );
  assert.equal(fixture.cachedProjection?.appendedCount, 5);
  assert.equal(fixture.cachedProjection?.evictedTotal, 3);
});
