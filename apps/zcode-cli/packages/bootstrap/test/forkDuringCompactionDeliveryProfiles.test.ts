import assert from "node:assert/strict";
import test from "node:test";
import {
  CompactTimelineStatus,
  SessionEventType,
  type MessageWithParts,
  type SessionEvent,
  type SessionStorePort,
} from "@zcode/contracts";
import {
  applyConversationDeltas,
  conversationTopic,
  type CommandEnvelope,
  type ConversationRow,
  type ConversationSnapshot,
  type ConversationTopicFrame,
  type RoutedTopicWireFrame,
  type StableForkTarget,
} from "@zcode/shared/zcode-protocol-v4";
import { ConversationV4Gateway, type V4GatewayHost } from "../src/zcode-protocol-v4/v4-gateway.js";
// 经生产注册表取 handler：直接 import fork-edit-retry 会先于 handlers/index 求值，
// 触发 executor ↔ index 循环依赖的 TDZ。注册表入口与生产加载顺序一致。
import { NATIVE_HANDLERS } from "../src/zcode-protocol-v4/commands/handlers/index.js";
import { resolveStableForkTargetFromTranscript } from "../src/zcode-protocol-v4/stable-fork-target.js";
import type {
  V4CommandCoreHost,
  V4SessionRecordView,
} from "../src/zcode-protocol-v4/commands/types.js";

const T0 = 1_700_000_000_000;
const SESSION_ID = "session-fork-compaction";
const TURN_ID = "turn-fork-compaction";
const USER_MESSAGE_ID = "msg-user-fork-compaction";
const ASSISTANT_MESSAGE_ID = "msg-assistant-fork-compaction";
const ASSISTANT_PART_ID = "part-assistant-fork-compaction";
const COMPACT_OPERATION_ID = "compact-op-fork-compaction";
const LOG_EPOCH = "epoch-fork-compaction";
const FORKED_SESSION_ID = "session-forked-child";
const TRACE_ID = "trace-fork-compaction";

interface Harness {
  gateway: ConversationV4Gateway;
  sent: RoutedTopicWireFrame[];
  forkCalls: StableForkTarget[];
  ingestBaseTurn(): void;
  ingestCompactStarted(): void;
  ingestCompactCompleted(): void;
  snapshot(): ConversationSnapshot;
  forkEnvelope(commandId: string, target: { rowId: number; entityId: string }): CommandEnvelope;
  dispose(): void;
}

function transcriptMessages(): MessageWithParts[] {
  return [
    {
      info: {
        id: USER_MESSAGE_ID,
        sessionID: SESSION_ID,
        role: "user",
        time: { created: T0 },
        metadata: { executionKind: "agent" },
      },
      parts: [
        {
          id: `part-${USER_MESSAGE_ID}`,
          sessionID: SESSION_ID,
          messageID: USER_MESSAGE_ID,
          type: "text",
          text: "给我一个可以 fork 的稳定回复",
        },
      ],
    },
    {
      info: {
        id: ASSISTANT_MESSAGE_ID,
        sessionID: SESSION_ID,
        role: "assistant",
        parentID: USER_MESSAGE_ID,
        time: { created: T0 + 1 },
      },
      parts: [
        {
          id: ASSISTANT_PART_ID,
          sessionID: SESSION_ID,
          messageID: ASSISTANT_MESSAGE_ID,
          type: "text",
          text: "稳定回复",
        },
      ],
    },
  ] as unknown as MessageWithParts[];
}

function publisherSnapshot(gateway: ConversationV4Gateway): ConversationSnapshot {
  const publisher = (
    gateway as unknown as {
      publishers: Map<string, { getSnapshot(): ConversationSnapshot }>;
    }
  ).publishers.get(SESSION_ID);
  assert.ok(publisher, "会话订阅/摄取后应存在 publisher");
  return publisher.getSnapshot();
}

function stableAssistantRow(
  snapshot: ConversationSnapshot,
): Extract<ConversationRow, { kind: "assistantText" }> {
  const rows = snapshot.rows.window.filter(
    (row): row is Extract<ConversationRow, { kind: "assistantText" }> =>
      row.kind === "assistantText",
  );
  assert.equal(rows.length, 1, "应恰有一条 assistant 文本行");
  return rows[0]!;
}

function completeFrames(sent: readonly RoutedTopicWireFrame[]): ConversationTopicFrame[] {
  return sent.flatMap((wire) =>
    wire.kind === "complete" ? [wire.frame as ConversationTopicFrame] : [],
  );
}

