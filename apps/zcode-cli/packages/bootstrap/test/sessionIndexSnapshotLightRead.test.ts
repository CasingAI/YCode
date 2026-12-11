import assert from "node:assert/strict";
import test from "node:test";
import type {
  MessageWithParts,
  SessionGoal,
  SessionIndexFacts,
  SessionInfo,
  SessionProjection,
} from "@zcode/contracts";
import { zcodeSessionIndexSnapshotResultSchema, type ZCodeWorkspaceRef } from "@zcode/shared";
import type { ZCodeApp } from "../src/app/types.js";
import {
  buildSessionIndexSnapshot,
  buildSessionSnapshot,
} from "../src/zcode-protocol/session-mapper.js";

// 任务索引轻量回源（docs/specs/task-index-runtime-reconcile.md 验收 5）：
// 同一 fixture 下，轻量装配（buildSessionIndexSnapshot）与完整快照装配
// （buildSessionSnapshot）在索引语义字段上逐字段等价；轻量路径不得读取
// 图片 artifact、不得枚举模型候选目录。slash 命令发现只存在于完整装配，
// 轻量结果按严格 schema 不携带该字段即为计数证据的另一面。
// 派生事实（indexFacts）由测试按仓储窄查口径手工给出，与完整快照的消息派生
// 对照；轻量结果不再携带原始 messages 数组（超大会话治理，清单 #11）。

const SESSION_ID = "sess-index-light";
const T0 = 1_700_000_000_000;
const IMAGE_URI = "ycode-artifact://images/login-failure.png";

const goal: SessionGoal = {
  sessionID: SESSION_ID as SessionGoal["sessionID"],
  targetID: "target-1",
  objective: "找出登录失败的原因",
  summaryTitle: null,
  status: "complete",
  tokenBudget: null,
  tokensUsed: 100,
  timeUsedSeconds: 42,
  time: { created: T0, updated: T0 + 8_000 },
};

function buildMessages(): MessageWithParts[] {
  return [
    {
      info: {
        id: "msg-user-1",
        sessionID: SESSION_ID,
        role: "user",
        time: { created: T0 },
        agent: "main",
      },
      parts: [
        {
          id: "part-user-text",
          sessionID: SESSION_ID,
          messageID: "msg-user-1",
          type: "text",
          text: "找出登录失败的原因",
        },
        {
          id: "part-user-image",
          sessionID: SESSION_ID,
          messageID: "msg-user-1",
          type: "file",
          mime: "image/png",
          filename: "login-failure.png",
          url: IMAGE_URI,
        },
      ],
    },
    {
      info: {
        id: "msg-assistant-1",
        sessionID: SESSION_ID,
        role: "assistant",
        parentID: "msg-user-1",
        time: { created: T0 + 100, completed: T0 + 900 },
        mode: "build",
        agent: "main",
        path: { cwd: "C:/ws/test", root: "C:/ws/test" },
        cost: 0,
        tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
        providerId: "test-provider",
        modelId: "actual-model",
        finish: "stop",
      },
      parts: [
        {
          id: "part-assistant-text",
          sessionID: SESSION_ID,
          messageID: "msg-assistant-1",
          type: "text",
          text: "已定位登录失败的根因。",
        },
        {
          id: "part-assistant-tool",
          sessionID: SESSION_ID,
          messageID: "msg-assistant-1",
          type: "tool",
          tool: "grep",
          callID: "call-1",
          state: {
            status: "completed",
            input: {},
            output: "hit",
            title: "grep",
            time: { start: T0 + 200, end: T0 + 300 },
          },
        },
      ],
    },
  ] as unknown as MessageWithParts[];
}

// 与存储窄查 sessionIndexFacts 对 buildMessages 输出的等价派生（手工口径）：
// 首条 user 全文以 "\n" join（非 text 段为空串）供 goal 标题回退判定。
function buildIndexFacts(messages: MessageWithParts[]): SessionIndexFacts {
  const firstUser = messages.find((message) => message.info.role === "user");
  const firstUserText = firstUser
    ? firstUser.parts
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("\n")
    : undefined;
  return {
    latestModel: { providerId: "test-provider", modelId: "actual-model" },
    hasUserVisibleContent: true,
    hasCompletedVisibleAssistantTurn: true,
    derivedTitleText: "找出登录失败的原因",
    ...(firstUser && firstUserText !== undefined
      ? { firstUserMessage: { createdAt: firstUser.info.time.created, text: firstUserText } }
      : {}),
    searchableText: "找出登录失败的原因\n已定位登录失败的根因。",
  };
}

