import assert from "node:assert/strict";
import test from "node:test";
import { parseCompactBoundaryPayload, type ForkCommitBundle } from "@zcode/contracts";
import { MessageHistoryImpl } from "../src/agent/message-history.js";
import { hydrateMessageHistoryFromSession } from "../src/agent/session-history-hydrator.js";
import {
  CompactPhase,
  CompactReason,
  CompactTimelineStatus,
  CompactTrigger,
  SessionEventType,
} from "../src/runtime/deps.js";
import { compactActiveConversation } from "../src/runtime/methods/compact-active.js";
import { forkStableConversationAtMessage } from "../src/runtime/methods/session-fork.js";
import {
  COMPACT_ACTIVE_ENTRIES,
  TRACE,
  createGate,
  createGatedCompactModel,
  createRuntime,
  createStore,
  type StoredMessage,
} from "./helpers/fork-during-compaction-fixture.js";
import {
  parentTranscript,
  runFork,
  sessionFixture,
} from "./helpers/subagent-fork-identity-fixtures.js";

function compactionRecords(messages: readonly StoredMessage[]) {
  const compactionParts: Array<{ messageId: string; part: Record<string, any> }> = [];
  const compactionTimelines: Array<{ messageId: string; part: Record<string, any> }> = [];
  const summaryMessages: Array<{ messageId: string; info: Record<string, any> }> = [];
  const messageIds = new Set<string>();
  for (const message of messages) {
    if (message.info.summary)
      summaryMessages.push({ messageId: message.info.id, info: message.info });
    for (const part of message.parts) {
      if (part.type === "compaction") {
        compactionParts.push({ messageId: message.info.id, part });
        messageIds.add(message.info.id);
      }
      if (part.type === "timeline" && part.timelineType === "context_compaction") {
        compactionTimelines.push({ messageId: message.info.id, part });
        messageIds.add(message.info.id);
      }
    }
  }
  return { compactionParts, compactionTimelines, summaryMessages, messageIds };
}

function childMessageIdMap(bundle: ForkCommitBundle): Map<string, string> {
  const map = new Map<string, string>();
  for (const [childId, parentId] of Object.entries<string>(bundle.copySources?.messages ?? {})) {
    map.set(parentId, childId);
  }
  return map;
}

async function restoredHistory(bundle: ForkCommitBundle): Promise<string> {
  const history = new MessageHistoryImpl();
  await hydrateMessageHistoryFromSession({ history, messages: bundle.messages });
  return JSON.stringify(history.borrowReadOnlyRuntimeEntries());
}

