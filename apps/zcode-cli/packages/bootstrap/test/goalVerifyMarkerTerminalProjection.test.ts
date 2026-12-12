import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type MessageWithParts, type SessionEvent } from "@zcode/contracts";
import type { TimelineMarkerRow } from "@zcode/shared/zcode-protocol-v4";
import { mergeColdConversationEvents } from "../src/zcode-protocol-v4/cold-event-merge.js";
import { ProductProjection } from "../src/zcode-protocol-v4/product-projection.js";

// docs/specs/goal-verification-background-tasks.md 验收边界：
// goalVerify 行必须区分「有效未通过（是否续跑）」「校验故障」「用户中断」「通过」，
// 失败原因随行下发，且冷恢复从持久化事实还原同一结论。

const T0 = 1_700_000_000_000;
const SESSION_ID = "session-goal-verify-terminal";
const TURN_ID = "turn-goal-verify-terminal";
const TARGET_ID = "goal-1";

let sequenceNumber = 0;
function event(type: SessionEventType, payload: unknown, offsetMs: number): SessionEvent {
  sequenceNumber += 1;
  return {
    id: `event-${sequenceNumber}`,
    sessionId: SESSION_ID,
    turnId: TURN_ID,
    type,
    timestamp: new Date(T0 + offsetMs),
    traceId: "trace-goal-verify-terminal",
    sequenceNumber,
    payload,
  } as unknown as SessionEvent;
}

function goal(status: "active" | "paused") {
  return {
    sessionID: SESSION_ID,
    targetID: TARGET_ID,
    objective: "完成目标",
    summaryTitle: null,
    status,
    tokenBudget: null,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    activeRunStartedAtMs: null,
    time: { created: T0, updated: T0 },
  };
}

function targetChanged(offsetMs: number): SessionEvent {
  return event(
    SessionEventType.TargetChanged,
    { action: "set", source: "runtime", target: goal("active") },
    offsetMs,
  );
}

function verificationEvents(
  iteration: number,
  terminal: {
    status: "completed" | "failed_closed" | "cancelled";
    verification?: { passed: boolean; reason: string; nextAction?: string };
  },
  offsetMs: number,
): SessionEvent[] {
  const base = {
    targetId: TARGET_ID,
    verificationId: `verification-${iteration}`,
    goalIteration: iteration,
  };
  return [
    event(SessionEventType.TargetCompletionVerification, { ...base, status: "started" }, offsetMs),
    event(
      SessionEventType.TargetCompletionVerification,
      {
        ...base,
        status: terminal.status,
        ...(terminal.verification ? { verification: terminal.verification } : {}),
      },
      offsetMs + 1,
    ),
  ];
}

function project(events: readonly SessionEvent[]): ProductProjection {
  const projection = new ProductProjection(SESSION_ID, "epoch-goal-verify");
  projection.applyEvent(targetChanged(0));
  for (const item of events) projection.applyEvent(item);
  return projection;
}

function goalVerifyRows(projection: ProductProjection): TimelineMarkerRow[] {
  return projection
    .getSnapshot()
    .rows.window.filter(
      (row): row is TimelineMarkerRow =>
        row.kind === "timelineMarker" && row.marker.type === "goalVerify",
    );
}

function onlyGoalVerifyRow(projection: ProductProjection): TimelineMarkerRow {
  const rows = goalVerifyRows(projection);
  assert.equal(rows.length, 1, "同一次迭代只允许一条 goalVerify 行");
  return rows[0]!;
}

test("有效未通过且带下一步：行标为 notSatisfied 且声明会继续", () => {
  const projection = project(
    verificationEvents(
      4,
      {
        status: "completed",
        verification: { passed: false, reason: "缺少构建结果", nextAction: "运行 pnpm build" },
      },
      10,
    ),
  );
  const row = onlyGoalVerifyRow(projection);
  assert.equal(row.marker.outcome, "notSatisfied");
  assert.equal(row.marker.hasNextAction, true);
  assert.equal(row.marker.detail, "缺少构建结果");
  assert.equal(projection.getSnapshot().control.phase, "completedSuccess");
  assert.equal(projection.getSnapshot().goal?.status, "notSatisfied");
});

test("有效未通过但没有下一步：行声明未自动继续，且不进入失败状态", () => {
  const projection = project(
    verificationEvents(
      4,
      { status: "completed", verification: { passed: false, reason: "缺少构建结果" } },
      10,
    ),
  );
  const row = onlyGoalVerifyRow(projection);
  assert.equal(row.marker.outcome, "notSatisfied");
  assert.equal(row.marker.hasNextAction, false);
  assert.equal(row.marker.detail, "缺少构建结果");
  assert.equal(projection.getSnapshot().control.phase, "completedSuccess");
  assert.equal(projection.getSnapshot().goal?.status, "notSatisfied");
});

test("校验故障：保留可读原因，行标为 failed 且不携带续跑事实", () => {
  const reason =
    "Completion verifier request failed: The completion verifier did not return a valid result with a reason.";
  const projection = project(
    verificationEvents(
      4,
      { status: "failed_closed", verification: { passed: false, reason } },
      10,
    ),
  );
  const row = onlyGoalVerifyRow(projection);
  assert.equal(row.marker.outcome, "failed");
  assert.equal(row.marker.detail, reason);
  assert.equal(row.marker.hasNextAction, undefined);
  assert.equal(projection.getSnapshot().control.phase, "error");
  assert.equal(projection.getSnapshot().goal?.status, "failed");
});

