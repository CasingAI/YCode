/**
 * 桌面 PC 本地手机预览的画布刷新上限。
 *
 * 本地预览直接解码手机 WFD 原始流（不压缩、不做视频编码），但不需要按手机
 * 源帧率每秒重绘几十次：解码仍逐帧进行以维持参考帧，画布按最新解码帧最多
 * 每秒刷新 6 次。远端 Web 压缩流有自己的帧率配置，不受这个上限约束。
 */
export const LOCAL_PHONE_PREVIEW_FPS = 6;

/**
 * 距离下一帧允许绘制还需等待的毫秒数；返回 0 表示立即绘制。
 *
 * `lastDrawAtMs <= 0` 表示尚未画过首帧，首帧必须立即显示。
 */
export function previewFrameDelayMs(nowMs: number, lastDrawAtMs: number, maxFps: number): number {
  if (!Number.isFinite(maxFps) || maxFps <= 0) return 0;
  if (!Number.isFinite(nowMs) || !Number.isFinite(lastDrawAtMs) || lastDrawAtMs <= 0) {
    return 0;
  }
  const interval = 1000 / maxFps;
  const elapsed = nowMs - lastDrawAtMs;
  if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed >= interval) return 0;
  return interval - elapsed;
}
