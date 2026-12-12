import assert from "node:assert/strict";
import test from "node:test";
import type {
  MessageWithParts,
  SessionEvent,
  SessionInfo,
  SessionProjection,
} from "@zcode/contracts";
import { SessionEventType } from "@zcode/contracts";
import { readMessages, readSession } from "../src/zcode-protocol/server-operations.js";
import type { ZCodeProtocolAgentServerContext } from "../src/zcode-protocol/server-types.js";

// 旧协议快照缺省有界（docs/specs/long-conversation-performance.md「旧协议快照
// 有界口径」）：未传 messageLimit 时 CLI 按缺省上限（200）源端取尾窗并回填
// history（totalMessages 为活动分支 wire 口径总数，truncatedBefore 标记截断）；
// 窄查能力齐备时走源端尾窗，缺能力回落全量投影后内存切尾，history 口径一致。

const SESSION_ID = "sess-default-bounded";
const T0 = 1_700_000_000_000;
const MESSAGE_COUNT = 250;

function buildMessages(count: number): MessageWithParts[] {
  const messages: MessageWithParts[] = [];
  for (let index = 0; index < count; index += 1) {
    const role = index % 2 === 0 ? "user" : "assistant";
    messages.push({
      info: {
        id: `msg-${index}`,
        sessionID: SESSION_ID,
        role,
        time: { created: T0 + index },
        agent: "main",
        ...(role === "assistant"
          ? {
              parentID: `msg-${index - 1}`,
              // 派生面会读 assistant 的 tokens.cache；夹具补齐真实持久化形状，避免空引用。
              tokens: { input: 0, output: 0, cache: { read: 0, write: 0 } },
            }
          : {}),
      },
      parts: [
        {
          id: `part-${index}`,
          sessionID: SESSION_ID,
          messageID: `msg-${index}`,
          type: "text",
          text: `消息-${index}`,
        },
      ],
    } as unknown as MessageWithParts);
  }
  return messages;
}

function buildSession(): SessionInfo {
  return {
    id: SESSION_ID,
    projectID: "project-test",
    taskType: "interactive",
    slug: SESSION_ID,
    directory: "C:/ws/test",
    path: "C:/ws/test",
    title: "缺省有界测试",
    traceID: "trace-default-bounded",
    version: "test",
    time: { created: T0, updated: T0 + 10_000 },
  } as unknown as SessionInfo;
}

