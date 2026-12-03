import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { SessionEventType, type MessageWithParts, type SessionEvent } from "@zcode/contracts";
import type { ConversationRow, TimelineMarkerRow } from "@zcode/shared/zcode-protocol-v4";
import { mergeColdConversationEvents } from "../src/zcode-protocol-v4/cold-event-merge.js";
import { ProductProjection } from "../src/zcode-protocol-v4/product-projection.js";

// 回归：docs/specs/cold-hydration-running-turn-marker-order.md
// 实测样本 sess_subagent_agent_d73bc238（2026-11-24 截图，三条 marker 压在用户消息上方）：
// 子代理唯一轮（turn_ae15b3c5，13:07:32 开跑）轮前 8ms 有 model_change 持久事实，
// 轮中 13:34 auto compact（phase=mid_turn）。冷恢复（运行中订阅 / 重启）后时间线必须与
// live 投影同形：轮顶恰一条「正在使用」，compact marker 停留在轮内且时间戳为真实压缩时刻。

const SESSION_ID = "sess_subagent_agent_d73bc238-053a-4d0a-98b9-e39f59b7e322";
const PHANTOM_TURN = "turn_9f08c979-cc0e-4778-bd0e-cf7843234086";
const REAL_TURN = "turn_ae15b3c5-606a-4c82-a69a-f02508dd14b2";
const USER_MESSAGE_ID = "msg_mwupm48m_546c80fb-0f87-4997-89f2-a553dfeb8abb";
const COMPACT_OPERATION = "cmp_ccf46919-ccbb-4dfd-9d86-bcfd103df7ca";

// 日志实况：model_selected 13:07:32.357（seq2，挂在从未 turn_started 的幻影预开轮上），
// turn_started 13:07:32.472（seq3），compact_started 13:34:10.820（seq2969），
// compact_completed 13:35:28.189（seq2975）。
const T_MODEL_SELECTED = Date.parse("2026-11-24T13:07:32.357Z");
const T_TURN_STARTED = Date.parse("2026-11-24T13:07:32.472Z");
const T_COMPACT_START = Date.parse("2026-11-24T13:34:10.820Z");
const T_COMPACT_END = Date.parse("2026-11-24T13:35:28.189Z");

const PROVIDER = "cliproxy-codex-2";
const MODEL = "codex-6c3b1ab0/gpt-6.2-sol";

// fixture 中 compact part 的真实区间（timeline/compaction part time.start）：
// 无内存事件的重启冷恢复用它还原 Started→终态事件对。
const T_PART_COMPACT_START = 1_795_527_250_798;

function loadFixtureMessages(): MessageWithParts[] {
  const fixturePath = new URL(
    "./fixtures/cold-hydration-running-compact-session.json",
    import.meta.url,
  );
  return JSON.parse(fs.readFileSync(fixturePath, "utf8")) as MessageWithParts[];
}

let eventSeq = 0;
function memoryEvent(
  type: SessionEventType,
  turnId: string,
  timestampMs: number,
  payload: Record<string, unknown>,
): SessionEvent {
  eventSeq += 1;
  return {
    id: `mem-${type}-${eventSeq}`,
    sessionId: SESSION_ID,
    type,
    timestamp: new Date(timestampMs),
    traceId: "trace-live",
    sequenceNumber: eventSeq,
    payload,
    turnId,
  } as unknown as SessionEvent;
}

function liveMemoryEvents(): SessionEvent[] {
  return [
    // 子代理新会话首次绑定模型：previousModelSelection=null（∅→X 边界），
    // 事件挂在从未 turn_started 的预开轮上。
    memoryEvent(SessionEventType.ModelSelected, PHANTOM_TURN, T_MODEL_SELECTED, {
      contextWindow: 272000,
      modelSelection: {
        providerId: PROVIDER,
        modelId: MODEL,
        options: { reasoningLevel: "high" },
      },
      effectiveReasoningLevel: "high",
      previousModelSelection: null,
      supportedThoughtLevels: ["minimal", "low", "medium", "high"],
    }),
    memoryEvent(SessionEventType.TurnStarted, REAL_TURN, T_TURN_STARTED, {
      executionStartedAt: T_TURN_STARTED,
      turnNumber: 0,
      input: "Implement approved Step4 session-agent backend typed review ...",
      messageId: USER_MESSAGE_ID,
      queryId: "query_716080d4-8073-434c-b19b-0050016e4ea4",
    }),
    memoryEvent(SessionEventType.ModelRequest, REAL_TURN, T_TURN_STARTED + 100, {
      messages: [],
      providerId: PROVIDER,
      modelId: MODEL,
      querySource: "subagent",
      reasoningLevel: "high",
    }),
    memoryEvent(SessionEventType.ToolCallStarted, REAL_TURN, T_TURN_STARTED + 2000, {
      toolCallId: "call_live_1",
      tool: "read_file",
    }),
    memoryEvent(SessionEventType.CompactStarted, REAL_TURN, T_COMPACT_START, {
      operationId: COMPACT_OPERATION,
      auto: true,
      trigger: "auto",
      phase: "mid_turn",
      compactReason: "context_limit",
      startedAt: T_COMPACT_START,
    }),
    memoryEvent(SessionEventType.CompactCompleted, REAL_TURN, T_COMPACT_END, {
      operationId: COMPACT_OPERATION,
      auto: true,
      trigger: "auto",
      phase: "mid_turn",
      compactReason: "context_limit",
      startedAt: T_COMPACT_START,
      endedAt: T_COMPACT_END,
    }),
    memoryEvent(SessionEventType.ToolCallStarted, REAL_TURN, T_COMPACT_END + 1000, {
      toolCallId: "call_live_2",
      tool: "read_file",
    }),
  ];
}

