import type { PhoneConnectStreamTargetConfig } from "@zcode/services";

/** 调试区表单的字符串草稿：输入框里的原文，便于保留用户输入和显式报错。 */
export interface PhoneStreamDebugDraft {
  width: string;
  height: string;
  bitrateKbps: string;
  codec: "auto" | "av1" | "hevc" | "h264";
  fps: string;
}

/** 默认 Web 压缩目标（与桌面 Host 一致）：360×800、码率自动、编码自动、帧率 6；宽高 0 表示保持原始分辨率。 */
export const DEFAULT_STREAM_TARGET: PhoneConnectStreamTargetConfig = {
  width: 360,
  height: 800,
  bitrateKbps: 0,
  codec: "auto",
  fps: 6,
};

export interface StreamResolutionPreset {
  id: string;
  width: number;
  height: number;
}

/** 分辨率档位；首个档位为保持原始分辨率（宽高 0），不在档位里的值映射到「自定义」。 */
export const STREAM_RESOLUTION_PRESETS: readonly StreamResolutionPreset[] = [
  { id: "follow", width: 0, height: 0 },
  { id: "1080x2400", width: 1080, height: 2400 },
  { id: "720x1600", width: 720, height: 1600 },
  { id: "540x1200", width: 540, height: 1200 },
  { id: "360x800", width: 360, height: 800 },
];

export const CUSTOM_RESOLUTION_PRESET_ID = "custom";

/** Web 压缩流显式编码（不含 `auto`）。 */
export type PhoneWebStreamCodec = Exclude<PhoneStreamDebugDraft["codec"], "auto">;

/** 自动编码的尝试顺序：优先高压缩效率的 AV1、HEVC，H.264 兜底；不使用 VP8。 */
export const AUTO_WEB_STREAM_CODEC_PRIORITY: readonly PhoneWebStreamCodec[] = [
  "av1",
  "hevc",
  "h264",
];

export function streamCodecCandidates(
  codec: PhoneStreamDebugDraft["codec"],
): readonly PhoneWebStreamCodec[] {
  return codec === "auto" ? AUTO_WEB_STREAM_CODEC_PRIORITY : [codec];
}

export function draftFromTarget(target: PhoneConnectStreamTargetConfig): PhoneStreamDebugDraft {
  return {
    width: String(target.width),
    height: String(target.height),
    bitrateKbps: target.bitrateKbps > 0 ? String(target.bitrateKbps) : "",
    codec: target.codec,
    fps: String(target.fps),
  };
}

export function sameStreamTarget(
  a: PhoneConnectStreamTargetConfig,
  b: PhoneConnectStreamTargetConfig,
): boolean {
  return (
    a.width === b.width &&
    a.height === b.height &&
    a.bitrateKbps === b.bitrateKbps &&
    a.codec === b.codec &&
    a.fps === b.fps
  );
}

export function presetIdForResolution(width: number, height: number): string {
  const match = STREAM_RESOLUTION_PRESETS.find(
    (preset) => preset.width === width && preset.height === height,
  );
  return match?.id ?? CUSTOM_RESOLUTION_PRESET_ID;
}

function parseInteger(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
}

export function draftResolutionPresetId(
  draft: Pick<PhoneStreamDebugDraft, "width" | "height">,
): string {
  const width = parseInteger(draft.width);
  const height = parseInteger(draft.height);
  if (width === null || height === null) return CUSTOM_RESOLUTION_PRESET_ID;
  return presetIdForResolution(width, height);
}

export interface ParsedStreamDraft {
  config: PhoneConnectStreamTargetConfig | null;
  errorId: string | null;
}

/** 把表单草稿校验为目标参数；校验顺序与手机服务一致，错误返回可本地化的 key。 */
export function parseStreamDraft(draft: PhoneStreamDebugDraft): ParsedStreamDraft {
  const width = parseInteger(draft.width);
  const height = parseInteger(draft.height);
  const fps = parseInteger(draft.fps);
  const bitrate = draft.bitrateKbps.trim() === "" ? 0 : parseInteger(draft.bitrateKbps);
  if (width === null || height === null || fps === null || bitrate === null) {
    return { config: null, errorId: "phoneStreamDebug.error.integer" };
  }
  // 分辨率宽高要么同时为 0（保持原始分辨率），要么同时自定义。
  if (width === 0 || height === 0) {
    if (width !== 0 || height !== 0) {
      return { config: null, errorId: "phoneStreamDebug.error.sizePair" };
    }
  } else {
    if (width < 240 || width > 2400) {
      return { config: null, errorId: "phoneStreamDebug.error.widthRange" };
    }
    if (height < 240 || height > 3200) {
      return { config: null, errorId: "phoneStreamDebug.error.heightRange" };
    }
    if (width % 2 !== 0 || height % 2 !== 0) {
      return { config: null, errorId: "phoneStreamDebug.error.even" };
    }
    if (width * height > 4_000_000) {
      return { config: null, errorId: "phoneStreamDebug.error.pixels" };
    }
  }
  if (bitrate !== 0 && (bitrate < 200 || bitrate > 20_000)) {
    return { config: null, errorId: "phoneStreamDebug.error.bitrateRange" };
  }
  if (
    draft.codec !== "auto" &&
    draft.codec !== "av1" &&
    draft.codec !== "hevc" &&
    draft.codec !== "h264"
  ) {
    return { config: null, errorId: "phoneStreamDebug.error.codec" };
  }
  if (fps < 1 || fps > 60) {
    return { config: null, errorId: "phoneStreamDebug.error.fpsRange" };
  }
  return {
    config: { width, height, bitrateKbps: bitrate, codec: draft.codec, fps },
    errorId: null,
  };
}

/** 测得的数值最多保留一位小数，去掉多余的 .0。 */
export function formatMeasured(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}
