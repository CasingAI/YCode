// 超大会话治理（清单 E3/E4/E5）：事件窄读能力与旧「全量读后过滤」逐条等价的差分预言机测试。
// 覆盖 eventsByType / eventsPage / latestEventOfTypes / findEventById 四个窄查能力，
// 用内存实现作参照：先全量读再在测试侧过滤/查找，与窄查输出逐条比对（id 与 sequenceNumber）。
import assert from "node:assert/strict";
import test from "node:test";
import { createSessionId } from "../src/interfaces/shared.js";
import {
  InMemorySessionEventStore,
  SessionEventType,
  createSessionEvent,
} from "../src/events/index.js";

async function buildStore() {
  const store = new InMemorySessionEventStore({ retention: "unbounded" });
  const sessionID = createSessionId("sess_narrow_read_test");
  const sequence: SessionEventType[] = [
    SessionEventType.SessionCreated,
    SessionEventType.TurnStarted,
    SessionEventType.CheckpointCreated,
    SessionEventType.ModelComplete,
    SessionEventType.TurnStarted,
    SessionEventType.SessionTitleUpdated,
    SessionEventType.ModelComplete,
    SessionEventType.RewindTriggered,
    SessionEventType.TurnStarted,
  ];
  const appended: Array<{ id: string; sequenceNumber: number; type: SessionEventType }> = [];
  for (const type of sequence) {
    const event = createSessionEvent(type, sessionID, {});
    const stored = await store.append(event);
    appended.push({ id: String(stored.id), sequenceNumber: stored.sequenceNumber, type });
  }
  return { store, sessionID, appended };
}

function idsOf(events: Array<{ id: unknown }>): string[] {
  return events.map((event) => String(event.id));
}

test("eventsByType 与全量过滤逐条一致", async () => {
  const { store, sessionID } = await buildStore();
  const all = await store.getEvents(sessionID);
  for (const types of [
    [SessionEventType.CheckpointCreated],
    [SessionEventType.ModelComplete],
    [SessionEventType.TurnStarted, SessionEventType.TargetChanged],
    [SessionEventType.SessionTitleUpdated],
  ] as const) {
    const viaNarrow = await store.eventsByType!({ sessionID, types });
    const viaFull = all.filter((event) => types.includes(event.type));
    assert.deepEqual(idsOf(viaNarrow), idsOf(viaFull), `types=${types.join(",")}`);
  }
});

test("eventsPage 分页拼接与全量一致（单类型与无类型）", async () => {
  const { store, sessionID } = await buildStore();
  const all = await store.getEvents(sessionID);

  // 按 TurnStarted 分页逐页拼接，应与全量过滤逐条一致。
  // 游标是已扫描匹配条数（append 口径），不是页尾 sequenceNumber。
  const paged: string[] = [];
  let scanned = 0;
  for (;;) {
    const page = await store.eventsPage!({
      sessionID,
      afterAppendedCount: scanned,
      types: [SessionEventType.TurnStarted],
      limit: 2,
    });
    if (page.length === 0) break;
    paged.push(...idsOf(page));
    scanned += page.length;
    if (page.length < 2) break;
  }
  assert.deepEqual(
    paged,
    idsOf(all.filter((event) => event.type === SessionEventType.TurnStarted)),
  );

  // 无类型过滤的单页：只返回前 limit 条且不越界。
  const firstPage = await store.eventsPage!({ sessionID, limit: 3 });
  assert.deepEqual(idsOf(firstPage), idsOf(all.slice(0, 3)));
});

test("latestEventOfTypes 返回自尾向前首个匹配，与 reverse().find 一致", async () => {
  const { store, sessionID } = await buildStore();
  const all = await store.getEvents(sessionID);
  const latest = await store.latestEventOfTypes!({
    sessionID,
    types: [SessionEventType.ModelComplete],
  });
  const expected = [...all]
    .reverse()
    .find((event) => event.type === SessionEventType.ModelComplete);
  assert.equal(String(latest?.id), String(expected?.id));

  const none = await store.latestEventOfTypes!({
    sessionID,
    types: [SessionEventType.TargetChanged],
  });
  assert.equal(none, null);
});

test("findEventById 命中与未命中与全量 find 一致", async () => {
  const { store, sessionID } = await buildStore();
  const all = await store.getEvents(sessionID);
  const target = all[4]!;
  const hit = await store.findEventById!({ sessionID, eventID: String(target.id) });
  assert.equal(String(hit?.id), String(target.id));

  const miss = await store.findEventById!({ sessionID, eventID: "evt_does_not_exist" });
  assert.equal(miss, null);
});

