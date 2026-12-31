// ============================================================
// Worker 侧宿主调用桥
// ============================================================
// guest 的 fs/fetch/sqlite 安装器经这里发 host-call；主线程执行端口后按
// requestId 回 host-result。每个请求恰好结算一次：超时、abort、Worker
// 销毁都走 settle 守卫，迟到回包直接丢弃。

import type { SandboxHostErrorInfo, HostArg } from "../host-args.js";
import { SandboxHostError, sandboxHostErrorInfo } from "../host-args.js";
import {
  createSandboxSyncHostCallSignal,
  sandboxSyncCapacityForOperation,
  SANDBOX_SYNC_HOST_CALL_TIMEOUT_MS,
} from "../sync-bridge.js";
import { currentSandboxEvalOwner } from "./eval-ownership.js";
import type {
  SandboxHostCallOptions,
  SandboxHostOperation,
  SandboxHostResultMessage,
  SandboxHostAbortMessage,
  SandboxWorkerHostCallMessage,
  SandboxWorkerIdentity,
} from "../worker-protocol.js";

interface PendingHostCall {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  settled: boolean;
  signalId?: number;
  evalRequestId?: number;
}

export interface SandboxHostBridgePoster {
  postMessage(message: SandboxWorkerHostCallMessage | SandboxHostAbortMessage): void;
}

export class SandboxWorkerHostBridge {
  private nextRequestId = 1;
  private readonly pending = new Map<number, PendingHostCall>();
  private readonly signalIndex = new Map<number, Set<number>>();
  private disposed = false;

  constructor(
    private readonly poster: SandboxHostBridgePoster,
    private readonly identity: SandboxWorkerIdentity,
  ) {}

