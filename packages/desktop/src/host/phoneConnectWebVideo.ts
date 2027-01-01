/**
 * 桌面 Host 的 Web 压缩流协调器：Web 端压缩目标参数（唯一所有者）与桌面
 * 渲染进程 WebCodecs 编码器的启停/状态桥接。
 *
 * 远端 HTTP/WebRTC 视频会话只消费这里分发的 Web 压缩流；WFD 原始流、AI
 * 截图与桌面 PC 预览不经过本模块。规则见 docs/specs/phone-connect-mirror-plugin.md
 * 与 docs/specs/phone-connect-video-channel.md。
 */
import { Emitter, type Event } from "@zcode/rpc";
import type {
  PhoneConnectStreamActual,
  PhoneConnectStreamConfigStatus,
  PhoneConnectStreamInfo,
  PhoneConnectStreamMeasured,
  PhoneConnectStreamTargetConfig,
  PhoneConnectVideoChunk,
  PhoneConnectWebEncoderControl,
} from "@zcode/services";
import type { PhoneConnectVideoService, VideoStreamStatus } from "./phoneConnectVideoSession.js";

/** 默认 Web 压缩目标：360×800、码率自动、编码自动、帧率 6。 */
export const DEFAULT_WEB_STREAM_TARGET: PhoneConnectStreamTargetConfig = {
  width: 360,
  height: 800,
  bitrateKbps: 0,
  codec: "auto",
  fps: 6,
};

/** 实测窗口：最近约 3 秒的编码 chunks。 */
const MEASURED_WINDOW_MS = 3_000;
/** 实测值发布节流，避免 60fps 每帧都广播状态。 */
const MEASURED_PUBLISH_INTERVAL_MS = 500;
/** 最后一帧后延迟刷新，让过期后实测值回落为空。 */
const MEASURED_EXPIRE_DELAY_MS = MEASURED_WINDOW_MS + 500;

/** 校验 Web 压缩目标；合法返回 null，非法返回中文原因（与 UI parseStreamDraft 同规则）。 */
export function validateWebStreamTarget(target: PhoneConnectStreamTargetConfig): string | null {
  const { width, height, bitrateKbps, codec, fps } = target;
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    !Number.isInteger(bitrateKbps) ||
    !Number.isInteger(fps)
  ) {
    return "宽度、高度、码率和帧率都需要填写整数（码率 0 表示自动）";
  }
  if (width === 0 || height === 0) {
    if (width !== 0 || height !== 0) {
      return "宽高需同时自定义，或同时留空以保持原始分辨率";
    }
  } else {
    if (width < 240 || width > 2400) return "宽度需在 240 到 2400 之间";
    if (height < 240 || height > 3200) return "高度需在 240 到 3200 之间";
    if (width % 2 !== 0 || height % 2 !== 0) return "宽度和高度必须为偶数";
    if (width * height > 4_000_000) return "分辨率像素总数不能超过 400 万";
  }
  if (bitrateKbps !== 0 && (bitrateKbps < 200 || bitrateKbps > 20_000)) {
    return "码率需在 200 到 20000 kbps 之间（自动请留空）";
  }
  if (codec !== "auto" && codec !== "av1" && codec !== "hevc" && codec !== "h264") {
    return "编码格式只支持自动、AV1、HEVC 或 H.264";
  }
  if (fps < 1 || fps > 60) return "帧率需在 1 到 60 之间";
  return null;
}

function cloneTarget(target: PhoneConnectStreamTargetConfig): PhoneConnectStreamTargetConfig {
  return {
    width: target.width,
    height: target.height,
    bitrateKbps: target.bitrateKbps,
    codec: target.codec,
    fps: target.fps,
  };
}

function normalizeSource(source: PhoneConnectStreamInfo | null): PhoneConnectStreamInfo | null {
  if (!source) return null;
  const codec = source.codec.trim();
  if (codec === "" || source.width <= 0 || source.height <= 0) return null;
  return { codec, width: source.width, height: source.height };
}

