/**
 * phone-connect 桌面 Host 的 stream watcher 控制器：订阅计数、断线退避重连、
 * 首帧顺序闸门（meta 到达前的视频积压有界队列）与 AU 帧装配。
 * 会话状态投影由 `phoneConnectService` 的 meta 回调负责。
 */
import type { PhoneConnectStreamInfo, PhoneConnectVideoChunk } from "@zcode/services";
import {
  AU_KIND_EVENT,
  AU_KIND_META,
  AU_KIND_VIDEO,
  AuStreamAssembler,
  createServiceLogger,
  parsePhoneConnectStreamEvent,
  type AuStreamFrame,
  type PhoneConnectStreamEvent,
} from "@zcode/services/node";
import type { PhoneConnectDaemonPorts, PhoneConnectStreamSocket } from "./phoneConnectPorts.js";

const logger = createServiceLogger("phone-connect");

/** meta 到达前的视频队列上限（帧数与 Annex-B 总字节），溢出丢最旧帧。 */
const STREAM_PENDING_MAX_FRAMES = 240;
const STREAM_PENDING_MAX_BYTES = 12 * 1024 * 1024;

export interface PhoneConnectStreamOptions {
  ports: PhoneConnectDaemonPorts;
  isDaemonRunning(): boolean;
  isDisposed(): boolean;
  /** meta 帧：null 表示空 meta（手机端断开/会话清空）。flushQueued 由控制器提供。 */
  onMeta(meta: PhoneConnectStreamInfo | null, flushQueued: () => void): void;
  onVideo(chunk: PhoneConnectVideoChunk): void;
  /** kind=4 事件帧：AI 指针与注入动作的实时广播，解析失败静默忽略。 */
  onStreamEvent(event: PhoneConnectStreamEvent): void;
  reconnectInitialMs: number;
  reconnectMaxMs: number;
}

export interface PhoneConnectStreamController {
  open(subscriptionId?: string): Promise<void>;
  close(subscriptionId?: string): Promise<void>;
  retry(): void;
  closeSocket(): Promise<void>;
  clearReconnect(): void;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  (timer as { unref?: () => void }).unref?.();
}

/** 解析 watcher meta 帧 payload；字段不完整或 JSON 损坏返回 null。 */
function parseStreamMeta(payload: Uint8Array): PhoneConnectStreamInfo | null {
  try {
    const raw = JSON.parse(new TextDecoder().decode(payload)) as {
      codec?: unknown;
      width?: unknown;
      height?: unknown;
    };
    if (
      typeof raw.codec !== "string" ||
      typeof raw.width !== "number" ||
      typeof raw.height !== "number" ||
      !Number.isFinite(raw.width) ||
      !Number.isFinite(raw.height)
    ) {
      return null;
    }
    return { codec: raw.codec, width: raw.width, height: raw.height };
  } catch {
    return null;
  }
}

