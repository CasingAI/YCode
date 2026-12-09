import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { zcodeProtocolMethods } from "@zcode/shared";
import { V4_METHODS } from "@zcode/shared/zcode-protocol-v4";
import { ZCodeProtocolNdjsonConnection } from "../src/zcode-protocol/transport.js";

// transport 请求通道护栏（docs/specs/long-conversation-performance.md §请求通道与扫描调度）：
// - 默认串行通道保持 FIFO；stop/cancel 控制旁路不变；
// - 仅 v4/conversation/sessionStorageUsage 走受限只读通道：慢扫描不阻塞发送/退订，
//   但必须等前序普通请求真正开始（不越过初始化）。

type Deferred = { promise: Promise<void>; resolve: () => void };

function createDeferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

interface Harness {
  connection: ZCodeProtocolNdjsonConnection;
  input: PassThrough;
  output: PassThrough;
  received: string[];
  gates: Map<string, Deferred>;
  finished: string[];
  waitForClose: Promise<void>;
}

/** method 进入 handler 时若登记了 gate 则挂起，直到测试释放。 */
function createHarness(handledMethods: Set<string>): Harness {
  const input = new PassThrough();
  const output = new PassThrough();
  const received: string[] = [];
  const finished: string[] = [];
  const gates = new Map<string, Deferred>();
  const connection = new ZCodeProtocolNdjsonConnection({
    input,
    output,
    handleMessage: async (message) => {
      if (!("method" in message)) return undefined;
      const method = message.method;
      received.push(method);
      const gate = gates.get(method);
      if (gate) {
        await gate.promise;
      }
      finished.push(method);
      return {
        id: typeof message.id === "string" ? message.id : String(message.id),
        result: { ok: true },
      } as never;
    },
  });
  connection.start();
  return { connection, input, output, received, gates, finished, waitForClose: connection.waitForClose() };
}

async function writeLine(harness: Harness, payload: Record<string, unknown>): Promise<void> {
  const drained = new Promise<void>((resolve) => {
    harness.output.once("data", () => resolve());
  });
  harness.input.write(`${JSON.stringify(payload)}\n`);
  return drained;
}

function request(id: number, method: string): Record<string, unknown> {
  return { id: String(id), method, params: {} };
}

