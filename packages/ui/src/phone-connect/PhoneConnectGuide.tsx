import { Loader2, Smartphone, UserRound } from "lucide-react";
import { TID_PHONE_CONNECT_ACCOUNT_GO_SETTINGS, TID_PHONE_CONNECT_CONNECT } from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { PhoneConnectView } from "@/hooks/usePhoneConnect.js";
import { accountStateView } from "@/phone-connect/PhoneConnectAccountCard.js";

/**
 * 面板引导页：账号状态只读行 + 「去设置」 + 「连接手机」。
 *
 * 登录/切换账号收敛到设置页的账号管理卡（spec「小米账号管理」，2026-12-31
 * 用户决策：账号管理细节进设置页），面板不内嵌登录流程，账号行只读并引导
 * 过去。登录/证书是连接硬前置：未就绪时连接按钮禁用并说明原因（无证书
 * mirror 握手必失败，禁用而不是放行后报错）；扫码中途打开面板时连接按钮
 * 照样禁用（login 快照归 Host，与设置页共享同一份）。
 */
export function PhoneConnectGuide({
  view,
  onConnect,
  onOpenSettings,
}: {
  view: PhoneConnectView;
  onConnect: () => void;
  onOpenSettings: () => void;
}) {
  const { intl } = useZCodeIntl();
  const loginBusy = view.login.phase === "waiting" || view.login.phase === "enrolling";
  const loggedIn = view.account?.loggedIn === true;
  const certOk = view.account?.certOk === true;
  const accountReady = loggedIn && certOk;
  const state = accountStateView(view.account);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2.5 rounded-xl border border-border px-3 py-2.5">
        <UserRound className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
        <span className="text-ui-sm text-foreground">
          {intl.formatMessage({ id: "phoneConnect.account.title" })}
        </span>
        <div className="ml-auto flex items-center gap-2">
          {view.account === null ? (
            <Loader2
              className="size-3.5 animate-spin text-foreground-subtlest"
              aria-hidden="true"
            />
          ) : (
            <span className={cn("text-ui-sm", state.className)}>
              {intl.formatMessage({
                id: state.textId ?? "phoneConnect.account.state.loggedOut",
              })}
            </span>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid={TID_PHONE_CONNECT_ACCOUNT_GO_SETTINGS}
            onClick={onOpenSettings}
          >
            {intl.formatMessage({ id: "phoneConnect.account.goSettings" })}
          </Button>
        </div>
      </div>

      <Button
        type="button"
        size="lg"
        data-testid={TID_PHONE_CONNECT_CONNECT}
        disabled={view.pending || loginBusy || !accountReady}
        onClick={onConnect}
      >
        <Smartphone data-icon="inline-start" aria-hidden="true" />
        {intl.formatMessage({ id: "phoneConnect.connect" })}
      </Button>
      <p className="text-ui-xs text-foreground-subtlest">
        {intl.formatMessage({
          id:
            view.account !== null && !accountReady
              ? loggedIn
                ? "phoneConnect.connect.needCert"
                : "phoneConnect.connect.needLogin"
              : "phoneConnect.guide.hint",
        })}
      </p>
    </div>
  );
}
