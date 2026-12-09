import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@zcode/contracts";
import { CowMap, CowSet } from "../src/zcode-protocol-v4/copy-on-write-collections.js";
import { ProductProjection } from "../src/zcode-protocol-v4/product-projection.js";

const T0 = 1_700_000_000_000;
const SESSION_ID = "session-cow-candidate";
const TURN_ID = "turn-cow-candidate";

let sequenceNumber = 0;
function event(type: SessionEventType, payload: unknown, offsetMs: number): SessionEvent {
  sequenceNumber += 1;
  return {
    id: `event-${sequenceNumber}`,
    sessionId: SESSION_ID,
    turnId: TURN_ID,
    type,
    timestamp: new Date(T0 + offsetMs),
    traceId: "trace-cow-candidate",
    sequenceNumber,
    payload,
  } as unknown as SessionEvent;
}

/**
 * 覆盖 Cow 候选要写的全部高频表：rowsByTurnId / rowIndexById（行 append）、
 * messageIdByRowId（assistant 锚点）、toolRowIdByCallId 与
 * fileToolInputPreviewByCallId（write 工具流式预览，含 pending 累计与发布两条
 * 整值替换路径）、subagentReportedUsageByAgentId（终态 usage 合并）、
 * entityIdByRowId / turnHeaderRowIdByTurnId / compact marker 与 pendingInteractions
 * guard（TurnComplete）。两个 turn 触发新轮升级与轮下标分组扩张。
 */
function scenarioEvents(): SessionEvent[] {
  return [
    event(
      SessionEventType.TurnStarted,
      { turnNumber: 1, input: "写文件并派子代理", executionKind: "agent" },
      0,
    ),
    event(
      SessionEventType.ModelStreaming,
      { kind: "text_start", assistantMessageId: "assistant-cow-1", partId: "part-1" },
      100,
    ),
    event(
      SessionEventType.ModelStreaming,
      {
        kind: "text_delta",
        assistantMessageId: "assistant-cow-1",
        partId: "part-1",
        delta: "开工。",
      },
      200,
    ),
    event(
      SessionEventType.ModelStreaming,
      {
        kind: "tool_input_start",
        toolCallId: "call-write-1",
        assistantMessageId: "assistant-cow-1",
        toolName: "write",
      },
      400,
    ),
    event(
      SessionEventType.ModelStreaming,
      {
        kind: "tool_input_delta",
        toolCallId: "call-write-1",
        assistantMessageId: "assistant-cow-1",
        delta: '{"file_path":"a.txt",',
      },
      500,
    ),
    event(
      SessionEventType.ModelStreaming,
      {
        kind: "tool_input_delta",
        toolCallId: "call-write-1",
        assistantMessageId: "assistant-cow-1",
        delta: '"content":"hi"}',
      },
      1_700,
    ),
    event(
      SessionEventType.SubagentSpawned,
      {
        agentId: "agent-1",
        agentType: "general-purpose",
        childSessionId: "child-agent-1",
        parentToolCallId: "call-agent-1",
        description: "复核写入",
        prompt: "去做",
        status: "running",
        background: false,
      },
      1_750,
    ),
    event(
      SessionEventType.SubagentStopped,
      {
        agentId: "agent-1",
        agentType: "general-purpose",
        childSessionId: "child-agent-1",
        parentToolCallId: "call-agent-1",
        status: "completed",
        background: false,
        totalToolUseCount: 3,
        totalReasoningDurationMs: 1_200,
      },
      1_900,
    ),
    event(
      SessionEventType.ToolCallResult,
      {
        toolCallId: "call-write-1",
        duration: 1_500,
        result: { success: true, content: "written" },
      },
      2_000,
    ),
    event(
      SessionEventType.ModelComplete,
      {
        assistantMessageId: "assistant-cow-1",
        content: "开工。文件已写入。",
        stopReason: "end_turn",
        toolCallCount: 1,
        usage: { outputTokens: 16 },
      },
      2_100,
    ),
    event(SessionEventType.TurnComplete, {
      response: "开工。文件已写入。",
      tokenCount: 16,
      toolCallCount: 2,
      duration: 2_100,
      resultType: "success",
    }),
    event(
      SessionEventType.TurnStarted,
      { turnNumber: 2, input: "继续", executionKind: "agent" },
      2_200,
    ),
    event(
      SessionEventType.ModelStreaming,
      {
        kind: "text_start",
        assistantMessageId: "assistant-cow-2",
        partId: "part-2",
      },
      2_300,
    ),
    event(
      SessionEventType.ModelStreaming,
      {
        kind: "text_delta",
        assistantMessageId: "assistant-cow-2",
        partId: "part-2",
        delta: "继续推进。",
      },
      2_400,
    ),
    event(
      SessionEventType.ModelComplete,
      {
        assistantMessageId: "assistant-cow-2",
        content: "继续推进。",
        stopReason: "end_turn",
        toolCallCount: 0,
        usage: { outputTokens: 4 },
      },
      2_500,
    ),
    event(SessionEventType.TurnComplete, {
      response: "继续推进。",
      tokenCount: 4,
      toolCallCount: 0,
      duration: 300,
      resultType: "success",
    }),
  ];
}

