/**
 * 手机互联视频独立通道的共享协议。
 *
 * 桌面 Host 的独立 HTTP 拉流与 WebRTC 视频专用数据通道共用同一套二进制
 * 帧信封：`[kind u8][flags u8][seq u64 LE][len u32 BE][payload]`。
 * - kind 1：视频 AU（flags bit0 = 关键帧）；
 * - kind 2：流信息 JSON `{codec,width,height}`；
 * - kind 3：控制 JSON（仅 WebRTC 视频通道浏览器 → 桌面端方向）；
 * - kind 4：事件 JSON（仅 daemon → 桌面 Host watcher 方向，AI 指针与注入
 *   动作的实时广播，瞬时、不重放，见 `PhoneConnectStreamEvent`）。
 *
 * 规则与验收见 docs/specs/phone-connect-video-channel.md。
 */

/** 帧头字节数：kind(1) + flags(1) + seq(8) + len(4)。 */
export const AU_HEADER_SIZE = 14;
/** 视频 AU 帧。 */
export const AU_KIND_VIDEO = 1;
/** 流信息 JSON 帧。 */
export const AU_KIND_META = 2;
/** 视频通道控制 JSON 帧（浏览器 → 桌面端）。 */
export const AU_KIND_CONTROL = 3;
/** 指针/注入动作事件 JSON 帧（daemon → 桌面 Host watcher）。 */
export const AU_KIND_EVENT = 4;

/** 独立 HTTP 视频拉流入口（位于 /api/* 鉴权中间件之后）。 */
export const PHONE_CONNECT_VIDEO_STREAM_PATH = "/api/phone-connect/stream";
/** WebRTC 视频专用数据通道 label。 */
export const PHONE_CONNECT_VIDEO_CHANNEL_LABEL = "zcode-phone-video";

/** 组装好的一帧 AU / meta / control。 */
export interface AuStreamFrame {
  kind: number;
  flags: number;
  seq: number;
  payload: Uint8Array;
}

/** 流信息：手机协商出的编码与编码分辨率。 */
export interface PhoneConnectVideoMeta {
  codec: string;
  width: number;
  height: number;
}

/**
 * WebRTC 视频通道控制帧。
 *
 * `target` 是浏览器操控画面通道的可选目标标签（subscribe 才有意义）；
 * 手机画面通道不带该字段，解析端对两种形态都兼容。
 */
export type PhoneConnectVideoControl = { op: "subscribe"; target?: string } | { op: "unsubscribe" };

/**
 * 远端视频服务把拉流错误交给界面的桥接标识。
 *
 * 服务代理会把任意普通属性当成 RPC 成员，因此错误桥接挂在 Symbol 上，
 * 桌面本地服务没有该属性，界面按可选能力读取。
 */
export const PHONE_CONNECT_VIDEO_ERROR_BRIDGE = Symbol.for("ycode.phoneConnectVideoErrorBridge");

/** 浏览器端独立视频通道的致命错误订阅。 */
export interface PhoneConnectVideoErrorBridge {
  subscribe(listener: (message: string) => void): { dispose(): void };
}

/**
 * 远端视频服务把流内流信息交给界面的桥接标识。
 *
 * 与错误桥同因挂在 Symbol 上：服务代理会把任意普通字符串属性当成 RPC 成员，
 * 桌面本地 attachment 没有这条桥，读 Symbol 才能可靠区分。
 */
export const PHONE_CONNECT_VIDEO_META_BRIDGE = Symbol.for("ycode.phoneConnectVideoMetaBridge");

/** 浏览器端视频通道的流内流信息订阅（远端 Web 压缩流自己的编码/分辨率）。 */
export interface PhoneConnectVideoMetaBridge {
  subscribe(listener: (meta: PhoneConnectVideoMeta) => void): { dispose(): void };
}

const MAX_UINT32 = 0xffff_ffff;

/**
 * 编码一帧视频通道信封。payload 会复制进输出，调用方后续修改原数组不会污染帧。
 */
