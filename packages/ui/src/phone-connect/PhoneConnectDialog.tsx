import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Smartphone } from "lucide-react";
import type { PhoneConnectDevice } from "@zcode/services";
import {
  TID_PHONE_CONNECT_DIALOG,
  TID_PHONE_CONNECT_DISCONNECT,
  TID_PHONE_CONNECT_ERROR,
  TID_PHONE_CONNECT_NAV_BACK,
  TID_PHONE_CONNECT_NAV_HOME,
  TID_PHONE_CONNECT_NAV_RECENTS,
  TID_PHONE_CONNECT_RELEASE,
  TID_PHONE_CONNECT_RETRY,
  TID_PHONE_CONNECT_RETRY_DEVICE,
  TID_PHONE_CONNECT_SCREEN,
  TID_PHONE_CONNECT_STATUS,
} from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import type { PhoneConnectView } from "@/hooks/usePhoneConnect.js";
import { PhoneConnectDeviceList } from "@/phone-connect/PhoneConnectDeviceList.js";
import { PhoneConnectGuide } from "@/phone-connect/PhoneConnectGuide.js";
import { PhoneStreamDebugPanel } from "@/phone-connect/PhoneStreamDebugPanel.js";
import {
  NavButton,
  errorHeadlineId,
  streamingStatusText,
} from "@/phone-connect/PhoneConnectPanelParts.js";
import { usePhoneStreamDecoder } from "@/phone-connect/usePhoneStreamDecoder.js";
import { usePhoneCanvasInput } from "@/phone-connect/usePhoneCanvasInput.js";

/** 桌面窗口的固定租约客户端标识（与 Host 的 PHONE_CONNECT_HOST_CLIENT 一致）。 */
const DESKTOP_HOST_CLIENT = "desktop-host";
/** 设备发现轮询间隔：mDNS 单轮发现通常 1–3 秒内出结果。 */
const DEVICE_POLL_MS = 2000;

/** 面板主区的两个页面：引导页（默认，未连接）与设备列表页。streaming 时整块被画面取代。 */
type PhoneConnectPanelPhase = "guide" | "devices";

/**
 * 手机互联面板。
 *
 * 连接优先（spec「面板交互」）：打开只显示引导页，不 spawn daemon、不搜索设备；
 * 用户点「连接手机」才开始。错误只有一个通道——Host 的 status 快照
 * （state==="error"），设备区不自建第二份错误状态，避免
 * 「服务启动失败」与「正在搜索设备…」同时出现的矛盾态。
 *
 * 纯展示 + 流消费：状态来自 usePhoneConnect（窗口 Host），画面经 service.onVideo
 * → PhoneScreenDecoder → canvas。关闭面板只断流（closeStream），**不**停止投屏
 * 会话——面板显隐与后端会话解耦（spec「YCode 集成」）。
 */
