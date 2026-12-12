// persistTimelineActivityForTurnComplete 直接调用真实生产方法的回归：
// 旧实现把 this.eventStore.eventsPage 解构成裸函数再调用，真实
// InMemorySessionEventStore.eventsPage 依赖实例 this（this.sessions），
// 丢 this 会在 try 内抛错 → warn → 静默返回 undefined，时间线活动时间
// 永远不落库。对象字面量 + 箭头函数替身不依赖 this，掩盖该回归；
// 这里挂真实 eventStore（eventsPage 走 this.sessions）覆盖分页定位与
// 拒绝路径，不用复制生产扫描算法的测试替身。
import assert from "node:assert/strict";
import test from "node:test";
import {
  InMemorySessionEventStore,
  SessionEventType,
  createSessionEvent,
  createSessionId,
  type MessageId,
  type MessageWithParts,
  type SessionEvent,
  type SessionId,
  type SessionStorePort,
} from "@zcode/contracts";
import { persistTimelineActivityForTurnComplete } from "../src/runtime/methods/events.js";

const TRACE = { traceId: "trace-timeline", turnId: "turn-timeline" } as never;

function textMessage(
  sessionId: SessionId,
  id: string,
  role: "user" | "assistant",
  completed?: number,
): MessageWithParts {
  return role === "user"
    ? {
        info: { id: id as MessageId, sessionID: sessionId, role: "user", time: { created: 1 }, agent: "build" },
        parts: [],
      }
    : {
        info: {
          id: id as MessageId,
          sessionID: sessionId,
          role: "assistant",
          parentID: (id + "_parent") as MessageId,
          time: { created: 1, completed },
          mode: "build",
          agent: "build",
          path: { cwd: process.cwd(), root: process.cwd() },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [],
      };
}

interface HostOptions {
  sessionId: SessionId;
  taskType?: string;
  rows: MessageWithParts[];
}

function createHost(options: HostOptions): {
  host: Record<string, unknown>;
  writes: Array<{ sessionID: SessionId; timelineActivityAt: number }>;
} {
  const sessionId = options.sessionId;
  const writes: Array<{ sessionID: SessionId; timelineActivityAt: number }> = [];
  const rowsBySession = new Map<SessionId, MessageWithParts[]>([[sessionId, options.rows]]);
  const host: Record<string, unknown> = {
    sessionId,
    config: { taskType: options.taskType ?? "interactive" },
    logger: { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} },
    eventStore: new InMemorySessionEventStore(),
    sessionStore: {
      setSessionTimelineActivityAt: async (input: {
        sessionID: SessionId;
        timelineActivityAt: number;
      }) => {
        writes.push(input);
      },
      orderedMessageIds: (input: { sessionID: SessionId }) =>
        (rowsBySession.get(input.sessionID) ?? []).map((message) => String(message.info.id)),
      messagesPage: async (input: {
        sessionID: SessionId;
        messageIds?: readonly string[];
        limit?: number;
      }) => {
        let rows = rowsBySession.get(input.sessionID) ?? [];
        if (input.messageIds) {
          const wanted = new Set(input.messageIds);
          rows = rows.filter((message) => wanted.has(String(message.info.id)));
        }
        return rows.slice(0, input.limit ?? rows.length);
      },
    } as unknown as SessionStorePort,
  };
  return { host, writes };
}

async function appendStartedAndComplete(
  eventStore: InMemorySessionEventStore,
  sessionId: SessionId,
  userMessageId: MessageId,
  startedOverrides?: Record<string, unknown>,
): Promise<SessionEvent> {
  const turnId = "turn_timeline_1" as SessionEvent["turnId"];
  const started = createSessionEvent(
    SessionEventType.TurnStarted,
    sessionId,
    {
      turnNumber: 1,
      input: "用户输入",
      messageId: userMessageId,
      inputId: "input-1",
      ...(startedOverrides ?? {}),
    },
    { sequenceNumber: 5, turnId, traceId: "trace-timeline" },
  );
  await eventStore.append(started);
  const complete = createSessionEvent(
    SessionEventType.TurnComplete,
    sessionId,
    {
      response: "回答",
      tokenCount: 1,
      toolCallCount: 0,
      duration: 5,
      resultType: "success",
      inputId: "input-1",
      historyRoundCount: 3,
    },
    { sequenceNumber: 7, turnId, traceId: "trace-timeline" },
  );
  await eventStore.append(complete);
  return complete;
}

