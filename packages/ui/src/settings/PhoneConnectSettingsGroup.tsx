import { useState } from "react";
import { Smartphone } from "lucide-react";
import { TID_PHONE_CONNECT_TRIGGER } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { usePhoneConnect } from "@/hooks/usePhoneConnect.js";
import { cn } from "@/components/lib/utils.js";
import { SettingsBadge, SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { PhoneConnectDialog } from "@/phone-connect/PhoneConnectDialog.js";

/**
 * 「设置 → Computer Use → 小米手机控制」分组：手机互联的唯一 UI 入口
 * （spec「设置页入口」——chrome 菜单入口已移除，避免双入口）。
 *
 * 只在当前 attachment 提供手机互联服务时渲染（Web 直连 server 没有
 * 这个服务，返回 null）。Dialog 状态自管；投屏会话状态归窗口 Host。
 */
export function PhoneConnectSettingsGroup() {
  const { intl } = useZCodeIntl();
  const view = usePhoneConnect();
  const [dialogOpen, setDialogOpen] = useState(false);

  if (!view.available) {
    return null;
  }

  const { status } = view;
  const streaming = status.streaming;
  const badgeId =
    status.state === "error"
      ? "phoneConnect.status.error"
      : streaming
        ? "phoneConnect.status.streaming"
        : status.state === "running"
          ? "phoneConnect.status.idle"
          : "phoneConnect.status.stopped";

  return (
    <section className="space-y-3" data-testid="settings-phone-connect">
      <div>
        <h3 className="text-ui-lg font-semibold text-foreground">
          {intl.formatMessage({ id: "settings.phoneConnect.title" })}
        </h3>
        <p className="mt-1 text-ui-base leading-6 text-foreground-subtle">
          {intl.formatMessage({ id: "settings.phoneConnect.description" })}
        </p>
      </div>
      <SettingsGroupCard>
        <SettingsRow
          label={
            <span className="inline-flex items-center gap-2">
              {intl.formatMessage({ id: "settings.phoneConnect.entry.label" })}
              <SettingsBadge>
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-1.5 rounded-full",
                    streaming
                      ? "bg-success"
                      : status.state === "error"
                        ? "bg-destructive"
                        : "bg-foreground-subtlest",
                  )}
                />
                {intl.formatMessage({ id: badgeId })}
              </SettingsBadge>
            </span>
          }
          control={
            <Button
              type="button"
              size="lg"
              data-testid={TID_PHONE_CONNECT_TRIGGER}
              onClick={() => setDialogOpen(true)}
            >
              <Smartphone data-icon="inline-start" aria-hidden="true" />
              {intl.formatMessage({ id: "settings.phoneConnect.open" })}
            </Button>
          }
        />
      </SettingsGroupCard>

      <PhoneConnectDialog open={dialogOpen} onOpenChange={setDialogOpen} view={view} />
    </section>
  );
}