async function settleMacrotasks(): Promise<void> {
  for (let index = 0; index < 4; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function closeHarness(harness: Harness): Promise<void> {
  for (const gate of harness.gates.values()) gate.resolve();
  harness.input.end();
  await harness.waitForClose;
}

test("慢 sessionStorageUsage 不阻塞后续 unsubscribe（只读通道）", async () => {
  const harness = createHarness(new Set());
  harness.gates.set(V4_METHODS.conversationSessionStorageUsage, createDeferred());
  void writeLine(harness, request(1, V4_METHODS.conversationSessionStorageUsage));
  await settleMacrotasks();
  assert.deepEqual(harness.received, [V4_METHODS.conversationSessionStorageUsage]);

  // unsubscribe 是普通串行请求：不被挂起的存储扫描阻塞，扫描结束前就进入 handler。
  void writeLine(harness, request(2, V4_METHODS.conversationUnsubscribe));
  await settleMacrotasks();
  assert.deepEqual(harness.received, [
    V4_METHODS.conversationSessionStorageUsage,
    V4_METHODS.conversationUnsubscribe,
  ]);
  assert.deepEqual(harness.finished, [V4_METHODS.conversationUnsubscribe]);

  await closeHarness(harness);
  assert.deepEqual(harness.finished, [
    V4_METHODS.conversationUnsubscribe,
    V4_METHODS.conversationSessionStorageUsage,
  ]);
});

test("慢 sessionStorageUsage 不阻塞后续普通请求（不占串行链）", async () => {
  const harness = createHarness(new Set());
  harness.gates.set(V4_METHODS.conversationSessionStorageUsage, createDeferred());
  void writeLine(harness, request(1, V4_METHODS.conversationSessionStorageUsage));
  await settleMacrotasks();

  // rowsRange 是普通串行请求：若实现错误地把 storageUsage 放进 processing 链，
  // 这里 rowsRange 会排队，settle 后不会出现在 received 中。
  void writeLine(harness, request(2, V4_METHODS.conversationRowsRange));
  await settleMacrotasks();
  assert.deepEqual(harness.received, [
    V4_METHODS.conversationSessionStorageUsage,
    V4_METHODS.conversationRowsRange,
  ]);

  await closeHarness(harness);
});

test("普通请求保持 FIFO 串行", async () => {
  const harness = createHarness(new Set());
  harness.gates.set(V4_METHODS.conversationRowsRange, createDeferred());
  void writeLine(harness, request(1, V4_METHODS.conversationRowsRange));
  await settleMacrotasks();
  void writeLine(harness, request(2, V4_METHODS.conversationUnsubscribe));
  await settleMacrotasks();
  // 前一个普通请求未完成时，后续普通请求不得开始。
  assert.deepEqual(harness.received, [V4_METHODS.conversationRowsRange]);
  assert.deepEqual(harness.finished, []);

  harness.gates.get(V4_METHODS.conversationRowsRange)!.resolve();
  await settleMacrotasks();
  assert.deepEqual(harness.received, [
    V4_METHODS.conversationRowsRange,
    V4_METHODS.conversationUnsubscribe,
  ]);

  await closeHarness(harness);
});

test("只读通道等待前序普通请求真正开始（同一批输入不越过初始化）", async () => {
  const harness = createHarness(new Set());
  harness.gates.set(V4_METHODS.conversationRowsRange, createDeferred());
  // 同一 chunk：rowsRange 先入串行链，storageUsage 随后到。storageUsage 必须等
  // rowsRange 真正开始 handler 后才进入，不得越过未开始的普通请求。
  harness.input.write(
    `${JSON.stringify(request(1, V4_METHODS.conversationRowsRange))}\n${JSON.stringify(
      request(2, V4_METHODS.conversationSessionStorageUsage),
    )}\n`,
  );
  await settleMacrotasks();
  // received 顺序证明 usage 等到了 rowsRange 真正开始（rowsRange handler 的同步
  // 部分先执行）；finished 顺序证明 usage 不等 rowsRange 完成（只等开始）。
  assert.deepEqual(harness.received, [
    V4_METHODS.conversationRowsRange,
    V4_METHODS.conversationSessionStorageUsage,
  ]);
  assert.deepEqual(harness.finished, [V4_METHODS.conversationSessionStorageUsage]);

  harness.gates.get(V4_METHODS.conversationRowsRange)!.resolve();
  await settleMacrotasks();
  assert.deepEqual(harness.finished, [
    V4_METHODS.conversationSessionStorageUsage,
    V4_METHODS.conversationRowsRange,
  ]);

  await closeHarness(harness);
});

test("控制旁路保持：sessionStop 越过挂起的普通请求进入 handler", async () => {
  const harness = createHarness(new Set());
  harness.gates.set(V4_METHODS.conversationRowsRange, createDeferred());
  void writeLine(harness, request(1, V4_METHODS.conversationRowsRange));
  await settleMacrotasks();
  assert.deepEqual(harness.received, [V4_METHODS.conversationRowsRange]);

  void writeLine(harness, request(2, zcodeProtocolMethods.sessionStop));
  await settleMacrotasks();
  assert.deepEqual(harness.received, [
    V4_METHODS.conversationRowsRange,
    zcodeProtocolMethods.sessionStop,
  ]);

  await closeHarness(harness);
});

test("两个并发 sessionStorageUsage 互不阻塞（通道内允许并发）", async () => {
  const harness = createHarness(new Set());
  harness.gates.set(V4_METHODS.conversationSessionStorageUsage, createDeferred());
  void writeLine(harness, request(1, V4_METHODS.conversationSessionStorageUsage));
  await settleMacrotasks();
  void writeLine(harness, request(2, V4_METHODS.conversationSessionStorageUsage));
  await settleMacrotasks();
  // 同方法第二次调用也进入 handler：Host 侧按会话 join 合并，transport 不串行化该通道。
  assert.deepEqual(harness.received, [
    V4_METHODS.conversationSessionStorageUsage,
    V4_METHODS.conversationSessionStorageUsage,
  ]);

  await closeHarness(harness);
});
