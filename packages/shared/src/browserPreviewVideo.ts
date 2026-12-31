/**
 * 浏览器操控画面预览流的共享协议常量。
 *
 * 帧信封、流信息/控制帧格式与手机互联视频独立通道完全共用（见
 * `phoneConnectVideo.ts`），这里只放浏览器画面特有的常量、状态类型与
 * 采集参数（帧率/画质/最大尺寸）的取值范围与默认值。规则与验收见
 * docs/specs/browser-use-preview-stream.md。
 */

/** 独立 HTTP 拉流入口（位于 /api/* 鉴权中间件之后）。 */
export const BROWSER_PREVIEW_STREAM_PATH = "/api/browser-use/stream";
/** WebRTC 浏览器画面专用数据通道 label。 */
export const BROWSER_PREVIEW_CHANNEL_LABEL = "zcode-browser-video";
/** 浏览器画面流信息编码：每帧独立完整的位图，无 GOP 依赖。 */
export const BROWSER_PREVIEW_CODEC = "mjpeg";

/**
 * 远端浏览器预览服务把拉流错误交给界面的桥接标识。
 *
 * 与手机画面流同一机制，但挂在独立的 Symbol 上：两条流的错误互不串扰，
 * 桌面本地服务没有该属性，界面按可选能力读取。
 */
export const BROWSER_PREVIEW_ERROR_BRIDGE = Symbol.for("ycode.browserPreviewErrorBridge");

/** 预览标签列表条目：桌面主进程投影出的标签事实快照。 */
export interface BrowserPreviewTabInfo {
  /** 标签标识（订阅与状态引用它）。 */
  tabId: string;
  /** 页面标题；只发给已鉴权的观看连接，不落日志。 */
  title: string;
  /** 页面地址；只发给已鉴权的观看连接，不落日志。 */
  url: string;
  /** 是否为该工作区当前活跃标签。 */
  active: boolean;
}

/** 浏览器预览状态广播：标签列表 + 最近被 AI 操作的标签标识。 */
export interface BrowserPreviewStatus {
  readonly tabs: readonly BrowserPreviewTabInfo[];
  /** 最近被 AI 操作的标签；尚无操作记录时为 null。 */
  readonly lastOperatedTabId: string | null;
}

/**
 * 画面采集参数（观看面板调试区可运行时调整）：帧率、JPEG 画质与最大尺寸。
 * 只保存在运行中的桌面主进程内存里，不写配置文件，重启回默认；多个观看者
 * 共享同一份当前参数。采集不得为预览改动 AI 截图/录制或标签视口的既有行为。
 */
export interface BrowserPreviewCaptureConfig {
  /** 采集帧率（1-30，每标签节拍 = 1000/fps 毫秒）。 */
  fps: number;
  /** JPEG 质量（1-100）。 */
  quality: number;
  /** 最大宽度（CSS px，超出按比例缩小）。 */
  maxWidth: number;
  /** 最大高度（CSS px，超出按比例缩小）。 */
  maxHeight: number;
}

/** 各参数的合法取值范围（闭区间；整数）。 */
export const BROWSER_PREVIEW_CAPTURE_RANGES = {
  fps: { min: 1, max: 30 },
  quality: { min: 1, max: 100 },
  /** 最大宽/高共用同一范围。 */
  size: { min: 240, max: 2560 },
} as const;

/** 默认采集参数：帧率 3 ≈ 既有 300ms 节拍，其余与既有固定上限一致。 */
export const BROWSER_PREVIEW_CAPTURE_DEFAULTS: BrowserPreviewCaptureConfig = {
  fps: 3,
  quality: 60,
  maxWidth: 1280,
  maxHeight: 1280,
};

/** 帧率换算采集泵节拍（毫秒）。 */
export function captureIntervalMs(config: Pick<BrowserPreviewCaptureConfig, "fps">): number {
  return Math.round(1000 / config.fps);
}

/**
 * 校验并规整外部传入的采集参数：全部字段必须为整数且在范围内，整体合法才
 * 通过；不合法返回 null（调用方保持原值）。这是唯一校验口，宿主与主进程共用。
 */
export function parseBrowserPreviewCaptureConfig(
  input: unknown,
): BrowserPreviewCaptureConfig | null {
  if (typeof input !== "object" || input === null) return null;
  const candidate = input as Record<string, unknown>;
  const isIntInRange = (value: unknown, range: { min: number; max: number }): boolean =>
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= range.min &&
    value <= range.max;
  const { fps, quality, size } = BROWSER_PREVIEW_CAPTURE_RANGES;
  if (!isIntInRange(candidate.fps, fps)) return null;
  if (!isIntInRange(candidate.quality, quality)) return null;
  if (!isIntInRange(candidate.maxWidth, size)) return null;
  if (!isIntInRange(candidate.maxHeight, size)) return null;
  return {
    fps: candidate.fps as number,
    quality: candidate.quality as number,
    maxWidth: candidate.maxWidth as number,
    maxHeight: candidate.maxHeight as number,
  };
}

/** 浏览器端独立画面通道的致命错误订阅（与手机画面流同形状）。 */
export interface BrowserPreviewErrorBridge {
  subscribe(listener: (message: string) => void): { dispose(): void };
}
