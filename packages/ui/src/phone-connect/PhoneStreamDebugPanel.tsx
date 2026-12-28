import { useEffect, useId, useRef, useState } from "react";
import { ChevronRightIcon, Loader2 } from "lucide-react";
import type { PhoneConnectStreamTargetConfig } from "@zcode/services";
import {
  TID_PHONE_STREAM_DEBUG,
  TID_PHONE_STREAM_DEBUG_APPLY,
  TID_PHONE_STREAM_DEBUG_ERROR,
  TID_PHONE_STREAM_DEBUG_RESET,
  TID_PHONE_STREAM_DEBUG_TOGGLE,
} from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { cn } from "@/components/lib/utils.js";
import type { PhoneConnectView } from "@/hooks/usePhoneConnect.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { PhoneStreamDebugConfirmPrompt } from "@/phone-connect/PhoneStreamDebugConfirmPrompt.js";
import { PhoneStreamDebugStatusCard } from "@/phone-connect/PhoneStreamDebugStatusCard.js";
import {
  CUSTOM_RESOLUTION_PRESET_ID,
  DEFAULT_STREAM_TARGET,
  STREAM_RESOLUTION_PRESETS,
  draftFromTarget,
  isAiControlOwner,
  parseStreamDraft,
  presetIdForResolution,
  type PhoneStreamDebugDraft,
} from "@/phone-connect/phoneStreamDebugModel.js";

type PendingConfigAction =
  | { kind: "apply"; config: PhoneConnectStreamTargetConfig }
  | { kind: "reset" };

/**
 * 画面调试区：手动投屏面板与 AI 侧边预览复用同一组件。
 *
 * 目标参数只保存在运行中的手机服务里，表单只保留未提交草稿；状态刷新时若用户
 * 没改过表单就跟随服务端目标值，改过则保留草稿直到应用/恢复默认成功。
 */
