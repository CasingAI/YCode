import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createChatDbTaskBackfill } from "../src/session/chatDbTaskBackfill.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import { setDataBaseDir } from "../src/paths.js";
import type { ZCodeTaskMeta } from "../src/session/zcodeTaskService.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");

interface ChatDbSeedRow {
  id: string;
  directory: string;
  title?: string;
  titleSource?: string;
  taskType?: string;
  workspaceId?: string;
  parentId?: string;
  timeArchived?: number;
  timeCreated: number;
  timeUpdated: number;
  timelineActivityAt?: number;
}

/** 建出回填 SELECT 用到的 sessions 列；列名与 CLI session-store 的真实 schema 一致。 */
function createChatDatabase(path: string, rows: ChatDbSeedRow[]): void {
  const database = new DatabaseSync(path);
  try {
    database.exec(`
      CREATE TABLE IF NOT EXISTS session (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        workspace_id TEXT,
        parent_id TEXT,
        trace_id TEXT,
        task_type TEXT NOT NULL,
        slug TEXT NOT NULL,
        directory TEXT NOT NULL,
        title TEXT NOT NULL,
        title_source TEXT,
        version TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        time_archived INTEGER,
        timeline_activity_at INTEGER
      );
    `);
    const insert = database.prepare(`
      INSERT INTO session (
        id, project_id, workspace_id, parent_id, trace_id, task_type, slug,
        directory, title, title_source, version,
        time_created, time_updated, time_archived, timeline_activity_at
      ) VALUES (
        ?, 'proj', ?, ?, NULL, ?, 'slug',
        ?, ?, ?, 'v1',
        ?, ?, ?, ?
      );
    `);
    for (const row of rows) {
      insert.run(
        row.id,
        row.workspaceId ?? null,
        row.parentId ?? null,
        row.taskType ?? "interactive",
        row.directory,
        row.title ?? "",
        row.titleSource ?? null,
        row.timeCreated,
        row.timeUpdated,
        row.timeArchived ?? null,
        row.timelineActivityAt ?? null,
      );
    }
  } finally {
    database.close();
  }
}

