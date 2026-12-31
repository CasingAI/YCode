/**
 * 手机互联 WebRTC 视频专用数据通道的桌面端处理器。
 *
 * 通道上双向使用同一帧信封：浏览器发送控制帧（subscribe/unsubscribe），
 * 桌面端发送流信息与画面帧。订阅生命周期仍由视频会话统一执行，通道关闭、
 * peer 回收或远控停止都会释放订阅；规则见 docs/specs/phone-connect-video-channel.md。
 */
import type { DataChannelTransport } from "@zcode/rpc";
import { AU_KIND_CONTROL, AuStreamAssembler, parsePhoneConnectVideoControl } from "@zcode/shared";
import {
  createPhoneConnectVideoSession,
  type PhoneConnectVideoLogger,
  type PhoneConnectVideoService,
  type PhoneConnectVideoSession,
  type PhoneConnectVideoSink,
} from "./phoneConnectVideoSession.js";

/** 视频通道单条 DataChannel 消息的保守分片大小。 */
export const VIDEO_CHANNEL_CHUNK_BYTES = 16 * 1024;
/** 达到高水位后丢帧等待回落，回落到低水位再请求关键帧。 */
export const VIDEO_CHANNEL_HIGH_WATER_BYTES = 256 * 1024;
export const VIDEO_CHANNEL_LOW_WATER_BYTES = 64 * 1024;

export interface PhoneConnectVideoChannelDeps {
  /** Host 持有的 Web 压缩视频源；未就绪返回 null。 */
  getService(): PhoneConnectVideoService | null;
  logger: PhoneConnectVideoLogger;
}

export interface PhoneConnectVideoChannelAttachment {
  close(): void;
}

/** 视频数据通道附着物：手机与浏览器预览通道共用同一形状。 */
export type VideoChannelAttachment = PhoneConnectVideoChannelAttachment;

function readBufferedAmount(channel: DataChannelTransport): number {
  const value = channel.bufferedAmount;
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** 把 DataChannel 适配成视频会话 sink；手机与浏览器预览通道共用。 */
export function createDataChannelSink(channel: DataChannelTransport): PhoneConnectVideoSink {
  let disposed = false;
  let blocked = false;
  const writableListeners = new Set<() => void>();

  channel.bufferedAmountLowThreshold = VIDEO_CHANNEL_LOW_WATER_BYTES;
  const lowSubscription = channel.onBufferedAmountLow(() => {
    if (disposed || !blocked) return;
    blocked = false;
    for (const listener of Array.from(writableListeners)) listener();
  });

  const isWritable = (): boolean => !disposed && !blocked && channel.readyState === "open";

  return {
    get writable() {
      return isWritable();
    },
    write(frame: Uint8Array): boolean {
      if (!isWritable()) return false;
      // 一帧拆成多条固定大小消息；中途 send 抛错由上层 fail 关闭通道，不会续发残帧。
      for (let offset = 0; offset < frame.byteLength; offset += VIDEO_CHANNEL_CHUNK_BYTES) {
        const end = Math.min(offset + VIDEO_CHANNEL_CHUNK_BYTES, frame.byteLength);
        const chunk = new Uint8Array(end - offset);
        chunk.set(frame.subarray(offset, end));
        channel.send(chunk);
      }
      if (readBufferedAmount(channel) >= VIDEO_CHANNEL_HIGH_WATER_BYTES) {
        blocked = true;
        return false;
      }
      return true;
    },
    onWritable(listener: () => void) {
      writableListeners.add(listener);
      return {
        dispose: () => {
          writableListeners.delete(listener);
        },
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      lowSubscription.dispose();
      writableListeners.clear();
    },
  };
}

export function attachPhoneConnectVideoChannel(
  channel: DataChannelTransport,
  deps: PhoneConnectVideoChannelDeps,
): PhoneConnectVideoChannelAttachment {
  const assembler = new AuStreamAssembler();
  const subscriptions: Array<{ dispose(): void }> = [];
  let closed = false;
  let session: PhoneConnectVideoSession | null = null;
  let sink: PhoneConnectVideoSink | null = null;

  const closeSession = (): void => {
    const activeSession = session;
    session = null;
    activeSession?.close();
    const activeSink = sink;
    sink = null;
    activeSink?.dispose();
  };

  const closeChannel = (): void => {
    if (closed) return;
    closed = true;
    closeSession();
    for (const subscription of subscriptions.splice(0)) {
      subscription.dispose();
    }
    assembler.reset();
    try {
      if (channel.readyState !== "closed") channel.close();
    } catch {
      // 已经关闭。
    }
  };

  const handleSubscribe = (): void => {
    if (closed || session) return;
    const service = deps.getService();
    if (!service) {
      deps.logger.warn("phone connect video channel subscribed without service", {
        transport: "webrtc",
      });
      closeChannel();
      return;
    }
    const activeSink = createDataChannelSink(channel);
    sink = activeSink;
    const activeSession = createPhoneConnectVideoSession({
      service,
      sink: activeSink,
      logger: deps.logger,
      transport: "webrtc",
      onFailure: () => closeChannel(),
    });
    session = activeSession;
    activeSession.start();
  };

  subscriptions.push(
    channel.onMessage((data) => {
      if (closed) return;
      assembler.push(data, (frame) => {
        if (closed || frame.kind !== AU_KIND_CONTROL) return;
        const control = parsePhoneConnectVideoControl(frame.payload);
        if (!control) {
          deps.logger.warn("phone connect video channel invalid control frame", {
            transport: "webrtc",
          });
          return;
        }
        if (control.op === "subscribe") {
          handleSubscribe();
        } else {
          closeSession();
        }
      });
    }),
  );
  subscriptions.push(channel.onClose(() => closeChannel()));
  subscriptions.push(channel.onError(() => closeChannel()));

  return {
    close: closeChannel,
  };
}