function projectMergedEvents(memoryEvents: readonly SessionEvent[]): ConversationRow[] {
  const merged = mergeColdConversationEvents({
    sessionId: SESSION_ID,
    messages: loadFixtureMessages(),
    memoryEvents,
  });
  const projection = new ProductProjection(SESSION_ID, "epoch-1");
  for (const event of merged.events) projection.applyEvent(event as SessionEvent);
  return projection.getSnapshot().rows.window;
}

function markerRows(rows: readonly ConversationRow[]): TimelineMarkerRow[] {
  return rows.filter((row): row is TimelineMarkerRow => row.kind === "timelineMarker");
}

function assertLiveShapedTimeline(rows: readonly ConversationRow[]): void {
  const markers = markerRows(rows);
  const userInputRow = rows.find((row) => row.kind === "userInput");
  assert.ok(userInputRow, "user input row must exist");

  // 轮顶落位由 lane 表达；请求发起后才会追加分隔线，原始行号在用户输入之后。
  const leadingMarkers = markers.filter((row) => row.lane === "lightBoundary");
  assert.equal(leadingMarkers.length, 1);
  assert.equal(leadingMarkers[0]!.marker.type, "modelChange");
  assert.equal(leadingMarkers[0]!.marker.toModel, MODEL);
  assert.equal(leadingMarkers[0]!.marker.toThought, "high");
  assert.equal(leadingMarkers[0]!.turnId, userInputRow.turnId);

  // compact marker 停留在用户消息之后的轮内，不夹在 marker 堆里。
  const compactMarkers = markers.filter((row) => row.marker.type === "compact");
  assert.equal(compactMarkers.length, 1);
  assert.ok(compactMarkers[0]!.rowId > userInputRow.rowId);
  // 时间戳是真实压缩时刻，不是 baseMs+序号（13:07:32 附近）。
  assert.equal(compactMarkers[0]!.createdAt, T_COMPACT_START);
  // compact marker 与用户消息同轮：不得落在 hydrate-turn-* 幻影轮上。
  assert.equal(compactMarkers[0]!.turnId, userInputRow.turnId);

  // 无幻影轮 turnHeader：真实轮之外不允许出现 hydrate-turn-* 标题行。
  const headers = rows.filter((row) => row.kind === "turnHeader");
  assert.equal(headers.length, 1);
}

test("运行中轮冷恢复：compact marker 落在轮内且轮顶只有一条「正在使用」", () => {
  const rows = projectMergedEvents(liveMemoryEvents());
  assertLiveShapedTimeline(rows);
});

test("重启后冷恢复（无内存事件）：合成 compact 带真实时间戳，落在所属轮内", () => {
  const rows = projectMergedEvents([]);
  const markers = markerRows(rows);
  const userInputRow = rows.find((row) => row.kind === "userInput");
  assert.ok(userInputRow, "user input row must exist");

  const leadingMarkers = markers.filter((row) => row.lane === "lightBoundary");
  assert.equal(leadingMarkers.length, 1);
  assert.equal(leadingMarkers[0]!.marker.type, "modelChange");
  assert.equal(leadingMarkers[0]!.turnId, userInputRow.turnId);

  const compactMarkers = markers.filter((row) => row.marker.type === "compact");
  assert.equal(compactMarkers.length, 1);
  assert.ok(compactMarkers[0]!.rowId > userInputRow.rowId);
  // 修复前合成 compact 事件的时间戳退化为 baseMs+序号（轮启动附近）；
  // 终态快照 part 按区间还原 Started→终态事件对，行 createdAt 取压缩开始时刻。
  assert.equal(compactMarkers[0]!.createdAt, T_PART_COMPACT_START);
  assert.equal(compactMarkers[0]!.turnId, userInputRow.turnId);
});