function buildProjection(): SessionProjection {
  return {
    id: SESSION_ID,
    createdAt: new Date(T0),
    updatedAt: new Date(T0 + 9_000),
    mode: "build",
    status: "completed",
    turnCount: 3,
    totalTokenCount: 1_234,
    contextUsed: 150,
    contextWindow: 200_000,
    pendingPermissions: [],
    pendingSteerInputs: [],
    activeToolCalls: [
      {
        toolCallId: "call-1",
        toolName: "grep",
        status: "completed",
        startedAt: new Date(T0 + 100),
      },
    ],
    streamingToolLedger: [],
    backgroundTasks: [],
    target: goal,
    targetCompletionVerifications: [],
    targetCompletionVerificationTimeline: [],
    lastError: {
      type: "provider_error",
      code: "rate_limited",
      message: "限流",
      detail: "upstream 429",
      attribution: { source: "provider" },
    },
  } as unknown as SessionProjection;
}

function buildSession(): SessionInfo {
  return {
    id: SESSION_ID,
    projectID: "project-test",
    taskType: "interactive",
    slug: SESSION_ID,
    directory: "C:/ws/test",
    path: "C:/ws/test",
    title: "登录失败排查",
    traceID: "trace-index-light",
    version: "test",
    time: { created: T0, updated: T0 + 9_000 },
  } as unknown as SessionInfo;
}

interface FakeAppCounters {
  artifactReads: number;
  modelListCalls: number;
  currentModelOptionCalls: number;
  modelOptionCalls: number;
}

function buildFakeApp(
  counters: FakeAppCounters,
  options: { currentThoughtLevel?: string } = {},
): ZCodeApp {
  return {
    sessionId: SESSION_ID,
    traceId: "trace-index-light",
    getMode: () => "build",
    getModel: () => "test-provider/actual-model",
    getCurrentModelOption: () => {
      counters.currentModelOptionCalls += 1;
      return undefined;
    },
    getModelOption: () => {
      counters.modelOptionCalls += 1;
      return undefined;
    },
    listModels: () => {
      counters.modelListCalls += 1;
      return [];
    },
    listThoughtLevels: () => ["low", "high"],
    getThoughtLevel: () => options.currentThoughtLevel ?? "high",
    getDefaultThoughtLevel: () => "low",
    readToolResultArtifact: async (uri: string) => {
      counters.artifactReads += 1;
      return { uri, content: "fake-png-bytes", contentType: "image/png", bytes: 14 };
    },
    readTarget: async () => goal,
    readTodos: async () => [],
    runtime: {
      getProjection: async () => buildProjection(),
      getActiveTurnInfo: () => undefined,
      getSessionModelSelection: () => ({
        providerId: "test-provider",
        modelId: "settings-model",
      }),
    },
  } as unknown as ZCodeApp;
}

const workspace = {
  workspacePath: "C:/ws/test/__index_light_fixture__",
  workspaceKey: "ws-index-light-fixture",
} as unknown as ZCodeWorkspaceRef;

