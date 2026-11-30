import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { resolveElicitationFocusTarget } from "../src/lib/elicitationFocus.js";

// Windows 检出的工作区是 CRLF，统一成 LF 后再做跨行匹配。
const dialogSource = readFileSync(
  new URL("../src/ElicitationDialog.tsx", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");

test("没有焦点索引或题目没有选项时不指定落点", () => {
  assert.equal(resolveElicitationFocusTarget(-1, 5), null);
  assert.equal(resolveElicitationFocusTarget(0, 0), null);
  assert.equal(resolveElicitationFocusTarget(2, 0), null);
});

test("索引落在选项范围内时聚焦对应选项", () => {
  assert.equal(resolveElicitationFocusTarget(0, 5), "option");
  assert.equal(resolveElicitationFocusTarget(4, 5), "option");
});

test("索引等于选项数时聚焦自定义回答输入框", () => {
  assert.equal(resolveElicitationFocusTarget(5, 5), "customInput");
});

test("索引超出选项数加一时不指定落点", () => {
  assert.equal(resolveElicitationFocusTarget(6, 5), null);
});

test("焦点 effect 只依赖稳定标量，不依赖随快照变化的对象引用", () => {
  const startIndex = dialogSource.indexOf(
    "resolveElicitationFocusTarget(\n      activeOptionIndex",
  );
  assert.notEqual(startIndex, -1, "找不到焦点 effect");
  const depsIndex = dialogSource.indexOf("}, [activeOptionIndex", startIndex);
  assert.notEqual(depsIndex, -1, "找不到焦点 effect 的依赖数组");
  const depsEndIndex = dialogSource.indexOf(");", depsIndex);
  const effectSource = dialogSource.slice(startIndex, depsEndIndex);
  const deps = dialogSource.slice(depsIndex, depsEndIndex);

  assert.equal(deps, "}, [activeOptionIndex, questionIndex]");
  assert.doesNotMatch(effectSource, /\[currentQuestion\]|\[request\]|\[questions\]/);
});
