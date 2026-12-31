import { useEffect, useId, useRef, useState } from "react";
import { ChevronRightIcon, Loader2 } from "lucide-react";
import type { IBrowserPreviewService } from "@zcode/services";
import type { BrowserPreviewCaptureConfig } from "@zcode/shared";
import {
  TID_BROWSER_PREVIEW_STREAM_DEBUG,
  TID_BROWSER_PREVIEW_STREAM_DEBUG_APPLY,
  TID_BROWSER_PREVIEW_STREAM_DEBUG_ERROR,
  TID_BROWSER_PREVIEW_STREAM_DEBUG_RESET,
  TID_BROWSER_PREVIEW_STREAM_DEBUG_TOGGLE,
} from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible.js";
import { Input } from "@/components/ui/input.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  draftFromCaptureConfig,
  parseCaptureDraft,
  type BrowserPreviewStreamDebugDraft,
} from "@/browser-preview/browserPreviewStreamDebugModel.js";

/**
 * 浏览器预览的画面参数调试区（观看侧栏底部，与手机画面调试区同构）。
 *
 * 参数真值在桌面主进程内存里（不落盘、重启回默认，多个观看者共享同一份）；
 * 表单只保留未提交草稿，状态刷新时用户没改过表单就跟随当前值，改过则保留
 * 草稿直到应用/恢复默认成功。帧率与画质即时生效，最大尺寸对下一次观看会话
 * 生效（提示文案如实说明）。
 */