function createHarness(): Harness {
  let sequenceNumber = 0;
  const sent: RoutedTopicWireFrame[] = [];
  const forkCalls: StableForkTarget[] = [];
  const errors: Array<{ scope: string; error: unknown }> = [];

  const messages = transcriptMessages();
  // 只承载 stable-fork resolver 读取的持久边界/目标事实；真正复制由 mock 的
  // forkStableConversation 代表 runtime 完成。
  const forkStore = {
    readTarget: async () => null,
    sessionEntries: async () => [],
    saveMessage: async () => {},
  } as unknown as SessionStorePort;

  let gatewayRef!: ConversationV4Gateway;
  const sessionRecord = {
    app: { sessionId: SESSION_ID },
    traceContext: { traceId: TRACE_ID, spanId: "span-fork-compaction" },
    workspace: { workspacePath: "C:/ws/fork-compaction" },
    persistence: "immediate",
  } as unknown as V4SessionRecordView;

  const coreHost: V4CommandCoreHost = {
    getRecord: (sessionId) => (sessionId === SESSION_ID ? sessionRecord : undefined),
    resolveRowActionTarget: (sessionId, target, action) =>
      gatewayRef.resolveRowActionTarget(sessionId, target, action) ?? null,
    resolveStableForkTarget: async (sessionId, rowId) => {
      const candidate = gatewayRef.resolveStableForkCandidate(sessionId, rowId);
      if (!candidate) return { ok: false, reasonCode: "guard.forkTargetAmbiguous" };
      if (!candidate.ok) return candidate;
      return resolveStableForkTargetFromTranscript({
        candidate: candidate.candidate,
        messages,
        store: forkStore,
      });
    },
    forkStableConversation: async (_sessionId, options) => {
      forkCalls.push(options.target);
      return { forkedSessionId: FORKED_SESSION_ID };
    },
  };

  const host = {
    sessionExists: (sessionId: string) => sessionId === SESSION_ID,
    emitWireFrame: (wire: RoutedTopicWireFrame) => {
      sent.push(wire);
    },
    onError: (scope: string, error: unknown) => {
      errors.push({ scope, error });
    },
    // 真实命令执行面：forkAssistant 走生产 handler，而不是测试内重写。
    executeCommand: async (envelope: CommandEnvelope) =>
      NATIVE_HANDLERS.forkAssistant(coreHost, envelope),
  } as unknown as V4GatewayHost;

  const gateway = new ConversationV4Gateway(host, {
    now: () => T0,
    createLogEpoch: () => LOG_EPOCH,
  });
  gatewayRef = gateway;

  const event = (type: SessionEventType, payload: unknown): SessionEvent => {
    sequenceNumber += 1;
    return {
      id: `event-fork-compaction-${String(sequenceNumber)}`,
      sessionId: SESSION_ID,
      turnId: TURN_ID,
      type,
      timestamp: new Date(T0 + sequenceNumber),
      traceId: TRACE_ID,
      sequenceNumber,
      payload,
    } as unknown as SessionEvent;
  };

  const compactEvent = (type: SessionEventType, status: CompactTimelineStatus): SessionEvent =>
    event(type, {
      operationId: COMPACT_OPERATION_ID,
      messageId: `message-${COMPACT_OPERATION_ID}`,
      partId: `part-${COMPACT_OPERATION_ID}`,
      status,
      trigger: "manual",
      display: "separator",
      phase: "standalone_turn",
    });

  return {
    gateway,
    sent,
    forkCalls,
    ingestBaseTurn() {
      gateway.ingest(
        SESSION_ID,
        event(SessionEventType.SessionCreated, { contextWindow: 200_000 }),
      );
      gateway.ingest(
        SESSION_ID,
        event(SessionEventType.TurnStarted, {
          turnNumber: 1,
          input: "给我一个可以 fork 的稳定回复",
          messageId: USER_MESSAGE_ID,
          executionKind: "agent",
          intent: {
            sourceCommandId: "cmd-base",
            queueItemId: "q-base",
            clientId: "client-test",
            kind: "sendText",
            mode: "readonly",
          },
        }),
      );
      gateway.ingest(
        SESSION_ID,
        event(SessionEventType.ModelStreaming, {
          kind: "text_start",
          delta: "稳定回复",
          done: false,
          assistantMessageId: ASSISTANT_MESSAGE_ID,
          partId: ASSISTANT_PART_ID,
        }),
      );
      gateway.ingest(
        SESSION_ID,
        event(SessionEventType.ModelStreaming, {
          kind: "text_end",
          delta: "",
          done: true,
          assistantMessageId: ASSISTANT_MESSAGE_ID,
          partId: ASSISTANT_PART_ID,
        }),
      );
      gateway.ingest(
        SESSION_ID,
        event(SessionEventType.TurnComplete, {
          response: "稳定回复",
          tokenCount: 4,
          toolCallCount: 0,
          historyRoundCount: 1,
          duration: 10,
          resultType: "success",
        }),
      );
    },
    ingestCompactStarted() {
      gateway.ingest(
        SESSION_ID,
        compactEvent(SessionEventType.CompactStarted, CompactTimelineStatus.Started),
      );
    },
    ingestCompactCompleted() {
      gateway.ingest(
        SESSION_ID,
        compactEvent(SessionEventType.CompactCompleted, CompactTimelineStatus.Completed),
      );
    },
    snapshot() {
      return publisherSnapshot(gateway);
    },
    forkEnvelope(commandId, target) {
      return {
        commandId,
        clientId: "client-test",
        sessionId: SESSION_ID,
        type: "forkAssistant",
        payload: { target },
        // fork 的 revision 仅作审计；代际与目标可解析性才是准入条件。
        baseRevision: 0,
        baseLogEpoch: LOG_EPOCH,
        issuedAt: T0,
      } as CommandEnvelope;
    },
    dispose() {
      gateway.dispose();
      assert.deepEqual(errors, [], "真实网关链路不应产生 host 错误");
    },
  };
}

