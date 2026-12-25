/**
 * phone-connect 桌面 Host 的 stream watcher 控制器：订阅计数、断线退避重连、
 * 首帧顺序闸门（meta 到达前的视频积压有界队列）与 AU 帧装配。
 * 会话状态投影由 `phoneConnectService` 的 meta 回调负责。
 */
import type { PhoneConnectStreamInfo, PhoneConnectVideoChunk } from "@zcode/services";
import {
  AU_KIND_META,
  AU_KIND_VIDEO,
  AuStreamAssembler,
  createServiceLogger,
  type AuStreamFrame,
} from "@zcode/services/node";
import type {
  PhoneConnectDaemonPorts,
  PhoneConnectStreamSocket,
} from "./phoneConnectPorts.js";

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
  reconnectInitialMs: number;
  reconnectMaxMs: number;
}

export interface PhoneConnectStreamController {
  open(): Promise<void>;
  close(): Promise<void>;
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
  let streamRefCount = 0;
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
      streamRefCount === 0 ||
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
          streamRefCount === 0 ||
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
    if (options.isDisposed() || !options.isDaemonRunning() || streamRefCount === 0) return;
    const socket = await options.ports.openStreamSocket(port);
    if (
      options.isDisposed() ||
      !options.isDaemonRunning() ||
      streamRefCount === 0 ||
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
    // 首帧顺序闸门：meta 到达前积压有界视频队列，meta 同步 publish 后再按序放行。
    let gateOpen = false;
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
      for (const chunk of pending) options.onVideo(chunk);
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
            options.onMeta(null, () => undefined);
            return;
          }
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
          if (gateOpen) options.onVideo(video);
          else enqueueVideo(video);
        }
      });
    });
    socket.on("close", () => {
      if (streamSocket !== socket) return;
      streamSocket = null;
      streamAssembler.reset();
      if (options.isDaemonRunning() && streamRefCount > 0) scheduleStreamReconnect();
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
      streamRefCount === 0 ||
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
    async open() {
      if (streamRefCount === 0) streamReconnectAttempt = 0;
      streamRefCount += 1;
      // 失败不抛也不回滚计数：订阅意愿已表达，daemon 就绪后由状态刷新补连。
      await tryOpenStreamSocket();
    },
    async close() {
      streamRefCount = Math.max(0, streamRefCount - 1);
      if (streamRefCount === 0) await closeSocket();
    },
    retry() {
      void tryOpenStreamSocket();
    },
    closeSocket,
    clearReconnect,
  };
}
