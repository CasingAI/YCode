import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { ProjectId, SessionId } from "@zcode/contracts";
import { runSqliteSessionMigrations } from "../src/storage/session-store/migration-runner.js";
import {
  createSession,
  getSession,
  setSessionTimelineActivityAt,
} from "../src/storage/session-store/repositories/sessions.js";

// 侧栏时间线专用时间（timeline_activity_at）：
// - 新建会话以 time_updated 作基线；
// - 窄写单调（max），更旧值不回退、非法值静默拒绝（不抛错、不改值）；
// - 通用 time_updated 经 touchSession 推进不得连带改动时间线列（由 repositories 层保证）。

const BASE_TIME = 1_700_000_000_000;

function createDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  runSqliteSessionMigrations(db, ":memory:");
  return db;
}

function createBaseSession(db: DatabaseSync, id: string): void {
  createSession(db, {
    id: id as SessionId,
    projectID: "project" as ProjectId,
    slug: id,
    directory: "/tmp/workspace",
    title: "会话",
    version: "1",
    time: { created: BASE_TIME, updated: BASE_TIME + 100 },
  });
}

test("新建会话默认以 time_updated 回填 timelineActivityAt", () => {
  const db = createDb();
  try {
    createBaseSession(db, "sess_base");
    const session = getSession(db, "sess_base" as SessionId);
    assert.equal(session?.timelineActivityAt, BASE_TIME + 100);
  } finally {
    db.close();
  }
});

test("setSessionTimelineActivityAt 单调：更旧与非法值都不改动已有值", () => {
  const db = createDb();
  try {
    createBaseSession(db, "sess_mono");
    setSessionTimelineActivityAt(db, {
      sessionID: "sess_mono" as SessionId,
      timelineActivityAt: BASE_TIME + 5_000,
    });
    assert.equal(
      getSession(db, "sess_mono" as SessionId)?.timelineActivityAt,
      BASE_TIME + 5_000,
    );
    // 更旧确认时间不回退。
    setSessionTimelineActivityAt(db, {
      sessionID: "sess_mono" as SessionId,
      timelineActivityAt: BASE_TIME + 1_000,
    });
    assert.equal(
      getSession(db, "sess_mono" as SessionId)?.timelineActivityAt,
      BASE_TIME + 5_000,
    );
    // 非法值静默拒绝：不抛错、不写 0、不冲掉已有值。
    for (const invalid of [0, -1, 1.5]) {
      setSessionTimelineActivityAt(db, {
        sessionID: "sess_mono" as SessionId,
        timelineActivityAt: invalid,
      });
    }
    assert.equal(
      getSession(db, "sess_mono" as SessionId)?.timelineActivityAt,
      BASE_TIME + 5_000,
    );
  } finally {
    db.close();
  }
});
