import { BROWSER_PREVIEW_CAPTURE_RANGES, type BrowserPreviewCaptureConfig } from "@zcode/shared";

/**
 * 浏览器预览画面参数调试区的表单模型（与手机画面调试区同构，规格见
 * docs/specs/browser-use-preview-stream.md 的「画面参数调试」）。
 *
 * 表单只保留未提交草稿；校验顺序与共享层校验口一致（整数 → 各自范围），
 * 错误以可本地化 key 返回，真正的范围裁决在共享层。
 */

/** 调试区表单的字符串草稿：输入框里的原文，便于保留用户输入和显式报错。 */
export interface BrowserPreviewStreamDebugDraft {
  fps: string;
  quality: string;
  maxWidth: string;
  maxHeight: string;
}

export function draftFromCaptureConfig(
  config: BrowserPreviewCaptureConfig,
): BrowserPreviewStreamDebugDraft {
  return {
    fps: String(config.fps),
    quality: String(config.quality),
    maxWidth: String(config.maxWidth),
    maxHeight: String(config.maxHeight),
  };
}

function parseInteger(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
}

export interface ParsedCaptureDraft {
  config: BrowserPreviewCaptureConfig | null;
  errorId: string | null;
}

/** 把表单草稿校验为目标参数；范围与共享层一致，错误返回可本地化的 key。 */
export function parseCaptureDraft(draft: BrowserPreviewStreamDebugDraft): ParsedCaptureDraft {
  const fps = parseInteger(draft.fps);
  const quality = parseInteger(draft.quality);
  const maxWidth = parseInteger(draft.maxWidth);
  const maxHeight = parseInteger(draft.maxHeight);
  if (fps === null || quality === null || maxWidth === null || maxHeight === null) {
    return { config: null, errorId: "browserPreviewStreamDebug.error.integer" };
  }
  const { fps: fpsRange, quality: qualityRange, size } = BROWSER_PREVIEW_CAPTURE_RANGES;
  if (fps < fpsRange.min || fps > fpsRange.max) {
    return { config: null, errorId: "browserPreviewStreamDebug.error.fpsRange" };
  }
  if (quality < qualityRange.min || quality > qualityRange.max) {
    return { config: null, errorId: "browserPreviewStreamDebug.error.qualityRange" };
  }
  if (maxWidth < size.min || maxWidth > size.max) {
    return { config: null, errorId: "browserPreviewStreamDebug.error.widthRange" };
  }
  if (maxHeight < size.min || maxHeight > size.max) {
    return { config: null, errorId: "browserPreviewStreamDebug.error.heightRange" };
  }
  return { config: { fps, quality, maxWidth, maxHeight }, errorId: null };
}

export function sameCaptureConfig(
  a: BrowserPreviewCaptureConfig,
  b: BrowserPreviewCaptureConfig,
): boolean {
  return (
    a.fps === b.fps &&
    a.quality === b.quality &&
    a.maxWidth === b.maxWidth &&
    a.maxHeight === b.maxHeight
  );
}
