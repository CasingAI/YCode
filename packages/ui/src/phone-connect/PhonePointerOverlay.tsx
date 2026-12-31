import { memo, useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { PhoneConnectStreamEvent } from "@zcode/services";
import {
  LONG_PRESS_RIPPLE_MS,
  POINTER_MOVE_MS,
  RIPPLE_MS,
  SWIPE_TO_START_MS,
  isSandboxClient,
  mapPhonePointToRect,
  swipeDurationMs,
  type PhonePointerFitMode,
} from "@/phone-connect/phonePointerOverlayModel.js";

/** 覆盖层内的指针箭头与涟漪（CSS 坐标已换算好）。 */
interface PointerMarker {
  x: number;
  y: number;
  durationMs: number;
}
interface RippleMarker {
  id: number;
  x: number;
  y: number;
  long: boolean;
}

/** 箭头大小与笔尖在 viewBox 里的位置：定位时把箭头尖端对到指针坐标上。 */
const ARROW_SIZE = 22;
const ARROW_TIP = { x: 4, y: 1.5 };
/** 涟漪圆的直径。 */
const RIPPLE_DIAMETER_PX = 28;

/** 与手机互联服务的事件签名一致的最小接口，便于测试注入桩。 */
type PointerEventSource = {
  onPointerEvent(listener: (event: PhoneConnectStreamEvent) => void): { dispose(): void };
};

/**
 * AI 指针覆盖层：在手机画面预览上实时显示 AI 的虚拟指针与点击/滑动反馈。
 *
 * 数据来自 daemon 的 kind=4 事件帧（Host 经 `onPointerEvent` 透传）；只在
 * AI 会话（`sandbox-*`）持控制权时渲染，桌面用户自注入不画。AI 的点击编排
 * 不先移指针，`input` 事件自身也要驱动光标位置：tap/long-press 直接把光标
 * 挪到落点并播涟漪，swipe 先快移到起点再按动作时长滑向终点、起终点各一个
 * 涟漪；text/key/nav 无坐标（预览链路不广播输入内容），忽略。
 * 整层 pointer-events-none，不影响触控与只读遮罩。
 */
export const PhonePointerOverlay = memo(function PhonePointerOverlay({
  service,
  enabled,
  phoneWidth,
  phoneHeight,
  mode,
  targetRef,
}: {
  service?: PointerEventSource;
  enabled: boolean;
  /** 坐标锚点：手机原始显示分辨率，兜底流分辨率；两者都缺时不画。 */
  phoneWidth?: number;
  phoneHeight?: number;
  mode: PhonePointerFitMode;
  /** contain 模式的画面矩形参照（对话框的 canvas）；缺省用覆盖层容器自身。 */
  targetRef?: RefObject<HTMLElement | null>;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [pointer, setPointer] = useState<PointerMarker | null>(null);
  const [ripples, setRipples] = useState<RippleMarker[]>([]);
  // 事件处理读取最新 props 走 ref：订阅只挂一次，不随尺寸/模式变化重挂。
  const latest = useRef({ enabled, phoneWidth, phoneHeight, mode, targetRef });
  latest.current = { enabled, phoneWidth, phoneHeight, mode, targetRef };
  const timersRef = useRef(new Set<ReturnType<typeof setTimeout>>());
  const nextRippleId = useRef(0);

  const scheduleTimer = useCallback((fn: () => void, ms: number): void => {
    const timer = setTimeout(() => {
      timersRef.current.delete(timer);
      fn();
    }, ms);
    timersRef.current.add(timer);
  }, []);

  const clearTimers = useCallback((): void => {
    for (const timer of timersRef.current) clearTimeout(timer);
    timersRef.current.clear();
  }, []);

  const addRipple = useCallback(
    (x: number, y: number, long: boolean): void => {
      const id = nextRippleId.current;
      nextRippleId.current += 1;
      setRipples((current) => [...current, { id, x, y, long }]);
      scheduleTimer(
        () => setRipples((current) => current.filter((ripple) => ripple.id !== id)),
        long ? LONG_PRESS_RIPPLE_MS : RIPPLE_MS,
      );
    },
    [scheduleTimer],
  );

  const handleEvent = useCallback(
    (event: PhoneConnectStreamEvent): void => {
      const state = latest.current;
      if (!state.enabled || !isSandboxClient(event.client)) return;
      const root = rootRef.current;
      if (root === null) return;
      const containerRect = root.getBoundingClientRect();
      const targetRect = state.targetRef?.current?.getBoundingClientRect() ?? containerRect;
      const phone = { width: state.phoneWidth ?? 0, height: state.phoneHeight ?? 0 };
      const rect = { width: targetRect.width, height: targetRect.height };
      const originX = targetRect.left - containerRect.left;
      const originY = targetRect.top - containerRect.top;
      const toCss = (x: number, y: number): { x: number; y: number } | null => {
        const point = mapPhonePointToRect(x, y, phone, rect, state.mode);
        return point === null ? null : { x: originX + point.x, y: originY + point.y };
      };
      // 首次出现就位即可，不从 (0,0) 滑入。
      const movePointer = (point: { x: number; y: number }, durationMs: number): void => {
        setPointer((previous) =>
          previous === null ? { ...point, durationMs: 0 } : { ...point, durationMs },
        );
      };
      if (event.type === "pointer") {
        const point = toCss(event.x, event.y);
        if (point !== null) movePointer(point, POINTER_MOVE_MS);
        return;
      }
      if (event.kind === "tap" || event.kind === "long-press") {
        if (event.x === undefined || event.y === undefined) return;
        const point = toCss(event.x, event.y);
        if (point === null) return;
        movePointer(point, POINTER_MOVE_MS);
        addRipple(point.x, point.y, event.kind === "long-press");
        return;
      }
      if (event.kind === "swipe") {
        if (
          event.x1 === undefined ||
          event.y1 === undefined ||
          event.x2 === undefined ||
          event.y2 === undefined
        ) {
          return;
        }
        const start = toCss(event.x1, event.y1);
        const end = toCss(event.x2, event.y2);
        if (start === null || end === null) return;
        const toEndMs = swipeDurationMs(event.ms);
        movePointer(start, SWIPE_TO_START_MS);
        addRipple(start.x, start.y, false);
        scheduleTimer(() => {
          movePointer(end, toEndMs);
          addRipple(end.x, end.y, false);
        }, SWIPE_TO_START_MS);
      }
      // text/key/nav 无坐标：不画指针也不播反馈（预览链路不广播输入内容）。
    },
    [addRipple, scheduleTimer],
  );

  useEffect(() => {
    if (!service) return;
    return service.onPointerEvent(handleEvent).dispose;
  }, [service, handleEvent]);

  // 控制权交还/面板失效即收掉指针与未完成的动画，不留残影。
  useEffect(() => {
    if (!enabled) {
      setPointer(null);
      setRipples([]);
      clearTimers();
    }
  }, [enabled, clearTimers]);
  useEffect(() => clearTimers, [clearTimers]);

  if (!enabled) return null;
  return (
    <div
      ref={rootRef}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 overflow-hidden"
    >
      {ripples.map((ripple) => (
        <div
          key={ripple.id}
          className="phone-pointer-ripple absolute rounded-full border border-white/90 bg-white/25"
          style={
            {
              left: ripple.x,
              top: ripple.y,
              width: RIPPLE_DIAMETER_PX,
              height: RIPPLE_DIAMETER_PX,
              marginLeft: -RIPPLE_DIAMETER_PX / 2,
              marginTop: -RIPPLE_DIAMETER_PX / 2,
              "--phone-pointer-ripple-ms": `${ripple.long ? LONG_PRESS_RIPPLE_MS : RIPPLE_MS}ms`,
            } as React.CSSProperties
          }
        />
      ))}
      {pointer ? (
        <div
          className="absolute top-0 left-0 will-change-transform"
          style={{
            transform: `translate3d(${pointer.x}px, ${pointer.y}px, 0)`,
            transition:
              pointer.durationMs > 0 ? `transform ${pointer.durationMs}ms ease-out` : undefined,
          }}
        >
          <svg
            className="absolute drop-shadow-md"
            width={ARROW_SIZE}
            height={ARROW_SIZE}
            viewBox="0 0 20 20"
            style={{
              left: (-ARROW_TIP.x * ARROW_SIZE) / 20,
              top: (-ARROW_TIP.y * ARROW_SIZE) / 20,
            }}
          >
            {/* 与 AI 截图叠层一致的 macOS 风格指针：黑填充白描边。 */}
            <path
              d="M4 1.5 L4 17.2 L8.2 13.4 L10.8 19.2 L13.6 17.9 L11 12.2 L16.4 12.2 Z"
              fill="#000"
              stroke="#fff"
              strokeWidth={1.4}
              strokeLinejoin="round"
            />
          </svg>
        </div>
      ) : null}
    </div>
  );
});