test("桌面应用压缩实时增量后，仍可从稳定回复 Fork", async (t) => {
  const harness = createHarness();
  t.after(() => harness.dispose());
  harness.ingestBaseTurn();
  const desktop = await harness.gateway.subscribe({
    topic: conversationTopic(SESSION_ID),
    connectionId: "desktop-connection",
    clientMode: "desktop-continuous",
  });
  assert.equal(desktop.initialFrame?.payload.kind, "snapshot");
  if (desktop.initialFrame?.payload.kind !== "snapshot") return;
  let snapshot = desktop.initialFrame.payload.snapshot;
  assert.equal(stableAssistantRow(snapshot).actions?.canFork, true);
  harness.sent.length = 0;

  harness.gateway.setConnectionFlowState({
    connectionId: "desktop-connection",
    state: "saturated",
  });
  harness.ingestCompactStarted();
  harness.gateway.setConnectionFlowState({ connectionId: "desktop-connection", state: "drained" });
  const liveFrames = completeFrames(harness.sent);
  assert.ok(liveFrames.length > 0);
  for (const { payload } of liveFrames) {
    assert.equal(payload.kind, "deltas");
    if (payload.kind === "deltas") snapshot = applyConversationDeltas(snapshot, payload.deltas);
  }
  await assertForkDuringCompaction(harness, snapshot, "cmd-fork-desktop");
});

for (const mode of ["snapshot", "resume"] as const) {
  test(`手机在压缩期间以 ${mode} 恢复订阅后，仍可从稳定回复 Fork`, async (t) => {
    const harness = createHarness();
    t.after(() => harness.dispose());
    harness.ingestBaseTurn();
    const subscription = {
      topic: conversationTopic(SESSION_ID),
      connectionId: "web-connection",
      clientMode: "web-remote-replayable",
    };
    const initial = await harness.gateway.subscribe(subscription);
    assert.ok(initial.initialFrame?.payload.kind === "snapshot");
    const baseline = initial.initialFrame;
    harness.gateway.unsubscribe({
      topic: subscription.topic,
      connectionId: subscription.connectionId,
      subscriptionId: initial.ack.subscriptionId,
    });
    harness.ingestCompactStarted();
    const recovered = await harness.gateway.subscribe({
      ...subscription,
      ...(mode === "resume"
        ? { base: { logEpoch: initial.ack.logEpoch, seq: baseline.toSeq } }
        : {}),
    });
    assert.equal(recovered.ack.mode, mode);
    const payload = recovered.initialFrame?.payload;
    assert.ok(payload);
    const snapshot =
      payload.kind === "snapshot"
        ? payload.snapshot
        : applyConversationDeltas(baseline.payload.snapshot, payload.deltas);
    await assertForkDuringCompaction(harness, snapshot, "cmd-fork-web");
  });
}

async function assertForkDuringCompaction(
  harness: Harness,
  snapshot: ConversationSnapshot,
  commandId: string,
): Promise<void> {
  assert.ok(snapshot.control.activeWorks.some((work) => work.kind === "compact"));
  assert.equal(snapshot.availability.compact.allowed, false);
  assert.equal(snapshot.availability.fork.allowed, true);
  const row = stableAssistantRow(snapshot);
  assert.equal(row.actions?.canFork, true);

  const ack = await harness.gateway.handleCommand(
    harness.forkEnvelope(commandId, { rowId: row.rowId, entityId: row.entityId }),
  );
  assert.equal(ack.status, "accepted");
  assert.equal(ack.result?.type, "forkAssistant");
  assert.equal(ack.result?.sessionId, FORKED_SESSION_ID);
  assert.equal(harness.forkCalls.length, 1);
  assert.equal(harness.forkCalls[0]?.boundaryMessageId, ASSISTANT_MESSAGE_ID);
  assert.deepEqual(harness.forkCalls[0]?.orderedMessageIds, [
    USER_MESSAGE_ID,
    ASSISTANT_MESSAGE_ID,
  ]);
  assert.ok(harness.snapshot().control.activeWorks.some((work) => work.kind === "compact"));
  harness.ingestCompactCompleted();
  assert.equal(
    harness.snapshot().control.activeWorks.some((work) => work.kind === "compact"),
    false,
  );
  assert.equal(stableAssistantRow(harness.snapshot()).actions?.canFork, true);
}
