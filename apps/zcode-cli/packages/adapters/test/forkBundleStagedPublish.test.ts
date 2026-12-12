// 大前缀复制的发布边界验收（docs/specs/subagent-fork-isolation.md「大前缀复制与发布边界」）。
// 覆盖：释放写锁后副本不可见且普通写可提交、故障清理、并发同命令拒绝、
// 过期作业接管、父会话压缩追加不阻塞、源正文变化时副本冻结。
// 独立连接直接对同一 DB 文件断言，证明可见性边界与写锁释放是存储层事实。
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMessageId,
  createPartId,
  createProjectId,
  type CreateSessionInput,
  type ForkCommitBundle,
  type MessageId,
  type MessageWithParts,
  type PartId,
  type SessionId,
} from "@zcode/contracts";
import { createSqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";
import type {
  ForkCopyBatchEvent,
  SqliteSessionStoreOptions,
} from "../src/storage/session-store/options.js";

const PARENT_ID = "sess_forkstage_parent";
const CHILD_ID = "sess_forkstage_child";
const NOW = 1_700_000_000_000;

type Store = ReturnType<typeof createSqliteSessionStore>;

async function withStore(
  run: (store: Store, dbPath: string) => Promise<void>,
  options: SqliteSessionStoreOptions = {},
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "zcode-fork-staged-publish-"));
  const dbPath = join(dir, "session.db");
  const store = createSqliteSessionStore({ dbPath, ...options });
  try {
    await run(store, dbPath);
  } finally {
    store.close?.();
    await rm(dir, { recursive: true, force: true });
  }
}

/** 门控版：onForkCopyBatch 回调能直接拿到 store 与 dbPath，便于批间暂停后断言。 */
async function withGatedStore(
  gate: (store: Store, dbPath: string, event: ForkCopyBatchEvent) => void | Promise<void>,
  run: (store: Store, dbPath: string) => Promise<void>,
  options: SqliteSessionStoreOptions = {},
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "zcode-fork-staged-publish-"));
  const dbPath = join(dir, "session.db");
  const store = createSqliteSessionStore({
    dbPath,
    ...options,
    onForkCopyBatch: (event) => gate(store, dbPath, event),
  });
  try {
    await run(store, dbPath);
  } finally {
    store.close?.();
    await rm(dir, { recursive: true, force: true });
  }
}

function sessionInput(id: string, overrides: Partial<CreateSessionInput> = {}): CreateSessionInput {
  return {
    id,
    projectID: createProjectId(),
    taskType: "interactive",
    slug: "fork-stage",
    directory: "/workspace/demo",
    path: "/workspace/demo",
    title: id,
    version: "0.0.0-test",
    ...overrides,
  };
}

function userMessage(id: string, text: string): MessageWithParts {
  return {
    info: {
      id,
      sessionID: CHILD_ID,
      role: "user",
      time: { created: NOW },
      agent: "build",
    },
    parts: [
      {
        id: `part_${id}` as PartId,
        sessionID: CHILD_ID,
        messageID: id as MessageId,
        type: "text",
        text,
      },
    ],
  } as unknown as MessageWithParts;
}

function forkBundle(sourceCommandId = "cmd_forkstage_1"): ForkCommitBundle {
  return {
    child: sessionInput(CHILD_ID, { parentID: PARENT_ID, title: "child" }),
    messages: [userMessage(createMessageId() as unknown as string, "分支正文")],
    entries: [],
    commandFact: {
      parentSessionId: PARENT_ID,
      sourceCommandId,
      ack: {
        commandId: sourceCommandId,
        status: "accepted",
        revisionAtDecision: 0,
        result: { type: "forkAssistant", sessionId: CHILD_ID },
      },
      metadata: {},
    },
  };
}

async function seedParent(store: Store): Promise<void> {
  await store.createSession(sessionInput(PARENT_ID));
}

function openIndependentConnection(dbPath: string): DatabaseSync {
  return new DatabaseSync(dbPath);
}

function rawCount(db: DatabaseSync, sql: string, ...params: (string | number)[]): number {
  const row = db.prepare(sql).get(...params) as { n: number } | undefined;
  return row?.n ?? 0;
}

