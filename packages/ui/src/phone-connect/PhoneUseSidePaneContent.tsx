import { memo } from "react";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { usePhoneConnect } from "@/hooks/usePhoneConnect.js";
import { PhonePointerOverlay } from "@/phone-connect/PhonePointerOverlay.js";
import { ReadOnlyScreenOverlay } from "@/phone-connect/ReadOnlyScreenOverlay.js";
import { usePhoneStreamDecoder } from "@/phone-connect/usePhoneStreamDecoder.js";
import { LOCAL_PHONE_PREVIEW_FPS } from "@/phone-connect/phonePreviewFrameThrottle.js";

/**
 * 「正在操作手机」侧边 Tab 的内容（只观看）。
 *
 * Tab 只在 AI 会话持有手机控制权期间存在（useAppPanels 按 controlOwner 建/删），
 * 但预览画面只在侧栏展开、当前选中此 Tab 且页面/窗口可见时订阅；隐藏即断开
 * 预览连接、释放解码并清空旧画面，不影响 AI 与手机的控制会话。
 * 唯一的动作入口是关 Tab（先 revokeSandboxControl 夺权再删壳），这里不提供
 * 任何注入路径：canvas 不挂 pointer 处理且整层禁用指针事件。控制权归属是
 * daemon 的全局事实，直接订阅服务即可，无需宿主透传 tab 字段。
 */
export const PhoneUseSidePaneContent = memo(function PhoneUseSidePaneContent({
  visible,
}: {
  visible: boolean;
}) {
  const { intl } = useZCodeIntl();
  const service = useOptionalServices()?.phoneConnectService;
  const view = usePhoneConnect();
  const { status } = view;
  const stream = status.streaming ? status.stream : undefined;
  // AI 指针可视化：只有 AI 会话持控制权时画（daemon 事件链路自带 client 过滤，
  // 这里再按归属收一次口，避免归属刷新间隙误画）。
  const sandboxOwned = status.controlOwner?.startsWith("sandbox-") ?? false;

  const { canvasRef, hasFrame, decodeError } = usePhoneStreamDecoder({
    open: visible,
    service,
    codec: stream?.codec,
    width: stream?.width,
    height: stream?.height,
    // 桌面 AI 只读侧边预览与本地手机面板一致：原始流解码后最多 6fps 刷新画布。
    localMaxFps: LOCAL_PHONE_PREVIEW_FPS,
  });

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-3">
      {/* 画面完整显示在预览区内：保持手机画面比例等比缩放，不裁切画面，放不满的区域留黑边；overflow-hidden 让圆角裁齐容器。 */}
      <div className="relative min-h-40 flex-1 overflow-hidden rounded-xl border border-border bg-black/80">
        <canvas
          ref={canvasRef}
          data-testid="phone-use-screen"
          className="pointer-events-none h-full w-full object-contain touch-none select-none"
        />
        {/* AI 的虚拟指针与点击/滑动反馈：画面按 object-contain 完整居中显示，坐标按 contain 换算。 */}
        <PhonePointerOverlay
          service={service}
          enabled={sandboxOwned}
          phoneWidth={status.display?.width ?? stream?.width}
          phoneHeight={status.display?.height ?? stream?.height}
          mode="contain"
        />
        {decodeError ? (
          <div
            role="alert"
            className="absolute inset-x-2 top-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-ui-sm break-words text-foreground"
          >
            {decodeError}
          </div>
        ) : null}
        {!visible || !hasFrame ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-xl bg-black/60 text-ui-sm text-white/90">
            {intl.formatMessage({ id: "phoneConnect.waitingFrame" })}
          </div>
        ) : null}
        <ReadOnlyScreenOverlay label={intl.formatMessage({ id: "phoneConnect.readOnlyView" })} />
      </div>
    </div>
  );
});