test("时间线活动分页语义：向后扫描保留最后一个匹配（旧 reverse().find 等价）", async () => {
  // 复刻 events.ts persistTimelineActivityForTurnComplete 的扫描逻辑：
  // 三条同轮 TurnStarted 分布在多页上时，全序最后一个匹配必须胜出，
  // 而不是首个含匹配页内的匹配。旧实现是整包 reverse().find。
  const { sessionID } = await buildStore();
  // 给同轮三条 TurnStarted 打上相同 turnId，取其 sequenceNumber 上界作「当前事件」。
  const turnId = "turn_timeline_test" as never;
  const seeded = new InMemorySessionEventStore({ retention: "unbounded" });
  // 直接构造三条 TurnStarted + 其后的 TurnComplete 事件序号语义：
  // 用 append 顺序产生 sequenceNumber，同轮匹配判定为 sequenceNumber < 目标序号。
  const ids: string[] = [];
  for (let index = 0; index < 3; index++) {
    const started = createSessionEvent(SessionEventType.TurnStarted, sessionID, {
      turnNumber: index + 1,
      input: "x",
    });
    // turnId 经 options 注入：createSessionEvent 支持 turnId 选项。
    const withTurn = { ...started, turnId };
    const stored = await seeded.append(withTurn);
    ids.push(String(stored.id));
    // 每条之间插入无关事件，拉开页边界（页大小 2）。
    const filler = createSessionEvent(SessionEventType.ModelComplete, sessionID, {});
    await seeded.append(filler);
  }
  // 目标 TurnComplete（仅取其 sequenceNumber 作上界判定）
  const completeEvent = createSessionEvent(SessionEventType.TurnComplete, sessionID, {});
  const storedComplete = await seeded.append(completeEvent);

  // 按 events.ts 的向后扫描逐页保留最后一个匹配。
  let startedId: string | undefined;
  let scannedCount = 0;
  for (;;) {
    const page = await seeded.eventsPage!({
      sessionID,
      afterAppendedCount: scannedCount,
      types: [SessionEventType.TurnStarted],
      limit: 2,
    });
    if (page.length === 0) break;
    scannedCount += page.length;
    for (const candidate of page) {
      if (candidate.sequenceNumber < storedComplete.sequenceNumber && candidate.turnId === turnId) {
        startedId = String(candidate.id);
      }
    }
    if (page.length < 2) break;
  }
  // 最后一个匹配（第三条）胜出，与旧 reverse().find 一致。
  assert.equal(startedId, ids.at(-1));
});

test("eventsPage 预分配序号乱序时按 append 序拼接不重不漏（seq 非全序）", async () => {
  // append 允许预分配 sequenceNumber（可低于水位、可重复）：数组序即 append 序，
  // 与 seq 升序无关。用页尾 seq 作游标会重扫高 seq 页尾之后的低 seq 事件并漏掉
  // 重复 seq 的尾条；计数游标必须与 eventsByType 的 append 序输出逐条一致。
  const store = new InMemorySessionEventStore({ retention: "unbounded" });
  const sessionID = createSessionId("sess_page_preassigned");
  const turnId = "turn_preassigned_page" as never;
  const plan: Array<{ type: SessionEventType; sequenceNumber?: number }> = [
    { type: SessionEventType.TurnStarted, sequenceNumber: 10 },
    { type: SessionEventType.ModelComplete },
    { type: SessionEventType.TurnStarted, sequenceNumber: 5 },
    { type: SessionEventType.TurnStarted },
    { type: SessionEventType.TurnStarted, sequenceNumber: 11 },
  ];
  const appendedIds: string[] = [];
  for (const item of plan) {
    const event = createSessionEvent(item.type, sessionID, {});
    const stamped =
      item.sequenceNumber !== undefined
        ? { ...event, turnId, sequenceNumber: item.sequenceNumber }
        : { ...event, turnId };
    const stored = await store.append(stamped);
    if (item.type === SessionEventType.TurnStarted) appendedIds.push(String(stored.id));
  }

  const paged: string[] = [];
  let scanned = 0;
  for (;;) {
    const page = await store.eventsPage!({
      sessionID,
      afterAppendedCount: scanned,
      types: [SessionEventType.TurnStarted],
      limit: 2,
    });
    if (page.length === 0) break;
    paged.push(...idsOf(page));
    scanned += page.length;
    if (page.length < 2) break;
  }
  assert.deepEqual(paged, appendedIds);
  assert.deepEqual(
    paged,
    idsOf(
      await store.eventsByType!({
        sessionID,
        types: [SessionEventType.TurnStarted],
      }),
    ),
  );

  // 时间线扫描等价：向后保留最后一个 append 序匹配（不是 seq 最大者）。
  assert.equal(paged.at(-1), appendedIds.at(-1));
});

