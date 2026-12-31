import assert from "node:assert/strict";
import test from "node:test";
import {
  SessionEventType,
  type SessionEvent,
  type SessionId,
  type SessionInfo,
  type SessionSnapshotDerivedFacts,
} from "@zcode/contracts";
import type { MessageWithParts } from "@zcode/contracts";
import { conversationTopic } from "@zcode/shared/zcode-protocol-v4";
import {
  readActiveBranchMessagesBounded,
  createConversationV4Gateway,
} from "../src/zcode-protocol/v4-bridge.js";
import type {
  ZCodeProtocolAgentServerContext,
  ZCodeProtocolSessionRecord,
} from "../src/zcode-protocol/server-types.js";
import { ConversationV4Gateway, type V4GatewayHost } from "../src/zcode-protocol-v4/v4-gateway.js";

// 恢复读取去重（docs/specs/cold-resume-material-dedup.md 验收 1/7）：
// 整包材料不再跨层传递——bridge 在 id 集上拼活动分支有序集，按页分块
// messagesPage 组装，store.messages 调用次数恒为 0；subagent seed 与
// usage 经各自窄链（readParentSubagentCandidates 分块收集、
// sessionSnapshotDerivedFacts 窄链）独立取数。订阅即唤起（恢复代次
// 有界读取器登记后供 hydrate live 分支复用同一管线），代次材料缺失或
// 窄查能力缺席显式报错（fail-closed），不回落全量整包。raw seq 缺口
// 回填走 loadConversationMemoryEvents 轻量通道，完全不触发 transcript
// 物化（既有断言保留）。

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
      sessionId: PARENT_ID,
      runtime: {
        listSessionPlanFileWrittenFacts: async () => [],
        getSessionModelSelection: () => undefined,
        getProjection: async () => ({
          status: "idle",
          backgroundTasks: [],
          contextUsed: 0,
          contextWindow: 200_000,
        }),
        getSessionLanguage: () => undefined,
      },
      getMode: () => undefined,
      getModelOption: () => undefined,
      listModels: () => [],
      readToolResultArtifact: async () => ({ content: "" }),
    },
    eventStore: {
      getEvents: async () => [...childEvents],
      eventsByType: async () => [],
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
  boundedCalls(): { orderedMessageIds: number; messagesPage: number };
}

function makeHarness(
  childEvents: readonly SessionEvent[] = [],
  rewind = false,
  options: { derivedFacts?: SessionSnapshotDerivedFacts } = {},
): Harness {
  const child = childSession();
  const rows = durableMessages();
  if (rewind) {
    const cut = structuredClone(rows[0]!);
    cut.info.id = "discarded" as typeof cut.info.id;
    rows.splice(1, 0, cut);
    Object.assign(child, {
      revert: {
        keptMessageIDs: [rows[0]!.info.id],
        targetMessageID: cut.info.id,
        branchCutAfterMessageID: cut.info.id,
      },
    });
  }
  let messagesCalls = 0;
  let orderedMessageIdsCalls = 0;
  let messagesPageCalls = 0;
  const sessionStore = {
    getSession: async (sessionId: SessionId) => (String(sessionId) === CHILD_ID ? child : null),
    messages: async () => {
      messagesCalls += 1;
      return durableMessages();
    },
    orderedMessageIds: async () => {
      orderedMessageIdsCalls += 1;
      return rows.map((message) => message.info.id);
    },
    messagesPage: async (input: {
      sessionID: SessionId;
      messageIds?: readonly string[];
      limit?: number;
      tail?: boolean;
    }) => {
      messagesPageCalls += 1;
      const all = rows;
      const filtered = input.messageIds
        ? all.filter((message) => input.messageIds!.includes(String(message.info.id)))
        : all;
      if (input.tail) {
        const limit = input.limit ?? filtered.length;
        return filtered.slice(-limit);
      }
      return input.limit === undefined ? filtered : filtered.slice(0, input.limit);
    },
    ...(options.derivedFacts
      ? { sessionSnapshotDerivedFacts: async () => options.derivedFacts! }
      : {}),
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
    boundedCalls: () => ({
      orderedMessageIds: orderedMessageIdsCalls,
      messagesPage: messagesPageCalls,
    }),
  };
}

test("冷订阅经代次有界读取器：hydrate 全程零整包读", async () => {
  const harness = makeHarness();
  const coldGateway = new ConversationV4Gateway({
    ...harness.host,
    resumePersistedSession: async () => ({ status: "resumed" as const }),
  });
  try {
    await coldGateway.subscribe({
      topic: conversationTopic(CHILD_ID),
      connectionId: "connection-read-once",
      clientMode: "desktop-continuous",
    });

    assert.equal(harness.storeMessagesCalls(), 0, "订阅即唤起也不得经 store.messages 整包读");
    const bounded = harness.boundedCalls();
    assert.ok(bounded.orderedMessageIds >= 1, "应先在 id 集上定活动分支");
    assert.ok(bounded.messagesPage >= 1, "应按页分块 messagesPage 组装");
  } finally {
    coldGateway.dispose();
    harness.liveGateway.dispose();
  }
});