const persistBound = (host: unknown) =>
  (
    persistTimelineActivityForTurnComplete as unknown as (
      this: unknown,
      event: SessionEvent,
      trace: unknown,
    ) => Promise<number | undefined>
  ).bind(host);

test("成功整轮按 eventsPage 定位同轮 TurnStarted 并落库 assistant 完成时间", async () => {
  const sessionId = createSessionId();
  const userMessageId = "msg_user_1" as MessageId;
  const rows = [textMessage(sessionId, "msg_user_1", "user"), textMessage(sessionId, "msg_assistant_1", "assistant", 1_700_000_001_000)];
  const { host, writes } = createHost({ sessionId, rows });
  const eventStore = host.eventStore as InMemorySessionEventStore;
  const complete = await appendStartedAndComplete(eventStore, sessionId, userMessageId);

  const timelineActivityAt = await persistBound(host)(complete, TRACE);

  assert.equal(timelineActivityAt, 1_700_000_001_000);
  assert.deepEqual(writes, [{ sessionID: (host.sessionId as SessionId), timelineActivityAt: 1_700_000_001_000 }]);
});

test("controlOnly 轮不推进时间线活动时间", async () => {
  const sessionId = createSessionId();
  const userMessageId = "msg_user_2" as MessageId;
  const rows = [textMessage(sessionId, "msg_user_2", "user"), textMessage(sessionId, "msg_assistant_2", "assistant", 1_700_000_002_000)];
  const { host, writes } = createHost({ sessionId, rows });
  const eventStore = host.eventStore as InMemorySessionEventStore;
  const complete = await appendStartedAndComplete(eventStore, sessionId, userMessageId, {
    executionKind: "controlOnly",
  });

  const timelineActivityAt = await persistBound(host)(complete, TRACE);

  assert.equal(timelineActivityAt, undefined);
  assert.deepEqual(writes, []);
});

test("historyRoundCount 为 0 时无产品边界，不落库", async () => {
  const sessionId = createSessionId();
  const userMessageId = "msg_user_3" as MessageId;
  const rows = [textMessage(sessionId, "msg_user_3", "user"), textMessage(sessionId, "msg_assistant_3", "assistant", 1_700_000_003_000)];
  const { host, writes } = createHost({ sessionId, rows });
  const eventStore = host.eventStore as InMemorySessionEventStore;
  const started = createSessionEvent(
    SessionEventType.TurnStarted,
    sessionId,
    { turnNumber: 1, input: "用户输入", messageId: userMessageId, inputId: "input-3" },
    { sequenceNumber: 5, turnId: "turn_timeline_3" as SessionEvent["turnId"], traceId: "trace-timeline" },
  );
  await eventStore.append(started);
  const complete = createSessionEvent(
    SessionEventType.TurnComplete,
    sessionId,
    {
      response: "回答",
      tokenCount: 1,
      toolCallCount: 0,
      duration: 5,
      resultType: "success",
      inputId: "input-3",
      historyRoundCount: 0,
    },
    { sequenceNumber: 7, turnId: "turn_timeline_3" as SessionEvent["turnId"], traceId: "trace-timeline" },
  );
  await eventStore.append(complete);

  const timelineActivityAt = await persistBound(host)(complete, TRACE);

  assert.equal(timelineActivityAt, undefined);
  assert.deepEqual(writes, []);
});

test("subagent_child 任务类型不推进时间线活动时间", async () => {
  const sessionId = createSessionId();
  const userMessageId = "msg_user_4" as MessageId;
  const rows = [textMessage(sessionId, "msg_user_4", "user"), textMessage(sessionId, "msg_assistant_4", "assistant", 1_700_000_004_000)];
  const { host, writes } = createHost({ sessionId, rows, taskType: "subagent_child" });
  const eventStore = host.eventStore as InMemorySessionEventStore;
  const complete = await appendStartedAndComplete(eventStore, sessionId, userMessageId);

  const timelineActivityAt = await persistBound(host)(complete, TRACE);

  assert.equal(timelineActivityAt, undefined);
  assert.deepEqual(writes, []);
});
