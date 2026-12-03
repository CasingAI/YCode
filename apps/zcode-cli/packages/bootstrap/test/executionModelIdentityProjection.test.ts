import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@zcode/contracts";
import {
  applyConversationDeltas,
  conversationDeltaSchema,
  conversationSnapshotSchema,
  type ConversationRow,
  type ExecutionModelIdentity,
  type TurnHeaderRow,
  type TurnWorkSegment,
} from "@zcode/shared/zcode-protocol-v4";
import { ConversationTopicPublisher } from "../src/zcode-protocol-v4/conversation-topic-publisher.js";
import { ProductProjection } from "../src/zcode-protocol-v4/product-projection.js";

// docs/specs/conversation-turn-info.md：工作段的实际执行模型只来自 Runtime 模型步骤
// 开始时发布的 ModelRequest；UI 不按当前选型/admission/marker 推断。

const T0 = 1_700_000_000_000;
const SESSION_ID = "session-execution-models";
const TURN_ID = "turn-execution-models";

let sequenceNumber = 0;
function event(
  type: SessionEventType,
  payload: unknown,
  offsetMs: number,
  turnId: string = TURN_ID,
): SessionEvent {
  sequenceNumber += 1;
  return {
    id: `event-${sequenceNumber}`,
    sessionId: SESSION_ID,
    turnId,
    type,
    timestamp: new Date(T0 + offsetMs),
    traceId: "trace-execution-models",
    sequenceNumber,
    payload,
  } as unknown as SessionEvent;
}

function applyAll(projection: ProductProjection, events: SessionEvent[]): void {
  for (const item of events) projection.applyEvent(item);
}

function startTurn(offsetMs = 0, turnId: string = TURN_ID): SessionEvent {
  return event(
    SessionEventType.TurnStarted,
    { turnNumber: 1, input: "做点事", executionKind: "agent" },
    offsetMs,
    turnId,
  );
}

function modelRequest(
  providerId: string,
  modelId: string,
  offsetMs: number,
  querySource?: string,
  turnId: string = TURN_ID,
  reasoningLevel?: string,
): SessionEvent {
  return event(
    SessionEventType.ModelRequest,
    {
      messages: [],
      providerId,
      modelId,
      ...(querySource !== undefined ? { querySource } : {}),
      ...(reasoningLevel === undefined ? {} : { reasoningLevel }),
    },
    offsetMs,
    turnId,
  );
}

function selectModel(providerId: string, modelId: string, offsetMs: number): SessionEvent {
  return event(
    SessionEventType.ModelSelected,
    { modelSelection: { providerId, modelId } },
    offsetMs,
  );
}

function completeTurn(offsetMs: number, resultType: "success" | "cancelled" = "success") {
  return event(
    SessionEventType.TurnComplete,
    { response: "", tokenCount: 0, toolCallCount: 0, duration: offsetMs, resultType },
    offsetMs,
  );
}

function modelChangeRows(projection: ProductProjection) {
  return projection
    .getSnapshot()
    .rows.window.filter(
      (row) => row.kind === "timelineMarker" && row.marker.type === "modelChange",
    );
}

function guideSteerDrained(offsetMs: number, messageId: string): SessionEvent {
  return event(
    SessionEventType.TurnSteerDrained,
    {
      pendingInputIds: [`pending-${messageId}`],
      targetTurnId: TURN_ID,
      injectedMessageIds: [messageId],
      drainedInputs: [
        {
          pendingInputId: `pending-${messageId}`,
          messageId,
          text: "换个方向",
          delivery: "guide",
        },
      ],
    },
    offsetMs,
  );
}

function headerOf(projection: ProductProjection): TurnHeaderRow | undefined {
  return projection
    .getSnapshot()
    .rows.window.find((row): row is TurnHeaderRow => row.kind === "turnHeader");
}

function segmentsOf(projection: ProductProjection): TurnWorkSegment[] {
  return headerOf(projection)?.workSegments ?? [];
}

function modelsOf(segment: TurnWorkSegment | undefined): ExecutionModelIdentity[] | undefined {
  return segment?.executionModels;
}

