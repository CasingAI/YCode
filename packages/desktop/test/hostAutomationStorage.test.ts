import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Worker } from "node:worker_threads";
import type { DatabaseMigrationFacts } from "@zcode/shared";

async function prepareStorage(id: "tasks-index" | "automations", path: string, home: string) {
  const entry = new URL("../src/host/tasksStorageWorker.ts", import.meta.url).href;
  // 生产 Worker 使用已编译入口；源码测试需要在 Worker 内加载 TypeScript。
  const bootstrap = `import { tsImport } from ${JSON.stringify(import.meta.resolve("tsx/esm/api"))};
    await tsImport(${JSON.stringify(entry)}, ${JSON.stringify(entry)});`;
  const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(bootstrap)}`), {
    workerData: { id, path },
    execArgv: [],
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      ZCODE_DESKTOP_HOME_DIR: home,
      ZCODE_DATA_BASE_DIR: home,
    },
  });
  const messages: { type: string; phase?: string; migration?: DatabaseMigrationFacts }[] = [];
  worker.on("message", (message) => messages.push(message));
  const [code] = await once(worker, "exit");
  assert.equal(code, 0);
  assert.equal(messages.at(-1)?.type, "done");
  return messages.find((message) => message.phase === "ready")?.migration;
}

function tableNames(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name);
  } finally {
    db.close();
  }
}

test("Host Worker 为索引库和自动化专用库分别准备迁移账本", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "ycode-desktop-storage-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const indexPath = join(home, ".zcode", "v2", "tasks-index.sqlite");
  const automationPath = join(home, ".ycode", "v2", "automations.sqlite");

  assert.equal((await prepareStorage("tasks-index", indexPath, home))?.kind, "initialize");
  assert.ok(tableNames(indexPath).includes("tasks_schema_migration"));
  assert.ok(!tableNames(indexPath).includes("automation_schema_migration"));
  assert.equal((await prepareStorage("automations", automationPath, home))?.committedCount, 1);
  assert.deepEqual(tableNames(automationPath).sort(), [
    "automation_runs",
    "automation_schema_migration",
    "automations",
    "off_peak_tasks",
  ]);
  assert.deepEqual(await prepareStorage("automations", automationPath, home), {
    kind: "none",
    executedCount: 0,
    committedCount: 0,
    lastAppliedMigrationId: "0001_automation_schema",
  });
});
