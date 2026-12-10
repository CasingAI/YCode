import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { zcodeProtocolMethods } from "@zcode/shared";
import { V4_METHODS } from "@zcode/shared/zcode-protocol-v4";
import { ZCodeProtocolNdjsonConnection } from "../src/zcode-protocol/transport.js";

// transport 请求通道护栏（docs/specs/long-conversation-performance.md §请求通道与扫描调度）：
// - 默认串行通道保持 FIFO；stop/cancel 控制旁路不变；
// - 仅 v4/conversation/sessionStorageUsage 走受限只读通道：慢扫描不阻塞发送/退订，
//   但必须等前序普通请求真正开始（不越过初始化）；
// - 仅 v4/commands/query 走命令对账旁路：大会话快照挂起时无关会话的对账先完成。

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
function createHarness(): Harness {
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
  return {
    connection,
    input,
    output,
    received,
    gates,
    finished,
    waitForClose: connection.waitForClose(),
  };
}

async function writeLine(harness: Harness, payload: Record<string, unknown>): Promise<void> {
  const drained = new Promise<void>((resolve) => {
    harness.output.once("data", () => resolve());
  });
  harness.input.write(`${JSON.stringify(payload)}\n`);
  return drained;
}

function request(
  id: number,
  method: string,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return { id: String(id), method, params: {}, ...(extra ?? {}) };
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
  const harness = createHarness();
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
  const harness = createHarness();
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
  const harness = createHarness();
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
  const harness = createHarness();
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
  const harness = createHarness();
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
  const harness = createHarness();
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

test("大会话快照挂起时 commandsQuery 先完成（命令对账旁路）", async () => {
  const harness = createHarness();
  // rowsRange 模拟占用串行通道的大会话装配请求，挂起其 handler。
  harness.gates.set(V4_METHODS.conversationRowsRange, createDeferred());
  void writeLine(harness, request(1, V4_METHODS.conversationRowsRange));
  await settleMacrotasks();
  assert.deepEqual(harness.received, [V4_METHODS.conversationRowsRange]);

  // 命令对账走旁路：前序普通请求已真正开始（满足同口径等待），但不必等其完成，
  // 在快照屏障解除前进入 handler 并完成。会话级顺序由网关 ready 屏障承担。
  void writeLine(harness, request(2, V4_METHODS.commandsQuery));
  await settleMacrotasks();
  assert.deepEqual(harness.received, [
    V4_METHODS.conversationRowsRange,
    V4_METHODS.commandsQuery,
  ]);
  assert.deepEqual(harness.finished, [V4_METHODS.commandsQuery]);

  harness.gates.get(V4_METHODS.conversationRowsRange)!.resolve();
  await settleMacrotasks();
  assert.deepEqual(harness.finished, [
    V4_METHODS.commandsQuery,
    V4_METHODS.conversationRowsRange,
  ]);

  await closeHarness(harness);
});

test("request_lane 阶段计时拆分 queueMs/handlingMs 并随请求 trace 关联", async () => {
  // 回归点：注释承诺 queueMs/handlingMs 两段拆分，实现一度只有 durationMs 总和，
  // 慢请求无法区分「排队等前序」与「handler 执行慢」。trace 关联让 Host 侧
  // 主链路日志（subscribe completed / command slow）与这里的阶段日志互查。
  type TimingRecord = {
    durationMs?: number;
    handlingMs?: number;
    lane?: string;
    method?: string;
    queueMs?: number;
    traceId?: string;
  };
  const timingRecords: TimingRecord[] = [];
  const input = new PassThrough();
  const output = new PassThrough();
  const gates = new Map<string, Deferred>();
  const connection = new ZCodeProtocolNdjsonConnection({
    input,
    output,
    handleMessage: async (message) => {
      if (!("method" in message)) return undefined;
      const gate = gates.get(message.method);
      if (gate) await gate.promise;
      return {
        id: typeof message.id === "string" ? message.id : String(message.id),
        result: { ok: true },
      } as never;
    },
    logger: {
      debug: (_message: string, context: TimingRecord) => {
        timingRecords.push(context);
      },
      warn: (_message: string, context: TimingRecord) => {
        timingRecords.push(context);
      },
    } as unknown as never,
  });
  connection.start();
  const waitForClose = connection.waitForClose();

  // A 占住串行链并挂起；B 排队等待 A 执行，携带协议 trace。
  gates.set(V4_METHODS.conversationRowsRange, createDeferred());
  input.write(`${JSON.stringify(request(1, V4_METHODS.conversationRowsRange))}\n`);
  await settleMacrotasks();
  const unsubTraceId = "ab".repeat(16);
  input.write(
    `${JSON.stringify(
      request(2, V4_METHODS.conversationUnsubscribe, {
        trace: { traceId: unsubTraceId, spanId: "cd".repeat(8) },
      }),
    )}\n`,
  );
  await new Promise<void>((resolve) => setTimeout(resolve, 30));

  gates.get(V4_METHODS.conversationRowsRange)!.resolve();
  await settleMacrotasks();
  input.end();
  await waitForClose;

  const rowsTiming = timingRecords.find(
    (record) => record.method === V4_METHODS.conversationRowsRange,
  );
  const unsubTiming = timingRecords.find(
    (record) => record.method === V4_METHODS.conversationUnsubscribe,
  );
  assert.ok(rowsTiming, "rowsRange 应有 lane 计时记录");
  assert.ok(unsubTiming, "unsubscribe 应有 lane 计时记录");
  assert.equal(rowsTiming.lane, "serial");
  assert.equal(unsubTiming.lane, "serial");
  // 两段拆分真实存在：A 基本不排队，B 的耗时主要是排队等待 A 执行。
  assert.ok(
    rowsTiming.queueMs !== undefined && rowsTiming.handlingMs !== undefined,
    "queueMs/handlingMs 必须分别记录",
  );
  assert.ok(
    (unsubTiming.queueMs ?? 0) >= 20,
    "B 排队等待挂起的 A，queueMs 应覆盖等待时长",
  );
  assert.ok((rowsTiming.queueMs ?? 99) < 20, "A 先到先执行，queueMs 应接近零");
  assert.ok(
    (unsubTiming.handlingMs ?? 99) < 20,
    "B 的 handler 无挂起，handlingMs 应接近零",
  );
  assert.ok(
    (unsubTiming.durationMs ?? 0) >= (unsubTiming.queueMs ?? 0),
    "durationMs 覆盖排队与执行两段",
  );
  // 协议 trace 随请求记录：Host 侧慢请求日志按同一 traceId 互查。
  assert.equal(unsubTiming.traceId, unsubTraceId);
  assert.equal(rowsTiming.traceId, undefined, "不带 trace 的请求不得伪造 traceId");
});