function normalizeCodec(codec: string): string {
  const normalized = codec.trim().toLowerCase();
  if (normalized.startsWith("avc")) return "h264";
  if (normalized.startsWith("hvc") || normalized.startsWith("hev")) return "hevc";
  if (normalized.startsWith("av01") || normalized.startsWith("av1")) return "av1";
  return normalized;
}

function normalizeActual(meta: PhoneConnectStreamInfo | null): PhoneConnectStreamActual | null {
  if (!meta) return null;
  const codec = normalizeCodec(meta.codec);
  const width = meta.width;
  const height = meta.height;
  if (codec === "" || width <= 0 || height <= 0) return null;
  return { width, height, codec };
}

function sameActual(
  a: PhoneConnectStreamActual | null,
  b: PhoneConnectStreamActual | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.width === b.width && a.height === b.height && a.codec === b.codec;
}

function actualMatchesTarget(
  actual: PhoneConnectStreamActual | null,
  target: PhoneConnectStreamTargetConfig,
): boolean {
  if (!actual) return false;
  if (target.width !== 0 || target.height !== 0) {
    if (actual.width !== target.width || actual.height !== target.height) return false;
  }
  if (target.codec !== "auto" && actual.codec !== target.codec) return false;
  return true;
}

function sameMeasured(
  a: PhoneConnectStreamMeasured | null,
  b: PhoneConnectStreamMeasured | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.fps === b.fps && a.bitrateKbps === b.bitrateKbps;
}

function sameConfigStatus(
  a: PhoneConnectStreamConfigStatus,
  b: PhoneConnectStreamConfigStatus,
): boolean {
  const at = a.target;
  const bt = b.target;
  return (
    at.width === bt.width &&
    at.height === bt.height &&
    at.bitrateKbps === bt.bitrateKbps &&
    at.codec === bt.codec &&
    at.fps === bt.fps &&
    sameActual(a.actual, b.actual) &&
    sameMeasured(a.measured, b.measured) &&
    a.effective === b.effective &&
    a.applying === b.applying &&
    a.error === b.error &&
    a.source === b.source
  );
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  (timer as { unref?: () => void }).unref?.();
}

export interface PhoneConnectWebVideoOptions {
  /** 当前 WFD 原始流信息；未投屏或 meta 未就绪时返回 null。 */
  getSource(): PhoneConnectStreamInfo | null;
  /** 目标/实际/实测/错误等状态变化时通知 runtime 重新发布 status。 */
  onStatusChange(): void;
}

export interface PhoneConnectWebVideo extends PhoneConnectVideoService {
  readonly onWebEncoderControl: Event<PhoneConnectWebEncoderControl>;
  /** 当前 Web 编码控制快照（渲染进程挂载/重连后先取快照再监听事件）。 */
  getControl(): PhoneConnectWebEncoderControl;
  /** 供 PhoneConnectStatus.streamConfig 使用的 Host 合成状态（source 恒为 web）。 */
  getConfigStatus(): PhoneConnectStreamConfigStatus;
  /** 校验并更新 Web 压缩目标；非法时抛中文原因。 */
  applyTarget(config: PhoneConnectStreamTargetConfig): void;
  /** 恢复默认 Web 压缩目标。 */
  resetTarget(): void;
  /** 同步 WFD 原始流来源（runtime 发布状态时调用）。 */
  syncSource(): void;
  submitWebVideoMeta(meta: PhoneConnectStreamInfo | null): void;
  submitWebVideoChunk(chunk: PhoneConnectVideoChunk): void;
  reportWebEncoderError(error: string | null): void;
  dispose(): void;
}

