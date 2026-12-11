import type { DatabaseSync } from "node:sqlite";
import { createDatabaseMigrations } from "#src/session/tasksDatabase/migrationRunner.js";
import {
  AUTOMATION_SCHEMA,
  OFF_PEAK_SCHEMA,
  TASK_INDEX_SCHEMA,
} from "#src/session/tasksDatabase/schema-v1.js";
import { importLegacyAutomationSelections } from "#src/session/tasksDatabase/provider-selection-v2.js";
import { OFFICIAL_GLM_SELECTION_MIGRATION_SQL } from "#src/session/tasksDatabase/official-glm-selection-v3.js";
import { GROUP_EMOJI_MIGRATION_SQL } from "#src/session/tasksDatabase/group-emoji-v4.js";
import { TASK_READ_WATERMARK_MIGRATION_SQL } from "#src/session/tasksDatabase/task-read-watermark-v6.js";
import { TASK_TIMELINE_ACTIVITY_MIGRATION_SQL } from "#src/session/tasksDatabase/task-timeline-activity-v7.js";

const DELAY_AUTOMATION_MIGRATION_SQL = `
  ALTER TABLE automations ADD COLUMN schedule_type TEXT NOT NULL DEFAULT 'scheduled';
  ALTER TABLE automations ADD COLUMN delay_minutes INTEGER;
`;

// 冻结历史列声明，不能以实时 Repo/schema 代替，否则新版构建会改变已应用 checksum。
const columns = [
  ["tasks", "title_overridden", "INTEGER NOT NULL DEFAULT 0"],
  ["tasks", "last_unread_at", "INTEGER NOT NULL DEFAULT 0"],
  ["tasks", "searchable_text", "TEXT NOT NULL DEFAULT ''"],
  ["tasks", "cron_automation_id", "TEXT"],
  ["tasks", "off_peak_task_id", "TEXT"],
  ["automations", "target_task_id", "TEXT"],
  // 0001 的历史 checksum/新库建表语义保持不变；功能退役不改写已应用迁移。
  ["automations", "bot_delivery_target", "TEXT"],
  ["automations", "mode", "TEXT"],
  ["automations", "end_at", "INTEGER"],
  ["automations", "schedule_rule", "TEXT"],
  ["automations", "schedule_edited_by_user", "INTEGER NOT NULL DEFAULT 0"],
  ["automations", "thought_level", "TEXT"],
  ["automations", "model_selection", "TEXT"],
  ["automations", "scheduled_run_count", "INTEGER NOT NULL DEFAULT 0"],
  ["automation_runs", "model_selection", "TEXT"],
  ["off_peak_tasks", "thought_level", "TEXT"],
  ["off_peak_tasks", "model_selection", "TEXT"],
  ["off_peak_tasks", "history_deleted_at", "INTEGER"],
] as const;
const indexes = `
  CREATE INDEX IF NOT EXISTS idx_tasks_cron_automation ON tasks(cron_automation_id, updated_at DESC)
    WHERE cron_automation_id IS NOT NULL AND deleted=0;
  CREATE INDEX IF NOT EXISTS idx_tasks_off_peak_task ON tasks(off_peak_task_id, updated_at DESC)
    WHERE off_peak_task_id IS NOT NULL AND deleted=0;
  CREATE INDEX IF NOT EXISTS idx_automations_target_task ON automations(target_task_id) WHERE target_task_id IS NOT NULL;
`;
const terminalStatuses = "'completed','failed','cancelled'";
const activePredicate = `session_id IS NOT NULL AND status NOT IN (${terminalStatuses})`;
const boundIndex = `CREATE UNIQUE INDEX IF NOT EXISTS idx_off_peak_bound_active ON off_peak_tasks(workspace_key,session_id) WHERE ${activePredicate}`;

