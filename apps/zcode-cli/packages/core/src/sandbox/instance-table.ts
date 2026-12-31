// ============================================================
// Sandbox 实例表：每 sessionId 一份活实例的唯一所有者
// ============================================================
// 子代理自己的 sessionId 自然隔离（key 即 sessionId，不做父子映射）。
// 新建实例后的第一次 eval 返回 isFirstResultOnNewInstance=true，调用方
// （阶段2的工具 handler）据此包一次新实例提示，只写一次。
//
// 内存硬顶：每次 eval 后观测堆占用，超 128MB 即销毁实例（杀 VM）；
// 下次调用建新实例 + 提示。LocalStorage 内存态在销毁前落盘（阶段1同步落盘已有）。

import type {
  FileSystemPort,
  HttpClientPort,
  ImageProcessorPort,
  SandboxEvalOptions,
  SandboxEvalRequest,
  SandboxEvalResult,
  SandboxLocalStorageSnapshot,
  SandboxPort,
  SandboxTinyImagePort,
  SessionId,
  SqliteReadPort,
} from "@zcode/contracts";
import type { SandboxFsHostPaths } from "./fs-host-context.js";
import type { SandboxSqliteHostPaths } from "./sqlite-host-context.js";
import {
  createSandboxPhoneHost,
  type SandboxPhoneHost,
} from "./phone-host-context.js";
import { buildSandboxInstanceHosts } from "./table-host-contexts.js";
import { SandboxBackgroundEvalManager } from "./background-eval-manager.js";
import type { SandboxBackgroundEvalSnapshot, SandboxBackgroundTables } from "./background-evals.js";
import { SANDBOX_HEAP_LIMIT_BYTES } from "./constants.js";
import { appendSandboxExecutionRow, type SandboxExecutionRow } from "./execution-rows.js";
import { SandboxInstance, type SandboxWorkerFactory } from "./instance.js";
import { SandboxSnapshotSaveQueue } from "./snapshot-save-queue.js";
import { readSandboxConsoleSnapshot, readSandboxConsoleWindow } from "./console-reads.js";

export type { SandboxBackgroundEvalSnapshot, SandboxBackgroundTables, SandboxExecutionRow };
export { sandboxLocalStoragePathForSession } from "./local-storage-store.js";
export { SANDBOX_BACKGROUND_TASK_ID_PREFIX } from "./background-evals.js";
export {
  SANDBOX_EXECUTION_CODE_MAX_CHARS,
  SANDBOX_EXECUTION_PREVIEW_MAX_CHARS,
} from "./execution-rows.js";

export interface SandboxTableDeps {
  /** sandboxStorageRoot 缺席时实例仍可跑（内存态），只跳过磁盘落盘/灌回。 */
  sandboxStorageRoot?: string;
  fileSystemPort?: FileSystemPort;
  /** 按 sessionId 现读 mode / cwd / 工作区根；缺席时 FS 调用拒绝（实例仍可跑计算）。 */
  resolveFsHost?: (sessionId: SessionId) => SandboxFsHostPaths | undefined;
  /** 按 sessionId 现读 HTTP 端口；缺席时 fetch 拒绝（实例仍可跑计算与 FS）。 */
  resolveFetchHost?: (sessionId: SessionId) => HttpClientPort | undefined;
  /** 沙盒只读 SQLite 查询端口；缺席时 sqlite 查询拒绝（实例仍可跑其余能力）。 */
  sqliteReadPort?: SqliteReadPort;
  /** 按 sessionId 现读 SQLite 宿主路径；缺席时复用 FS 宿主路径。 */
  resolveSqliteHost?: (sessionId: SessionId) => SandboxSqliteHostPaths | undefined;
  /** Worker 入口覆盖（测试注入）；缺席时按发行资产定位。 */
  workerUrl?: URL;
  /** quickjs.wasm 路径覆盖（测试注入）；缺席时按发行资产定位。 */
  wasmPath?: string;
  /** 自定义 Worker 工厂（测试注入）；生产用 node:worker_threads。 */
  workerFactory?: SandboxWorkerFactory;
  /** 图片规范化端口（emitImage 通道）；缺席时图片走 dropped 降级。 */
  imageProcessorPort?: ImageProcessorPort;
  /** TinyImage 解码/裁剪/缩放/离线识别端口；缺席时宿主操作报 TINY_IMAGE_NO_HOST。 */
  tinyImagePort?: SandboxTinyImagePort;
  /** 按 sessionId 解析手机控制宿主；席位缺席时按会话创建默认宿主。 */
  resolvePhoneHost?: (sessionId: SessionId) => SandboxPhoneHost | undefined;
}

