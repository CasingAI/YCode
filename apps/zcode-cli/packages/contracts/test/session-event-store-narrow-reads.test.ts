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
  const paged: string[] = [];
  let after = 0;
  for (;;) {
    const page = await store.eventsPage!({
      sessionID,
      afterSequenceNumber: after,
      types: [SessionEventType.TurnStarted],
      limit: 2,
    });
    if (page.length === 0) break;
    paged.push(...idsOf(page));
    if (page.length < 2) break;
    after = page.at(-1)!.sequenceNumber;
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
  let afterSequenceNumber = 0;
  for (;;) {
    const page = await seeded.eventsPage!({
      sessionID,
      afterSequenceNumber,
      types: [SessionEventType.TurnStarted],
      limit: 2,
    });
    if (page.length === 0) break;
    for (const candidate of page) {
      if (candidate.sequenceNumber < storedComplete.sequenceNumber && candidate.turnId === turnId) {
        startedId = String(candidate.id);
      }
    }
    if (page.length < 2) break;
    afterSequenceNumber = page.at(-1)!.sequenceNumber;
  }
  // 最后一个匹配（第三条）胜出，与旧 reverse().find 一致。
  assert.equal(startedId, ids.at(-1));
});
