// 普通 turn 自动压缩期间接受 guide 的组合回归：
// 真实 compactActiveConversation + steerTurn + drainPendingInput 串起来验证
// 「压缩写回后 pendingInputs 保留、不误进 queue、不打断压缩、最终由既有 guide drain 消费」。
// 可控 harness 用 promise gate 代替 timer，压缩停在模型流等待点，guide 在压缩进行中到达。
import assert from "node:assert/strict";
import test from "node:test";
import {
  CompactPhase,
  CompactTimelineStatus,
  CompactTrigger,
  SessionEventType,
} from "../src/runtime/deps.js";
import type { Model, SessionEvent, TraceContext, TurnSteerResult } from "../src/runtime/deps.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import type { ActiveTurnSteeringState } from "../src/runtime/types.js";
import type { RuntimeMessageEntry } from "../src/agent/message-history.js";
import { compactActiveConversation } from "../src/runtime/methods/compact-active.js";
import {
  buildCompactTimelinePayload,
  finishCompactTimelineFailure,
} from "../src/runtime/methods/compact-persistence.js";
import {
  drainPendingInput,
  hasInlineGuidePendingInput,
  steerTurn,
} from "../src/runtime/methods/steering.js";
import { createGate, createGatedCompactModel } from "./helpers/fork-during-compaction-fixture.js";
import { drainInlineGuideForNextRequest } from "../src/runtime/methods/turn-guide-drain.js";
import type { RegularTurnLoopState } from "../src/runtime/methods/turn-loop-state.js";

const TRACE_CONTEXT = { traceId: "trace_compact_guide_routing" } as unknown as TraceContext;
const SESSION_ID = "sess_compact_guide_routing";
const TURN_ID = "turn_compact_guide_routing";

const ACTIVE_ENTRIES = [
  { message: { role: "user", content: "first question" } },
  { message: { role: "assistant", content: "first answer" } },
  { message: { role: "user", content: "second question" } },
  { message: { role: "assistant", content: "second answer" } },
] as const;

interface PersistedPrompt {
  input: string;
  steerDelivery?: string;
  sessionInputId?: string;
}

function createHarness() {
  // compaction helper 自己把事件 push 进 events；appendEvent 只收 steering 侧事件，
  // 避免与 helper 的 push 重复计数。
  const events: SessionEvent[] = [];
  const appendedEvents: SessionEvent[] = [];
  const persistedPrompts: PersistedPrompt[] = [];
  const historyEntries: RuntimeMessageEntry[] = [];
  const timelinePayloads: unknown[] = [];
  let pendingInputSeq = 0;

  const activeTurn: ActiveTurnSteeringState = {
    kind: "regular",
    goalStateChangeReminderDeferralOpen: false,
    pendingInputs: [],
    steerable: true,
    traceContext: TRACE_CONTEXT,
    turnId: TURN_ID as ActiveTurnSteeringState["turnId"],
  };

  const runtime = {
    config: { modelStreaming: "off" },
    sessionId: SESSION_ID,
    logger: undefined,
    latestConversationMessageId: undefined,
    readFileState: new Map(),
    sessionStore: undefined,
    fileSystemPort: undefined,
    activeTurn,
    hasInlineGuidePendingInput,
    drainPendingInput,
    getSessionModelSelection: () => undefined,
    pendingInputReservations: new Map<string, string>(),
    pendingInputDrains: 0,
    pendingInputDrainIds: new Set<string>(),
    permissionFullAccessPending: false,
    queueExternalDrainActive: false,
    agentTelemetry: {
      compaction: () => ({
        finishCancelled: () => {},
        finishCompleted: () => {},
        finishFailed: () => {},
        run: (operation: () => Promise<unknown>) => operation(),
        setInputTokens: () => {},
        setOutputTokens: () => {},
      }),
    },
    messageHistory: {
      borrowReadOnlyRuntimeEntries: () => ACTIVE_ENTRIES,
      replaceMessages: () => {},
      addEntries: (entries: readonly RuntimeMessageEntry[]) => {
        historyEntries.push(...entries);
      },
    },
    initializeMcp: async () => {},
    getTools: () => [],
    createModelStatusSink: () => () => {},
    extractToolCallsFromResult: () => [],
    createPendingInputId: () => `pending_compact_guide_${++pendingInputSeq}`,
    persistUserPrompt: async (
      _messageId: unknown,
      input: string,
      _attachments: unknown,
      _traceContext: unknown,
      metadata: {
        steerDelivery?: string;
        sessionInputId?: string;
      },
    ) => {
      persistedPrompts.push({
        input,
        ...(metadata.steerDelivery ? { steerDelivery: metadata.steerDelivery } : {}),
        ...(metadata.sessionInputId ? { sessionInputId: metadata.sessionInputId } : {}),
      });
    },
    persistCompactSummary: async () => {},
    buildCompactTimelinePayload,
    finishCompactTimelineFailure,
    persistCompactTimeline: async (payload: unknown) => {
      timelinePayloads.push(payload);
    },
    createEvent: (type: SessionEventType, payload: unknown, traceContext: TraceContext) =>
      ({
        id: `evt_${appendedEvents.length + 1}`,
        sessionID: SESSION_ID,
        type,
        payload,
        timestamp: new Date(),
        traceContext,
      }) as unknown as SessionEvent,
    appendEvent: async (event: SessionEvent) => {
      appendedEvents.push(event);
    },
  };

  return {
    activeTurn,
    appendedEvents,
    events,
    historyEntries,
    persistedPrompts,
    runtime: runtime as unknown as AgentRuntimeInternal,
    timelinePayloads,
  };
}