test("压缩运行中的持久化记录不进入 Fork 历史，且父压缩在 Fork 后完成", async (t) => {
  const parentId = "sess_compact_running_parent";
  const initial = [
    ...parentTranscript(parentId, "r1_"),
    ...parentTranscript(parentId, "r2_"),
  ] as unknown as StoredMessage[];
  const session = sessionFixture(parentId);
  const { store, commits } = createStore(session, initial);
  const gate = createGate();
  const { runtime, events } = createRuntime(store, parentId, {
    activeEntries: COMPACT_ACTIVE_ENTRIES,
    latestConversationMessageId: "r2_answer",
  });

  const compactionPromise = compactActiveConversation.call(
    runtime as never,
    undefined,
    TRACE,
    events,
    {
      model: createGatedCompactModel(gate) as never,
      trigger: CompactTrigger.Manual,
    },
  );
  t.after(async () => {
    gate.release();
    await compactionPromise;
  });
  await Promise.race([
    gate.started,
    compactionPromise.then(() => assert.fail("父压缩必须先到达模型流等待点")),
  ]);
  const running = compactionRecords(await store.messages());
  assert.equal(running.compactionParts.length, 1, "压缩开始应落一条 running compaction 标记");
  assert.equal(
    running.compactionParts[0]!.part.timelineStatus,
    CompactTimelineStatus.Started,
    "运行中标记状态是 started",
  );
  assert.equal(
    running.compactionParts[0]!.part.compactBoundary,
    undefined,
    "运行中标记还不是已提交 boundary",
  );
  assert.equal(running.compactionTimelines.length, 1, "压缩开始应落一条 running 时间线");
  assert.equal(running.summaryMessages.length, 0, "挂起期间不应已有 summary");

  const fork = await runFork({ runtime }, "r2_");
  assert.equal(commits.length, 1, "Fork 应产生一次原子提交");
  const bundle = commits[0]!;
  assert.equal(fork.parentSessionId, parentId);
  assert.equal(bundle.messages.length, initial.length + 2, "只复制到稳定边界并追加 fork notice");

  const copiedSourceIds = new Set(Object.values(bundle.copySources?.messages ?? {}));
  for (const runningMessageId of running.messageIds) {
    assert.equal(
      copiedSourceIds.has(runningMessageId),
      false,
      "运行中压缩追加的消息不得进入子会话历史",
    );
  }
  const childCompaction = compactionRecords(bundle.messages);
  assert.equal(childCompaction.compactionParts.length, 0, "子会话不得含新的压缩标记");
  assert.equal(childCompaction.compactionTimelines.length, 0, "子会话不得含新的压缩时间线");
  assert.equal(childCompaction.summaryMessages.length, 0, "子会话不得含新的压缩摘要");
  const restored = await restoredHistory(bundle);
  assert.match(restored, /fixture answer/);
  assert.doesNotMatch(restored, /Compaction summary for fixture/);

  gate.release();
  const result = await compactionPromise;
  assert.equal(result.outcome, "compacted", "父压缩在 Fork 后仍应完成");
  assert.equal(
    events.some((event) => event.type === SessionEventType.CompactCompleted),
    true,
    "父压缩应发出 CompactCompleted",
  );

  const finished = compactionRecords(await store.messages());
  assert.equal(finished.summaryMessages.length, 1, "父会话应写入 compact summary");
  assert.equal(
    finished.compactionParts.filter((item) => item.part.compactBoundary).length,
    1,
    "父会话应写入带 boundary 的已完成压缩标记",
  );
  assert.equal(
    finished.compactionTimelines[0]!.part.status,
    CompactTimelineStatus.Completed,
    "父压缩时间线应收敛为 completed",
  );

  const forkAfter = await runFork({ runtime }, "r2_");
  assert.equal(commits.length, 2, "压缩完成后仍应能 Fork");
  assert.equal(forkAfter.parentSessionId, parentId);
  const afterSourceIds = new Set(Object.values(commits[1]!.copySources?.messages ?? {}));
  for (const messageId of finished.messageIds) {
    assert.equal(afterSourceIds.has(messageId), false, "已完成压缩追加的记录仍在边界之后");
  }
});