async function withBackfill<T>(
  rows: ChatDbSeedRow[],
  run: (context: {
    repo: TaskIndexRepo;
    backfill: (path?: string) => ReturnType<
      ReturnType<typeof createChatDbTaskBackfill>["run"]
    >;
    emitted: ZCodeTaskMeta[];
    chatDbPath: string;
  }) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "zcode-chat-db-backfill-"));
  setDataBaseDir(dir);
  const chatDbPath = join(dir, "db.sqlite");
  createChatDatabase(chatDbPath, rows);
  const repo = new TaskIndexRepo(join(dir, "tasks.sqlite"));
  const emitted: ZCodeTaskMeta[] = [];
  const { run: backfillRun } = createChatDbTaskBackfill({
    taskIndexRepo: repo,
    emitTaskListChanged: (meta) => emitted.push(meta),
  });
  try {
    return await run({
      repo,
      backfill: (path) => backfillRun(path ?? chatDbPath),
      emitted,
      chatDbPath,
    });
  } finally {
    // Windows 上打开中的 sqlite 文件无法删除：先关私有索引库再清理临时目录。
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function meta(params: {
  taskId: string;
  workspacePath: string;
  title?: string;
  createdAt?: number;
  updatedAt?: number;
}): ZCodeTaskMeta {
  const now = Date.now();
  return {
    taskId: params.taskId,
    traceId: `zcode-${params.taskId}`,
    title: params.title ?? `任务 ${params.taskId}`,
    workspacePath: params.workspacePath,
    createdAt: params.createdAt ?? now,
    updatedAt: params.updatedAt ?? now,
    mode: "build",
    provider: "glm",
  };
}

test("回填未打开工作区的历史会话并按工作区各发一次广播", async () => {
  const base = 1_700_000_000_000;
  await withBackfill(
    [
      {
        id: "s-a1",
        directory: "/proj/a",
        title: "修复启动崩溃",
        timeCreated: base,
        timeUpdated: base + 10,
      },
      {
        id: "s-a2",
        directory: "/proj/a",
        timeCreated: base,
        timeUpdated: base + 20,
        timelineActivityAt: base + 30,
      },
      {
        id: "s-b1",
        directory: "/proj/b",
        title: "自定义标题",
        titleSource: "custom",
        parentId: "s-b0",
        timeCreated: base,
        timeUpdated: base + 5,
      },
      // 子代理、已归档、远端会话都不属于本地枚举范围。
      {
        id: "s-sub",
        directory: "/proj/a",
        taskType: "subagent_child",
        timeCreated: base,
        timeUpdated: base + 1,
      },
      {
        id: "s-arc",
        directory: "/proj/b",
        timeArchived: base + 2,
        timeCreated: base,
        timeUpdated: base + 2,
      },
      {
        id: "s-remote",
        directory: "/srv/app",
        workspaceId: "ws-1",
        timeCreated: base,
        timeUpdated: base + 3,
      },
    ],
    async ({ repo, backfill, emitted }) => {
      const result = await backfill();
      assert.deepEqual(result, { scanned: 3, created: 3 });

      const workspaceA = await repo.listTaskMetas({ workspacePath: "/proj/a" });
      assert.deepEqual(
        workspaceA.map((meta) => meta.taskId).sort(),
        ["s-a1", "s-a2"],
      );
      assert.equal(workspaceA.every((meta) => meta.provider === "glm" && meta.mode === "build"), true);
      const emptyTitle = workspaceA.find((meta) => meta.taskId === "s-a2")!;
      assert.equal(emptyTitle.title, "New session");
      assert.equal(emptyTitle.timelineActivityAt, base + 30);

      const custom = (await repo.listTaskMetas({ workspacePath: "/proj/b" }))[0];
      assert.equal(custom.title, "自定义标题");
      assert.equal(custom.titleOverridden, true);
      assert.equal(custom.forkedFromTaskId, "s-b0");

      // 每个工作区一条代表广播：/proj/a 取最新更新的 s-a2，/proj/b 取 s-b1。
      assert.deepEqual(
        emitted.map((meta) => meta.taskId).sort(),
        ["s-a2", "s-b1"],
      );
    },
  );
});

test("重复回填与官方新增会话：insert-if-missing 不产生重复行", async () => {
  const base = 1_700_000_000_000;
  await withBackfill(
    [{ id: "s-1", directory: "/proj/a", title: "第一条", timeCreated: base, timeUpdated: base }],
    async ({ repo, backfill, chatDbPath }) => {
      assert.deepEqual(await backfill(), { scanned: 1, created: 1 });
      assert.deepEqual(await backfill(), { scanned: 1, created: 0 });

      // 官方在 Y Code 关闭期间新增会话：下次启动回填可见（同一张表追加行）。
      createChatDatabase(chatDbPath, [
        { id: "s-2", directory: "/proj/a", title: "官方新会话", timeCreated: base, timeUpdated: base + 1 },
      ]);
      assert.deepEqual(await backfill(), { scanned: 2, created: 1 });
      const rows = await repo.listTaskMetas({ workspacePath: "/proj/a" });
      assert.equal(rows.length, 2);
    },
  );
});

test("回填不覆盖本地置顶、手动标题与删除 tombstone", async () => {
  const base = 1_700_000_000_000;
  await withBackfill(
    [
      {
        id: "s-pin",
        directory: "/proj/a",
        title: "官方标题",
        timeCreated: base,
        timeUpdated: base,
      },
      {
        id: "s-del",
        directory: "/proj/a",
        title: "已删除",
        timeCreated: base,
        timeUpdated: base,
      },
    ],
    async ({ repo, backfill }) => {
      await repo.syncTaskMeta({
        meta: meta({ taskId: "s-pin", workspacePath: "/proj/a", title: "本地标题" }),
        pinned: true,
      });
      await repo.syncTaskMeta({
        meta: meta({ taskId: "s-del", workspacePath: "/proj/a" }),
        deleted: true,
      });

      const result = await backfill();
      assert.deepEqual(result, { scanned: 2, created: 0 });

      const pinned = await repo.listTaskMetas({ workspacePath: "/proj/a", pinned: true });
      assert.deepEqual(
        pinned.map((meta) => [meta.taskId, meta.title]),
        [["s-pin", "本地标题"]],
      );
      assert.equal(await repo.getTaskMeta({ workspacePath: "/proj/a", taskId: "s-del" }), null);
    },
  );
});

test("聊天库缺失或表缺失时跳过且不抛错", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zcode-chat-db-backfill-missing-"));
  setDataBaseDir(dir);
  const repo = new TaskIndexRepo(join(dir, "tasks.sqlite"));
  const { run } = createChatDbTaskBackfill({ taskIndexRepo: repo, emitTaskListChanged: () => {} });
  try {
    assert.deepEqual(await run(join(dir, "not-exist.sqlite")), { scanned: 0, created: 0 });

    // 有库无 session 表（官方旧格式或异常库）同样跳过。
    const emptyDb = new DatabaseSync(join(dir, "empty.sqlite"));
    emptyDb.exec("CREATE TABLE other (id TEXT)");
    emptyDb.close();
    assert.deepEqual(await run(join(dir, "empty.sqlite")), { scanned: 0, created: 0 });
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("同一路径的并发回填合并为一次枚举", async () => {
  const base = 1_700_000_000_000;
  await withBackfill(
    [{ id: "s-1", directory: "/proj/a", title: "并发", timeCreated: base, timeUpdated: base }],
    async ({ repo, backfill, emitted }) => {
      const [first, second] = await Promise.all([backfill(), backfill()]);
      assert.deepEqual(first, { scanned: 1, created: 1 });
      assert.deepEqual(second, { scanned: 1, created: 1 });
      // 两次调用共享同一次枚举结果：行不会重复插入，广播也只发一次。
      assert.equal(emitted.length, 1);
      assert.equal((await repo.listTaskMetas({ workspacePath: "/proj/a" })).length, 1);
    },
  );
});
