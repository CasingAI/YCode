import type {
  ZCodeProtocolError,
  ZCodeProtocolMessage,
  ZCodeProtocolNotification,
  ZCodeProtocolRequest,
  ZCodeProtocolRequestId,
  ZCodeProtocolResponse,
} from "@zcode/shared";
import {
  NdjsonFrameTooLargeError,
  NdjsonLineFramer,
  zcodeProtocolMessageSchema,
  zcodeProtocolMethods,
} from "@zcode/shared";
import type { Logger, TraceId } from "@zcode/contracts";
import { V4_METHODS } from "@zcode/shared/zcode-protocol-v4";

type ZCodeProtocolOutgoingMessage =
  | ZCodeProtocolError
  | ZCodeProtocolNotification
  | ZCodeProtocolRequest
  | ZCodeProtocolResponse;

type ZCodeProtocolMessageHandler = (
  message: ZCodeProtocolMessage,
) => Promise<ZCodeProtocolOutgoingMessage | undefined>;

const PROTOCOL_EOF_DRAIN_MS = 100;

// 单帧物理上限与待写队列上限（长会话性能：大帧曾把 Host 事件循环同步阻塞）。
// 超过单帧上限的响应改为结构化 error 回复，避免无界内存与超大 JSON 同步序列化；
// 待写队列超限说明消费端已明显跟不上，终结连接而不是静默丢弃响应帧。
const MAX_NDJSON_FRAME_BYTES = 1024 * 1024;
const MAX_PENDING_WRITE_BYTES = 4 * 1024 * 1024;

// 请求通道归类（docs/specs/long-conversation-performance.md §请求通道与扫描调度）：
// serial 是默认 FIFO 串行链；control 是既有 stop/cancel 旁路；
// read-only-storage 仅收纳 sessionStorageUsage——存储占用扫描是长耗时只读 IO，
// 占住串行链时会把发送/退订挡住数秒到数十秒，因此与普通请求解耦；
// command-query 仅收纳 v4/commands/query——传输层旁路出串行链使无关会话的
// 对账不再被某个大会话的快照装配全局卡住，会话级顺序由网关的按会话 ready
// 屏障与 CommandInbox 接纳事实保证（不是纯存储读，不进只读存储通道）。
type RequestLane = "serial" | "control" | "read-only-storage" | "command-query";

// 慢请求摘要阈值：超过后用 warn 记录阶段组成（生产可见），其余只走 debug。
const SLOW_REQUEST_LOG_THRESHOLD_MS = 1000;

// 事件循环延迟采样（docs/specs/long-conversation-performance.md 阶段计时）：
// 100ms 粗采样只在慢请求（≥1s）收尾时取走区间最大值附进车道摘要；
// 快请求不取不记，采样尖刺不会随机挂到普通请求上；无慢请求时长测值随下次慢请求取走。
const EVENT_LOOP_DELAY_SAMPLE_MS = 100;
const round2 = (value: number): number => Math.round(value * 100) / 100;

interface ZCodeProtocolNdjsonConnectionOptions {
  signal?: AbortSignal;
  clearPostResponseMessages?: () => void;
  handleMessage: ZCodeProtocolMessageHandler;
  input: NodeJS.ReadableStream;
  logger?: Logger;
  onTransportClosed?: (error: Error) => void;
  output: NodeJS.WritableStream;
  takePostResponseMessages?: (
    requestId: ZCodeProtocolRequestId,
  ) => readonly ZCodeProtocolOutgoingMessage[];
  takePostResponseBatch?: (requestId: ZCodeProtocolRequestId) => {
    readonly messages: readonly ZCodeProtocolOutgoingMessage[];
    commit(): boolean;
  } | null;
}

