// 从仓库根目录运行：node --import tsx apps/zcode-cli/packages/adapters/test/perf-huge-session/huge-session-read-lane.bench.mjs --profile 120 --rounds 7
import assert from "node:assert/strict";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import { parseArgs } from "node:util";
import { createSqliteSessionStore } from "../../src/storage/session-store/sqlite-session-store.ts";
import { buildHugeSessionFixture, MiB } from "./huge-session-fixture.ts";

const { values } = parseArgs({ options: {
  profile: { type: "string", default: "120" },
  rounds: { type: "string", default: "7" },
} });
const rounds = Number(values.rounds);
assert.ok(Number.isSafeInteger(rounds) && rounds > 0);
const fixture = await buildHugeSessionFixture({ targetMiB: Number(values.profile) });
const { dbPath, sessionID, otherSessionID, tailNeedle } = fixture;
const samples = { idle: [], loaded: [], search: [] };
const delay = monitorEventLoopDelay({ resolution: 10 });
let rss = 0;
let heap = 0;
function sampleMemory() {
  const current = process.memoryUsage();
  rss = Math.max(rss, current.rss);
  heap = Math.max(heap, current.heapUsed);
}
function record(key, ms, value) {
  samples[key].push({ ms, bytes: Buffer.byteLength(JSON.stringify(value)) });
}
function summarize(entries) {
  const sorted = entries.map(entry => entry.ms).sort((a, b) => a - b);
  const percentile = p => sorted[Math.ceil(sorted.length * p) - 1];
  return { n: sorted.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95),
    maxJsonBytes: Math.max(...entries.map(entry => entry.bytes)) };
}

async function measure(store, loaded, warmup = false) {
  const started = performance.now();
  const scan = loaded ? store.runIsolatedHistoryJob({
    kind: "search", input: { sessionId: sessionID, query: tailNeedle },
  }) : undefined;
  // 不用定时器维持被测查询的生命周期。两组都在下一次事件循环读取同一个旁观会话。
  await setImmediate();
  const before = performance.now();
  const result = await store.getSession(otherSessionID);
  const elapsed = performance.now() - before;
  assert.equal(result?.id, otherSessionID);
  if (!warmup) record(loaded ? "loaded" : "idle", elapsed, result);
  if (!scan) return;
  const response = await scan;
  const scanMs = performance.now() - started;
  assert.equal(response.output.status, "success");
  assert.deepEqual(response.output.hits.map(hit => hit.segment), [fixture.messageCount - 1, fixture.messageCount]);
  if (!warmup) record("search", scanMs, response.output);
}

try {
  const store = createSqliteSessionStore({ dbPath });
  try {
    await measure(store, false, true);
    await measure(store, true, true);
    delay.enable();
    const sampler = setInterval(sampleMemory, 10);
    sampler.unref();
    try {
      for (let round = 0; round < rounds; round++) {
        await measure(store, round % 2 === 0);
        await measure(store, round % 2 !== 0);
        sampleMemory();
      }
    } finally {
      clearInterval(sampler);
      delay.disable();
    }
    console.log(JSON.stringify({ node: process.version, profileMiB: Number(values.profile),
      payloadBytes: fixture.payloadBytes, fileBytes: fixture.fileBytes, sha256: fixture.contentDigest,
      messages: fixture.messageCount, parts: fixture.partCount,
      idleGetSession: summarize(samples.idle), loadedGetSession: summarize(samples.loaded),
      isolatedTextSearch: summarize(samples.search), mainLoopMaxIntervalMs: delay.max / 1e6,
      sampledProcessRssMiB: rss / MiB, sampledMainHeapMiB: heap / MiB,
    }));
  } finally {
    store.close();
  }
} finally {
  await fixture.cleanup();
}
