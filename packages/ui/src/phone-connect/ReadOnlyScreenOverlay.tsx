import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createReadOnlyOverlayController } from "@/phone-connect/readOnlyOverlayController.js";

/**
 * 只读画面的「此画面只读」遮罩（手机画面预览与浏览器画面预览共用）。
 *
 * 放在画布容器内使用：画布自身禁用指针事件收不到悬停/按压，这层透明命中层
 * 覆盖整个画面负责收集鼠标悬停与触摸按住并驱动遮罩显隐；触摸规则与 1 秒
 * 收尾见 readOnlyOverlayController。长按不呼出系统菜单：拦截 contextmenu，
 * 禁文本选择并禁 iOS 长按呼出；touch-pan-y 保留从画面区域竖向滚动手势
 * （滚动被浏览器接管时以 pointercancel 中断按住，按松开规则收尾）。
 */
export function ReadOnlyScreenOverlay({ label }: { label: string }) {
  const [controller] = useState(() => createReadOnlyOverlayController());
  const [visible, setVisible] = useState(() => controller.isVisible());
  // onChange 返回 { dispose }；React 卸载回调要函数本身，取引用即可。
  useEffect(() => controller.onChange(setVisible).dispose, [controller]);
  useEffect(
    () => () => {
      controller.dispose();
    },
    [controller],
  );
  // 多指触摸只按第一指计时：全部手指离开才按 1 秒规则收尾。
  const activePointersRef = useRef(new Set<number>());

  const handlePointerEnter = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.pointerType !== "mouse") return;
    controller.hoverStart();
  };
  const handlePointerLeave = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.pointerType === "mouse") controller.hoverEnd();
  };
  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.pointerType === "mouse") return;
    // 捕获指针：手指移出画面也能收到松开/取消，1 秒规则不漏。
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // 指针已失效：松开事件由下一次交互收尾，遮罩不会卡死。
    }
    if (activePointersRef.current.size === 0) controller.pressStart(event.timeStamp);
    activePointersRef.current.add(event.pointerId);
  };
  const handlePointerEnd = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.pointerType === "mouse") return;
    if (!activePointersRef.current.delete(event.pointerId)) return;
    if (activePointersRef.current.size === 0) controller.pressEnd(event.timeStamp);
  };

  return (
    <>
      <div
        data-testid="read-only-screen-overlay-target"
        aria-hidden="true"
        className="pointer-events-auto absolute inset-0 touch-pan-y select-none"
        style={{ WebkitTouchCallout: "none" }}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        onPointerDown={handlePointerDown}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        onContextMenu={(event) => {
          // 长按/右键不呼出系统菜单：此画面只读，遮罩提示是唯一反馈。
          event.preventDefault();
        }}
      />
      {visible ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-xl bg-black/60 text-ui-sm font-medium text-white/95">
          {label}
        </div>
      ) : null}
    </>
  );
}