// 已发布迁移仍按原语义解释旧索引库。TS 转换以冻结语义版本校验，不能哈希打包后的函数文本。
const tasksDatabaseMigrations = createDatabaseMigrations("tasks_schema_migration", [
  {
    id: "0001_adopt_task_schema",
    checksumInput: [
      TASK_INDEX_SCHEMA,
      AUTOMATION_SCHEMA,
      OFF_PEAK_SCHEMA,
      columns,
      indexes,
      boundIndex,
      "scheduled-count-backfill-v1",
    ],
    apply: adoptSchema,
  },
  {
    id: "0002_provider_selection",
    checksumInput: ["legacy-automation-selection-v1", "no-provider-for-legacy-off-peak-v1"],
    apply: importLegacyAutomationSelections,
  },
  {
    id: "0003_official_glm_selection",
    checksumInput: [OFFICIAL_GLM_SELECTION_MIGRATION_SQL],
    apply: (db) => db.exec(OFFICIAL_GLM_SELECTION_MIGRATION_SQL),
  },
  {
    id: "0004_group_emoji",
    checksumInput: [GROUP_EMOJI_MIGRATION_SQL],
    apply: applyGroupEmojiMigration,
  },
  {
    id: "0005_delay_automation",
    checksumInput: [DELAY_AUTOMATION_MIGRATION_SQL],
    apply: (db) => db.exec(DELAY_AUTOMATION_MIGRATION_SQL),
  },
  {
    id: "0006_task_read_watermark",
    checksumInput: [TASK_READ_WATERMARK_MIGRATION_SQL],
    apply: applyTaskReadWatermarkMigration,
  },
  {
    id: "0007_task_timeline_activity",
    checksumInput: [TASK_TIMELINE_ACTIVITY_MIGRATION_SQL],
    apply: applyTaskTimelineActivityMigration,
  },
]);

export const {
  run: runTasksDatabaseMigrations,
  inspect: inspectTasksMigrationKind,
  areApplied: areTasksDatabaseMigrationsApplied,
} = tasksDatabaseMigrations;

/** 0004 给 task_groups 加 emoji 列，已存在时跳过。 */
function applyGroupEmojiMigration(db: DatabaseSync): void {
  const existing = db.prepare(`PRAGMA table_info(task_groups)`).all();
  if (existing.some((entry) => entry.name === "emoji")) return;
  db.exec(GROUP_EMOJI_MIGRATION_SQL);
}

/** 0007 给 tasks 加侧栏时间线活动时间列，并以存量 updated_at 一次性回填基线。 */
function applyTaskTimelineActivityMigration(db: DatabaseSync): void {
  const existing = db.prepare(`PRAGMA table_info(tasks)`).all();
  const names = new Set(existing.map((entry) => entry.name));
  if (!names.has("timeline_activity_at")) {
    db.exec(TASK_TIMELINE_ACTIVITY_MIGRATION_SQL);
  }
}

/** 0006 给 tasks 加已读水位与自动未读活动版本两列。 */
function applyTaskReadWatermarkMigration(db: DatabaseSync): void {
  const existing = db.prepare(`PRAGMA table_info(tasks)`).all();
  const names = new Set(existing.map((entry) => entry.name));
  // 逐列判断，避免手工恢复/半途中断留下的单列状态让另一列永久缺失。
  if (!names.has("last_seen_activity_at")) {
    db.exec("ALTER TABLE tasks ADD COLUMN last_seen_activity_at INTEGER NOT NULL DEFAULT 0");
  }
  if (!names.has("unread_activity_at")) {
    db.exec("ALTER TABLE tasks ADD COLUMN unread_activity_at INTEGER");
  }
}

function adoptSchema(db: DatabaseSync): void {
  db.exec(TASK_INDEX_SCHEMA + AUTOMATION_SCHEMA + OFF_PEAK_SCHEMA);
  for (const [table, column, definition] of columns) {
    const existing = db.prepare(`PRAGMA table_info(${table})`).all();
    if (existing.some((entry) => entry.name === column)) continue;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    if (table === "automations" && column === "scheduled_run_count") {
      db.exec("UPDATE automations SET scheduled_run_count=run_count");
    }
  }
  db.exec(indexes);
  // 沿用已裁决的旧重复绑定保留策略，但不再吞掉权限/语法/磁盘等真实 SQL 错误。
  const duplicate = db
    .prepare(`SELECT 1 FROM off_peak_tasks WHERE ${activePredicate}
    GROUP BY workspace_key, session_id HAVING count(*)>1 LIMIT 1`)
    .get();
  if (!duplicate) db.exec(boundIndex);
}
