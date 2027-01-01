/**
 * 浏览器端画面视频通道选择（手机互联与浏览器画面预览共用）。
 *
 * 远端连接上的画面不经过控制/业务 RPC：有可用的 WebRTC 视频专用数据通道时
 * 优先走该通道，否则走独立 HTTP 拉流。通道切换、断流重连、页面隐藏与连接
 * 换代都必须清理旧传输，规则见 docs/specs/phone-connect-video-channel.md 与
 * docs/specs/browser-use-preview-stream.md。
 *
 * 两个流入口按「流入口径」参数化：拉流地址（浏览器按目标标签带 ?tab=）、
 * 错误桥符号、订阅控制帧（浏览器可携带目标标签）。手机实例不设目标；
 * 浏览器实例经 setVideoTarget 切换观看标签，切换即换流。
 */
import { Emitter, type DataChannelTransport, type Event, type IDisposable } from "@zcode/rpc";
import type { IPhoneConnectService, PhoneConnectVideoChunk } from "@zcode/services";
import {
  AuStreamAssembler,
  BROWSER_PREVIEW_ERROR_BRIDGE,
  BROWSER_PREVIEW_STREAM_PATH,
  PHONE_CONNECT_VIDEO_ERROR_BRIDGE,
  PHONE_CONNECT_VIDEO_META_BRIDGE,
  PHONE_CONNECT_VIDEO_STREAM_PATH,
  encodePhoneConnectVideoControl,
  type PhoneConnectVideoErrorBridge,
  type PhoneConnectVideoMetaBridge,
} from "@zcode/shared";
import { PhoneConnectVideoHttpSource } from "./phoneConnectVideoHttpSource.js";
import {
  PhoneConnectVideoFrameGate,
  readVisibilityDocument,
  type PhoneConnectVideoFetch,
  type PhoneConnectVideoStreamMeta,
  type PhoneConnectVideoTransportProvider,
  type VisibilityDocument,
} from "./phoneConnectVideoTransport.js";

export type {
  PhoneConnectVideoFetch,
  PhoneConnectVideoStreamMeta,
  PhoneConnectVideoTransportProvider,
} from "./phoneConnectVideoTransport.js";

const DEFAULT_HTTP_RETRY_DELAYS_MS = [0, 1_000, 2_000, 5_000, 10_000] as const;

