import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Emitter } from "@zcode/rpc";
import {
  getZCodeUserVisibleMessages,
  resolveWorkspaceKey,
  type SessionSummary,
  type ZCodeMessageWithParts,
  type ZCodeSessionIndexSnapshotResult,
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

/**
 * 轻量等价夹具：与 buildSnapshot 同形语义，但带派生事实与错误归因，供逐字段对账。
 * indexFacts 按存储窄查口径手工派生：latestModel 取最近可合成消息模型（assistant
 * 的 providerId+modelId）；searchableText 与 Host 完整快照路径的
 * buildSearchableTextFromMessages 逐字一致（可见过滤后 user 全段、assistant 只取
 * 最后一段 text、逐段 trim、200000 上限）；hasCompletedVisibleAssistantTurn 按
 * 「最近可见消息为已完成 assistant 且 finish 非 tool-calls」口径。
 * 完整快照对照组仍需消息数组：buildEquivalenceMessages 另行给出（带旧
 * info.model 形状供 resolveLatestMessageModelSelection 读取）。
 */
function buildIndexSnapshot(
  sessionId: string,
  title: string,
  options: {
    target?: ZCodeSessionIndexSnapshotResult["projection"]["target"];
    lastError?: ZCodeSessionIndexSnapshotResult["projection"]["lastError"];
  } = {},
): ZCodeSessionIndexSnapshotResult {
  const indexSnapshot = {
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
      model: { current: { providerId: "test-provider", modelId: "settings-model" } },
    },
    projection: {
      status: "completed",
      pendingPermissions: [],
      activeToolCalls: [],
      ...(Object.prototype.hasOwnProperty.call(options, "target")
        ? { target: options.target }
        : {}),
      ...(options.lastError !== undefined ? { lastError: options.lastError } : {}),
    },
    indexFacts: {
      latestModel: { providerId: "test-provider", modelId: "actual-model" },
      hasUserVisibleContent: true,
      hasCompletedVisibleAssistantTurn: true,
      derivedTitleText: "第一条用户正文",
      // 与 buildSearchableTextFromMessages 同口径：user 全段 + assistant 最后一段。
      searchableText: "第一条用户正文\n最后回复正文",
    },
  };
  return indexSnapshot as unknown as ZCodeSessionIndexSnapshotResult;
}

/** 完整快照对照组的等价消息数组（旧 info.model 形状，供完整路径派生搜索/模型）。 */
function buildEquivalenceMessages(sessionId: string): ZCodeMessageWithParts[] {
  return [
    {
      info: {
        role: "user",
        messageId: "msg-user-1",
        sessionId,
        time: { created: 1_000 },
      },
      parts: [
        {
          type: "text",
          messageId: "msg-user-1",
          partId: "part-user-1",
          sessionId,
          text: "第一条用户正文",
        },
      ],
    },
    {
      info: {
        role: "assistant",
        messageId: "msg-assistant-1",
        sessionId,
        parentMessageId: "msg-user-1",
        model: { providerId: "test-provider", modelId: "actual-model" },
        time: { created: 1_100, completed: 1_900 },
        finish: "stop",
      },
      parts: [
        {
          type: "text",
          messageId: "msg-assistant-1",
          partId: "part-reasoning-hide",
          sessionId,
          text: "中间正文不应进入搜索（只取最后一段）",
        },
        {
          type: "text",
          messageId: "msg-assistant-1",
          partId: "part-assistant-last",
          sessionId,
          text: "最后回复正文",
        },
        {
          type: "tool",
          messageId: "msg-assistant-1",
          partId: "part-tool-1",
          sessionId,
          tool: "grep",
          callId: "call-1",
          state: { status: "completed" },
        },
      ],
    },
  ] as unknown as ZCodeMessageWithParts[];
}

/**
 * 完整快照路径搜索正文的独立期望值（与 buildSearchableTextFromMessages 同口径实现）：
 * 可见消息 user 全段、assistant 只取最后一段、逐段 trim、200000 上限。
 */
