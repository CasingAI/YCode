import assert from "node:assert/strict";
import test from "node:test";
import {
  SessionEventType,
  type SessionEvent,
  type SessionId,
  type SessionInfo,
} from "@zcode/contracts";
import type { MessageWithParts } from "@zcode/contracts";
import { conversationTopic } from "@zcode/shared/zcode-protocol-v4";
import { createConversationV4Gateway } from "../src/zcode-protocol/v4-bridge.js";
import type {
  ZCodeProtocolAgentServerContext,
  ZCodeProtocolSessionRecord,
} from "../src/zcode-protocol/server-types.js";
import { ConversationV4Gateway, type V4GatewayHost } from "../src/zcode-protocol-v4/v4-gateway.js";

// 恢复读取去重（docs/specs/cold-resume-material-dedup.md 验收 1/7）：
// 恢复链路对 durable transcript 只读一次——resume 直传的材料一路传到
// 三源合并，hydrate 阶段不再经 store.messages 重读；raw seq 缺口回填走
// loadConversationMemoryEvents 轻量通道，完全不触发 transcript 物化。
// 无直传无暂存时才允许兜底重读，且恰好一次（subagent seed 复用物化产物）。

const PARENT_ID = "sess-read-once-parent";
const CHILD_ID = "sess-read-once-child";
const T0 = 1_700_000_000_000;

function childSession(): SessionInfo {
  return {
    id: CHILD_ID as SessionId,
    projectID: "project-test",
    parentID: PARENT_ID as SessionId,
    taskType: "subagent_child",
    slug: CHILD_ID,
    directory: "C:/ws/test",
    path: "C:/ws/test",
    title: "child",
    version: "test",
    time: { created: 0, updated: 0 },
  } as unknown as SessionInfo;
}

function rawEvent(sequenceNumber: number): SessionEvent {
  return {
    id: `evt-read-once-${String(sequenceNumber)}`,
    sessionId: CHILD_ID as SessionId,
    turnId: "turn-read-once",
    type: SessionEventType.SessionCreated,
    timestamp: new Date(T0),
    traceId: "trace-read-once",
    sequenceNumber,
    payload: { contextWindow: 200_000 },
  } as unknown as SessionEvent;
}

