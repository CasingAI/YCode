import { ArrowLeft, Check, ChevronRight, Loader2, Smartphone } from "lucide-react";
import type { PhoneConnectDevice } from "@zcode/services";
import {
  TID_PHONE_CONNECT_DEVICE_ITEM,
  TID_PHONE_CONNECT_DEVICE_LIST,
  TID_PHONE_CONNECT_NAV_GUIDE,
} from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * 设备列表：daemon 的实时发现与记住设备合并结果，由面板轮询保持新鲜（列表页
 * 打开且未投屏时每 2 秒刷新，空列表即「正在搜索」）。点选即 `mirror-start`
 * （`did:` 目标由 daemon 解析地址/显式唤醒），不要求手动输 IP——设备行不展示
 * ip:port，地址由 daemon 解析，排查信息归错误详情。
 *
 * 在线状态：`online` 不加班标；`standby`（熄屏待机）允许点击，由 daemon 显式
 * 唤醒；`offline`（已离线）禁用点击，探测恢复在线后自动重新可点。
 *
 * 同账号标记：`sameAccount` 由 Host 比对本地账号哈希得出——yes 带「同一
 * 账号」标记（已排前），no 标「其他账号」排后但不禁用点击（账号迁移等
 * 边角场景仍允许尝试，失败走错误横幅）。
 *
 * 失败不经此组件：错误由 Host 状态写入 status，由面板的错误卡片/横幅统一
 * 呈现（spec「面板交互」——全面板单一错误通道）。
 */
export function PhoneConnectDeviceList({
  devices,
  pending,
  onBack,
  onSelect,
}: {
  devices: PhoneConnectDevice[];
  pending: boolean;
  onBack: () => void;
  onSelect: (device: PhoneConnectDevice) => void;
}) {
  const { intl } = useZCodeIntl();

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={intl.formatMessage({ id: "phoneConnect.nav.guide" })}
          data-testid={TID_PHONE_CONNECT_NAV_GUIDE}
          onClick={onBack}
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
        </Button>
        <p className="text-ui-sm font-medium text-foreground">
          {intl.formatMessage({ id: "phoneConnect.devices.title" })}
        </p>
      </div>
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
              disabled={pending || device.status === "offline"}
              onClick={() => onSelect(device)}
              className="flex items-center gap-2.5 px-3 py-2.5 text-left outline-none transition-colors hover:bg-surface focus-visible:bg-surface disabled:opacity-60"
            >
              <Smartphone className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-ui-sm text-foreground">{device.name}</span>
                {device.status !== "online" ? (
                  <span
                    className={
                      device.status === "offline"
                        ? "block text-ui-xs text-foreground-subtlest"
                        : "block text-ui-xs text-foreground-subtle"
                    }
                  >
                    {intl.formatMessage({
                      id:
                        device.status === "offline"
                          ? "phoneConnect.devices.offline"
                          : "phoneConnect.devices.standby",
                    })}
                  </span>
                ) : null}
              </span>
              {device.sameAccount === "yes" ? (
                <span className="flex shrink-0 items-center gap-1 text-ui-xs text-success">
                  <Check className="size-3" aria-hidden="true" />
                  {intl.formatMessage({ id: "phoneConnect.devices.sameAccount" })}
                </span>
              ) : device.sameAccount === "no" ? (
                <span className="shrink-0 text-ui-xs text-foreground-subtlest">
                  {intl.formatMessage({ id: "phoneConnect.devices.otherAccount" })}
                </span>
              ) : null}
              <ChevronRight
                className="size-3.5 shrink-0 text-foreground-subtlest"
                aria-hidden="true"
              />
            </button>
          ))}
        </div>
      ) : (
        <div className="flex flex-col items-center gap-2 rounded-xl border border-border bg-surface px-6 py-8 text-center">
          <Loader2 className="size-5 animate-spin text-foreground-subtle" aria-hidden="true" />
          <p className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "phoneConnect.devices.searching" })}
          </p>
          <ul className="flex flex-col gap-1 text-ui-xs text-foreground-subtlest">
            <li>{intl.formatMessage({ id: "phoneConnect.devices.check.wifi" })}</li>
            <li>{intl.formatMessage({ id: "phoneConnect.devices.check.service" })}</li>
            <li>{intl.formatMessage({ id: "phoneConnect.devices.check.account" })}</li>
          </ul>
        </div>
      )}
    </div>
  );
}