test("轻量装配与完整快照逐字段等价，且不读 artifact、不枚举模型目录", async () => {
  const counters: FakeAppCounters = {
    artifactReads: 0,
    modelListCalls: 0,
    currentModelOptionCalls: 0,
    modelOptionCalls: 0,
  };
  const app = buildFakeApp(counters);
  const messages = buildMessages();
  const session = buildSession();

  const light = buildSessionIndexSnapshot({
    app,
    fallbackCreatedAt: T0,
    fallbackUpdatedAt: T0 + 9_000,
    indexFacts: buildIndexFacts(messages),
    projection: buildProjection(),
    session,
    target: goal,
    workspace,
  });

  // 严格契约：轻量结果必须整份通过协议 schema（不携带 slashCommands 等展示字段）。
  const parsed = zcodeSessionIndexSnapshotResultSchema.parse(light);
  assert.equal(parsed.session.sessionId, SESSION_ID);

  // 计数证据：轻量路径零 artifact 读取、零模型目录枚举。
  assert.equal(counters.artifactReads, 0, "轻量路径不得读取图片 artifact");
  assert.equal(counters.modelListCalls, 0, "轻量路径不得枚举模型目录");
  assert.equal(counters.currentModelOptionCalls, 0, "轻量路径不得查询当前模型选项");
  assert.equal(counters.modelOptionCalls, 0, "轻量路径不得查询模型选项");

  const full = await buildSessionSnapshot({
    app,
    eventSeq: 0,
    fallbackCreatedAt: T0,
    fallbackUpdatedAt: T0 + 9_000,
    messages,
    modelAvailability: "current",
    session,
    stateRevision: 1,
    slashCommandOptions: { dynamicWorkflowEnabled: false, env: process.env },
    target: goal,
    workspace,
  });

  // 对照组确实走了完整路径的贵工作，否则上面的零计数没有意义。
  assert.equal(counters.artifactReads, 1, "完整快照应内联图片 artifact（对照组）");
  assert.ok(
    counters.currentModelOptionCalls + counters.modelListCalls > 0,
    "完整快照应查询模型选项（对照组）",
  );

  // 索引语义字段逐字段等价。
  assert.deepEqual(light.session, full.session);
  assert.equal(light.projection.status, full.projection.status);
  assert.deepEqual(light.projection.target, full.projection.target);
  assert.equal(light.projection.target?.summaryTitle, "登录失败排查", "目标标题回退必须一致");
  assert.deepEqual(light.projection.lastError, full.projection.lastError);
  assert.deepEqual(light.projection.pendingPermissions, full.projection.pendingPermissions);
  assert.deepEqual(light.projection.activeToolCalls, full.projection.activeToolCalls);
  assert.deepEqual(light.settings.model.current, full.settings.model.current);
  assert.equal(light.settings.thoughtLevel.current, full.settings.thoughtLevel.current);
  assert.equal(light.runtime.activeTurnId, full.runtime.activeTurnId);
  assert.equal(light.runtime.activeTurnKind, full.runtime.activeTurnKind);

  // 派生事实：轻量结果只传派生材料，不再携带原始 messages 数组（清单 #11）。
  assert.equal(
    Object.prototype.hasOwnProperty.call(light, "messages"),
    false,
    "轻量结果不得再携带原始消息数组",
  );
  assert.deepEqual(light.indexFacts, {
    latestModel: { providerId: "test-provider", modelId: "actual-model" },
    hasUserVisibleContent: true,
    hasCompletedVisibleAssistantTurn: true,
    derivedTitleText: "找出登录失败的原因",
    searchableText: "找出登录失败的原因\n已定位登录失败的根因。",
  });
  // 完整快照侧仍带消息数组（对照组存在性）；图片 part 应已由 artifact URI 内联为 data URL。
  assert.equal(full.messages.length, messages.length);
  assert.notEqual(
    (full.messages[0]?.parts.find((part) => part.type === "file") as { url?: string } | undefined)
      ?.url,
    IMAGE_URI,
    "完整快照图片 part 应已内联",
  );
});

test("轻量装配 target 三态与脏思考档位和完整快照同口径", async () => {
  const counters: FakeAppCounters = {
    artifactReads: 0,
    modelListCalls: 0,
    currentModelOptionCalls: 0,
    modelOptionCalls: 0,
  };
  // runtime 里残留不在可选列表的 thoughtLevel：两条路径都必须丢弃该脏值。
  const app = buildFakeApp(counters, { currentThoughtLevel: "ultra" });
  const messages = buildMessages();
  const session = buildSession();

  const lightNull = buildSessionIndexSnapshot({
    app,
    indexFacts: buildIndexFacts(messages),
    projection: buildProjection(),
    session,
    target: null,
    workspace,
  });
  assert.ok(
    Object.prototype.hasOwnProperty.call(lightNull.projection, "target"),
    "显式 null 时 target 键必须在场",
  );
  assert.equal(lightNull.projection.target, null, "显式 null 表示 DB 明确无 goal，不得变成缺席");
  assert.equal(lightNull.settings.thoughtLevel.current, undefined, "脏思考档位必须被丢弃");

  const lightAbsent = buildSessionIndexSnapshot({
    app,
    indexFacts: buildIndexFacts(messages),
    projection: { ...buildProjection(), target: undefined },
    session,
    target: undefined,
    workspace,
  });
  assert.equal(lightAbsent.projection.target, undefined, "未提供 target 时保留投影原值（缺席）");

  const full = await buildSessionSnapshot({
    app,
    eventSeq: 0,
    messages,
    modelAvailability: "current",
    session,
    stateRevision: 1,
    slashCommandOptions: { dynamicWorkflowEnabled: false, env: process.env },
    target: null,
    workspace,
  });
  assert.equal(full.projection.target, null);
  assert.equal(full.settings.thoughtLevel.current, undefined, "完整路径同样丢弃脏思考档位");
});
