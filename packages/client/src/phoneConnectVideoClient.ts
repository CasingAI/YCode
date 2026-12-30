/**
 * 浏览器端手机互联视频通道选择。
 *
 * 远端连接上的画面不经过控制/业务 RPC：有可用的 WebRTC 视频专用数据通道时
 * 优先走该通道，否则走独立 HTTP 拉流。通道切换、断流重连、页面隐藏与连接
 * 换代都必须清理旧传输，规则见 docs/specs/phone-connect-video-channel.md。
 */
import { Emitter, type DataChannelTransport, type IDisposable } from "@zcode/rpc";
import type { IPhoneConnectService, PhoneConnectVideoChunk } from "@zcode/services";
import {
  AuStreamAssembler,
  PHONE_CONNECT_VIDEO_ERROR_BRIDGE,
  PHONE_CONNECT_VIDEO_STREAM_PATH,
  encodePhoneConnectVideoControl,
  type PhoneConnectVideoErrorBridge,
} from "@zcode/shared";
import { PhoneConnectVideoHttpSource } from "./phoneConnectVideoHttpSource.js";
import {
  PhoneConnectVideoFrameGate,
  readVisibilityDocument,
  type PhoneConnectVideoFetch,
  type PhoneConnectVideoTransportProvider,
  type VisibilityDocument,
} from "./phoneConnectVideoTransport.js";

export type {
  PhoneConnectVideoFetch,
  PhoneConnectVideoTransportProvider,
} from "./phoneConnectVideoTransport.js";

const DEFAULT_HTTP_RETRY_DELAYS_MS = [0, 1_000, 2_000, 5_000, 10_000] as const;