test("用户中断：failed 行只带 cancelled 标记，不泄漏错误详情", () => {
  const projection = project(verificationEvents(4, { status: "cancelled" }, 10));
  const row = onlyGoalVerifyRow(projection);
  assert.equal(row.marker.outcome, "failed");
  assert.equal(row.marker.detail, "cancelled");
  assert.equal(row.marker.hasNextAction, undefined);
  assert.equal(projection.getSnapshot().control.phase, "completedInterrupted");
  assert.equal(projection.getSnapshot().goal?.status, "paused");
});

test("校验通过：行标为 pass，不携带续跑事实", () => {
  const projection = project(
    verificationEvents(
      4,
      { status: "completed", verification: { passed: true, reason: "构建通过" } },
      10,
    ),
  );
  const row = onlyGoalVerifyRow(projection);
  assert.equal(row.marker.outcome, "pass");
  assert.equal(row.marker.hasNextAction, undefined);
  assert.equal(projection.getSnapshot().goal?.status, "verified");
});

type ColdMergeInput = Parameters<typeof mergeColdConversationEvents>[0];

function coldProject(
  input: Pick<ColdMergeInput, "goalVerificationEntries" | "messages" | "target">,
): ProductProjection {
  const merged = mergeColdConversationEvents({
    sessionId: SESSION_ID,
    memoryEvents: [],
    messages: input.messages ?? [],
    ...(input.target ? { target: input.target } : {}),
    ...(input.goalVerificationEntries
      ? { goalVerificationEntries: input.goalVerificationEntries }
      : {}),
  });
  const projection = new ProductProjection(SESSION_ID, "epoch-goal-verify-cold");
  for (const item of merged.events) projection.applyEvent(item);
  return projection;
}

test("冷恢复（legacy entry）：未通过的续跑结论与原因不丢失", () => {
  const projection = coldProject({
    goalVerificationEntries: [
      {
        payload: {
          targetId: TARGET_ID,
          verificationId: "verification-4",
          goalIteration: 4,
          status: "completed",
          verification: { passed: false, reason: "缺少构建结果", nextAction: "运行 pnpm build" },
        },
        timeCreated: T0 + 10,
      },
    ],
  });
  const row = onlyGoalVerifyRow(projection);
  assert.equal(row.marker.outcome, "notSatisfied");
  assert.equal(row.marker.hasNextAction, true);
  assert.equal(row.marker.detail, "缺少构建结果");
});

test("冷恢复（legacy entry）：校验故障仍是 failed 并保留原因", () => {
  const reason = "Completion verifier request failed: provider unavailable";
  const projection = coldProject({
    goalVerificationEntries: [
      {
        payload: {
          targetId: TARGET_ID,
          verificationId: "verification-4",
          goalIteration: 4,
          status: "failed_closed",
          verification: { passed: false, reason },
        },
        timeCreated: T0 + 10,
      },
    ],
  });
  const row = onlyGoalVerifyRow(projection);
  assert.equal(row.marker.outcome, "failed");
  assert.equal(row.marker.detail, reason);
  assert.equal(row.marker.hasNextAction, undefined);
});

function goalVerificationMessage(terminal: {
  status: "completed" | "failed_closed";
  verification: { passed: boolean; reason: string; nextAction?: string };
}): MessageWithParts {
  const messageId = "msg-goal-verify-part";
  return {
    info: {
      id: messageId,
      sessionID: SESSION_ID,
      role: "assistant",
      time: { created: T0 + 5, completed: T0 + 10 },
      parentID: messageId,
    },
    parts: [
      {
        id: "part-goal-verify-4",
        sessionID: SESSION_ID,
        messageID: messageId,
        type: "timeline",
        timelineType: "goal_verification",
        display: "separator",
        status: terminal.status,
        targetId: TARGET_ID,
        verificationId: "verification-4",
        goalIteration: 4,
        verification: terminal.verification,
        time: { start: T0 + 5, end: T0 + 10 },
      },
    ],
  } as unknown as MessageWithParts;
}

test("冷恢复（timeline part）：续跑结论从持久化校验事实重建", () => {
  const projection = coldProject({
    messages: [
      goalVerificationMessage({
        status: "completed",
        verification: { passed: false, reason: "缺少构建结果", nextAction: "运行 pnpm build" },
      }),
    ],
  });
  const row = onlyGoalVerifyRow(projection);
  assert.equal(row.marker.outcome, "notSatisfied");
  assert.equal(row.marker.hasNextAction, true);
  assert.equal(row.marker.detail, "缺少构建结果");
});

test("冷恢复（timeline part）：故障原因随行还原", () => {
  const reason = "Completion verifier request failed: provider unavailable";
  const projection = coldProject({
    messages: [
      goalVerificationMessage({
        status: "failed_closed",
        verification: { passed: false, reason },
      }),
    ],
  });
  const row = onlyGoalVerifyRow(projection);
  assert.equal(row.marker.outcome, "failed");
  assert.equal(row.marker.detail, reason);
});

test("冷恢复：历史未通过校验不能覆盖后续暂停，保留迭代和恢复权限", () => {
  const projection = coldProject({
    target: {
      ...goal("paused"),
      time: { created: T0, updated: T0 + 20 },
      timeUsedSeconds: 65,
    } as ColdMergeInput["target"],
    messages: [
      goalVerificationMessage({
        status: "completed",
        verification: { passed: false, reason: "缺少构建结果", nextAction: "运行 pnpm build" },
      }),
    ],
  });
  const snapshot = projection.getSnapshot();
  assert.equal(snapshot.goal?.status, "paused");
  assert.equal(snapshot.goal.timeUsedSeconds, 65);
  assert.equal(snapshot.goal.iteration, 4);
  assert.equal(snapshot.goal.verifications.length, 1);
  assert.equal(onlyGoalVerifyRow(projection).marker.outcome, "notSatisfied");
  assert.equal(snapshot.availability.resumeGoal.allowed, true);
  assert.equal(snapshot.availability.pauseGoal.allowed, false);
});
