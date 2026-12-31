/**
 * 浏览器端独立 HTTP 拉流来源。
 *
 * 负责长连接生命周期、有界失败重试、致命状态码上报与关键帧闸门；
 * 连接切换由视频通道选择器统一停止。
 */
import { AuStreamAssembler } from "@zcode/shared";
import {
  PhoneConnectVideoFrameGate,
  type PhoneConnectVideoFetch,
  type PhoneConnectVideoFrame,
  type PhoneConnectVideoStreamMeta,
} from "./phoneConnectVideoTransport.js";

export interface PhoneConnectVideoHttpSourceOptions {
  readonly fetchFn: PhoneConnectVideoFetch | null;
  readonly streamUrl: string;
  /** 致命错误文案里的流名称（"手机画面流"/"浏览器画面流"），按实例传入。 */
  readonly streamLabel?: string;
  readonly retryDelaysMs: readonly number[];
  readonly schedule: (handler: () => void, timeoutMs: number) => ReturnType<typeof setTimeout>;
  readonly cancel: (handle: ReturnType<typeof setTimeout>) => void;
  isActive(): boolean;
  onFrame(frame: PhoneConnectVideoFrame): void;
  /** 流信息帧（画面流里 in-band）；浏览器预览界面据此设置画布尺寸。 */
  onMeta?(meta: PhoneConnectVideoStreamMeta): void;
  onFatalError(message: string): void;
}

interface HttpTransportState {
  abort: AbortController | null;
  timer: ReturnType<typeof setTimeout> | null;
  resolveRetry: ((continueLoop: boolean) => void) | null;
  reader: {
    read(): Promise<{ done: boolean; value?: Uint8Array }>;
    cancel(): Promise<unknown>;
  } | null;
  attempt: number;
  readonly gate: PhoneConnectVideoFrameGate;
}

export class PhoneConnectVideoHttpSource {
  private state: HttpTransportState | null = null;
  private readonly streamLabel: string;

  constructor(private readonly options: PhoneConnectVideoHttpSourceOptions) {
    this.streamLabel = options.streamLabel ?? "手机画面流";
  }

  start(): void {
    if (this.state) return;
    const state: HttpTransportState = {
      abort: null,
      timer: null,
      resolveRetry: null,
      reader: null,
      attempt: 0,
      gate: new PhoneConnectVideoFrameGate(this.options.onMeta),
    };
    this.state = state;
    void this.run(state);
  }

  stop(): void {
    const state = this.state;
    if (!state) return;
    this.state = null;
    if (state.timer !== null) {
      this.options.cancel(state.timer);
      state.timer = null;
    }
    const resolveRetry = state.resolveRetry;
    state.resolveRetry = null;
    resolveRetry?.(false);
    const abort = state.abort;
    state.abort = null;
    if (abort) abort.abort();
    const reader = state.reader;
    state.reader = null;
    if (reader) void reader.cancel().catch(() => undefined);
  }

  private isCurrent(state: HttpTransportState): boolean {
    return this.state === state && this.options.isActive();
  }

  private async run(state: HttpTransportState): Promise<void> {
    while (this.isCurrent(state)) {
      if (!this.options.fetchFn) {
        this.stop();
        this.options.onFatalError(`当前环境无法获取${this.streamLabel}`);
        return;
      }
      const abort = new AbortController();
      state.abort = abort;
      let response: Response;
      try {
        response = await this.options.fetchFn(this.options.streamUrl, {
          method: "GET",
          credentials: "same-origin",
          cache: "no-store",
          signal: abort.signal,
        });
      } catch {
        state.abort = null;
        if (!this.isCurrent(state) || abort.signal.aborted) return;
        if (!(await this.waitRetry(state))) return;
        continue;
      }
      if (!this.isCurrent(state)) {
        void response.body?.cancel().catch(() => undefined);
        return;
      }
      if (response.status === 401 || response.status === 403 || response.status === 404) {
        void response.body?.cancel().catch(() => undefined);
        const status = response.status;
        this.stop();
        this.options.onFatalError(`无法获取${this.streamLabel}（HTTP ${status}）`);
        return;
      }
      if (!response.ok || !response.body) {
        void response.body?.cancel().catch(() => undefined);
        state.abort = null;
        if (!this.isCurrent(state)) return;
        if (!(await this.waitRetry(state))) return;
        continue;
      }
      const reader = response.body.getReader();
      state.reader = reader;
      const assembler = new AuStreamAssembler();
      state.gate.reset();
      let receivedData = false;
      try {
        while (this.isCurrent(state) && !abort.signal.aborted) {
          const { done, value } = await reader.read();
          if (!this.isCurrent(state)) return;
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          if (!receivedData) {
            receivedData = true;
            state.attempt = 0;
          }
          assembler.push(value, (frame) => {
            if (!this.isCurrent(state)) return;
            const accepted = state.gate.accept(frame);
            if (accepted) this.options.onFrame(accepted);
          });
        }
      } catch {
        if (!this.isCurrent(state)) return;
      } finally {
        if (state.reader === reader) state.reader = null;
        try {
          await reader.cancel();
        } catch {
          // 流已经断开。
        }
      }
      state.abort = null;
      if (!this.isCurrent(state)) return;
      if (!(await this.waitRetry(state))) return;
    }
  }

  private waitRetry(state: HttpTransportState): Promise<boolean> {
    const index = Math.min(state.attempt, this.options.retryDelaysMs.length - 1);
    const delay = Math.max(0, this.options.retryDelaysMs[index] ?? 0);
    state.attempt += 1;
    return new Promise<boolean>((resolve) => {
      state.resolveRetry = resolve;
      state.timer = this.options.schedule(() => {
        state.timer = null;
        state.resolveRetry = null;
        resolve(this.isCurrent(state));
      }, delay);
    });
  }
}
