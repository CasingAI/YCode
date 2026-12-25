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
import { PhoneScreenDecoder } from "@/phone-connect/PhoneScreenDecoder.js";
import { PhoneConnectDeviceList } from "@/phone-connect/PhoneConnectDeviceList.js";
import { PhoneConnectGuide } from "@/phone-connect/PhoneConnectGuide.js";
import {
  NavButton,
  errorHeadlineId,
  streamingStatusText,
} from "@/phone-connect/PhoneConnectPanelParts.js";

/** tap 与 swipe 的判定阈值：位移（canvas 显示像素）与按压时长。 */
const SWIPE_DISTANCE_PX = 10;
const LONG_PRESS_MS = 500;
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
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  view: PhoneConnectView;
}) {
  const { intl } = useZCodeIntl();
  const service = useOptionalServices()?.phoneConnectService;
  const { status } = view;
  const [decodeError, setDecodeError] = useState<string | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const decoderRef = useRef<PhoneScreenDecoder | null>(null);
  // pointer 序列的中间态走 ref：注入判定不需要重渲染。
  const pointerRef = useRef<{
    id: number;
    startX: number;
    startY: number;
    startAt: number;
  } | null>(null);

  const errorMessage = status.error
    ? intl.formatMessage({ id: errorHeadlineId(status.errorCode) })
    : null;

  const stream = status.streaming ? status.stream : undefined;
  const streamCodec = stream?.codec;
  const streamWidth = stream?.width;
  const streamHeight = stream?.height;

  // meta 变化 → 解码器 reconfigure + canvas 尺寸对齐流分辨率。
  // 依赖只用 codec/width/height 原语：status 经 RPC 每次都是新对象，按 stream
  // 引用做依赖会让每次状态刷新都重跑 effect；而不加判断地重写 canvas.width
  // （即便值相同）会清空画布位图，表现为画面闪黑。
  useEffect(() => {
    const decoder = decoderRef.current;
    const canvas = canvasRef.current;
    if (!streamCodec || !streamWidth || !streamHeight || !decoder || !canvas) return;
    decoder.onStreamMeta(streamCodec, streamWidth, streamHeight);
    if (canvas.width !== streamWidth) canvas.width = streamWidth;
    if (canvas.height !== streamHeight) canvas.height = streamHeight;
    setDecodeError(null);
  }, [streamCodec, streamWidth, streamHeight]);

  // 面板打开才消费流：openStream 计数驱动 Host 的 watcher 连接。
  useEffect(() => {
    if (!open || !service) return;
    const decoder = new PhoneScreenDecoder({
      onFrame: (frame) => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const context = canvas.getContext("2d");
        if (context) {
          context.drawImage(frame, 0, 0, canvas.width, canvas.height);
        }
      },
      onError: (message) => {
        setDecodeError(message);
      },
    });
    decoderRef.current = decoder;
    const subscription = service.onVideo(([seq, keyframe, data]) => {
      decoder.decode(seq, keyframe, data);
    });
    void service.openStream().catch((cause: unknown) => {
      setDecodeError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => {
      subscription.dispose();
      decoder.dispose();
      decoderRef.current = null;
      void service.closeStream();
    };
  }, [open, service]);

  /** canvas 显示坐标 → 手机像素坐标。 */
  const toPhonePoint = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const canvas = canvasRef.current;
      if (!canvas || !streamWidth || !streamHeight) return null;
      const rect = canvas.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return null;
      return {
        x: Math.round(((clientX - rect.left) / rect.width) * streamWidth),
        y: Math.round(((clientY - rect.top) / rect.height) * streamHeight),
      };
    },
    [streamWidth, streamHeight],
  );

  const onPointerDown = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      event.preventDefault();
      canvasRef.current?.setPointerCapture(event.pointerId);
      const point = toPhonePoint(event.clientX, event.clientY);
      if (point) {
        pointerRef.current = {
          id: event.pointerId,
          startX: point.x,
          startY: point.y,
          startAt: Date.now(),
        };
      }
    },
    [toPhonePoint],
  );

  const onPointerUp = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      const gesture = pointerRef.current;
      pointerRef.current = null;
      if (!gesture || gesture.id !== event.pointerId) return;
      const point = toPhonePoint(event.clientX, event.clientY);
      if (!point) return;
      const distance = Math.hypot(point.x - gesture.startX, point.y - gesture.startY);
      const elapsed = Date.now() - gesture.startAt;
      // 手指序列映射：位移大 → swipe；按住超过阈值 → long-press；否则 tap。
      if (distance >= SWIPE_DISTANCE_PX) {
        void view.input({
          kind: "swipe",
          x1: gesture.startX,
          y1: gesture.startY,
          x2: point.x,
          y2: point.y,
          ms: Math.max(80, Math.min(elapsed, 800)),
        });
      } else if (elapsed >= LONG_PRESS_MS) {
        void view.input({ kind: "long-press", x: point.x, y: point.y });
      } else {
        void view.input({ kind: "tap", x: point.x, y: point.y });
      }
    },
    [toPhonePoint, view],
  );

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
    if (!open) return;
    setPhase("guide");
    setConnectAttempted(false);
    void view.refreshAccount();
  }, [open, view.refreshAccount]);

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
  const lastDevice = lastAttemptedDeviceRef.current;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid={TID_PHONE_CONNECT_DIALOG}
        className="flex max-h-[calc(100dvh-2rem)] w-[min(420px,calc(100vw-2rem))] flex-col gap-3 overflow-clip"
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

        {stream && decodeError ? (
          <div
            role="alert"
            className="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-ui-sm break-words text-foreground"
          >
            {decodeError}
          </div>
        ) : null}

        {stream ? (
          <>
            {/* 画面以流分辨率渲染（canvas.width = 流宽），显示尺寸由容器约束。
                touch-action 关掉浏览器手势，pointer 序列完整交给注入判定。 */}
            <div className="flex min-h-0 flex-1 items-center justify-center rounded-xl border border-border bg-black/80 p-2">
              <canvas
                ref={canvasRef}
                data-testid={TID_PHONE_CONNECT_SCREEN}
                className="max-h-[60dvh] max-w-full touch-none select-none"
                onPointerDown={onPointerDown}
                onPointerUp={onPointerUp}
                onPointerCancel={() => {
                  pointerRef.current = null;
                }}
              />
            </div>
            <div className="flex items-center gap-1.5">
              <NavButton
                testId={TID_PHONE_CONNECT_NAV_BACK}
                label={intl.formatMessage({ id: "phoneConnect.nav.back" })}
                view={view}
              />
              <NavButton
                testId={TID_PHONE_CONNECT_NAV_HOME}
                label={intl.formatMessage({ id: "phoneConnect.nav.home" })}
                view={view}
              />
              <NavButton
                testId={TID_PHONE_CONNECT_NAV_RECENTS}
                label={intl.formatMessage({ id: "phoneConnect.nav.recents" })}
                view={view}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="ml-auto"
                data-testid={TID_PHONE_CONNECT_DISCONNECT}
                disabled={view.pending}
                onClick={() => {
                  // 主动停止投屏后留在设备列表（换设备/重连都在这里）；会话
                  // 中重开面板时 phase 会被初始化回 guide，直接停屏会落到
                  // 引导页——用户刚用完投屏，回设备列表才符合上下文。
                  setPhase("devices");
                  void view.stopMirror();
                }}
              >
                {intl.formatMessage({ id: "phoneConnect.disconnect" })}
              </Button>
            </div>
          </>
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
          <PhoneConnectGuide view={view} onConnect={() => void connect()} />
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
                    onClick={() => void view.startMirror(`did:${lastDevice.did}`)}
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
                void view.startMirror(`did:${device.did}`);
              }}
            />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