function eventPayload(event: SessionEvent | undefined): Record<string, any> {
  assert.ok(event, "事件必须存在");
  return event.payload as Record<string, any>;
}

function findEvent(
  events: readonly SessionEvent[],
  type: SessionEventType,
): SessionEvent | undefined {
  return events.find((event) => event.type === type);
}

async function startGatedCompaction(harness: ReturnType<typeof createHarness>) {
  const gate = createGate();
  const compaction = compactActiveConversation.call(
    harness.runtime,
    undefined,
    TRACE_CONTEXT,
    harness.events,
    {
      model: createGatedCompactModel(gate) as unknown as Model,
      trigger: CompactTrigger.Auto,
      phase: CompactPhase.MidTurn,
    },
  );
  let settled = false;
  compaction.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await Promise.race([
    gate.started,
    compaction.then(() => assert.fail("压缩必须先到达模型流等待点再接受 guide")),
  ]);
  return { gate, compaction, isSettled: () => settled };
}

test("普通 turn 自动压缩期间接受 guide：写回后保留并由既有 drain 消费，不误进 queue、不打断压缩", async () => {
  const harness = createHarness();
  const { runtime, activeTurn, events, appendedEvents, persistedPrompts, historyEntries } = harness;

  const { gate, compaction, isSettled } = await startGatedCompaction(harness);

  // CompactStarted 已落盘，压缩停在模型流等待点。
  const started = findEvent(events, SessionEventType.CompactStarted);
  const startedPayload = eventPayload(started);
  assert.equal(startedPayload.phase, CompactPhase.MidTurn, "自动压缩阶段应带 mid_turn");
  assert.equal(startedPayload.trigger, CompactTrigger.Auto);

  // 压缩进行中，普通发送以 guide 投递进入 Core 的 pendingInputs。
  const steer = (await steerTurn.call(runtime, {
    input: "压缩期间补充的引导",
    delivery: "guide",
    traceContext: TRACE_CONTEXT,
    inputId: "input_compact_guide",
  })) as TurnSteerResult;
  assert.equal(steer.kind, "queued", "压缩期间 guide 应被接受");
  assert.equal(activeTurn.pendingInputs.length, 1, "guide 应进入当前 turn 的 pendingInputs");
  const guideInput = activeTurn.pendingInputs[0]!;
  assert.equal(guideInput.delivery, "guide", "已接受输入保持 guide 投递语义");
  assert.equal(
    hasInlineGuidePendingInput.call(runtime, activeTurn),
    true,
    "既有 guide 判定应能识别压缩中的引导",
  );

  const queuedEvent = findEvent(appendedEvents, SessionEventType.TurnSteerQueued);
  assert.equal(eventPayload(queuedEvent).delivery, "guide");
  assert.equal(
    appendedEvents.some((event) => event.type === SessionEventType.TurnSteerDeliveryChanged),
    false,
    "压缩期间不得把 guide 静默降级为队列",
  );
  assert.equal(isSettled(), false, "接受 guide 不得打断压缩");
  assert.equal(
    findEvent(events, SessionEventType.CompactCompleted),
    undefined,
    "guide 到达时压缩仍未完成",
  );

  // 放行压缩，等待摘要写回。
  gate.release();
  const result = await compaction;
  assert.equal(result.outcome, "compacted", "压缩应正常完成");

  const completed = findEvent(events, SessionEventType.CompactCompleted);
  assert.equal(eventPayload(completed).status, CompactTimelineStatus.Completed);
  assert.equal(activeTurn.pendingInputs.length, 1, "压缩写回不得清除 pendingInputs");
  assert.equal(activeTurn.pendingInputs[0]!.id, guideInput.id, "保留的仍是同一条 guide");
  assert.equal(activeTurn.pendingInputs[0]!.delivery, "guide", "写回后投递语义仍为 guide");
  assert.equal(
    appendedEvents.some((event) => event.type === SessionEventType.TurnSteerDrained),
    false,
    "压缩写回本身不得提前消费 guide",
  );

  // 压缩结束后由既有 guide drain 安全边界消费。
  assert.equal(
    hasInlineGuidePendingInput.call(runtime, activeTurn),
    true,
    "写回完成后既有 guide 判定仍成立",
  );
  const drainEvents: SessionEvent[] = [];
  const state = {
    activeTurn,
    events: drainEvents,
    turnTraceContext: TRACE_CONTEXT,
    turnRequestState: { entries: [...result.entries] },
  } as unknown as RegularTurnLoopState;
  assert.equal(await drainInlineGuideForNextRequest(runtime, state), true);
  const drained = state.drainedSteerForNextRequest;
  assert.ok(drained, "既有 model-step 边界应消费 guide");
  assert.ok(
    state.turnRequestState.entries.length > result.entries.length,
    "下一次模型请求应包含引导",
  );
  assert.deepEqual(drained.pendingInputIds, [guideInput.id]);
  assert.equal(activeTurn.pendingInputs.length, 0, "消费后 pendingInputs 清空");

  const drainedEvent = findEvent(drainEvents, SessionEventType.TurnSteerDrained);
  const drainedPayload = eventPayload(drainedEvent);
  assert.deepEqual(drainedPayload.pendingInputIds, [guideInput.id]);
  assert.equal(drainedPayload.drainedInputs[0]?.delivery, "guide", "drain 记录为 guide 投递");
  assert.equal(drainedPayload.targetTurnId, TURN_ID);

  assert.equal(persistedPrompts.length, 1, "guide 作为真实用户消息被持久化");
  assert.equal(persistedPrompts[0]!.steerDelivery, "guide");
  assert.equal(persistedPrompts[0]!.sessionInputId, guideInput.id);
  assert.equal(historyEntries.length, 1, "guide 被注入当前轮历史");
});

