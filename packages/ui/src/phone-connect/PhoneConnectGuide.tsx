import { useState } from "react";
import { Loader2, Smartphone, UserRound } from "lucide-react";
import {
  TID_PHONE_CONNECT_ACCOUNT_CANCEL_LOGIN,
  TID_PHONE_CONNECT_ACCOUNT_LOGIN,
  TID_PHONE_CONNECT_CONNECT,
} from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { PhoneConnectView } from "@/hooks/usePhoneConnect.js";
import { useQrDataUrl } from "@/mobile-remote-control/useQrDataUrl.js";

/**
 * 面板引导页：账号状态 + 扫码登录 + 「连接手机」。
 *
 * 打开面板不启动任何服务（spec「面板交互」——重动作必须由用户显式触发）；
 * 登录前置条件（同小米账号）在引导页就地解决，失败给原因与重试。
 * 登录二维码在面板内渲染（登录链接自绘 data URL），全程不跳外部浏览器。
 */
export function PhoneConnectGuide({
  view,
  onConnect,
}: {
  view: PhoneConnectView;
  onConnect: () => void;
}) {
  const { intl } = useZCodeIntl();
  // startLogin 的前置条件错误（二进制缺失/已有流程）不走 Host 事件，就地展示。
  const [loginActionError, setLoginActionError] = useState<string | null>(null);
  const loginPhase = view.login.phase;
  const loginBusy = loginPhase === "waiting" || loginPhase === "enrolling";
  const loggedIn = view.account?.loggedIn === true;
  const qrDataUrl = useQrDataUrl(view.login.qrUrl);

  const onStartLogin = async () => {
    setLoginActionError(null);
    try {
      await view.startLogin();
    } catch (cause: unknown) {
      setLoginActionError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const loginNotice = loginActionError ?? (loginPhase === "failed" ? view.login.error : null);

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
            <span
              className={cn("text-ui-sm", loggedIn ? "text-success" : "text-foreground-subtle")}
            >
              {intl.formatMessage({
                id: loggedIn
                  ? "phoneConnect.account.state.loggedIn"
                  : "phoneConnect.account.state.loggedOut",
              })}
            </span>
          )}
          {!loggedIn && !loginBusy ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid={TID_PHONE_CONNECT_ACCOUNT_LOGIN}
              onClick={() => void onStartLogin()}
            >
              {intl.formatMessage({ id: "phoneConnect.account.login" })}
            </Button>
          ) : null}
        </div>
      </div>

      {loginPhase === "waiting" ? (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-border bg-surface px-4 py-4">
          {qrDataUrl ? (
            <img
              data-testid="phone-connect-account-qr"
              src={qrDataUrl}
              alt={intl.formatMessage({ id: "phoneConnect.account.qrAlt" })}
              className="aspect-square w-44 rounded-lg bg-white p-2"
            />
          ) : (
            <div className="flex aspect-square w-44 items-center justify-center rounded-lg bg-white p-2">
              <Loader2 className="size-5 animate-spin text-foreground-subtle" aria-hidden="true" />
            </div>
          )}
          <p className="text-center text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "phoneConnect.account.waiting" })}
          </p>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid={TID_PHONE_CONNECT_ACCOUNT_CANCEL_LOGIN}
            onClick={() => void view.cancelLogin()}
          >
            {intl.formatMessage({ id: "phoneConnect.account.cancelLogin" })}
          </Button>
        </div>
      ) : null}

      {loginPhase === "enrolling" || loginNotice ? (
        <div className="flex flex-col gap-2 rounded-xl border border-border bg-surface px-3 py-2.5">
          {loginPhase === "enrolling" ? (
            <div className="flex items-center gap-2">
              <Loader2
                className="size-3.5 shrink-0 animate-spin text-foreground-subtle"
                aria-hidden="true"
              />
              <p className="min-w-0 text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "phoneConnect.account.enrolling" })}
              </p>
            </div>
          ) : null}
          {loginNotice ? (
            <p role="alert" className="text-ui-sm break-words text-destructive">
              {loginNotice}
            </p>
          ) : null}
        </div>
      ) : null}

      <Button
        type="button"
        size="lg"
        data-testid={TID_PHONE_CONNECT_CONNECT}
        disabled={view.pending || loginBusy}
        onClick={onConnect}
      >
        <Smartphone data-icon="inline-start" aria-hidden="true" />
        {intl.formatMessage({ id: "phoneConnect.connect" })}
      </Button>
      <p className="text-ui-xs text-foreground-subtlest">
        {intl.formatMessage({ id: "phoneConnect.guide.hint" })}
      </p>
    </div>
  );
}