export function PhoneConnectDialog({
  open,
  onOpenChange,
  view,
  onOpenSettings,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  view: PhoneConnectView;
  /** 引导页「去设置」：登录/切换账号在设置页账号管理卡完成，跳转由调用方决定。 */
  onOpenSettings: () => void;
}) {
  const { intl } = useZCodeIntl();
  const service = useOptionalServices()?.phoneConnectService;
  const { status } = view;
  const errorMessage = status.error
    ? intl.formatMessage({ id: errorHeadlineId(status.errorCode) })
    : null;

  const stream = status.streaming ? status.stream : undefined;
  const streamCodec = stream?.codec;
  const streamWidth = stream?.width;
  const streamHeight = stream?.height;
  // 触控坐标以手机原始显示分辨率映射；预览编码分辨率只用于解码绘制。
  const displayWidth = status.display?.width ?? streamWidth;
  const displayHeight = status.display?.height ?? streamHeight;
  // 旧版 daemon 不返回 control 字段（undefined）时保持兼容不限制；null 表示
  // 新版 daemon 当前无活跃租约，本窗口同样没有控制权。
  const inputLockedByOwner =
    status.controlOwner !== undefined && status.controlOwner !== DESKTOP_HOST_CLIENT;

  const [streamRequested, setStreamRequested] = useState(false);
  const { canvasRef, hasFrame, decodeError } = usePhoneStreamDecoder({
    // 只有面板打开且确实进入画面等待/显示阶段才订阅；引导页、设备列表页不占连接。
    // 页面/窗口切到后台由 hook 内部统一断开。
    open: open && (Boolean(stream) || streamRequested),
    service,
    codec: streamCodec,
    width: streamWidth,
    height: streamHeight,
  });
  const { onPointerDown, onPointerUp, onPointerCancel } = usePhoneCanvasInput({
    canvasRef,
    width: displayWidth,
    height: displayHeight,
    locked: inputLockedByOwner,
    input: view.input,
  });

  const inputErrorText = view.inputError
    ? view.inputError.includes("busy")
      ? intl.formatMessage({ id: "phoneConnect.error.busy" })
      : intl.formatMessage({ id: "phoneConnect.inputError" }, { detail: view.inputError })
    : null;

  // 设备列表数据归面板自管；**错误不在这里落第二份**——Host 会把失败写入
  // status（state=error），错误卡片按 status 渲染，保证全面板单一错误通道。
  const [phase, setPhase] = useState<PhoneConnectPanelPhase>("guide");
  const [connecting, setConnecting] = useState(false);
  const [connectAttempted, setConnectAttempted] = useState(false);
  const [devices, setDevices] = useState<PhoneConnectDevice[]>([]);
  // mirror-start 失败的重连目标：横幅「重试」= 重连这台设备（不是重新搜索）。
  const lastAttemptedDeviceRef = useRef<PhoneConnectDevice | null>(null);

  /** 连接 = ensureDaemon + 设备搜索；成功进设备列表页，失败由错误卡片呈现。 */
  const connect = useCallback(async () => {
    setConnecting(true);
    setConnectAttempted(true);
    try {
      setDevices(await view.listDevices());
      setPhase("devices");
    } catch {
      // 失败原因已由 Host 写入 status；这里不落第二份错误态。
    } finally {
      setConnecting(false);
    }
  }, [view.listDevices]);

  // 打开面板：回到引导页 + 查询账号状态。刻意不自动搜设备/启动服务。
  useEffect(() => {
    if (!open) {
      setStreamRequested(false);
      return;
    }
    setPhase("guide");
    setConnectAttempted(false);
    setStreamRequested(false);
    void view.refreshAccount();
  }, [open, view.refreshAccount]);

  // 从设备列表发起投屏：先进入画面等待态并订阅 watcher，meta 到达后才能显示画面。
  const requestMirror = useCallback(
    (target: string) => {
      setStreamRequested(true);
      void view.startMirror(target);
    },
    [view.startMirror],
  );

  // 投屏启动失败（status 落回错误态）或画面已建立时收起临时等待标记；
  // 不能只依赖 startMirror 返回，因为会话协商与 meta 到达发生在其后。
  useEffect(() => {
    if (!streamRequested) return;
    if (stream) {
      setStreamRequested(false);
    } else if (!view.pending && status.state === "error") {
      setStreamRequested(false);
    }
  }, [streamRequested, stream, view.pending, status.state]);

  // 扫码登录成功 → 刷新账号状态（未登录 → 已登录）。
  useEffect(() => {
    if (view.login.phase === "success") void view.refreshAccount();
  }, [view.login.phase, view.refreshAccount]);

  // 设备列表页打开且未投屏：轮询 daemon 发现快照。mDNS 是渐进发现，
  // daemon 刚启动时首查常为空表——不轮询的话设备永远「搜不到」，逼用户
  // 手动刷新。查询间隔远大于 mDNS 单轮周期；失败静默（错误由 Host 状态
  // 通道呈现），保留旧列表。投屏建立后停轮询（画面取代列表）；投屏结束
  // effect 重跑立即补查一次（设备可能已变化）。
  //
  // command-failed / busy 错误横幅展示期间也暂停轮询：轮询会走 ensureDaemon，
  // 而 ensureDaemon 探测到 daemon 可达就把状态恢复成 running，会把刚展示的
  // 失败原因（手机拒绝投屏/已断开/被其他客户端占用）静默冲掉。错误由用户
  // 下一次操作（重连该设备 / 点选设备 / 返回）清除。
  const commandErrorShown =
    status.state === "error" &&
    (status.errorCode === "command-failed" || status.errorCode === "busy");
  useEffect(() => {
    if (!open || phase !== "devices" || stream || commandErrorShown) return;
    let cancelled = false;
    let inFlight = false;
    const poll = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const next = await view.listDevices();
        if (!cancelled) setDevices(next);
      } catch {
        // daemon 崩溃/重启的瞬时失败：保留旧列表，横幅由 status 事件呈现。
      } finally {
        inFlight = false;
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), DEVICE_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [open, phase, stream, commandErrorShown, view.listDevices]);

  const statusText =
    // 用户还没做任何动作时不读 status：上次失败残留的错误不该污染新面板
    // （引导页不翻旧账，徽章同理固定中性「未连接」）。
    !connectAttempted && !stream
      ? intl.formatMessage({ id: "phoneConnect.status.stopped" })
      : status.state === "running"
        ? streamingStatusText(intl, Boolean(stream))
        : status.state === "starting"
          ? intl.formatMessage({ id: "phoneConnect.status.starting" })
          : status.state === "error"
            ? intl.formatMessage({ id: "phoneConnect.status.error" })
            : intl.formatMessage({ id: "phoneConnect.status.stopped" });

  // 错误呈现按所在页面分两形态（spec「面板交互」）：引导页/连接阶段失败 =
  // 整卡（重试 = 重新连接）；设备列表页内 mirror-start 失败 = 列表上方横幅
  // （列表保留、可换设备），重试 = 重连上次选中的设备。
  const errorVisible = !stream && connectAttempted && !connecting && status.state === "error";
  const showFullErrorCard = errorVisible && phase === "guide";
  const showDevicesErrorBanner = errorVisible && phase === "devices";
  const awaitingStream = streamRequested && !stream && !errorVisible;
  const lastDevice = lastAttemptedDeviceRef.current;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid={TID_PHONE_CONNECT_DIALOG}
        className="flex max-h-[calc(100dvh-2rem)] w-[min(420px,calc(100vw-2rem))] flex-col gap-3 overflow-x-hidden overflow-y-auto"
      >
        <DialogHeader className="pr-8">
          <div className="flex items-center gap-2">
            <DialogTitle className="flex items-center gap-2 text-ui-lg font-medium text-foreground">
              <Smartphone className="size-4" aria-hidden="true" />
              {intl.formatMessage({ id: "phoneConnect.title" })}
            </DialogTitle>
            <span
              data-testid={TID_PHONE_CONNECT_STATUS}
              className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface px-2 py-0.5 text-ui-xs text-foreground-subtle"
            >
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 rounded-full",
                  !connectAttempted && !stream
                    ? "bg-foreground-subtlest"
                    : stream
                      ? "bg-success"
                      : status.state === "running"
                        ? "bg-warning"
                        : status.state === "error"
                          ? "bg-destructive"
                          : "bg-foreground-subtlest",
                )}
              />
              {statusText}
            </span>
          </div>
          <DialogDescription className="sr-only">
            {intl.formatMessage({ id: "phoneConnect.description" })}
          </DialogDescription>
        </DialogHeader>

        {stream && (inputErrorText || decodeError) ? (
          <div className="flex flex-col gap-2">
            {inputErrorText ? (
              <div
                role="alert"
                className="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-ui-sm break-words text-foreground"
              >
                {inputErrorText}
              </div>
            ) : null}
            {decodeError ? (
              <div
                role="alert"
                className="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-ui-sm break-words text-foreground"
              >
                {decodeError}
              </div>
            ) : null}
          </div>
        ) : null}

        {stream ? (
          <>
            {/* 画面以流分辨率渲染（canvas.width = 流宽），显示尺寸由容器约束。
                touch-action 关掉浏览器手势，pointer 序列完整交给注入判定。 */}
            <div className="relative flex min-h-0 flex-1 items-center justify-center rounded-xl border border-border bg-black/80 p-2">
              <canvas
                ref={canvasRef}
                data-testid={TID_PHONE_CONNECT_SCREEN}
                className={cn(
                  "max-h-[60dvh] max-w-full touch-none select-none",
                  inputLockedByOwner && "cursor-not-allowed",
                )}
                onPointerDown={onPointerDown}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerCancel}
              />
              {status.locked ? (
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-xl bg-black/60 text-ui-sm font-medium text-white">
                  {intl.formatMessage({ id: "phoneConnect.status.locked" })}
                </div>
              ) : !hasFrame ? (
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-xl bg-black/60 text-ui-sm text-white/90">
                  {intl.formatMessage({ id: "phoneConnect.waitingFrame" })}
                </div>
              ) : null}
            </div>
            {inputLockedByOwner ? (
              <p
                role="status"
                className="rounded-lg border border-border bg-surface px-3 py-2 text-ui-xs break-words text-foreground-subtle"
              >
                {status.controlOwner === null ||
                status.controlOwner === undefined ||
                status.controlOwner === ""
                  ? intl.formatMessage({ id: "phoneConnect.controlNotHeld" })
                  : intl.formatMessage(
                      { id: "phoneConnect.controlNotOwned" },
                      { owner: status.controlOwner },
                    )}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-1.5">
              <NavButton
                testId={TID_PHONE_CONNECT_NAV_BACK}
                label={intl.formatMessage({ id: "phoneConnect.nav.back" })}
                view={view}
                disabled={inputLockedByOwner}
              />
              <NavButton
                testId={TID_PHONE_CONNECT_NAV_HOME}
                label={intl.formatMessage({ id: "phoneConnect.nav.home" })}
                view={view}
                disabled={inputLockedByOwner}
              />
              <NavButton
                testId={TID_PHONE_CONNECT_NAV_RECENTS}
                label={intl.formatMessage({ id: "phoneConnect.nav.recents" })}
                view={view}
                disabled={inputLockedByOwner}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="ml-auto"
                data-testid={TID_PHONE_CONNECT_RELEASE}
                disabled={view.pending || inputLockedByOwner}
                onClick={() => void view.releaseControl()}
              >
                {intl.formatMessage({ id: "phoneConnect.releaseControl" })}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid={TID_PHONE_CONNECT_DISCONNECT}
                disabled={view.pending}
                onClick={() => {
                  // 主动停止投屏后留在设备列表（换设备/重连都在这里）；会话
                  // 中重开面板时 phase 会被初始化回 guide，直接停屏会落到
                  // 引导页——用户刚用完投屏，回设备列表才符合上下文。
                  setPhase("devices");
                  setStreamRequested(false);
                  void view.stopMirror();
                }}
              >
                {intl.formatMessage({ id: "phoneConnect.disconnect" })}
              </Button>
            </div>
            <PhoneStreamDebugPanel view={view} />
          </>
        ) : awaitingStream ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-border bg-surface px-6 py-8 text-center">
            <Loader2 className="size-5 animate-spin text-foreground-subtle" aria-hidden="true" />
            <p className="text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "phoneConnect.waitingFrame" })}
            </p>
          </div>
        ) : showFullErrorCard ? (
          <div className="flex flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-5">
            <div data-testid={TID_PHONE_CONNECT_ERROR} role="alert" className="flex flex-col gap-1">
              <p className="text-ui-sm font-medium text-destructive">{errorMessage}</p>
              {status.error ? (
                <p className="text-ui-xs break-words text-foreground-subtlest">{status.error}</p>
              ) : null}
            </div>
            <Button
              type="button"
              variant="outline"
              data-testid={TID_PHONE_CONNECT_RETRY}
              onClick={() => void connect()}
            >
              {intl.formatMessage({ id: "phoneConnect.retry" })}
            </Button>
          </div>
        ) : connecting ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-border bg-surface px-6 py-8 text-center">
            <Loader2 className="size-5 animate-spin text-foreground-subtle" aria-hidden="true" />
            <p className="text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "phoneConnect.connecting" })}
            </p>
          </div>
        ) : phase === "guide" ? (
          <PhoneConnectGuide
            view={view}
            onConnect={() => void connect()}
            onOpenSettings={onOpenSettings}
          />
        ) : (
          <div className="flex flex-col gap-3">
            {showDevicesErrorBanner ? (
              <div
                data-testid={TID_PHONE_CONNECT_ERROR}
                role="alert"
                className="flex flex-col gap-2 rounded-xl border border-border bg-surface px-3 py-2.5"
              >
                <p className="text-ui-sm font-medium text-destructive">{errorMessage}</p>
                {status.error ? (
                  <p className="text-ui-xs break-words text-foreground-subtlest">{status.error}</p>
                ) : null}
                {lastDevice ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid={TID_PHONE_CONNECT_RETRY_DEVICE}
                    disabled={view.pending}
                    onClick={() => requestMirror(`did:${lastDevice.did}`)}
                  >
                    {intl.formatMessage({ id: "phoneConnect.retryDevice" })}
                  </Button>
                ) : null}
              </div>
            ) : null}
            <PhoneConnectDeviceList
              devices={devices}
              pending={view.pending}
              onBack={() => setPhase("guide")}
              onSelect={(device) => {
                lastAttemptedDeviceRef.current = device;
                requestMirror(`did:${device.did}`);
              }}
            />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
