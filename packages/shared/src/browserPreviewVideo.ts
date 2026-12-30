/**
 * 浏览器操控画面预览流的共享协议常量。
 *
 * 帧信封、流信息/控制帧格式与手机互联视频独立通道完全共用（见
 * `phoneConnectVideo.ts`），这里只放浏览器画面特有的常量、状态类型与
 * 桌面端固定的采集参数上限。规则与验收见 docs/specs/browser-use-preview-stream.md。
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
 * 桌面端固定的采集参数上限：帧率、质量与最大尺寸由桌面端设定，
 * 观看端不可调，也不得为预览改动 AI 截图/录制的既有行为。
 */
export const BROWSER_PREVIEW_CAPTURE_LIMITS = {
  /** 采集泵节拍：单标签最高约 3.3 帧/秒；静止页面经帧比较后零输出。 */
  intervalMs: 300,
  /** JPEG 质量（1-100）。 */
  quality: 60,
  /** 最大宽度（CSS px，超出按比例缩小）。 */
  maxWidth: 1280,
  /** 最大高度（CSS px，超出按比例缩小）。 */
  maxHeight: 1280,
} as const;

/** 浏览器端独立画面通道的致命错误订阅（与手机画面流同形状）。 */
export interface BrowserPreviewErrorBridge {
  subscribe(listener: (message: string) => void): { dispose(): void };
}
