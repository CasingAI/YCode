import assert from "node:assert/strict";
import test from "node:test";
import {
  createEventId,
  createMessageId,
  createPartId,
  createSessionId,
  createToolCallId,
  createTraceId,
  createTurnId,
  EventReducer,
  InMemorySessionEventStore,
  SessionEventType,
  type MessageId,
  type MessageWithParts,
  type SessionEvent,
  type SessionId,
  type SessionInfo,
  type SessionStorePort,
  type TextPart,
  type ToolPart,
} from "@zcode/contracts";
import type { ScriptWorkflowRunStats } from "@zcode/contracts";
import { projectSessionTranscriptBounded } from "../src/session-transcript.js";
import { collectScriptWorkflowSessionStats } from "../src/app/script-workflow-utils.js";
import { createSubagentObservation, forEachChildMessageBounded } from "../src/app/subagent-observation.js";
import {
  readChildSubagentOutcome,
  readParentSubagentCandidates,
} from "../src/zcode-protocol/subagent-session-query.js";
import { resolveStableForkTargetBounded } from "../src/zcode-protocol-v4/stable-fork-target.js";
import { readActiveBranchMessagesBounded } from "../src/zcode-protocol/v4-bridge.js";

// 有界读取入口的 this 绑定回归：真实 SqliteSessionStore 的 messagesPage /
// orderedMessageIds 依赖实例 this（this.db），生产代码把方法解构成裸函数再调用
// 会在运行时崩溃。对象字面量 + 箭头函数替身不依赖 this，掩盖该回归；这里用
// 类形态替身（方法体访问实例字段）覆盖全部窄读入口。

function session(id: string, taskType: "interactive" | "subagent_child"): SessionInfo {
  return {
    id: id as SessionInfo["id"],
    projectID: "project_test" as SessionInfo["projectID"],
    taskType,
    slug: id,
    directory: process.cwd(),
    title: id,
    version: "1",
    time: { created: 1, updated: 2 },
  };
}

function textPart(sessionId: SessionId, messageId: MessageId, text: string): TextPart {
  return {
    id: createPartId(),
    sessionID: sessionId,
    messageID: messageId,
    type: "text",
    text,
  };
}

function userMessage(sessionId: SessionId, id: string, text: string): MessageWithParts {
  return {
    info: {
      id: id as MessageId,
      sessionID: sessionId,
      role: "user",
      time: { created: 1 },
      agent: "build",
    },
    parts: [textPart(sessionId, id as MessageId, text)],
  };
}

function assistantMessage(
  sessionId: SessionId,
  id: string,
  text: string,
  extra?: { tokens?: import("@zcode/contracts").TokenUsageInfo; toolPart?: ToolPart },
): MessageWithParts {
  return {
    info: {
      id: id as MessageId,
      sessionID: sessionId,
      role: "assistant",
      parentID: createMessageId(),
      time: { created: 1, completed: 2 },
      mode: "build",
      agent: "build",
      path: { cwd: process.cwd(), root: process.cwd() },
      cost: 0,
      tokens: extra?.tokens ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: extra?.toolPart ? [textPart(sessionId, id as MessageId, text), extra.toolPart] : [textPart(sessionId, id as MessageId, text)],
  };
}

function legacyAgentToolPart(sessionId: SessionId, messageId: MessageId, childSessionId: string): ToolPart {
  return {
    id: createPartId(),
    sessionID: sessionId,
    messageID: messageId,
    type: "tool",
    callID: createToolCallId(),
    tool: "Agent",
    state: {
      status: "completed",
      input: { description: "legacy async", prompt: "continue", run_in_background: true },
      output: JSON.stringify({
        status: "async_launched",
        isAsync: true,
        agentId: "agent_binding",
        agentType: "general-purpose",
        description: "legacy async",
        prompt: "continue",
        childSessionId,
        backgroundTaskId: "agent_binding",
        outputFile: "/tmp/binding-output.txt",
        canReadOutputFile: true,
      }),
      title: "legacy async",
      metadata: {},
      time: { start: 1, end: 2 },
    },
  };
}

class OrderedMemoryStore {
  private readonly rowsBySession = new Map<string, MessageWithParts[]>();
  private readonly sessionById = new Map<string, SessionInfo>();
  messagesPageCalls = 0;

  register(session: SessionInfo, rows: MessageWithParts[]): this {
    this.sessionById.set(session.id, session);
    this.rowsBySession.set(session.id, rows);
    return this;
  }

  async getSession(input: SessionId | { sessionID: SessionId }): Promise<SessionInfo | null> {
    this.assertBound();
    const sessionID = typeof input === "string" ? input : input.sessionID;
    return this.sessionById.get(sessionID) ?? null;
  }

  async orderedMessageIds(input: { sessionID: SessionId }): Promise<string[]> {
    this.assertBound();
    return this.rowsBySession.get(input.sessionID)?.map((message) => String(message.info.id)) ?? [];
  }

  async messagesPage(input: {
    sessionID: SessionId;
    messageIds?: readonly string[];
    beforeMessageId?: string;
    limit?: number;
    tail?: boolean;
  }): Promise<MessageWithParts[]> {
    this.assertBound();
    this.messagesPageCalls += 1;
    let rows = this.rowsBySession.get(input.sessionID) ?? [];
    if (input.messageIds) {
      const wanted = new Set(input.messageIds);
      rows = rows.filter((message) => wanted.has(String(message.info.id)));
    }
    if (input.beforeMessageId) {
      const cut = rows.findIndex((message) => String(message.info.id) === input.beforeMessageId);
      rows = cut < 0 ? [] : rows.slice(0, cut);
    }
    const limit = input.limit ?? rows.length;
    return input.tail ? rows.slice(Math.max(0, rows.length - limit)) : rows.slice(0, limit);
  }

  async messageWithParts(input: {
    sessionID: SessionId;
    messageID: MessageId;
  }): Promise<MessageWithParts | null> {
    this.assertBound();
    return (
      this.rowsBySession.get(input.sessionID)?.find((message) => message.info.id === input.messageID) ??
      null
    );
  }

  private assertBound(): void {
    if (!(this instanceof OrderedMemoryStore)) {
      throw new Error("有界读取入口丢失 store 方法 this 绑定");
    }
  }
}

function emptyStats(): ScriptWorkflowRunStats {
  return {
    agentCalls: 0,
    cachedAgentCalls: 0,
    failedAgentCalls: 0,
    toolCalls: 0,
    tokens: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, reasoning: 0, total: 0 },
  };
}

