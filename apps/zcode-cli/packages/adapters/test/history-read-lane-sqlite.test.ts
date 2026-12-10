import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { HISTORY_READ_LANE_WORKER_BUNDLE_NAME } from "../src/storage/session-store/history-read-lane-worker-url.js";
import {
  createMessageId,
  createPartId,
  createProjectId,
  createSessionId,
  type CreateSessionInput,
  type IsolatedHistoryJob,
  type SessionId,
  type UserMessageInfo,
} from "@zcode/contracts";
import { createSqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";
import { createHistoryReadLane } from "../src/storage/session-store/history-read-lane.js";

const NOW = Date.now();

async function withFileStore(
  run: (store: ReturnType<typeof createSqliteSessionStore>, dbPath: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "zcode-history-lane-"));
  const dbPath = join(dir, "session.db");
  const store = createSqliteSessionStore({ dbPath });
  try {
    await run(store, dbPath);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function sessionInput(id: SessionId, title: string): CreateSessionInput {
  return {
    id,
    projectID: createProjectId(),
    taskType: "interactive",
    slug: id,
    directory: "/workspace/demo",
    title,
    version: "0.0.0-test",
    time: { created: NOW, updated: NOW },
  };
}

async function seedTurn(
  store: ReturnType<typeof createSqliteSessionStore>,
  sessionID: SessionId,
  text: string,
): Promise<void> {
  const messageID = createMessageId();
  await store.saveMessage({
    id: messageID,
    sessionID,
    role: "user",
    time: { created: NOW },
    agent: "test",
    semantics: {
      origin: "real_user",
      kind: "user_prompt",
      uiVisibility: "visible",
      providerVisibility: "visible",
      transcriptVisibility: "visible",
    },
  } as UserMessageInfo);
  await store.savePart({
    id: createPartId(),
    sessionID,
    messageID,
    type: "text",
    text,
  });
}

test("SqliteSessionStore 旁路：Search 命中与 Read 段号一致，List 带消息数", async () => {
  await withFileStore(async (store) => {
    const sessionId = createSessionId("hist_main");
    await store.createSession(sessionInput(sessionId, "主会话"));
    await seedTurn(store, sessionId, "讨论 root cause 与修复方案");

    const search = await store.runIsolatedHistoryJob({
      kind: "search",
      input: { query: "root cause" },
    });
    assert.equal(search.kind, "search");
    assert.equal(search.output.status, "success");
    assert.equal(search.output.hits.length, 1);
    assert.equal(search.output.hits[0]?.sessionId, sessionId);
    assert.equal(search.output.hits[0]?.segment, 1);

    const read = await store.runIsolatedHistoryJob({
      kind: "read",
      input: { sessionId, fromSegment: 1 },
      currentSessionId: sessionId,
    });
    assert.equal(read.kind, "read");
    assert.equal(read.output.status, "success");
    assert.ok(read.output.content.includes("root cause"));

    const list = await store.runIsolatedHistoryJob({ kind: "list", input: { days: 7 } });
    assert.equal(list.kind, "list");
    assert.equal(list.output.sessions.length, 1);
    assert.equal(list.output.sessions[0]?.messageCount, 1);
  });
});

test("SqliteSessionStore 旁路：三次并行 Search 实际串行", async () => {
  await withFileStore(async (store, dbPath) => {
    const sessionId = createSessionId("hist_parallel");
    await store.createSession(sessionInput(sessionId, "并行"));
    await seedTurn(store, sessionId, "root cause");
    const lane = createHistoryReadLane({ dbPath });
    const job: IsolatedHistoryJob = { kind: "search", input: { query: "root cause" } };
    try {
      const results = await Promise.all([lane.enqueue(job), lane.enqueue(job), lane.enqueue(job)]);
      assert.equal(lane.stats.maxObservedActive, 1);
      assert.ok(results.every((result) => result.kind === "search" && result.output.hits.length === 1));
    } finally {
      lane.dispose();
    }
  });
});

test("SqliteSessionStore 旁路：Search 期间主连接仍能读写", async () => {
  await withFileStore(async (store) => {
    const sessionId = createSessionId("hist_live");
    await store.createSession(sessionInput(sessionId, "主连接"));
    for (let i = 0; i < 20; i++) {
      await seedTurn(store, sessionId, `root cause 样本 ${i} ${"x".repeat(200)}`);
    }
    const search = store.runIsolatedHistoryJob({
      kind: "search",
      input: { query: "root cause" },
    });
    const started = Date.now();
    const existing = await store.getSession(sessionId);
    const readMs = Date.now() - started;
    assert.ok(existing, "主连接读会话必须立刻返回");
    assert.ok(readMs < 500, `主连接 getSession 被旁路堵住了（${readMs}ms）`);
    await seedTurn(store, sessionId, "主连接写入仍可用");
    const result = await search;
    assert.equal(result.kind, "search");
    assert.equal(result.output.status, "success");
  });
});

test("SqliteSessionStore 旁路：abort 后 worker 退出且后续作业仍可用", async () => {
  await withFileStore(async (store) => {
    const sessionId = createSessionId("hist_abort");
    await store.createSession(sessionInput(sessionId, "取消"));
    await seedTurn(store, sessionId, "root cause");
    const controller = new AbortController();
    const pending = store.runIsolatedHistoryJob(
      { kind: "search", input: { query: "root cause" } },
      { signal: controller.signal },
    );
    controller.abort();
    await assert.rejects(
      pending,
      (error: unknown) => error instanceof Error && error.name === "AbortError",
    );
    const list = await store.runIsolatedHistoryJob({ kind: "list", input: {} });
    assert.equal(list.kind, "list");
    assert.equal(list.output.status, "success");
  });
});

test("SqliteSessionStore 旁路：只读打开不增加 schema_migrations", async () => {
  await withFileStore(async (store) => {
    const before = store.debugCounts();
    const sessionId = createSessionId("hist_migrate");
    await store.createSession(sessionInput(sessionId, "迁移"));
    await seedTurn(store, sessionId, "hello");
    await store.runIsolatedHistoryJob({ kind: "list", input: {} });
    const after = store.debugCounts();
    assert.equal(after.schemaMigrations, before.schemaMigrations);
  });
});

test("CJS 单文件工作线程能跑 List（桌面 zcode.cjs sibling）", async () => {
  const workerPath = join(
    dirname(fileURLToPath(import.meta.url)),
    "../../cli/dist",
    HISTORY_READ_LANE_WORKER_BUNDLE_NAME,
  );
  assert.equal(existsSync(workerPath), true, `missing bundled worker: ${workerPath}`);
  await withFileStore(async (store, dbPath) => {
    const sessionId = createSessionId("hist_cjs");
    await store.createSession(sessionInput(sessionId, "CJS 工作线程"));
    await seedTurn(store, sessionId, "cjs worker list");
    const lane = createHistoryReadLane({
      dbPath,
      workerUrl: pathToFileURL(workerPath),
    });
    try {
      const result = await lane.enqueue({ kind: "list", input: { days: 7 } });
      assert.equal(result.kind, "list");
      assert.equal(result.output.status, "success");
      assert.equal(result.output.sessions.length, 1);
    } finally {
      lane.dispose();
    }
  });
});

test("SqliteSessionStore：内存库不走旁路但仍能查询", async () => {
  const store = createSqliteSessionStore({ dbPath: ":memory:" });
  try {
    const sessionId = createSessionId("hist_mem");
    await store.createSession(sessionInput(sessionId, "内存"));
    await seedTurn(store, sessionId, "root cause 内存");
    const search = await store.runIsolatedHistoryJob({
      kind: "search",
      input: { query: "root cause" },
    });
    assert.equal(search.kind, "search");
    assert.equal(search.output.hits.length, 1);
  } finally {
    store.close();
  }
});

test("SqliteSessionStore 旁路：Search 走文本片段下推，推理片段不参与命中与段号", async () => {
  await withFileStore(async (store) => {
    const sessionId = createSessionId("hist_pushdown");
    await store.createSession(sessionInput(sessionId, "下推"));
    // 段1：user 文本；段2：assistant（推理片段在前 + 文本在后，推理也含关键词）
    const userMessageID = createMessageId();
    await store.saveMessage({
      id: userMessageID,
      sessionID: sessionId,
      role: "user",
      time: { created: NOW },
      agent: "test",
      semantics: {
        origin: "real_user",
        kind: "user_prompt",
        uiVisibility: "visible",
        providerVisibility: "visible",
        transcriptVisibility: "visible",
      },
    } as UserMessageInfo);
    await store.savePart({
      id: createPartId(),
      sessionID: sessionId,
      messageID: userMessageID,
      type: "text",
      text: "用户提问 root cause",
    });
    const assistantMessageID = createMessageId();
    await store.saveMessage({
      id: assistantMessageID,
      sessionID: sessionId,
      role: "assistant",
      time: { created: NOW + 1 },
      agent: "test",
    });
    await store.savePart({
      id: createPartId(),
      sessionID: sessionId,
      messageID: assistantMessageID,
      type: "reasoning",
      text: "推理草稿里也提到 root cause，但下推路径不读推理片段",
    });
    await store.savePart({
      id: createPartId(),
      sessionID: sessionId,
      messageID: assistantMessageID,
      type: "text",
      text: "结论 root cause 已修复",
    });
    // 纯推理会话：在候选集里，但片段不出库 → 不得命中
    const reasoningSessionId = createSessionId("hist_reasoning_only");
    await store.createSession(sessionInput(reasoningSessionId, "纯推理"));
    const reasoningMessageID = createMessageId();
    await store.saveMessage({
      id: reasoningMessageID,
      sessionID: reasoningSessionId,
      role: "assistant",
      time: { created: NOW },
      agent: "test",
    });
    await store.savePart({
      id: createPartId(),
      sessionID: reasoningSessionId,
      messageID: reasoningMessageID,
      type: "reasoning",
      text: "只有推理提到 root cause",
    });

    const search = await store.runIsolatedHistoryJob({
      kind: "search",
      input: { query: "root cause" },
    });
    assert.equal(search.kind, "search");
    assert.equal(search.output.status, "success");
    assert.deepEqual(
      search.output.hits.map((hit) => [hit.sessionId, hit.segment]),
      [
        [sessionId, 1],
        [sessionId, 2],
      ],
    );
    assert.ok(
      !search.output.hits.some((hit) => hit.sessionId === reasoningSessionId),
      "推理片段不出库：纯推理会话不得命中",
    );
  });
});

test("SqliteSessionStore 直连：listSessions/historyTextMessages 经旁路与直读等价", async () => {
  await withFileStore(async (store) => {
    const firstId = createSessionId("hist_direct_first");
    const secondId = createSessionId("hist_direct_second");
    await store.createSession(sessionInput(firstId, "直连一号"));
    await store.createSession(sessionInput(secondId, "直连二号"));
    await seedTurn(store, firstId, "直连旁路正文一");
    await seedTurn(store, secondId, "直连旁路正文二");

    // 直连 listSessions 内部走只读旁路作业，结果必须与显式旁路作业完全一致。
    const directList = await store.listSessions({ directory: "/workspace/demo" });
    const bypassList = await store.runIsolatedHistoryJob({
      kind: "listSessions",
      input: { directory: "/workspace/demo" },
    });
    assert.equal(bypassList.kind, "listSessions");
    assert.deepEqual(
      directList.map((session) => session.id).sort(),
      [firstId, secondId].sort(),
    );
    assert.deepEqual(directList, bypassList.output);

    // 时间窗与上限参数透传到旁路后语义不变：窗外为空、上限生效。
    assert.deepEqual(await store.listSessions({ updatedSince: NOW + 60_000 }), []);
    assert.equal((await store.listSessions({ limit: 1 })).length, 1);
    assert.equal(
      (await store.listSessions({ directory: "/workspace/demo", includeArchived: true })).length,
      2,
    );

    // 直连 historyTextMessages 按会话分组返回种子正文，未知会话静默缺席。
    const texts = await store.historyTextMessages({
      sessionIDs: [firstId, secondId, createSessionId("hist_direct_missing")],
    });
    const textOf = (sessionID: SessionId): string =>
      (texts[sessionID] ?? [])
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "text")
        .map((part) => (part as { text?: string }).text ?? "")
        .join("");
    assert.equal(textOf(firstId), "直连旁路正文一");
    assert.equal(textOf(secondId), "直连旁路正文二");
    assert.equal(texts[createSessionId("hist_direct_missing")], undefined);
  });
});

test("SqliteSessionStore 直连：内存库回落主连接仍可用", async () => {
  const store = createSqliteSessionStore({ dbPath: ":memory:" });
  try {
    const sessionId = createSessionId("hist_direct_mem");
    await store.createSession(sessionInput(sessionId, "直连内存"));
    await seedTurn(store, sessionId, "内存回落正文");
    const listed = await store.listSessions({});
    assert.deepEqual(
      listed.map((session) => session.id),
      [sessionId],
    );
    const texts = await store.historyTextMessages({ sessionIDs: [sessionId] });
    assert.ok(
      (texts[sessionId] ?? []).some((message) =>
        message.parts.some(
          (part) => part.type === "text" && (part as { text?: string }).text === "内存回落正文",
        ),
      ),
      "内存库 historyTextMessages 必须走主连接回落并返回正文",
    );
  } finally {
    store.close();
  }
});