export function BrowserPreviewStreamDebugPanel({
  service,
}: {
  service: Pick<
    IBrowserPreviewService,
    "getCaptureConfig" | "applyCaptureConfig" | "resetCaptureConfig"
  >;
}) {
  const { intl } = useZCodeIntl();
  const fieldId = useId();
  const mountedRef = useRef(true);
  useEffect(
    () => () => {
      mountedRef.current = false;
    },
    [],
  );

  const [config, setConfig] = useState<BrowserPreviewCaptureConfig | null>(null);
  const [draft, setDraft] = useState<BrowserPreviewStreamDebugDraft>(() => ({
    fps: "",
    quality: "",
    maxWidth: "",
    maxHeight: "",
  }));
  const touchedRef = useRef(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<"apply" | "reset" | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // 进入面板与动作完成后都按当前生效值刷新；用户编辑过的草稿不被覆盖。
  useEffect(() => {
    let mounted = true;
    service
      .getCaptureConfig()
      .then((next) => {
        if (!mounted) return;
        setConfig(next);
        if (!touchedRef.current) setDraft(draftFromCaptureConfig(next));
      })
      .catch(() => {
        // 服务暂不可达：保持空表单，应用/恢复默认时会再次尝试并如实报错。
      });
    return () => {
      mounted = false;
    };
  }, [service]);

  const updateDraft = (patch: Partial<BrowserPreviewStreamDebugDraft>) => {
    touchedRef.current = true;
    setDraft((previous) => ({ ...previous, ...patch }));
    setLocalError(null);
    setActionError(null);
  };

  const runAction = async (
    kind: "apply" | "reset",
    parsed?: BrowserPreviewCaptureConfig,
  ): Promise<void> => {
    setLocalError(null);
    setActionError(null);
    setBusy(kind);
    try {
      const next =
        kind === "apply" && parsed
          ? await service.applyCaptureConfig(parsed)
          : await service.resetCaptureConfig();
      if (!mountedRef.current) return;
      touchedRef.current = false;
      setConfig(next);
      setDraft(draftFromCaptureConfig(next));
    } catch (cause: unknown) {
      if (!mountedRef.current) return;
      const message = cause instanceof Error ? cause.message : String(cause);
      setActionError(
        message.trim() !== ""
          ? message
          : intl.formatMessage({
              id:
                kind === "apply"
                  ? "browserPreviewStreamDebug.error.applyFailed"
                  : "browserPreviewStreamDebug.error.resetFailed",
            }),
      );
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const requestApply = (): void => {
    if (busy !== null) return;
    setActionError(null);
    const parsed = parseCaptureDraft(draft);
    if (parsed.config === null) {
      setLocalError(parsed.errorId);
      return;
    }
    void runAction("apply", parsed.config);
  };

  const requestReset = (): void => {
    if (busy !== null) return;
    setLocalError(null);
    setActionError(null);
    void runAction("reset");
  };

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      data-testid={TID_BROWSER_PREVIEW_STREAM_DEBUG}
      className="shrink-0 rounded-lg border border-border bg-surface"
    >
      <CollapsibleTrigger
        data-testid={TID_BROWSER_PREVIEW_STREAM_DEBUG_TOGGLE}
        className="flex w-full items-center gap-1.5 rounded-lg px-3 py-2 text-left text-ui-xs text-foreground-subtle transition-colors hover:text-foreground"
      >
        <ChevronRightIcon
          aria-hidden="true"
          className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")}
        />
        <span className="min-w-0 truncate font-medium">
          {intl.formatMessage({ id: "browserPreviewStreamDebug.title" })}
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="flex flex-col gap-3 px-3 pb-3 pt-1">
          <p className="text-ui-xs text-foreground-subtlest">
            {intl.formatMessage({ id: "browserPreviewStreamDebug.hint" })}
          </p>

          <div className="grid grid-cols-2 gap-2">
            <div className="flex min-w-0 flex-col gap-1.5">
              <label htmlFor={`${fieldId}-fps`} className="text-ui-xs text-foreground-subtle">
                {intl.formatMessage({ id: "browserPreviewStreamDebug.fps" })}
              </label>
              <Input
                id={`${fieldId}-fps`}
                size="sm"
                type="text"
                inputMode="numeric"
                autoComplete="off"
                value={draft.fps}
                onChange={(event) => updateDraft({ fps: event.target.value })}
              />
            </div>
            <div className="flex min-w-0 flex-col gap-1.5">
              <label htmlFor={`${fieldId}-quality`} className="text-ui-xs text-foreground-subtle">
                {intl.formatMessage({ id: "browserPreviewStreamDebug.quality" })}
              </label>
              <Input
                id={`${fieldId}-quality`}
                size="sm"
                type="text"
                inputMode="numeric"
                autoComplete="off"
                value={draft.quality}
                onChange={(event) => updateDraft({ quality: event.target.value })}
              />
            </div>
            <div className="flex min-w-0 flex-col gap-1.5">
              <label htmlFor={`${fieldId}-max-width`} className="text-ui-xs text-foreground-subtle">
                {intl.formatMessage({ id: "browserPreviewStreamDebug.maxWidth" })}
              </label>
              <Input
                id={`${fieldId}-max-width`}
                size="sm"
                type="text"
                inputMode="numeric"
                autoComplete="off"
                value={draft.maxWidth}
                onChange={(event) => updateDraft({ maxWidth: event.target.value })}
              />
            </div>
            <div className="flex min-w-0 flex-col gap-1.5">
              <label
                htmlFor={`${fieldId}-max-height`}
                className="text-ui-xs text-foreground-subtle"
              >
                {intl.formatMessage({ id: "browserPreviewStreamDebug.maxHeight" })}
              </label>
              <Input
                id={`${fieldId}-max-height`}
                size="sm"
                type="text"
                inputMode="numeric"
                autoComplete="off"
                value={draft.maxHeight}
                onChange={(event) => updateDraft({ maxHeight: event.target.value })}
              />
            </div>
          </div>

          {config ? (
            <p className="text-ui-xs text-foreground-subtle">
              {intl.formatMessage(
                { id: "browserPreviewStreamDebug.current" },
                {
                  fps: config.fps,
                  quality: config.quality,
                  maxWidth: config.maxWidth,
                  maxHeight: config.maxHeight,
                },
              )}
            </p>
          ) : null}

          {localError || actionError ? (
            <div
              role="alert"
              data-testid={TID_BROWSER_PREVIEW_STREAM_DEBUG_ERROR}
              className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-ui-xs break-words text-destructive"
            >
              {localError ? intl.formatMessage({ id: localError }) : actionError}
            </div>
          ) : null}

          {busy !== null ? (
            <div className="flex items-center gap-1.5 text-ui-xs text-foreground-subtle">
              <Loader2 className="size-3 shrink-0 animate-spin" aria-hidden="true" />
              <span>{intl.formatMessage({ id: "browserPreviewStreamDebug.applying" })}</span>
            </div>
          ) : null}

          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              data-testid={TID_BROWSER_PREVIEW_STREAM_DEBUG_APPLY}
              disabled={busy !== null}
              onClick={requestApply}
            >
              {intl.formatMessage({ id: "browserPreviewStreamDebug.apply" })}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid={TID_BROWSER_PREVIEW_STREAM_DEBUG_RESET}
              disabled={busy !== null}
              onClick={requestReset}
            >
              {intl.formatMessage({ id: "browserPreviewStreamDebug.reset" })}
            </Button>
          </div>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