test("边界内更早已完成的压缩记录随 Fork 继承并重映射到 child", async () => {
  const parentId = "sess_compact_history_parent";
  const summaryId = "h1_summary";
  const oldBoundary = {
    boundaryId: "cmp_boundary_h1",
    trigger: CompactTrigger.Manual,
    phase: CompactPhase.StandaloneTurn,
    compactReason: CompactReason.UserRequested,
    preCompactTokenCount: 900,
    postCompactTokenCount: 120,
    summarizedMessageCount: 2,
    lastSummarizedMessageId: "h1_answer",
    summaryMessageIds: [summaryId],
    preservedSegment: {
      headMessageId: "h2_prompt",
      anchorMessageId: summaryId,
      tailMessageId: "h2_answer",
    },
    traceId: "trace_fixture",
    // 压缩发生在独立 turn，boundary.turnId 不属于被复制的消息 anchor；
    // 它必须由 createForkIdentityMap 的 compaction 分支单独注册并重映射。
    turnId: "h1_compact_turn",
  };
  const summaryMessage = {
    info: {
      id: summaryId,
      sessionID: parentId,
      role: "user",
      time: { created: 30 },
      agent: "fixture-agent",
      summary: { title: "Compact summary", body: "earlier work", diffs: [] },
      semantics: {
        origin: "agent_runtime",
        kind: "compact_summary",
        uiVisibility: "hidden",
        providerVisibility: "visible",
        transcriptVisibility: "hidden",
      },
    },
    parts: [
      {
        id: "h1_summary_text",
        sessionID: parentId,
        messageID: summaryId,
        type: "text",
        text: "earlier work",
        synthetic: true,
        time: { start: 30, end: 30 },
      },
      {
        id: "h1_summary_compact",
        sessionID: parentId,
        messageID: summaryId,
        type: "compaction",
        auto: false,
        trigger: CompactTrigger.Manual,
        phase: CompactPhase.StandaloneTurn,
        compactReason: CompactReason.UserRequested,
        operationId: "cmp_op_h1",
        timelineStatus: CompactTimelineStatus.Completed,
        summaryMessageId: summaryId,
        tail_start_id: "h1_answer",
        compactBoundary: oldBoundary,
        time: { start: 29, end: 30 },
      },
    ],
  };
  const timelineMessage = {
    info: {
      id: "h1_compact_timeline",
      sessionID: parentId,
      role: "assistant",
      parentID: summaryId,
      time: { created: 30, completed: 30 },
      agent: "fixture-agent",
      finish: "completed",
      semantics: {
        origin: "system",
        kind: "timeline_event",
        uiVisibility: "visible",
        providerVisibility: "hidden",
        transcriptVisibility: "visible",
      },
    },
    parts: [
      {
        id: "h1_compact_timeline_part",
        sessionID: parentId,
        messageID: "h1_compact_timeline",
        type: "timeline",
        timelineType: "context_compaction",
        display: "separator",
        status: CompactTimelineStatus.Completed,
        operationId: "cmp_op_h1",
        boundaryId: "cmp_boundary_h1",
        summaryMessageId: summaryId,
        anchorMessageId: summaryId,
        preCompactTokenCount: 900,
        postCompactTokenCount: 120,
        time: { start: 29, end: 30 },
      },
      {
        id: "h1_compact_timeline_marker",
        sessionID: parentId,
        messageID: "h1_compact_timeline",
        type: "compaction",
        auto: false,
        trigger: CompactTrigger.Manual,
        operationId: "cmp_op_h1",
        timelineStatus: CompactTimelineStatus.Completed,
        boundaryId: "cmp_boundary_h1",
        summaryMessageId: summaryId,
        tail_start_id: "h1_answer",
        time: { start: 29, end: 30 },
      },
    ],
  };
  const initial = [
    ...parentTranscript(parentId, "h1_"),
    summaryMessage,
    timelineMessage,
    ...parentTranscript(parentId, "h2_"),
  ] as unknown as StoredMessage[];
  const sourceSnapshot = JSON.stringify(initial);
  const session = sessionFixture(parentId);
  const { store, commits } = createStore(session, initial);
  const { runtime } = createRuntime(store, parentId, {
    latestConversationMessageId: "h2_answer",
  });

  await runFork({ runtime }, "h2_");
  assert.equal(commits.length, 1, "Fork 应产生一次原子提交");
  const bundle = commits[0]!;
  const childId = bundle.child.id;
  const parentToChild = childMessageIdMap(bundle);
  const childIds = new Set(bundle.messages.map((message) => message.info.id));

  const child = compactionRecords(bundle.messages);
  assert.equal(child.summaryMessages.length, 1, "旧 summary 消息应随历史复制");
  assert.equal(child.compactionParts.length, 2, "两份已完成的压缩标记都应继承");
  assert.equal(child.compactionTimelines.length, 1, "旧压缩时间线应继承");

  const boundaryPart = child.compactionParts.find((item) => item.part.compactBoundary)!;
  const markerPart = child.compactionParts.find((item) => !item.part.compactBoundary)!;
  const timelinePart = child.compactionTimelines[0]!.part;
  const clonedBoundary = parseCompactBoundaryPayload(boundaryPart.part.compactBoundary);

  assert.equal(boundaryPart.part.sessionID, childId);
  assert.equal(boundaryPart.part.operationId, "cmp_op_h1", "operationId 是操作身份，不重映射");
  assert.equal(clonedBoundary.boundaryId, "cmp_boundary_h1", "boundaryId 是恢复去重键，不重映射");
  assert.equal(boundaryPart.part.summaryMessageId, parentToChild.get(summaryId));
  assert.equal(boundaryPart.part.tail_start_id, parentToChild.get("h1_answer"));
  assert.equal(clonedBoundary.lastSummarizedMessageId, parentToChild.get("h1_answer"));
  assert.deepEqual(clonedBoundary.summaryMessageIds, [parentToChild.get(summaryId)]);
  assert.deepEqual(clonedBoundary.preservedSegment, {
    headMessageId: parentToChild.get("h2_prompt"),
    anchorMessageId: parentToChild.get(summaryId),
    tailMessageId: parentToChild.get("h2_answer"),
  });
  // boundary.turnId 指向未被复制的压缩 turn，仍必须被注册并映射成 child-local 身份。
  assert.ok(clonedBoundary.turnId, "压缩 boundary 的 turn 必须存在");
  assert.notEqual(
    clonedBoundary.turnId,
    "h1_compact_turn",
    "压缩 boundary 的 turn 必须 child-local",
  );
  assert.equal(
    childIds.has(clonedBoundary.turnId),
    false,
    "turn 身份不是消息 id，不应混入消息集合",
  );

  assert.equal(markerPart.part.summaryMessageId, parentToChild.get(summaryId));
  assert.equal(markerPart.part.tail_start_id, parentToChild.get("h1_answer"));
  assert.equal(markerPart.part.timelineStatus, CompactTimelineStatus.Completed);
  assert.equal(timelinePart.sessionID, childId);
  assert.equal(timelinePart.summaryMessageId, parentToChild.get(summaryId));
  assert.equal(timelinePart.anchorMessageId, parentToChild.get(summaryId));
  assert.equal(timelinePart.operationId, "cmp_op_h1");
  assert.equal(timelinePart.boundaryId, "cmp_boundary_h1");

  const restored = await restoredHistory(bundle);
  assert.match(restored, /earlier work/);
  assert.match(restored, /fixture answer/);

  const referenced = [
    boundaryPart.part.summaryMessageId,
    boundaryPart.part.tail_start_id,
    clonedBoundary.lastSummarizedMessageId,
    ...clonedBoundary.summaryMessageIds,
    clonedBoundary.preservedSegment!.headMessageId,
    clonedBoundary.preservedSegment!.anchorMessageId,
    clonedBoundary.preservedSegment!.tailMessageId,
    timelinePart.summaryMessageId,
    timelinePart.anchorMessageId,
  ];
  for (const messageId of referenced) {
    assert.ok(messageId, "引用不得为空");
    assert.equal(childIds.has(messageId), true, `重映射引用 ${messageId} 必须在 child 历史内`);
    assert.notEqual(messageId, summaryId, "不得残留父消息身份");
  }

  assert.equal(
    JSON.stringify(await store.messages()),
    sourceSnapshot,
    "Fork 不得原地修改父会话持久化历史",
  );
});

test("边界不在活跃 transcript：Fork 拒绝且不提交", async () => {
  const parentId = "sess_compact_unstable_boundary";
  const initial = [
    ...parentTranscript(parentId, "u1_"),
    ...parentTranscript(parentId, "u2_"),
  ] as unknown as StoredMessage[];
  const { store, commits } = createStore(sessionFixture(parentId), initial);
  const { runtime } = createRuntime(store, parentId, {
    latestConversationMessageId: "u2_answer",
  });

  await assert.rejects(
    forkStableConversationAtMessage.call(runtime as never, {
      sourceCommandId: "cmd_unstable_fork",
      goalBoundary: { kind: "none" },
      target: {
        productTurnId: "u2_prompt",
        transcriptTurnId: "u2_turn",
        orderedMessageIds: ["u2_prompt", "u1_answer"],
        boundaryMessageId: "u1_answer",
      } as never,
    }),
    /not a contiguous active transcript segment/,
  );
  assert.equal(commits.length, 0, "边界不可解析时不得进入原子提交");
});