test("发布前暂停复制：副本不可见、独立连接可提交普通写，发布后整图可见", async () => {
  let batchCount = 0;
  await withGatedStore(
    async (store, dbPath) => {
      const independent = openIndependentConnection(dbPath);
      try {
        batchCount++;
        // 副本不可见：会话行缺席 → 列表、按 ID、消息页与命令对账都不暴露。
        assert.equal(await store.getSession(CHILD_ID), null, "发布前 child 不得可见");
        const listed = await store.listSessions({});
        assert.equal(
          listed.some((item) => String(item.id) === CHILD_ID),
          false,
          "发布前列表不得暴露副本",
        );
        assert.deepEqual(
          await store.messagesPage({ sessionID: CHILD_ID as SessionId, limit: 10 }),
          [],
          "发布前消息页不得暴露副本",
        );
        assert.equal(
          (await store.sessionEntries({ sessionID: PARENT_ID, type: "v4/command_fact" })).length,
          0,
          "发布前命令对账不得暴露副本",
        );
        // 暂存行已落库（真实表、无会话行）。
        assert.ok(
          rawCount(
            independent,
            "select count(*) as n from message where session_id = ?",
            CHILD_ID,
          ) > 0,
          "暂存消息行必须已经写入",
        );
        assert.equal(
          rawCount(independent, "select count(*) as n from session where id = ?", CHILD_ID),
          0,
          "会话行必须等发布事务",
        );
        // 写锁已释放：独立连接可立即提交普通写。
        independent.exec("begin immediate");
        independent
          .prepare(
            "insert into session_entry (id, session_id, type, time_created, time_updated, data) values (?, ?, ?, ?, ?, ?)",
          )
          .run(
            "v4/command_fact:interloper:1",
            PARENT_ID,
            "v4/command_fact",
            NOW + 5,
            NOW + 5,
            JSON.stringify({ source: "interloper" }),
          );
        independent.exec("commit");
      } finally {
        independent.close();
      }
    },
    async (store, dbPath) => {
      await seedParent(store);
      await store.commitForkBundle(forkBundle());
      assert.equal(batchCount, 1, "主消息批必须且只能写入一次");

      // 发布后整图可见，交错写入不受影响。
      assert.ok(await store.getSession(CHILD_ID), "发布后 child 必须可见");
      const childMessages = await store.messagesPage({ sessionID: CHILD_ID as SessionId });
      assert.equal(childMessages.length, 1);
      const facts = await store.sessionEntries({ sessionID: PARENT_ID, type: "v4/command_fact" });
      assert.equal(
        facts.some((entry) => entry.id === "v4/command_fact:interloper:1"),
        true,
        "交错写入的父条目必须保留",
      );
      const reopened = openIndependentConnection(dbPath);
      try {
        assert.equal(
          rawCount(reopened, "select count(*) as n from fork_copy_job"),
          0,
          "发布后作业账本必须清空",
        );
      } finally {
        reopened.close();
      }
    },
  );
});

test("afterMessages 故障：暂存行、检查点与作业账本全部清理", async () => {
  await withStore(
    async (store, dbPath) => {
      await seedParent(store);
      const independent = openIndependentConnection(dbPath);
      try {
        await assert.rejects(store.commitForkBundle(forkBundle()), /injected fork commit fault/);
        assert.equal(await store.getSession(CHILD_ID), null);
        assert.equal(
          rawCount(independent, "select count(*) as n from message where session_id = ?", CHILD_ID),
          0,
          "失败必须清空暂存消息",
        );
        assert.equal(
          rawCount(independent, "select count(*) as n from part where session_id = ?", CHILD_ID),
          0,
          "失败必须清空暂存 part",
        );
        assert.equal(
          rawCount(independent, "select count(*) as n from fork_copy_job"),
          0,
          "失败必须清空作业账本",
        );
        assert.ok(await store.getSession(PARENT_ID), "父会话不受失败影响");
      } finally {
        independent.close();
      }
    },
    { forkCommitFaultAt: "afterMessages" },
  );
});

test("并发同命令：活跃作业期内后到方被拒绝，获胜方继续发布", async () => {
  await withGatedStore(
    async (store) => {
      await assert.rejects(
        store.commitForkBundle(forkBundle("cmd_forkstage_race")),
        /Another fork copy job is active/,
        "同命令后到方必须被拒绝",
      );
    },
    async (store) => {
      await seedParent(store);
      await store.commitForkBundle(forkBundle("cmd_forkstage_race"));
      // 获胜副本已发布；重放路径返回获胜 child。
      const replay = await store.commitForkBundle(forkBundle("cmd_forkstage_race"));
      assert.equal(String(replay.id), CHILD_ID);
      assert.ok(await store.getSession(CHILD_ID));
    },
  );
});