function durableMessages(): MessageWithParts[] {
  return [
    {
      info: {
        id: "msg-user-1" as MessageWithParts["info"]["id"],
        sessionID: CHILD_ID as SessionId,
        role: "user",
        time: { created: T0 },
        agent: "main",
      },
      parts: [],
    },
    {
      info: {
        id: "msg-assistant-1" as MessageWithParts["info"]["id"],
        sessionID: CHILD_ID as SessionId,
        role: "assistant",
        parentID: "msg-user-1" as MessageWithParts["info"]["id"],
        time: { created: T0, completed: T0 + 1 },
        mode: "build",
        agent: "main",
        path: { cwd: "C:/ws/test", root: "C:/ws/test" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [
        {
          id: "part-text-1" as MessageWithParts["parts"][number]["id"],
          sessionID: CHILD_ID as SessionId,
          messageID: "msg-assistant-1" as MessageWithParts["info"]["id"],
          type: "text",
          text: "durable answer",
        },
      ],
    },
  ];
}

function parentRecord(childEvents: readonly SessionEvent[]): ZCodeProtocolSessionRecord {
  return {
    app: {
      runtime: {
        listSessionPlanFileWrittenFacts: async () => [],
        getSessionModelSelection: () => undefined,
        getProjection: async () => ({ status: "idle", backgroundTasks: [] }),
        getSessionLanguage: () => undefined,
      },
      getMode: () => undefined,
      getModelOption: () => undefined,
      listModels: () => [],
      readToolResultArtifact: async () => ({ content: "" }),
    },
    eventStore: {
      getEvents: async () => [...childEvents],
      getLatestSequenceNumber: async () =>
        childEvents.reduce((maximum, item) => Math.max(maximum, item.sequenceNumber), 0),
    },
    taskType: "interactive",
    persistence: "immediate",
    workspace: { workspacePath: "C:/ws/test", workspaceKey: "C:/ws/test" },
    createdAt: 0,
    updatedAt: 0,
    stateRevision: 0,
    traceContext: { traceId: "trace-read-once", spanId: "span-read-once" },
    protocolEventSequences: new Map(),
    protocolToolInputTransmissions: new Map(),
    memoryEnabled: false,
    nativeSearchEnhancementsEnabled: false,
    modelContextBudgetStrategy: "default",
  } as unknown as ZCodeProtocolSessionRecord;
}

interface Harness {
  context: ZCodeProtocolAgentServerContext;
  liveGateway: ConversationV4Gateway;
  host: V4GatewayHost;
  storeMessagesCalls(): number;
}

function makeHarness(childEvents: readonly SessionEvent[] = []): Harness {
  let messagesCalls = 0;
  const sessionStore = {
    getSession: async (sessionId: SessionId) =>
      String(sessionId) === CHILD_ID ? childSession() : null,
    messages: async () => {
      messagesCalls += 1;
      return durableMessages();
    },
    readTarget: async () => null,
    listSessions: async () => [],
    sessionEntries: async () => [],
  };
  const context = {
    deps: { sessionStore },
    sessions: new Map([[PARENT_ID, parentRecord(childEvents)]]),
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
  } as unknown as ZCodeProtocolAgentServerContext;
  const liveGateway = createConversationV4Gateway(context);
  context.v4Gateway = liveGateway;
  const host = (liveGateway as unknown as { host: V4GatewayHost }).host;
  return {
    context,
    liveGateway,
    host,
    storeMessagesCalls: () => messagesCalls,
  };
}

test("冷订阅直传恢复材料：hydrate 全程不重读 transcript", async () => {
  const harness = makeHarness();
  const coldGateway = new ConversationV4Gateway({
    ...harness.host,
    resumePersistedSession: async () => ({
      status: "resumed" as const,
      persistedMessages: durableMessages(),
    }),
  });
  try {
    await coldGateway.subscribe({
      topic: conversationTopic(CHILD_ID),
      connectionId: "connection-read-once",
      clientMode: "desktop-continuous",
    });

    assert.equal(harness.storeMessagesCalls(), 0, "直传材料在场时不得经 store.messages 重读");
  } finally {
    coldGateway.dispose();
    harness.liveGateway.dispose();
  }
});

test("loadPersistedEvents 显式直传：物化 durable transcript 且零重读", async () => {
  const harness = makeHarness();
  try {
    const loaded = await harness.host.loadPersistedEvents!(CHILD_ID, durableMessages());

    assert.equal(harness.storeMessagesCalls(), 0);
    assert.equal(loaded.synthesized, true, "durable transcript 在场应重物化投影");
    assert.ok(loaded.events.length > 0, "物化应产出事件");
  } finally {
    harness.liveGateway.dispose();
  }
});

test("无直传无暂存：兜底重读恰好一次，subagent seed 复用物化产物", async () => {
  const harness = makeHarness();
  try {
    const loaded = await harness.host.loadPersistedEvents!(CHILD_ID);

    // 历史回归：listSessionSubagents 曾额外传原始全量消息触发第三次
    // store.messages 读取；现在必须复用同一次物化产物。
    assert.equal(harness.storeMessagesCalls(), 1);
    assert.equal(loaded.synthesized, true);
  } finally {
    harness.liveGateway.dispose();
  }
});

test("raw 回填轻量通道：只回内存事件快照，零 transcript 成本", async () => {
  const harness = makeHarness([rawEvent(5)]);
  try {
    const loaded = await harness.host.loadConversationMemoryEvents!(CHILD_ID);

    assert.equal(harness.storeMessagesCalls(), 0, "回填不得触发 transcript 物化");
    assert.equal(loaded.synthesized, false, "轻量通道不做合成判定，恒回 false");
    assert.equal(loaded.sourceEventSeq, 5, "水位取自 eventStore 快照");
    assert.ok(
      loaded.events.some((item) => item.id === "evt-read-once-5"),
      "内存 raw 事件应在回填事件流里",
    );
  } finally {
    harness.liveGateway.dispose();
  }
});
