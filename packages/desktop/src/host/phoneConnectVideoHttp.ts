/**
 * 手机互联独立 HTTP 视频拉流路由。
 *
 * 经远控 createLanHttpServer 的 configureApp 注册在既有 /api/* Cookie 鉴权
 * 中间件之后：GET /api/phone-connect/stream 返回二进制帧流（流信息 + 视频 AU）。
 * 每条请求是一个独立视频会话，断开/取消/远控停止/令牌轮换/监听重建时释放订阅。
 * 规则与验收见 docs/specs/phone-connect-video-channel.md。
 */
import { PassThrough, Readable } from "node:stream";
import { PHONE_CONNECT_VIDEO_STREAM_PATH } from "@zcode/shared";
import type { LanHttpConfigureApp } from "@zcode/server";
import type { IPhoneConnectService } from "@zcode/services";
import {
  createPhoneConnectVideoSession,
  type PhoneConnectVideoLogger,
  type PhoneConnectVideoSink,
} from "./phoneConnectVideoSession.js";

/** HTTP 写缓冲的高/低水位：达到高水位丢帧等回落，回落后重新请求关键帧。 */
const HTTP_WRITE_HIGH_WATER_BYTES = 256 * 1024;
const HTTP_WRITE_LOW_WATER_BYTES = 64 * 1024;

export interface PhoneConnectVideoHttpDeps {
  /** 当前可用手机互联服务；未就绪返回 null，路由回 404。 */
  getService: () => IPhoneConnectService | null;
  logger: PhoneConnectVideoLogger;
}

export interface PhoneConnectVideoHttpRoutes {
  /** 远控停止/令牌轮换/监听关闭时调用：结束全部活动响应并释放订阅。 */
  closeAll(): void;
}

function buildStreamHeaders(): Headers {
  const headers = new Headers();
  headers.set("Content-Type", "application/octet-stream");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  return headers;
}

/** 把 Node PassThrough 适配成视频会话 sink：write 返回 false 表示已到高水位。 */
function createPassThroughSink(stream: PassThrough): PhoneConnectVideoSink {
  let blocked = false;
  let disposed = false;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  const writableListeners = new Set<() => void>();

  const clearDrainTimer = (): void => {
    if (drainTimer !== null) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
  };

  const isWritable = (): boolean =>
    !disposed && !blocked && !stream.destroyed && !stream.writableEnded;

  const notifyIfLow = (): void => {
    if (!isWritable()) return;
    if (stream.writableLength > HTTP_WRITE_LOW_WATER_BYTES) {
      if (drainTimer === null) {
        drainTimer = setTimeout(() => {
          drainTimer = null;
          notifyIfLow();
        }, 5);
        (drainTimer as { unref?: () => void }).unref?.();
      }
      return;
    }
    blocked = false;
    for (const listener of Array.from(writableListeners)) listener();
  };

  stream.on("drain", notifyIfLow);

  return {
    get writable() {
      return isWritable();
    },
    write(frame: Uint8Array): boolean {
      if (!isWritable()) return false;
      const ok = stream.write(frame);
      if (!ok) blocked = true;
      return ok;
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
      clearDrainTimer();
      stream.off("drain", notifyIfLow);
      writableListeners.clear();
    },
  };
}

export function registerPhoneConnectVideoRoutes(
  app: Parameters<LanHttpConfigureApp>[0],
  deps: PhoneConnectVideoHttpDeps,
): PhoneConnectVideoHttpRoutes {
  const activeSessions = new Set<() => void>();

  app.get(PHONE_CONNECT_VIDEO_STREAM_PATH, async (c) => {
    const service = deps.getService();
    if (!service) {
      return c.json({ error: "phone connect unavailable" }, 404);
    }
    const signal = c.req.raw.signal;
    if (signal.aborted) {
      return new Response(null, { status: 499 });
    }

    const passThrough = new PassThrough({ highWaterMark: HTTP_WRITE_HIGH_WATER_BYTES });
    const sink = createPassThroughSink(passThrough);
    let closed = false;
    const closeEntry = (): void => {
      if (closed) return;
      closed = true;
      activeSessions.delete(closeEntry);
      signal.removeEventListener("abort", closeEntry);
      passThrough.off("close", closeEntry);
      passThrough.off("error", closeEntry);
      session.close();
      sink.dispose();
      if (!passThrough.destroyed && !passThrough.writableEnded) {
        passThrough.end();
      }
    };
    const session = createPhoneConnectVideoSession({
      service,
      sink,
      logger: deps.logger,
      transport: "http",
      onFailure: () => closeEntry(),
    });
    activeSessions.add(closeEntry);
    signal.addEventListener("abort", closeEntry, { once: true });
    passThrough.once("close", closeEntry);
    passThrough.once("error", closeEntry);

    session.start();
    const body = Readable.toWeb(passThrough) as ReadableStream<Uint8Array>;
    return new Response(body, { status: 200, headers: buildStreamHeaders() });
  });

  return {
    closeAll() {
      for (const closeEntry of Array.from(activeSessions)) {
        closeEntry();
      }
    },
  };
}
