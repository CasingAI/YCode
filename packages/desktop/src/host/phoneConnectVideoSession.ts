/**
 * 手机互联视频会话：HTTP 拉流与 WebRTC 视频专用数据通道共用的唯一实现。
 *
 * 每条观看连接对应一个会话：会话向手机互联服务登记独立订阅、按状态投影发送
 * 流信息帧、执行关键帧闸门与有界背压，并在结束时释放订阅。帧格式与验收见
 * docs/specs/phone-connect-video-channel.md。
 */
import { randomUUID } from "node:crypto";
import { encodePhoneConnectVideoFrame, encodePhoneConnectVideoMeta } from "@zcode/shared";

/** 主动请求关键帧的最小间隔，避免参数变化/背压抖动引发请求风暴。 */
const REQUEST_IDR_MIN_INTERVAL_MS = 250;

/** 流信息（结构最小集）：手机是 h264/hevc，浏览器固定 mjpeg。 */
export interface VideoStreamInfo {
  codec: string;
  width: number;
  height: number;
}

/** 流状态投影（结构最小集）：PhoneConnectStatus 与浏览器目标投影都满足。 */
export interface VideoStreamStatus {
  streaming: boolean;
  stream?: VideoStreamInfo | null;
}

export interface PhoneConnectVideoLogger {
  info(message: string, details?: Record<string, unknown>): void;
  warn(message: string, details?: Record<string, unknown>): void;
}

/** 会话只需要流源服务中与画面流相关的部分（便于测试注入替身与跨流复用）。 */
export interface PhoneConnectVideoService {
  getStatus(): Promise<VideoStreamStatus>;
  openStream(subscriptionId?: string): Promise<void>;
  closeStream(subscriptionId?: string): Promise<void>;
  requestIdr(): Promise<void>;
  readonly onVideo: (listener: (chunk: [number, boolean, Uint8Array]) => void) => {
    dispose(): void;
  };
  readonly onDidChangeStatus: (listener: (status: VideoStreamStatus) => void) => {
    dispose(): void;
  };
}

/**
 * 视频会话的字节流接收端。
 *
 * `write` 必须原子发送完整一帧；返回 false 表示这一帧已完整写入但到达高水位，
 * 后续帧必须丢弃并等待 `onWritable`。不可写时调用方不会调用 write。
 */
export interface PhoneConnectVideoSink {
  readonly writable: boolean;
  write(frame: Uint8Array): boolean;
  onWritable(listener: () => void): { dispose(): void };
  dispose(): void;
}

export interface PhoneConnectVideoSessionOptions {
  service: PhoneConnectVideoService;
  sink: PhoneConnectVideoSink;
  logger: PhoneConnectVideoLogger;
  /** 传输类型，仅用于日志摘要。 */
  transport: "http" | "webrtc";
  /** 显式订阅标识；缺省自动生成，释放时按同一标识关闭。 */
  subscriptionId?: string;
  /** 写入失败（背压溢出/传输关闭）时回调，由传输 owner 回收连接。 */
  onFailure?: (error: Error) => void;
}

export interface PhoneConnectVideoSession {
  start(): void;
  /** 幂等关闭：摘除监听、释放手机订阅，不关闭底层传输。 */
  close(): void;
  readonly closed: boolean;
}

function normalizeMeta(status: VideoStreamStatus): VideoStreamInfo | null {
  const stream = status.streaming ? status.stream : undefined;
  if (!stream) return null;
  if (stream.codec === "" || stream.width <= 0 || stream.height <= 0) return null;
  return { codec: stream.codec, width: stream.width, height: stream.height };
}

function metaKey(meta: VideoStreamInfo): string {
  return `${meta.codec}:${meta.width}x${meta.height}`;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  (timer as { unref?: () => void }).unref?.();
}