test("loadPersistedEvents 经有界读取器：物化 durable transcript 且零整包读", async () => {
  const harness = makeHarness();
  try {
    // 本 harness 只给 CHILD 构造了 durable 消息、未给 PARENT 构造 record 上的
    // 直属会话：loadPersistedEvents 对 CHILD 走有界组装 + 三源合并，
    // usage 种子因无直属 record 为空（fail-closed 隔离，不整包回落）。
    const loaded = await harness.host.loadPersistedEvents!(CHILD_ID);

    assert.equal(harness.storeMessagesCalls(), 0, "物化链路不得经 store.messages 兜底");
    assert.equal(loaded.synthesized, true, "durable transcript 在场应重物化投影");
    assert.ok(loaded.events.length > 0, "物化应产出事件");
  } finally {
    harness.liveGateway.dispose();
  }
});

test("usage 窄链缺能力时显式报错（fail-closed），禁止回落全量整包", async () => {
  const harness = makeHarness();
  // 本 harness 的 fake store 只实现 orderedMessageIds/messagesPage 分块组装，
  // 未实现 sessionSnapshotDerivedFacts；对有直属 record 的 PARENT 会话调用
  // getSessionUsageSeed 时，冷路径 usage 必须显式抛错，不得悄悄回落
  // store.messages（docs/specs/cold-resume-material-dedup.md）。
  try {
    await assert.rejects(
      () => harness.host.getSessionUsageSeed!(PARENT_ID),
      /sessionSnapshotDerivedFacts/,
    );
    assert.equal(harness.storeMessagesCalls(), 0, "fail-closed 路径不得整包回落");
  } finally {
    harness.liveGateway.dispose();
  }
});

test("冷恢复 usage 种子携带持久化累计消耗与平均缓存率", async () => {
  const derivedFacts: SessionSnapshotDerivedFacts = {
    contextUsageCandidate: {
      kind: "assistantTokens",
      tokens: {
        total: 150,
        input: 100,
        output: 50,
        reasoning: 0,
        cache: { read: 40, write: 10 },
      },
    },
    cacheUsage: {
      totalInputTokens: 100,
      totalCacheReadTokens: 40,
      totalCacheWriteTokens: 10,
      hitRateRequestCount: 1,
      latestInputTokens: 100,
      latestCacheReadTokens: 40,
      latestCacheWriteTokens: 10,
    },
    cumulativeUsage: {
      inputTokens: 160,
      outputTokens: 70,
      cacheReadTokens: 40,
      cacheWriteTokens: 10,
    },
    goalAssistantRows: [],
    todoWriteRows: [],
    rewindAckMessageIds: [],
  };
  const harness = makeHarness([], false, { derivedFacts });
  try {
    const seed = await harness.host.getSessionUsageSeed!(PARENT_ID);
    assert.ok(seed, "冷恢复 usage 种子应存在");
    assert.equal(seed.contextWindow.usedTokens, 150);
    assert.equal(seed.contextWindow.cache?.hitRate, 0.4);
    assert.deepEqual(seed.cumulative, derivedFacts.cumulativeUsage);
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

for (const clientMode of ["desktop-continuous", "web-remote-replayable"] as const) {
  test(`${clientMode} 回退后重新打开仍能看到追加的回复`, async () => {
    const h = makeHarness([], true);
    const gateway = new ConversationV4Gateway({
      ...h.host,
      resumePersistedSession: async () => ({ status: "resumed" as const }),
    });
    try {
      const result = await gateway.subscribe({
        topic: conversationTopic(CHILD_ID),
        connectionId: "rewound",
        clientMode,
      });
      assert.match(JSON.stringify(result), /durable answer/);
      assert.doesNotMatch(JSON.stringify(result), /discarded/);
      assert.equal(h.storeMessagesCalls(), 0);
    } finally {
      gateway.dispose();
      h.liveGateway.dispose();
    }
  });
}

test("压缩后的续聊消息只能用作缓存，不能替代完整主线", async () => {
  const h = makeHarness([], true);
  try {
    const tail = durableMessages()[1]!;
    const messages = await readActiveBranchMessagesBounded(
      h.context.deps.sessionStore,
      CHILD_ID as SessionId,
      [tail],
    );
    assert.deepEqual(
      messages.map((m) => m.info.id),
      ["msg-user-1", "msg-assistant-1"],
    );
    assert.equal(messages[1], tail);
    assert.equal(h.boundedCalls().messagesPage, 1);
  } finally {
    h.liveGateway.dispose();
  }
});
