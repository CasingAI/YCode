import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { OFF_PEAK_DEFAULT_GROUP_ID } from "@zcode/shared";
import { createServiceLogger } from "../src/logger/serviceLogger.js";
import { getTasksIndexDatabasePath, setDataBaseDir } from "../src/paths.js";
import { AutomationRepo, CLAIM_STALE_MS } from "../src/session/automationRepo.js";
import { OffPeakTaskRepo } from "../src/session/offPeakTaskRepo.js";
import type { OffPeakServerClient } from "../src/session/offPeakServerClient.js";
import { OffPeakTaskService } from "../src/session/offPeakTaskService.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import { prepareAutomationStorage, prepareTasksIndexStorage } from "../src/storage-startup.js";

const modelSelection = { providerId: "provider-test", modelId: "model-test" };
const now = 60_000;

async function createFixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "ycode-automation-isolation-"));
  const dataBaseDir = join(home, "channel");
  const previousEnv = { ...process.env };
  for (const key of ["HOME", "USERPROFILE", "ZCODE_DESKTOP_HOME_DIR"]) process.env[key] = home;
  setDataBaseDir(dataBaseDir);
  const sharedPath = join(home, ".zcode", "v2", "tasks-index.sqlite");
  const independentPath = join(dataBaseDir, ".ycode", "v2", "tasks-index.sqlite");
  const automationPath = join(dataBaseDir, ".ycode", "v2", "automations.sqlite");
  const taskIndex = new TaskIndexRepo();
  const automation = new AutomationRepo();
  const scheduler = new AutomationRepo();
  const offPeak = new OffPeakTaskRepo();
  const offPeakScheduler = new OffPeakTaskRepo();
  t.after(async () => {
    for (const repo of [taskIndex, automation, scheduler, offPeak, offPeakScheduler]) repo.close();
    setDataBaseDir(null);
    for (const key of ["HOME", "USERPROFILE", "ZCODE_DESKTOP_HOME_DIR"]) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
    await rm(home, { recursive: true, force: true });
  });
  assert.equal(homedir(), home);
  return {
    workspacePath: join(home, "workspace"),
    dataBaseDir,
    sharedPath,
    independentPath,
    automationPath,
    taskIndex,
    automation,
    scheduler,
    offPeak,
    offPeakScheduler,
  };
}

async function seedLegacyIndex(path: string, workspacePath: string, suffix: string) {
  const legacyIndex = new TaskIndexRepo(path);
  await legacyIndex.syncTaskMeta({
    meta: {
      taskId: `session-${suffix}`,
      traceId: `trace-${suffix}`,
      title: `旧会话 ${suffix}`,
      workspacePath,
      mode: "yolo",
      createdAt: 1,
      updatedAt: 2,
    },
  });
  legacyIndex.close();
  const db = new DatabaseSync(path);
  try {
    db.prepare(
      `INSERT INTO automations (automation_id, cron_expr, prompt, workspace_key, workspace_path,
          next_run_at, created_at, updated_at)
       VALUES (?, '* * * * *', '旧任务', ?, ?, ?, 1, 1)`,
    ).run(`automation-${suffix}`, workspacePath, workspacePath, now - 1);
    db.prepare(
      `INSERT INTO automation_runs (run_id, automation_id, workspace_key, trigger, created_at, updated_at)
       VALUES (?, ?, ?, 'manual', 1, 1)`,
    ).run(`manual-${suffix}`, `automation-${suffix}`, workspacePath);
    db.prepare(
      `INSERT INTO off_peak_tasks (off_peak_task_id, server_ticket_id, prompt, permission_mode,
          workspace_key, workspace_path, status, schedulable, queued_at, model_selection, created_at, updated_at)
       VALUES (?, ?, '旧闲时任务', 'yolo', ?, ?, 'queued', 1, 1, ?, 1, 1)`,
    ).run(
      `offpeak-${suffix}`,
      `ticket-${suffix}`,
      workspacePath,
      workspacePath,
      JSON.stringify(modelSelection),
    );
  } finally {
    db.close();
  }
}

