/* eslint-disable max-lines -- 生命周期、generation、请求结算与三类宿主调用共用同一份实例状态，拆文件会让边界分散。 */
// ============================================================
// Sandbox 实例：常驻 QuickJS Worker 的主线程代理
// ============================================================
// 一份实例 = 一个 worker_threads Worker（内含唯一 QuickJS VM）。
// 主线程不再创建 VM、不再执行 guest JS，只持有：
//   - console 环 / heap / LocalStorage 的有界镜像（唯一权威在 Worker，按序事件更新）
//   - pending eval 表与 requestId
//   - 宿主端口分发器（Worker 的 fs/fetch/sqlite 请求在这里落到异步端口）
//
// 销毁 = worker.terminate() 并立即丢弃引用，不等待 Worker 回消息；CPU 死循环
// 下 terminate 仍能完成。所有回包都校验 workerId + generation，陈旧消息直接丢弃。
//
// 作用域隔离：源码在 Worker 内用函数作用域包一层再 eval，只有赋给全局的值
// 跨调用可见（符合 spec「不挂全局不保存」）。`return` 在包装函数内合法。

import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import type {
  ImageProcessorPort,
  SandboxConsoleLine,
  SandboxEvalResult,
  SandboxImage,
  SandboxTinyImagePort,
  SessionId,
} from "@zcode/contracts";
import { SandboxConsoleRing } from "./console-ring.js";
import type { SandboxFetchHostLookup, SandboxInstanceFetchHost } from "./fetch-host-context.js";
import type { SandboxFsHostLookup, SandboxInstanceFsHost } from "./fs-host-context.js";
import {
  resolveSandboxImageHostContext,
  type SandboxImageHostLookup,
} from "./image-host-context.js";
import { SandboxHostDispatcher, type SandboxHostCallOutcome } from "./host-dispatch.js";
import { SANDBOX_FS_STALE_GENERATION } from "./fs-errors.js";
import { SandboxLocalStorage, type SandboxLocalStorageSnapshot } from "./local-storage.js";
import type { SandboxInstanceSqliteHost, SandboxSqliteHostLookup } from "./sqlite-host-context.js";
import type { SandboxPhoneHost } from "./phone-host-context.js";
import { resolveSandboxSyncHostCall } from "./sync-bridge.js";
import { resolveSandboxWorkerAssets } from "./worker-assets.js";
import {
  isSandboxWorkerOutboundMessage,
  matchesSandboxWorkerIdentity,
  SANDBOX_CANCEL_SLOT_COUNT,
  type SandboxWorkerIdentity,
  type SandboxWorkerInitData,
  type SandboxWorkerInboundMessage,
  type SandboxWorkerOutboundMessage,
} from "./worker-protocol.js";

export interface SandboxInstanceEvalOutcome {
  result: SandboxEvalResult;
  /** 本次 eval 后实例是否仍可用（false = VM 已坏 / Worker 已退出，调用方重建）。 */
  alive: boolean;
}

