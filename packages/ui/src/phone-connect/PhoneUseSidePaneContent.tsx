import { memo } from "react";
import { SmartphoneIcon } from "lucide-react";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { usePhoneConnect } from "@/hooks/usePhoneConnect.js";
import { usePhoneStreamDecoder } from "@/phone-connect/usePhoneStreamDecoder.js";

/**
 * 「正在操作手机」侧边 Tab 的内容（只观看）。
 *
 * Tab 只在 AI 会话持有手机控制权期间存在（useAppPanels 按 controlOwner 建/删），
 * 因此挂载即消费画面流（openStream 计数驱动 Host watcher），面板折叠或切走时
 * 内容保活——对齐 browser-use 的 webview：用户点开 Tab 看到的总是当前画面。
 * 唯一的动作入口是关 Tab（先 revokeSandboxControl 夺权再删壳），这里不提供
 * 任何注入路径：canvas 不挂 pointer 处理且整层禁用指针事件。控制权归属是
 * daemon 的全局事实，直接订阅服务即可，无需宿主透传 tab 字段。
 */
export const PhoneUseSidePaneContent = memo(function PhoneUseSidePaneContent() {
  const { intl } = useZCodeIntl();
  const service = useOptionalServices()?.phoneConnectService;
  const { status } = usePhoneConnect();
  const stream = status.streaming ? status.stream : undefined;

  // 挂载即开流：tab 的存在本身就意味着 AI 正在控制手机，不存在「打开才连」的阶段。
  const { canvasRef, hasFrame, decodeError } = usePhoneStreamDecoder({
    open: Boolean(service),
    service,
    codec: stream?.codec,
    width: stream?.width,
    height: stream?.height,
  });

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-3">
      <div
        role="note"
        className="flex items-start gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-ui-sm"
      >
        <SmartphoneIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-foreground-subtle" />
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="text-foreground">
            {intl.formatMessage({ id: "phoneUse.viewOnlyHint" })}
          </span>
          <span className="text-foreground-subtle">
            {intl.formatMessage({ id: "phoneUse.closeHint" })}
          </span>
        </span>
      </div>
      <div className="relative flex min-h-0 flex-1 items-center justify-center rounded-xl border border-border bg-black/80 p-2">
        <canvas
          ref={canvasRef}
          data-testid="phone-use-screen"
          className="pointer-events-none max-h-full max-w-full touch-none select-none"
        />
        {decodeError ? (
          <div
            role="alert"
            className="absolute inset-x-2 top-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-ui-sm break-words text-foreground"
          >
            {decodeError}
          </div>
        ) : null}
        {!hasFrame ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-xl bg-black/60 text-ui-sm text-white/90">
            {intl.formatMessage({ id: "phoneConnect.waitingFrame" })}
          </div>
        ) : null}
      </div>
    </div>
  );
});