export class ZCodeProtocolNdjsonConnection {
  private readonly framer = new NdjsonLineFramer(MAX_NDJSON_FRAME_BYTES);
  private readonly pendingWrites: { line: string; bytes: number }[] = [];
  private pendingWriteBytes = 0;
  private writeBlocked = false;
  private drainListenerAttached = false;
  private drainListener?: () => void;
  private processing: Promise<void> = Promise.resolve();
  private lastQueuedMessageStarted: Promise<void> = Promise.resolve();
  private closedPromise: Promise<void>;
  private resolveClosed!: () => void;
  private rejectClosed!: (error: Error) => void;
  private terminal = false;
  private transportCloseNotified = false;
  private draining = false;
  private drainTimer?: ReturnType<typeof setTimeout>;
  /**
   * 当前请求的响应编码分段（docs/specs/long-conversation-performance.md 阶段计时）：
   * handleMessage 内由 send() 原子写入、handleMessage 结束后 reportLaneTiming 读取。
   * 普通 NDJSON 响应的 JSON 序列化就在 send() 的同步 write 前完成，与 v4 topic
   * wire 分片是两条不同路径，计时不得混称互换归因。serial 车道串行执行下
   * 该槽位至多承载一单；control/只读通道若并行交错到同一槽位，
   * 读出的仍是最近一次 send 的编码证据，字段语义不变。
   */
  private lastSendTiming: { encodeMs: number; responseBytes: number; writeMs: number } | null =
    null;
  private eventLoopDelayMaxMs: number | null = null;
  private eventLoopDelayTimer: ReturnType<typeof setInterval> | undefined;
  private eventLoopDelayExpectedAt = 0;

  constructor(private readonly options: ZCodeProtocolNdjsonConnectionOptions) {
    this.closedPromise = new Promise((resolve, reject) => {
      this.resolveClosed = resolve;
      this.rejectClosed = reject;
    });
  }

  start(): void {
    this.options.input.on("data", this.onData);
    this.options.input.once("end", this.onClose);
    this.options.input.once("close", this.onClose);
    this.options.input.on("error", this.onError);
    this.options.output.on("error", this.onError);
    this.options.signal?.addEventListener("abort", this.onAbort, { once: true });
    if (this.options.signal?.aborted) this.onAbort();
    // 事件循环延迟采样随连接启停：interval 唤醒晚于预期即记为该区间内的
    // 最大延迟（近似值，与慢请求日志同源）；连接关闭时停止，避免长驻进程累积计时器。
    this.eventLoopDelayExpectedAt = Date.now() + EVENT_LOOP_DELAY_SAMPLE_MS;
    this.eventLoopDelayTimer = setInterval(() => {
      const now = Date.now();
      const delayMs = now - this.eventLoopDelayExpectedAt;
      this.eventLoopDelayExpectedAt = now + EVENT_LOOP_DELAY_SAMPLE_MS;
      if (delayMs > 0 && (this.eventLoopDelayMaxMs === null || delayMs > this.eventLoopDelayMaxMs)) {
        this.eventLoopDelayMaxMs = delayMs;
      }
    }, EVENT_LOOP_DELAY_SAMPLE_MS);
    this.eventLoopDelayTimer.unref?.();
  }

  private takeEventLoopDelayMaxMs(): number | null {
    const value = this.eventLoopDelayMaxMs;
    this.eventLoopDelayMaxMs = null;
    return value;
  }

  waitForClose(): Promise<void> {
    return this.closedPromise;
  }

