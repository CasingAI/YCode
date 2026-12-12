import assert from "node:assert/strict";
import test from "node:test";
import type {
  MessageWithParts,
  SessionEvent,
  SessionInfo,
  SessionProjection,
} from "@zcode/contracts";
import { SessionEventType } from "@zcode/contracts";
import { readSession } from "../src/zcode-protocol/server-operations.js";
import type { ZCodeProtocolAgentServerContext } from "../src/zcode-protocol/server-types.js";

// 同次快照事件材料复用（docs/specs/long-conversation-performance.md 验收 8）：
// 一次 session/read 装配内，协议序号、rewind 与 usage 三路派生只消费一份
// getEvents 材料（计数断言只针对受控的事件存储读取，不承诺 runtime 只读一次）；
// 复用只限本次装配，不形成跨请求缓存；事件序号与逐次读取路径逐字段一致。

const SESSION_ID = "sess-event-reuse";
const T0 = 1_700_000_000_000;

function buildEvents(): SessionEvent[] {
  const base = {
    sessionId: SESSION_ID,
    turnId: "turn-event-reuse",
    timestamp: new Date(T0),
    traceId: "trace-event-reuse",
  };
  return [
    {
      ...base,
      id: "evt-1",
      type: SessionEventType.SessionCreated,
      sequenceNumber: 1,
      payload: { contextWindow: 200_000 },
    },
    {
      ...base,
      id: "evt-2",
      type: SessionEventType.ModelComplete,
      sequenceNumber: 2,
      payload: { usage: { inputTokens: 10, outputTokens: 5 } },
    },
    {
      ...base,
      id: "evt-3",
      type: SessionEventType.RewindTriggered,
      sequenceNumber: 3,
      payload: {
        rewindId: "rewind-event-reuse",
        scope: "conversation",
        strategy: "active_chain",
        targetMessageId: "msg-user-1",
        createdMessageId: "msg-user-2",
      },
    },
    {
      ...base,
      id: "evt-4",
      type: SessionEventType.ModelComplete,
      sequenceNumber: 4,
      payload: { usage: { inputTokens: 20, outputTokens: 7 } },
    },
    {
      ...base,
      id: "evt-5",
      type: "model_network_status",
      sequenceNumber: 5,
      payload: { querySource: "session_title" },
    },
  ] as unknown as SessionEvent[];
}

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
          id: "part-user-1",
          sessionID: SESSION_ID,
          messageID: "msg-user-1",
          type: "text",
          text: "被回滚的旧问题",
        },
      ],
    },
    {
      info: {
        id: "msg-user-2",
        sessionID: SESSION_ID,
        role: "user",
        time: { created: T0 + 5_000 },
        agent: "main",
      },
      parts: [
        {
          id: "part-user-2",
          sessionID: SESSION_ID,
          messageID: "msg-user-2",
          type: "text",
          text: "回滚后的新问题",
        },
      ],
    },
  ] as unknown as MessageWithParts[];
}

function buildSession(): SessionInfo {
  return {
    id: SESSION_ID,
    projectID: "project-test",
    taskType: "interactive",
    slug: SESSION_ID,
    directory: "C:/ws/test",
    path: "C:/ws/test",
    title: "事件复用测试",
    traceID: "trace-event-reuse",
    version: "test",
    time: { created: T0, updated: T0 + 6_000 },
  } as unknown as SessionInfo;
}

function buildProjection(): SessionProjection {
  return {
    id: SESSION_ID,
    createdAt: new Date(T0),
    updatedAt: new Date(T0 + 6_000),
    mode: "build",
    status: "completed",
    turnCount: 1,
    totalTokenCount: 0,
    contextUsed: 27,
    contextWindow: 200_000,
    pendingPermissions: [],
    pendingSteerInputs: [],
    activeToolCalls: [],
    streamingToolLedger: [],
    backgroundTasks: [],
    target: null,
    targetCompletionVerifications: [],
    targetCompletionVerificationTimeline: [],
  } as unknown as SessionProjection;
}

interface Harness {
  context: ZCodeProtocolAgentServerContext;
  getEventsCalls(): number;
  eventsPageCalls(): number;
  eventsByTypeCalls(): number;
  resetCounters(): void;
}

