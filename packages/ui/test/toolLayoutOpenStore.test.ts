import assert from "node:assert/strict";
import test from "node:test";
import {
  readToolLayoutOpen,
  setToolLayoutOpen,
  subscribeToolLayoutOpen,
} from "../src/store/toolLayoutOpenStore.js";

test("工具展开态按 key 通知，重复展开幂等，取消订阅后不再通知", () => {
  let notifications = 0;
  const unsubscribe = subscribeToolLayoutOpen("terminal-reveal", () => notifications++);
  assert.equal(readToolLayoutOpen("terminal-reveal"), undefined);
  setToolLayoutOpen("other-terminal", true);
  assert.equal(notifications, 0);
  setToolLayoutOpen("terminal-reveal", true);
  assert.equal(notifications, 1);
  setToolLayoutOpen("terminal-reveal", true);
  assert.equal(notifications, 1);
  setToolLayoutOpen("terminal-reveal", false);
  assert.equal(notifications, 2);
  assert.equal(readToolLayoutOpen("terminal-reveal"), false);
  unsubscribe();
  setToolLayoutOpen("terminal-reveal", true);
  assert.equal(notifications, 2);
});