export function encodeAuStreamFrame(frame: {
  kind: number;
  flags?: number;
  seq?: number;
  payload: Uint8Array;
}): Uint8Array {
  const kind = frame.kind & 0xff;
  const flags = (frame.flags ?? 0) & 0xff;
  const seq = frame.seq ?? 0;
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new RangeError("AU frame seq 必须是非负安全整数");
  }
  if (frame.payload.byteLength > MAX_UINT32) {
    throw new RangeError("AU frame payload 超过 u32 上限");
  }
  const out = new Uint8Array(AU_HEADER_SIZE + frame.payload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, AU_HEADER_SIZE);
  view.setUint8(0, kind);
  view.setUint8(1, flags);
  view.setBigUint64(2, BigInt(seq), true);
  view.setUint32(10, frame.payload.byteLength, false);
  out.set(frame.payload, AU_HEADER_SIZE);
  return out;
}

/** 编码视频 AU 帧；`keyframe` 落到 flags bit0。 */
export function encodePhoneConnectVideoFrame(
  seq: number,
  keyframe: boolean,
  payload: Uint8Array,
): Uint8Array {
  return encodeAuStreamFrame({ kind: AU_KIND_VIDEO, flags: keyframe ? 0b1 : 0, seq, payload });
}

/** 编码流信息帧（seq/flags 固定 0）。 */
export function encodePhoneConnectVideoMeta(meta: PhoneConnectVideoMeta): Uint8Array {
  const payload = new TextEncoder().encode(
    JSON.stringify({ codec: meta.codec, width: meta.width, height: meta.height }),
  );
  return encodeAuStreamFrame({ kind: AU_KIND_META, payload });
}

/** 编码控制帧（seq/flags 固定 0）。 */
export function encodePhoneConnectVideoControl(control: PhoneConnectVideoControl): Uint8Array {
  const payload = new TextEncoder().encode(
    JSON.stringify(
      control.op === "subscribe" && control.target
        ? { op: control.op, target: control.target }
        : { op: control.op },
    ),
  );
  return encodeAuStreamFrame({ kind: AU_KIND_CONTROL, payload });
}

