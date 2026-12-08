import assert from "node:assert/strict";
import test from "node:test";
import { CompactTimelineStatus, SessionEventType, type SessionEvent } from "@zcode/contracts";
import { conversationSnapshotSchema } from "@zcode/shared/zcode-protocol-v4";
import { evaluate, profiles, userCandidates } from "@zcode/formal-proof/model";
import { ProductProjection } from "../src/zcode-protocol-v4/product-projection.js";
import { computeInputRouting } from "../src/zcode-protocol-v4/projection-state.js";
import { mergeColdConversationEvents } from "../src/zcode-protocol-v4/cold-event-merge.js";
import "../src/zcode-protocol-v4/commands/handlers/index.js";
import { sessionFlowHandlers } from "../src/zcode-protocol-v4/commands/handlers/session-flow.js";
import type {
  V4CommandCoreHost,
  V4SessionRecordView,
} from "../src/zcode-protocol-v4/commands/types.js";
import type { CommandEnvelope } from "@zcode/shared/zcode-protocol-v4";
import type { SendInputOptions } from "../src/app/types.js";

const SESSION_ID = "session-compact-followup-guide";
const T0 = 1_700_000_000_000;
let sequenceNumber = 0;

function event(type: SessionEventType, payload: unknown): SessionEvent {
  sequenceNumber += 1;
  return {
    id: `compact-guide-event-${sequenceNumber}`,
    sessionId: SESSION_ID,
    turnId: "turn-compact-guide",
    type,
    timestamp: new Date(T0 + sequenceNumber),
    traceId: "trace-compact-guide",
    sequenceNumber,
    payload,
  } as unknown as SessionEvent;
}

function startedTurn(): SessionEvent {
  return event(SessionEventType.TurnStarted, {
    turnNumber: 1,
    input: "继续完成当前任务",
    messageId: "user-compact-guide",
    executionKind: "agent",
  });
}

function compact(
  phase: "standalone_turn" | "pre_request" | "mid_turn" | "reactive" | undefined,
  status: CompactTimelineStatus = CompactTimelineStatus.Started,
): SessionEvent {
  return event(
    status === CompactTimelineStatus.Completed
      ? SessionEventType.CompactCompleted
      : status === CompactTimelineStatus.Failed || status === CompactTimelineStatus.Interrupted
        ? SessionEventType.CompactFailed
        : SessionEventType.CompactStarted,
    {
      operationId: "compact-guide-operation",
      messageId: "compact-guide-message",
      partId: "compact-guide-part",
      trigger: phase === "standalone_turn" ? "manual" : "auto",
      ...(phase ? { phase } : {}),
      status,
      display: "separator",
    },
  );
}

function projectionFrom(events: SessionEvent[]): ProductProjection {
  const projection = new ProductProjection(SESSION_ID, "epoch-compact-guide");
  for (const item of events) projection.applyEvent(item);
  return projection;
}

for (const phase of ["pre_request", "mid_turn", "reactive"] as const) {
  for (const mode of ["guide", "queue"] as const) {
    test(`${phase} 压缩保留 ${mode} 设置，snapshot 校验与事件回放一致`, () => {
      const events = [
        startedTurn(),
        event(SessionEventType.FollowupModeChanged, { mode }),
        compact(phase),
      ];
      const projection = projectionFrom(events);
      const snapshot = conversationSnapshotSchema.parse(projection.getSnapshot());
      assert.equal(snapshot.inputRouting.mode, mode === "guide" ? "guide" : "enqueue");
      assert.equal(
        snapshot.control.activeWorks.find((work) => work.kind === "compact")?.compactPhase,
        phase,
      );
      assert.deepEqual(snapshot.availability.compact, {
        allowed: false,
        reasonCode: "compactOperationLock",
      });
      assert.deepEqual(snapshot.availability.sendQueuedNow, {
        allowed: false,
        reasonCode: "compactOperationLock",
      });
      const cold = mergeColdConversationEvents({
        sessionId: SESSION_ID,
        messages: [],
        memoryEvents: events,
      });
      assert.deepEqual(
        projectionFrom(cold.events).getSnapshot().inputRouting,
        snapshot.inputRouting,
      );

      projection.applyEvent(
        event(SessionEventType.FollowupModeChanged, { mode: mode === "guide" ? "queue" : "guide" }),
      );
      assert.equal(
        projection.getSnapshot().inputRouting.mode,
        mode === "guide" ? "enqueue" : "guide",
      );
      projection.applyEvent(compact(undefined, CompactTimelineStatus.Retrying));
      assert.equal(
        projection.getSnapshot().inputRouting.mode,
        mode === "guide" ? "enqueue" : "guide",
      );
      assert.equal(
        projection.getSnapshot().control.activeWorks.find((work) => work.kind === "compact")
          ?.compactPhase,
        phase,
      );
      for (const status of [
        CompactTimelineStatus.Completed,
        CompactTimelineStatus.Failed,
        CompactTimelineStatus.Interrupted,
      ]) {
        const terminalProjection = projectionFrom([...events, compact(phase, status)]);
        assert.equal(
          terminalProjection.getSnapshot().inputRouting.mode,
          mode === "guide" ? "guide" : "enqueue",
        );
        assert.equal(
          terminalProjection
            .getSnapshot()
            .control.activeWorks.some((work) => work.kind === "compact"),
          false,
        );
      }
    });
  }
}

for (const phase of ["standalone_turn", undefined] as const) {
  test(`${phase ?? "缺少阶段"} 的压缩不把未来输入当作引导`, () => {
    const projection = projectionFrom([
      startedTurn(),
      event(SessionEventType.FollowupModeChanged, { mode: "guide" }),
      compact(phase),
    ]);
    assert.equal(projection.getSnapshot().inputRouting.mode, "enqueue");
  });
}