test("压缩期间 queue 投递保持排队，不被既有 guide drain 消费", async () => {
  const harness = createHarness();
  const { runtime, activeTurn, events, appendedEvents } = harness;

  const { gate, compaction } = await startGatedCompaction(harness);

  const steer = (await steerTurn.call(runtime, {
    input: "压缩期间排队的普通输入",
    delivery: "queue",
    traceContext: TRACE_CONTEXT,
    inputId: "input_compact_queue",
  })) as TurnSteerResult;
  assert.equal(steer.kind, "queued");
  assert.equal(activeTurn.pendingInputs[0]!.delivery, "queue");
  assert.equal(
    hasInlineGuidePendingInput.call(runtime, activeTurn),
    false,
    "queue 投递不得被 guide 判定命中",
  );

  gate.release();
  const result = await compaction;
  assert.equal(result.outcome, "compacted");
  assert.equal(
    eventPayload(findEvent(events, SessionEventType.CompactCompleted)).status,
    CompactTimelineStatus.Completed,
  );
  assert.equal(activeTurn.pendingInputs.length, 1, "压缩写回不得清除排队输入");
  assert.equal(activeTurn.pendingInputs[0]!.delivery, "queue");

  const drainEvents: SessionEvent[] = [];
  const drained = await drainPendingInput.call(runtime, {
    activeTurn,
    events: drainEvents,
    traceContext: TRACE_CONTEXT,
  });
  assert.equal(drained, undefined, "既有 guide drain 不得消费 queue 输入");
  assert.equal(activeTurn.pendingInputs.length, 1, "queue 输入原地等待外层提升");
  assert.equal(activeTurn.pendingInputs[0]!.delivery, "queue");
  assert.equal(
    appendedEvents.some((event) => event.type === SessionEventType.TurnSteerDrained),
    false,
    "不得产生 drain 事件",
  );
});
