/**
 * 只读画面的「此画面只读」遮罩状态机（手机画面预览与浏览器画面预览共用）。
 *
 * 规则（docs/specs/browser-use-preview-stream.md「只读遮罩」）：
 * - 鼠标：悬停即显示，移开即消失；
 * - 触摸/笔：按下即显示，松开时按下不满 1 秒补满 1 秒后消失、已满 1 秒立即消失，
 *   系统中断按松开处理；重复按下重置计时并取消未到的隐藏；
 * - 悬停与按住并存时以按住为准，两者都结束才隐藏。
 */
export const READ_ONLY_OVERLAY_HOLD_MS = 1000;

/** 已调度的隐藏任务句柄：可取消（重复按下/悬停接管时用）。 */
export interface ReadOnlyOverlayScheduledHide {
  cancel(): void;
}

/** 定时调度抽象：组件用 setTimeout，测试注入手动时钟精确断言补满 1 秒。 */
export type ReadOnlyOverlaySchedule = (
  fn: () => void,
  delayMs: number,
) => ReadOnlyOverlayScheduledHide;

const defaultSchedule: ReadOnlyOverlaySchedule = (fn, delayMs) => {
  const timer = setTimeout(fn, delayMs);
  return {
    cancel: () => {
      clearTimeout(timer);
    },
  };
};

export interface ReadOnlyOverlayController {
  /** 鼠标指针进入画面。 */
  hoverStart(): void;
  /** 鼠标指针离开画面。 */
  hoverEnd(): void;
  /** 触摸/笔按下（now 与 pressEnd 须同一时钟，组件用事件 timeStamp）。 */
  pressStart(now: number): void;
  /** 触摸/笔松开或被系统中断（滚动接管/取消）。 */
  pressEnd(now: number): void;
  isVisible(): boolean;
  onChange(listener: (visible: boolean) => void): { dispose(): void };
  dispose(): void;
}

export function createReadOnlyOverlayController(options?: {
  holdMs?: number;
  schedule?: ReadOnlyOverlaySchedule;
}): ReadOnlyOverlayController {
  const holdMs = options?.holdMs ?? READ_ONLY_OVERLAY_HOLD_MS;
  const schedule = options?.schedule ?? defaultSchedule;

  let hovered = false;
  let pressStartAt: number | null = null;
  let pendingHide: ReadOnlyOverlayScheduledHide | null = null;
  let visible = false;
  let disposed = false;
  const listeners = new Set<(visible: boolean) => void>();

  const setVisible = (next: boolean): void => {
    if (disposed || next === visible) return;
    visible = next;
    for (const listener of Array.from(listeners)) listener(visible);
  };

  const cancelPendingHide = (): void => {
    pendingHide?.cancel();
    pendingHide = null;
  };

  return {
    hoverStart() {
      if (disposed) return;
      hovered = true;
      // 悬停接管：取消未到的隐藏，遮罩随悬停保持。
      cancelPendingHide();
      setVisible(true);
    },
    hoverEnd() {
      if (disposed) return;
      hovered = false;
      if (pressStartAt === null) {
        cancelPendingHide();
        setVisible(false);
      }
    },
    pressStart(now) {
      if (disposed) return;
      cancelPendingHide();
      pressStartAt = now;
      setVisible(true);
    },
    pressEnd(now) {
      if (disposed || pressStartAt === null) return;
      const elapsed = Math.max(0, now - pressStartAt);
      pressStartAt = null;
      cancelPendingHide();
      if (elapsed >= holdMs) {
        if (!hovered) setVisible(false);
        return;
      }
      // 不满 1 秒补满 1 秒：从按下时刻起算，到点才隐藏。
      pendingHide = schedule(() => {
        pendingHide = null;
        if (!hovered && pressStartAt === null) setVisible(false);
      }, holdMs - elapsed);
    },
    isVisible: () => visible,
    onChange(listener) {
      listeners.add(listener);
      return {
        dispose: () => {
          listeners.delete(listener);
        },
      };
    },
    dispose() {
      cancelPendingHide();
      hovered = false;
      pressStartAt = null;
      // 先回到不可见（通知仍在册的监听者）再封口：卸载路径上残留的显示状态不外泄。
      setVisible(false);
      disposed = true;
      listeners.clear();
    },
  };
}
