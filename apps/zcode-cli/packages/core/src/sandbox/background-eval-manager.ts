// 沙盒后台任务管理：任务快照与 waiter 归本管理器，实例生命周期仍由实例表持有。

import type { SandboxEvalRequest, SandboxEvalResult, SessionId } from "@zcode/contracts";
import {
  createSandboxBackgroundTables,
  failSandboxBackgroundEvalsForSession,
  getSandboxBackgroundEval,
  notifySandboxBackgroundWaiters,
  registerSandboxBackgroundEval,
  settleSandboxBackgroundEval,
  waitForSandboxBackgroundEval,
  type SandboxBackgroundEvalSnapshot,
  type SandboxBackgroundTables,
} from "./background-evals.js";
import { SANDBOX_HEAP_LIMIT_BYTES } from "./constants.js";
import type { SandboxInstance } from "./instance.js";
import type { SandboxExecutionRow } from "./execution-rows.js";

interface BackgroundEvalEntry {
  instance: SandboxInstance;
  fresh: boolean;
  executions: SandboxExecutionRow[];
}

/** 在飞后台任务的取消句柄：按条终止（用户停止前台求值）用。 */
interface RunningEvalHandle {
  sessionId: SessionId;
  entry: BackgroundEvalEntry;
  instance: SandboxInstance;
  requestId: number;
}

interface BackgroundEvalManagerDeps {
  getEntry(sessionId: SessionId): BackgroundEvalEntry | undefined;
  appendExecution(entry: BackgroundEvalEntry, code: string): void;
  saveEntrySnapshot(sessionId: SessionId, entry: BackgroundEvalEntry): Promise<void>;
  disposeEntry(sessionId: SessionId, entry: BackgroundEvalEntry): void;
}

export class SandboxBackgroundEvalManager {
  private readonly tables: SandboxBackgroundTables = createSandboxBackgroundTables();
  private readonly running = new Map<string, RunningEvalHandle>();

  constructor(private readonly deps: BackgroundEvalManagerDeps) {}

  start(request: SandboxEvalRequest, entry: BackgroundEvalEntry): string {
    this.deps.appendExecution(entry, request.code);
    const { taskId } = registerSandboxBackgroundEval(this.tables, {
      sessionId: request.sessionId,
      fromSeq: entry.instance.consoleRing.watermark(),
      isFirstResultOnNewInstance: entry.fresh,
    });
    const { requestId, done } = entry.instance.startEval(request.code, "model");
    this.running.set(taskId, {
      sessionId: request.sessionId,
      entry,
      instance: entry.instance,
      requestId,
    });
    void done.then(
      (outcome) => {
        this.running.delete(taskId);
        return this.finish(request.sessionId, taskId, entry, outcome);
      },
      (error) => {
        this.running.delete(taskId);
        return this.finish(request.sessionId, taskId, entry, {
          alive: true,
          result: {
            kind: "failed",
            error: {
              code: "Error",
              message: error instanceof Error ? error.message : String(error),
            },
            consoleLines: [],
            consoleTruncated: false,
          },
        });
      },
    );
    return taskId;
  }

  /**
   * 按条终止一条在跑的后台求值（用户停止前台求值）：中断该条 JS、取消其在飞
   * 宿主调用、立即按取消结算并唤醒等待者。实例、LocalStorage 与其他后台任务
   * 不受影响。返回是否真的终止了一条 running 任务（已结算返回 false）。
   */
  stop(taskId: string): boolean {
    const handle = this.running.get(taskId);
    if (!handle) return false;
    this.running.delete(taskId);
    handle.instance.cancelEval(handle.requestId);
    settleSandboxBackgroundEval(this.tables, taskId, {
      kind: "failed",
      error: { code: "sandbox_eval_cancelled", message: "沙盒求值已被用户终止" },
    });
    const settled = this.get(taskId);
    if (settled) notifySandboxBackgroundWaiters(this.tables, taskId, settled);
    return true;
  }

  get(taskId: string): SandboxBackgroundEvalSnapshot | undefined {
    return getSandboxBackgroundEval(this.tables, taskId);
  }

  readConsoleWindow(
    taskId: string,
    input: { filter?: string; limit?: number } = {},
  ): { consoleLines: import("@zcode/contracts").SandboxConsoleLine[]; consoleTruncated: boolean } {
    const snapshot = this.get(taskId);
    const entry = snapshot ? this.deps.getEntry(snapshot.sessionId) : undefined;
    if (!snapshot || !entry) return { consoleLines: [], consoleTruncated: false };
    const window = entry.instance.readConsoleWindow({ fromSeq: snapshot.fromSeq, ...input });
    return { consoleLines: window.lines, consoleTruncated: window.truncated };
  }

  waitFor(
    taskId: string,
    options?: { signal?: AbortSignal },
  ): Promise<SandboxBackgroundEvalSnapshot | undefined> {
    return waitForSandboxBackgroundEval(this.tables, taskId, options);
  }

  failSession(sessionId: SessionId): void {
    failSandboxBackgroundEvalsForSession(this.tables, sessionId);
  }

  private async finish(
    sessionId: SessionId,
    taskId: string,
    entry: BackgroundEvalEntry,
    outcome: { alive: boolean; result: SandboxEvalResult },
  ): Promise<void> {
    // 状态守卫：按条终止已把任务结算为取消，Worker 的迟到结算不得覆盖终态。
    const current = this.get(taskId);
    if (!current || current.status !== "running") return;
    const isCurrentEntry = this.deps.getEntry(sessionId) === entry;
    if (!isCurrentEntry) {
      settleSandboxBackgroundEval(this.tables, taskId, {
        kind: "failed",
        error: { code: "sandbox_disposed", message: "沙盒实例已销毁" },
      });
      const settled = this.get(taskId);
      if (settled) notifySandboxBackgroundWaiters(this.tables, taskId, settled);
      return;
    }
    if (outcome.result.kind === "completed") {
      if (entry.fresh) entry.fresh = false;
      settleSandboxBackgroundEval(this.tables, taskId, {
        kind: "completed",
        ...(outcome.result.returnText !== undefined
          ? { returnText: outcome.result.returnText }
          : {}),
        ...(outcome.result.consoleTruncated ? { consoleTruncated: true } : {}),
        ...(outcome.result.images !== undefined && outcome.result.images.length > 0
          ? { images: outcome.result.images }
          : {}),
        ...(outcome.result.imagesDropped !== undefined && outcome.result.imagesDropped > 0
          ? { imagesDropped: outcome.result.imagesDropped }
          : {}),
      });
    } else if (outcome.result.kind === "failed") {
      settleSandboxBackgroundEval(this.tables, taskId, {
        kind: "failed",
        error: outcome.result.error,
      });
    } else {
      settleSandboxBackgroundEval(this.tables, taskId, { kind: "other" });
    }
    try {
      if (isCurrentEntry) {
        // 快照保存按存储层约定为非致命；保存异常不能阻断任务 waiter 的终态通知。
        try {
          await this.deps.saveEntrySnapshot(sessionId, entry);
        } catch {
          // 实例仍以内存态为准，后续调用可再次保存。
        }
        const heapBytes = entry.instance.heapBytes();
        if ((heapBytes !== undefined && heapBytes > SANDBOX_HEAP_LIMIT_BYTES) || !outcome.alive) {
          this.deps.disposeEntry(sessionId, entry);
        }
      }
    } finally {
      const settled = this.get(taskId);
      if (settled) notifySandboxBackgroundWaiters(this.tables, taskId, settled);
    }
  }
}

export type { SandboxBackgroundEvalSnapshot, SandboxBackgroundTables };
