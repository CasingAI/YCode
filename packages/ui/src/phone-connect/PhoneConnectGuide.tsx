import { useEffect, useRef, useState } from "react";
import { CheckCircle2, Loader2, Smartphone, UserRound } from "lucide-react";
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

/** 二维码剩余秒数；expiresAt 缺省（尚未收到 expires 行）返回 null 不显示。 */
function useRemainingSeconds(expiresAt: number | undefined): number | null {
  const [remaining, setRemaining] = useState<number | null>(null);
  useEffect(() => {
    if (expiresAt === undefined) {
      setRemaining(null);
      return;
    }
    const tick = () => setRemaining(Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [expiresAt]);
  return remaining;
}

/** failed 阶段的 errorCode → 人话主文案键；原始输出只作次要行。 */
function loginErrorHeadlineId(errorCode: string | undefined): string {
  if (errorCode === "qr-expired") return "phoneConnect.login.error.qrExpired";
  if (errorCode === "cancelled") return "phoneConnect.login.error.cancelled";
  return "phoneConnect.login.error.generic";
}

/**
 * 面板引导页：账号状态（含证书）+ 扫码登录 + 「连接手机」。
 *
 * 打开面板不启动任何服务（spec「面板交互」——重动作必须由用户显式触发）。
 * 登录/证书是连接的硬前置：未登录或证书缺失时连接按钮禁用并说明原因
 * （无证书 mirror 握手必失败，禁用而不是放行后报错）。登录二维码在面板内
 * 渲染并显示剩余时长；过期就地提示，重新扫码由用户显式触发（mcl 到期自行
 * 报错退出，UI 自动重启会与退出回调竞态）。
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
  const certOk = view.account?.certOk === true;
  const accountReady = loggedIn && certOk;
  const remainingSeconds = useRemainingSeconds(view.login.expiresAt);
  const qrExpired = loginPhase === "waiting" && remainingSeconds === 0;
  const qrDataUrl = useQrDataUrl(qrExpired ? undefined : view.login.qrUrl);

  // 登录确认态只在本次面板打开期间观察到 success 时显示：login 事件由 Host
  // 保留，面板关闭后重开（组件重新挂载）时若已是 success 属于上一次登录的
  // 历史，不重复展示（spec：保持到下次 startLogin 或面板关闭）。
  const [showLoginSuccess, setShowLoginSuccess] = useState(false);
  const previousLoginPhase = useRef(loginPhase);
  useEffect(() => {
    if (loginPhase === "success" && previousLoginPhase.current !== "success") {
      setShowLoginSuccess(true);
    } else if (loginPhase !== "success") {
      setShowLoginSuccess(false);
    }
    previousLoginPhase.current = loginPhase;
  }, [loginPhase]);

  const onStartLogin = async () => {
    setLoginActionError(null);
    try {
      await view.startLogin();
    } catch (cause: unknown) {
      setLoginActionError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  // 过期/失败后的「重新扫码」：先取消残留流程（cancelLogin 等退出回调完成，
  // resolve 后立刻 startLogin 不会撞重入保护），再开新一轮。
  const onRescan = async () => {
    setLoginActionError(null);
    try {
      if (view.login.phase === "waiting") await view.cancelLogin();
      await view.startLogin();
    } catch (cause: unknown) {
      setLoginActionError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  // failed 的人话主文案按 errorCode 映射，mcl 原始输出降级为次要行；
  // startLogin 的就地错误（二进制缺失等）是普通文本，直接作主文案（无次要行）。
  const loginFailed = loginPhase === "failed";
  const noticeHeadline =
    loginActionError ??
    (loginFailed ? intl.formatMessage({ id: loginErrorHeadlineId(view.login.errorCode) }) : null);
  const noticeDetail = loginActionError ? null : loginFailed ? view.login.error : null;

  const accountStateTextId =
    view.account === null
      ? null
      : !loggedIn
        ? "phoneConnect.account.state.loggedOut"
        : !certOk
          ? "phoneConnect.account.state.certMissing"
          : "phoneConnect.account.state.loggedIn";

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
              className={cn(
                "text-ui-sm",
                accountReady
                  ? "text-success"
                  : loggedIn
                    ? "text-warning"
                    : "text-foreground-subtle",
              )}
            >
              {intl.formatMessage({
                id: accountStateTextId ?? "phoneConnect.account.state.loggedOut",
              })}
            </span>
          )}
          {!accountReady && !loginBusy ? (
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
        qrExpired ? (
          <div className="flex flex-col items-center gap-3 rounded-xl border border-border bg-surface px-4 py-5">
            <p className="text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "phoneConnect.account.expired" })}
            </p>
            <Button
              type="button"
              size="sm"
              data-testid={TID_PHONE_CONNECT_ACCOUNT_LOGIN}
              onClick={() => void onRescan()}
            >
              {intl.formatMessage({ id: "phoneConnect.account.rescan" })}
            </Button>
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
        ) : (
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
                <Loader2
                  className="size-5 animate-spin text-foreground-subtle"
                  aria-hidden="true"
                />
              </div>
            )}
            <p className="text-center text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "phoneConnect.account.waiting" })}
            </p>
            {remainingSeconds !== null ? (
              <p className="text-ui-xs text-foreground-subtlest">
                {intl.formatMessage(
                  { id: "phoneConnect.account.expiresIn" },
                  { seconds: remainingSeconds },
                )}
              </p>
            ) : null}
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
        )
      ) : null}

      {showLoginSuccess ? (
        <div className="flex items-center gap-2 rounded-xl border border-border bg-surface px-3 py-2.5">
          <CheckCircle2 className="size-4 shrink-0 text-success" aria-hidden="true" />
          <p className="text-ui-sm text-foreground">
            {intl.formatMessage({ id: "phoneConnect.account.success" })}
          </p>
        </div>
      ) : null}

      {loginPhase === "enrolling" || noticeHeadline ? (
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
          {noticeHeadline ? (
            <div role="alert" className="flex flex-col gap-1">
              <p className="text-ui-sm break-words text-destructive">{noticeHeadline}</p>
              {noticeDetail ? (
                <p className="text-ui-xs break-words text-foreground-subtlest">{noticeDetail}</p>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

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