export function createPhoneConnectVideoSession(
  options: PhoneConnectVideoSessionOptions,
): PhoneConnectVideoSession {
  const { service, sink, logger, transport } = options;
  const subscriptionId = options.subscriptionId ?? `video-${transport}-${randomUUID()}`;
  let closed = false;
  let started = false;
  let currentMeta: VideoStreamInfo | null = null;
  let sentMetaKey: string | null = null;
  let awaitingKeyframe = true;
  let backpressured = false;
  let lastIdrRequestAt = 0;
  let idrTimer: ReturnType<typeof setTimeout> | null = null;
  const disposables: Array<{ dispose(): void }> = [];

  const clearIdrTimer = (): void => {
    if (idrTimer !== null) {
      clearTimeout(idrTimer);
      idrTimer = null;
    }
  };

  const requestIdrThrottled = (): void => {
    if (closed) return;
    const now = Date.now();
    const elapsed = now - lastIdrRequestAt;
    if (elapsed >= REQUEST_IDR_MIN_INTERVAL_MS) {
      lastIdrRequestAt = now;
      try {
        void service.requestIdr().catch(() => undefined);
      } catch {
        // 请求关键帧是重同步兜底，失败不抛错也不阻塞会话。
      }
      return;
    }
    if (idrTimer !== null) return;
    const timer = setTimeout(() => {
      idrTimer = null;
      if (closed) return;
      lastIdrRequestAt = Date.now();
      try {
        void service.requestIdr().catch(() => undefined);
      } catch {
        // 同上。
      }
    }, REQUEST_IDR_MIN_INTERVAL_MS - elapsed);
    unrefTimer(timer);
    idrTimer = timer;
  };

  const fail = (error: Error): void => {
    if (closed) return;
    logger.warn("phone connect video session write failed", {
      transport,
      errorName: error.name,
    });
    close();
    options.onFailure?.(error);
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    clearIdrTimer();
    for (const disposable of disposables.splice(0)) {
      disposable.dispose();
    }
    try {
      void service.closeStream(subscriptionId).catch((error: unknown) => {
        logger.warn("phone connect video session subscription release failed", {
          transport,
          errorName: error instanceof Error ? error.name : typeof error,
        });
      });
    } catch (error) {
      logger.warn("phone connect video session subscription release failed", {
        transport,
        errorName: error instanceof Error ? error.name : typeof error,
      });
    }
  };

  const enterBackpressure = (): void => {
    if (closed) return;
    backpressured = true;
    // 缓冲回落前的帧一律丢弃：恢复后只从新关键帧开始，绝不续发旧 GOP 残帧。
    awaitingKeyframe = true;
  };

  const safeWrite = (frame: Uint8Array): boolean => {
    try {
      const ok = sink.write(frame);
      if (!ok) enterBackpressure();
      return ok;
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
      return false;
    }
  };

  /** 确保当前流信息已作为一帧发出；流信息变化时调用方已把 sentMetaKey 置空。 */
  const flushPendingMeta = (): boolean => {
    if (closed || currentMeta === null) return false;
    const key = metaKey(currentMeta);
    if (sentMetaKey === key) return true;
    if (!sink.writable) {
      enterBackpressure();
      return false;
    }
    const encoded = encodePhoneConnectVideoMeta(currentMeta);
    sentMetaKey = key;
    const stillWritable = safeWrite(encoded);
    if (closed) return false;
    return stillWritable && !backpressured;
  };

  const applyStatus = (status: VideoStreamStatus): void => {
    if (closed) return;
    const next = normalizeMeta(status);
    const previousKey = currentMeta ? metaKey(currentMeta) : null;
    const nextKey = next ? metaKey(next) : null;
    if (previousKey === nextKey) return;
    currentMeta = next;
    sentMetaKey = null;
    awaitingKeyframe = true;
    if (next === null) return;
    // 先尝试发流信息并请求关键帧；发不出去（背压中）等 onWritable 再补。
    if (!backpressured) {
      flushPendingMeta();
    }
    requestIdrThrottled();
  };

  const handleVideo = (chunk: [number, boolean, Uint8Array]): void => {
    if (closed || currentMeta === null) return;
    const [seq, keyframe, data] = chunk;
    if (backpressured || !sink.writable) {
      enterBackpressure();
      return;
    }
    if (awaitingKeyframe && !keyframe) return;
    if (!flushPendingMeta()) return;
    if (awaitingKeyframe && !keyframe) return;
    const encoded = encodePhoneConnectVideoFrame(seq, keyframe, data);
    const stillWritable = safeWrite(encoded);
    if (closed) return;
    if (keyframe && stillWritable) {
      awaitingKeyframe = false;
    }
  };

  const handleWritable = (): void => {
    if (closed || !backpressured || !sink.writable) return;
    backpressured = false;
    awaitingKeyframe = true;
    if (currentMeta !== null) {
      flushPendingMeta();
    }
    requestIdrThrottled();
  };

  return {
    start() {
      if (started || closed) return;
      started = true;
      disposables.push(service.onVideo(handleVideo));
      disposables.push(service.onDidChangeStatus(applyStatus));
      disposables.push(sink.onWritable(handleWritable));
      logger.info("phone connect video session opened", { transport });
      try {
        void service
          .getStatus()
          .then((status) => {
            if (!closed) applyStatus(status);
          })
          .catch((error: unknown) => {
            logger.warn("phone connect video session status read failed", {
              transport,
              errorName: error instanceof Error ? error.name : typeof error,
            });
          });
      } catch {
        // getStatus 同步抛错不阻塞会话，后续状态事件仍可建立流信息。
      }
      try {
        void service.openStream(subscriptionId).catch((error: unknown) => {
          logger.warn("phone connect video session subscribe failed", {
            transport,
            errorName: error instanceof Error ? error.name : typeof error,
          });
        });
      } catch (error) {
        logger.warn("phone connect video session subscribe failed", {
          transport,
          errorName: error instanceof Error ? error.name : typeof error,
        });
      }
      requestIdrThrottled();
    },
    close,
    get closed() {
      return closed;
    },
  };
}
