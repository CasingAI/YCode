import type { DatabaseMigrationFacts } from "@zcode/shared";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { createRequire } from "node:module";
import { TaskIndexRepo } from "#src/session/taskIndexRepo.js";
import { automationDatabaseMigrations } from "#src/session/tasksDatabase/automationDatabase.js";
import {
  runTasksDatabaseMigrations,
  inspectTasksMigrationKind,
} from "#src/session/tasksDatabase/migrations.js";
import {
  markTasksStorageMigrated,
  markTasksStoragePrepared,
} from "#src/session/tasksDatabase/prepared.js";

// 与既有 Repo 一致：避免构建器把 node:sqlite 改写成不存在的 npm sqlite 包。
const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

type StoragePhase =
  | "checking"
  | "waiting_for_lock"
  | "migrating"
  | "maintaining"
  | "committing"
  | "ready";
type Report = (phase: StoragePhase, migration?: DatabaseMigrationFacts) => void;
const LOCK_WAIT_MS = 60 * 60_000;

export function prepareTasksIndexStorage(path: string, onProgress: Report): Promise<void> {
  return prepareStorage(
    path,
    onProgress,
    { inspect: inspectTasksMigrationKind, run: runTasksDatabaseMigrations },
    async () => {
      markTasksStorageMigrated(path);
      const repo = new TaskIndexRepo(path, LOCK_WAIT_MS);
      try {
        await repo.ensureReady();
      } catch (error) {
        repo.close();
        throw error;
      }
      repo.close({ throwOnError: true });
      markTasksStoragePrepared(path);
    },
  );
}

export function prepareAutomationStorage(path: string, onProgress: Report): Promise<void> {
  return prepareStorage(path, onProgress, automationDatabaseMigrations);
}

/** 由 Host Worker 准备单个库；只有获取写锁异步等待。 */
async function prepareStorage(
  path: string,
  onProgress: Report,
  migrations: Pick<typeof automationDatabaseMigrations, "inspect" | "run">,
  maintain?: () => Promise<void>,
): Promise<void> {
  const report: Report = (phase, migration) =>
    onProgress(phase, migration ? { ...migration } : undefined);
  report("checking");
  await mkdir(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  let migration: DatabaseMigrationFacts | undefined;
  try {
    let failure: unknown;
    try {
      db.exec("PRAGMA busy_timeout = 25");
      db.exec("PRAGMA foreign_keys = ON");
      const deadline = Date.now() + LOCK_WAIT_MS;
      const acquire = async (operation: () => void) => {
        let waiting = false;
        for (;;) {
          try {
            operation();
            return;
          } catch (error) {
            const code = (error as { errcode?: number }).errcode;
            if (typeof code !== "number" || (code & 0xff) !== 5) throw error;
            if (Date.now() >= deadline)
              throw Object.assign(new Error("Task storage lock wait expired", { cause: error }), {
                kind: "lock_timeout",
              });
            if (!waiting) {
              waiting = true;
              report("waiting_for_lock", migration);
            }
            await new Promise<void>((resolve) => setTimeout(resolve, 100));
          }
        }
      };
      await acquire(() => db.exec("PRAGMA journal_mode = WAL"));
      db.exec("PRAGMA synchronous = NORMAL");
      await acquire(() => {
        migration = { kind: migrations.inspect(db), executedCount: 0, committedCount: 0 };
      });
      report("checking", migration);
      await acquire(() => db.exec("BEGIN IMMEDIATE"));
      migrations.run(db, { transactionOpen: true, migration, onProgress: report });
      if (maintain) report("maintaining", migration);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try {
        db.close();
      } catch (error) {
        if (!failure) throw error;
      }
    }
    await maintain?.();
  } catch (error) {
    // 关闭或维护失败不能抹掉已经提交的迁移事实，也不能覆盖首因。
    if (migration && error && typeof error === "object") {
      try {
        Object.assign(error, { startupMigration: { ...migration } });
      } catch {
        /* 不可扩展异常仍保留原错误。 */
      }
    }
    throw error;
  }
  report("ready", migration);
}