export interface PhoneConnectVideoClientOptions {
  /** WebRTC 视频通道提供者；HTTP-only 场景不传或为 null。 */
  channelProvider?: PhoneConnectVideoTransportProvider | null;
  /**
   * 独立 HTTP 拉流入口；函数形式按当前目标标签解析（浏览器 ?tab=）。
   * 默认使用手机互联同源路径。
   */
  streamUrl?: string | ((target: string | null) => string);
  /** 服务投影上的错误桥符号；浏览器画面实例使用 BROWSER_PREVIEW_ERROR_BRIDGE。 */
  errorBridgeSymbol?: symbol;
  /** 构造订阅控制帧；缺省 = 跟随模式（无目标标签）。 */
  encodeSubscribe?: (target: string | null) => Uint8Array;
  /** HTTP 致命错误文案里的流名称；手机实例缺省"手机画面流"，浏览器实例传"浏览器画面流"。 */
  streamLabel?: string;
  /** 测试或宿主可注入 fetch；默认使用全局 fetch。 */
  fetch?: PhoneConnectVideoFetch;
  /** HTTP 断流重连的有界退避阶梯。 */
  retryDelaysMs?: readonly number[];
  setTimeout?: (handler: () => void, timeoutMs: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface PhoneConnectVideoClient<TService extends object = IPhoneConnectService> {
  /** 包装后的服务：状态/控制走原 RPC，画面走本地视频通道。 */
  readonly service: TService;
  dispose(): void;
}

interface VideoTransportState {
  readonly channel: DataChannelTransport;
  /** 启动该传输时的目标标签；目标变化必须换流。 */
  readonly target: string | null;
  readonly assembler: AuStreamAssembler;
  readonly gate: PhoneConnectVideoFrameGate;
  readonly disposables: IDisposable[];
}

class PhoneConnectVideoManager<
  TService extends object,
> implements PhoneConnectVideoClient<TService> {
  readonly service: TService;
  private readonly videoEmitter = new Emitter<PhoneConnectVideoChunk>();
  private readonly videoEvent: Event<PhoneConnectVideoChunk> = this.videoEmitter.event;
  /** 流内 meta 帧投影；远端手机互联与浏览器预览据此配置解码与画布尺寸。 */
  private readonly metaEmitter = new Emitter<PhoneConnectVideoStreamMeta>();
  private readonly metaEvent: Event<PhoneConnectVideoStreamMeta> = this.metaEmitter.event;
  private readonly errorEmitter = new Emitter<string>();
  private readonly errorBridge: PhoneConnectVideoErrorBridge;
  private readonly metaBridge: PhoneConnectVideoMetaBridge;
  private readonly errorBridgeSymbol: symbol;
  private readonly encodeSubscribe: (target: string | null) => Uint8Array;
  private readonly streamLabel: string;
  private readonly provider: PhoneConnectVideoTransportProvider | null;
  private readonly providerSubscription: IDisposable | null;
  private readonly streamUrlOption: string | ((target: string | null) => string);
  private readonly fetchFn: PhoneConnectVideoFetch | null;
  private readonly retryDelaysMs: readonly number[];
  private readonly schedule: (
    handler: () => void,
    timeoutMs: number,
  ) => ReturnType<typeof setTimeout>;
  private readonly cancel: (handle: ReturnType<typeof setTimeout>) => void;
  private httpSource: PhoneConnectVideoHttpSource | null = null;
  /** 当前 httpSource 建立时的目标；不一致即重建（URL 随目标变化）。 */
  private httpSourceTarget: string | null | undefined;
  /** 当前观看目标；null = 跟随（手机恒为 null，浏览器缺省跟随最近被操作标签）。 */
  private videoTarget: string | null = null;
  private readonly subscriptions = new Set<string>();
  private readonly unusableChannels = new WeakSet<object>();
  private video: VideoTransportState | null = null;
  private disposed = false;
  private visibilityDocument: VisibilityDocument | null = null;
  private visibilityHandler: (() => void) | null = null;

  constructor(base: TService, options: PhoneConnectVideoClientOptions = {}) {
    this.provider = options.channelProvider ?? null;
    this.errorBridgeSymbol = options.errorBridgeSymbol ?? PHONE_CONNECT_VIDEO_ERROR_BRIDGE;
    this.encodeSubscribe =
      options.encodeSubscribe ??
      ((target) =>
        encodePhoneConnectVideoControl({ op: "subscribe", ...(target ? { target } : {}) }));
    this.streamLabel = options.streamLabel ?? "手机画面流";
    this.streamUrlOption = options.streamUrl ?? PHONE_CONNECT_VIDEO_STREAM_PATH;
    this.fetchFn =
      options.fetch ??
      (typeof globalThis.fetch === "function"
        ? (input, init) => globalThis.fetch(input, init)
        : null);
    this.retryDelaysMs =
      options.retryDelaysMs && options.retryDelaysMs.length > 0
        ? options.retryDelaysMs
        : DEFAULT_HTTP_RETRY_DELAYS_MS;
    this.schedule =
      options.setTimeout ??
      ((handler, timeoutMs) => setTimeout(handler, timeoutMs) as ReturnType<typeof setTimeout>);
    this.cancel = options.clearTimeout ?? ((handle) => clearTimeout(handle));
    this.errorBridge = {
      subscribe: (listener) => this.errorEmitter.event(listener),
    };
    this.metaBridge = {
      subscribe: (listener) => this.metaEmitter.event(listener),
    };
    this.service = this.wrapService(base);
    this.providerSubscription = this.provider?.onChange(() => this.reconcile()) ?? null;
    this.attachVisibility();
  }

  private resolveStreamUrl(): string {
    return typeof this.streamUrlOption === "function"
      ? this.streamUrlOption(this.videoTarget)
      : this.streamUrlOption;
  }

  /** 拉流来源按当前目标持有：目标变了就地重建（URL 随之变化），同目标复用。 */
  private get httpSourceForTarget(): PhoneConnectVideoHttpSource {
    if (this.httpSource && this.httpSourceTarget === this.videoTarget) return this.httpSource;
    this.httpSource?.stop();
    this.httpSource = new PhoneConnectVideoHttpSource({
      fetchFn: this.fetchFn,
      streamUrl: this.resolveStreamUrl(),
      streamLabel: this.streamLabel,
      retryDelaysMs: this.retryDelaysMs,
      schedule: this.schedule,
      cancel: this.cancel,
      isActive: () => !this.disposed && this.subscriptions.size > 0,
      onFrame: (frame) => {
        this.videoEmitter.fire([frame.seq, frame.keyframe, frame.payload]);
      },
      onMeta: (meta) => this.metaEmitter.fire(meta),
      onFatalError: (message) => this.reportError(message),
    });
    this.httpSourceTarget = this.videoTarget;
    return this.httpSource;
  }

  private wrapService(base: TService): TService {
    const overrides: Record<string, unknown> = {
      onVideo: this.videoEvent,
      onStreamMeta: this.metaEvent,
      openStream: (subscriptionId?: string) => this.openStream(subscriptionId),
      closeStream: (subscriptionId?: string) => this.closeStream(subscriptionId),
      setVideoTarget: (target: string | null) => this.setVideoTarget(target),
    };
    return new Proxy(base, {
      get: (target, propKey) => {
        if (propKey === this.errorBridgeSymbol) return this.errorBridge;
        if (propKey === PHONE_CONNECT_VIDEO_META_BRIDGE) return this.metaBridge;
        if (typeof propKey === "string") {
          const override = overrides[propKey];
          if (override !== undefined) return override;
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
      this.httpSourceForTarget.stop();
    }
    return Promise.resolve();
  }

  /**
   * 切换观看目标（浏览器画面实例专用；手机实例无人调用）。
   * 有订阅时立即按新目标换流；无订阅则等下次 openStream 自然生效。
   */
  setVideoTarget(target: string | null): void {
    if (this.disposed || this.videoTarget === target) return;
    this.videoTarget = target;
    if (this.subscriptions.size > 0) this.reconcile();
  }

  private reconcile(): void {
    if (this.disposed) return;
    if (this.subscriptions.size === 0) {
      this.stopVideo(true);
      this.httpSourceForTarget.stop();
      return;
    }
    const channel = this.resolveChannel();
    if (channel) {
      this.httpSourceForTarget.stop();
      // 同通道且同目标才复用；目标变了必须换流重发订阅控制帧。
      if (this.video && this.video.channel === channel && this.video.target === this.videoTarget) {
        return;
      }
      if (this.video) this.stopVideo(true);
      this.startVideo(channel);
      return;
    }
    if (this.video) this.stopVideo(true);
    this.httpSourceForTarget.start();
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
      target: this.videoTarget,
      assembler: new AuStreamAssembler(),
      gate: new PhoneConnectVideoFrameGate((meta) => this.metaEmitter.fire(meta)),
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
        channel.send(this.encodeSubscribe(this.videoTarget));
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
    this.httpSourceForTarget.stop();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.subscriptions.clear();
    this.stopVideo(true);
    this.httpSource?.stop();
    this.providerSubscription?.dispose();
    if (this.visibilityDocument && this.visibilityHandler) {
      this.visibilityDocument.removeEventListener("visibilitychange", this.visibilityHandler);
    }
    this.visibilityDocument = null;
    this.visibilityHandler = null;
    this.videoEmitter.dispose();
    this.metaEmitter.dispose();
    this.errorEmitter.dispose();
  }
}

export function createPhoneConnectVideoClient<TService extends object = IPhoneConnectService>(
  base: TService,
  options: PhoneConnectVideoClientOptions = {},
): PhoneConnectVideoClient<TService> {
  return new PhoneConnectVideoManager(base, options);
}

/**
 * 浏览器画面预览实例：错误桥用预览符号；拉流地址按目标带 ?tab=（缺省跟随）；
 * 订阅控制帧携带当前目标（缺省 = 跟随最近被 AI 操作的标签）。
 */
export function createBrowserPreviewVideoClient<TService extends object>(
  base: TService,
  options: PhoneConnectVideoClientOptions = {},
): PhoneConnectVideoClient<TService> {
  return new PhoneConnectVideoManager(base, {
    streamUrl: (target) =>
      target
        ? `${BROWSER_PREVIEW_STREAM_PATH}?tab=${encodeURIComponent(target)}`
        : BROWSER_PREVIEW_STREAM_PATH,
    errorBridgeSymbol: BROWSER_PREVIEW_ERROR_BRIDGE,
    streamLabel: "浏览器画面流",
    ...options,
  });
}