interface TableEntry {
  instance: SandboxInstance;
  fresh: boolean;
  /** 控制台执行行（控制台 tab 的展示行；随实例死亡消失，不持久化）。 */
  executions: SandboxExecutionRow[];
}

/** 测试/存储扫描导出已迁移到同目录模块，见 execution-rows.ts。 */

export class SandboxInstanceTable implements SandboxPort {
  private readonly entries = new Map<SessionId, TableEntry>();
  private readonly creating = new Map<SessionId, Promise<TableEntry | undefined>>();
  private readonly resetting = new Map<SessionId, Promise<void>>();
  private readonly snapshotSaveQueue = new SandboxSnapshotSaveQueue(() => ({
    sandboxStorageRoot: this.deps.sandboxStorageRoot,
    fileSystemPort: this.deps.fileSystemPort,
  }));
  private readonly background = new SandboxBackgroundEvalManager({
    getEntry: (sessionId) => this.entries.get(sessionId),
    appendExecution: (entry, code) => {
      const appended = appendSandboxExecutionRow(
        entry.executions,
        this.nextExecutionSeq,
        "model",
        code,
      );
      this.nextExecutionSeq = appended.nextSeq;
    },
    saveEntrySnapshot: (sessionId, entry) => this.saveEntrySnapshot(sessionId, entry),
    disposeEntry: (sessionId, entry) => {
      if (this.entries.get(sessionId) === entry) this.dispose(sessionId);
    },
  });

  private nextExecutionSeq = 1;
  /** 每会话单调 generation：Worker 回包必须匹配当前值，旧实例迟到消息直接丢弃。 */
  private readonly generations = new Map<SessionId, number>();
  /**
   * 每会话 reset/dispose 纪元。创建与 reset 都是异步的：调用在 await 期间可能
   * 跨过一次 reset。调用开始后若纪元变化，旧调用必须失败，不能落到 reset 新建
   * 的实例上继续跑（否则 reset 前发出的 eval 会“复活”）。
   */
  private readonly epochs = new Map<SessionId, number>();

  constructor(private readonly deps: SandboxTableDeps = {}) {}

