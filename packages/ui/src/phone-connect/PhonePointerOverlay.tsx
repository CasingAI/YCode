import { memo, useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { PhoneConnectStreamEvent } from "@zcode/services";
import {
  LONG_PRESS_RIPPLE_MS,
  POINTER_MOVE_MS,
  RIPPLE_MS,
  SWIPE_TO_START_MS,
  isSandboxClient,
  phonePointToOverlayPercent,
  swipeDurationMs,
  type PhonePointerFitMode,
  type PhonePointerOverlayGeometry,
} from "@/phone-connect/phonePointerOverlayModel.js";

/** 覆盖层内的指针箭头与涟漪：状态一律存手机显示坐标，渲染时换算百分比。 */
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
 * AI 会话（`sandbox-*`）持控制权时显示，桌面用户自注入不画。AI 的点击编排
 * 不先移指针，`input` 事件自身也要驱动光标位置：tap/long-press 直接把光标
 * 挪到落点并播涟漪，swipe 先快移到起点再按动作时长滑向终点、起终点各一个
 * 涟漪；text/key/nav 无坐标（预览链路不广播输入内容），忽略。
 * 状态存手机显示坐标，位置用相对容器的百分比（left/top）表达，并由
 * ResizeObserver 跟踪容器/画布尺寸变化重算：窗口或面板拉伸后指针仍贴在
 * 画面里的同一手机位置，不会偏离。整层 pointer-events-none，不影响触控与只读遮罩。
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
  // 当前几何：容器与画面参照矩形，随 ResizeObserver 更新，渲染时据此算百分比。
  const [geometry, setGeometry] = useState<PhonePointerOverlayGeometry | null>(null);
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
      // 首次出现就位即可，不从 (0,0) 滑入。
      const movePointer = (x: number, y: number, durationMs: number): void => {
        setPointer((previous) =>
          previous === null ? { x, y, durationMs: 0 } : { x, y, durationMs },
        );
      };
      if (event.type === "pointer") {
        movePointer(event.x, event.y, POINTER_MOVE_MS);
        return;
      }
      if (event.kind === "tap" || event.kind === "long-press") {
        if (event.x === undefined || event.y === undefined) return;
        movePointer(event.x, event.y, POINTER_MOVE_MS);
        addRipple(event.x, event.y, event.kind === "long-press");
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
        const x1 = event.x1;
        const y1 = event.y1;
        const x2 = event.x2;
        const y2 = event.y2;
        const toEndMs = swipeDurationMs(event.ms);
        movePointer(x1, y1, SWIPE_TO_START_MS);
        addRipple(x1, y1, false);
        scheduleTimer(() => {
          movePointer(x2, y2, toEndMs);
          addRipple(x2, y2, false);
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

  // 跟踪容器与画面参照矩形的尺寸变化：画布随窗口/面板拉伸时重算百分比，
  // 指针与涟漪跟着画面走，不会停在旧像素位置。
  useEffect(() => {
    const root = rootRef.current;
    if (root === null) return;
    const measure = (): void => {
      const rootRect = root.getBoundingClientRect();
      const targetElement = targetRef?.current ?? root;
      const targetRect = targetElement.getBoundingClientRect();
      const next: PhonePointerOverlayGeometry = {
        container: { width: rootRect.width, height: rootRect.height },
        target: {
          width: targetRect.width,
          height: targetRect.height,
          offsetX: targetRect.left - rootRect.left,
          offsetY: targetRect.top - rootRect.top,
        },
      };
      setGeometry((previous) =>
        previous !== null &&
        previous.container.width === next.container.width &&
        previous.container.height === next.container.height &&
        previous.target.width === next.target.width &&
        previous.target.height === next.target.height &&
        previous.target.offsetX === next.target.offsetX &&
        previous.target.offsetY === next.target.offsetY
          ? previous
          : next,
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    const targetElement = targetRef?.current;
    if (targetElement && targetElement !== root) observer.observe(targetElement);
    return () => observer.disconnect();
  }, [targetRef]);

  // 控制权交还/面板失效即收掉指针与未完成的动画，不留残影。
  useEffect(() => {
    if (!enabled) {
      setPointer(null);
      setRipples([]);
      clearTimers();
    }
  }, [enabled, clearTimers]);
  useEffect(() => clearTimers, [clearTimers]);

  const percentAt = (x: number, y: number): { left: number; top: number } | null => {
    if (geometry === null) return null;
    const phone = { width: phoneWidth ?? 0, height: phoneHeight ?? 0 };
    // cover 的参照矩形就是容器自身（canvas 铺满容器、object-cover 裁剪）。
    const target =
      mode === "cover"
        ? { ...geometry.container, offsetX: 0, offsetY: 0 }
        : geometry.target;
    return phonePointToOverlayPercent(x, y, phone, { container: geometry.container, target }, mode);
  };
  const pointerPercent = enabled && pointer !== null ? percentAt(pointer.x, pointer.y) : null;

  return (
    <div
      ref={rootRef}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 overflow-hidden"
    >
      {enabled
        ? ripples.map((ripple) => {
            const percent = percentAt(ripple.x, ripple.y);
            if (percent === null) return null;
            return (
              <div
                key={ripple.id}
                className="phone-pointer-ripple absolute rounded-full border border-white/90 bg-white/25"
                style={
                  {
                    left: `${percent.left}%`,
                    top: `${percent.top}%`,
                    width: RIPPLE_DIAMETER_PX,
                    height: RIPPLE_DIAMETER_PX,
                    marginLeft: -RIPPLE_DIAMETER_PX / 2,
                    marginTop: -RIPPLE_DIAMETER_PX / 2,
                    "--phone-pointer-ripple-ms": `${
                      ripple.long ? LONG_PRESS_RIPPLE_MS : RIPPLE_MS
                    }ms`,
                  } as React.CSSProperties
                }
              />
            );
          })
        : null}
      {enabled && pointer !== null && pointerPercent !== null ? (
        <div
          className="absolute will-change-[left,top]"
          style={{
            left: `${pointerPercent.left}%`,
            top: `${pointerPercent.top}%`,
            transform: `translate(${(-ARROW_TIP.x * ARROW_SIZE) / 20}px, ${(-ARROW_TIP.y * ARROW_SIZE) / 20}px)`,
            transition:
              pointer.durationMs > 0
                ? `left ${pointer.durationMs}ms ease-out, top ${pointer.durationMs}ms ease-out`
                : undefined,
          }}
        >
          <svg className="block drop-shadow-md" width={ARROW_SIZE} height={ARROW_SIZE} viewBox="0 0 20 20">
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