/** 解析流信息 payload；字段不完整、尺寸非正或 JSON 损坏返回 null。 */
export function parsePhoneConnectVideoMeta(payload: Uint8Array): PhoneConnectVideoMeta | null {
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

/**
 * 解析控制 payload；仅接受 subscribe/unsubscribe。
 *
 * subscribe 允许携带可选非空 `target`（浏览器画面通道的目标标签）；
 * 手机画面通道不带该字段，行为不变。其余字段一律忽略。
 */
export function parsePhoneConnectVideoControl(
  payload: Uint8Array,
): PhoneConnectVideoControl | null {
  try {
    const raw = JSON.parse(new TextDecoder().decode(payload)) as {
      op?: unknown;
      target?: unknown;
    };
    if (raw.op === "subscribe") {
      const control: PhoneConnectVideoControl = { op: "subscribe" };
      if (typeof raw.target === "string" && raw.target.length > 0) {
        control.target = raw.target;
      }
      return control;
    }
    if (raw.op === "unsubscribe") {
      return { op: "unsubscribe" };
    }
    return null;
  } catch {
    return null;
  }
}

/** AI 移动虚拟指针的实时事件（`pointer-move` 成功后发出）。 */
export interface PhoneConnectPointerEvent {
  type: "pointer";
  x: number;
  y: number;
  /** daemon 侧调用方标识（UI 只为 `sandbox-*` 会话画指针）。 */
  client: string;
  /** daemon 生成事件的单调毫秒时刻。 */
  monoMs: number;
}

/** 一次注入动作的实时事件（每条通过校验的 `input` 动作一条，注入开始前发出）。 */
export interface PhoneConnectInputEvent {
  type: "input";
  kind: "tap" | "long-press" | "swipe" | "text" | "key" | "nav";
  /** tap/long-press 的坐标。 */
  x?: number;
  y?: number;
  /** swipe 的起点与终点。 */
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  /** swipe/long-press 的时长（毫秒）。 */
  ms?: number;
  /** daemon 侧调用方标识（UI 只为 `sandbox-*` 会话画指针）。 */
  client: string;
  /** daemon 生成事件的单调毫秒时刻。 */
  monoMs: number;
}

/**
 * daemon → 桌面 Host watcher 的指针/注入动作事件（`kind=4` 帧 payload）。
 *
 * 坐标全部是手机原始显示分辨率像素（与 AI 截图、触控映射同一基准）。
 * text/key/nav 动作不携带文本内容与键值——预览链路不广播用户输入内容。
 */
export type PhoneConnectStreamEvent = PhoneConnectPointerEvent | PhoneConnectInputEvent;

/** 非负整数坐标校验。 */
function isPoint(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

const INPUT_EVENT_KINDS: PhoneConnectInputEvent["kind"][] = [
  "tap",
  "long-press",
  "swipe",
  "text",
  "key",
  "nav",
];

/**
 * 解析事件帧 payload；JSON 损坏、类型未知或必填字段缺失/非法返回 null。
 *
 * 字段名与 daemon JSON 一致（snake_case 的 `mono_ms`），解析时归一为
 * camelCase 的 `monoMs`；未知字段一律忽略。
 */
export function parsePhoneConnectStreamEvent(payload: Uint8Array): PhoneConnectStreamEvent | null {
  try {
    const raw = JSON.parse(new TextDecoder().decode(payload)) as Record<string, unknown>;
    const client = raw.client;
    const monoRaw = raw.mono_ms;
    if (typeof client !== "string" || !isPoint(monoRaw)) return null;
    const monoMs = monoRaw;
    if (raw.type === "pointer") {
      if (!isPoint(raw.x) || !isPoint(raw.y)) return null;
      return { type: "pointer", x: raw.x, y: raw.y, client, monoMs };
    }
    if (raw.type !== "input") return null;
    const kind = raw.kind;
    if (
      typeof kind !== "string" ||
      !INPUT_EVENT_KINDS.includes(kind as PhoneConnectInputEvent["kind"])
    ) {
      return null;
    }
    const event: PhoneConnectInputEvent = {
      type: "input",
      kind: kind as PhoneConnectInputEvent["kind"],
      client,
      monoMs,
    };
    for (const key of ["x", "y", "x1", "y1", "x2", "y2", "ms"] as const) {
      const value = raw[key];
      if (value === undefined || value === null) continue;
      if (!isPoint(value)) return null;
      event[key] = value;
    }
    return event;
  } catch {
    return null;
  }
}

/**
 * 流式分帧装配器。
 *
 * HTTP 响应体与 WebRTC 数据通道都是字节流，任意切片都必须先攒够头部再攒够
 * payload；解析出完整帧后清掉已消费字节。meta/control 帧的 payload 同样
 * 通过该装配器还原。
 */
export class AuStreamAssembler {
  private buffer = new Uint8Array(0);

  /** 喂入一段字节，把装配完成的帧逐个交给 `onFrame`。 */
  push(chunk: Uint8Array, onFrame: (frame: AuStreamFrame) => void): void {
    if (chunk.byteLength === 0) return;
    const merged = new Uint8Array(this.buffer.length + chunk.length);
    merged.set(this.buffer);
    merged.set(chunk, this.buffer.length);
    let offset = 0;
    while (merged.length - offset >= AU_HEADER_SIZE) {
      const view = new DataView(merged.buffer, merged.byteOffset + offset, AU_HEADER_SIZE);
      const kind = view.getUint8(0);
      const flags = view.getUint8(1);
      // seq 是 u64：Number 精度到 2^53，daemon 的 seq 是单调 u64 计数，实际不会到达。
      const seq = view.getBigUint64(2, true);
      const length = view.getUint32(10, false);
      if (merged.length - offset - AU_HEADER_SIZE < length) break;
      const payload = merged.slice(offset + AU_HEADER_SIZE, offset + AU_HEADER_SIZE + length);
      offset += AU_HEADER_SIZE + length;
      onFrame({ kind, flags, seq: Number(seq), payload });
    }
    this.buffer = merged.slice(offset);
  }

  /** 丢弃已装配的半帧（重连/切换通道时清状态）。 */
  reset(): void {
    this.buffer = new Uint8Array(0);
  }
}
