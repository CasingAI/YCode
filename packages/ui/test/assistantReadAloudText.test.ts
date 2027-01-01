import assert from "node:assert/strict";
import test from "node:test";
import { prepareReadAloudText, splitReadAloudChunks } from "../src/lib/readAloudText.js";

test("朗读文本去掉代码、图片、网址与 Markdown 标记，保留链接文字", () => {
  const markdown = [
    "# 标题",
    "",
    "这是**正文**，包含[链接文字](https://example.com/a)和图片![示意图](https://example.com/x.png)。",
    "",
    "```ts",
    "const secret = 1;",
    "```",
    "",
    "行内 `code` 不朗读，裸链接 https://example.com/b 也不朗读。",
    "",
    "- 第一条",
    "- [x] 已完成",
    "",
    "| 列一 | 列二 |",
    "| --- | --- |",
    "| 甲 | 乙 |",
    "",
    "<b>标签</b>内容",
  ].join("\n");

  const result = prepareReadAloudText(markdown);
  assert.match(result, /^标题/);
  assert.match(result, /这是正文，包含链接文字和图片/);
  assert.match(result, /行内\s*不朗读/);
  assert.match(result, /第一条/);
  assert.match(result, /已完成/);
  assert.match(result, /列一/);
  assert.match(result, /标签\s*内容/);
  assert.doesNotMatch(result, /const secret/);
  assert.doesNotMatch(result, /code/);
  assert.doesNotMatch(result, /example\.com/);
  assert.doesNotMatch(result, /示意图/);
  assert.doesNotMatch(result, /[#*`|]|\[x\]/);
});

test("只有代码块的回复清理后为空", () => {
  assert.equal(prepareReadAloudText("```js\nconsole.log('hi');\n```"), "");
});

test("朗读分段按句子切分且每段不超过上限", () => {
  const text = "第一句话。第二句话！第三句话？还有一句比较长的话，需要继续切分。";
  const chunks = splitReadAloudChunks(text, 12);
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    assert.ok(chunk.length > 0);
    assert.ok(chunk.length <= 12, `分段超长：${chunk}`);
  }
  assert.equal(chunks.join(""), text);
});

test("没有句末标点时按逗号软边界或硬切分段", () => {
  const text = "这是一个没有句号但是很长的句子，需要在逗号处断开然后再继续朗读";
  const chunks = splitReadAloudChunks(text, 20);
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 20);
  }
  assert.equal(chunks.join(""), text.replace(/\s+/g, ""));
});

test("按行朗读并忽略空行", () => {
  assert.deepEqual(splitReadAloudChunks("第一行\n\n第二行"), ["第一行", "第二行"]);
});

test("清理后的纯文本可直接交给分段", () => {
  const text = prepareReadAloudText("**你好**，[世界](https://example.com)。");
  assert.deepEqual(splitReadAloudChunks(text), ["你好，世界。"]);
});
