import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { MessageWithParts, PartId, SessionId } from "@zcode/contracts";
import { runSqliteSessionMigrations } from "../src/storage/session-store/migration-runner.js";
import {
  historyTextMessages,
  messages,
  saveMessage,
  savePart,
  removePart,
} from "../src/storage/session-store/repositories/messages.js";

// HistorySearch 的 SQL 下推读路径：只返回带文本片段的 user/assistant 消息。
// 等价性边界：与 messages() 相比，只是「消息少了没有文本片段的、片段只剩 text」，
// 排序规则与消息/片段坐标必须逐项一致（段号坐标系不变）。

const BASE_TIME = 1_700_000_000_000;

function createDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  runSqliteSessionMigrations(db, ":memory:");
  return db;
}

async function createSession(db: DatabaseSync, sessionID: string): Promise<void> {
  db.prepare(
    "insert into session (id, project_id, slug, directory, title, version, time_created, time_updated) values (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(sessionID, "project", sessionID, "/tmp/workspace", "会话", "1", BASE_TIME, BASE_TIME);
}

let seq = 0;

async function saveTextMessage(
  db: DatabaseSync,
  sessionID: string,
  text: string,
  role: "user" | "assistant" = "user",
): Promise<string> {
  const messageID = `msg_${++seq}`;
  await saveMessage(db, {
    id: messageID,
    sessionID: sessionID as SessionId,
    role,
    time: { created: BASE_TIME + seq },
  });
  await savePart(db, {
    id: `part_${messageID}_text` as PartId,
    sessionID: sessionID as SessionId,
    messageID,
    type: "text",
    text,
  });
  return messageID;
}

async function saveReasoningPart(
  db: DatabaseSync,
  sessionID: string,
  messageID: string,
  text: string,
): Promise<void> {
  await savePart(db, {
    id: `part_${messageID}_reason_${++seq}` as PartId,
    sessionID: sessionID as SessionId,
    messageID,
    type: "reasoning",
    text,
  });
}

/** messages() 结果按 historyTextMessages 的契约投影：片段只剩 text、无文本片段的消息剔除。 */
function projectToTextOnly(rows: MessageWithParts[]): MessageWithParts[] {
  return rows
    .map((row) => ({ info: row.info, parts: row.parts.filter((part) => part.type === "text") }))
    .filter((row) => row.parts.length > 0);
}

test("historyTextMessages：与 messages() 的文本投影逐条一致", async () => {
  const db = createDb();
  try {
    await createSession(db, "sess_a");
    await createSession(db, "sess_b");
    // sess_a：纯文本消息 + 文本/推理混合消息 + 纯推理消息（不应出现）
    await saveTextMessage(db, "sess_a", "第一段");
    const mixed = await saveTextMessage(db, "sess_a", "第二段", "assistant");
    await saveReasoningPart(db, "sess_a", mixed, "推理草稿");
    const reasoningOnly = `msg_${++seq}`;
    await saveMessage(db, {
      id: reasoningOnly,
      sessionID: "sess_a" as SessionId,
      role: "assistant",
      time: { created: BASE_TIME + 900 },
    });
    await saveReasoningPart(db, "sess_a", reasoningOnly, "只有推理");
    // sess_b：一条文本
    await saveTextMessage(db, "sess_b", "会话B文本");

    const grouped = await historyTextMessages(db, {
      sessionIDs: ["sess_a", "sess_b"] as SessionId[],
    });
    assert.deepEqual(Object.keys(grouped).sort(), ["sess_a", "sess_b"]);
    for (const sessionID of ["sess_a", "sess_b"] as SessionId[]) {
      const expected = projectToTextOnly(await messages(db, { sessionID }));
      assert.deepEqual(grouped[sessionID], expected, `${sessionID} 投影不一致`);
    }
    // 纯推理消息确实缺席
    assert.ok(grouped["sess_a"].every((row) => row.info.id !== reasoningOnly));
  } finally {
    db.close();
  }
});

test("historyTextMessages：排序规则与 messages() 一致（含 NULL sequence）", async () => {
  const db = createDb();
  try {
    await createSession(db, "sess_order");
    const first = await saveTextMessage(db, "sess_order", "首条");
    const second = await saveTextMessage(db, "sess_order", "次条");
    const third = await saveTextMessage(db, "sess_order", "末条");
    // 人工把 sequence 打乱并留一个 NULL：恢复历史库的真实形态
    db.prepare("update message set sequence = 7 where id = ?").run(first);
    db.prepare("update message set sequence = 3 where id = ?").run(second);
    db.prepare("update message set sequence = null where id = ?").run(third);
    db.prepare("update part set sequence = 7 where message_id = ?").run(first);
    db.prepare("update part set sequence = null where message_id = ?").run(second);

    const grouped = await historyTextMessages(db, { sessionIDs: ["sess_order"] as SessionId[] });
    const expected = projectToTextOnly(await messages(db, { sessionID: "sess_order" as SessionId }));
    assert.deepEqual(grouped["sess_order"], expected);
    // NULL sequence 的消息按既有规则排在最后
    const ids = grouped["sess_order"].map((row) => row.info.id);
    assert.deepEqual(ids, [second, first, third]);
  } finally {
    db.close();
  }
});

test("historyTextMessages：超过 500 会话分批完整、未知 id 缺席", async () => {
  const db = createDb();
  try {
    const count = 505;
    for (let i = 0; i < count; i++) {
      const sessionID = `sess_batch_${i}`;
      await createSession(db, sessionID);
      await saveTextMessage(db, sessionID, `批次文本 ${i}`);
    }
    const sessionIDs = [
      ...Array.from({ length: count }, (_, i) => `sess_batch_${i}`),
      "sess_missing",
    ] as SessionId[];
    const grouped = await historyTextMessages(db, { sessionIDs });
    assert.equal(Object.keys(grouped).length, count);
    assert.ok(!("sess_missing" in grouped));
    assert.equal(grouped["sess_batch_0"]?.[0]?.parts[0]?.type === "text" &&
      (grouped["sess_batch_0"]?.[0]?.parts[0] as { text?: string }).text, "批次文本 0");
    assert.ok(grouped["sess_batch_504"]);
  } finally {
    db.close();
  }
});

test("historyTextMessages：正文查询走 part_history_text_idx 覆盖索引", async () => {
  const db = createDb();
  try {
    await createSession(db, "sess_plan");
    await saveTextMessage(db, "sess_plan", "计划检查");
    const plan = db
      .prepare(
        `explain query plan select session_id, message_id, sequence, time_created, id, data from part
        where json_extract(data, '$.type') = 'text' and session_id in (?, ?)`,
      )
      .all("sess_plan", "sess_other") as Array<{ detail: string }>;
    const details = plan.map((row) => row.detail).join(" | ");
    assert.ok(details.includes("part_history_text_idx"), `应走下推索引：${details}`);
    assert.ok(details.includes("COVERING"), `应为覆盖扫描：${details}`);
  } finally {
    db.close();
  }
});

test("historyTextMessages：savePart 写入/更新/删除即时反映", async () => {
  const db = createDb();
  try {
    await createSession(db, "sess_write");
    const messageID = await saveTextMessage(db, "sess_write", "原始文本");
    const partID = `part_${messageID}_text` as PartId;
    const sessionID = "sess_write" as SessionId;

    const read = async () => historyTextMessages(db, { sessionIDs: [sessionID] });
    assert.equal((await read())["sess_write"]?.length, 1);

    // 更新同 id 片段的文本
    await savePart(db, {
      id: partID,
      sessionID,
      messageID,
      type: "text",
      text: "更新后的文本",
    });
    const updated = (await read())["sess_write"]?.[0]?.parts[0];
    assert.equal(updated?.type === "text" && updated.text, "更新后的文本");

    // 删除后消息失去全部文本片段 → 消息不再出现
    await removePart(db, { sessionID, messageID, partID });
    assert.deepEqual(await read(), {});
  } finally {
    db.close();
  }
});