test("live ModelRequest 把实际 provider/model 写入当前工作段", () => {
  const projection = new ProductProjection(SESSION_ID, "epoch-1");
  applyAll(projection, [
    startTurn(),
    modelRequest("cliproxy-codex", "gpt-6-luna", 1_000, "main_turn"),
  ]);

  assert.deepEqual(modelsOf(segmentsOf(projection)[0]), [
    { providerId: "cliproxy-codex", modelId: "gpt-6-luna" },
  ]);
});

test("当前选型与 admission 不回填实际执行模型", () => {
  const projection = new ProductProjection(SESSION_ID, "epoch-1");
  applyAll(projection, [
    startTurn(),
    event(
      SessionEventType.ModelSelected,
      {
        modelSelection: { providerId: "commandcode", modelId: "deepseek/deepseek-v4.1-flash" },
        previousModelSelection: null,
      },
      500,
    ),
    modelRequest("cliproxy-codex", "gpt-6-luna", 1_000, "main_turn"),
  ]);

  assert.deepEqual(modelsOf(segmentsOf(projection)[0]), [
    { providerId: "cliproxy-codex", modelId: "gpt-6-luna" },
  ]);
});

test("同一模型步骤重复投递只保留一项", () => {
  const projection = new ProductProjection(SESSION_ID, "epoch-1");
  applyAll(projection, [
    startTurn(),
    modelRequest("cliproxy-codex", "gpt-6-luna", 1_000, "main_turn"),
    modelRequest("cliproxy-codex", "gpt-6-luna", 2_000, "main_turn"),
    modelRequest("cliproxy-codex", "gpt-6-luna", 3_000, "main_turn"),
  ]);

  assert.equal(modelsOf(segmentsOf(projection)[0])?.length, 1);
});

test("多个模型按首次发起顺序保留，重复 pair 不重复", () => {
  const projection = new ProductProjection(SESSION_ID, "epoch-1");
  applyAll(projection, [
    startTurn(),
    modelRequest("provider-a", "model-a", 1_000),
    modelRequest("provider-b", "model-b", 2_000),
    modelRequest("provider-a", "model-a", 3_000),
    modelRequest("provider-c", "model-c", 4_000),
  ]);

  assert.deepEqual(modelsOf(segmentsOf(projection)[0]), [
    { providerId: "provider-a", modelId: "model-a" },
    { providerId: "provider-b", modelId: "model-b" },
    { providerId: "provider-c", modelId: "model-c" },
  ]);
});

test("同一 modelId 来自不同 provider 时保留两项", () => {
  const projection = new ProductProjection(SESSION_ID, "epoch-1");
  applyAll(projection, [
    startTurn(),
    modelRequest("provider-a", "shared-model", 1_000),
    modelRequest("provider-b", "shared-model", 2_000),
  ]);

  assert.deepEqual(modelsOf(segmentsOf(projection)[0]), [
    { providerId: "provider-a", modelId: "shared-model" },
    { providerId: "provider-b", modelId: "shared-model" },
  ]);
});

test("subagent querySource 也属于当前会话自己的模型步骤", () => {
  const projection = new ProductProjection(SESSION_ID, "epoch-1");
  applyAll(projection, [startTurn(), modelRequest("provider-a", "model-a", 1_000, "subagent")]);

  assert.deepEqual(modelsOf(segmentsOf(projection)[0]), [
    { providerId: "provider-a", modelId: "model-a" },
  ]);
});

test("旧事件缺 querySource 时按既有步骤口径记录，不伪造来源", () => {
  const projection = new ProductProjection(SESSION_ID, "epoch-1");
  applyAll(projection, [startTurn(), modelRequest("provider-a", "model-a", 1_000)]);

  assert.deepEqual(modelsOf(segmentsOf(projection)[0]), [
    { providerId: "provider-a", modelId: "model-a" },
  ]);
});

test("compact、标题生成、goal 验证等 sidecar 不进入工作段", () => {
  const projection = new ProductProjection(SESSION_ID, "epoch-1");
  applyAll(projection, [
    startTurn(),
    modelRequest("compact-provider", "compact-model", 1_000, "compact"),
    modelRequest("title-provider", "title-model", 2_000, "session_title"),
    modelRequest("goal-provider", "goal-model", 3_000, "goal_summary_title"),
    modelRequest("verify-provider", "verify-model", 4_000, "target_completion_verification"),
    modelRequest("main-provider", "main-model", 5_000, "main_turn"),
  ]);

  assert.deepEqual(modelsOf(segmentsOf(projection)[0]), [
    { providerId: "main-provider", modelId: "main-model" },
  ]);
});