test("projectSessionTranscriptBounded 分页读取并保留用户/助手转录顺序", async () => {
  const sessionId = createSessionId();
  const rows: MessageWithParts[] = [];
  for (let index = 0; index < 34; index += 1) {
    rows.push(userMessage(sessionId, `msg_u_${index}`, `用户消息 ${index}`));
    rows.push(assistantMessage(sessionId, `msg_a_${index}`, `助手消息 ${index}`));
  }
  const store = new OrderedMemoryStore().register(session(sessionId, "interactive"), rows);

  const transcript = await projectSessionTranscriptBounded({
    sessionID: sessionId,
    sessionStore: store as unknown as SessionStorePort,
  });

  assert.ok(store.messagesPageCalls >= 2, "68 条消息应跨多页读取");
  assert.equal(transcript.length, 68);
  assert.equal(transcript[0]?.role, "user");
  assert.equal(transcript[0]?.content, "用户消息 0");
  assert.equal(transcript[1]?.content, "助手消息 0");
  assert.equal(transcript.at(-1)?.content, "助手消息 33");
});

test("collectScriptWorkflowSessionStats 在类形态 store 上累加 token 与 tool 计数", async () => {
  const sessionId = createSessionId();
  const rows = [
    userMessage(sessionId, "msg_u_0", "开始"),
    assistantMessage(sessionId, "msg_a_0", "执行中", {
      tokens: { input: 3, output: 5, reasoning: 2, cache: { read: 1, write: 2 } },
      toolPart: legacyAgentToolPart(sessionId, "msg_a_0" as MessageId, createSessionId("subagent_x")),
    }),
  ];
  const store = new OrderedMemoryStore().register(session(sessionId, "interactive"), rows);

  const stats = await collectScriptWorkflowSessionStats(
    store as unknown as SessionStorePort,
    sessionId,
    emptyStats,
  );

  assert.equal(stats.agentCalls, 1);
  assert.equal(stats.toolCalls, 1);
  assert.equal(stats.tokens.input, 3);
  assert.equal(stats.tokens.output, 5);
  assert.equal(stats.tokens.reasoning, 2);
  assert.equal(stats.tokens.cacheRead, 1);
  assert.equal(stats.tokens.cacheWrite, 2);
  // total 缺省时按 input+output+reasoning 兜底，与旧整包版一致。
  assert.equal(stats.tokens.total, 10);
});

test("forEachChildMessageBounded 按稳定序逐条消费 child 消息", async () => {
  const sessionId = createSessionId("subagent_child");
  const rows = [
    userMessage(sessionId, "c_u_0", "child 输入"),
    assistantMessage(sessionId, "c_a_0", "child 输出"),
  ];
  const store = new OrderedMemoryStore().register(session(sessionId, "subagent_child"), rows);

  const consumed: string[] = [];
  await forEachChildMessageBounded(store as unknown as SessionStorePort, sessionId, (message) => {
    consumed.push(String(message.info.id));
  });

  assert.deepEqual(consumed, ["c_u_0", "c_a_0"]);
});

