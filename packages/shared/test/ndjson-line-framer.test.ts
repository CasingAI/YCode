// NDJSON 帧解析器护栏（long-conversation-performance：线性收帧、物理行上限）。
// 覆盖：跨块行、LF 边界、空行、CRLF、跨块多字节 UTF-8、上限边界与错误信息、
// flushTrailing 尾帧、pendingBytes 计数。
import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_NDJSON_MAX_LINE_BYTES,
  NDJSON_FRAME_TOO_LARGE_CODE,
  NdjsonFrameTooLargeError,
  NdjsonLineFramer,
} from "../src/ndjson-line-framer.js";

const encoder = new TextEncoder();

function encode(text: string): Uint8Array {
  return encoder.encode(text);
}

test("默认上限为 1 MiB", () => {
  assert.equal(DEFAULT_NDJSON_MAX_LINE_BYTES, 1024 * 1024);
});

test("单 chunk 内多行一次返回", () => {
  const framer = new NdjsonLineFramer();
  assert.deepEqual(framer.push("a\nb\nc\n"), ["a", "b", "c"]);
  assert.equal(framer.pendingBytes, 0);
});

test("行跨多个 chunk", () => {
  const framer = new NdjsonLineFramer();
  assert.deepEqual(framer.push("he"), []);
  assert.equal(framer.pendingBytes, 2);
  assert.deepEqual(framer.push("llo"), []);
  assert.equal(framer.pendingBytes, 5);
  assert.deepEqual(framer.push("\n"), ["hello"]);
  assert.equal(framer.pendingBytes, 0);
});

test("LF 单独成块与 LF 后紧跟下一行", () => {
  const framer = new NdjsonLineFramer();
  assert.deepEqual(framer.push("a"), []);
  assert.deepEqual(framer.push("\n"), ["a"]);
  // "\nb" 只完成一个空行；"b" 尚无换行，留在 pending。
  assert.deepEqual(framer.push("\nb"), [""]);
  assert.equal(framer.pendingBytes, 1);
  assert.deepEqual(framer.push("\n"), ["b"]);
});

test("连续换行产生空字符串行", () => {
  const framer = new NdjsonLineFramer();
  assert.deepEqual(framer.push("a\n\nb\n"), ["a", "", "b"]);
  assert.deepEqual(framer.push("\n"), [""]);
  assert.deepEqual(framer.push("\n\n"), ["", ""]);
});

test("CRLF 只剥行尾单个 \\r", () => {
  const framer = new NdjsonLineFramer();
  assert.deepEqual(framer.push("a\r\nb\r\n"), ["a", "b"]);
  // 只剥一个 \r，剩余的属于内容。
  assert.deepEqual(framer.push("x\r\r\n"), ["x\r"]);
});

test("多字节 UTF-8 在任意字节切分点都不乱码", () => {
  const text = "你好🚀世界";
  const payload = encode(`${text}\n${text}\n`);
  for (let split = 0; split <= payload.length; split += 1) {
    const framer = new NdjsonLineFramer();
    const first = framer.push(payload.subarray(0, split));
    const second = framer.push(payload.subarray(split));
    assert.deepEqual([...first, ...second], [text, text], `split=${split} 乱码`);
    assert.equal(framer.pendingBytes, 0, `split=${split} 残留`);
  }
});

test("逐字节喂入多字节字符", () => {
  const text = "中😀文";
  const payload = encode(`${text}\n`);
  const framer = new NdjsonLineFramer();
  const lines: string[] = [];
  for (const byte of payload) {
    lines.push(...framer.push(Uint8Array.of(byte)));
  }
  assert.deepEqual(lines, [text]);
});

test("支持 string / Uint8Array / Buffer 输入", () => {
  const framer = new NdjsonLineFramer();
  assert.deepEqual(framer.push("str\n"), ["str"]);
  assert.deepEqual(framer.push(encode("u8\n")), ["u8"]);
  assert.deepEqual(framer.push(Buffer.from("buf\n", "utf8")), ["buf"]);
});

