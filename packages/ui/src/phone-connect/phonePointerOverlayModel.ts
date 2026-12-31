/**
 * AI 指针覆盖层的纯展示逻辑：坐标换算与时序规划（无 React 依赖，可独立测试）。
 *
 * 坐标锚点是手机原始显示分辨率（`status.display`，兜底流分辨率），与 AI 截图、
 * 触控映射同一基准；换算结果是覆盖层内的 CSS 坐标，只影响绘制，不回流触控链路。
 * 见 docs/specs/phone-connect-mirror-plugin.md「指针与注入动作的实时广播」。
 */

/** 画面适配模式：cover = object-cover 居中裁剪（侧边栏容器），contain = 完整画面矩形（对话框 canvas）。 */
export type PhonePointerFitMode = "cover" | "contain";

/**
 * 手机显示坐标 → 画面矩形内的 CSS 坐标（相对矩形原点）。
 *
 * cover 取缩放系数 max（画面充满矩形、溢出居中裁掉），contain 取 min
 * （画面完整居中、留黑边）；与 canvas 的 object-cover/固有尺寸语义一致。
 * 任一尺寸非法（≤0）或坐标非数值返回 null，调用方按「无法显示」忽略。
 */
export function mapPhonePointToRect(
  x: number,
  y: number,
  phone: { width: number; height: number },
  rect: { width: number; height: number },
  mode: PhonePointerFitMode,
): { x: number; y: number } | null {
  if (
    phone.width <= 0 ||
    phone.height <= 0 ||
    rect.width <= 0 ||
    rect.height <= 0 ||
    !Number.isFinite(x) ||
    !Number.isFinite(y)
  ) {
    return null;
  }
  const scale =
    mode === "cover"
      ? Math.max(rect.width / phone.width, rect.height / phone.height)
      : Math.min(rect.width / phone.width, rect.height / phone.height);
  const offsetX = (rect.width - phone.width * scale) / 2;
  const offsetY = (rect.height - phone.height * scale) / 2;
  return { x: offsetX + x * scale, y: offsetY + y * scale };
}

/**
 * 只画 AI 会话（sandbox-<sessionId>）的指针；桌面用户自注入（desktop-host）
 * 不画——用户有真实光标，画出来反而干扰。
 */
export function isSandboxClient(client: string): boolean {
  return client.startsWith("sandbox-");
}

/** 指针移动的过渡时长：平滑跟手又不拖沓。 */
export const POINTER_MOVE_MS = 120;
/** swipe 先快移到起点（这一段固定时长），再按动作时长滑向终点。 */
export const SWIPE_TO_START_MS = 80;
/** swipe 终点段时长按动作 ms 夹在此区间；动作缺时长时用缺省值。 */
export const SWIPE_MIN_MS = 80;
export const SWIPE_MAX_MS = 300;
export const SWIPE_DEFAULT_MS = 200;

/** swipe 终点段时长：动作 ms 夹在 80–300ms，缺失或非法用 200ms。 */
export function swipeDurationMs(ms: number | undefined): number {
  if (ms === undefined || !Number.isFinite(ms)) return SWIPE_DEFAULT_MS;
  return Math.min(Math.max(ms, SWIPE_MIN_MS), SWIPE_MAX_MS);
}

/** 涟漪动画时长：长按更久更醒目。 */
export const RIPPLE_MS = 450;
export const LONG_PRESS_RIPPLE_MS = 700;
