import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Smartphone } from "lucide-react";
import type { IPhoneConnectService } from "@zcode/services";
import {
  TID_PHONE_CONNECT_CONNECT,
  TID_PHONE_CONNECT_DIALOG,
  TID_PHONE_CONNECT_DISCONNECT,
  TID_PHONE_CONNECT_ERROR,
  TID_PHONE_CONNECT_NAV_BACK,
  TID_PHONE_CONNECT_NAV_HOME,
  TID_PHONE_CONNECT_NAV_RECENTS,
  TID_PHONE_CONNECT_PEER_INPUT,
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

/** tap 与 swipe 的判定阈值：位移（canvas 显示像素）与按压时长。 */
const SWIPE_DISTANCE_PX = 10;
const LONG_PRESS_MS = 500;

/**
 * 手机互联面板。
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
  const [peer, setPeer] = useState("");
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
    ? intl.formatMessage(
        {
          id:
            status.errorCode === "binary-missing"
              ? "phoneConnect.error.binaryMissing"
              : status.errorCode === "command-failed"
                ? "phoneConnect.error.commandFailed"
                : "phoneConnect.error.daemonFailed",
        },
        { detail: status.error },
      )
    : null;

  const stream = status.streaming ? status.stream : undefined;

  // meta 变化 → 解码器 reconfigure + canvas 尺寸对齐流分辨率。
  useEffect(() => {
    const decoder = decoderRef.current;
    const canvas = canvasRef.current;
    if (!stream || !decoder || !canvas) return;
    decoder.onStreamMeta(stream.codec, stream.width, stream.height);
    canvas.width = stream.width;
    canvas.height = stream.height;
    setDecodeError(null);
  }, [stream?.codec, stream?.width, stream?.height, stream]);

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
      if (!canvas || !stream) return null;
      const rect = canvas.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return null;
      return {
        x: Math.round(((clientX - rect.left) / rect.width) * stream.width),
        y: Math.round(((clientY - rect.top) / rect.height) * stream.height),
      };
    },
    [stream],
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

  const handleConnect = useCallback(() => {
    const trimmed = peer.trim();
    if (!trimmed) return;
    // daemon 未跑时 startMirror 内部会先 ensureDaemon（runCommand 语义）。
    void view.startMirror(trimmed);
  }, [peer, view]);

  const statusText =
    status.state === "running"
      ? streamingStatusText(intl, Boolean(stream))
      : status.state === "starting"
        ? intl.formatMessage({ id: "phoneConnect.status.starting" })
        : status.state === "error"
          ? intl.formatMessage({ id: "phoneConnect.status.error" })
          : intl.formatMessage({ id: "phoneConnect.status.stopped" });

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
                  stream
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

        {!stream && errorMessage ? (
          <div
            data-testid={TID_PHONE_CONNECT_ERROR}
            role="alert"
            className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-ui-sm break-words whitespace-pre-wrap text-destructive"
          >
            {errorMessage}
          </div>
        ) : null}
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
                onClick={() => void view.stopMirror()}
              >
                {intl.formatMessage({ id: "phoneConnect.disconnect" })}
              </Button>
            </div>
          </>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col items-center gap-2 rounded-xl border border-border bg-surface px-6 py-6 text-center">
              <div className="flex size-10 items-center justify-center rounded-lg bg-accent text-foreground-subtle">
                <Smartphone className="size-5" aria-hidden="true" />
              </div>
              <p className="text-ui-base font-medium text-foreground">
                {intl.formatMessage({ id: "phoneConnect.entry.title" })}
              </p>
              <p className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "phoneConnect.entry.desc" })}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <input
                data-testid={TID_PHONE_CONNECT_PEER_INPUT}
                value={peer}
                onChange={(event) => setPeer(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") handleConnect();
                }}
                placeholder={intl.formatMessage({ id: "phoneConnect.peerPlaceholder" })}
                className="min-w-0 flex-1 rounded-md border border-border bg-surface px-2 py-1.5 text-ui-sm text-foreground outline-none placeholder:text-foreground-subtlest focus:border-accent"
              />
              <Button
                type="button"
                data-testid={TID_PHONE_CONNECT_CONNECT}
                disabled={view.pending || peer.trim().length === 0}
                onClick={handleConnect}
              >
                {view.pending ? (
                  <Loader2 data-icon="inline-start" className="animate-spin" aria-hidden="true" />
                ) : null}
                {intl.formatMessage({ id: "phoneConnect.connect" })}
              </Button>
            </div>
            <p className="text-ui-xs text-foreground-subtlest">
              {intl.formatMessage({ id: "phoneConnect.entry.hint" })}
            </p>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function streamingStatusText(
  intl: { formatMessage: (descriptor: { id: string }) => string },
  streaming: boolean,
): string {
  return intl.formatMessage({
    id: streaming ? "phoneConnect.status.streaming" : "phoneConnect.status.idle",
  });
}

function NavButton({
  testId,
  label,
  view,
}: {
  testId: string;
  label: string;
  view: PhoneConnectView;
}) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      data-testid={testId}
      disabled={view.pending}
      onClick={() => void view.input({ kind: "nav", nav: navKeyFor(testId) })}
    >
      {label}
    </Button>
  );
}

function navKeyFor(testId: string): "home" | "back" | "recents" {
  if (testId === TID_PHONE_CONNECT_NAV_HOME) return "home";
  if (testId === TID_PHONE_CONNECT_NAV_BACK) return "back";
  return "recents";
}

/** 供菜单入口复用：service 存在性即 available（attachment 提供才注册）。 */
export function usePhoneConnectService(): IPhoneConnectService | null {
  return useOptionalServices()?.phoneConnectService ?? null;
}