test("过期作业接管：重试方清理死作业残留后成功发布", async () => {
  await withStore(
    async (store, dbPath) => {
      await seedParent(store);
      const independent = openIndependentConnection(dbPath);
      try {
        // 独立连接默认启用 FK；孤儿暂存行模拟的正是「会话行缺席」状态，先关闭。
        independent.exec("pragma foreign_keys = off");
        // 模拟进程中断留下的死作业与孤立暂存行。
        independent
          .prepare(
            "insert into fork_copy_job (source_command_id, owner_token, parent_session_id, child_session_id, staged_session_ids_json, time_created, time_updated) values (?,?,?,?,?,?,?)",
          )
          .run(
            "cmd_forkstage_takeover",
            "dead_token",
            PARENT_ID,
            CHILD_ID,
            `["${CHILD_ID}"]`,
            NOW,
            NOW,
          );
        independent
          .prepare(
            "insert into message (id, session_id, time_created, time_updated, data, sequence) values (?,?,?,?,?,?)",
          )
          .run("msg_orphan_staged", CHILD_ID, NOW, NOW, JSON.stringify({ role: "user" }), 1);
      } finally {
        independent.close();
      }
      // 等 TTL 过期后重试。
      await new Promise((resolve) => setTimeout(resolve, 30));

      const child = await store.commitForkBundle(forkBundle("cmd_forkstage_takeover"));
      assert.equal(String(child.id), CHILD_ID);
      const reopened = openIndependentConnection(dbPath);
      try {
        assert.equal(
          rawCount(reopened, "select count(*) as n from message where id = ?", "msg_orphan_staged"),
          0,
          "接管必须清走死作业的孤立暂存行",
        );
        assert.equal(rawCount(reopened, "select count(*) as n from fork_copy_job"), 0);
      } finally {
        reopened.close();
      }
    },
    { forkCopyJobTtlMs: 10 },
  );
});

test("父会话压缩条目在暂存期间追加：发布不被阻塞且两条目共存", async () => {
  await withGatedStore(
    async (store, dbPath) => {
      const independent = openIndependentConnection(dbPath);
      try {
        independent
          .prepare(
            "insert into session_entry (id, session_id, type, time_created, time_updated, data) values (?, ?, ?, ?, ?, ?)",
          )
          .run(
            "compaction:evt_mid",
            PARENT_ID,
            "compaction",
            NOW + 7,
            NOW + 7,
            JSON.stringify({ summary: "压缩摘要" }),
          );
      } finally {
        independent.close();
      }
    },
    async (store) => {
      await seedParent(store);
      await store.commitForkBundle(forkBundle("cmd_forkstage_compact"));
      const compactionEntries = await store.sessionEntries({
        sessionID: PARENT_ID,
        type: "compaction",
      });
      assert.equal(compactionEntries.length, 1, "父压缩条目必须保留");
      assert.ok(await store.getSession(CHILD_ID), "压缩追加不阻塞发布");
    },
  );
});

test("源正文在暂存期间被修改：副本冻结为提交时的内容", async () => {
  await withGatedStore(
    async (store, dbPath) => {
      const independent = openIndependentConnection(dbPath);
      try {
        independent
          .prepare("update part set data = ?, time_updated = ? where id = ?")
          .run(
            JSON.stringify({ type: "text", text: "复制后被人改掉的正文" }),
            NOW + 9,
            "part_forkstage_source",
          );
      } finally {
        independent.close();
      }
    },
    async (store) => {
      await seedParent(store);
      const sourceId = "msg_forkstage_source";
      await store.saveMessage({
        id: sourceId as MessageId,
        sessionID: PARENT_ID as SessionId,
        role: "user",
        time: { created: NOW },
      } as never);
      await store.savePart({
        id: "part_forkstage_source" as PartId,
        sessionID: PARENT_ID as SessionId,
        messageID: sourceId as MessageId,
        type: "text",
        text: "提交时正文",
      } as never);

      const bundle = forkBundle("cmd_forkstage_freeze");
      bundle.messages = [userMessage("msg_frozen", "提交时正文")];
      bundle.copySources = {
        messages: { msg_frozen: sourceId },
        parts: { part_msg_frozen: "part_forkstage_source" },
      };
      await store.commitForkBundle(bundle);

      const parent = await store.messagesPage({ sessionID: PARENT_ID as SessionId });
      assert.equal(
        parent.find((row) => row.info.id === sourceId)?.parts.find((part) => part.type === "text")
          ?.text,
        "复制后被人改掉的正文",
      );
      const childMessages = await store.messagesPage({ sessionID: CHILD_ID as SessionId });
      assert.equal(childMessages.length, 1);
      const textPart = childMessages[0]!.parts.find((part) => part.type === "text");
      assert.equal(
        (textPart as { text: string }).text,
        "提交时正文",
        "副本必须冻结为提交时内容，不得在发布时重读源行",
      );
    },
  );
});

