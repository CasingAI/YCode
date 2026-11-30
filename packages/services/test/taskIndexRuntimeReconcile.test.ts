import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Emitter } from "@zcode/rpc";
import {
  resolveWorkspaceKey,
  type SessionSummary,
  type ZCodeSessionStateSnapshot,
  type ZCodeWorkspaceEvent,
} from "@zcode/shared";
import { sessionsIndexTopic, V4_WIRE_PROTOCOL_VERSION } from "@zcode/shared/zcode-protocol-v4";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import { setDataBaseDir } from "../src/paths.js";
import type { IZCodeAgentService } from "../src/zcode-agent/zcodeAgent.js";
import { createZCodeTaskIndexSyncer } from "../src/zcode-agent/zcodeTaskIndexSyncer.js";

const WORKSPACE_PATH = "/example/reconcile-workspace";
const WORKSPACE_KEY = resolveWorkspaceKey({ workspacePath: WORKSPACE_PATH });
const INDEX_TOPIC = sessionsIndexTopic(WORKSPACE_KEY);

function buildSummary(sessionId: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId,
    workspaceId: WORKSPACE_KEY,
    title: `会话 ${sessionId}`,
    phase: "completedSuccess",
    sessionEnded: true,
    hasBackgroundWork: false,
    lastActivityAt: 2_000,
    createdAt: 1_000,
    ...overrides,
  };
}

function buildSnapshot(sessionId: string, title: string): ZCodeSessionStateSnapshot {
  return {
    session: {
      sessionId,
      title,
      sessionKind: "primary",
      workspace: { workspacePath: WORKSPACE_PATH },
      createdAt: 1_000,
      updatedAt: 2_000,
      mode: "build",
      status: "completed",
    },
    runtime: { activeTurnId: undefined, activeTurnKind: undefined },
    settings: {
      thoughtLevel: { current: "high" },
      model: { current: "test-model" },
    },
    projection: { lastError: undefined, target: undefined },
    messages: [],
  } as unknown as ZCodeSessionStateSnapshot;
}

interface Harness {
  syncer: ReturnType<typeof createZCodeTaskIndexSyncer>;
  repo: TaskIndexRepo;
  events: ZCodeWorkspaceEvent[];
  indexSubscribeCount: { value: number };
  lastIndexSubscriptionId: { value: string };
  fireIndexSnapshot: (sessions: SessionSummary[], failSeedFor?: Set<string>) => Promise<void>;
  fireRuntimeAvailable: (generation: number) => void;
  readSnapshots: Map<string, ZCodeSessionStateSnapshot>;
}