function assertLegacyQueue(path: string, suffix: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.deepEqual(
      db
        .prepare(
          "SELECT automation_id FROM automations WHERE enabled=1 AND running=0 AND next_run_at<=?",
        )
        .all(now)
        .map((row) => row.automation_id),
      [`automation-${suffix}`],
    );
    assert.deepEqual(
      db
        .prepare(
          "SELECT run_id FROM automation_runs WHERE trigger='manual' AND dispatch_status='claimed' AND attempts=0",
        )
        .all()
        .map((row) => row.run_id),
      [`manual-${suffix}`],
    );
    assert.deepEqual(
      db
        .prepare(
          "SELECT off_peak_task_id FROM off_peak_tasks WHERE status='queued' AND schedulable=1 AND claim_running=0",
        )
        .all()
        .map((row) => row.off_peak_task_id),
      [`offpeak-${suffix}`],
    );
    assert.equal(db.prepare("SELECT count(*) AS count FROM automations").get()?.count, 1);
    assert.equal(db.prepare("SELECT count(*) AS count FROM automation_runs").get()?.count, 1);
    assert.equal(db.prepare("SELECT count(*) AS count FROM off_peak_tasks").get()?.count, 1);
  } finally {
    db.close();
  }
}

test("Y Code 只列举和认领专用库的定时、延时、手动运行和闲时任务", async (t) => {
  const {
    workspacePath,
    sharedPath,
    independentPath,
    automationPath,
    taskIndex,
    automation,
    scheduler,
    offPeak,
    offPeakScheduler,
  } = await createFixture(t);
  await seedLegacyIndex(sharedPath, workspacePath, "shared");
  await seedLegacyIndex(independentPath, workspacePath, "independent");
  await prepareTasksIndexStorage(getTasksIndexDatabasePath(), () => {});
  const committedCounts: number[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    await prepareAutomationStorage(automationPath, (phase, migration) => {
      if (phase === "ready" && migration) committedCounts.push(migration.committedCount);
    });
  }
  assert.deepEqual(committedCounts, [1, 0]);

  assert.deepEqual(await automation.list(), []);
  assert.deepEqual(await scheduler.claimDue(now), []);
  assert.deepEqual(await scheduler.claimManualRuns(now), []);
  assert.deepEqual(await offPeak.list(), []);
  assert.deepEqual(await offPeakScheduler.claimDue(now), []);
  const suffix = getTasksIndexDatabasePath() === sharedPath ? "shared" : "independent";
  assert.equal(
    (await taskIndex.getTaskMeta({ workspacePath, taskId: `session-${suffix}` }))?.title,
    `旧会话 ${suffix}`,
  );

  const params = {
    title: "新任务",
    cronExpr: "* * * * *",
    prompt: "执行",
    workspacePath,
    recurring: true,
  };
  const scheduled = await automation.create(params, { nextRunAt: now - 1 });
  const delayed = await automation.create(
    { ...params, relativeDelayMinutes: 5, recurring: false },
    { nextRunAt: now - 1 },
  );
  const manual = await automation.create(params, { nextRunAt: null });
  const manualRun = await automation.runNow(manual.automationId, { now });
  assert.ok(manualRun);
  const offPeakTask = await offPeak.create(
    {
      title: "新闲时任务",
      prompt: "低峰执行",
      workspacePath,
      permissionMode: "yolo",
      modelSelection,
    },
    { schedulable: true, serverTicketId: "ticket-new", now },
  );

  assertLegacyQueue(sharedPath, "shared");
  assertLegacyQueue(independentPath, "independent");
  const due = await Promise.all([scheduler.claimDue(now), automation.claimDue(now)]);
  assert.deepEqual(
    due
      .flat()
      .map((task) => task.automationId)
      .sort(),
    [scheduled.automationId, delayed.automationId].sort(),
  );
  assert.deepEqual(await scheduler.claimManualRuns(now), []);
  const recoveredAt = now + CLAIM_STALE_MS + 1;
  const recovered = await Promise.all([
    scheduler.claimManualRuns(recoveredAt),
    automation.claimManualRuns(recoveredAt),
  ]);
  assert.deepEqual(
    recovered.flat().map(({ run }) => run.runId),
    [manualRun.run.runId],
  );
  const claimedOffPeak = await Promise.all([offPeakScheduler.claimDue(now), offPeak.claimDue(now)]);
  assert.deepEqual(
    claimedOffPeak.flat().map((task) => task.offPeakTaskId),
    [offPeakTask.offPeakTaskId],
  );

  scheduler.close();
  offPeakScheduler.close();
  assert.equal((await scheduler.getRun(manualRun.run.runId))?.attempts, 2);
  assert.equal(
    (await offPeakScheduler.get(offPeakTask.offPeakTaskId))?.serverTicketId,
    "ticket-new",
  );
  assert.deepEqual(await offPeakScheduler.claimDue(now), []);
  const db = new DatabaseSync(automationPath, { readOnly: true });
  try {
    assert.equal(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks'").get(),
      undefined,
    );
  } finally {
    db.close();
  }
});

