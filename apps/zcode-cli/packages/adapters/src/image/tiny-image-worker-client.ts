import { Worker } from "node:worker_threads";
import { SandboxTinyImagePortError, type SandboxTinyImageErrorCode } from "@zcode/contracts";
import {
  isTinyImageWorkerResponse,
  type TinyImageWorkerRequest,
  type TinyImageWorkerResponse,
} from "./tiny-image-worker-protocol.js";
import { tinyImageWorkerUrl } from "./tiny-image-worker-url.js";

type RequestInput = TinyImageWorkerRequest extends infer T
  ? T extends { id: number }
    ? Omit<T, "id">
    : never
  : never;

type ResponseValue = Extract<TinyImageWorkerResponse, { ok: true }>["value"];

interface PendingJob {
  id: number;
  op: TinyImageWorkerRequest["op"];
  request: TinyImageWorkerRequest;
  resolve: (value: ResponseValue) => void;
  reject: (error: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
  settled: boolean;
}

/** 每进程共享的图片工作线程客户端：单工作线程、串行队列、支持排队取消。 */
export class TinyImageWorkerClient {
  private worker: Worker | undefined;
  private active: PendingJob | undefined;
  private readonly jobs = new Map<number, PendingJob>();
  private readonly queue: PendingJob[] = [];
  private nextId = 1;

  request(input: RequestInput, options: { signal?: AbortSignal } = {}): Promise<ResponseValue> {
    if (options.signal?.aborted) {
      return Promise.reject(this.abortError());
    }
    const id = this.nextId++;
    const request = { ...input, id } as TinyImageWorkerRequest;
    return new Promise<ResponseValue>((resolve, reject) => {
      const job: PendingJob = {
        id,
        op: input.op,
        request,
        resolve,
        reject,
        signal: options.signal,
        settled: false,
      };
      if (options.signal) {
        job.onAbort = () => this.cancel(job);
        options.signal.addEventListener("abort", job.onAbort, { once: true });
      }
      this.jobs.set(id, job);
      this.queue.push(job);
      this.dispatch();
    });
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(tinyImageWorkerUrl());
    this.worker = worker;
    worker.on("message", (message: unknown) => {
      if (this.worker !== worker) return;
      if (!isTinyImageWorkerResponse(message)) return;
      this.handleResponse(message);
    });
    worker.on("error", (error: Error) => {
      if (this.worker !== worker) return;
      this.failAll(error);
    });
    worker.on("exit", (code: number) => {
      if (this.worker !== worker) return;
      if (this.active || this.queue.length > 0) {
        this.failAll(new Error(`Tiny image worker exited with code ${code}`));
      } else {
        this.worker = undefined;
      }
    });
    return worker;
  }

  private dispatch(): void {
    if (this.active) return;
    const next = this.queue.shift();
    if (!next) {
      this.worker?.unref();
      return;
    }
    let worker: Worker;
    try {
      worker = this.ensureWorker();
    } catch (error) {
      this.queue.unshift(next);
      this.failAll(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    this.active = next;
    worker.ref();
    worker.postMessage(next.request);
  }

  private handleResponse(response: TinyImageWorkerResponse): void {
    const job = this.jobs.get(response.id);
    if (!job) return;
    if (this.active?.id === response.id) this.active = undefined;
    if (response.ok) {
      this.settle(job, () => job.resolve(response.value));
    } else {
      const error = new SandboxTinyImagePortError({
        code: response.error.code,
        message: response.error.message,
        name: response.error.name,
      });
      this.settle(job, () => job.reject(error));
    }
    this.dispatch();
  }

  private cancel(job: PendingJob): void {
    if (job.settled) return;
    const queuedIndex = this.queue.indexOf(job);
    if (queuedIndex >= 0) this.queue.splice(queuedIndex, 1);
    if (this.active?.id === job.id) this.active = undefined;
    this.settle(job, () => job.reject(this.abortError()));
    this.dispatch();
  }

  private failAll(error: Error): void {
    const jobs = [...this.jobs.values()];
    this.active = undefined;
    this.queue.length = 0;
    const worker = this.worker;
    this.worker = undefined;
    try {
      void worker?.terminate();
    } catch {
      // 已退出。
    }
    for (const job of jobs) {
      if (job.settled) continue;
      this.settle(job, () => job.reject(this.workerFailure(job.op, error)));
    }
  }

  /** 仅用于测试收尾：拒绝全部未完成任务并终止工作线程。 */
  async dispose(): Promise<void> {
    const jobs = [...this.jobs.values()];
    const worker = this.worker;
    this.worker = undefined;
    this.active = undefined;
    this.queue.length = 0;
    for (const job of jobs) {
      this.settle(job, () => job.reject(this.abortError()));
    }
    if (worker) {
      try {
        await worker.terminate();
      } catch {
        // 已退出。
      }
    }
  }

  private settle(job: PendingJob, finish: () => void): void {
    if (job.settled) return;
    job.settled = true;
    if (job.signal && job.onAbort) {
      job.signal.removeEventListener("abort", job.onAbort);
    }
    this.jobs.delete(job.id);
    finish();
  }

  private abortError(): SandboxTinyImagePortError {
    return new SandboxTinyImagePortError({
      code: "TINY_IMAGE_PROCESSING_FAILED",
      message: "TinyImage operation was cancelled",
      name: "AbortError",
    });
  }

  private workerFailure(op: TinyImageWorkerRequest["op"], error: Error): SandboxTinyImagePortError {
    const code: SandboxTinyImageErrorCode =
      op === "ocr" ? "TINY_IMAGE_OCR_FAILED" : "TINY_IMAGE_PROCESSING_FAILED";
    return new SandboxTinyImagePortError({
      code,
      message:
        op === "ocr"
          ? `Offline text recognition worker failed: ${error.message}`
          : `TinyImage worker failed: ${error.message}`,
      cause: error,
    });
  }
}

let sharedClient: TinyImageWorkerClient | undefined;

export function sharedTinyImageWorkerClient(): TinyImageWorkerClient {
  sharedClient ??= new TinyImageWorkerClient();
  return sharedClient;
}

/** 测试辅助：关闭并丢弃共享客户端，下一次调用重新拉起工作线程。 */
export async function resetTinyImageWorkerClientForTests(): Promise<void> {
  const client = sharedClient;
  sharedClient = undefined;
  await client?.dispose();
}
