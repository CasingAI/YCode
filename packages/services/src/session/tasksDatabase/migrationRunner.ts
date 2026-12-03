import { databaseMigrationIdSchema, type DatabaseMigrationFacts } from "@zcode/shared";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

interface Migration {
  id: string;
  checksumInput: readonly unknown[];
  apply: (db: DatabaseSync) => void;
}

export interface MigrationOptions {
  transactionOpen?: boolean;
  migration?: DatabaseMigrationFacts;
  onProgress?: (phase: "migrating" | "committing", migration: DatabaseMigrationFacts) => void;
}

export function createDatabaseMigrations(ledger: string, definitions: readonly Migration[]) {
  const migrations = definitions.map(({ id, checksumInput, apply }) => ({
    id,
    checksum: createHash("sha256").update(JSON.stringify(checksumInput)).digest("hex"),
    apply,
  }));
  const hasLedger = (db: DatabaseSync) =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(ledger);
  const getApplied = (db: DatabaseSync, id: string) =>
    db.prepare(`SELECT checksum FROM ${ledger} WHERE id=?`).get(id);
  const checksumMismatch = (migrationId: string) =>
    Object.assign(new Error(`Task database migration checksum mismatch: ${migrationId}`), {
      kind: "checksum_mismatch",
      migrationId,
    });

  function inspect(db: DatabaseSync): DatabaseMigrationFacts["kind"] {
    const exists = hasLedger(db);
    let pending = false;
    for (const { id, checksum } of migrations) {
      const row = exists ? getApplied(db, id) : undefined;
      if (!row) pending = true;
      else if (row.checksum !== checksum) throw checksumMismatch(id);
    }
    if (!pending) return "none";
    return db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT IN (?, 'sqlite_sequence') LIMIT 1",
      )
      .get(ledger)
      ? "upgrade"
      : "initialize";
  }

  function run(db: DatabaseSync, options: MigrationOptions = {}): void {
    if (!options.transactionOpen) db.exec("BEGIN IMMEDIATE");
    const migrationFacts: DatabaseMigrationFacts = options.migration ?? {
      kind: "none",
      executedCount: 0,
      committedCount: 0,
    };
    let currentMigrationId: string | undefined;
    try {
      if (!options.migration) migrationFacts.kind = inspect(db);
      db.exec(`CREATE TABLE IF NOT EXISTS ${ledger} (
        id TEXT PRIMARY KEY, checksum TEXT NOT NULL, time_applied INTEGER NOT NULL
      )`);
      // 锁内、版本 SQL 之前采集；空账本是 none，异常编号不作为遥测原文发送。
      const baseline = db.prepare(`SELECT id FROM ${ledger} ORDER BY id DESC LIMIT 1`).get();
      migrationFacts.lastAppliedMigrationId = baseline
        ? databaseMigrationIdSchema.safeParse(baseline.id).data
        : null;
      for (const { id, checksum, apply } of migrations) {
        currentMigrationId = id;
        const row = getApplied(db, id);
        if (row) {
          if (row.checksum !== checksum) throw checksumMismatch(id);
          continue;
        }
        if (migrationFacts.kind === "none") migrationFacts.kind = "upgrade";
        options.onProgress?.("migrating", { ...migrationFacts });
        apply(db);
        migrationFacts.executedCount++;
        db.prepare(`INSERT INTO ${ledger} VALUES(?,?,?)`).run(id, checksum, Date.now());
      }
      options.onProgress?.("committing", { ...migrationFacts });
      db.exec("COMMIT");
      migrationFacts.committedCount = migrationFacts.executedCount;
    } catch (error) {
      // 回滚也可能因 IO 失败，不能覆盖真正导致迁移失败的异常。
      try {
        if (db.isTransaction) db.exec("ROLLBACK");
      } catch {
        /* 调用方关闭连接恢复。 */
      }
      if (error && typeof error === "object" && currentMigrationId)
        Object.assign(error, { migrationId: currentMigrationId });
      throw error;
    }
  }

  function areApplied(db: DatabaseSync): boolean {
    if (!hasLedger(db)) return false;
    for (const { id, checksum } of migrations) {
      const row = getApplied(db, id);
      if (!row) return false;
      if (row.checksum !== checksum) throw checksumMismatch(id);
    }
    return true;
  }

  return { inspect, run, areApplied };
}