test("专用库不能打开时不回退到共享队列，也拒绝把索引库初始化成调度库", async (t) => {
  const { workspacePath, sharedPath, automationPath, automation, offPeak } = await createFixture(t);
  await seedLegacyIndex(sharedPath, workspacePath, "shared");
  await mkdir(automationPath, { recursive: true });
  await assert.rejects(prepareAutomationStorage(automationPath, () => {}));
  await assert.rejects(automation.claimDue(now));
  await assert.rejects(offPeak.claimDue(now));
  await assert.rejects(
    prepareAutomationStorage(sharedPath, () => {}),
    /existing task database/,
  );
  assertLegacyQueue(sharedPath, "shared");
});

test("闲时列表用会话索引的最新标题，按工作区身份隔离并保留会话分组", async (t) => {
  const { workspacePath, taskIndex, offPeak } = await createFixture(t);
  const taskId = "session-title";
  const meta = {
    taskId,
    traceId: "trace-title",
    title: "原始标题",
    workspacePath,
    mode: "yolo" as const,
    createdAt: 1,
    updatedAt: 2,
  };
  const scope = { workspacePath, workspaceIdentity: "remote-same-path" };
  await taskIndex.syncTaskMeta({ meta: { ...meta, ...scope, title: "其他身份的标题" } });
  const task = await offPeak.create({
    title: "闲时任务",
    prompt: "低峰执行",
    workspacePath,
    boundSessionId: taskId,
    permissionMode: "yolo",
    modelSelection,
  });
  await taskIndex.syncTaskMeta({ meta: { ...meta, offPeakTaskId: task.offPeakTaskId } });
  let titlesAvailable = true;
  const service = new OffPeakTaskService({
    repo: offPeak,
    getSessionTitle: (workspaceKey, sessionId) => {
      if (!titlesAvailable) return Promise.reject(new Error("会话索引不可读"));
      return taskIndex.getTaskTitle(workspaceKey, sessionId);
    },
    client: {} as OffPeakServerClient,
    resolveCodingPlanSupport: async () => ({
      supported: false,
      reason: "provider_family_unselected",
    }),
    resolveTelemetryProviderName: async () => "",
    resolveModelSelection: async () => ({ ok: true, selection: modelSelection }),
    logger: createServiceLogger("automation-isolation-test"),
  });
  assert.equal((await service.list())[0]?.sessionTitle, "原始标题");
  const structure = await taskIndex.queryGroupedTaskViewStructure({
    workspaceScopes: [{ workspacePath }],
  });
  assert.ok(
    structure.members.some(
      (member) => member.taskId === taskId && member.groupId === OFF_PEAK_DEFAULT_GROUP_ID,
    ),
  );
  await taskIndex.syncTaskMeta({
    meta: { ...meta, title: "改名后标题", updatedAt: 3 },
    deleted: true,
  });
  assert.equal((await service.list())[0]?.sessionTitle, "改名后标题");
  titlesAvailable = false;
  const [taskWithoutTitle] = await service.list();
  assert.equal(taskWithoutTitle?.offPeakTaskId, task.offPeakTaskId);
  assert.equal(taskWithoutTitle?.sessionTitle, undefined);
});