test("eventsPage limit<=0 返回空页，afterAppendedCount 越界返回空页", async () => {
  const { store, sessionID } = await buildStore();
  assert.deepEqual(await store.eventsPage!({ sessionID, limit: 0 }), []);
  assert.deepEqual(await store.eventsPage!({ sessionID, limit: -1 }), []);
  assert.deepEqual(
    await store.eventsPage!({ sessionID, afterAppendedCount: 999, limit: 2 }),
    [],
  );
});

test("eventsPage 单类型分页在大量不匹配事件交错下与全量过滤一致", async () => {
  // typeIndex 切片跳页路径：每条匹配事件之间插入 3 条不匹配事件拉开数组距离，
  // 逐页拼接必须仍与 append 序全量过滤逐条一致。
  const store = new InMemorySessionEventStore({ retention: "unbounded" });
  const sessionID = createSessionId("sess_page_interleaved");
  const matchedIds: string[] = [];
  for (let index = 0; index < 12; index++) {
    const matched = await store.append(
      createSessionEvent(SessionEventType.TurnStarted, sessionID, {
        turnNumber: index + 1,
        input: "x",
      }),
    );
    matchedIds.push(String(matched.id));
    for (let filler = 0; filler < 3; filler++) {
      await store.append(createSessionEvent(SessionEventType.ModelComplete, sessionID, {}));
    }
  }

  const paged: string[] = [];
  let scanned = 0;
  for (;;) {
    const page = await store.eventsPage!({
      sessionID,
      afterAppendedCount: scanned,
      types: [SessionEventType.TurnStarted],
      limit: 5,
    });
    if (page.length === 0) break;
    paged.push(...idsOf(page));
    scanned += page.length;
    if (page.length < 5) break;
  }
  assert.deepEqual(paged, matchedIds);
});

test("瞬态淘汰同步裁剪类型索引：分页与窄查不再返回已淘汰事件", async () => {
  // turn 窗口策略：TurnComplete(A) 密封 turn A，TurnStarted(B) 触发淘汰 A 的瞬态事件。
  // 类型索引若不同步裁剪，eventsPage 单类型分页会读到已淘汰事件或错位游标。
  const store = new InMemorySessionEventStore({ retention: "turn-window" });
  const sessionID = createSessionId("sess_page_eviction");
  const turnA = "turn_evict_a" as never;
  const turnB = "turn_evict_b" as never;
  const modeChanged = await store.append({
    ...createSessionEvent(SessionEventType.SessionModeChanged, sessionID, {}),
    turnId: turnA,
  });
  const streamingA = await store.append({
    ...createSessionEvent(SessionEventType.ModelStreaming, sessionID, {}),
    turnId: turnA,
  });
  await store.append({
    ...createSessionEvent(SessionEventType.TurnStarted, sessionID, { turnNumber: 1, input: "a" }),
    turnId: turnA,
  });
  await store.append({
    ...createSessionEvent(SessionEventType.TurnComplete, sessionID, {
      response: "a",
      tokenCount: 0,
      toolCallCount: 0,
      duration: 1,
      resultType: "success",
    }),
    turnId: turnA,
  });
  await store.append({
    ...createSessionEvent(SessionEventType.TurnStarted, sessionID, { turnNumber: 2, input: "b" }),
    turnId: turnB,
  });
  const streamingB = await store.append({
    ...createSessionEvent(SessionEventType.ModelStreaming, sessionID, {}),
    turnId: turnB,
  });

  // turn A 的瞬态事件已被淘汰；非瞬态与 turn B 事件保留。
  const all = await store.getEvents(sessionID);
  assert.equal(
    all.some((event) => String(event.id) === String(streamingA.id)),
    false,
    "turn A 的 ModelStreaming 应被淘汰",
  );
  assert.ok(all.some((event) => String(event.id) === String(modeChanged.id)));

  const pagedStreaming: string[] = [];
  let scanned = 0;
  for (;;) {
    const page = await store.eventsPage!({
      sessionID,
      afterAppendedCount: scanned,
      types: [SessionEventType.ModelStreaming],
      limit: 2,
    });
    if (page.length === 0) break;
    pagedStreaming.push(...idsOf(page));
    scanned += page.length;
    if (page.length < 2) break;
  }
  assert.deepEqual(pagedStreaming, [String(streamingB.id)]);
  assert.deepEqual(
    idsOf(await store.eventsByType!({ sessionID, types: [SessionEventType.ModelStreaming] })),
    [String(streamingB.id)],
  );
  const modePage = await store.eventsPage!({
    sessionID,
    afterAppendedCount: 0,
    types: [SessionEventType.SessionModeChanged],
    limit: 4,
  });
  assert.deepEqual(idsOf(modePage), [String(modeChanged.id)]);
});