test("CowMap/CowSet：首写复制不改写 base，读路径走当前视图", () => {
  const base = new Map<string, number>([["a", 1]]);
  const cow = new CowMap(base);
  assert.equal(cow.get("a"), 1);
  assert.equal(cow.size, 1);
  assert.equal(cow.has("b"), false);
  assert.equal(cow.delete("missing"), false);
  assert.equal(base.size, 1, "删除不存在的键不应产生自有副本");
  cow.set("b", 2);
  assert.deepEqual([...base.entries()], [["a", 1]], "首写复制后 base 必须保持原样");
  assert.deepEqual(
    [...cow.entries()],
    [
      ["a", 1],
      ["b", 2],
    ],
  );
  assert.equal(cow.delete("a"), true);
  assert.equal(base.has("a"), true, "删除不得影响 base");
  const materialized = cow.materialize();
  assert.ok(!(materialized instanceof CowMap));
  assert.equal(materialized.get("a"), undefined);
  assert.equal(materialized.get("b"), 2);

  const baseSet = new Set<string>(["x"]);
  const cowSet = new CowSet(baseSet);
  assert.equal(cowSet.has("x"), true);
  assert.equal(cowSet.add("x"), cowSet, "添加已存在的值不产生自有副本");
  assert.equal(baseSet.size, 1);
  cowSet.add("y");
  assert.deepEqual([...baseSet], ["x"], "首写复制后 base 必须保持原样");
  assert.equal(cowSet.size, 2);
  assert.equal(cowSet.union(new Set(["z"])).size, 3);
  assert.equal(cowSet.intersection(new Set(["x"])).size, 1);
  assert.equal(cowSet.difference(new Set(["x"])).size, 1);
  assert.equal(cowSet.isSubsetOf(new Set(["x", "y"])), true);
  assert.equal(cowSet.isSupersetOf(new Set(["x"])), true);
  assert.equal(cowSet.isDisjointFrom(new Set(["z"])), true);
  assert.equal(cowSet.materialize().size, 2);
});

test("原子拒绝逐事件零污染；接受路径与非原子直播终态逐字段一致", () => {
  const events = scenarioEvents();
  const rejectThenCommit = new ProductProjection(SESSION_ID, "epoch-cow");
  const acceptAtomic = new ProductProjection(SESSION_ID, "epoch-cow");
  const plainLive = new ProductProjection(SESSION_ID, "epoch-cow");
  for (const item of events) {
    const before = JSON.stringify(rejectThenCommit.getSnapshot());
    const rejected = rejectThenCommit.applyEventAtomically(item, () => false);
    assert.equal(rejected, null);
    assert.equal(
      JSON.stringify(rejectThenCommit.getSnapshot()),
      before,
      `原子拒绝污染了已发布状态：${item.type}`,
    );
    rejectThenCommit.applyEvent(item);
    const accepted = acceptAtomic.applyEventAtomically(item, () => true);
    assert.ok(accepted);
    const liveDeltas = plainLive.applyEvent(item);
    assert.deepEqual(accepted, liveDeltas, `接受路径 delta 与直播不一致：${item.type}`);
  }
  assert.equal(
    JSON.stringify(acceptAtomic.getSnapshot()),
    JSON.stringify(plainLive.getSnapshot()),
    "接受路径终态与非原子直播不一致",
  );
  assert.equal(
    JSON.stringify(rejectThenCommit.getSnapshot()),
    JSON.stringify(plainLive.getSnapshot()),
    "拒绝后提交的终态与纯直播不一致",
  );
});
