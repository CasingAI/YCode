import assert from "node:assert/strict";
import { createHistoryReadLane } from "../../src/storage/session-store/history-read-lane.ts";

// 独立进程没有测试框架或定时器保活，只有旁路线程能让本次查询跑完。
const lane = createHistoryReadLane({ dbPath: process.argv[2] });
try {
  const result = await lane.enqueue({ kind: "listSessions", input: {} });
  assert.equal(result.kind, "listSessions");
  assert.ok(result.output.some((session) => session.id === process.argv[3]));
} finally {
  lane.dispose();
}
