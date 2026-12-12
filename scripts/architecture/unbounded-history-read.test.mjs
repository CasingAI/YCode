import assert from "node:assert/strict";
import test from "node:test";
import {
  excessEventReads,
  excessHistoryReads,
} from "./unbounded-history-read.mjs";

test("无界历史守门识别可选链和字符串下标，忽略注释与字面量", () => {
  const code = `// store.messages()
    const hint = "store.messages()";
    store.messagesPage({}); store?.messages?.({}); store["messages"]({});`;
  assert.equal(excessHistoryReads("core/src/new.ts", code), 2);
});

test("登记文件不能新增全量读取", () => {
  const file = "core/src/runtime/methods/stable-fork-boundary.ts";
  assert.equal(excessHistoryReads(file, "store.messages({});"), 0);
  assert.equal(excessHistoryReads(file, "store.messages({}); store.messages({});"), 1);
});

test("事件守门识别可选链与字符串下标并按登记上限放行残留", () => {
  // server-operations 登记两处：缺页回落一处 + 同次装配单份材料回落一处。
  const file = "bootstrap/src/zcode-protocol/server-operations.ts";
  const code = `// store.getEvents(sessionId)
    const hint = "store.getEvents(sessionId)";
    store.getEvents(id); store?.getEvents?.(id); store["getEvents"](id);
    store.eventsPage({}); store.eventsByType({});`;
  // 三处调用都计数（可选链与字符串下标同口径），登记两处，超额一处。
  assert.equal(excessEventReads(file, code), 1);
  const registeredOnly = "store.getEvents(id); store.getEvents(id);";
  assert.equal(excessEventReads(file, registeredOnly), 0);
});

test("事件端口定义与内存实现自身豁免计数", () => {
  assert.equal(
    excessEventReads("contracts/src/interfaces/session.port.ts", "getEvents(sessionId);"),
    0,
  );
  assert.equal(
    excessEventReads(
      "contracts/src/events/in-memory-session-event-store.ts",
      "this.getEvents(sessionId); this.getEvents(sessionId);",
    ),
    0,
  );
});

test("未登记文件新增全量事件读取直接超额", () => {
  assert.equal(excessEventReads("core/src/new-file.ts", "store.getEvents(id);"), 1);
  assert.equal(excessEventReads("core/src/new-file.ts", "store.getEventsAfter(id, 1);"), 0);
});
