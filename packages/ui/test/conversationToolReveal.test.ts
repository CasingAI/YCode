import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationRow } from "@zcode/shared/zcode-protocol-v4";
import { readToolLayoutOpen, setToolLayoutOpen } from "../src/store/toolLayoutOpenStore.js";
import { buildProcessPersistOpenKey } from "../src/v4/conversationProcessOpenKey.js";
import { revealConversationToolCall } from "../src/v4/conversationToolReveal.js";
import { buildConversationTurnRenderUnitFrame } from "../src/v4/conversationTurnRenderUnits.js";

const context = { sessionId: "sess-reveal-test", logEpoch: "epoch-1" };

function buildUnit() {
  const base = { turnId: "turn-1", createdAt: 1, createdAtSeq: 1 };
  const bash = (rowId: number): ConversationRow => ({
    ...base,
    kind: "toolCall",
    rowId,
    toolCallId: `reveal-call-${rowId}`,
    toolName: "Bash",
    status: "running",
    inputText: '{"command":"pnpm lint"}',
    input: { command: "pnpm lint" },
  });
  const rows: ConversationRow[] = [
    {
      ...base,
      kind: "turnHeader",
      rowId: 1,
      origin: "userInput",
      executionKind: "agent",
      state: "running",
      startedAt: 1,
    },
    { ...base, kind: "userInput", rowId: 2, text: "测试", origin: "realUser" },
    bash(3),
    { ...base, kind: "assistantText", rowId: 4, state: "complete", text: "继续下一步" },
    bash(5),
  ];
  const unit = buildConversationTurnRenderUnitFrame(rows).entries[0]?.unit;
  assert.ok(unit);
  return unit;
}

test("前台工具定位按实际 flow 边界展开所属过程组，不误开同轮其他组或其他会话", () => {
  const unit = buildUnit();
  const earlierKey = buildProcessPersistOpenKey(
    context.sessionId,
    context.logEpoch,
    "process:row:3",
  );
  const targetKey = buildProcessPersistOpenKey(
    context.sessionId,
    context.logEpoch,
    "process:row:5",
  );
  const otherKey = buildProcessPersistOpenKey("other-session", context.logEpoch, "process:row:5");
  for (const key of [earlierKey, targetKey, otherKey, "reveal-call-5"]) {
    setToolLayoutOpen(key, false);
  }
  assert.equal(revealConversationToolCall(unit, 5, context), true);
  assert.equal(readToolLayoutOpen(targetKey), true);
  assert.equal(readToolLayoutOpen("reveal-call-5"), true);
  assert.equal(readToolLayoutOpen(earlierKey), false);
  assert.equal(readToolLayoutOpen(otherKey), false);
  assert.equal(revealConversationToolCall(unit, 5, context), true);
  assert.equal(readToolLayoutOpen(targetKey), true);
  assert.equal(readToolLayoutOpen("reveal-call-5"), true);
});

test("定位目标不在当前轮或不是工具行时，不改写展开态", () => {
  const unit = buildUnit();
  setToolLayoutOpen("reveal-call-3", false);
  assert.equal(revealConversationToolCall(unit, 999, context), false);
  assert.equal(revealConversationToolCall(unit, 4, context), false);
  assert.equal(readToolLayoutOpen("reveal-call-3"), false);
});
