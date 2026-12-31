/**
 * 浏览器画面预览的独立 HTTP 拉流路由。
 *
 * 与手机互联拉流同构：经远控 createLanHttpServer 的 configureApp 注册在既有
 * /api/* Cookie 鉴权中间件之后，GET 返回二进制帧流（流信息 + 视频 AU）。
 * 目标标签经查询参数显式指定（?tab=<tabId>）；缺省 = 跟随最近被 AI 操作的标签。
 * 每条请求是一个独立观看连接，断开/取消/远控停止/令牌轮换/监听重建时释放订阅。
 * 规则与验收见 docs/specs/browser-use-preview-stream.md。
 */
import { PassThrough, Readable } from "node:stream";
import { BROWSER_PREVIEW_STREAM_PATH } from "@zcode/shared";
import type { LanHttpConfigureApp } from "@zcode/server";
import {
  createPhoneConnectVideoSession,
  type PhoneConnectVideoLogger,
  type PhoneConnectVideoSink,
} from "./phoneConnectVideoSession.js";
import {
  createBrowserPreviewConnectionKey,
  type BrowserPreviewRuntime,
} from "./browserPreviewService.js";

/** HTTP 写缓冲的高/低水位：达到高水位丢帧等回落，回落后重新请求关键帧。 */
const HTTP_WRITE_HIGH_WATER_BYTES = 256 * 1024;
const HTTP_WRITE_LOW_WATER_BYTES = 64 * 1024;

export interface BrowserPreviewHttpDeps {
  runtime: BrowserPreviewRuntime;
  logger: PhoneConnectVideoLogger;
}

export interface BrowserPreviewHttpRoutes {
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

export function registerBrowserPreviewVideoRoutes(
  app: Parameters<LanHttpConfigureApp>[0],
  deps: BrowserPreviewHttpDeps,
): BrowserPreviewHttpRoutes {
  const activeSessions = new Set<() => void>();

  app.get(BROWSER_PREVIEW_STREAM_PATH, async (c) => {
    const signal = c.req.raw.signal;
    if (signal.aborted) {
      return new Response(null, { status: 499 });
    }
    // 目标标签经查询参数指定；非法值（空串）一律按跟随模式处理。
    let target: string | null;
    try {
      const raw = new URL(c.req.url).searchParams.get("tab");
      target = raw && raw.trim() !== "" ? raw.trim() : null;
    } catch {
      target = null;
    }

    // 目标必须存在（spec：目标不存在 404）；缺省目标同样要求有可看标签，
    // 否则连接建立后既无帧也无结束，观看端会挂死。
    const status = await deps.runtime.service.getStatus();
    const watchableAtStart =
      target !== null ? status.tabs.some((tab) => tab.tabId === target) : status.tabs.length > 0;
    if (!watchableAtStart) {
      return new Response(null, { status: 404 });
    }

    const connKey = createBrowserPreviewConnectionKey("http");
    const connection = deps.runtime.createConnection(connKey, target);

    const passThrough = new PassThrough({ highWaterMark: HTTP_WRITE_HIGH_WATER_BYTES });
    const sink = createPassThroughSink(passThrough);
    let closed = false;
    // 观看中目标消失 → 长连接自然结束（spec）：显式目标从标签事实中移除，
    // 或跟随模式没有任何可看标签时，结束响应并释放订阅；跟随模式目标换代
    // （还有其它标签可看）时流继续，不结束。
    let factsSubscription: { dispose(): void } | null = null;
    const closeEntry = (): void => {
      if (closed) return;
      closed = true;
      factsSubscription?.dispose();
      factsSubscription = null;
      activeSessions.delete(closeEntry);
      signal.removeEventListener("abort", closeEntry);
      passThrough.off("close", closeEntry);
      passThrough.off("error", closeEntry);
      session.close();
      connection.close();
      sink.dispose();
      if (!passThrough.destroyed && !passThrough.writableEnded) {
        passThrough.end();
      }
    };
    const session = createPhoneConnectVideoSession({
      service: connection.service,
      sink,
      logger: deps.logger,
      transport: "http",
      onFailure: () => closeEntry(),
    });
    activeSessions.add(closeEntry);
    signal.addEventListener("abort", closeEntry, { once: true });
    passThrough.once("close", closeEntry);
    passThrough.once("error", closeEntry);
    factsSubscription = deps.runtime.service.onDidChangeStatus((next) => {
      const watchable =
        target !== null ? next.tabs.some((tab) => tab.tabId === target) : next.tabs.length > 0;
      if (!watchable) closeEntry();
    });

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