test("provider/model 缺失或为空时不产生已知身份", () => {
  const projection = new ProductProjection(SESSION_ID, "epoch-1");
  applyAll(projection, [
    startTurn(),
    modelRequest("", "model-a", 1_000),
    modelRequest("provider-a", "", 2_000),
    event(SessionEventType.ModelRequest, { messages: [], modelId: "model-b" }, 3_000),
  ]);

  assert.equal(modelsOf(segmentsOf(projection)[0]), undefined);
});

test("guide 新建工作段：前后模型分别归属各自段", () => {
  const projection = new ProductProjection(SESSION_ID, "epoch-1");
  applyAll(projection, [
    startTurn(),
    modelRequest("provider-a", "model-a", 1_000),
    guideSteerDrained(5_000, "message-guide-1"),
    modelRequest("provider-b", "model-b", 6_000),
  ]);

  const segments = segmentsOf(projection);
  assert.equal(segments.length, 2);
  assert.deepEqual(modelsOf(segments[0]), [{ providerId: "provider-a", modelId: "model-a" }]);
  assert.deepEqual(modelsOf(segments[1]), [{ providerId: "provider-b", modelId: "model-b" }]);
});

test("guide 之后迟到的旧 request 按发起时间回到旧段，不重新归属", () => {
  const projection = new ProductProjection(SESSION_ID, "epoch-1");
  applyAll(projection, [startTurn(), guideSteerDrained(5_000, "message-guide-1")]);

  // 事件时间戳来自实际模型步骤开始时刻（早于 guide），只是投递晚到。
  applyAll(projection, [modelRequest("provider-old", "model-old", 2_000)]);

  const segments = segmentsOf(projection);
  assert.deepEqual(modelsOf(segments[0]), [{ providerId: "provider-old", modelId: "model-old" }]);
  assert.equal(modelsOf(segments[1]), undefined);
});

test("其他 runtime turn 的迟到 request 不污染当前工作段", () => {
  const projection = new ProductProjection(SESSION_ID, "epoch-1");
  applyAll(projection, [
    startTurn(),
    modelRequest("provider-current", "model-current", 1_000),
    modelRequest("provider-stale", "model-stale", 2_000, "main_turn", "turn-other"),
  ]);

  assert.deepEqual(modelsOf(segmentsOf(projection)[0]), [
    { providerId: "provider-current", modelId: "model-current" },
  ]);
});

test("其他 session 的迟到 request 不污染当前工作段", () => {
  const projection = new ProductProjection(SESSION_ID, "epoch-1");
  const foreign = modelRequest("provider-foreign", "model-foreign", 2_000);
  const foreignEvent = { ...foreign, sessionId: "session-other" } as SessionEvent;
  applyAll(projection, [
    startTurn(),
    modelRequest("provider-current", "model-current", 1_000),
    foreignEvent,
  ]);

  assert.deepEqual(modelsOf(segmentsOf(projection)[0]), [
    { providerId: "provider-current", modelId: "model-current" },
  ]);
});

test("turn 收口后迟到的 request 不复活工作段模型", () => {
  const projection = new ProductProjection(SESSION_ID, "epoch-1");
  applyAll(projection, [
    startTurn(),
    modelRequest("provider-a", "model-a", 1_000),
    event(
      SessionEventType.TurnComplete,
      { response: "done", tokenCount: 0, toolCallCount: 0, duration: 2_000, resultType: "success" },
      2_000,
    ),
    modelRequest("provider-late", "model-late", 3_000),
  ]);

  assert.deepEqual(modelsOf(segmentsOf(projection)[0]), [
    { providerId: "provider-a", modelId: "model-a" },
  ]);
});

