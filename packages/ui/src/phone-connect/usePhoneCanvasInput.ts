import { useCallback, useRef, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import type { PhoneConnectInputAction } from "@zcode/services";

/** tap 与 swipe 的判定阈值：位移（canvas 显示像素）与按压时长。 */
const SWIPE_DISTANCE_PX = 10;
const LONG_PRESS_MS = 500;
const MAX_INPUT_MS = 2_000;

interface PointerSequence {
  id: number;
  startX: number;
  startY: number;
  startClientX: number;
  startClientY: number;
  startAt: number;
}

/** canvas 上的指针手势序列判定：位移大 → swipe；按住超阈值 → long-press；否则 tap。 */
export function usePhoneCanvasInput(options: {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  /** 触控映射目标宽高：手机原始显示分辨率，不是预览编码流分辨率。 */
  width?: number;
  height?: number;
  locked: boolean;
  input: (action: PhoneConnectInputAction) => Promise<void>;
}): {
  onPointerDown: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
  onPointerCancel: () => void;
} {
  const { canvasRef, width, height, locked, input } = options;
  // pointer 序列的中间态走 ref：注入判定不需要重渲染。
  const pointerRef = useRef<PointerSequence | null>(null);

  /** canvas 显示坐标 → 手机原始显示像素坐标，并限制在显示边界内。 */
  const toPhonePoint = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const canvas = canvasRef.current;
      if (!canvas || !width || !height) return null;
      if (width <= 0 || height <= 0) return null;
      const rect = canvas.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return null;
      const x = Math.round(((clientX - rect.left) / rect.width) * width);
      const y = Math.round(((clientY - rect.top) / rect.height) * height);
      return {
        x: Math.min(Math.max(x, 0), width - 1),
        y: Math.min(Math.max(y, 0), height - 1),
      };
    },
    [canvasRef, width, height],
  );

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      if (locked) return;
      const point = toPhonePoint(event.clientX, event.clientY);
      if (!point) return;
      event.preventDefault();
      canvasRef.current?.setPointerCapture(event.pointerId);
      pointerRef.current = {
        id: event.pointerId,
        startX: point.x,
        startY: point.y,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startAt: Date.now(),
      };
    },
    [locked, toPhonePoint, canvasRef],
  );

  const onPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      const gesture = pointerRef.current;
      pointerRef.current = null;
      if (locked || !gesture || gesture.id !== event.pointerId) return;
      const point = toPhonePoint(event.clientX, event.clientY);
      if (!point) return;
      // 位移阈值用显示像素（CSS px），与手机原始显示分辨率无关。
      const displayDistance = Math.hypot(
        event.clientX - gesture.startClientX,
        event.clientY - gesture.startClientY,
      );
      const elapsed = Date.now() - gesture.startAt;
      if (displayDistance >= SWIPE_DISTANCE_PX) {
        void input({
          kind: "swipe",
          x1: gesture.startX,
          y1: gesture.startY,
          x2: point.x,
          y2: point.y,
          ms: Math.max(80, Math.min(elapsed, 800)),
        });
      } else if (elapsed >= LONG_PRESS_MS) {
        void input({
          kind: "long-press",
          x: gesture.startX,
          y: gesture.startY,
          ms: Math.min(Math.max(elapsed, LONG_PRESS_MS), MAX_INPUT_MS),
        });
      } else {
        void input({ kind: "tap", x: gesture.startX, y: gesture.startY });
      }
    },
    [locked, toPhonePoint, input],
  );

  const onPointerCancel = useCallback(() => {
    pointerRef.current = null;
  }, []);

  return { onPointerDown, onPointerUp, onPointerCancel };
}