function buildProjection(): SessionProjection {
  return {
    id: SESSION_ID,
    createdAt: new Date(T0),
    updatedAt: new Date(T0 + 10_000),
    mode: "build",
    status: "completed",
    turnCount: 125,
    totalTokenCount: 0,
    contextUsed: 0,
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

function buildEvents(): SessionEvent[] {
  return [
    {
      id: "evt-1",
      sessionId: SESSION_ID,
      turnId: "turn-default-bounded",
      type: SessionEventType.SessionCreated,
      sequenceNumber: 1,
      timestamp: new Date(T0),
      traceId: "trace-default-bounded",
      payload: { contextWindow: 200_000 },
    },
  ] as unknown as SessionEvent[];
}

interface Harness {
  context: ZCodeProtocolAgentServerContext;
}

function makeHarness(withNarrowReads: boolean): Harness {
  const messages = buildMessages(MESSAGE_COUNT);
  const byId = new Map(messages.map((entry) => [String(entry.info.id), entry]));
  const app = {
    sessionId: SESSION_ID,
    traceId: "trace-default-bounded",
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
  const record = {
    app,
    eventStore: {
      getEvents: async () => buildEvents(),
      getLatestSequenceNumber: async () => 1,
      eventsByType: async () => [],
    },
    taskType: "interactive",
    persistence: "immediate",
    workspace: {
      workspacePath: "C:/ws/test/__default_bounded_fixture__",
      workspaceKey: "ws-default-bounded",
    },
    createdAt: T0,
    updatedAt: T0 + 10_000,
    stateRevision: 1,
    traceContext: { traceId: "trace-default-bounded", spanId: "span-default-bounded" },
    protocolEventSequences: new Map(),
    protocolToolInputTransmissions: new Map(),
    memoryEnabled: false,
    nativeSearchEnhancementsEnabled: false,
    modelContextBudgetStrategy: "default",
  };
  const sessionStore: Record<string, unknown> = {
    getSession: async () => buildSession(),
    messages: async () => messages,
  };
  if (withNarrowReads) {
    sessionStore.orderedMessageIds = async () => messages.map((entry) => String(entry.info.id));
    sessionStore.messagesPage = async (input: {
      messageIds?: readonly string[];
      limit?: number;
      tail?: boolean;
    }) => {
      const ids = input.messageIds ?? [];
      const selected = ids
        .map((id) => byId.get(id))
        .filter((entry): entry is MessageWithParts => entry !== undefined);
      if (!input.limit) return selected;
      return input.tail ? selected.slice(-input.limit) : selected.slice(0, input.limit);
    };
    sessionStore.sessionSnapshotDerivedFacts = async () => ({
      goalAssistantRows: [],
      todoWriteRows: [],
      rewindAckMessageIds: [],
    });
  }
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
  return { context: context as unknown as ZCodeProtocolAgentServerContext };
}

interface SnapshotShape {
  // 协议映射后消息以 info.messageId 为标识（message-mapper 形状），不是源端 info.id。
  messages: Array<{ info: { messageId: string } }>;
  history?: { truncatedBefore: boolean; totalMessages: number };
}

test("缺省未传上限时只回尾窗 200 条且 history 口径正确（窄查与全量回落一致）", async () => {
  for (const withNarrowReads of [true, false]) {
    const harness = makeHarness(withNarrowReads);
    const snapshot = (await readSession(harness.context, {
      sessionId: SESSION_ID,
    })) as unknown as SnapshotShape;
    assert.equal(snapshot.messages.length, 200, "缺省上限应只返回尾部 200 条 wire 消息");
    assert.equal(
      snapshot.messages[0]?.info.messageId,
      `msg-${MESSAGE_COUNT - 200}`,
      "尾窗应从总数-200 处开始",
    );
    assert.deepEqual(snapshot.history, {
      truncatedBefore: true,
      totalMessages: MESSAGE_COUNT,
    });
  }
});

test("显式上限优先于缺省，history 总数仍为全量口径", async () => {
  const harness = makeHarness(true);
  const snapshot = (await readSession(harness.context, {
    sessionId: SESSION_ID,
    messageLimit: 5,
  })) as unknown as SnapshotShape;
  assert.equal(snapshot.messages.length, 5);
  assert.deepEqual(snapshot.history, {
    truncatedBefore: true,
    totalMessages: MESSAGE_COUNT,
  });
});

test("历史总量不超过缺省上限时返回全量且不回填 history", async () => {
  const harness = makeHarness(false);
  const context = harness.context as unknown as {
    deps: { sessionStore: { messages: () => Promise<MessageWithParts[]> } };
  };
  const original = context.deps.sessionStore.messages;
  context.deps.sessionStore.messages = async () => buildMessages(10);
  try {
    const snapshot = (await readSession(harness.context, {
      sessionId: SESSION_ID,
    })) as unknown as SnapshotShape;
    assert.equal(snapshot.messages.length, 10);
    assert.equal(snapshot.history, undefined, "未截断时不应回填 history");
  } finally {
    context.deps.sessionStore.messages = original;
  }
});

// session/messages 缺省有界（docs/specs/long-conversation-performance.md
// 「旧协议快照有界口径」）：未传 limit 时按与快照相同的缺省上限（200 条 wire
// 消息）源端取尾窗；显式 limit 优先。确需全量必须显式传 limit。
test("session/messages 缺省未传 limit 时只回尾窗 200 条（窄查与全量回落一致）", async () => {
  for (const withNarrowReads of [true, false]) {
    const harness = makeHarness(withNarrowReads);
    const result = await readMessages(harness.context, { sessionId: SESSION_ID });
    assert.equal(result.messages.length, 200, "缺省应只返回尾部 200 条 wire 消息");
    assert.equal(
      String(result.messages[0]!.info.id),
      `msg-${MESSAGE_COUNT - 200}`,
      "尾窗应从总数-200 处开始",
    );
    assert.equal(
      String(result.messages.at(-1)!.info.id),
      `msg-${MESSAGE_COUNT - 1}`,
      "尾窗应以最新一条结束",
    );
  }
});

test("session/messages 显式 limit 优先于缺省上限", async () => {
  const harness = makeHarness(true);
  const result = await readMessages(harness.context, { sessionId: SESSION_ID, limit: 5 });
  assert.equal(result.messages.length, 5);
  assert.equal(String(result.messages[0]!.info.id), `msg-${MESSAGE_COUNT - 5}`);
});
