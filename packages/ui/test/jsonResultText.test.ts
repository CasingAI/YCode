import assert from "node:assert/strict";
import test from "node:test";
import {
  JSON_RESULT_CACHE_MAX_CHARS,
  JSON_RESULT_CACHE_MAX_ENTRIES,
  JSON_RESULT_MAX_SOURCE_LENGTH,
  getJsonResultPresentationCacheStatsForTest,
  presentJsonResultText,
  resetJsonResultPresentationCacheForTest,
} from "../src/lib/jsonResultText.js";

test("紧凑 JSON 对象与数组格式化成两空格缩进", () => {
  const objectResult = presentJsonResultText('{"name":"抖音","items":[1,true,null]}');
  assert.equal(objectResult.kind, "json");
  assert.equal(
    objectResult.text,
    '{\n  "name": "抖音",\n  "items": [\n    1,\n    true,\n    null\n  ]\n}',
  );

  const arrayResult = presentJsonResultText(' [ {"a":1} ] ');
  assert.equal(arrayResult.kind, "json");
  assert.equal(arrayResult.text, '[\n  {\n    "a": 1\n  }\n]');
});

test("非对象/数组与无效 JSON 保持原文", () => {
  for (const text of ['"字符串"', "123", "true", "null", "hello", "{},\nnext line", '{"a":']) {
    const result = presentJsonResultText(text);
    assert.equal(result.kind, "plain");
    assert.equal(result.text, text);
  }
});

test("缓存条目数有上限，连续识别超过上限后仍保持有界", () => {
  resetJsonResultPresentationCacheForTest();
  for (let index = 0; index < JSON_RESULT_CACHE_MAX_ENTRIES + 12; index += 1) {
    presentJsonResultText(JSON.stringify({ index, payload: "项".repeat(20) }));
  }
  const stats = getJsonResultPresentationCacheStatsForTest();
  assert.ok(stats.entries <= JSON_RESULT_CACHE_MAX_ENTRIES);
  assert.ok(stats.totalChars <= JSON_RESULT_CACHE_MAX_CHARS);
  assert.equal(stats.entries, JSON_RESULT_CACHE_MAX_ENTRIES);
});

test("缓存总字符数有上限，大条目会把旧条目挤出去", () => {
  resetJsonResultPresentationCacheForTest();
  const payload = "x".repeat(70_000);
  for (let index = 0; index < 5; index += 1) {
    presentJsonResultText(JSON.stringify({ index, payload }));
  }
  const stats = getJsonResultPresentationCacheStatsForTest();
  assert.ok(stats.totalChars <= JSON_RESULT_CACHE_MAX_CHARS);
  assert.ok(stats.entries < 5);
});

test("超长输入不解析、不进入缓存", () => {
  resetJsonResultPresentationCacheForTest();
  const oversized = `{"payload":"${"a".repeat(JSON_RESULT_MAX_SOURCE_LENGTH)}"}`;
  const result = presentJsonResultText(oversized);
  assert.equal(result.kind, "oversized");
  assert.equal(result.text, oversized);
  assert.deepEqual(getJsonResultPresentationCacheStatsForTest(), { entries: 0, totalChars: 0 });
});

test("格式化结果超长时回退原文且不进入缓存", () => {
  resetJsonResultPresentationCacheForTest();
  const compactArray = `[${Array.from({ length: 80_000 }, () => "1").join(",")}]`;
  assert.ok(compactArray.length <= JSON_RESULT_MAX_SOURCE_LENGTH);
  const result = presentJsonResultText(compactArray);
  assert.equal(result.kind, "oversized");
  assert.equal(result.text, compactArray);
  assert.deepEqual(getJsonResultPresentationCacheStatsForTest(), { entries: 0, totalChars: 0 });
});

test("解析失败的候选文本也缓存未命中结果", () => {
  resetJsonResultPresentationCacheForTest();
  const invalid = '{"broken":';
  const first = presentJsonResultText(invalid);
  assert.equal(first.kind, "plain");
  assert.equal(first.text, invalid);
  assert.equal(getJsonResultPresentationCacheStatsForTest().entries, 1);
  const second = presentJsonResultText(invalid);
  assert.equal(second.kind, "plain");
  assert.equal(second.text, invalid);
  assert.equal(getJsonResultPresentationCacheStatsForTest().entries, 1);
});
