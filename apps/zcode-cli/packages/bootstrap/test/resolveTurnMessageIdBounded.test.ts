import assert from "node:assert/strict";
import test from "node:test";
import type { MessageWithParts, SessionInfo } from "@zcode/contracts";
import { forkSession } from "../src/zcode-protocol/server-operations.js";
import type { ZCodeProtocolAgentServerContext } from "../src/zcode-protocol/server-types.js";

// turn 定位分块扫描等价性（清单 #10）：resolveTurnMessageId 改走
// orderedMessageIds + messagesPage 分块扫描后，目标轮定位结果必须与旧
// 全量活动投影扫描逐条一致（含“离开目标轮前返回已找到 assistant”的
// legacy 语义）；缺窄查能力的旧存储回落全量路径，结果同样一致。
// 本测试以 forkSession 为公开入口：捕获传给 forkFromCheckpoint 的
// targetMessageId 作为定位结果证据。

const SESSION_ID = "sess-turn-resolve";
const T0 = 1_700_000_000_000;

function message(id: string, role: "user" | "assistant", time: number): MessageWithParts {
  return {
    info: {
      id,
      sessionID: SESSION_ID,
      role,
      time: { created: time },
      agent: "main",
      ...(role === "assistant" ? { parentID: "msg-user-0" } : {}),
    },
    parts: [
      {
        id: `part-${id}`,
        sessionID: SESSION_ID,
        messageID: id,
        type: "text",
        text: id,
      },
    ],
  } as unknown as MessageWithParts;
}

function buildMessages(): MessageWithParts[] {
  // 三轮：每轮一条 user + 一条 assistant。定位 turnIndex=1 应落在第二轮 assistant。
  return [
    message("msg-user-0", "user", T0),
    message("msg-assistant-0", "assistant", T0 + 1),
    message("msg-user-1", "user", T0 + 2),
    message("msg-assistant-1", "assistant", T0 + 3),
    message("msg-user-2", "user", T0 + 4),
    message("msg-assistant-2", "assistant", T0 + 5),
  ];
}

function buildSession(): SessionInfo {
  return {
    id: SESSION_ID,
    projectID: "project-test",
    taskType: "interactive",
    slug: SESSION_ID,
    directory: "C:/ws/test",
    path: "C:/ws/test",
    title: "turn 定位测试",
    traceID: "trace-turn-resolve",
    version: "test",
    time: { created: T0, updated: T0 + 10_000 },
  } as unknown as SessionInfo;
}

interface Harness {
  context: ZCodeProtocolAgentServerContext;
  forkTargets: Array<{ targetCheckpointId?: string; targetMessageId?: string }>;
}

function makeHarness(withNarrowReads: boolean): Harness {
  const messages = buildMessages();
  const byId = new Map(messages.map((entry) => [String(entry.info.id), entry]));
  const forkTargets: Harness["forkTargets"] = [];
  const app = {
    sessionId: SESSION_ID,
    traceId: "trace-turn-resolve",
    getMode: () => "build",
    getModel: () => "",
    getThoughtLevel: () => undefined,
    forkFromCheckpoint: async (input: {
      targetCheckpointId?: string;
      targetMessageId?: string;
    }) => {
      forkTargets.push(input);
      // registerForkedSession 需要子会话已落库；本测试只断言定位结果，
      // 在此抛错截断后续注册链（定位已在 forkTargets 中留证）。
      throw new Error("stop-after-target-capture");
    },
  };
  const record = {
    app,
    eventStore: {
      getEvents: async () => [],
      getLatestSequenceNumber: async () => 0,
      eventsByType: async () => [],
    },
    taskType: "interactive",
    persistence: "immediate",
    workspace: {
      workspacePath: "C:/ws/test/__turn_resolve_fixture__",
      workspaceKey: "ws-turn-resolve",
    },
    createdAt: T0,
    updatedAt: T0 + 10_000,
    stateRevision: 0,
    traceContext: { traceId: "trace-turn-resolve", spanId: "span-turn-resolve" },
    protocolEventSequences: new Map(),
    protocolToolInputTransmissions: new Map(),
    memoryEnabled: false,
    nativeSearchEnhancementsEnabled: false,
    modelContextBudgetStrategy: "default",
    hasActiveTurn: () => false,
  };
  const sessionStore: Record<string, unknown> = {
    getSession: async () => buildSession(),
    messages: async () => messages,
  };
  if (withNarrowReads) {
    sessionStore.orderedMessageIds = async () => messages.map((entry) => String(entry.info.id));
    sessionStore.messagesPage = async (input: { messageIds?: readonly string[] }) => {
      const ids = input.messageIds ?? [];
      return ids
        .map((id) => byId.get(id))
        .filter((entry): entry is MessageWithParts => entry !== undefined);
    };
  }
  const context = {
    deps: { sessionStore },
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
  };
  return { context: context as unknown as ZCodeProtocolAgentServerContext, forkTargets };
}

async function resolveTurnViaFork(
  harness: Harness,
  turnIndex: number,
): Promise<string | undefined> {
  await assert.rejects(
    () =>
      forkSession(harness.context, {
        sessionId: SESSION_ID,
        target: { kind: "turn", turnIndex },
      }),
    /stop-after-target-capture/,
  );
  return harness.forkTargets.at(-1)?.targetMessageId;
}

test("分块扫描与全量回落的 turn 定位结果一致", async () => {
  for (const turnIndex of [0, 1, 2]) {
    const narrow = makeHarness(true);
    const narrowResult = await resolveTurnViaFork(narrow, turnIndex);

    const full = makeHarness(false);
    const fullResult = await resolveTurnViaFork(full, turnIndex);

    assert.equal(
      narrowResult,
      fullResult,
      `turnIndex=${turnIndex} 时窄读分块与全量回落必须定位到同一条 assistant`,
    );
    assert.equal(narrowResult, `msg-assistant-${turnIndex}`);
  }
});

test("不存在的 turnIndex 两条路径都拒绝定位", async () => {
  for (const withNarrowReads of [true, false]) {
    const harness = makeHarness(withNarrowReads);
    await assert.rejects(
      () =>
        forkSession(harness.context, {
          sessionId: SESSION_ID,
          target: { kind: "turn", turnIndex: 99 },
        }),
      /Cannot resolve assistant message for turnIndex=99/,
    );
    assert.equal(harness.forkTargets.length, 0, "定位失败不得调用 forkFromCheckpoint");
  }
});
