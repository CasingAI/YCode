import assert from "node:assert/strict";
import test from "node:test";
import { READ_ALOUD_SAMPLE_RATE, synthesizeReadAloudPcm } from "../src/lib/zhimaTtsClient.js";

test("用内嵌语音模型在本地合成中文 PCM", { timeout: 30_000 }, async () => {
  assert.equal(READ_ALOUD_SAMPLE_RATE, 24000);
  const pcm = await synthesizeReadAloudPcm("你好，这是一个离线语音测试。");
  assert.ok(pcm instanceof Float32Array);
  assert.ok(pcm.length > 1000, `语音过短：${pcm.length}`);
  assert.ok(
    pcm.some((sample) => Math.abs(sample) > 0.01),
    "合成结果应包含非静音采样",
  );
  assert.ok(pcm.every((sample) => Number.isFinite(sample)));
});

test("连续合成请求按顺序执行且每次都有输出", { timeout: 30_000 }, async () => {
  const [first, second] = await Promise.all([
    synthesizeReadAloudPcm("第一段。"),
    synthesizeReadAloudPcm("第二段。"),
  ]);
  assert.ok(first.length > 0);
  assert.ok(second.length > 0);
});
