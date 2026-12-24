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

/**
 * daemon `status` 回复里的会话异常结束事件（`state` = 最近一次会话事件，
 * `state_seq` = 事件递增序号）。
 *
 * `Stopped` 且 reason 不是 `"stopped"` 表示会话非正常收尾（手机拒绝投屏授权、
 * 握手失败、手机断开/断网）。此时 daemon `running` 仍为 true（会话槽里留着
 * 已结束的 controller）且流 meta 已清空；不把它投影成错误的话，面板会静默
 * 停在设备列表，用户点了设备却什么都没发生。
 *
 * `seq` 供 Host 去重：同一条 Stopped 事件（序号不变）只报一次错，避免每次
 * 状态刷新或重开面板都翻出旧账。旧版 daemon 没有 `state_seq` 时为 null。
 */
export function sessionStopFailure(
  reply: ControlReply,
): { seq: number | null; reason: string } | undefined {
  const state = reply.state;
  if (typeof state !== "object" || state === null) return undefined;
  const event = state as { kind?: unknown; reason?: unknown };
  if (event.kind !== "stopped") return undefined;
  const reason = typeof event.reason === "string" ? event.reason.trim() : "";
  if (reason === "" || reason === "stopped") return undefined;
  const seq = typeof reply.state_seq === "number" ? reply.state_seq : null;
  return { seq, reason };
}