test("插话换模后停止，新一轮切回：桌面增量、手机重放和快照保留同样的两条分隔线", () => {
  const publisher = new ConversationTopicPublisher(SESSION_ID, "epoch-model-switch");
  for (const item of [
    selectModel("provider-a", "model-a", 0),
    startTurn(100),
    modelRequest("provider-a", "model-a", 1_000, "main_turn"),
  ]) {
    publisher.ingest(item);
  }
  const desktop = publisher.subscribe({ connectionId: "desktop", deliveryProfile: "continuous" });
  assert.ok(desktop.frame?.payload.kind === "snapshot");
  const baseline = conversationSnapshotSchema.parse(desktop.frame.payload.snapshot);
  const nextTurnId = "turn-after-stop";
  for (const item of [
    selectModel("provider-b", "model-b", 2_000),
    guideSteerDrained(2_100, "message-guide-1"),
    modelRequest("provider-b", "model-b", 2_200, "main_turn", TURN_ID, "high"),
    event(
      SessionEventType.ModelStreaming,
      {
        kind: "text_delta",
        assistantMessageId: "assistant-b",
        partId: "part-b",
        delta: "B 的回复",
      },
      2_300,
    ),
    completeTurn(3_000, "cancelled"),
    selectModel("provider-a", "model-a", 4_000),
    startTurn(4_100, nextTurnId),
    modelRequest("provider-a", "model-a", 4_200, "main_turn", nextTurnId, "low"),
  ]) {
    publisher.ingest(item);
  }
  const desktopFrame = publisher.reserveFlush(desktop.ack.subscriptionId)?.frame;
  const mobile = publisher.subscribe({
    connectionId: "mobile-reconnect",
    deliveryProfile: "replayable",
    base: { logEpoch: desktop.ack.logEpoch, seq: baseline.seq },
  });
  assert.equal(mobile.ack.mode, "resume");
  const mobileSnapshot = publisher.subscribe({
    connectionId: "mobile-snapshot",
    deliveryProfile: "replayable",
  });
  assert.ok(mobileSnapshot.frame?.payload.kind === "snapshot");
  const rows = conversationSnapshotSchema.parse(mobileSnapshot.frame.payload.snapshot).rows.window;
  for (const frame of [desktopFrame, mobile.frame]) {
    assert.ok(frame?.payload.kind === "deltas");
    const deltas = frame.payload.deltas.map((delta) => conversationDeltaSchema.parse(delta));
    assert.deepEqual(applyConversationDeltas(baseline, deltas).rows.window, rows);
  }

  const changes = rows.filter(
    (row) => row.kind === "timelineMarker" && row.marker.type === "modelChange",
  );
  assert.deepEqual(
    changes.map((row) => {
      const { lane, inlineBoundary, turnId, marker } = row as typeof row & {
        inlineBoundary?: true;
      };
      return { lane, inlineBoundary, turnId, marker };
    }),
    [
      {
        lane: "assistantWork",
        inlineBoundary: true,
        turnId: TURN_ID,
        marker: {
          type: "modelChange",
          fromProvider: "provider-a",
          fromModel: "model-a",
          toProvider: "provider-b",
          toModel: "model-b",
          toThought: "high",
        },
      },
      {
        lane: "lightBoundary",
        inlineBoundary: undefined,
        turnId: nextTurnId,
        marker: {
          type: "modelChange",
          fromProvider: "provider-b",
          fromModel: "model-b",
          toProvider: "provider-a",
          toModel: "model-a",
          toThought: "low",
        },
      },
    ],
  );
  const firstMarker = changes[0]!;
  const guide = rows.find((row) => row.kind === "userInput" && row.guided);
  const reply = rows.find((row) => row.kind === "assistantText" && row.text === "B 的回复");
  assert.ok(guide && reply);
  assert.ok(guide.rowId < firstMarker.rowId && firstMarker.rowId < reply.rowId);
});

test("实际序列 A→B→A 不按工作段去重列表取尾项；重投、迟到、仅改档位和未使用的选型不落线", () => {
  const projection = new ProductProjection(SESSION_ID, "epoch-1");
  const firstA = modelRequest("provider-a", "model-a", 1_000);
  const firstB = modelRequest("provider-b", "model-b", 2_000);
  const lastA = modelRequest("provider-a", "model-a", 3_000);
  applyAll(projection, [startTurn(), firstA, firstB, lastA, firstB]);
  assert.deepEqual(modelsOf(segmentsOf(projection)[0]), [
    { providerId: "provider-a", modelId: "model-a" },
    { providerId: "provider-b", modelId: "model-b" },
  ]);
  assert.equal(modelChangeRows(projection).length, 2);

  const nextTurnId = "turn-next";
  applyAll(projection, [
    guideSteerDrained(4_000, "guide-no-switch"),
    modelRequest("provider-stale", "model-stale", 3_500),
    modelRequest("provider-a", "model-a", 4_000, "main_turn", TURN_ID, "high"),
    modelRequest("provider-aux", "model-aux", 4_500, "compact"),
    selectModel("provider-unused", "model-unused", 5_000),
    completeTurn(6_000),
    startTurn(7_000, nextTurnId),
    modelRequest("provider-other-turn", "model-other-turn", 7_100),
    modelRequest("provider-a", "model-a", 7_200, "main_turn", nextTurnId, "low"),
  ]);
  assert.equal(modelChangeRows(projection).length, 2);
});

