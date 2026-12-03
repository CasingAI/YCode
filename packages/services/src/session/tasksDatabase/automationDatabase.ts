import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { createDatabaseMigrations } from "#src/session/tasksDatabase/migrationRunner.js";
import { AUTOMATION_SCHEMA, OFF_PEAK_SCHEMA } from "#src/session/tasksDatabase/schema-v1.js";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

// 专用库的初始声明冻结；任务索引里的历史迁移仍由原账本解释。
const automationSchema = `${AUTOMATION_SCHEMA}${OFF_PEAK_SCHEMA}
  ALTER TABLE automations ADD COLUMN schedule_type TEXT NOT NULL DEFAULT 'scheduled';
  ALTER TABLE automations ADD COLUMN delay_minutes INTEGER;
  CREATE INDEX idx_automations_target_task ON automations(target_task_id) WHERE target_task_id IS NOT NULL;
  CREATE UNIQUE INDEX idx_off_peak_bound_active ON off_peak_tasks(workspace_key,session_id)
    WHERE session_id IS NOT NULL AND status NOT IN ('completed','failed','cancelled');
`;
const existingStorage = `SELECT 1 FROM sqlite_master WHERE type='table'
  AND name IN ('tasks', 'tasks_schema_migration', 'automations', 'automation_runs', 'off_peak_tasks')`;

export const automationDatabaseMigrations = createDatabaseMigrations(
  "automation_schema_migration",
  [
    {
      id: "0001_automation_schema",
      checksumInput: [automationSchema, existingStorage],
      apply: (db) => {
        // 旧版本仍会认领旧库里的任务，即使误传旧路径也不能把它接成专用队列。
        if (db.prepare(existingStorage).get()) {
          throw new Error("Cannot initialize automation storage over an existing task database");
        }
        db.exec(automationSchema);
      },
    },
  ],
);

export async function openAutomationDatabase(path: string) {
  await mkdir(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    if (!automationDatabaseMigrations.areApplied(db)) automationDatabaseMigrations.run(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
