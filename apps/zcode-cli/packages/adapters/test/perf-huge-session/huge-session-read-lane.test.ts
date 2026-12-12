import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createHistoryReadLane } from "../../src/storage/session-store/history-read-lane.js";
import { createSqliteSessionStore } from "../../src/storage/session-store/sqlite-session-store.js";
import { messagesPage, orderedMessageIds, sessionIndexFacts } from "../../src/storage/session-store/repositories/messages.js";
import { buildHugeSessionFixture, MiB } from "./huge-session-fixture.js";

test("独立进程只有待处理的历史作业时也能收到结果", async (t) => {
  const fixture = await buildHugeSessionFixture({ targetMiB: 10 });
  t.after(fixture.cleanup);
  const probe = fileURLToPath(new URL("./lane-probe.mjs", import.meta.url));
  await promisify(execFile)(process.execPath, ["--import", "tsx", probe, fixture.dbPath, fixture.sessionID]);
});

test("工作线程静默退出时作业失败并释放队列", async (t) => {
  const lane = createHistoryReadLane({ dbPath: ":memory:", workerUrl: new URL("data:text/javascript,void%200") });
  t.after(() => lane.dispose());
  await Promise.all([1, 2].map(() => assert.rejects(
    lane.enqueue({ kind: "listSessions", input: {} }), /exited.*code 0/,
  )));
  assert.equal(lane.stats.active, 0);
});

test("同档历史的正文和末轮位置可复现", async (t) => {
  const a = await buildHugeSessionFixture({ targetMiB: 10 });
  t.after(a.cleanup);
  const b = await buildHugeSessionFixture({ targetMiB: 10 });
  t.after(b.cleanup);
  assert.equal(a.contentDigest, b.contentDigest);
  assert.equal(a.payloadBytes, b.payloadBytes);
  assert.equal(a.tailUserMessageID, b.tailUserMessageID);
});

const targetMiB = Number(process.env.ZCODE_HUGE_PROFILE ?? 10);
test(`${targetMiB} MiB：按 JSON 字节验收，尾窗只返回目标消息，搜索命中末轮`, async (t) => {
  const fixture = await buildHugeSessionFixture({ targetMiB });
  const { sessionID, dbPath, tailNeedle, tailUserMessageID } = fixture;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const store = createSqliteSessionStore({ dbPath });
  t.after(async () => {
    store.close();
    db.close();
    await fixture.cleanup();
  });
  const bytes = db.prepare(`select
    (select sum(length(cast(data as blob))) from message where session_id = ?) +
    (select sum(length(cast(data as blob))) from part where session_id = ?) as total`).get(sessionID, sessionID);
  assert.equal(bytes?.total, fixture.payloadBytes);
  assert.ok(fixture.payloadBytes >= targetMiB * MiB);
  const ids = await orderedMessageIds(db, { sessionID });
  assert.equal(ids.length, fixture.messageCount);
  assert.equal(ids.at(-2), tailUserMessageID);
  const tail = await messagesPage(db, { sessionID, limit: 10, tail: true });
  assert.deepEqual(tail.map(({ info }) => info.id), ids.slice(-10));
  assert.equal(tail.at(-1)?.info.role, "assistant");
  assert.ok(tail.at(-2)?.parts.some(part => part.type === "text" && part.text.includes(tailNeedle)));
  const facts = await sessionIndexFacts(db, { sessionID });
  assert.ok(facts.hasUserVisibleContent);
  assert.ok(facts.searchableText.length > 0 && facts.searchableText.length <= 200_000);
  const order: string[] = [];
  const pending = store.runIsolatedHistoryJob({ kind: "search", input: { sessionId: sessionID, query: tailNeedle } })
    .then(result => { order.push("scan"); return result; });
  await store.setSessionTimelineActivityAt({ sessionID: fixture.otherSessionID, timelineActivityAt: 1_800_000_000_000 });
  const other = await store.getSession(fixture.otherSessionID);
  assert.equal(other?.id, fixture.otherSessionID);
  order.push("read-write");
  const result = await pending;
  assert.deepEqual(order, ["read-write", "scan"]);
  assert.equal(result.kind, "search");
  assert.equal(result.output.status, "success");
  assert.deepEqual(result.output.hits.map(hit => hit.segment), [ids.length - 1, ids.length]);
});