export function PhoneStreamDebugPanel({ view }: { view: PhoneConnectView }) {
  const { intl } = useZCodeIntl();
  const fieldId = useId();
  const mountedRef = useRef(true);
  useEffect(
    () => () => {
      mountedRef.current = false;
    },
    [],
  );

  const configStatus = view.status.streamConfig;
  const target = configStatus?.target ?? DEFAULT_STREAM_TARGET;
  const [draft, setDraft] = useState<PhoneStreamDebugDraft>(() => draftFromTarget(target));
  const [selectedPreset, setSelectedPreset] = useState(() =>
    presetIdForResolution(target.width, target.height),
  );
  const touchedRef = useRef(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<"apply" | "reset" | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfigAction | null>(null);

  // 服务端目标值变化（另一窗口修改/服务重启/恢复默认）时同步未编辑的表单。
  useEffect(() => {
    if (touchedRef.current) return;
    setDraft(draftFromTarget(target));
    setSelectedPreset(presetIdForResolution(target.width, target.height));
  }, [target.width, target.height, target.bitrateKbps, target.codec, target.fps]);

  const applying = busy !== null || configStatus?.applying === true;
  const statusError = configStatus?.error ?? null;
  const errorText = localError
    ? intl.formatMessage({ id: localError })
    : (actionError ?? statusError);
  const ineffective = configStatus !== undefined && !applying && !configStatus.effective;
  const selectedPresetValue =
    selectedPreset === CUSTOM_RESOLUTION_PRESET_ID ||
    STREAM_RESOLUTION_PRESETS.some((preset) => preset.id === selectedPreset)
      ? selectedPreset
      : CUSTOM_RESOLUTION_PRESET_ID;

  const updateDraft = (patch: Partial<PhoneStreamDebugDraft>) => {
    touchedRef.current = true;
    setDraft((previous) => ({ ...previous, ...patch }));
    setLocalError(null);
    setActionError(null);
  };

  const handlePresetChange = (value: string) => {
    touchedRef.current = true;
    setSelectedPreset(value);
    setLocalError(null);
    setActionError(null);
    const preset = STREAM_RESOLUTION_PRESETS.find((candidate) => candidate.id === value);
    if (preset) {
      setDraft((previous) => ({
        ...previous,
        width: String(preset.width),
        height: String(preset.height),
      }));
    }
  };

  const runAction = async (action: PendingConfigAction) => {
    setPendingConfirm(null);
    setLocalError(null);
    setActionError(null);
    setBusy(action.kind);
    try {
      const next =
        action.kind === "apply"
          ? await view.applyStreamConfig(action.config)
          : await view.resetStreamConfig();
      if (!mountedRef.current) return;
      const nextTarget = next.streamConfig?.target ?? DEFAULT_STREAM_TARGET;
      touchedRef.current = false;
      setDraft(draftFromTarget(nextTarget));
      setSelectedPreset(presetIdForResolution(nextTarget.width, nextTarget.height));
    } catch (cause: unknown) {
      if (!mountedRef.current) return;
      const message = cause instanceof Error ? cause.message : String(cause);
      setActionError(
        message.trim() !== ""
          ? message
          : intl.formatMessage({
              id:
                action.kind === "apply"
                  ? "phoneStreamDebug.error.applyFailed"
                  : "phoneStreamDebug.error.resetFailed",
            }),
      );
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const requestApply = () => {
    if (applying) return;
    setActionError(null);
    const parsed = parseStreamDraft(draft);
    if (parsed.config === null) {
      setLocalError(parsed.errorId);
      return;
    }
    setLocalError(null);
    if (isAiControlOwner(view.status.controlOwner)) {
      setPendingConfirm({ kind: "apply", config: parsed.config });
      return;
    }
    void runAction({ kind: "apply", config: parsed.config });
  };

  const requestReset = () => {
    if (applying) return;
    setLocalError(null);
    setActionError(null);
    if (isAiControlOwner(view.status.controlOwner)) {
      setPendingConfirm({ kind: "reset" });
      return;
    }
    void runAction({ kind: "reset" });
  };

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      data-testid={TID_PHONE_STREAM_DEBUG}
      className="shrink-0 rounded-lg border border-border bg-surface"
    >
      <CollapsibleTrigger
        data-testid={TID_PHONE_STREAM_DEBUG_TOGGLE}
        className="flex w-full items-center gap-1.5 rounded-lg px-3 py-2 text-left text-ui-xs text-foreground-subtle transition-colors hover:text-foreground"
      >
        <ChevronRightIcon
          aria-hidden="true"
          className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")}
        />
        <span className="min-w-0 truncate font-medium">
          {intl.formatMessage({ id: "phoneStreamDebug.title" })}
        </span>
        {ineffective ? (
          <span className="ml-auto shrink-0 rounded bg-warning/15 px-1.5 py-0.5 text-ui-xs font-medium text-warning">
            {intl.formatMessage({ id: "phoneStreamDebug.ineffective" })}
          </span>
        ) : null}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="flex flex-col gap-3 px-3 pb-3 pt-1">
          <p className="text-ui-xs text-foreground-subtlest">
            {intl.formatMessage({ id: "phoneStreamDebug.hint" })}
          </p>

          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${fieldId}-resolution`} className="text-ui-xs text-foreground-subtle">
              {intl.formatMessage({ id: "phoneStreamDebug.resolution" })}
            </label>
            <Select value={selectedPresetValue} onValueChange={handlePresetChange}>
              <SelectTrigger id={`${fieldId}-resolution`} size="sm" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper">
                {STREAM_RESOLUTION_PRESETS.map((preset) => (
                  <SelectItem key={preset.id} value={preset.id}>
                    {preset.width === DEFAULT_STREAM_TARGET.width &&
                    preset.height === DEFAULT_STREAM_TARGET.height
                      ? intl.formatMessage(
                          { id: "phoneStreamDebug.resolutionDefault" },
                          { preset: `${preset.width}×${preset.height}` },
                        )
                      : `${preset.width}×${preset.height}`}
                  </SelectItem>
                ))}
                <SelectItem value={CUSTOM_RESOLUTION_PRESET_ID}>
                  {intl.formatMessage({ id: "phoneStreamDebug.resolutionCustom" })}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>

          {selectedPresetValue === CUSTOM_RESOLUTION_PRESET_ID ? (
            <div className="grid grid-cols-2 gap-2">
              <div className="flex min-w-0 flex-col gap-1.5">
                <label htmlFor={`${fieldId}-width`} className="text-ui-xs text-foreground-subtle">
                  {intl.formatMessage({ id: "phoneStreamDebug.width" })}
                </label>
                <Input
                  id={`${fieldId}-width`}
                  size="sm"
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  value={draft.width}
                  onChange={(event) => updateDraft({ width: event.target.value })}
                />
              </div>
              <div className="flex min-w-0 flex-col gap-1.5">
                <label htmlFor={`${fieldId}-height`} className="text-ui-xs text-foreground-subtle">
                  {intl.formatMessage({ id: "phoneStreamDebug.height" })}
                </label>
                <Input
                  id={`${fieldId}-height`}
                  size="sm"
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  value={draft.height}
                  onChange={(event) => updateDraft({ height: event.target.value })}
                />
              </div>
            </div>
          ) : null}

          <div className="grid grid-cols-2 gap-2">
            <div className="flex min-w-0 flex-col gap-1.5">
              <label htmlFor={`${fieldId}-bitrate`} className="text-ui-xs text-foreground-subtle">
                {intl.formatMessage({ id: "phoneStreamDebug.bitrate" })}
              </label>
              <Input
                id={`${fieldId}-bitrate`}
                size="sm"
                type="text"
                inputMode="numeric"
                autoComplete="off"
                placeholder={intl.formatMessage({ id: "phoneStreamDebug.codec.auto" })}
                value={draft.bitrateKbps}
                onChange={(event) => updateDraft({ bitrateKbps: event.target.value })}
              />
            </div>
            <div className="flex min-w-0 flex-col gap-1.5">
              <label htmlFor={`${fieldId}-fps`} className="text-ui-xs text-foreground-subtle">
                {intl.formatMessage({ id: "phoneStreamDebug.fps" })}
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
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${fieldId}-codec`} className="text-ui-xs text-foreground-subtle">
              {intl.formatMessage({ id: "phoneStreamDebug.codec" })}
            </label>
            <Select
              value={draft.codec}
              onValueChange={(value) =>
                updateDraft({ codec: value as PhoneStreamDebugDraft["codec"] })
              }
            >
              <SelectTrigger id={`${fieldId}-codec`} size="sm" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper">
                <SelectItem value="auto">
                  {intl.formatMessage({ id: "phoneStreamDebug.codec.auto" })}
                </SelectItem>
                <SelectItem value="h264">H.264</SelectItem>
                <SelectItem value="hevc">HEVC</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <PhoneStreamDebugStatusCard
            configStatus={configStatus}
            target={target}
            ineffective={ineffective}
          />

          {errorText ? (
            <div
              role="alert"
              data-testid={TID_PHONE_STREAM_DEBUG_ERROR}
              className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-ui-xs break-words text-destructive"
            >
              {errorText}
            </div>
          ) : null}

          {pendingConfirm ? (
            <PhoneStreamDebugConfirmPrompt
              onCancel={() => setPendingConfirm(null)}
              onConfirm={() => void runAction(pendingConfirm)}
            />
          ) : null}

          {applying ? (
            <div className="flex items-center gap-1.5 text-ui-xs text-foreground-subtle">
              <Loader2 className="size-3 shrink-0 animate-spin" aria-hidden="true" />
              <span>{intl.formatMessage({ id: "phoneStreamDebug.applying" })}</span>
            </div>
          ) : null}

          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              data-testid={TID_PHONE_STREAM_DEBUG_APPLY}
              disabled={applying}
              onClick={requestApply}
            >
              {intl.formatMessage({ id: "phoneStreamDebug.apply" })}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid={TID_PHONE_STREAM_DEBUG_RESET}
              disabled={applying}
              onClick={requestReset}
            >
              {intl.formatMessage({ id: "phoneStreamDebug.reset" })}
            </Button>
          </div>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
