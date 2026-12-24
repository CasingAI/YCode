import { ChevronRight, Loader2, RefreshCw, Smartphone } from "lucide-react";
import type { PhoneConnectDevice } from "@zcode/services";
import {
  TID_PHONE_CONNECT_DEVICE_ITEM,
  TID_PHONE_CONNECT_DEVICE_LIST,
  TID_PHONE_CONNECT_DEVICE_REFRESH,
} from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * 设备列表：daemon 的 mDNS 发现快照。点选即 `mirror-start`（`did:` 目标由
 * daemon 在快照里解析地址），不要求手动输 IP——与小米官方互联一致。
 */
export function PhoneConnectDeviceList({
  devices,
  loading,
  error,
  pending,
  onRefresh,
  onSelect,
}: {
  devices: PhoneConnectDevice[];
  loading: boolean;
  error: string | null;
  pending: boolean;
  onRefresh: () => void;
  onSelect: (device: PhoneConnectDevice) => void;
}) {
  const { intl } = useZCodeIntl();

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <p className="text-ui-sm font-medium text-foreground">
          {intl.formatMessage({ id: "phoneConnect.devices.title" })}
        </p>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid={TID_PHONE_CONNECT_DEVICE_REFRESH}
          disabled={loading || pending}
          onClick={onRefresh}
        >
          <RefreshCw
            data-icon="inline-start"
            className={cn(loading && "animate-spin")}
            aria-hidden="true"
          />
          {intl.formatMessage({ id: "phoneConnect.devices.refresh" })}
        </Button>
      </div>
      {error ? (
        <div
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-ui-sm break-words text-destructive"
        >
          {error}
        </div>
      ) : null}
      {devices.length > 0 ? (
        <div
          data-testid={TID_PHONE_CONNECT_DEVICE_LIST}
          className="flex flex-col overflow-clip rounded-xl border border-border"
        >
          {devices.map((device) => (
            <button
              key={device.did}
              type="button"
              data-testid={TID_PHONE_CONNECT_DEVICE_ITEM}
              disabled={pending || loading}
              onClick={() => onSelect(device)}
              className="flex items-center gap-2.5 px-3 py-2.5 text-left outline-none transition-colors hover:bg-surface focus-visible:bg-surface disabled:opacity-60"
            >
              <Smartphone className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground">
                {device.name}
              </span>
              <span className="shrink-0 font-mono text-ui-xs text-foreground-subtlest">
                {device.ip}:{device.port}
              </span>
              <ChevronRight
                className="size-3.5 shrink-0 text-foreground-subtlest"
                aria-hidden="true"
              />
            </button>
          ))}
        </div>
      ) : (
        <div className="flex flex-col items-center gap-2 rounded-xl border border-border bg-surface px-6 py-8 text-center">
          {loading ? (
            <>
              <Loader2 className="size-5 animate-spin text-foreground-subtle" aria-hidden="true" />
              <p className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "phoneConnect.devices.searching" })}
              </p>
            </>
          ) : (
            <>
              <div className="flex size-10 items-center justify-center rounded-lg bg-accent text-foreground-subtle">
                <Smartphone className="size-5" aria-hidden="true" />
              </div>
              <p className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "phoneConnect.devices.empty" })}
              </p>
            </>
          )}
        </div>
      )}
      <p className="text-ui-xs text-foreground-subtlest">
        {intl.formatMessage({ id: "phoneConnect.devices.hint" })}
      </p>
    </div>
  );
}
