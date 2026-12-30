/**
 * 手机远控 WebRTC 信令连接的小工具：rtcId 解析、保活计时与信令帧收发。
 *
 * 与控制器共享同一套容错口径：socket 已关闭时发送静默失败，错误路径不能
 * 反过来打断生命周期清理；rtcId 缺失/非法由调用方区分处理。
 */
import { VSBuffer, type ISocket } from "@zcode/rpc";
import { WEB_RTC_SIGNAL_VERSION, webRtcIdSchema, type WebRtcSignal } from "@zcode/shared";

export interface RtcIdLookup {
  present: boolean;
  value?: string;
}

export function readRtcId(url: string): RtcIdLookup {
  let parsed: URL;
  try {
    parsed = new URL(url.startsWith("/") ? url : `/${url}`, "http://localhost");
  } catch {
    return { present: false };
  }
  const raw = parsed.searchParams.get("rtcId");
  if (raw === null) {
    return { present: false };
  }
  const result = webRtcIdSchema.safeParse(raw);
  return result.success ? { present: true, value: result.data } : { present: true };
}

export function clearTimer(session: { timer?: ReturnType<typeof setTimeout> }): void {
  if (session.timer !== undefined) {
    clearTimeout(session.timer);
    session.timer = undefined;
  }
}

export function sendSignal(socket: ISocket, signal: WebRtcSignal): void {
  try {
    socket.write(VSBuffer.fromString(JSON.stringify(signal)));
  } catch {
    // socket 已关闭；错误路径不能反过来打断生命周期清理。
  }
}

export function errorSignal(code: Extract<WebRtcSignal, { type: "error" }>["code"]): WebRtcSignal {
  return { version: WEB_RTC_SIGNAL_VERSION, type: "error", code };
}
