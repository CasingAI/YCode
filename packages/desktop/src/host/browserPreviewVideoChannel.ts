/**
 * 浏览器画面预览 WebRTC 专用数据通道的桌面端处理器。
 *
 * 通道上双向使用同一帧信封：浏览器发送控制帧（subscribe/unsubscribe，subscribe
 * 可携带目标标签，缺省 = 跟随最近被 AI 操作的标签），桌面端发送流信息与画面帧。
 * 目标切换通过「关旧会话 → 开新会话」完成，流信息帧随新会话自然重发；
 * 订阅生命周期由视频会话统一执行，通道关闭、peer 回收或远控停止都会释放订阅。
 * 规则见 docs/specs/browser-use-preview-stream.md。
 */
import type { DataChannelTransport } from "@zcode/rpc";
import { AU_KIND_CONTROL, AuStreamAssembler, parsePhoneConnectVideoControl } from "@zcode/shared";
import {
  createPhoneConnectVideoSession,
  type PhoneConnectVideoLogger,
  type PhoneConnectVideoSession,
  type PhoneConnectVideoSink,
} from "./phoneConnectVideoSession.js";
import {
  createBrowserPreviewConnectionKey,
  type BrowserPreviewRuntime,
} from "./browserPreviewService.js";
import {
  createDataChannelSink,
  type VideoChannelAttachment,
} from "./phoneConnectVideoChannel.js";

export interface BrowserPreviewVideoChannelDeps {
  runtime: BrowserPreviewRuntime;
  logger: PhoneConnectVideoLogger;
}

export function attachBrowserPreviewVideoChannel(
  channel: DataChannelTransport,
  deps: BrowserPreviewVideoChannelDeps,
): VideoChannelAttachment {
  const assembler = new AuStreamAssembler();
  const subscriptions: Array<{ dispose(): void }> = [];
  let closed = false;
  let session: PhoneConnectVideoSession | null = null;
  let sink: PhoneConnectVideoSink | null = null;
  let connKey: string | null = null;
  let conn: ReturnType<BrowserPreviewRuntime["createConnection"]> | null = null;

  const closeConnection = (): void => {
    const activeConn = conn;
    conn = null;
    activeConn?.close();
    connKey = null;
  };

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
    closeConnection();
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

  const handleSubscribe = (target: string | null): void => {
    if (closed) return;
    // 同目标重复 subscribe 幂等；目标变化走「关旧会话 → 开新会话」。
    if (session && connKey && conn) {
      if ((conn.target ?? null) === (target ?? null)) return;
      closeSession();
      closeConnection();
    }
    const key = createBrowserPreviewConnectionKey("rtc");
    const connection = deps.runtime.createConnection(key, target);
    connKey = key;
    conn = connection;
    const activeSink = createDataChannelSink(channel);
    sink = activeSink;
    const activeSession = createPhoneConnectVideoSession({
      service: connection.service,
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
          deps.logger.warn("browser preview channel invalid control frame", {
            transport: "webrtc",
          });
          return;
        }
        if (control.op === "subscribe") {
          handleSubscribe(control.target ?? null);
        } else {
          closeSession();
          closeConnection();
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