export interface PhoneConnectVideoClientOptions {
  /** WebRTC 视频通道提供者；HTTP-only 场景不传或为 null。 */
  channelProvider?: PhoneConnectVideoTransportProvider | null;
  /** 独立 HTTP 拉流入口，默认使用当前页面同源路径。 */
  streamUrl?: string;
  /** 测试或宿主可注入 fetch；默认使用全局 fetch。 */
  fetch?: PhoneConnectVideoFetch;
  /** HTTP 断流重连的有界退避阶梯。 */
  retryDelaysMs?: readonly number[];
  setTimeout?: (handler: () => void, timeoutMs: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface PhoneConnectVideoClient {
  /** 包装后的手机互联服务：状态/控制走原 RPC，画面走本地视频通道。 */
  readonly service: IPhoneConnectService;
  dispose(): void;
}

interface VideoTransportState {
  readonly channel: DataChannelTransport;
  readonly assembler: AuStreamAssembler;
  readonly gate: PhoneConnectVideoFrameGate;
  readonly disposables: IDisposable[];
}

class PhoneConnectVideoManager implements PhoneConnectVideoClient {
  readonly service: IPhoneConnectService;
  private readonly videoEmitter = new Emitter<PhoneConnectVideoChunk>();
  private readonly videoEvent: IPhoneConnectService["onVideo"];
  private readonly errorEmitter = new Emitter<string>();
  private readonly errorBridge: PhoneConnectVideoErrorBridge;
  private readonly provider: PhoneConnectVideoTransportProvider | null;
  private readonly providerSubscription: IDisposable | null;
  private readonly httpSource: PhoneConnectVideoHttpSource;
  private readonly subscriptions = new Set<string>();
  private readonly unusableChannels = new WeakSet<object>();
  private video: VideoTransportState | null = null;
  private disposed = false;
  private visibilityDocument: VisibilityDocument | null = null;
  private visibilityHandler: (() => void) | null = null;

  constructor(base: IPhoneConnectService, options: PhoneConnectVideoClientOptions = {}) {
    this.provider = options.channelProvider ?? null;
    this.videoEvent = this.videoEmitter.event;
    this.errorBridge = {
      subscribe: (listener) => this.errorEmitter.event(listener),
    };
    const fetchFn =
      options.fetch ??
      (typeof globalThis.fetch === "function"
        ? (input: string, init?: RequestInit) => globalThis.fetch(input, init)
        : null);
    this.httpSource = new PhoneConnectVideoHttpSource({
      fetchFn,
      streamUrl: options.streamUrl ?? PHONE_CONNECT_VIDEO_STREAM_PATH,
      retryDelaysMs:
        options.retryDelaysMs && options.retryDelaysMs.length > 0
          ? options.retryDelaysMs
          : DEFAULT_HTTP_RETRY_DELAYS_MS,
      schedule:
        options.setTimeout ??
        ((handler, timeoutMs) => setTimeout(handler, timeoutMs) as ReturnType<typeof setTimeout>),
      cancel: options.clearTimeout ?? ((handle) => clearTimeout(handle)),
      isActive: () => !this.disposed && this.subscriptions.size > 0,
      onFrame: (frame) => {
        this.videoEmitter.fire([frame.seq, frame.keyframe, frame.payload]);
      },
      onFatalError: (message) => this.reportError(message),
    });
    this.service = this.wrapService(base);
    this.providerSubscription = this.provider?.onChange(() => this.reconcile()) ?? null;
    this.attachVisibility();
  }

  private wrapService(base: IPhoneConnectService): IPhoneConnectService {
    return new Proxy(base, {
      get: (target, propKey) => {
        if (propKey === PHONE_CONNECT_VIDEO_ERROR_BRIDGE) return this.errorBridge;
        if (propKey === "onVideo") return this.videoEvent;
        if (propKey === "openStream") {
          return (subscriptionId?: string) => this.openStream(subscriptionId);
        }
        if (propKey === "closeStream") {
          return (subscriptionId?: string) => this.closeStream(subscriptionId);
        }
        return Reflect.get(target, propKey, target) as unknown;
      },
    });
  }

  private normalizeId(subscriptionId?: string): string {
    return subscriptionId ?? "";
  }

  openStream(subscriptionId?: string): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const key = this.normalizeId(subscriptionId);
    if (!this.subscriptions.has(key)) {
      this.subscriptions.add(key);
      this.reconcile();
    }
    return Promise.resolve();
  }

  closeStream(subscriptionId?: string): Promise<void> {
    const key = this.normalizeId(subscriptionId);
    if (!this.subscriptions.delete(key)) return Promise.resolve();
    if (this.subscriptions.size === 0) {
      this.stopVideo(true);
      this.httpSource.stop();
    }
    return Promise.resolve();
  }

  private reconcile(): void {
    if (this.disposed) return;
    if (this.subscriptions.size === 0) {
      this.stopVideo(true);
      this.httpSource.stop();
      return;
    }
    const channel = this.resolveChannel();
    if (channel) {
      this.httpSource.stop();
      if (this.video?.channel === channel) return;
      if (this.video) this.stopVideo(true);
      this.startVideo(channel);
      return;
    }
    if (this.video) this.stopVideo(true);
    this.httpSource.start();
  }

  private resolveChannel(): DataChannelTransport | null {
    const channel = this.provider?.getChannel() ?? null;
    if (!channel) return null;
    if (this.unusableChannels.has(channel)) return null;
    if (channel.readyState !== "open") return null;
    return channel;
  }

  private startVideo(channel: DataChannelTransport): void {
    const state: VideoTransportState = {
      channel,
      assembler: new AuStreamAssembler(),
      gate: new PhoneConnectVideoFrameGate(),
      disposables: [],
    };
    this.video = state;
    state.disposables.push(
      channel.onMessage((chunk) => {
        if (this.video !== state || this.disposed) return;
        state.assembler.push(chunk, (frame) => {
          if (this.video !== state || this.disposed) return;
          const accepted = state.gate.accept(frame);
          if (accepted) this.videoEmitter.fire([accepted.seq, accepted.keyframe, accepted.payload]);
        });
      }),
      channel.onClose(() => {
        if (this.video !== state) return;
        this.unusableChannels.add(channel);
        this.stopVideo(false);
        this.reconcile();
      }),
      channel.onError(() => {
        if (this.video !== state) return;
        this.unusableChannels.add(channel);
        this.closeQuietly(channel);
        this.stopVideo(false);
        this.reconcile();
      }),
    );
    let sent = false;
    try {
      if (channel.readyState === "open") {
        channel.send(encodePhoneConnectVideoControl({ op: "subscribe" }));
        sent = true;
      }
    } catch {
      sent = false;
    }
    if (sent) return;
    this.unusableChannels.add(channel);
    this.closeQuietly(channel);
    this.stopVideo(false);
    this.reconcile();
  }

  private closeQuietly(channel: DataChannelTransport): void {
    try {
      if (channel.readyState !== "closed") channel.close();
    } catch {
      // 通道已经关闭。
    }
  }

  private stopVideo(sendUnsubscribe: boolean): void {
    const state = this.video;
    if (!state) return;
    this.video = null;
    for (const disposable of state.disposables.splice(0)) {
      disposable.dispose();
    }
    state.assembler.reset();
    if (!sendUnsubscribe || this.unusableChannels.has(state.channel)) return;
    try {
      if (state.channel.readyState === "open") {
        state.channel.send(encodePhoneConnectVideoControl({ op: "unsubscribe" }));
      }
    } catch {
      this.unusableChannels.add(state.channel);
    }
  }

  private reportError(message: string): void {
    if (!this.disposed) this.errorEmitter.fire(message);
  }

  private attachVisibility(): void {
    const doc = readVisibilityDocument();
    if (!doc) return;
    this.visibilityDocument = doc;
    this.visibilityHandler = () => {
      if (doc.visibilityState === "hidden") this.suspend();
    };
    doc.addEventListener("visibilitychange", this.visibilityHandler);
  }

  private suspend(): void {
    if (this.disposed) return;
    this.subscriptions.clear();
    this.stopVideo(true);
    this.httpSource.stop();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.subscriptions.clear();
    this.stopVideo(true);
    this.httpSource.stop();
    this.providerSubscription?.dispose();
    if (this.visibilityDocument && this.visibilityHandler) {
      this.visibilityDocument.removeEventListener("visibilitychange", this.visibilityHandler);
    }
    this.visibilityDocument = null;
    this.visibilityHandler = null;
    this.videoEmitter.dispose();
    this.errorEmitter.dispose();
  }
}

export function createPhoneConnectVideoClient(
  base: IPhoneConnectService,
  options: PhoneConnectVideoClientOptions = {},
): PhoneConnectVideoClient {
  return new PhoneConnectVideoManager(base, options);
}
