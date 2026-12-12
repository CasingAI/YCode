import { createHash } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SessionId } from "@zcode/contracts";
import { runSqliteSessionMigrations } from "../../src/storage/session-store/migration-runner.js";

export const MiB = 1024 * 1024;
const baseTime = Date.UTC(2025, 0, 1);
const utf8Block = "工具输出 🧪 | fixture output ".repeat(1024);

export async function buildHugeSessionFixture({ targetMiB }: { targetMiB: number }) {
  if (![10, 120, 300].includes(targetMiB)) throw new Error("Expected 10, 120 or 300 MiB");
  const dir = await mkdtemp(join(tmpdir(), "zcode-huge-session-"));
  const dbPath = join(dir, "session.db");
  const sessionID = `sess_huge_${targetMiB}` as SessionId;
  const otherSessionID = "sess_light" as SessionId;
  const tailNeedle = `ENDMARKER${targetMiB}MIB`;
  const cleanup = () => rm(dir, { recursive: true, force: true, maxRetries: 3 });
  const digest = createHash("sha256");
  let payloadBytes = 0;
  let messageCount = 0;
  let partCount = 0;
  let giantWritten = false;
  let tailUserMessageID = "";
  function encode(value: object) {
    const data = JSON.stringify(value);
    payloadBytes += Buffer.byteLength(data);
    digest.update(data);
    return data;
  }
  try {
    const db = new DatabaseSync(dbPath);
    try {
      runSqliteSessionMigrations(db, dbPath);
      const session = db.prepare(`insert into session
        (id, project_id, slug, directory, title, version, time_created, time_updated)
        values (?, 'project_fixture', ?, ?, ?, 'fixture', ?, ?)`);
      for (const id of [sessionID, otherSessionID]) session.run(id, id, dir, id, baseTime, baseTime);
      const message = db.prepare(`insert into message
        (id, session_id, time_created, time_updated, data, sequence) values (?, ?, ?, ?, ?, ?)`);
      const part = db.prepare(`insert into part
        (id, message_id, session_id, time_created, time_updated, data, sequence) values (?, ?, ?, ?, ?, ?, ?)`);
      const target = targetMiB * MiB;
      for (let turn = 0; ; turn++) {
        const at = baseTime + turn * 1000;
        const user = `msg_user_${turn}`;
        const answer = `msg_answer_${turn}`;
        const last = payloadBytes >= target;
        const marker = last ? tailNeedle : `第 ${turn} 轮`;
        if (turn % 16 === 0) db.exec("begin");
        message.run(user, sessionID, at, at, encode({
          role: "user", agent: "fixture", time: { created: at },
          semantics: { origin: "real_user", kind: "user_prompt", uiVisibility: "visible", providerVisibility: "visible", transcriptVisibility: "visible" },
        }), messageCount++);
        part.run(`${user}_text`, user, sessionID, at, at, encode({ type: "text", text: `提问 ${marker}` }), 0);
        message.run(answer, sessionID, at + 1, at + 2, encode({
          role: "assistant", parentID: user, agent: "fixture", mode: "build", cost: 0,
          ...(turn % 2 === 0 ? { modelID: "legacy", providerID: "fixture" } : {}),
          tokens: { input: 80, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: at + 1, completed: at + 2 }, finish: "stop",
        }), messageCount++);
        part.run(`${answer}_text`, answer, sessionID, at + 1, at + 2, encode({ type: "text", text: `回答 ${marker}` }), 0);
        partCount += 2;
        if (last) {
          tailUserMessageID = user;
          db.exec("commit");
          break;
        }
        const giant = !giantWritten && payloadBytes >= target / 2;
        giantWritten ||= giant;
        const output = utf8Block.repeat(giant ? 96 : 1 + turn % 5);
        part.run(`${answer}_tool`, answer, sessionID, at + 1, at + 2, encode({
          type: "tool", tool: "fixture", callID: `tool_${turn}`,
          state: { status: "completed", input: {}, output, time: { start: at + 1, end: at + 2 } },
        }), 1);
        partCount++;
        if (turn % 16 === 15) db.exec("commit");
      }
      db.exec("pragma wal_checkpoint(truncate)");
    } finally {
      db.close();
    }
    return {
      dbPath, sessionID, otherSessionID, tailUserMessageID, tailNeedle, payloadBytes,
      fileBytes: (await stat(dbPath)).size, messageCount, partCount,
      contentDigest: digest.digest("hex"), cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