  private async saveEntrySnapshot(
    sessionId: SessionId,
    entry: TableEntry,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.entries.get(sessionId) !== entry) return;
    await this.snapshotSaveQueue.save(sessionId, entry.instance.localStorage.snapshot(), signal);
  }

  /** 落盘依赖注入（runtime 装配时调用；直接赋值，undefined 即清除）。 */
  configureDeps(deps: SandboxTableDeps): void {
    this.deps.sandboxStorageRoot = deps.sandboxStorageRoot;
    this.deps.fileSystemPort = deps.fileSystemPort;
    this.deps.resolveFsHost = deps.resolveFsHost;
    this.deps.resolveFetchHost = deps.resolveFetchHost;
    this.deps.sqliteReadPort = deps.sqliteReadPort;
    this.deps.resolveSqliteHost = deps.resolveSqliteHost;
    this.deps.workerUrl = deps.workerUrl;
    this.deps.wasmPath = deps.wasmPath;
    this.deps.workerFactory = deps.workerFactory;
    this.deps.imageProcessorPort = deps.imageProcessorPort;
    this.deps.tinyImagePort = deps.tinyImagePort;
    this.deps.resolvePhoneHost = deps.resolvePhoneHost;
  }

  async eval(
    request: SandboxEvalRequest,
    options?: SandboxEvalOptions,
  ): Promise<{
    result: SandboxEvalResult;
    instanceAlive: boolean;
    isFirstResultOnNewInstance: boolean;
  }> {
    return this.evalWithSource(request, "model", options);
  }

  /**
   * 带执行行来源的 eval 内核（模型工具调用记 model，控制台用户 eval 记 user）。
   * 公开仅供同一目录的 user-eval 模块复用同一条执行路径，不另开第二条执行态。
   */
  async evalWithSource(
    request: SandboxEvalRequest,
    executionSource: SandboxExecutionRow["source"],
    options?: SandboxEvalOptions,
  ): Promise<{
    result: SandboxEvalResult;
    instanceAlive: boolean;
    isFirstResultOnNewInstance: boolean;
  }> {
    if (request.resetBeforeRun === true) await this.reset(request.sessionId);
    const epoch = this.currentEpoch(request.sessionId);
    // 阶段1只实现同步 eval：后台/超时摘等待由阶段4的工具层承担，端口收到即拒绝。
    if (request.runInBackground === true) {
      return {
        result: {
          kind: "failed",
          error: { code: "sandbox_not_implemented", message: "后台执行尚未实现（阶段4）" },
          consoleLines: [],
          consoleTruncated: false,
        },
        instanceAlive: this.hasLiveInstance(request.sessionId),
        isFirstResultOnNewInstance: false,
      };
    }
    const entry = await this.getOrCreate(request.sessionId, epoch, options?.signal);
    if (!entry) return this.disposedEvalResult();
    // 控制台执行行记录传入源码，不持久化；实例销毁后随堆一起释放。
    const appended = appendSandboxExecutionRow(
      entry.executions,
      this.nextExecutionSeq,
      executionSource,
      request.code,
    );
    this.nextExecutionSeq = appended.nextSeq;
    // 原因与修复依据：模型走语句语义（`return` 协议），用户走 DevTools 语义（先表达
    // 式后语句回退）；结算后的落盘/硬顶/坏 VM 处理两条路径共用，不分叉。
    const outcome =
      executionSource === "user"
        ? await entry.instance.evalUser(request.code)
        : await entry.instance.eval(request.code);
    return this.finishEval(request, entry, outcome, options?.signal);
  }

  /** eval 结算后的共用收尾：落盘、堆硬顶、坏 VM 丢弃；提示位只在成功消耗。 */
  private async finishEval(
    request: SandboxEvalRequest,
    entry: TableEntry,
    outcome: { result: import("@zcode/contracts").SandboxEvalResult; alive: boolean },
    signal?: AbortSignal,
  ): Promise<{
    result: import("@zcode/contracts").SandboxEvalResult;
    instanceAlive: boolean;
    isFirstResultOnNewInstance: boolean;
  }> {
    // 原因与修复依据：spec「只写这一次（以成功为准）」——第一次若失败，提示位保留，
    // 下一次成功调用仍带，不因失败消耗。失败调用仍标记 isFirst=true，由调用方
    // （工具 handler）把提示拼进错误文本，模型在失败里也能看到新实例提示。
    if (this.entries.get(request.sessionId) !== entry) {
      return {
        result: {
          kind: "failed",
          error: { code: "sandbox_disposed", message: "沙盒实例已销毁" },
          consoleLines: [],
          consoleTruncated: false,
        },
        instanceAlive: false,
        isFirstResultOnNewInstance: false,
      };
    }
    const succeeded = outcome.result.kind === "completed";
    const isFirst = entry.fresh;
    if (succeeded) entry.fresh = false;
    await this.saveEntrySnapshot(request.sessionId, entry, signal);
    if (this.entries.get(request.sessionId) !== entry) {
      return {
        result: {
          kind: "failed",
          error: { code: "sandbox_disposed", message: "沙盒实例已销毁" },
          consoleLines: [],
          consoleTruncated: false,
        },
        instanceAlive: false,
        isFirstResultOnNewInstance: false,
      };
    }
    // 堆硬顶：超了销毁整份实例（LocalStorage 已落盘保留）。
    const heapBytes = entry.instance.heapBytes();
    if (heapBytes !== undefined && heapBytes > SANDBOX_HEAP_LIMIT_BYTES) {
      if (this.entries.get(request.sessionId) === entry) this.dispose(request.sessionId);
      return { result: outcome.result, instanceAlive: false, isFirstResultOnNewInstance: isFirst };
    }
    if (!outcome.alive && this.entries.get(request.sessionId) === entry) {
      // VM 已坏：丢弃条目，下次调用建新实例。
      this.dispose(request.sessionId);
    }
    return {
      result: outcome.result,
      instanceAlive: outcome.alive && this.entries.get(request.sessionId) === entry,
      isFirstResultOnNewInstance: isFirst,
    };
  }

  async readConsoleWindow(
    sessionId: SessionId,
    input: { fromSeq?: number; sinceMs?: number; filter?: string; limit?: number },
  ): Promise<{ lines: import("@zcode/contracts").SandboxConsoleLine[]; truncated: boolean }> {
    return readSandboxConsoleWindow(this.entries.get(sessionId), input);
  }

  /**
   * 重置实例：销毁旧实例并立即新建一个干净实例；LocalStorage 保留；在途调用按失败结算。
   * 幂等：对不存在的实例执行同样产出可用新实例（dispose 缺席即 no-op，随后 getOrCreate 建新）。
   * 重建失败直接抛，由调用方按领域失败语义收口（不返回半初始化实例）。
   */
  async reset(sessionId: SessionId): Promise<void> {
    // 先推进纪元再排队：reset 期间等待中的调用要么已绑定旧实例（随后被 dispose
    // 结算失败），要么卡在 create 上；后者不能落到本次 reset 新建的实例。
    this.bumpEpoch(sessionId);
    while (this.resetting.has(sessionId)) await this.resetting.get(sessionId);
    let finishReset!: () => void;
    const reset = new Promise<void>((resolve) => {
      finishReset = resolve;
    });
    this.resetting.set(sessionId, reset);
    try {
      const pendingCreation = this.creating.get(sessionId);
      if (pendingCreation) {
        try {
          await pendingCreation;
        } catch {
          // 实例创建失败时仍继续重置并再次创建。
        }
      }
      const oldEntry = this.entries.get(sessionId);
      let snapshot: SandboxLocalStorageSnapshot | undefined;
      if (oldEntry) {
        snapshot = oldEntry.instance.localStorage.snapshot();
        this.dispose(sessionId);
        await this.snapshotSaveQueue.save(sessionId, snapshot);
      } else {
        await this.snapshotSaveQueue.waitFor(sessionId);
      }
      const instance = await this.createInstance(sessionId, undefined, snapshot);
      this.entries.set(sessionId, { instance, fresh: true, executions: [] });
    } finally {
      if (this.resetting.get(sessionId) === reset) this.resetting.delete(sessionId);
      finishReset();
    }
  }

  // -----------------------------------------------
  // 后台执行（阶段4）：显式后台 + 超时自动摘后台共用
  // -----------------------------------------------
  // 超时到点语义对齐 Bash 的「摘走」而不是「杀掉」：启动即返回 ID，JS 在活实例
  // 里继续跑；TaskOutput 按 taskId 读窗口 console + return。已转后台的任务没有
  // 单条终止入口（stopBackgroundTask 的 local_sandbox 分支维持 cancel_not_supported，
  // 想解脱只能重置实例）；用户停止只终止前台还在等待的那一条（stopBackgroundEval）。

  /** 启动一次后台 eval，返回 taskId（`sandbox_` 前缀，避免与 `exec_*` 混）。 */
  async startBackgroundEval(
    request: SandboxEvalRequest,
    options?: SandboxEvalOptions,
  ): Promise<{ taskId: string } | { error: { code: string; message: string } }> {
    if (request.resetBeforeRun === true) await this.reset(request.sessionId);
    const epoch = this.currentEpoch(request.sessionId);
    const entry = await this.getOrCreate(request.sessionId, epoch, options?.signal);
    if (!entry) {
      return { error: { code: "sandbox_disposed", message: "沙盒实例已销毁" } };
    }
    // 后台执行不等待；任务由后台管理器结算，JS 继续运行且不受调用方取消影响。
    return { taskId: this.background.start(request, entry) };
  }

  /**
   * 按条终止一条还在跑的后台 eval（用户停止前台求值专用）：中断该条 JS、取消
   * 其在飞宿主调用、结算为取消并唤醒等待者。实例与同实例其他后台任务不受影响；
   * 已显式转后台的任务不走这里（维持现状，没有单条终止入口）。
   */
  stopBackgroundEval(sessionId: SessionId, taskId: string): boolean {
    const snapshot = this.background.get(taskId);
    if (!snapshot || snapshot.sessionId !== sessionId) return false;
    return this.background.stop(taskId);
  }

  /** 后台执行的快照（TaskOutput 投影与 lifecycleProvider 快照源的事实源）。 */
  getBackgroundEval(taskId: string): SandboxBackgroundEvalSnapshot | undefined {
    return this.background.get(taskId);
  }

  /** 后台执行的 console 增量窗口（该次调用开始 → 现在；filter 只留命中行）。 */
  readConsoleWindowForBackground(
    taskId: string,
    input: { filter?: string; limit?: number } = {},
  ): { consoleLines: import("@zcode/contracts").SandboxConsoleLine[]; consoleTruncated: boolean } {
    return this.background.readConsoleWindow(taskId, input);
  }

  /** 等待后台执行终态（TaskOutput block=true 用；abort 即返回当前快照）。 */
  waitForBackgroundEval(
    taskId: string,
    options?: { signal?: AbortSignal },
  ): Promise<SandboxBackgroundEvalSnapshot | undefined> {
    return this.background.waitFor(taskId, options);
  }

  dispose(sessionId: SessionId): void {
    // 即使没有活条目也推进纪元：可能仍有调用卡在 createInstance 上，不能让它
    // 在 dispose 之后把实例写回表里继续使用。
    this.bumpEpoch(sessionId);
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    this.entries.delete(sessionId);
    entry.instance.dispose();
    // 实例死亡：该会话的后台 ID 全部失效（旧 ID 读取失败），waiter 按终态唤醒。
    this.background.failSession(sessionId);
  }

  /** 全部实例释放（runtime close / 进程退出走这里）。 */
  disposeAll(): void {
    for (const sessionId of this.entries.keys()) this.dispose(sessionId);
  }

  /** 控制台执行行列表（控制台 tab 的展示行；实例死亡即空，随实例消失）。 */
  readExecutions(sessionId: SessionId): SandboxExecutionRow[] {
    return [...(this.entries.get(sessionId)?.executions ?? [])];
  }

  /** 控制台只读快照：存在性 + 执行行 + console 全环（tab 轮询读这一个）。 */
  readConsoleSnapshot(sessionId: SessionId): {
    alive: boolean;
    executions: SandboxExecutionRow[];
    lines: import("@zcode/contracts").SandboxConsoleLine[];
    truncated: boolean;
  } {
    return readSandboxConsoleSnapshot(this.entries.get(sessionId));
  }

  heapBytes(sessionId: SessionId): number | undefined {
    return this.entries.get(sessionId)?.instance.heapBytes();
  }

  hasLiveInstance(sessionId: SessionId): boolean {
    return this.entries.has(sessionId);
  }

  /** 测试与单测用：当前活实例数。 */
  liveCount(): number {
    return this.entries.size;
  }

  private async getOrCreate(
    sessionId: SessionId,
    epoch: number,
    signal?: AbortSignal,
  ): Promise<TableEntry | undefined> {
    while (this.currentEpoch(sessionId) === epoch) {
      const reset = this.resetting.get(sessionId);
      if (reset) {
        await reset;
        continue;
      }
      const existing = this.entries.get(sessionId);
      if (existing) return existing;
      const inflight = this.creating.get(sessionId);
      if (inflight) {
        const created = await inflight;
        if (this.currentEpoch(sessionId) !== epoch) return undefined;
        if (this.resetting.has(sessionId) || this.entries.get(sessionId) !== created) continue;
        return created;
      }
      const pending = this.createInstance(sessionId, signal).then((instance) => {
        // 创建是异步的：期间可能已发生 reset/dispose（纪元变化）。此时实例尚未
        // 对外可见，直接销毁，不能写回表里复活。
        if (this.currentEpoch(sessionId) !== epoch) {
          instance.dispose();
          return undefined;
        }
        const entry: TableEntry = { instance, fresh: true, executions: [] };
        this.entries.set(sessionId, entry);
        return entry;
      });
      this.creating.set(sessionId, pending);
      try {
        const created = await pending;
        if (!created) return undefined;
        if (this.currentEpoch(sessionId) !== epoch) {
          this.dispose(sessionId);
          return undefined;
        }
        if (this.resetting.has(sessionId) || this.entries.get(sessionId) !== created) continue;
        return created;
      } finally {
        if (this.creating.get(sessionId) === pending) this.creating.delete(sessionId);
      }
    }
    return undefined;
  }

  private currentEpoch(sessionId: SessionId): number {
    return this.epochs.get(sessionId) ?? 0;
  }

  private bumpEpoch(sessionId: SessionId): void {
    this.epochs.set(sessionId, this.currentEpoch(sessionId) + 1);
  }

  private disposedEvalResult(): {
    result: import("@zcode/contracts").SandboxEvalResult;
    instanceAlive: boolean;
    isFirstResultOnNewInstance: boolean;
  } {
    return {
      result: {
        kind: "failed",
        error: { code: "sandbox_disposed", message: "沙盒实例已销毁" },
        consoleLines: [],
        consoleTruncated: false,
      },
      instanceAlive: false,
      isFirstResultOnNewInstance: false,
    };
  }

  private async createInstance(
    sessionId: SessionId,
    signal?: AbortSignal,
    snapshotOverride?: SandboxLocalStorageSnapshot,
  ): Promise<SandboxInstance> {
    const { loadSandboxLocalStorageSnapshot } = await import("./local-storage-store.js");
    // reset 用主线程最后有序镜像直接重建（权威快照已在主线程），不依赖磁盘；
    // 首次创建才从端口灌回磁盘快照。
    const snapshot =
      snapshotOverride ??
      (await loadSandboxLocalStorageSnapshot({
        sandboxStorageRoot: this.deps.sandboxStorageRoot,
        fileSystemPort: this.deps.fileSystemPort,
        sessionId,
        signal,
      }));
    const sessionIdForHost = sessionId;
    const [fsHost, fetchHost, sqliteHost] = buildSandboxInstanceHosts(sessionIdForHost, {
      fileSystemPort: this.deps.fileSystemPort,
      sqliteReadPort: this.deps.sqliteReadPort,
      resolveFsHost: this.deps.resolveFsHost,
      resolveFetchHost: this.deps.resolveFetchHost,
      resolveSqliteHost: this.deps.resolveSqliteHost,
    });
    const generation = (this.generations.get(sessionId) ?? 0) + 1;
    this.generations.set(sessionId, generation);
    const phoneHost = this.deps.resolvePhoneHost
      ? this.deps.resolvePhoneHost(sessionId)
      : createSandboxPhoneHost({ sessionId });
    let instance: SandboxInstance;
    try {
      instance = await SandboxInstance.create(snapshot, fsHost, fetchHost, sqliteHost, {
        generation,
        sessionId,
        ...(phoneHost === undefined ? {} : { phoneHost }),
        ...(this.deps.workerUrl === undefined ? {} : { workerUrl: this.deps.workerUrl }),
        ...(this.deps.wasmPath === undefined ? {} : { wasmPath: this.deps.wasmPath }),
        ...(this.deps.workerFactory === undefined ? {} : { workerFactory: this.deps.workerFactory }),
        ...(this.deps.imageProcessorPort === undefined
          ? {}
          : { imageProcessorPort: this.deps.imageProcessorPort }),
        ...(this.deps.tinyImagePort === undefined
          ? {}
          : { tinyImagePort: this.deps.tinyImagePort }),
        // Worker 每次成功变更 LocalStorage 都会按序回传；主线程镜像更新后经
        // 现有异步端口 + 串行保存队列落盘。陈旧 generation 的实例已不在表里，
        // saveEntrySnapshot 的身份校验会丢弃其快照。
        onLocalStorageChange: () => {
          const entry = this.entries.get(sessionId);
          if (!entry || entry.instance !== instance) return;
          void this.saveEntrySnapshot(sessionId, entry);
        },
      });
    } catch (error) {
      // 创建失败不把已建好的手机宿主留成孤儿（尤其已拿到租约的可能）。
      phoneHost?.dispose();
      throw error;
    }
    return instance;
  }
}
