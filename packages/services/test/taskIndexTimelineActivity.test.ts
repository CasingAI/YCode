import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ZCodeTaskMeta } from "@zcode/shared";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import { setDataBaseDir } from "../src/paths.js";

function buildMeta(
  taskId: string,
  createdAt: number,
  updatedAt: number,
  timelineActivityAt?: number,
): ZCodeTaskMeta {
  return {
    taskId,
    traceId: `trace-${taskId}`,
    workspacePath: "/example/workspace",
    title: taskId,
    mode: "build",
    provider: "glm",
    createdAt,
    updatedAt,
    ...(timelineActivityAt !== undefined ? { timelineActivityAt } : {}),
  };
}

test("timelineActivityAt 镜像单调：缺失与更旧值都不覆盖已有值", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zcode-task-timeline-"));
  setDataBaseDir(dir);
  const repo = new TaskIndexRepo(join(dir, "tasks.sqlite"));
  try {
    await repo.syncTaskMeta({ meta: buildMeta("task-a", 1_000, 5_000, 4_000) });
    // 缺失时间线字段的快照不得冲掉已有镜像（旧 Agent / 旧快照兼容）。
    await repo.syncTaskMeta({ meta: buildMeta("task-a", 1_000, 6_000) });
    const afterMissing = await repo.queryTaskList({
      provider: "glm",
      workspaceScopes: [{ workspacePath: "/example/workspace" }],
      kind: "active",
    });
    assert.equal(afterMissing.items[0]?.timelineActivityAt, 4_000);
    // 更旧的时间线值同样不得回退。
    await repo.syncTaskMeta({ meta: buildMeta("task-a", 1_000, 6_500, 2_000) });
    const afterOlder = await repo.queryTaskList({
      provider: "glm",
      workspaceScopes: [{ workspacePath: "/example/workspace" }],
      kind: "active",
    });
    assert.equal(afterOlder.items[0]?.timelineActivityAt, 4_000);
    // 新确认时间可正常推进。
    await repo.syncTaskMeta({ meta: buildMeta("task-a", 1_000, 7_000, 6_800) });
    const afterNewer = await repo.queryTaskList({
      provider: "glm",
      workspaceScopes: [{ workspacePath: "/example/workspace" }],
      kind: "active",
    });
    assert.equal(afterNewer.items[0]?.timelineActivityAt, 6_800);
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("queryTaskList 在 LIMIT 前按有效时间线时间排序（min 语义）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zcode-task-timeline-page-"));
  setDataBaseDir(dir);
  const repo = new TaskIndexRepo(join(dir, "tasks.sqlite"));
  try {
    // 流式会话：通用 updatedAt 已推进到 9000，但时间线停在 2000。
    await repo.syncTaskMeta({ meta: buildMeta("streaming", 1_000, 9_000, 2_000) });
    await repo.syncTaskMeta({ meta: buildMeta("idle-recent", 1_000, 5_000, 5_000) });
    const page = await repo.queryTaskList({
      provider: "glm",
      workspaceScopes: [{ workspacePath: "/example/workspace" }],
      kind: "active",
      limit: 1,
    });
    // 若 SQL 先按 updated_at 取页，流式会话会占住第一页；必须按有效时间线时间选页。
    assert.equal(page.items[0]?.taskId, "idle-recent");
    assert.equal(page.total, 2);
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("applyAgentPatch 携带时间线时间时单调推进且不回退", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zcode-task-timeline-patch-"));
  setDataBaseDir(dir);
  const repo = new TaskIndexRepo(join(dir, "tasks.sqlite"));
  try {
    await repo.syncTaskMeta({ meta: buildMeta("task-patch", 1_000, 5_000, 4_000) });
    const older = await repo.applyAgentPatch({
      workspacePath: "/example/workspace",
      taskId: "task-patch",
      patch: { updatedAt: 6_000, timelineActivityAt: 2_000 },
    });
    assert.equal(older?.timelineActivityAt, 4_000);
    const newer = await repo.applyAgentPatch({
      workspacePath: "/example/workspace",
      taskId: "task-patch",
      patch: { updatedAt: 7_000, timelineActivityAt: 6_500 },
    });
    assert.equal(newer?.timelineActivityAt, 6_500);
    // 不带时间线字段的补丁保留已有镜像。
    const without = await repo.applyAgentPatch({
      workspacePath: "/example/workspace",
      taskId: "task-patch",
      patch: { updatedAt: 8_000 },
    });
    assert.equal(without?.timelineActivityAt, 6_500);
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});