/** Worker 的最小可注入面（测试可替换；生产用 node:worker_threads）。 */
export interface SandboxWorkerPort {
  postMessage(value: unknown): void;
  terminate(): Promise<number> | number | void;
  on(event: "message", listener: (value: unknown) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
  unref?(): void;
}

export type SandboxWorkerFactory = (
  workerUrl: URL,
  init: SandboxWorkerInitData,
) => SandboxWorkerPort;

export interface SandboxInstanceWorkerOptions {
  /** 由实例表分配的会话内 generation（默认 1）。 */
  generation?: number;
  /** 显式 workerId（默认随机 UUID）。 */
  workerId?: string;
  /** 显式 sessionId（默认从 host contexts 推断）。 */
  sessionId?: SessionId;
  /** 测试注入：worker 入口与 wasm 路径。 */
  workerUrl?: URL;
  wasmPath?: string;
  /** 测试注入：自定义 Worker 工厂。 */
  workerFactory?: SandboxWorkerFactory;
  /** LocalStorage 镜像每次有序变更后回调（实例表用于落盘）。 */
  onLocalStorageChange?: () => void;
  /** 图片规范化端口（emitImage 通道）；缺席时图片按 dropped 丢弃并写 console error。 */
  imageProcessorPort?: ImageProcessorPort;
  /** TinyImage 解码/裁剪/缩放/离线识别端口；缺席时宿主操作报 TINY_IMAGE_NO_HOST。 */
  tinyImagePort?: SandboxTinyImagePort;
  /** 手机控制宿主（Phone / devices）；实例销毁时释放租约与句柄。 */
  phoneHost?: SandboxPhoneHost;
}

interface PendingEval {
  fromSeq: number;
  resolve(outcome: SandboxInstanceEvalOutcome): void;
}

const noFsLookup: SandboxFsHostLookup = () => undefined;
const noFetchLookup: SandboxFetchHostLookup = () => undefined;
const noSqliteLookup: SandboxSqliteHostLookup = () => undefined;
const noImageLookup: SandboxImageHostLookup = () => undefined;
const noTinyImageLookup = () => undefined;
const noPhoneLookup = () => undefined;

interface ImageBuffer {
  images: SandboxImage[];
  dropped: number;
}

export class SandboxInstance {
  readonly consoleRing = new SandboxConsoleRing();
  readonly localStorage: SandboxLocalStorage;
  readonly workerId: string;
  readonly generation: number;
  private readonly identity: SandboxWorkerIdentity;
  private readonly worker: SandboxWorkerPort;
  private readonly dispatcher: SandboxHostDispatcher;
  private readonly fsLookup: SandboxFsHostLookup;
  private readonly phoneHost: SandboxPhoneHost | undefined;
  private readonly onLocalStorageChange?: () => void;
  private readonly pending = new Map<number, PendingEval>();
  /** 按 eval 收集的图片与丢图计数；eval 结算时取走并清槽。 */
  private readonly imageBuffers = new Map<number, ImageBuffer>();
  /** 按 eval 的在飞 image.emit 宿主调用计数（eval-result 等它归零再结算）。 */
  private readonly imagePending = new Map<number, number>();
  private readonly deferredEvalResults = new Map<
    number,
    Extract<SandboxWorkerOutboundMessage, { type: "eval-result" }>
  >();
  /**
   * 在飞异步宿主调用的 eval 归属（宿主调用 id → eval requestId）；按条终止时
   * 据此直接中止端口操作，不等 Worker 回程（Worker 忙时消息要排队）。
   */
  private readonly hostCallOwners = new Map<number, number>();
  /** 按条终止旗标（与 Worker 共享）：槽 0 版本号 + 16 个 requestId 槽。 */
  private readonly cancelFlags: SharedArrayBuffer;
  private cancelVersion = 0;
  private cancelSlot = 0;
  private nextRequestId = 1;
  private disposed = false;
  private workerDead = false;
  private heapMirror: number | undefined;
  private readonly ready: Promise<void>;
  private readyResolve!: () => void;
  private readyReject!: (error: Error) => void;

  private constructor(
    worker: SandboxWorkerPort,
    identity: SandboxWorkerIdentity,
    cancelFlags: SharedArrayBuffer,
    localStorageSnapshot: SandboxLocalStorageSnapshot | undefined,
    fsLookup: SandboxFsHostLookup,
    fetchLookup: SandboxFetchHostLookup,
    sqliteLookup: SandboxSqliteHostLookup,
    options: SandboxInstanceWorkerOptions,
  ) {
    this.worker = worker;
    this.identity = identity;
    this.cancelFlags = cancelFlags;
    this.workerId = identity.workerId;
    this.generation = identity.generation;
    this.localStorage = new SandboxLocalStorage(localStorageSnapshot);
    this.onLocalStorageChange = options.onLocalStorageChange;
    this.fsLookup = fsLookup;
    this.phoneHost = options.phoneHost;
    this.dispatcher = new SandboxHostDispatcher({
      fs: fsLookup,
      fetch: fetchLookup,
      sqlite: sqliteLookup,
      image:
        options.imageProcessorPort === undefined
          ? noImageLookup
          : () =>
              resolveSandboxImageHostContext({
                sessionId: identity.sessionId as SessionId,
                imageProcessorPort: options.imageProcessorPort,
              }),
      tinyImage:
        options.tinyImagePort === undefined ? noTinyImageLookup : () => options.tinyImagePort,
      phone: options.phoneHost === undefined ? noPhoneLookup : () => options.phoneHost,
    });
    this.ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    // ready 失败在 create() 里被 await；避免无人消费时成为未处理拒绝。
    this.ready.catch(() => undefined);
    this.attachWorker();
  }

