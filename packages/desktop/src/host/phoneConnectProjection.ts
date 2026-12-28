/**
 * daemon `status` 回复 → 服务状态契约投影 —— 纯函数，无进程与端点副作用。
 *
 * streaming 判定：daemon 有活跃会话（`running`）且 meta 已协商出编码——
 * fork 的 StreamMeta 在 Streaming 事件前是空 codec（手机端断开触发
 * Stopped 事件后清空），未会话时不得展示流信息。
 */
import type {
  PhoneConnectDisplayInfo,
  PhoneConnectStatus,
  PhoneConnectStreamConfigStatus,
  PhoneConnectStreamInfo,
} from "@zcode/services";
import type { ControlReply } from "@zcode/services/node";

/**
 * 从 daemon `status` 回复的 `control` 字段解析当前租约 owner。
 * 缺省（旧版 daemon 无该字段）返回 undefined；显式 null 表示没有活跃租约。
 */
export function controlOwnerFromReply(reply: ControlReply): string | null | undefined {
  if (reply.control === undefined) return undefined;
  const control = reply.control;
  if (control === null) return null;
  if (typeof control !== "object") return undefined;
  const client = (control as { client?: unknown }).client;
  if (typeof client !== "string") return null;
  const trimmed = client.trim();
  return trimmed === "" ? null : trimmed;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

/** daemon `status.stream_config` 投影；字段不全时返回 undefined。 */
export function parseStreamConfigReply(
  reply: ControlReply,
): PhoneConnectStreamConfigStatus | undefined {
  const raw = asRecord(reply.stream_config);
  if (!raw) return undefined;
  const target = asRecord(raw.target);
  if (!target) return undefined;
  const { width, height, bitrate_kbps: bitrateKbps, codec, fps } = target;
  if (
    typeof width !== "number" ||
    typeof height !== "number" ||
    typeof bitrateKbps !== "number" ||
    typeof fps !== "number" ||
    (codec !== "auto" && codec !== "h264" && codec !== "hevc")
  ) {
    return undefined;
  }
  const actualRaw = asRecord(raw.actual);
  const actual =
    actualRaw &&
    typeof actualRaw.width === "number" &&
    typeof actualRaw.height === "number" &&
    typeof actualRaw.codec === "string"
      ? {
          width: actualRaw.width,
          height: actualRaw.height,
          codec: actualRaw.codec,
          fps: typeof actualRaw.fps === "number" ? actualRaw.fps : null,
          bitrateKbps: typeof actualRaw.bitrate_kbps === "number" ? actualRaw.bitrate_kbps : null,
        }
      : null;
  const measuredRaw = asRecord(raw.measured);
  const measured =
    measuredRaw &&
    typeof measuredRaw.fps === "number" &&
    typeof measuredRaw.bitrate_kbps === "number"
      ? { fps: measuredRaw.fps, bitrateKbps: measuredRaw.bitrate_kbps }
      : null;
  return {
    target: { width, height, bitrateKbps, codec, fps },
    actual,
    measured,
    effective: raw.effective === true,
    applying: raw.applying === true,
    error: typeof raw.error === "string" ? raw.error : null,
    source: raw.source === "companion" ? "companion" : "wfd",
  };
}

/** daemon `status.display` 投影；宽度或高度非正整数时返回 undefined。 */
export function parseDisplayReply(reply: ControlReply): PhoneConnectDisplayInfo | undefined {
  const raw = asRecord(reply.display);
  if (!raw) return undefined;
  const { width, height } = raw;
  if (
    typeof width !== "number" ||
    typeof height !== "number" ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return undefined;
  }
  return { width, height };
}

/** 值未变时复用旧 display 引用，避免状态刷新推动下游重算。 */
export function reuseDisplay(
  previous: PhoneConnectDisplayInfo | undefined,
  next: PhoneConnectDisplayInfo | undefined,
): PhoneConnectDisplayInfo | undefined {
  if (!previous || !next) return next;
  return previous.width === next.width && previous.height === next.height ? previous : next;
}

/** 值未变时复用旧 streamConfig 引用，避免状态刷新带动调试表单重算。 */
export function reuseStreamConfig(
  previous: PhoneConnectStreamConfigStatus | undefined,
  next: PhoneConnectStreamConfigStatus | undefined,
): PhoneConnectStreamConfigStatus | undefined {
  if (!previous || !next) return next;
  const sameTarget =
    previous.target.width === next.target.width &&
    previous.target.height === next.target.height &&
    previous.target.bitrateKbps === next.target.bitrateKbps &&
    previous.target.codec === next.target.codec &&
    previous.target.fps === next.target.fps;
  const sameActual =
    previous.actual === next.actual ||
    (previous.actual !== null &&
      next.actual !== null &&
      previous.actual.width === next.actual.width &&
      previous.actual.height === next.actual.height &&
      previous.actual.codec === next.actual.codec &&
      (previous.actual.fps ?? null) === (next.actual.fps ?? null) &&
      (previous.actual.bitrateKbps ?? null) === (next.actual.bitrateKbps ?? null));
  const sameMeasured =
    previous.measured === next.measured ||
    (previous.measured !== null &&
      next.measured !== null &&
      previous.measured.fps === next.measured.fps &&
      previous.measured.bitrateKbps === next.measured.bitrateKbps);
  if (
    sameTarget &&
    sameActual &&
    sameMeasured &&
    previous.effective === next.effective &&
    previous.applying === next.applying &&
    previous.error === next.error &&
    previous.source === next.source
  ) {
    return previous;
  }
  return next;
}

/** 保持 streaming 投影不变、只改 daemon 进程轴的基础状态。 */
export function projectStatusBase(
  status: PhoneConnectStatus,
): Pick<
  PhoneConnectStatus,
  "streaming" | "stream" | "display" | "controlOwner" | "locked" | "streamConfig"
> {
  const base: Pick<
    PhoneConnectStatus,
    "streaming" | "stream" | "display" | "controlOwner" | "locked" | "streamConfig"
  > =
    status.streaming && status.stream
      ? { streaming: true, stream: status.stream }
      : { streaming: false };
  if (status.display !== undefined) base.display = status.display;
  if (status.controlOwner !== undefined) base.controlOwner = status.controlOwner;
  if (status.locked !== undefined) base.locked = status.locked;
  if (status.streamConfig !== undefined) base.streamConfig = status.streamConfig;
  return base;
}

/** watcher meta 同步投影：值未变的 stream 复用旧引用，保留 controlOwner/locked。 */
export function projectStreamMetaStatus(
  status: PhoneConnectStatus,
  meta: PhoneConnectStreamInfo,
): PhoneConnectStatus {
  const previous = status.stream;
  const stream =
    previous !== undefined &&
    previous.codec === meta.codec &&
    previous.width === meta.width &&
    previous.height === meta.height
      ? previous
      : meta;
  const next: PhoneConnectStatus = { state: "running", streaming: true, stream };
  if (status.display !== undefined) next.display = status.display;
  if (status.controlOwner !== undefined) next.controlOwner = status.controlOwner;
  if (status.locked !== undefined) next.locked = status.locked;
  if (status.streamConfig !== undefined) next.streamConfig = status.streamConfig;
  return next;
}

export function projectDaemonReply(
  reply: ControlReply,
  previous?: PhoneConnectStreamInfo,
  previousConfig?: PhoneConnectStreamConfigStatus,
  previousDisplay?: PhoneConnectDisplayInfo,
): Pick<
  PhoneConnectStatus,
  "streaming" | "stream" | "display" | "controlOwner" | "locked" | "streamConfig"
> {
  const running = reply.running === true;
  const stream = reply.stream;
  const meta =
    typeof stream === "object" && stream !== null
      ? (stream as { codec?: unknown; width?: unknown; height?: unknown })
      : undefined;
  const codec = typeof meta?.codec === "string" ? meta.codec : "";
  const width = typeof meta?.width === "number" ? meta.width : 0;
  const height = typeof meta?.height === "number" ? meta.height : 0;
  const projected: Pick<
    PhoneConnectStatus,
    "streaming" | "stream" | "display" | "controlOwner" | "locked" | "streamConfig"
  > =
    running && codec !== "" && width > 0 && height > 0
      ? {
          streaming: true,
          stream:
            // 值未变时复用旧对象引用：refreshFromDaemon 每次都 publish 新状态对象，
            // 下游按 stream 的身份/值做渲染或重建判断，无谓换引用会造成抖动。
            previous !== undefined &&
            previous.codec === codec &&
            previous.width === width &&
            previous.height === height
              ? previous
              : { codec, width, height },
        }
      : { streaming: false };
  const display = reuseDisplay(previousDisplay, parseDisplayReply(reply));
  if (display !== undefined) projected.display = display;
  const controlOwner = controlOwnerFromReply(reply);
  if (controlOwner !== undefined) projected.controlOwner = controlOwner;
  if (typeof reply.locked === "boolean") projected.locked = reply.locked;
  const streamConfig = reuseStreamConfig(previousConfig, parseStreamConfigReply(reply));
  if (streamConfig !== undefined) projected.streamConfig = streamConfig;
  return projected;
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