  send(message: ZCodeProtocolOutgoingMessage): void {
    if (this.terminal) return;
    try {
      const encodeStartedAt = performance.now();
      const line = `${JSON.stringify(message)}\n`;
      const encodeMs = performance.now() - encodeStartedAt;
      const responseBytes = Buffer.byteLength(line, "utf8");
      if (responseBytes > MAX_NDJSON_FRAME_BYTES) {
        this.sendOversized(message, responseBytes);
        return;
      }
      const writeStartedAt = performance.now();
      this.writeLine(line, responseBytes);
      const writeMs = performance.now() - writeStartedAt;
      // 最近一次 send 的编码与写出 admission 证据（仅供紧随其后的车道计时读取）。
      this.lastSendTiming = {
        encodeMs: Math.round(encodeMs * 100) / 100,
        responseBytes,
        writeMs: Math.round(writeMs * 100) / 100,
      };
    } catch (error) {
      this.onError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /**
   * 超限出站帧：响应改为小体积结构化错误回复，其余（notification/request）直接丢弃。
   * 保持同步 void，不改 send 签名；不把超大内容写入日志或错误信息。
   */
  private sendOversized(message: ZCodeProtocolOutgoingMessage, responseBytes: number): void {
    const method = "method" in message ? message.method : undefined;
    this.options.logger?.warn("ZCode Protocol outgoing frame too large", {
      event: "zcode_protocol.response.too_large",
      module: "bootstrap.zcode_protocol",
      status: "failed",
      actualBytes: responseBytes,
      maxBytes: MAX_NDJSON_FRAME_BYTES,
      ...(method === undefined ? {} : { method }),
    });
    const isResponse = "id" in message && ("result" in message || "error" in message);
    if (!isResponse) {
      // notification/request 没有可回写的 id，丢弃并保持连接语义不变。
      return;
    }
    const encodeStartedAt = performance.now();
    const replacementLine = `${JSON.stringify({
      error: { code: -32603, message: "response too large" },
      id: message.id,
    })}\n`;
    const replacementEncodeMs = performance.now() - encodeStartedAt;
    const replacementBytes = Buffer.byteLength(replacementLine, "utf8");
    const writeStartedAt = performance.now();
    this.writeLine(replacementLine, replacementBytes);
    const writeMs = performance.now() - writeStartedAt;
    // 计时记录实际写出的 replacement 帧，而不是从未写出的超大帧。
    this.lastSendTiming = {
      encodeMs: Math.round(replacementEncodeMs * 100) / 100,
      responseBytes: replacementBytes,
      writeMs: Math.round(writeMs * 100) / 100,
    };
  }

  /**
   * 单帧写出：未被背压阻塞时直接 write；阻塞后只入队，等 drain 按序冲刷。
   * 待写队列超过上限说明消费端长期停顿，抛错交给 send 的 onError 路径终结连接。
   */
  private writeLine(line: string, bytes: number): void {
    if (this.writeBlocked) {
      this.pendingWrites.push({ bytes, line });
      this.pendingWriteBytes += bytes;
      if (this.pendingWriteBytes > MAX_PENDING_WRITE_BYTES) {
        throw new Error(
          `ZCode Protocol pending output exceeded limit: ${this.pendingWriteBytes} bytes > ${MAX_PENDING_WRITE_BYTES} bytes`,
        );
      }
      return;
    }
    const accepted = this.options.output.write(line);
    if (!accepted) {
      this.writeBlocked = true;
      this.attachDrainListener();
    }
  }

  private attachDrainListener(): void {
    if (this.drainListenerAttached) return;
    const onDrain = (): void => {
      this.drainListenerAttached = false;
      this.drainListener = undefined;
      this.options.output.off?.("drain", onDrain);
      this.flushPendingWrites();
    };
    this.drainListenerAttached = true;
    this.drainListener = onDrain;
    // fake stream 可能只实现 write/on/off，安全调用避免测试注入时崩溃。
    this.options.output.on?.("drain", onDrain);
  }

  private flushPendingWrites(): void {
    this.writeBlocked = false;
    while (this.pendingWrites.length > 0) {
      const next = this.pendingWrites[0]!;
      let accepted: boolean;
      try {
        accepted = this.options.output.write(next.line);
      } catch (error) {
        this.onError(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      this.pendingWrites.shift();
      this.pendingWriteBytes -= next.bytes;
      if (!accepted) {
        this.writeBlocked = true;
        this.attachDrainListener();
        return;
      }
    }
  }

  private readonly onData = (chunk: Buffer | string): void => {
    if (this.terminal || this.draining) return;
    let lines: string[];
    try {
      lines = this.framer.push(chunk);
    } catch (error) {
      this.handleFrameError(error);
      return;
    }
    for (const line of lines) {
      // 既有行为：CLI 端按空白裁剪行首尾，空行跳过。
      const trimmed = line.trim();
      if (trimmed.length > 0) {
        this.dispatchLine(trimmed);
      }
      if (this.terminal) return;
    }
  };

  /** 帧解析错误：超限记 warn 后终结连接；其余错误同样走 fail，不污染日志内容。 */
  private handleFrameError(error: unknown): void {
    if (error instanceof NdjsonFrameTooLargeError) {
      this.options.logger?.warn("ZCode Protocol inbound frame too large", {
        event: "zcode_protocol.frame.too_large",
        module: "bootstrap.zcode_protocol",
        status: "failed",
        actualBytes: error.actualBytes,
        maxBytes: error.maxBytes,
      });
      this.fail(error);
      return;
    }
    this.fail(error instanceof Error ? error : new Error(String(error)));
  }

  private readonly onClose = (): void => {
    if (this.terminal || this.draining) return;
    const trailing = this.framer.flushTrailing();
    if (trailing !== null) {
      const trimmed = trailing.trim();
      if (trimmed.length > 0) {
        this.dispatchLine(trimmed);
      }
    }
    this.draining = true;
    this.notifyTransportClosed(new Error("ZCode Protocol client connection closed"));
    // EOF 保留短请求半关闭响应，但挂起 handler 不能让进程永久保活。
    this.drainTimer = setTimeout(() => this.finish(), PROTOCOL_EOF_DRAIN_MS);
    void this.processing.then(
      () => this.finish(),
      (error: Error) => this.fail(error),
    );
  };

  private readonly onAbort = (): void => {
    this.notifyTransportClosed(new Error("ZCode Protocol runtime stopping"));
    this.finish();
  };

  private readonly onError = (error: Error): void => {
    this.notifyTransportClosed(error);
    this.fail(error);
  };

  private notifyTransportClosed(error: Error): void {
    if (this.transportCloseNotified) return;
    this.transportCloseNotified = true;
    this.options.onTransportClosed?.(error);
  }

  private finish(): void {
    if (this.terminal) return;
    this.terminal = true;
    this.detachInput();
    this.options.clearPostResponseMessages?.();
    this.resolveClosed();
  }

  private fail(error: Error): void {
    if (this.terminal) return;
    this.terminal = true;
    this.notifyTransportClosed(error);
    this.detachInput();
    this.options.clearPostResponseMessages?.();
    this.rejectClosed(error);
  }

  private detachInput(): void {
    if (this.drainTimer) clearTimeout(this.drainTimer);
    if (this.eventLoopDelayTimer) clearInterval(this.eventLoopDelayTimer);
    this.eventLoopDelayTimer = undefined;
    // 终结后不再写出任何排队帧，并清理 drain 监听，避免关闭后回调仍持有连接。
    this.pendingWrites.length = 0;
    this.pendingWriteBytes = 0;
    this.writeBlocked = false;
    if (this.drainListener) {
      this.options.output.off?.("drain", this.drainListener);
      this.drainListener = undefined;
    }
    this.drainListenerAttached = false;
    this.options.input.off("data", this.onData);
    this.options.input.off("end", this.onClose);
    this.options.input.off("close", this.onClose);
    this.options.signal?.removeEventListener("abort", this.onAbort);
    // 错误 listener 保留到流本身结束，吸收已经排入事件循环的迟到 stream error。
  }

  private dispatchLine(line: string): void {
    if (this.terminal) return;
    const message = this.decodeLine(line);
    if (!message) {
      return;
    }
    const queuedAt = performance.now();
    if ("id" in message && ("result" in message || "error" in message)) {
      // Agent 发出反向 request 前已同步登记 pending response。
      // 若 response 等待“最后一个排队请求开始”，后续普通请求会把等待点推到当前长请求之后，
      // 形成「当前请求等 response、response 等后续请求」的死锁。
      void this.handleMessage(message).catch((error: unknown) => {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      });
      return;
    }
    if (this.shouldBypassProcessingQueue(message)) {
      // 停止/取消控制必须等它前面的普通请求真正进入 handler、建立 abort
      // controller，再越过该请求的异步执行；只延后一轮微任务会让控制请求提前成为空操作。
      void this.lastQueuedMessageStarted
        .then(() => this.runMessageOnLane(message, "control", queuedAt))
        .catch((error: unknown) => {
          this.fail(error instanceof Error ? error : new Error(String(error)));
        });
      return;
    }
    if (this.shouldUseReadOnlyStorageLane(message)) {
      // 只读存储查询等前序普通请求真正开始（不越过初始化），但不等它完成，
      // 也不进 processing 链——后续普通请求/退订不被存储扫描阻塞。
      // server 侧授权与 residency operation lease 不旁路。
      void this.lastQueuedMessageStarted
        .then(() => this.runMessageOnLane(message, "read-only-storage", queuedAt))
        .catch((error: unknown) => {
          this.fail(error instanceof Error ? error : new Error(String(error)));
        });
      return;
    }
    if (this.shouldUseCommandQueryLane(message)) {
      // 命令对账在传输层旁路出串行链：网关按参数逐会话等各自的 ready 屏障、
      // CommandInbox 按命令键取 gate，已在网关内完成会话级隔离；无关会话的
      // 慢装配（大会话快照）不再经全局串行链传导到对账。仍等前序普通请求
      // 真正开始（与只读存储通道同口径），因为对账要读目标会话的接纳事实；
      // 不承载任何改变状态的方法，clock 校准探测不可达网关查询路径。
      void this.lastQueuedMessageStarted
        .then(() => this.runMessageOnLane(message, "command-query", queuedAt))
        .catch((error: unknown) => {
          this.fail(error instanceof Error ? error : new Error(String(error)));
        });
      return;
    }
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    this.lastQueuedMessageStarted = started;
    this.processing = this.processing
      .then(async () => {
        // 排队耗时到此为止；handler 执行段的计时起点必须在 handleMessage 之前取。
        const handlingStartedAt = performance.now();
        const handling = this.handleMessage(message);
        markStarted();
        await handling;
        return handlingStartedAt;
      })
      .then(
        (handlingStartedAt) => {
          markStarted();
          this.reportLaneTiming(message, "serial", queuedAt, handlingStartedAt, performance.now());
        },
        (error: unknown) => {
          // handleMessage 同步抛错时 markStarted 尚未执行，必须补上，
          // 否则后续 control/只读通道会在 lastQueuedMessageStarted 上永久等待。
          markStarted();
          this.reportLaneTiming(
            message,
            "serial",
            queuedAt,
            performance.now(),
            performance.now(),
          );
          this.fail(error instanceof Error ? error : new Error(String(error)));
        },
      );
  }

  /**
   * 只读存储查询通道的唯一成员。该方法是长耗时只读扫描的唯一入口，
   * 新增通道成员必须先更新 long-conversation-performance.md 的通道契约。
   */
  private shouldUseReadOnlyStorageLane(message: ZCodeProtocolMessage): boolean {
    return (
      "id" in message &&
      "method" in message &&
      message.method === V4_METHODS.conversationSessionStorageUsage
    );
  }

  /**
   * 命令对账旁路的唯一成员。语义边界在网关（按会话 ready + CommandInbox
   * gate），transport 只负责不让它排在无关会话的慢装配后面；新增成员必须
   * 先更新 long-conversation-performance.md 的通道契约。
   */
  private shouldUseCommandQueryLane(message: ZCodeProtocolMessage): boolean {
    return (
      "id" in message && "method" in message && message.method === V4_METHODS.commandsQuery
    );
  }

  /** handler 执行 + 阶段计时。排队耗时在上游已用 queuedAt 捕获。 */
  private async runMessageOnLane(
    message: ZCodeProtocolMessage,
    lane: RequestLane,
    queuedAt: number,
  ): Promise<void> {
    const handlingStartedAt = performance.now();
    try {
      await this.handleMessage(message);
      this.reportLaneTiming(message, lane, queuedAt, handlingStartedAt, performance.now());
    } catch (error) {
      this.reportLaneTiming(message, lane, queuedAt, handlingStartedAt, performance.now());
      throw error;
    }
  }

  /**
   * 请求的阶段计时摘要：queueMs（入队→handler 开始）+ handlingMs（handler 耗时）。
   * 慢请求（阈值上）用 warn 让生产可见排队阻塞，其余只走 debug（生产不落盘）。
   * 协议请求自带的 trace.traceId 一并记录，慢请求可在 Host 侧日志按同一 traceId 互查。
   */
  private reportLaneTiming(
    message: ZCodeProtocolMessage,
    lane: RequestLane,
    queuedAt: number,
    handlingStartedAt: number,
    finishedAt: number,
  ): void {
    const method = "method" in message ? message.method : "unknown";
    const totalMs = finishedAt - queuedAt;
    // 响应编码分段（encodeMs/responseBytes/writeMs）只附在确有响应写出的请求上：
    // 无响应或 handler 抛错时 lastSendTiming 可能属于上一单，附上会误导归因。
    const sendTiming = "id" in message && "method" in message ? this.lastSendTiming : null;
    // 事件循环延迟只附在慢请求上（>= 阈值才取走累积值），
    // 避免普通请求偶发带上数毫秒采样尖刺、淹没真正的长阻塞证据。
    const eventLoopDelayMaxMs =
      totalMs >= SLOW_REQUEST_LOG_THRESHOLD_MS ? this.takeEventLoopDelayMaxMs() : null;
    const context = {
      durationMs: round2(totalMs),
      queueMs: round2(handlingStartedAt - queuedAt),
      handlingMs: round2(finishedAt - handlingStartedAt),
      event: "zcode_protocol.request_lane",
      lane,
      method,
      module: "bootstrap.zcode_protocol",
      ...(sendTiming ? sendTiming : {}),
      ...(eventLoopDelayMaxMs !== null ? { eventLoopDelayMaxMs: round2(eventLoopDelayMaxMs) } : {}),
      ...(("trace" in message && message.trace?.traceId)
        ? { traceId: message.trace.traceId as TraceId }
        : {}),
    };
    if (totalMs >= SLOW_REQUEST_LOG_THRESHOLD_MS) {
      this.options.logger?.warn("ZCode Protocol slow request on lane", context);
      return;
    }
    this.options.logger?.debug("ZCode Protocol request lane timing", context);
  }

  private decodeLine(line: string): ZCodeProtocolMessage | null {
    let decoded: unknown;
    try {
      decoded = JSON.parse(line);
    } catch (error) {
      this.options.logger?.warn("ZCode Protocol JSON parse failed", {
        error: error instanceof Error ? error.message : String(error),
        event: "zcode_protocol.parse.failed",
        module: "bootstrap.zcode_protocol",
        status: "failed",
      });
      this.sendError("parse-error", -32700, "Parse error");
      return null;
    }

    const parsed = zcodeProtocolMessageSchema.safeParse(decoded);
    if (!parsed.success) {
      this.sendError("invalid-message", -32600, "Invalid ZCode Protocol message", {
        issues: parsed.error.issues,
      });
      return null;
    }

    return parsed.data;
  }

  private shouldBypassProcessingQueue(message: ZCodeProtocolMessage): boolean {
    // 模型任务占住串行队列时，停止/取消请求必须仍能进入 server，
    // 才能把底层 AbortSignal 传给真实模型请求。控制面只旁路当前执行，普通请求仍保持串行。
    return (
      "id" in message &&
      "method" in message &&
      (message.method === zcodeProtocolMethods.sessionStop ||
        message.method === zcodeProtocolMethods.workspaceCancelGenerateText)
    );
  }

  private async handleMessage(message: ZCodeProtocolMessage): Promise<void> {
    if (this.terminal) return;
    const response = await this.options.handleMessage(message);
    if (response) {
      // 确定性时序：先一次性 take 当前 request 的 outbox，再连续写 response
      // 与 notification。禁止 queueMicrotask/setTimeout 或依赖底层分包先后。
      const postResponseBatch =
        "id" in response && ("result" in response || "error" in response)
          ? (this.options.takePostResponseBatch?.(response.id) ?? {
              messages: this.options.takePostResponseMessages?.(response.id) ?? [],
              commit: () => true,
            })
          : { messages: [], commit: () => true };
      // output EPIPE 可能发生在 subscribe handler 在途期间。fail() 已清过
      // 当时的 outbox，但迟到 handler 仍可能新建 request entry；这里先 take 精确释放，
      // terminal 时不再写 response/initial，避免 close 后引用泄漏或继续写坏流。
      if (this.terminal) return;
      this.send(response);
      for (const postResponseMessage of postResponseBatch.messages) {
        this.send(postResponseMessage);
      }
      // 旧 outbox 在生成 logical frame 时已推进 publisher 水位。这里以
      // Writable.write() 未同步抛错作为“进入本 connection-owned queue”的 admission；
      // 后续异步 EPIPE 会终结整个 connection epoch，旧 subscription 不会在新管道复用。
      if (!this.terminal) postResponseBatch.commit();
    }
  }

  private sendError(id: string, code: number, message: string, data?: unknown): void {
    this.send({
      error: {
        code,
        data,
        message,
      },
      id,
    });
  }
}
