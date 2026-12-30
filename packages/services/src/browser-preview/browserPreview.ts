import type { Event } from "@zcode/rpc";
import { ServiceChannels, type BrowserPreviewStatus } from "@zcode/shared";
import { createServiceDescriptor } from "../descriptors.js";

/**
 * 浏览器画面预览（browser-use 只读观看）——桌面 Host 的窗口级服务契约。
 *
 * 本服务只承载**标签事实**（标签列表 + 最近被 AI 操作的标签）；
 * 画面帧绝不走这条通道，只走独立视频通道（HTTP 拉流 / WebRTC 数据通道），
 * 与手机互联的"控制走 RPC、画面走专用通道"同构。
 * 规则与验收见 docs/specs/browser-use-preview-stream.md。
 */
export interface IBrowserPreviewService {
  /** 当前标签事实快照；标题与地址只进已鉴权的观看连接。 */
  getStatus(): Promise<BrowserPreviewStatus>;
  /** 标签事实变化事件（开关标签、切换激活、AI 操作、观看中标题变化）。 */
  readonly onDidChangeStatus: Event<BrowserPreviewStatus>;
}

export const IBrowserPreviewService = createServiceDescriptor<IBrowserPreviewService>(
  ServiceChannels.BrowserPreview,
);