test("readParentSubagentCandidates/readChildSubagentOutcome 在类形态 store 上正常返回", async () => {
  const parentId = createSessionId();
  const childId = createSessionId("subagent_child");
  const parentRows = [
    userMessage(parentId, "p_u_0", "父输入"),
    assistantMessage(parentId, "p_a_0", "派发子代理", {
      toolPart: legacyAgentToolPart(parentId, "p_a_0" as MessageId, childId),
    }),
  ];
  const childRows = [
    userMessage(childId, "c_u_0", "child 输入"),
    assistantMessage(childId, "c_a_0", "child done"),
  ];
  const store = new OrderedMemoryStore()
    .register(session(parentId, "interactive"), parentRows)
    .register(session(childId, "subagent_child"), childRows);

  const candidates = await readParentSubagentCandidates(
    store as unknown as SessionStorePort,
    session(parentId, "interactive"),
  );
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]?.childSessionId, childId);

  const outcome = await readChildSubagentOutcome(store as unknown as SessionStorePort, childId);
  assert.equal(outcome.status, "success");
  assert.equal(outcome.summary, "child done");
});

test("resolveStableForkTargetBounded persisted anchor 短路时绑定 id 集查询", async () => {
  const sessionId = createSessionId();
  const startId = createMessageId();
  const boundaryId = createMessageId();
  const turnId = createTurnId();
  const boundary = assistantMessage(sessionId, String(boundaryId), "边界 assistant");
  boundary.info.anchor = {
    turnId,
    productTurnId: "pt_binding",
    orderedMessageIds: [startId, boundaryId],
    boundaryMessageId: boundaryId,
    goalBoundary: { kind: "none" },
  };
  const store = new OrderedMemoryStore().register(session(sessionId, "interactive"), [
    userMessage(sessionId, String(startId), "开始"),
    boundary,
  ]);

  const resolution = await resolveStableForkTargetBounded({
    candidate: {
      productTurnId: "pt_binding",
      transcriptTurnId: String(turnId),
      startMessageId: String(startId),
      boundaryMessageId: String(boundaryId),
    },
    sessionID: sessionId,
    store: store as unknown as SessionStorePort,
  });

  assert.equal(resolution.ok, true);
  if (resolution.ok) {
    assert.deepEqual(resolution.target.orderedMessageIds, [String(startId), String(boundaryId)]);
    assert.equal(resolution.target.boundaryMessageId, String(boundaryId));
    assert.deepEqual(resolution.goalBoundary, { kind: "none" });
  }
});

test("readActiveBranchMessagesBounded 在类形态 store 上返回活动分支消息", async () => {
  const sessionId = createSessionId();
  const rows = [
    userMessage(sessionId, "b_u_0", "输入"),
    assistantMessage(sessionId, "b_a_0", "输出"),
  ];
  const store = new OrderedMemoryStore().register(session(sessionId, "interactive"), rows);

  const messages = await readActiveBranchMessagesBounded(
    store as unknown as SessionStorePort,
    sessionId,
  );

  assert.deepEqual(
    messages.map((message) => String(message.info.id)),
    ["b_u_0", "b_a_0"],
  );
});

function sessionEvent(
  sessionId: SessionId,
  type: SessionEvent["type"],
  sequenceNumber: number,
  payload: Record<string, unknown>,
  turnId?: string,
): SessionEvent {
  return {
    id: createEventId(),
    sessionId,
    type,
    sequenceNumber,
    timestamp: new Date(1_700_000_000_000 + sequenceNumber * 1000),
    traceId: createTraceId(),
    payload,
    ...(turnId ? { turnId: turnId as SessionEvent["turnId"] } : {}),
  } as SessionEvent;
}

function childSessionInfo(id: SessionId, parentId: SessionId): SessionInfo {
  return {
    ...session(id, "subagent_child"),
    parentID: parentId,
  } as SessionInfo;
}

class CountingEventStore extends InMemorySessionEventStore {
  getEventsCalls = 0;
  eventsPageCalls = 0;
  eventsByTypeCalls = 0;

  override async getEvents(sessionId: SessionId): Promise<SessionEvent[]> {
    this.getEventsCalls += 1;
    return super.getEvents(sessionId);
  }

  override async eventsPage(input: {
    sessionID: SessionId;
    afterAppendedCount?: number;
    types?: readonly SessionEvent["type"][];
    limit: number;
  }): Promise<SessionEvent[]> {
    this.eventsPageCalls += 1;
    return super.eventsPage(input);
  }