test("removeMessage 级联清理 parts", async () => {
  await withStore(async (store, dbPath) => {
    await seedParent(store);
    await store.saveMessage({
      id: "msg_remove" as MessageId,
      sessionID: PARENT_ID as SessionId,
      role: "user",
      time: { created: NOW },
    } as never);
    await store.savePart({
      id: "part_remove" as PartId,
      sessionID: PARENT_ID as SessionId,
      messageID: "msg_remove" as MessageId,
      type: "text",
      text: "待删",
    } as never);
    await store.removeMessage({
      sessionID: PARENT_ID as SessionId,
      messageID: "msg_remove" as MessageId,
    });
    const independent = openIndependentConnection(dbPath);
    try {
      assert.equal(
        rawCount(independent, "select count(*) as n from part where message_id = ?", "msg_remove"),
        0,
        "parts 必须随消息显式删除",
      );
    } finally {
      independent.close();
    }
  });
});

test("分叉拒绝复用源消息身份，源行仍归父会话", async () => {
  await withStore(async (store) => {
    await seedParent(store);
    const bundle = forkBundle();
    const info = bundle.messages[0]!.info;
    await store.saveMessage({ ...info, sessionID: PARENT_ID as SessionId });
    await assert.rejects(store.commitForkBundle(bundle), /collision/);
    assert.ok(
      (await store.messagesPage({ sessionID: PARENT_ID as SessionId })).some(
        (row) => row.info.id === info.id,
      ),
    );
  });
});

function asyncMessageSource(
  messages: readonly MessageWithParts[],
): AsyncIterable<MessageWithParts> {
  return (async function* () {
    for (const message of messages) yield message;
  })();
}

test("异步源引用不闭合：发布前拒绝，暂存行与作业账本清理", async () => {
  await withStore(async (store, dbPath) => {
    await seedParent(store);
    const bundle = forkBundle("cmd_forkstage_stream_badref");
    // assistant 的 parentID 指向不存在的消息：流式复核应在发布前拒绝。
    const dangling: MessageWithParts = {
      info: {
        id: "msg_stream_child",
        sessionID: CHILD_ID,
        role: "assistant",
        parentID: "msg_missing_parent",
        time: { created: NOW },
        agent: "build",
      },
      parts: [],
    } as unknown as MessageWithParts;
    delete bundle.messages;
    bundle.messagesSource = asyncMessageSource([dangling]);
    await assert.rejects(
      store.commitForkBundle(bundle),
      /assistant parent is not child-local/,
      "引用不闭合必须拒绝整图发布",
    );
    assert.equal(await store.getSession(CHILD_ID), null, "拒绝后副本不得可见");
    const independent = openIndependentConnection(dbPath);
    try {
      assert.equal(
        rawCount(independent, "select count(*) as n from message where session_id = ?", CHILD_ID),
        0,
        "拒绝必须清空暂存消息行",
      );
      assert.equal(
        rawCount(independent, "select count(*) as n from fork_copy_job"),
        0,
        "拒绝必须清空作业账本",
      );
    } finally {
      independent.close();
    }
    assert.ok(await store.getSession(PARENT_ID), "父会话不受拒绝影响");
  });
});

test("异步源与数组同给：二选一拒绝", async () => {
  await withStore(async (store) => {
    await seedParent(store);
    const bundle = forkBundle("cmd_forkstage_both_source");
    bundle.messagesSource = asyncMessageSource(bundle.messages);
    await assert.rejects(store.commitForkBundle(bundle), /only one of messages or messagesSource/);
    assert.equal(await store.getSession(CHILD_ID), null);
  });
});

test("异步源与数组都缺失：暂存前拒绝", async () => {
  await withStore(async (store) => {
    await seedParent(store);
    const bundle = forkBundle("cmd_forkstage_no_source");
    delete bundle.messages;
    await assert.rejects(store.commitForkBundle(bundle), /requires messages or messagesSource/);
    assert.equal(await store.getSession(CHILD_ID), null);
  });
});