async function withHarness(
  run: (harness: Harness) => Promise<void>,
  options: { reconcileIntervalMs?: number } = {},
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "zcode-task-reconcile-"));
  setDataBaseDir(dir);
  const repo = new TaskIndexRepo(join(dir, "tasks.sqlite"));

  const lifecycleEmitter = new Emitter<{
    state: "available" | "unavailable";
    workspaceKey: string;
    workspacePath: string;
    runtimeIdentity: { generation: number };
  }>();
  const restartedEmitter = new Emitter<{ workspaceKey: string }>();
  const indexFrameEmitter = new Emitter<unknown>();
  const configFrameEmitter = new Emitter<unknown>();
  const events: ZCodeWorkspaceEvent[] = [];
  const indexSubscribeCount = { value: 0 };
  const lastIndexSubscriptionId = { value: "" };
  const readSnapshots = new Map<string, ZCodeSessionStateSnapshot>();
  // 模拟「种子曾静默失败」：指定会话的首次种子抛错，之后透传真 repo。
  let failSeedNext = new Set<string>();

  const realSeed = repo.seedTaskMetaIfMissing.bind(repo);
  const repoForSyncer = {
    seedTaskMetaIfMissing: async (meta: Parameters<TaskIndexRepo["seedTaskMetaIfMissing"]>[0]) => {
      if (failSeedNext.has(meta.taskId)) {
        failSeedNext.delete(meta.taskId);
        throw new Error("seed forced failure");
      }
      return realSeed(meta);
    },
    applyAgentPatch: repo.applyAgentPatch.bind(repo),
    syncTaskMeta: repo.syncTaskMeta.bind(repo),
    syncTaskMetaAtGroupedTop: repo.syncTaskMetaAtGroupedTop.bind(repo),
    updateTaskState: repo.updateTaskState.bind(repo),
    getTaskMeta: repo.getTaskMeta.bind(repo),
    listTaskMetas: repo.listTaskMetas.bind(repo),
  } as unknown as TaskIndexRepo;

  const agentService = {
    subscribeSessionsIndexV4: async () => {
      indexSubscribeCount.value += 1;
      lastIndexSubscriptionId.value = `sub-index-${indexSubscribeCount.value}`;
      return {
        ack: {
          subscriptionId: lastIndexSubscriptionId.value,
          mode: "snapshot",
          logEpoch: "epoch-1",
        },
      };
    },
    subscribeWorkspaceConfigV4: async () => {
      return {
        ack: {
          subscriptionId: `sub-config-${indexSubscribeCount.value}`,
          mode: "snapshot",
          logEpoch: "epoch-1",
        },
      };
    },
    unsubscribeSessionsIndexV4: async () => {},
    unsubscribeWorkspaceConfigV4: async () => {},
    resyncSessionsIndexV4: async () => {
      return {
        ack: {
          subscriptionId: lastIndexSubscriptionId.value,
          mode: "snapshot",
          logEpoch: "epoch-1",
        },
      };
    },
    resyncWorkspaceConfigV4: async () => {
      return { ack: { subscriptionId: "", mode: "snapshot", logEpoch: "epoch-1" } };
    },
    onDynamicSessionsIndexFrame: () => indexFrameEmitter.event,
    onDynamicWorkspaceConfigFrame: () => configFrameEmitter.event,
    onAgentRuntimeLifecycle: lifecycleEmitter.event,
    onAgentRuntimeRestarted: restartedEmitter.event,
    readSession: async (params: { sessionId: string }) => {
      const snapshot = readSnapshots.get(params.sessionId);
      if (!snapshot) throw new Error("session not found");
      return snapshot;
    },
  } as unknown as IZCodeAgentService;

  const syncer = createZCodeTaskIndexSyncer({
    agentService,
    taskIndexRepo: repoForSyncer,
    ...(options.reconcileIntervalMs !== undefined
      ? { reconcileIntervalMs: options.reconcileIntervalMs }
      : {}),
  });
  const workspaceSubscription = syncer.onDynamicWorkspaceEvent(WORKSPACE_KEY)((event) => {
    if (event.type === "workspace_task_list_changed") events.push(event);
  });

  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 25));
  const fireIndexSnapshot = async (
    sessions: SessionSummary[],
    failSeedFor?: Set<string>,
  ): Promise<void> => {
    failSeedNext = failSeedFor ?? new Set();
    indexFrameEmitter.fire({
      wireVersion: V4_WIRE_PROTOCOL_VERSION,
      kind: "complete",
      deliveryKind: "initial",
      logicalFrameId: `frame-${indexSubscribeCount.value}`,
      logicalFrameOrdinal: 1,
      topic: INDEX_TOPIC,
      subscriptionId: lastIndexSubscriptionId.value,
      frame: {
        topic: INDEX_TOPIC,
        subscriptionId: lastIndexSubscriptionId.value,
        fromSeq: 0,
        toSeq: 1,
        sentAt: Date.now(),
        payload: {
          kind: "snapshot",
          snapshot: {
            protocolVersion: 1,
            workspaceId: WORKSPACE_KEY,
            logEpoch: "epoch-1",
            sessions,
          },
        },
      },
    });
    await flush();
  };

  try {
    await run({
      syncer,
      repo,
      events,
      indexSubscribeCount,
      lastIndexSubscriptionId,
      fireIndexSnapshot,
      fireRuntimeAvailable: (generation) => {
        lifecycleEmitter.fire({
          state: "available",
          workspaceKey: WORKSPACE_KEY,
          workspacePath: WORKSPACE_PATH,
          runtimeIdentity: { generation },
        });
      },
      readSnapshots,
    });
  } finally {
    workspaceSubscription.dispose();
    syncer.disposeAll();
    indexFrameEmitter.dispose();
    configFrameEmitter.dispose();
    lifecycleEmitter.dispose();
    restartedEmitter.dispose();
    repo.close();
    setDataBaseDir(null);
    await rm(dir, { recursive: true, force: true });
  }
}

