import assert from "node:assert/strict";
import test from "node:test";
import {
  ZCODE_PROTOCOL_NAME,
  ZCODE_PROTOCOL_VERSION,
  zcodeKnownSyntheticUserMessageSourceSchema,
  zcodeSyntheticUserMessageSourceSchema,
  zcodeSessionStateSnapshotSchema,
} from "../src/index.js";

// 共享会话库里实际出现、但本词表尚未收录的来源值。
const UNKNOWN_SOURCES_IN_SHARED_DB = [
  "silent_turn_reminder",
  "interrupt_marker",
  "compact_file_reference",
  "resume_referenced_session_context",
  "plan_file_reference",
];

function buildSnapshot(source: unknown) {
  return {
    protocol: { name: ZCODE_PROTOCOL_NAME, version: ZCODE_PROTOCOL_VERSION },
    session: {
      sessionId: "sess_1",
      workspace: { workspacePath: "/example/workspace", workspaceKey: "/example/workspace" },
      sessionKind: "interactive",
      title: "example",
      mode: "build",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    },
    settings: {
      model: { available: [] },
      thoughtLevel: { enabled: false, available: [] },
      mode: { current: "build" },
    },
    projection: {
      sessionId: "sess_1",
      status: "idle",
      mode: "build",
      turnCount: 0,
      totalTokenCount: 0,
      contextUsed: 0,
      contextWindow: 200000,
      pendingPermissions: [],
      activeToolCalls: [],
      backgroundJobs: [],
    },
    runtime: { eventSeq: 0, stateRevision: 0, pendingRequestIds: [] },
    messages: [
      {
        info: {
          messageId: "msg_1",
          sessionId: "sess_1",
          role: "user",
          time: { created: 1 },
          agent: "agent",
          source,
        },
        parts: [],
      },
    ],
  };
}

test("source 的已知值保留精确字面量类型", () => {
  const parsed = zcodeSyntheticUserMessageSourceSchema.parse("fork");
  const literal: "fork" = parsed;
  assert.equal(literal, "fork");
});

test("source 未知值通过校验且原样保留", () => {
  for (const source of UNKNOWN_SOURCES_IN_SHARED_DB) {
    assert.equal(zcodeSyntheticUserMessageSourceSchema.safeParse(source).success, true, source);
    assert.equal(zcodeSyntheticUserMessageSourceSchema.parse(source), source);
  }
});

test("source 空串、非字符串仍被拒绝", () => {
  assert.equal(zcodeSyntheticUserMessageSourceSchema.safeParse("").success, false);
  assert.equal(zcodeSyntheticUserMessageSourceSchema.safeParse(42).success, false);
  assert.equal(zcodeSyntheticUserMessageSourceSchema.safeParse(null).success, false);
});

test("封闭枚举拒绝未知来源值，即侧边栏缺行的成因", () => {
  assert.equal(zcodeKnownSyntheticUserMessageSourceSchema.safeParse("fork").success, true);
  assert.equal(
    zcodeKnownSyntheticUserMessageSourceSchema.safeParse("silent_turn_reminder").success,
    false,
  );
});

test("含未知 source 的 session/read 响应整体通过校验且值原样保留", () => {
  const snapshot = zcodeSessionStateSnapshotSchema.parse(buildSnapshot("silent_turn_reminder"));
  const source: string | undefined = snapshot.messages[0]?.info.source;
  assert.equal(source, "silent_turn_reminder");
});

test("含未知 source 的响应仍拒绝结构错误", () => {
  const broken = buildSnapshot("silent_turn_reminder") as Record<string, unknown>;
  broken.messages = [{ info: { messageId: "msg_1" }, parts: [] }];
  assert.equal(zcodeSessionStateSnapshotSchema.safeParse(broken).success, false);
});