test("重试截掉换模轮后，下一次请求与保留分支比较，工作流子会话也记录换模", () => {
  const projection = new ProductProjection(SESSION_ID, "epoch-1");
  const cutTurn = "turn-cut";
  const restoredTurn = "turn-restored";
  applyAll(projection, [
    startTurn(),
    modelRequest("provider-a", "model-a", 1_000, "workflow_child"),
    completeTurn(2_000),
    event(
      SessionEventType.TurnStarted,
      {
        turnNumber: 2,
        input: "重试前",
        messageId: "message-cut",
        executionKind: "agent",
      },
      3_000,
      cutTurn,
    ),
    modelRequest("provider-b", "model-b", 4_000, "workflow_child", cutTurn),
    event(
      SessionEventType.TurnComplete,
      {
        response: "",
        tokenCount: 0,
        toolCallCount: 0,
        duration: 2_000,
        resultType: "success",
      },
      5_000,
      cutTurn,
    ),
  ]);
  assert.equal(modelChangeRows(projection).length, 1);
  applyAll(projection, [
    event(
      SessionEventType.RewindTriggered,
      {
        scope: "conversation",
        targetMessageId: "message-cut",
        createdMessageId: "message-restored",
      },
      6_000,
      cutTurn,
    ),
    startTurn(7_000, restoredTurn),
    modelRequest("provider-b", "model-b", 8_000, "workflow_child", restoredTurn),
  ]);
  assert.deepEqual(
    modelChangeRows(projection).map((row) => row.marker),
    [
      {
        type: "modelChange",
        fromProvider: "provider-a",
        fromModel: "model-a",
        toProvider: "provider-b",
        toModel: "model-b",
        toThought: "",
      },
    ],
  );
  assert.equal(modelChangeRows(projection)[0]?.turnId, restoredTurn);
});

test("显式首次绑定等实际请求后才显示，失败的原子投影不能消耗资格", () => {
  const projection = new ProductProjection(SESSION_ID, "epoch-1");
  applyAll(projection, [
    event(
      SessionEventType.ModelSelected,
      {
        modelSelection: { providerId: "selected-provider", modelId: "selected-model" },
        previousModelSelection: null,
      },
      0,
    ),
    startTurn(100),
  ]);
  assert.deepEqual(modelChangeRows(projection), []);
  const request = modelRequest("actual-provider", "actual-model", 1_000, "subagent");
  assert.equal(
    projection.applyEventAtomically(request, () => false),
    null,
  );
  assert.deepEqual(modelChangeRows(projection), []);
  assert.ok(projection.applyEventAtomically(request, () => true));
  assert.deepEqual(
    modelChangeRows(projection).map((row) => row.marker),
    [
      {
        type: "modelChange",
        toProvider: "actual-provider",
        toModel: "actual-model",
        toThought: "",
      },
    ],
  );
});

test("工具-only 步骤同样记录执行模型", () => {
  const projection = new ProductProjection(SESSION_ID, "epoch-1");
  applyAll(projection, [
    startTurn(),
    modelRequest("provider-tools", "model-tools", 1_000),
    event(
      SessionEventType.ToolCallScheduled,
      {
        toolCallId: "call-1",
        assistantMessageId: "assistant-1",
        toolName: "Read",
        input: {},
        schedule: { parallelGroups: [["call-1"]], executionOrder: ["call-1"] },
      },
      2_000,
    ),
  ]);

  assert.deepEqual(modelsOf(segmentsOf(projection)[0]), [
    { providerId: "provider-tools", modelId: "model-tools" },
  ]);
});
