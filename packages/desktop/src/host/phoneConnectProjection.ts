/**
 * daemon `status` 回复 → 服务状态契约投影 —— 纯函数，无进程与端点副作用。
 *
 * streaming 判定：daemon 有活跃会话（`running`）且 meta 已协商出编码——
 * fork 的 StreamMeta 在 Streaming 事件前是空 codec（手机端断开触发
 * Stopped 事件后清空），未会话时不得展示流信息。
 */
import type { PhoneConnectStatus, PhoneConnectStreamInfo } from "@zcode/services";
import type { ControlReply } from "@zcode/services/node";

export function projectDaemonReply(
  reply: ControlReply,
  previous?: PhoneConnectStreamInfo,
): Pick<PhoneConnectStatus, "streaming" | "stream"> {
  const running = reply.running === true;
  const stream = reply.stream;
  const meta =
    typeof stream === "object" && stream !== null
      ? (stream as { codec?: unknown; width?: unknown; height?: unknown })
      : undefined;
  const codec = typeof meta?.codec === "string" ? meta.codec : "";
  const width = typeof meta?.width === "number" ? meta.width : 0;
  const height = typeof meta?.height === "number" ? meta.height : 0;
  if (running && codec !== "" && width > 0 && height > 0) {
    // 值未变时复用旧对象引用：refreshFromDaemon 每次都 publish 新状态对象，
    // 下游（UI 解码器 effect）按 stream 引用判断「流参数变了才 reconfigure」，
    // 无谓换引用会让每次状态刷新都重置解码器、丢掉后续 delta 帧。
    const unchanged =
      previous !== undefined &&
      previous.codec === codec &&
      previous.width === width &&
      previous.height === height;
    return { streaming: true, stream: unchanged ? previous : { codec, width, height } };
  }
  return { streaming: false };
}