test("目标续跑任务内压缩同样保留 guide", () => {
  const projection = projectionFrom([
    event(SessionEventType.TurnStarted, {
      turnNumber: 1,
      input: "继续完成目标",
      messageId: "goal-continuation-user",
      executionKind: "agent",
      inputSource: "goal-continuation",
    }),
    event(SessionEventType.FollowupModeChanged, { mode: "guide" }),
    compact("mid_turn"),
  ]);
  assert.ok(
    projection.getSnapshot().control.activeWorks.some((work) => work.kind === "goalContinuation"),
  );
  assert.equal(projection.getSnapshot().inputRouting.mode, "guide");
});

test("缺少活动普通 turn 时即使带 mid_turn 也不能引导", () => {
  const projection = projectionFrom([
    event(SessionEventType.FollowupModeChanged, { mode: "guide" }),
    compact("mid_turn"),
  ]);
  assert.equal(projection.getSnapshot().inputRouting.mode, "enqueue");
});

test("压缩期间接受 guide 不进入队列面板，消费后仍属于当前任务", () => {
  const projection = projectionFrom([
    startedTurn(),
    event(SessionEventType.FollowupModeChanged, { mode: "guide" }),
    compact("mid_turn"),
  ]);
  assert.equal(projection.getSnapshot().inputRouting.mode, "guide");
  projection.applyEvent(
    event(SessionEventType.TurnSteerQueued, {
      targetTurnId: "turn-compact-guide",
      pendingInputId: "pending-compact-guide",
      input: "按补充要求继续",
      delivery: "guide",
    }),
  );
  const pending = projection.getSnapshot();
  assert.equal(pending.queue.items.length, 1);
  assert.equal(pending.queue.items[0]?.delivery.admitted, "guide");
  assert.equal(pending.queue.items.filter((item) => item.delivery.admitted !== "guide").length, 0);
  assert.equal(pending.inputRouting.mode, "guide");
  projection.applyEvent(compact("mid_turn", CompactTimelineStatus.Completed));
  projection.applyEvent(
    event(SessionEventType.TurnSteerDrained, {
      targetTurnId: "turn-compact-guide",
      pendingInputIds: ["pending-compact-guide"],
      drainedInputs: [
        {
          pendingInputId: "pending-compact-guide",
          messageId: "guide-message",
          text: "按补充要求继续",
          delivery: "guide",
        },
      ],
    }),
  );
  const snapshot = projection.getSnapshot();
  assert.equal(snapshot.queue.items.length, 0);
  assert.equal(snapshot.rows.window.filter((row) => row.kind === "turnHeader").length, 1);
  assert.ok(
    snapshot.rows.window.some(
      (row) => row.kind === "userInput" && row.entityId === "guide-message" && row.guided,
    ),
  );
});

for (const phase of ["mid_turn", "standalone_turn"] as const) {
  test(`${phase} 压缩时普通发送命令按投影路由保留投递意图`, async () => {
    const projection = projectionFrom([
      startedTurn(),
      event(SessionEventType.FollowupModeChanged, { mode: "guide" }),
      compact(phase),
    ]);
    const calls: SendInputOptions[] = [];
    const record = {
      app: {
        sessionId: SESSION_ID,
        runtime: {},
        getMode: () => "yolo",
        sendInput: async (_input: unknown, options: SendInputOptions) => {
          calls.push(options);
          return { kind: "queued", pendingInputId: "pending-command-guide" };
        },
      },
      persistence: "immediate",
    } as unknown as V4SessionRecordView;
    const host = {
      getRecord: () => record,
      getInputRoutingMode: () => projection.getSnapshot().inputRouting.mode,
    } as unknown as V4CommandCoreHost;
    await sessionFlowHandlers.sendText(host, {
      commandId: "command-compact-guide",
      clientId: "client-compact-guide",
      type: "sendText",
      sessionId: SESSION_ID,
      payload: {
        text: "压缩期间点击普通发送",
        modelSelection: { providerId: "test-provider", modelId: "test-model" },
      },
    } as CommandEnvelope);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.intent?.requestedDelivery, phase === "mid_turn" ? "guide" : "queue");
    assert.equal(calls[0]?.queueDelivery, phase === "mid_turn" ? "guide" : undefined);
  });
}

test("目标验证中的压缩不开放 guide", () => {
  assert.equal(
    computeInputRouting(
      {
        phase: "running",
        goalStatus: "verifying",
        compacting: true,
        compactAllowsGuide: true,
        goalVerifying: true,
        queueLength: 0,
        autoDrain: true,
      },
      "guide",
    ).mode,
    "enqueue",
  );
});

test("形式规则区分任务内引导和独立压缩，设置目标仍入队", () => {
  const base = profiles.find((profile) => profile.id === "compacting")!.context;
  const sendText = userCandidates.find((candidate) => candidate.id === "sendText")!;
  const setGoal = userCandidates.find((candidate) => candidate.id === "setGoal")!;
  assert.equal(evaluate(base, sendText).kind, "enqueue");
  const guide = { ...base, compactAllowsGuide: true, followupMode: "guide" as const };
  assert.equal(evaluate(guide, sendText).kind, "allow");
  assert.equal(evaluate(guide, sendText).ruleId, "compactingAllowsGuide");
  assert.equal(evaluate(guide, setGoal).kind, "enqueue");
  assert.equal(evaluate({ ...guide, followupMode: "queue" }, sendText).kind, "enqueue");
});