export function createPhoneConnectWebVideo(
  options: PhoneConnectWebVideoOptions,
): PhoneConnectWebVideo {
  let target = cloneTarget(DEFAULT_WEB_STREAM_TARGET);
  let actual: PhoneConnectStreamActual | null = null;
  let error: string | null = null;
  let applying = false;
  let running = false;
  let source: PhoneConnectStreamInfo | null = null;
  let sourceKey: string | null = null;
  let requestKeyframeId = 0;
  let lastStatus: PhoneConnectStreamConfigStatus | null = null;
  let disposed = false;
  const subscribers = new Set<string>();
  let anonymousSubscribers = 0;
  const chunks: Array<{ at: number; bytes: number }> = [];
  let publishTimer: ReturnType<typeof setTimeout> | null = null;
  let expireTimer: ReturnType<typeof setTimeout> | null = null;
  const onVideo = new Emitter<PhoneConnectVideoChunk>();
  const onDidChangeStatus = new Emitter<VideoStreamStatus>();
  const onWebEncoderControl = new Emitter<PhoneConnectWebEncoderControl>();

  const hasSubscribers = (): boolean => subscribers.size > 0 || anonymousSubscribers > 0;

  const clearTimers = (): void => {
    if (publishTimer !== null) {
      clearTimeout(publishTimer);
      publishTimer = null;
    }
    if (expireTimer !== null) {
      clearTimeout(expireTimer);
      expireTimer = null;
    }
  };

  const pruneChunks = (now: number): void => {
    const cutoff = now - MEASURED_WINDOW_MS;
    while (chunks.length > 0 && chunks[0]!.at < cutoff) chunks.shift();
  };

  const measure = (): PhoneConnectStreamMeasured | null => {
    pruneChunks(Date.now());
    if (chunks.length < 2) return null;
    const first = chunks[0]!;
    const last = chunks[chunks.length - 1]!;
    const spanMs = last.at - first.at;
    if (spanMs <= 0) return null;
    let totalBytes = 0;
    for (const entry of chunks) totalBytes += entry.bytes;
    return {
      fps: ((chunks.length - 1) * 1000) / spanMs,
      bitrateKbps: (totalBytes * 8) / spanMs,
    };
  };

  const webStatus = (): VideoStreamStatus => {
    if (!running || !actual) return { streaming: false };
    if (actual.codec === "" || actual.width <= 0 || actual.height <= 0) {
      return { streaming: false };
    }
    return {
      streaming: true,
      stream: { codec: actual.codec, width: actual.width, height: actual.height },
    };
  };

  const getControl = (): PhoneConnectWebEncoderControl => ({
    running,
    target: cloneTarget(target),
    source: running && source ? { ...source } : null,
    requestKeyframeId,
  });

  const notifyStatus = (): void => {
    if (disposed) return;
    options.onStatusChange();
  };

  const emitControl = (): void => {
    if (disposed) return;
    onWebEncoderControl.fire(getControl());
  };

  const updateRunning = (): void => {
    const next = !disposed && hasSubscribers() && source !== null;
    if (next === running) return;
    running = next;
    if (!running) {
      actual = null;
      applying = false;
      clearTimers();
      chunks.length = 0;
      onDidChangeStatus.fire(webStatus());
    }
    emitControl();
    notifyStatus();
  };

  const resetMeasured = (): void => {
    clearTimers();
    chunks.length = 0;
  };

  const scheduleMeasuredPublish = (): void => {
    if (publishTimer === null) {
      publishTimer = setTimeout(() => {
        publishTimer = null;
        if (disposed) return;
        notifyStatus();
      }, MEASURED_PUBLISH_INTERVAL_MS);
      unrefTimer(publishTimer);
    }
    if (expireTimer !== null) clearTimeout(expireTimer);
    expireTimer = setTimeout(() => {
      expireTimer = null;
      if (disposed) return;
      pruneChunks(Date.now());
      notifyStatus();
    }, MEASURED_EXPIRE_DELAY_MS);
    unrefTimer(expireTimer);
  };

  const applyTargetInternal = (next: PhoneConnectStreamTargetConfig): void => {
    target = cloneTarget(next);
    error = null;
    if (running) {
      applying = true;
      // 新目标要重配编码器：递增序号要求下一帧为关键帧，远端会话重新等关键帧。
      requestKeyframeId += 1;
      emitControl();
    } else {
      applying = false;
    }
    notifyStatus();
  };

  const getConfigStatus = (): PhoneConnectStreamConfigStatus => {
    const measured = measure();
    const effective = error === null && (!running || actualMatchesTarget(actual, target));
    const next: PhoneConnectStreamConfigStatus = {
      target: cloneTarget(target),
      actual: actual ? { ...actual } : null,
      measured,
      effective,
      applying,
      error,
      source: "web",
    };
    if (lastStatus && sameConfigStatus(lastStatus, next)) return lastStatus;
    lastStatus = next;
    return next;
  };

  return {
    get onWebEncoderControl() {
      return onWebEncoderControl.event;
    },
    get onVideo() {
      return onVideo.event;
    },
    get onDidChangeStatus() {
      return onDidChangeStatus.event;
    },
    getControl,
    getConfigStatus,
    applyTarget(config) {
      if (disposed) return;
      if (typeof config !== "object" || config === null) {
        throw new Error("画面参数格式无效");
      }
      const reason = validateWebStreamTarget(config);
      if (reason !== null) throw new Error(reason);
      applyTargetInternal(config);
    },
    resetTarget() {
      if (disposed) return;
      applyTargetInternal(DEFAULT_WEB_STREAM_TARGET);
    },
    syncSource() {
      if (disposed) return;
      const next = normalizeSource(options.getSource());
      const key = next ? `${next.codec}:${next.width}x${next.height}` : null;
      if (key === sourceKey) return;
      sourceKey = key;
      source = next;
      const wasRunning = running;
      updateRunning();
      // 原始流换 meta（分辨率/编码）时正在运行的编码器要按新源重订阅。
      if (wasRunning && running) emitControl();
    },
    getStatus() {
      return Promise.resolve(webStatus());
    },
    openStream(subscriptionId?: string) {
      if (disposed) return Promise.resolve();
      if (subscriptionId === undefined) {
        anonymousSubscribers += 1;
      } else if (subscribers.has(subscriptionId)) {
        return Promise.resolve();
      } else {
        subscribers.add(subscriptionId);
      }
      updateRunning();
      return Promise.resolve();
    },
    closeStream(subscriptionId?: string) {
      if (disposed) return Promise.resolve();
      if (subscriptionId === undefined) {
        anonymousSubscribers = Math.max(0, anonymousSubscribers - 1);
      } else if (!subscribers.delete(subscriptionId)) {
        return Promise.resolve();
      }
      updateRunning();
      return Promise.resolve();
    },
    requestIdr() {
      if (disposed) return Promise.resolve();
      requestKeyframeId += 1;
      if (running) emitControl();
      return Promise.resolve();
    },
    submitWebVideoMeta(meta) {
      if (disposed) return;
      const next = normalizeActual(meta);
      const changed = !sameActual(actual, next);
      actual = next;
      applying = false;
      if (changed) {
        resetMeasured();
        onDidChangeStatus.fire(webStatus());
      }
      notifyStatus();
    },
    submitWebVideoChunk(chunk) {
      if (disposed || !running) return;
      const now = Date.now();
      chunks.push({ at: now, bytes: chunk[2].byteLength });
      pruneChunks(now);
      scheduleMeasuredPublish();
      onVideo.fire(chunk);
    },
    reportWebEncoderError(nextError) {
      if (disposed) return;
      const normalized = typeof nextError === "string" ? nextError.trim() : "";
      const next = normalized === "" ? null : normalized;
      if (next === error) return;
      error = next;
      if (next !== null) applying = false;
      notifyStatus();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimers();
      subscribers.clear();
      anonymousSubscribers = 0;
      chunks.length = 0;
      onVideo.dispose();
      onDidChangeStatus.dispose();
      onWebEncoderControl.dispose();
    },
  };
}
