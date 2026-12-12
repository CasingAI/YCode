import assert from "node:assert/strict";
import test from "node:test";
import { createInMemorySessionEventStore } from "@zcode/contracts";
import type { SessionEvent } from "@zcode/contracts";
import { SessionEventType } from "@zcode/contracts";
import { readEvents, subscribeSession } from "../src/zcode-protocol/server-operations.js";
import type { ZCodeProtocolAgentServerContext } from "../src/zcode-protocol/server-types.js";

// 协议事件分块投影等价性（清单 E1，docs/specs/long-conversation-performance.md
// 「事件窄读端口」）：readProtocolSessionEvents 按 append 序分块喂入同一投影
// 状态机后，输出必须与整包 getEvents 投影逐字段一致——协议 seq 按首现顺序
// 分配、流式 delta 在页间合并、afterSeq/limit 在投影后裁剪。缺 eventsPage
// 能力的旧存储回落全量读取，结果仍须一致。

const SESSION_ID = "sess-protocol-events";
const T0 = 1_700_000_000_000;

function buildEvents(count: number): SessionEvent[] {
  const events: SessionEvent[] = [];
  for (let index = 0; index < count; index += 1) {
    events.push({
      id: `evt-${index}`,
      sessionId: SESSION_ID,
      turnId: "turn-protocol-events",
      type: SessionEventType.ModelComplete,
      sequenceNumber: index + 1,
      timestamp: new Date(T0 + index),
      traceId: "trace-protocol-events",
      payload: { usage: { inputTokens: index, outputTokens: 1 } },
    } as unknown as SessionEvent);
  }
  return events;
}

function buildApp() {
  return {
    sessionId: SESSION_ID,
    traceId: "trace-protocol-events",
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
      getProjection: async () => ({
        id: SESSION_ID,
        createdAt: new Date(T0),
        updatedAt: new Date(T0),
        mode: "build",
        status: "completed",
        turnCount: 1,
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
      }),
      getActiveTurnInfo: () => undefined,
      getSessionModelSelection: () => undefined,
    },
  };
}

function makeRecord(eventStore: unknown) {
  return {
    app: buildApp(),
    eventStore,
    taskType: "interactive",
    persistence: "immediate",
    workspace: {
      workspacePath: "C:/ws/test/__protocol_events_fixture__",
      workspaceKey: "ws-protocol-events",
    },
    createdAt: T0,
    updatedAt: T0,
    stateRevision: 1,
    traceContext: { traceId: "trace-protocol-events", spanId: "span-protocol-events" },
    protocolEventSequences: new Map(),
    protocolToolInputTransmissions: new Map(),
    memoryEnabled: false,
    nativeSearchEnhancementsEnabled: false,
    modelContextBudgetStrategy: "default",
  };
}

function makeContext(record: unknown): ZCodeProtocolAgentServerContext {
  return {
    deps: { sessionStore: undefined },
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
  } as unknown as ZCodeProtocolAgentServerContext;
}

test("分块投影与全量投影逐字段一致（跨页、协议序号与裁剪语义不变）", async () => {
  const events = buildEvents(200);

  // 全量路径：旧存储只有 getEvents。
  let getEventsCalls = 0;
  const fullStore = {
    getEvents: async () => {
      getEventsCalls += 1;
      return [...events];
    },
    getLatestSequenceNumber: async () =>
      events.reduce((maximum, event) => Math.max(maximum, event.sequenceNumber), 0),
  };
  const fullResult = (await readEvents(makeContext(makeRecord(fullStore)), {
    sessionId: SESSION_ID,
  })) as { events: Array<{ seq: number; type: string }> };
  assert.equal(getEventsCalls, 1);

  // 分块路径：真实内存事件存储走 eventsPage 分页（页大小 64，200 条跨 4 页）。
  const pagedStore = createInMemorySessionEventStore();
  for (const event of events) {
    await pagedStore.append(event);
  }
  const pagedRecord = makeRecord(pagedStore);
  const pagedContext = makeContext(pagedRecord);
  const pagedResult = (await readEvents(pagedContext, {
    sessionId: SESSION_ID,
  })) as { events: Array<{ seq: number; type: string }> };

  assert.deepEqual(
    pagedResult.events.map((event) => [event.seq, event.type]),
    fullResult.events.map((event) => [event.seq, event.type]),
    "分块投影的协议序号与事件类型序列必须与全量投影逐条一致",
  );
  assert.ok(pagedResult.events.length > 64, "测试样本必须跨越分块页大小");

  // afterSeq 裁剪在两条路径上一致（协议 seq 连续，多取一页后裁）。
  const fullAfter = (await readEvents(makeContext(makeRecord(fullStore)), {
    sessionId: SESSION_ID,
    afterSeq: 100,
  })) as { events: Array<{ seq: number }> };
  const pagedAfter = (await readEvents(pagedContext, {
    sessionId: SESSION_ID,
    afterSeq: 100,
  })) as { events: Array<{ seq: number }> };
  assert.deepEqual(
    pagedAfter.events.map((event) => event.seq),
    fullAfter.events.map((event) => event.seq),
    "afterSeq 裁剪后两条路径的序号序列必须一致",
  );

  // subscribe 的 eventSeq 水位一致。
  const subscribed = (await subscribeSession(pagedContext, {
    sessionId: SESSION_ID,
    deliveryKind: "desktop-continuous",
  })) as { eventSeq: number };
  assert.equal(subscribed.eventSeq, fullResult.events.at(-1)?.seq);
});