  override async eventsByType(input: {
    sessionID: SessionId;
    types: readonly SessionEvent["type"][];
  }): Promise<SessionEvent[]> {
    this.eventsByTypeCalls += 1;
    return super.eventsByType(input);
  }
}

test("readSubagents 走分块归约与两类窄查，不再整包读事件", async () => {
  const parentId = createSessionId();
  const childId = createSessionId("subagent_child");
  const childRows = [
    userMessage(childId, "c_u_0", "child 输入"),
    assistantMessage(childId, "c_a_0", "child done"),
  ];
  const parentRows = [
    assistantMessage(parentId, "p_a_0", "派发子代理", {
      toolPart: legacyAgentToolPart(parentId, "p_a_0" as MessageId, childId),
    }),
  ];
  const store = new OrderedMemoryStore()
    .register(session(parentId, "interactive"), parentRows)
    .register(childSessionInfo(childId, parentId), childRows);

  const eventStore = new CountingEventStore();
  await eventStore.append(
    sessionEvent(parentId, SessionEventType.SubagentSpawned, 1, {
      parentToolCallId: "call_parent",
      childSessionId: childId,
      agentId: "agent_e5",
      description: "E5 观察",
    }),
  );
  await eventStore.append(
    sessionEvent(parentId, SessionEventType.TurnComplete, 2, { tokenCount: 12 }),
  );
  await eventStore.append(
    sessionEvent(childId, SessionEventType.SessionCreated, 1, {
      mode: "build",
      contextWindow: 200_000,
    }),
  );
  // 大量非瞬态事件撑分页（ModelStreaming 属瞬态会被保留策略淘汰，不用来凑页数）。
  for (let index = 0; index < 300; index += 1) {
    await eventStore.append(
      sessionEvent(childId, SessionEventType.TurnComplete, 2 + index, { tokenCount: 1 }),
    );
  }
  await eventStore.append(
    sessionEvent(childId, SessionEventType.TurnError, 302, {
      error: { type: "test", message: "boom" },
    }),
  );

  const observation = createSubagentObservation({
    sessionId: parentId,
    sessionStore: store as unknown as SessionStorePort,
    runtime: {
      getSessionEventStore: () => eventStore,
      getProjection: async () => undefined,
    } as never,
  });
  const result = await observation.readSubagents({ endedLimit: 20 });

  assert.equal(eventStore.getEventsCalls, 0, "观察面不得再整包读事件");
  assert.ok(eventStore.eventsByTypeCalls >= 1, "父关系事件应走 eventsByType 窄查");
  assert.ok(eventStore.eventsPageCalls >= 2, "子投影应跨页分块归约（302 条跨 2 页以上）");
  assert.deepEqual(result.childSessionIds, [childId]);
  assert.equal(result.ended.total, 1);
  assert.equal(result.ended.items[0]?.status, "failed");
  assert.equal(result.ended.items[0]?.title, "legacy async");
});

test("readSubagentTranscript 分块收集事件且水位与拼接全序一致", async () => {
  const parentId = createSessionId();
  const childId = createSessionId("subagent_child");
  const childRows = [
    userMessage(childId, "c_u_0", "child 输入"),
    assistantMessage(childId, "c_a_0", "child 输出"),
  ];
  const store = new OrderedMemoryStore()
    .register(session(parentId, "interactive"), [])
    .register(childSessionInfo(childId, parentId), childRows);

  const eventStore = new CountingEventStore();
  await eventStore.append(
    sessionEvent(childId, SessionEventType.ModelStreaming, 1, {
      kind: "start",
      assistantMessageId: "c_a_0",
    }),
  );
  // 大量非瞬态事件撑分页（ModelStreaming 属瞬态会被保留策略淘汰，不用来凑页数）。
  for (let index = 0; index < 300; index += 1) {
    await eventStore.append(
      sessionEvent(childId, SessionEventType.TurnComplete, 2 + index, { tokenCount: 1 }),
    );
  }

  const observation = createSubagentObservation({
    sessionId: parentId,
    sessionStore: store as unknown as SessionStorePort,
    runtime: {
      getSessionEventStore: () => eventStore,
      getProjection: async () => undefined,
    } as never,
  });
  const snapshot = await observation.readSubagentTranscript(childId);

  assert.equal(eventStore.getEventsCalls, 0, "转录不得再整包读事件");
  assert.ok(eventStore.eventsPageCalls >= 2, "转录事件应跨页分块收集");
  assert.equal(snapshot.events.length, 301);
  assert.equal(snapshot.sequenceNumber, 301);
  assert.deepEqual(snapshot.replayMessageIds, ["c_a_0"]);
  const expected = new EventReducer().reduce(snapshot.events);
  assert.equal(expected.status, "idle");
  assert.equal(snapshot.messages.length, 2);
  assert.equal(snapshot.messages[1]?.content, "");
});