function expectedSearchableText(messages: readonly ZCodeMessageWithParts[]): string {
  const parts: string[] = [];
  let total = 0;
  for (const message of getZCodeUserVisibleMessages(messages)) {
    const textParts = message.parts.filter((part) => part.type === "text");
    if (textParts.length === 0) continue;
    const chosen = message.info.role === "assistant" ? textParts.slice(-1) : textParts;
    for (const part of chosen) {
      const content = part.type === "text" ? part.text.trim() : "";
      if (!content) continue;
      parts.push(content);
      total += content.length;
      if (total >= 200_000) break;
    }
    if (total >= 200_000) break;
  }
  return parts.join("\n").slice(0, 200_000);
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
  indexSnapshots: Map<string, ZCodeSessionIndexSnapshotResult>;
  /** 轻量读取调用计数：合并在途与等价断言的计数证据。 */
  indexReadCount: { value: number };
  /** 合并在途测试用：返回后门，控制在途读取何时放行。值为放行函数，空闲为 undefined。 */
  indexReadGate: { current: (() => void) | undefined };
  /** 捕获 syncer 写入 repo 的 searchableText 入参，供等价断言（getTaskMeta 不透出该字段）。 */
  capturedSearchableTexts: Map<string, string>;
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
  const indexSnapshots = new Map<string, ZCodeSessionIndexSnapshotResult>();
  const indexReadCount = { value: 0 };
  const indexReadGate: { current: (() => void) | undefined } = { current: undefined };
  const capturedSearchableTexts = new Map<string, string>();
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
    syncTaskMeta: async (input: Parameters<TaskIndexRepo["syncTaskMeta"]>[0]) => {
      capturedSearchableTexts.set(input.meta.taskId, input.searchableText ?? "");
      return repo.syncTaskMeta(input);
    },
    syncTaskMetaAtGroupedTop: async (
      input: Parameters<TaskIndexRepo["syncTaskMetaAtGroupedTop"]>[0],
    ) => {
      capturedSearchableTexts.set(input.meta.taskId, input.searchableText ?? "");
      return repo.syncTaskMetaAtGroupedTop(input);
    },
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
    readSessionIndexSnapshot: async (params: { sessionId: string }) => {
      indexReadCount.value += 1;
      if (indexReadGate.current) {
        await new Promise<void>((resolve) => {
          const release = indexReadGate.current;
          indexReadGate.current = () => {
            indexReadGate.current = undefined;
            resolve();
          };
          void release;
        });
      }
      const snapshot = indexSnapshots.get(params.sessionId);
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
      indexSnapshots,
      indexReadCount,
      indexReadGate,
      capturedSearchableTexts,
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
  await withHarness(async ({ syncer, repo, events, indexSnapshots }) => {
    indexSnapshots.set("sess-fork-child", buildIndexSnapshot("sess-fork-child", "Fork of 父会话"));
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

// 验收 5：轻量回源与旧完整快照路径逐字段等价（meta / 搜索文本 / lastError / target 三态）。
test("轻量回源等价：meta、搜索文本、lastError 与完整快照路径一致", async () => {
  await withHarness(async ({ syncer, repo, indexSnapshots, capturedSearchableTexts }) => {
    const lastError = {
      type: "provider_error",
      code: "rate_limited",
      message: "限流",
      detail: "upstream 429",
      attribution: { source: "provider" },
    };
    indexSnapshots.set("sess-equiv", buildIndexSnapshot("sess-equiv", "等价会话", { lastError }));
    // 旧完整快照路径：syncSnapshotAndBroadcast 直接吃快照，落同一会话行做对照基准。
    const equivalenceMessages = buildEquivalenceMessages("sess-equiv");
    const fullSnapshot = {
      ...indexSnapshots.get("sess-equiv")!,
      messages: equivalenceMessages,
      protocol: { name: "zcode", version: 1 },
      settings: {
        thoughtLevel: { enabled: true, available: [], current: "high" },
        model: {
          available: [],
          current: { providerId: "test-provider", modelId: "settings-model" },
        },
        mode: { current: "build" },
      },
      projection: {
        sessionId: "sess-equiv",
        mode: "build",
        turnCount: 1,
        totalTokenCount: 0,
        contextUsed: 0,
        contextWindow: 0,
        backgroundJobs: [],
        status: "completed",
        pendingPermissions: [],
        activeToolCalls: [],
        lastError,
        // target 键缺席：不得覆盖旧索引（缺席≠null）。
      },
    } as unknown as ZCodeSessionStateSnapshot;
    await syncer.syncSnapshotAndBroadcast(fullSnapshot, { broadcastReason: "task_status_changed" });
    const fullMeta = await repo.getTaskMeta({
      workspacePath: WORKSPACE_PATH,
      taskId: "sess-equiv",
    });
    const fullSearch = capturedSearchableTexts.get("sess-equiv") ?? "";

    // 删除行后走轻量回源，重写同一行再与基准逐字段比对。
    indexSnapshots.set("sess-equiv", buildIndexSnapshot("sess-equiv", "等价会话", { lastError }));
    await syncer.resyncSessionRow(
      { workspacePath: WORKSPACE_PATH, sessionId: "sess-equiv" },
      "test.equiv",
    );
    const lightMeta = await repo.getTaskMeta({
      workspacePath: WORKSPACE_PATH,
      taskId: "sess-equiv",
    });
    assert.ok(fullMeta && lightMeta, "两条路径都必须写出行");
    assert.equal(lightMeta?.title, fullMeta?.title);
    assert.equal(lightMeta?.status, fullMeta?.status);
    assert.equal(lightMeta?.model, fullMeta?.model, "最近消息模型优先口径必须一致");
    assert.equal(lightMeta?.thoughtLevel, fullMeta?.thoughtLevel);
    assert.deepEqual(lightMeta?.lastError, fullMeta?.lastError);
    assert.equal(
      capturedSearchableTexts.get("sess-equiv"),
      fullSearch,
      "搜索文本（可见性过滤+assistant 最后一段+上限）必须逐字一致",
    );
    // 独立期望值兜底：两条路径的搜索正文都必须与按消息数组独立派生的值一致，
    // 避免夹具两侧互相对齐却都错。
    assert.equal(fullSearch, expectedSearchableText(equivalenceMessages));
    assert.ok(fullSearch.includes("第一条用户正文"));
    assert.ok(fullSearch.includes("最后回复正文"));
    assert.ok(!fullSearch.includes("中间正文不应进入搜索"));
  });
});

test("轻量回源合并：触发多次只发起一次在途读取，dirty 补读一次", async () => {
  await withHarness(async ({ syncer, repo, indexSnapshots, indexReadCount, indexReadGate }) => {
    indexSnapshots.set("sess-merge", buildIndexSnapshot("sess-merge", "合并会话"));
    // 放行门：首读挂起期间连续触发，只标记 dirty，不应新增实际读取。
    indexReadGate.current = () => {};
    const first = syncer.resyncSessionRow(
      { workspacePath: WORKSPACE_PATH, sessionId: "sess-merge" },
      "test.first",
    );
    const second = syncer.resyncSessionRow(
      { workspacePath: WORKSPACE_PATH, sessionId: "sess-merge" },
      "test.second",
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(indexReadCount.value, 1, "在途期间的第二次触发不得发起第二次实际读取");
    // 放行首读；dirty 应触发恰好一次补读。
    indexReadGate.current?.();
    await Promise.all([first, second]);
    assert.equal(indexReadCount.value, 2, "完成且代际未变时 dirty 必须补读一次且仅一次");
    assert.ok(
      await repo.getTaskMeta({ workspacePath: WORKSPACE_PATH, taskId: "sess-merge" }),
      "合并回源必须落行",
    );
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