  static async create(
    localStorageSnapshot?: SandboxLocalStorageSnapshot,
    fsHost?: SandboxInstanceFsHost,
    fetchHost?: SandboxInstanceFetchHost,
    sqliteHost?: SandboxInstanceSqliteHost,
    options: SandboxInstanceWorkerOptions = {},
  ): Promise<SandboxInstance> {
    const assets = resolveSandboxWorkerAssets({
      workerUrl: options.workerUrl,
      wasmPath: options.wasmPath,
    });
    const sessionId =
      options.sessionId ??
      fsHost?.sessionId ??
      fetchHost?.sessionId ??
      sqliteHost?.sessionId ??
      ("" as SessionId);
    const identity: SandboxWorkerIdentity = {
      workerId: options.workerId ?? randomUUID(),
      generation: options.generation ?? 1,
      sessionId: String(sessionId),
    };
    // 每实例独立旗标：主线程与 Worker 共享同一块，测试注入的 workerFactory 也一样。
    const cancelFlags = new SharedArrayBuffer((1 + SANDBOX_CANCEL_SLOT_COUNT) * 4);
    const init: SandboxWorkerInitData = {
      ...identity,
      wasmPath: assets.wasmPath,
      cancelFlags,
      ...(localStorageSnapshot === undefined ? {} : { localStorageSnapshot }),
    };
    const worker = (options.workerFactory ?? defaultSandboxWorkerFactory)(assets.workerUrl, init);
    const instance = new SandboxInstance(
      worker,
      identity,
      cancelFlags,
      localStorageSnapshot,
      fsHost?.resolve ?? noFsLookup,
      fetchHost?.resolve ?? noFetchLookup,
      sqliteHost?.resolve ?? noSqliteLookup,
      options,
    );
    await instance.ready;
    return instance;
  }