test("seedTaskMetaIfMissing 区分新插入与已存在", async () => {
  await withHarness(async ({ repo }) => {
    const first = await repo.seedTaskMetaIfMissing({
      taskId: "task-seed-a",
      traceId: "trace-a",
      title: "基线标题",
      workspacePath: WORKSPACE_PATH,
      mode: "build",
      provider: "glm",
      createdAt: 1_000,
      updatedAt: 2_000,
    });
    assert.equal(first.created, true, "首插必须报告 created=true");

    const second = await repo.seedTaskMetaIfMissing({
      taskId: "task-seed-a",
      traceId: "trace-a",
      title: "种子想覆盖的标题",
      workspacePath: WORKSPACE_PATH,
      mode: "build",
      provider: "glm",
      createdAt: 1_000,
      updatedAt: 3_000,
    });
    assert.equal(second.created, false, "重复种子必须报告 created=false");
    assert.equal(second.meta.title, "基线标题", "已存在行不得被种子基线覆盖");
  });
});

test("Fork 补行：resyncSessionRow 回源写行并广播 task_created", async () => {
  await withHarness(async ({ syncer, repo, events, readSnapshots }) => {
    readSnapshots.set("sess-fork-child", buildSnapshot("sess-fork-child", "Fork of 父会话"));
    await syncer.resyncSessionRow(
      { workspacePath: WORKSPACE_PATH, sessionId: "sess-fork-child" },
      "fork.committed",
      { moveGroupedTaskToTop: true },
    );
    const meta = await repo.getTaskMeta({
      workspacePath: WORKSPACE_PATH,
      taskId: "sess-fork-child",
    });
    assert.ok(meta, "Fork 补行必须写 tasks-index 行");
    assert.equal(meta?.title, "Fork of 父会话");
    const created = events.find(
      (event) =>
        event.reason === "task_created" &&
        event.type === "workspace_task_list_changed" &&
        event.taskId === "sess-fork-child",
    );
    assert.ok(created, "Fork 补行必须广播 task_created");
  });
});

test("周期对账：fresh snapshot 补齐基线缺行并广播，已存在行不重复广播", async () => {
  await withHarness(async ({ syncer, repo, events, fireIndexSnapshot, fireRuntimeAvailable }) => {
    syncer.ensureWorkspaceSubscription({ workspacePath: WORKSPACE_PATH });
    fireRuntimeAvailable(1);
    // 首帧：sess-1 种子成功；sess-2 种子被强制失败——基线里已有它，sqlite 无行。
    await fireIndexSnapshot([buildSummary("sess-1"), buildSummary("sess-2")], new Set(["sess-2"]));
    assert.equal(
      events.filter((event) => event.reason === "task_created").length,
      0,
      "首帧种子必须保持静默",
    );
    assert.ok(await repo.getTaskMeta({ workspacePath: WORKSPACE_PATH, taskId: "sess-1" }));
    assert.equal(
      await repo.getTaskMeta({ workspacePath: WORKSPACE_PATH, taskId: "sess-2" }),
      null,
      "前置条件：sess-2 行缺失",
    );

    // runtime 换代 → 重订 → fresh snapshot（基线里 sess-1/sess-2 都在，无 became-visible）。
    fireRuntimeAvailable(2);
    await fireIndexSnapshot([buildSummary("sess-1"), buildSummary("sess-2")]);
    assert.ok(
      await repo.getTaskMeta({ workspacePath: WORKSPACE_PATH, taskId: "sess-2" }),
      "对账必须补齐基线缺行",
    );
    const createdEvents = events.filter(
      (event) => event.reason === "task_created" && event.type === "workspace_task_list_changed",
    );
    assert.equal(createdEvents.length, 1, "只有本轮新插入的行广播 task_created");
    assert.equal(
      createdEvents[0]?.type === "workspace_task_list_changed" ? createdEvents[0].taskId : "",
      "sess-2",
    );
  });
});

test("周期对账 tick：dormant 不订阅，live workspace 会被重订", async () => {
  await withHarness(
    async ({ syncer, indexSubscribeCount, fireRuntimeAvailable }) => {
      syncer.ensureWorkspaceSubscription({ workspacePath: WORKSPACE_PATH });
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(indexSubscribeCount.value, 0, "dormant 占位在 runtime available 前不得发起订阅");
      fireRuntimeAvailable(1);
      await new Promise((resolve) => setTimeout(resolve, 25));
      const afterAvailable = indexSubscribeCount.value;
      assert.ok(afterAvailable >= 2, "available 后必须建立 sessions-index + config 订阅");
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.ok(
        indexSubscribeCount.value > afterAvailable,
        "周期对账 tick 必须对 live workspace 重订 sessions-index",
      );
    },
    { reconcileIntervalMs: 20 },
  );
});
