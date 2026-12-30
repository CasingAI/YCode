/**
 * 浏览器端手机互联视频通道的公共传输契约与关键帧闸门。
 */
import { Emitter, type DataChannelTransport, type IDisposable } from "@zcode/rpc";
import {
  AU_KIND_META,
  AU_KIND_VIDEO,
  parsePhoneConnectVideoMeta,
  type AuStreamFrame,
} from "@zcode/shared";

export interface PhoneConnectVideoTransportProvider {
  /** 仅返回当前已打开、可写的视频数据通道；不可用时返回 null。 */
  getChannel(): DataChannelTransport | null;
  onChange(listener: () => void): IDisposable;
}

/**
 * WebRTC 视频数据通道的可用性持有者。
 *
 * 通道失败或关闭时由连接选择器清空通道；视频通道失败不得影响 RPC 主通道。
 */
export class PhoneConnectVideoChannelProvider implements PhoneConnectVideoTransportProvider {
  private channel: DataChannelTransport | null = null;
  private enabled = false;
  private disposed = false;
  private readonly emitter = new Emitter<void>();

  getChannel(): DataChannelTransport | null {
    if (this.disposed || !this.enabled || !this.channel) return null;
    return this.channel.readyState === "open" ? this.channel : null;
  }

  onChange(listener: () => void): IDisposable {
    return this.emitter.event(listener);
  }

  setChannel(channel: DataChannelTransport | null): void {
    if (this.disposed || this.channel === channel) return;
    this.channel = channel;
    this.emitter.fire();
  }

  setEnabled(enabled: boolean): void {
    if (this.disposed || this.enabled === enabled) return;
    this.enabled = enabled;
    this.emitter.fire();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.channel = null;
    this.emitter.dispose();
  }
}

export type PhoneConnectVideoFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface PhoneConnectVideoFrame {
  readonly seq: number;
  readonly keyframe: boolean;
  readonly payload: Uint8Array;
}

/** 丢弃连接/参数变化后的首个关键帧之前的所有画面帧。 */
export class PhoneConnectVideoFrameGate {
  private awaitingKeyframe = true;

  reset(): void {
    this.awaitingKeyframe = true;
  }

  accept(frame: AuStreamFrame): PhoneConnectVideoFrame | null {
    if (frame.kind === AU_KIND_META) {
      if (parsePhoneConnectVideoMeta(frame.payload)) this.awaitingKeyframe = true;
      return null;
    }
    if (frame.kind !== AU_KIND_VIDEO) return null;
    const keyframe = (frame.flags & 0b1) === 1;
    if (this.awaitingKeyframe) {
      if (!keyframe) return null;
      this.awaitingKeyframe = false;
    }
    return { seq: frame.seq, keyframe, payload: frame.payload };
  }
}

export interface VisibilityDocument {
  readonly visibilityState?: string;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export function readVisibilityDocument(): VisibilityDocument | null {
  const doc = (globalThis as { document?: VisibilityDocument }).document;
  if (!doc || typeof doc.addEventListener !== "function") return null;
  return doc;
}