test("恰好等于上限通过，上限 + 1 抛错", () => {
  const framer = new NdjsonLineFramer(5);
  assert.deepEqual(framer.push("12345"), []);
  assert.equal(framer.pendingBytes, 5);
  assert.deepEqual(framer.push("\n"), ["12345"]);

  const tooLarge = new NdjsonLineFramer(5);
  assert.throws(
    () => tooLarge.push("123456"),
    (error: unknown) => {
      assert.ok(error instanceof NdjsonFrameTooLargeError);
      assert.equal(error.code, NDJSON_FRAME_TOO_LARGE_CODE);
      assert.equal(error.actualBytes, 6);
      assert.equal(error.maxBytes, 5);
      assert.match(error.message, /6 bytes/);
      assert.match(error.message, /5 bytes/);
      // 错误信息不得包含行内容。
      assert.equal(error.message.includes("123456"), false);
      return true;
    },
  );
});

test("上限按 UTF-8 字节而非字符计算", () => {
  // “你好” 为 6 字节。
  const exact = new NdjsonLineFramer(6);
  assert.deepEqual(exact.push("你好"), []);
  assert.deepEqual(exact.push("\n"), ["你好"]);

  const over = new NdjsonLineFramer(6);
  assert.throws(
    () => over.push("你好!"),
    (error: unknown) =>
      error instanceof NdjsonFrameTooLargeError && error.actualBytes === 7 && error.maxBytes === 6,
  );
});

test("跨 chunk 累计超限抛错", () => {
  const framer = new NdjsonLineFramer(5);
  assert.deepEqual(framer.push("123"), []);
  assert.throws(
    () => framer.push("456"),
    (error: unknown) => error instanceof NdjsonFrameTooLargeError && error.actualBytes === 6,
  );
});

test("单行超限即使同一 chunk 有换行也抛错", () => {
  const framer = new NdjsonLineFramer(5);
  assert.throws(
    () => framer.push("123456\n"),
    (error: unknown) => error instanceof NdjsonFrameTooLargeError && error.actualBytes === 6,
  );
});

test("flushTrailing 返回无换行尾帧并清空状态", () => {
  const framer = new NdjsonLineFramer();
  assert.deepEqual(framer.push("abc"), []);
  assert.equal(framer.pendingBytes, 3);
  assert.equal(framer.flushTrailing(), "abc");
  assert.equal(framer.pendingBytes, 0);
  assert.equal(framer.flushTrailing(), null);
});

test("flushTrailing 尾帧同样剥离单个 \\r", () => {
  const framer = new NdjsonLineFramer();
  assert.deepEqual(framer.push("line\r"), []);
  assert.equal(framer.flushTrailing(), "line");
});

test("flushTrailing 支持跨块多字节尾帧", () => {
  const framer = new NdjsonLineFramer();
  assert.deepEqual(framer.push("你"), []);
  assert.deepEqual(framer.push("好"), []);
  assert.equal(framer.flushTrailing(), "你好");
});

test("无尾帧时 flushTrailing 返回 null", () => {
  const framer = new NdjsonLineFramer();
  assert.deepEqual(framer.push("done\n"), ["done"]);
  assert.equal(framer.flushTrailing(), null);
});

test("pendingBytes 随完成行与未完成行准确变化", () => {
  const framer = new NdjsonLineFramer();
  assert.deepEqual(framer.push("ab\ncd"), ["ab"]);
  assert.equal(framer.pendingBytes, 2);
  assert.deepEqual(framer.push("e\nf"), ["cde"]);
  assert.equal(framer.pendingBytes, 1);
  assert.equal(framer.flushTrailing(), "f");
  assert.equal(framer.pendingBytes, 0);
});

test("默认上限允许恰好 1 MiB 的行", () => {
  const framer = new NdjsonLineFramer();
  const line = "a".repeat(DEFAULT_NDJSON_MAX_LINE_BYTES);
  assert.deepEqual(framer.push(line), []);
  assert.deepEqual(framer.push("\n"), [line]);
  assert.equal(framer.pendingBytes, 0);
});

test("非法上限构造参数被拒绝", () => {
  assert.throws(() => new NdjsonLineFramer(0));
  assert.throws(() => new NdjsonLineFramer(-1));
  assert.throws(() => new NdjsonLineFramer(Number.NaN));
});
