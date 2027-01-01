import { useState } from "react";
import { Smartphone } from "lucide-react";
import { TID_PHONE_CONNECT_TRIGGER } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { usePhoneConnect } from "@/hooks/usePhoneConnect.js";
import { cn } from "@/components/lib/utils.js";
import { PhoneConnectAccountCard } from "@/phone-connect/PhoneConnectAccountCard.js";
import { PhoneConnectDialog } from "@/phone-connect/PhoneConnectDialog.js";
import { SettingsBadge, SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

/**
 * 「设置 → Computer Use → 小米手机控制」分区内容：账号管理卡（登录/切换账号
 * 的唯一入口，spec「小米账号管理」）+ 手机互联主入口（spec「设置页入口」——
 * chrome「更多」菜单另有一个快捷入口，指向同一面板）。
 *
 * 只在当前 attachment 提供手机互联服务时渲染（Web 直连 server 没有
 * 这个服务，分区本身也不出现）。页面头部大标题由 SettingsPage 按
 * titleId 渲染，这里只渲染内容卡片。Dialog 状态自管；投屏会话状态归窗口 Host。
 */
export function PhoneConnectSettingsGroup({ isDesktop = false }: { isDesktop?: boolean }) {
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
      <PhoneConnectAccountCard view={view} />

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

      <PhoneConnectDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        view={view}
        showStreamSettings={!isDesktop}
        // 设置页已是账号管理所在分区，「去设置」只需关面板回到本分区。
        onOpenSettings={() => setDialogOpen(false)}
      />
    </section>
  );
}