export function createPhoneConnectStream(
  options: PhoneConnectStreamOptions,
): PhoneConnectStreamController {
  // 显式订阅标识按集合幂等登记；无标识调用保持匿名计数以兼容旧调用方。
  const subscriptions = new Set<string>();
  let anonymousSubscriptions = 0;
  const hasSubscribers = (): boolean => subscriptions.size > 0 || anonymousSubscriptions > 0;
  let streamSocket: PhoneConnectStreamSocket | null = null;
  let streamAssembler = new AuStreamAssembler();
  let openingStream = false;
  let streamReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let streamReconnectAttempt = 0;

  function clearStreamReconnectTimer(): void {
    if (streamReconnectTimer !== null) {
      clearTimeout(streamReconnectTimer);
      streamReconnectTimer = null;
    }
  }

  function clearReconnect(): void {
    clearStreamReconnectTimer();
  }

  function closeSocket(): Promise<void> {
    clearStreamReconnectTimer();
    streamReconnectAttempt = 0;
    const socket = streamSocket;
    streamSocket = null;
    socket?.destroy();
    streamAssembler.reset();
    return Promise.resolve();
  }

  function scheduleStreamReconnect(): void {
    if (
      options.isDisposed() ||
      !options.isDaemonRunning() ||
      !hasSubscribers() ||
      streamSocket !== null
    ) {
      return;
    }
    if (streamReconnectTimer !== null) return;
    const delay = Math.min(
      options.reconnectInitialMs * 2 ** streamReconnectAttempt,
      options.reconnectMaxMs,
    );
    streamReconnectAttempt += 1;
    const timer = setTimeout(
      () => {
        streamReconnectTimer = null;
        if (
          options.isDisposed() ||
          !options.isDaemonRunning() ||
          !hasSubscribers() ||
          streamSocket !== null
        ) {
          return;
        }
        void tryOpenStreamSocket();
      },
      Math.max(1, delay),
    );
    unrefTimer(timer);
    streamReconnectTimer = timer;
  }

  const openStreamSocket = async (): Promise<void> => {
    const port = await options.ports.readStreamPort();
    if (port === null) {
      throw new Error("stream 端点不存在（daemon 未就绪）");
    }
    if (options.isDisposed() || !options.isDaemonRunning() || !hasSubscribers()) return;
    const socket = await options.ports.openStreamSocket(port);
    if (
      options.isDisposed() ||
      !options.isDaemonRunning() ||
      !hasSubscribers() ||
      streamSocket !== null
    ) {
      // await 期间订阅归零、daemon 失联或已有活连接：不残留无人消费/重复的 socket。
      socket.destroy();
      return;
    }
    clearStreamReconnectTimer();
    streamReconnectAttempt = 0;
    streamAssembler = new AuStreamAssembler();
    streamSocket = socket;
    const assembler = streamAssembler;
    // 首帧顺序闸门：meta 到达前积压有界视频队列；任何 meta（尤其分辨率/编码变化）
    // 都必须等到该 meta 下的第一个关键帧才放行，绝不把旧 GOP 的残帧配新 meta 发出。
    let gateOpen = false;
    let sawMeta = false;
    let awaitingKeyframe = true;
    const queuedVideo: PhoneConnectVideoChunk[] = [];
    let queuedBytes = 0;
    const enqueueVideo = (chunk: PhoneConnectVideoChunk): void => {
      queuedVideo.push(chunk);
      queuedBytes += chunk[2].byteLength;
      while (
        queuedVideo.length > STREAM_PENDING_MAX_FRAMES ||
        queuedBytes > STREAM_PENDING_MAX_BYTES
      ) {
        const dropped = queuedVideo.shift();
        if (!dropped) break;
        queuedBytes -= dropped[2].byteLength;
      }
    };
    const flushQueuedVideo = (): void => {
      gateOpen = true;
      const pending = queuedVideo.splice(0);
      queuedBytes = 0;
      const keyIndex = pending.findIndex((chunk) => chunk[1]);
      if (keyIndex < 0) {
        awaitingKeyframe = true;
        return;
      }
      awaitingKeyframe = false;
      for (const chunk of pending.slice(keyIndex)) options.onVideo(chunk);
    };
    socket.on("data", (chunk) => {
      if (options.isDisposed() || streamSocket !== socket) return;
      assembler.push(chunk, (frame: AuStreamFrame) => {
        if (options.isDisposed() || streamSocket !== socket) return;
        if (frame.kind === AU_KIND_META) {
          const meta = parseStreamMeta(frame.payload);
          if (meta === null) return;
          const hasVideo = meta.codec !== "" && meta.width > 0 && meta.height > 0;
          if (!hasVideo) {
            queuedVideo.length = 0;
            queuedBytes = 0;
            gateOpen = false;
            sawMeta = true;
            awaitingKeyframe = true;
            options.onMeta(null, () => undefined);
            return;
          }
          // 同一连接上第二次 meta 代表参数/编码代次切换：此前排队的帧属于旧参数。
          if (sawMeta) {
            queuedVideo.length = 0;
            queuedBytes = 0;
            gateOpen = false;
            awaitingKeyframe = true;
          }
          sawMeta = true;
          options.onMeta(meta, flushQueuedVideo);
          return;
        }
        if (frame.kind === AU_KIND_VIDEO) {
          // tuple payload：Uint8Array 必须是数组元素才走零拷贝序列化（见契约注释）。
          const video: PhoneConnectVideoChunk = [
            frame.seq,
            (frame.flags & 0b1) !== 0,
            frame.payload,
          ];
          if (!gateOpen) {
            enqueueVideo(video);
          } else if (awaitingKeyframe) {
            if (video[1]) {
              awaitingKeyframe = false;
              options.onVideo(video);
            }
          } else {
            options.onVideo(video);
          }
          return;
        }
        if (frame.kind === AU_KIND_EVENT) {
          // 事件不参与 meta 闸门与积压队列：瞬时广播，损坏帧忽略。
          const event = parsePhoneConnectStreamEvent(frame.payload);
          if (event !== null) options.onStreamEvent(event);
        }
      });
    });
    socket.on("close", () => {
      if (streamSocket !== socket) return;
      streamSocket = null;
      streamAssembler.reset();
      if (options.isDaemonRunning() && hasSubscribers()) scheduleStreamReconnect();
    });
    socket.on("error", (cause) => {
      logger.warn("stream watcher 连接错误", { message: cause.message });
    });
  };

  /**
   * 订阅意愿驱动的 socket 建立：幂等、防并发，失败不抛——面板先开、daemon 后起
   * 是连接优先面板的标准时序，此时 stream 端点还不存在；订阅计数保留，
   * daemon 就绪后的每次状态刷新（refreshFromDaemon）都会重试补连。
   */
  const tryOpenStreamSocket = (): Promise<void> => {
    if (
      options.isDisposed() ||
      !hasSubscribers() ||
      streamSocket !== null ||
      openingStream ||
      !options.isDaemonRunning()
    ) {
      return Promise.resolve();
    }
    openingStream = true;
    return openStreamSocket()
      .catch((cause: unknown) => {
        logger.warn("stream watcher 暂不可连（待 daemon 就绪后补连）", {
          message: cause instanceof Error ? cause.message : String(cause),
        });
        scheduleStreamReconnect();
      })
      .finally(() => {
        openingStream = false;
      });
  };

  return {
    async open(subscriptionId?: string) {
      const hadSubscribers = hasSubscribers();
      if (subscriptionId === undefined) {
        anonymousSubscriptions += 1;
      } else if (subscriptions.has(subscriptionId)) {
        // 同一预览重复登记幂等：不能把一次可见误算成两份订阅。
        await tryOpenStreamSocket();
        return;
      } else {
        subscriptions.add(subscriptionId);
      }
      if (!hadSubscribers) streamReconnectAttempt = 0;
      // 失败不抛也不回滚订阅：订阅意愿已表达，daemon 就绪后由状态刷新补连。
      await tryOpenStreamSocket();
    },
    async close(subscriptionId?: string) {
      if (subscriptionId === undefined) {
        anonymousSubscriptions = Math.max(0, anonymousSubscriptions - 1);
      } else if (!subscriptions.delete(subscriptionId)) {
        return;
      }
      if (!hasSubscribers()) await closeSocket();
    },
    retry() {
      void tryOpenStreamSocket();
    },
    closeSocket,
    clearReconnect,
  };
}