  /** 堆占用字节（Worker 上报的镜像；Worker 已死时保留最后一次已知值）。 */
  heapBytes(): number | undefined {
    return this.heapMirror;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  eval(code: string): Promise<SandboxInstanceEvalOutcome> {
    return this.startEval(code, "model").done;
  }

  /**
   * 控制台用户 eval（DevTools 语义）：表达式优先、SyntaxError 才回退语句。
   * 回退发生在 Worker 内（有 VM 与 rewrite），主线程只拿最终 outcome。
   */
  evalUser(code: string): Promise<SandboxInstanceEvalOutcome> {
    return this.startEval(code, "user").done;
  }

  /**
   * 启动一次求值并暴露 requestId 与取消入口：后台管理器据此按条终止
   * （用户停止前台求值），实例与其余求值不受影响。
   */
  startEval(
    code: string,
    mode: "model" | "user",
  ): { requestId: number; done: Promise<SandboxInstanceEvalOutcome> } {
    if (this.disposed || this.workerDead) {
      return {
        requestId: 0,
        done: Promise.resolve({
          alive: false,
          result: {
            kind: "failed",
            error: { code: "sandbox_disposed", message: "沙盒实例已销毁" },
            consoleLines: [],
            consoleTruncated: false,
          },
        }),
      };
    }
    const requestId = this.nextRequestId++;
    const fromSeq = this.consoleRing.watermark();
    // cwd 与 FS 调用同源（fsLookup），每次 eval 前现读；读取失败视同无 FS 宿主。
    let cwd: string | undefined;
    try {
      cwd = this.fsLookup()?.workingDirectory;
    } catch {
      cwd = undefined;
    }
    const done = new Promise<SandboxInstanceEvalOutcome>((resolve) => {
      this.pending.set(requestId, { fromSeq, resolve });
      try {
        this.post({
          ...this.identity,
          type: "eval",
          requestId,
          code,
          mode,
          ...(cwd === undefined ? {} : { cwd }),
        });
      } catch (error) {
        this.pending.delete(requestId);
        this.workerDead = true;
        resolve(this.failedOutcome(error, fromSeq));
      }
    });
    return { requestId, done };
  }

  /**
   * 按条终止一条求值（用户停止前台求值）：写共享旗标让 Worker 的中断钩子
   * 打断正在执行的该条 JS（evalCode 同步窗口阻塞线程、消息进不了事件循环，
   * 跨线程取消只能走共享内存）；发 eval-cancel 做本地清理；直接中止该条在飞
   * 的宿主调用并按取消结算。实例、LocalStorage 与其他求值不受影响。
   */
  cancelEval(requestId: number): void {
    if (this.disposed || requestId <= 0) return;
    const pending = this.pending.get(requestId);
    if (!pending) return;
    const flags = new Int32Array(this.cancelFlags);
    // 单写者（每实例只有主线程写）；槽位轮转，requestId 永不复用，旧槽无副作用。
    this.cancelSlot = (this.cancelSlot % SANDBOX_CANCEL_SLOT_COUNT) + 1;
    Atomics.store(flags, this.cancelSlot, requestId);
    this.cancelVersion += 1;
    Atomics.store(flags, 0, this.cancelVersion);
    this.post({ ...this.identity, type: "eval-cancel", requestId });
    for (const [callId, owner] of this.hostCallOwners) {
      if (owner !== requestId) continue;
      this.hostCallOwners.delete(callId);
      this.dispatcher.abort(callId);
    }
    this.imageBuffers.delete(requestId);
    this.imagePending.delete(requestId);
    this.deferredEvalResults.delete(requestId);
    this.pending.delete(requestId);
    pending.resolve({
      alive: true,
      result: {
        kind: "failed",
        error: { code: "sandbox_eval_cancelled", message: "沙盒求值已被用户终止" },
        ...this.consoleRing.evalWindow({ fromSeq: pending.fromSeq }),
      },
    });
  }

  /** 读 console 窗口（后台 TaskOutput 与控制台投影共用，读主线程镜像）。 */
  readConsoleWindow(input: { filter?: string; fromSeq?: number; limit?: number } = {}): {
    lines: SandboxConsoleLine[];
    truncated: boolean;
  } {
    return this.consoleRing.window(input);
  }

  /** 立即销毁：terminate Worker，不等待其响应；在途 eval 按失败结算。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.dispatcher.dispose();
    this.hostCallOwners.clear();
    this.phoneHost?.dispose();
    this.imageBuffers.clear();
    this.imagePending.clear();
    this.deferredEvalResults.clear();
    this.settleAllPending({
      kind: "failed",
      error: { code: "sandbox_disposed", message: "沙盒实例已销毁" },
      consoleLines: [],
      consoleTruncated: false,
    });
    try {
      // 不等待 Worker 响应：CPU 死循环下也能立即完成；terminate 失败视为已退出。
      void Promise.resolve(this.worker.terminate()).catch(() => undefined);
    } catch {
      // 已退出/已终止：幂等。
    }
  }

  private attachWorker(): void {
    this.worker.on("message", (message: unknown) => this.handleMessage(message));
    this.worker.on("error", (error: Error) => {
      if (this.disposed) return;
      this.workerDead = true;
      this.readyReject(error);
      this.settleAllPending({
        kind: "failed",
        error: { code: "sandbox_worker_error", message: error.message || String(error) },
        consoleLines: [],
        consoleTruncated: false,
      });
    });
    this.worker.on("exit", (code: number) => {
      if (this.disposed) return;
      this.workerDead = true;
      this.readyReject(new Error(`Sandbox worker exited unexpectedly (code ${code})`));
      this.settleAllPending({
        kind: "failed",
        error: {
          code: "sandbox_worker_exited",
          message: `Sandbox worker exited unexpectedly (code ${code})`,
        },
        consoleLines: [],
        consoleTruncated: false,
      });
    });
    // 不 unref：Worker 常驻并持有 VM/定时器，必须在实例表 dispose 时显式
    // terminate；否则提前 unref 会在 create 等待 ready 期间让事件循环空转退出。
  }

  private handleMessage(message: unknown): void {
    if (!isSandboxWorkerOutboundMessage(message)) return;
    const identityMatches =
      matchesSandboxWorkerIdentity(message, this.identity) &&
      message.sessionId === this.identity.sessionId;
    if (!identityMatches) {
      // 陈旧 generation 的同步请求也必须结算，否则旧 Worker 会永久阻塞。
      if (message.type === "host-call" && message.sync) {
        resolveSandboxSyncHostCall(message.sync, {
          ok: false,
          error: {
            code: SANDBOX_FS_STALE_GENERATION,
            message:
              "Sandbox sync filesystem request came from a stale worker generation and was rejected.",
            name: "Error",
          },
        });
      }
      return;
    }
    if (this.disposed) {
      if (message.type === "host-call" && message.sync) {
        resolveSandboxSyncHostCall(message.sync, {
          ok: false,
          error: { code: "sandbox_disposed", message: "沙盒实例已销毁", name: "Error" },
        });
      }
      return;
    }
    switch (message.type) {
      case "ready":
        this.readyResolve();
        return;
      case "fatal":
        this.workerDead = true;
        this.readyReject(
          new Error(
            `Sandbox worker failed to start: ${message.error.code} ${message.error.message}`,
          ),
        );
        this.settleAllPending({
          kind: "failed",
          error: message.error,
          consoleLines: [],
          consoleTruncated: false,
        });
        return;
      case "console":
        this.consoleRing.push(message.method, message.text);
        return;
      case "local-storage":
        this.applyLocalStorageChange(message.change);
        return;
      case "eval-result":
        this.settleEval(message);
        return;
      case "host-call":
        this.dispatchHostCall(message);
        return;
      case "host-abort":
        this.dispatcher.abort(message.requestId);
        return;
    }
  }

  private settleEval(
    message: Extract<SandboxWorkerOutboundMessage, { type: "eval-result" }>,
  ): void {
    if (!this.pending.has(message.requestId)) return;
    // 图片在 Worker 内 fire-and-forget 发出，规范化可能晚于 eval-result 到达；
    // 该 eval 仍有在飞 image.emit 时先挂起，待收集器归零再结算（不丢、不串）。
    if ((this.imagePending.get(message.requestId) ?? 0) > 0) {
      this.deferredEvalResults.set(message.requestId, message);
      return;
    }
    this.settleEvalNow(message);
  }

  private settleEvalNow(
    message: Extract<SandboxWorkerOutboundMessage, { type: "eval-result" }>,
  ): void {
    const pending = this.pending.get(message.requestId);
    if (!pending) return;
    this.pending.delete(message.requestId);
    if (typeof message.heapBytes === "number") this.heapMirror = message.heapBytes;
    const window = this.consoleRing.evalWindow({ fromSeq: pending.fromSeq });
    const buffer = this.imageBuffers.get(message.requestId);
    this.imageBuffers.delete(message.requestId);
    if (message.ok) {
      const images = buffer?.images ?? [];
      const imagesDropped = (buffer?.dropped ?? 0) + (message.imagesDropped ?? 0);
      pending.resolve({
        alive: message.alive,
        result: {
          kind: "completed",
          ...(message.returnText === undefined ? {} : { returnText: message.returnText }),
          ...(images.length > 0 ? { images } : {}),
          ...(imagesDropped > 0 ? { imagesDropped } : {}),
          ...window,
        },
      });
      return;
    }
    pending.resolve({
      alive: message.alive,
      result: {
        kind: "failed",
        error: message.error ?? { code: "Error", message: "沙盒执行失败" },
        ...window,
      },
    });
  }

  private dispatchHostCall(
    message: Extract<SandboxWorkerOutboundMessage, { type: "host-call" }>,
  ): void {
    const requestId = message.requestId;
    const sync = message.sync;
    const imageEvalRequestId = message.op === "image.emit" ? message.evalRequestId : undefined;
    if (imageEvalRequestId !== undefined) this.beginImageCall(imageEvalRequestId);
    // 异步在飞调用记 eval 归属，按条终止时直接中止端口操作；同步调用不走这里。
    if (sync === undefined && message.evalRequestId !== undefined) {
      this.hostCallOwners.set(requestId, message.evalRequestId);
    }
    void this.dispatcher.call(requestId, message.op, message.args, Boolean(sync)).then(
      (outcome) => {
        this.hostCallOwners.delete(requestId);
        if (imageEvalRequestId !== undefined) {
          this.finishImageCall(imageEvalRequestId, outcome);
        }
        if (sync) {
          // 同步桥直接写 SAB 并唤醒 Worker；即使实例已销毁也要结算。
          resolveSandboxSyncHostCall(sync, toSyncHostCallResult(message.op, outcome));
          return;
        }
        if (this.disposed) return;
        const reply: SandboxWorkerInboundMessage = outcome.ok
          ? { ...this.identity, type: "host-result", requestId, ok: true, value: outcome.value }
          : { ...this.identity, type: "host-result", requestId, ok: false, error: outcome.error };
        try {
          this.post(reply);
        } catch {
          // Worker 已退出：在飞请求由 Worker bridge dispose 结算，不悬挂。
        }
      },
      (error: unknown) => {
        this.hostCallOwners.delete(requestId);
        // dispatcher 内部已归一错误；这里兜底，保证同步请求恰好结算一次。
        const info =
          error instanceof Error
            ? { code: "EIO", message: error.message, name: error.name || "Error" }
            : { code: "EIO", message: String(error), name: "Error" };
        if (imageEvalRequestId !== undefined) {
          this.finishImageCall(imageEvalRequestId, { ok: false, error: info });
        }
        if (sync) {
          resolveSandboxSyncHostCall(sync, { ok: false, error: info });
          return;
        }
      },
    );
  }

  private beginImageCall(evalRequestId: number): void {
    this.imagePending.set(evalRequestId, (this.imagePending.get(evalRequestId) ?? 0) + 1);
  }

  private finishImageCall(evalRequestId: number, outcome: SandboxHostCallOutcome): void {
    const remaining = (this.imagePending.get(evalRequestId) ?? 1) - 1;
    if (remaining > 0) this.imagePending.set(evalRequestId, remaining);
    else this.imagePending.delete(evalRequestId);
    const evalOpen = this.pending.has(evalRequestId);
    if (outcome.ok) {
      if (evalOpen) {
        this.imageBufferFor(evalRequestId).images.push(outcome.value as SandboxImage);
      } else {
        this.consoleRing.push("error", "emitImage dropped: the owning evaluation already finished");
      }
    } else {
      const message = outcome.error.message || outcome.error.code;
      if (evalOpen) this.imageBufferFor(evalRequestId).dropped += 1;
      this.consoleRing.push("error", `emitImage dropped: ${message}`);
    }
    const deferred = this.deferredEvalResults.get(evalRequestId);
    if (deferred && remaining === 0) {
      this.deferredEvalResults.delete(evalRequestId);
      this.settleEvalNow(deferred);
    } else if (!evalOpen && remaining === 0) {
      this.imageBuffers.delete(evalRequestId);
    }
  }

  private imageBufferFor(evalRequestId: number): ImageBuffer {
    let buffer = this.imageBuffers.get(evalRequestId);
    if (!buffer) {
      buffer = { images: [], dropped: 0 };
      this.imageBuffers.set(evalRequestId, buffer);
    }
    return buffer;
  }

  private applyLocalStorageChange(change: {
    op: "set" | "remove" | "clear";
    key?: string;
    value?: string;
  }): void {
    try {
      switch (change.op) {
        case "set":
          this.localStorage.setItem(change.key ?? "", change.value ?? "");
          break;
        case "remove":
          this.localStorage.removeItem(change.key ?? "");
          break;
        case "clear":
          this.localStorage.clear();
          break;
      }
    } catch {
      // 镜像与 Worker 同源、同配额；此处异常不改变 Worker 的权威结果。
    }
    try {
      this.onLocalStorageChange?.();
    } catch {
      // 落盘回调失败非致命，后续调用可再次保存。
    }
  }

  private settleAllPending(result: SandboxEvalResult): void {
    const pending = [...this.pending.values()];
    this.pending.clear();
    this.imageBuffers.clear();
    this.imagePending.clear();
    this.deferredEvalResults.clear();
    for (const entry of pending) entry.resolve({ alive: false, result });
  }

  private failedOutcome(error: unknown, fromSeq: number): SandboxInstanceEvalOutcome {
    return {
      alive: false,
      result: {
        kind: "failed",
        error: {
          code: error instanceof Error && error.name ? error.name : "Error",
          message: error instanceof Error ? error.message : String(error),
        },
        ...this.consoleRing.evalWindow({ fromSeq }),
      },
    };
  }

  private post(message: SandboxWorkerInboundMessage): void {
    this.worker.postMessage(message);
  }
}

/**
 * 同步桥的结果形态：readFile 的 {kind,value} 包装在 Worker 侧无用，
 * 直接交回 string / Uint8Array，由 sync-bridge 走文本 / 二进制分帧。
 * 其余操作保持 JSON 可序列化的原值。
 */
function toSyncHostCallResult(
  op: Extract<SandboxWorkerOutboundMessage, { type: "host-call" }>["op"],
  outcome: SandboxHostCallOutcome,
): SandboxHostCallOutcome {
  if (!outcome.ok || op !== "fs.readFile") return outcome;
  const payload = outcome.value as { kind?: unknown; value?: unknown } | undefined;
  if (
    payload &&
    typeof payload === "object" &&
    (payload.kind === "bytes" || payload.kind === "string")
  ) {
    return { ok: true, value: payload.value };
  }
  return outcome;
}

function defaultSandboxWorkerFactory(
  workerUrl: URL,
  init: SandboxWorkerInitData,
): SandboxWorkerPort {
  return new Worker(workerUrl, {
    workerData: init,
    name: `zcode-sandbox-${init.sessionId || "session"}-${init.generation}`,
  }) as unknown as SandboxWorkerPort;
}