function makeHarness(events: readonly SessionEvent[], withNarrowEventReads = false): Harness {
  let getEventsCalls = 0;
  let eventsPageCalls = 0;
  let eventsByTypeCalls = 0;
  const app = {
    sessionId: SESSION_ID,
    traceId: "trace-event-reuse",
    getMode: () => "build",
    getModel: () => "",
    listModels: () => [],
    listThoughtLevels: () => [],
    getThoughtLevel: () => undefined,
    getDefaultThoughtLevel: () => undefined,
    readToolResultArtifact: async () => ({ content: "", contentType: "", bytes: 0 }),
    readTarget: async () => null,
    readTodos: async () => [],
    runtime: {
      getProjection: async () => buildProjection(),
      getActiveTurnInfo: () => undefined,
      getSessionModelSelection: () => undefined,
    },
  };
  const eventStore: Record<string, unknown> = {
    getEvents: async () => {
      getEventsCalls += 1;
      return [...events];
    },
    getLatestSequenceNumber: async () =>
      events.reduce((maximum, event) => Math.max(maximum, event.sequenceNumber), 0),
  };
  if (withNarrowEventReads) {
    // 生产形态替身：分页按 append 序切片，类型窄查按 types 过滤；两者均计数，
    // 用来证明快照装配在能力齐备时不再调用整包 getEvents。
    eventStore.eventsPage = async (input: {
      afterAppendedCount?: number;
      types?: readonly SessionEvent["type"][];
      limit: number;
    }) => {
      eventsPageCalls += 1;
      const matched = input.types?.length
        ? events.filter((event) => input.types?.includes(event.type))
        : [...events];
      const start = input.afterAppendedCount ?? 0;
      return matched.slice(start, start + input.limit);
    };
    eventStore.eventsByType = async (input: { types: readonly SessionEvent["type"][] }) => {
      eventsByTypeCalls += 1;
      return events.filter((event) => input.types.includes(event.type));
    };
  }
  const record = {
    app,
    eventStore,
    taskType: "interactive",
    persistence: "immediate",
    workspace: {
      workspacePath: "C:/ws/test/__event_reuse_fixture__",
      workspaceKey: "ws-event-reuse",
    },
    createdAt: T0,
    updatedAt: T0 + 6_000,
    stateRevision: 1,
    traceContext: { traceId: "trace-event-reuse", spanId: "span-event-reuse" },
    protocolEventSequences: new Map(),
    protocolToolInputTransmissions: new Map(),
    memoryEnabled: false,
    nativeSearchEnhancementsEnabled: false,
    modelContextBudgetStrategy: "default",
  };
  const sessionStore = {
    getSession: async () => buildSession(),
    messages: async () => buildMessages(),
    readTarget: async () => null,
    listSessions: async () => [],
    sessionEntries: async () => [],
  };
  const context = {
    deps: { sessionStore },
    sessions: new Map([[SESSION_ID, record]]),
    v4Interactions: {},
    notify: () => {},
    requestClient: async () => {
      throw new Error("unexpected requestClient call");
    },
    appRuntimePreferences: {
      askUserQuestionAutoResolutionEnabled: false,
      modelIoRecordingEnabled: false,
      modelIoFullRetentionEnabled: false,
      offPeakToolEnabled: false,
      dynamicWorkflowEnabled: false,
      automationEnabled: false,
      webSearchEnabled: false,
    },
  };
  return {
    context: context as unknown as ZCodeProtocolAgentServerContext,
    getEventsCalls: () => getEventsCalls,
    eventsPageCalls: () => eventsPageCalls,
    eventsByTypeCalls: () => eventsByTypeCalls,
    resetCounters: () => {
      getEventsCalls = 0;
      eventsPageCalls = 0;
      eventsByTypeCalls = 0;
    },
  };
}

test("同次快照只读一次事件材料，序号与活动分支与逐次读取一致且无跨请求缓存", async () => {
  const events = buildEvents();
  const harness = makeHarness(events);

  const first = (await readSession(harness.context, { sessionId: SESSION_ID })) as {
    runtime: { eventSeq: number };
    messages: Array<{ info: { role: string }; parts: Array<{ text?: string }> }>;
  };
  assert.equal(
    harness.getEventsCalls(),
    1,
    "同次装配内三路派生必须只消费一份事件材料（getEvents 只调一次）",
  );
  // 协议序号：5 条事件中 1 条被隐藏（标题来源的网络状态），其余按可见流连续编号；
  // lastSeq 应为 4，且不等于任何 raw seq 的裸值（raw 尾号为 5）。
  assert.equal(first.runtime.eventSeq, 4, "协议序号必须按可见事件流连续编号，不得裸用 raw seq");
  // rewind 派生确实生效：活动分支只剩回滚后的新问题。
  const visibleTexts = first.messages.flatMap((message) =>
    message.parts.flatMap((part) => (typeof part.text === "string" ? [part.text] : [])),
  );
  assert.deepEqual(visibleTexts, ["回滚后的新问题"], "rewind 事件必须来自共享材料并裁剪活动分支");

  // 无跨请求缓存：第二次读取必须重新消费事件存储，而不是命中上一次的结果。
  harness.resetCounters();
  const second = (await readSession(harness.context, { sessionId: SESSION_ID })) as {
    runtime: { eventSeq: number };
  };
  assert.equal(harness.getEventsCalls(), 1, "第二次装配仍只读一次，且不是跨请求缓存命中");
  assert.equal(second.runtime.eventSeq, first.runtime.eventSeq, "两次装配协议序号必须一致");
});

test("窄查能力齐备时快照走分块与类型窄查且不读整包事件", async () => {
  const events = buildEvents();
  const narrowHarness = makeHarness(events, true);
  const narrowSnapshot = (await readSession(narrowHarness.context, {
    sessionId: SESSION_ID,
  })) as {
    runtime: { eventSeq: number };
    messages: Array<{ info: { role: string }; parts: Array<{ text?: string }> }>;
  };
  assert.equal(narrowHarness.getEventsCalls(), 0, "能力齐备时快照装配不得调用整包 getEvents");
  assert.ok(narrowHarness.eventsPageCalls() > 0, "协议序号路必须走 append 全序分块读取");
  assert.ok(narrowHarness.eventsByTypeCalls() > 0, "rewind 与 usage 两路必须走类型窄查");
  assert.equal(narrowSnapshot.runtime.eventSeq, 4, "分块序号结果必须与旧整包路径一致");
  assert.deepEqual(
    narrowSnapshot.messages.flatMap((message) =>
      message.parts.flatMap((part) => (typeof part.text === "string" ? [part.text] : [])),
    ),
    ["回滚后的新问题"],
    "类型窄查的 rewind 事件必须与旧整包过滤结果一致",
  );
});