  call(
    op: SandboxHostOperation,
    args: HostArg[],
    options: SandboxHostCallOptions = {},
  ): Promise<unknown> {
    if (this.disposed) {
      return Promise.reject(new SandboxHostError("sandbox_disposed", "沙盒实例已销毁"));
    }
    const requestId = this.nextRequestId++;
    // 归属快照：bridge.call 总在 guest 执行（求值窗口或某条续体泵）中同步发起，
    // 此刻的归属就是发起这条调用的 eval；按条终止靠它取消在飞调用。
    // 图片通道显式传入的 evalRequestId 优先（emit 闭包自带归属）。
    const evalRequestId = options.evalRequestId ?? currentSandboxEvalOwner();
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(requestId, {
        resolve,
        reject,
        settled: false,
        ...(options.signalId !== undefined ? { signalId: options.signalId } : {}),
        ...(evalRequestId !== undefined ? { evalRequestId } : {}),
      });
      if (options.signalId !== undefined) {
        let requests = this.signalIndex.get(options.signalId);
        if (!requests) {
          requests = new Set();
          this.signalIndex.set(options.signalId, requests);
        }
        requests.add(requestId);
      }
      try {
        this.poster.postMessage({
          ...this.identity,
          type: "host-call",
          requestId,
          op,
          args,
          ...(evalRequestId === undefined ? {} : { evalRequestId }),
        });
      } catch (error) {
        this.reject(requestId, sandboxHostErrorInfo(error));
      }
    });
  }

  /**
   * 同步宿主调用：发送 host-call 后阻塞在独立 SharedArrayBuffer 上，
   * 主线程执行完现有异步端口后写入结果并 Atomics.notify。
   * 只阻塞本 Worker；超时按桥失败抛出，不永久挂起。
   */
  callSync(op: SandboxHostOperation, args: HostArg[]): unknown {
    if (this.disposed) {
      throw new SandboxHostError("sandbox_disposed", "沙盒实例已销毁");
    }
    const waiter = createSandboxSyncHostCallSignal(sandboxSyncCapacityForOperation(op));
    const requestId = this.nextRequestId++;
    try {
      this.poster.postMessage({
        ...this.identity,
        type: "host-call",
        requestId,
        op,
        args,
        sync: { buffer: waiter.buffer },
      });
    } catch (error) {
      const info = sandboxHostErrorInfo(error);
      throw new SandboxHostError(info.code, info.message, info.name);
    }
    const result = waiter.wait(SANDBOX_SYNC_HOST_CALL_TIMEOUT_MS);
    if (!result.ok) {
      const error = result.error ?? {
        code: "SANDBOX_FS_SYNC_BRIDGE",
        message: "Sandbox sync host call failed",
        name: "Error",
      };
      throw toHostError(error);
    }
    return result.value;
  }

  handleResult(message: SandboxHostResultMessage): void {
    const pending = this.pending.get(message.requestId);
    if (!pending || pending.settled) return;
    if (message.ok) {
      this.settle(message.requestId, () => pending.resolve(message.value));
      return;
    }
    const error = message.error ?? {
      code: "sandbox_host_call_failed",
      message: "Sandbox host call failed",
      name: "Error",
    };
    this.settle(message.requestId, () => pending.reject(toHostError(error)));
  }

  /** 主线程主动取消某请求（实例销毁 / 端口缺失）：本地按 abort 结算一次。 */
  handleAbort(requestId: number): void {
    const pending = this.pending.get(requestId);
    if (!pending || pending.settled) return;
    this.settle(requestId, () =>
      pending.reject(new SandboxHostError("ABORT_ERR", "The operation was aborted", "AbortError")),
    );
  }

  /** guest AbortController.abort()：先本地拒绝，再通知主线程取消端口调用。 */
  abortSignal(signalId: number): void {
    const requests = this.signalIndex.get(signalId);
    if (!requests) return;
    this.signalIndex.delete(signalId);
    for (const requestId of requests) {
      const pending = this.pending.get(requestId);
      if (!pending || pending.settled) continue;
      try {
        this.poster.postMessage({
          ...this.identity,
          type: "host-abort",
          requestId,
        });
      } catch {
        // Worker 已销毁：本地结算仍然生效。
      }
      this.settle(requestId, () =>
        pending.reject(
          new SandboxHostError("ABORT_ERR", "The operation was aborted", "AbortError"),
        ),
      );
    }
  }

  /**
   * 按条终止：拒绝归属该 eval 的全部在飞宿主调用，并逐条通知主线程取消端口
   * 操作。拒绝的续体在各自结算泵里恢复本条归属，随即被中断钩子打断。
   */
  rejectForEval(evalRequestId: number): void {
    for (const [requestId, pending] of this.pending) {
      if (pending.settled || pending.evalRequestId !== evalRequestId) continue;
      try {
        this.poster.postMessage({
          ...this.identity,
          type: "host-abort",
          requestId,
        });
      } catch {
        // Worker 已销毁：本地结算仍然生效。
      }
      this.settle(requestId, () =>
        pending.reject(
          new SandboxHostError("sandbox_eval_cancelled", "沙盒求值已被终止", "Error"),
        ),
      );
    }
  }

  /** Worker 销毁：所有在飞请求按失败结算，绝不悬挂。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const [requestId, pending] of this.pending) {
      if (pending.settled) continue;
      this.settle(requestId, () =>
        pending.reject(new SandboxHostError("sandbox_disposed", "沙盒实例已销毁")),
      );
    }
    this.signalIndex.clear();
  }

  private reject(requestId: number, error: SandboxHostErrorInfo): void {
    const pending = this.pending.get(requestId);
    if (!pending || pending.settled) return;
    this.settle(requestId, () => pending.reject(toHostError(error)));
  }

  private settle(requestId: number, run: () => void): void {
    const pending = this.pending.get(requestId);
    if (!pending || pending.settled) return;
    pending.settled = true;
    this.pending.delete(requestId);
    if (pending.signalId !== undefined) {
      const requests = this.signalIndex.get(pending.signalId);
      requests?.delete(requestId);
      if (requests && requests.size === 0) this.signalIndex.delete(pending.signalId);
    }
    try {
      run();
    } catch {
      // guest 侧已销毁：结算作废。
    }
  }
}

function toHostError(info: SandboxHostErrorInfo): SandboxHostError {
  return new SandboxHostError(info.code, info.message, info.name);
}
