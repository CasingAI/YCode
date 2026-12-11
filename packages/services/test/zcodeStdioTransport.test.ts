// Host 侧 stdio 传输治理（long-conversation-performance）：线性收帧、1 MiB 帧上限、
// stdin 背压。用 PassThrough 伪造 stdout/stdin/stderr，验证帧边界与发送路径。
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { ZCodeProtocolMessage } from "@zcode/shared";
import { ZCodeStdioTransport } from "../src/zcode-agent/zcodeStdioTransport.js";

const MAX_FRAME_BYTES = 1024 * 1024;

interface FakeChildHarness {
  child: ChildProcessWithoutNullStreams;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
}

function createFakeChild(): FakeChildHarness {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr,
    pid: 4242,
    killed: false,
    exitCode: null,
    signalCode: null,
  }) as unknown as ChildProcessWithoutNullStreams;
  return { child, stdin, stdout, stderr };
}

async function settleMacrotasks(): Promise<void> {
  for (let index = 0; index < 4; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function closeHarness(harness: FakeChildHarness): void {
  harness.stdout.end();
  harness.stderr.end();
  harness.stdin.end();
}

test("stdout 半帧跨 chunk 到达时解码一次且多字节不乱码", async () => {
  const harness = createFakeChild();
  const transport = new ZCodeStdioTransport(harness.child);
  const messages: ZCodeProtocolMessage[] = [];
  transport.onMessage((message) => messages.push(message));

  const payload = { method: "test/你好", params: { text: "你好🚀世界" } };
  const frame = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
  const emojiOffset = frame.indexOf(Buffer.from("🚀", "utf8"));
  assert.ok(emojiOffset > 0);
  // 在 emoji 的多字节序列内部切开，验证字节级扫描 + 完整行解码。
  harness.stdout.write(frame.subarray(0, emojiOffset + 1));
  harness.stdout.write(frame.subarray(emojiOffset + 1));
  await settleMacrotasks();

  assert.equal(messages.length, 1);
  const message = messages[0] as unknown as { method: string; params: { text: string } };
  assert.equal(message.method, "test/你好");
  assert.equal(message.params.text, "你好🚀世界");
  closeHarness(harness);
});

test("stdout 尾帧（无换行）在 EOF 时派发", async () => {
  const harness = createFakeChild();
  const transport = new ZCodeStdioTransport(harness.child);
  const messages: ZCodeProtocolMessage[] = [];
  transport.onMessage((message) => messages.push(message));

  harness.stdout.write(JSON.stringify({ method: "test/tail", params: {} }));
  harness.stdout.end();
  await settleMacrotasks();

  assert.equal(messages.length, 1);
  assert.equal((messages[0] as { method?: string }).method, "test/tail");
  harness.stderr.end();
  harness.stdin.end();
});

test("stdout 帧超过 1 MiB 时以 protocol_frame_too_large 关闭", () => {
  const harness = createFakeChild();
  const transport = new ZCodeStdioTransport(harness.child);
  const closes: Array<{ reason?: string }> = [];
  transport.onClose((event) => closes.push(event));

  harness.stdout.write(Buffer.alloc(MAX_FRAME_BYTES + 1, 0x61));

  assert.equal(closes.length, 1);
  assert.match(closes[0]?.reason ?? "", /^protocol_frame_too_large: /);
  assert.match(closes[0]?.reason ?? "", new RegExp(`${MAX_FRAME_BYTES + 1} bytes`));
  closeHarness(harness);
});

test("send 超过 1 MiB 直接抛错且不写入 stdin", async () => {
  const harness = createFakeChild();
  const transport = new ZCodeStdioTransport(harness.child);
  const written: string[] = [];
  harness.stdin.on("data", (chunk: Buffer) => written.push(chunk.toString("utf8")));

  await assert.rejects(
    transport.send({
      method: "test/huge",
      params: { big: "x".repeat(MAX_FRAME_BYTES + 1) },
    } as never),
    new RegExp(`frame too large: .* bytes exceeds limit of ${MAX_FRAME_BYTES} bytes`),
  );
  assert.equal(written.length, 0);
  closeHarness(harness);
});

test("stdin writableNeedDrain 时等待一次 drain 再写", async () => {
  const harness = createFakeChild();
  const transport = new ZCodeStdioTransport(harness.child);
  const written: string[] = [];
  harness.stdin.on("data", (chunk: Buffer) => written.push(chunk.toString("utf8")));

  let needDrain = true;
  Object.defineProperty(harness.stdin, "writableNeedDrain", {
    configurable: true,
    get: () => needDrain,
  });

  const sending = transport.send({ method: "test/one", params: {} } as never);
  await settleMacrotasks();
  assert.equal(written.length, 0, "drain 前不应写入");

  needDrain = false;
  harness.stdin.emit("drain");
  await sending;
  assert.equal(written.length, 1);
  assert.match(written[0] ?? "", /"test\/one"/);
  closeHarness(harness);
});

test("等待 drain 期间 stdin error 会 reject send", async () => {
  const harness = createFakeChild();
  const transport = new ZCodeStdioTransport(harness.child);

  let needDrain = true;
  Object.defineProperty(harness.stdin, "writableNeedDrain", {
    configurable: true,
    get: () => needDrain,
  });

  const sending = transport.send({ method: "test/two", params: {} } as never);
  await settleMacrotasks();
  harness.stdin.emit("error", new Error("stdin boom"));

  await assert.rejects(sending, /stdin boom/);
  needDrain = false;
  closeHarness(harness);
});
