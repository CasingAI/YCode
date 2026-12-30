/**
 * 手机远控 WebRTC 画面通道（手机预览 / 浏览器预览）统一的挂载规则。
 *
 * 两条画面通道与 RPC 数据通道各自独立：迟到、重复或附着失败只关闭本通道，
 * 不回收 RTC 连接；附着物的释放顺序由控制器统一保证（先订阅释放，后通道关闭）。
 * 失败日志只记异常类型，不带底层文本（可能含 SDP / token / 地址）。
 */
import type { DataChannelTransport } from "@zcode/rpc";

/** 视频通道附着物：peer 回收时必须释放画面订阅与通道监听。 */
export interface MobileRemoteWebRtcVideoChannelAttachment {
  close(): void;
}

/** 画面通道槽位：手机预览与浏览器预览同构，各自独立挂载、独立释放。 */
export interface MobileRemoteWebRtcVideoChannelSlot {
  channel?: DataChannelTransport;
  attachment?: MobileRemoteWebRtcVideoChannelAttachment;
}

/** 画面通道挂载时宿主会话必须满足的最小事实（协商完成且未关闭才允许附着）。 */
export interface MobileRemoteWebRtcVideoChannelHost {
  readonly rtcId: string;
  closed: boolean;
  state: "idle" | "negotiating" | "answered" | "closed";
}

export interface MobileRemoteWebRtcVideoChannelLogger {
  warn(message: string, details?: Record<string, unknown>): void;
}

export function attachVideoChannelToHost(
  host: MobileRemoteWebRtcVideoChannelHost,
  slot: MobileRemoteWebRtcVideoChannelSlot,
  channel: DataChannelTransport,
  attach:
    | ((channel: DataChannelTransport) => MobileRemoteWebRtcVideoChannelAttachment | void)
    | undefined,
  logScope: string,
  logger: MobileRemoteWebRtcVideoChannelLogger | undefined,
): void {
  if (host.closed || host.state !== "answered" || slot.channel || !attach) {
    try {
      channel.close();
    } catch {
      // ignore
    }
    return;
  }
  slot.channel = channel;
  try {
    slot.attachment = attach(channel) ?? undefined;
  } catch (error) {
    logger?.warn(`mobile remote WebRTC ${logScope} channel attach failed`, {
      rtcId: host.rtcId,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    slot.channel = undefined;
    try {
      channel.close();
    } catch {
      // already closed
    }
  }
}
