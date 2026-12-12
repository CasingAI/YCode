import assert from "node:assert/strict";
import test from "node:test";
import { excessHistoryReads } from "./unbounded-history-read.mjs";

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
