import { useEffect, useRef, useState } from "react";
import { CheckCircle2, Loader2 } from "lucide-react";
import type { PhoneConnectAccount } from "@zcode/services";
import {
  TID_PHONE_CONNECT_ACCOUNT_CANCEL_LOGIN,
  TID_PHONE_CONNECT_ACCOUNT_LOGIN,
} from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { PhoneConnectView } from "@/hooks/usePhoneConnect.js";
import { useQrDataUrl } from "@/mobile-remote-control/useQrDataUrl.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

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
 * 账号状态行的文案与颜色（设置页账号管理卡与面板引导页只读行共用一份来源，
 * 状态语义不分叉）。account 为 null 表示尚未查询。
 */
export function accountStateView(account: PhoneConnectAccount | null): {
  textId: string | null;
  className: string;
} {
  if (account === null) {
    return { textId: null, className: "" };
  }
  const loggedIn = account.loggedIn === true;
  const certOk = account.certOk === true;
  const accountReady = loggedIn && certOk;
  return {
    textId: !loggedIn
      ? "phoneConnect.account.state.loggedOut"
      : !certOk
        ? "phoneConnect.account.state.certMissing"
        : "phoneConnect.account.state.loggedIn",
    className: accountReady ? "text-success" : loggedIn ? "text-warning" : "text-foreground-subtle",
  };
}

/**
 * 设置页「小米手机控制」分区的账号管理卡（spec「小米账号管理」）：
 * 登录与切换账号的唯一入口——未登录/证书缺失显示「扫码登录」，已登录且证书
 * 齐全显示「切换账号」，流程完全相同（mcl login --force：换账号必须重办设备
 * 证书，否则留下旧账号证书、界面误报已登录而 mirror 握手必失败）。
 *
 * 登录快照归窗口 Host，设置分区与面板共享同一份 login 状态。账号状态在卡片
 * 挂载时查询，success 后刷新（账号哈希缓存随 getAccount 更新）。
 */
export function PhoneConnectAccountCard({ view }: { view: PhoneConnectView }) {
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

  // 挂载即查询账号状态（spec：查询时机 = 账号管理卡挂载 + 面板打开）。
  useEffect(() => {
    void view.refreshAccount();
  }, [view.refreshAccount]);

  // 扫码登录成功 → 刷新账号状态（未登录 → 已登录，账号哈希缓存随之更新）。
  useEffect(() => {
    if (view.login.phase === "success") void view.refreshAccount();
  }, [view.login.phase, view.refreshAccount]);

  // 登录确认态只在本次挂载期间观察到 success 时显示：login 事件由 Host 保留，
  // 设置分区切走再切回（重新挂载）时若已是 success 属于上一次登录的历史，不
  // 重复展示（spec：保持到下次 startLogin）。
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

  const state = accountStateView(view.account);

  return (
    <>
      <SettingsGroupCard>
        <SettingsRow
          label={intl.formatMessage({ id: "phoneConnect.account.title" })}
          description={
            view.account === null ? undefined : (
              <span className={state.className}>
                {intl.formatMessage({
                  id: state.textId ?? "phoneConnect.account.state.loggedOut",
                })}
              </span>
            )
          }
          control={
            view.account === null ? (
              <Loader2
                className="size-3.5 animate-spin text-foreground-subtlest"
                aria-hidden="true"
              />
            ) : loginBusy ? null : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid={TID_PHONE_CONNECT_ACCOUNT_LOGIN}
                onClick={() => void onStartLogin()}
              >
                {intl.formatMessage({
                  id: accountReady
                    ? "phoneConnect.account.switchAccount"
                    : "phoneConnect.account.login",
                })}
              </Button>
            )
          }
        />
      </SettingsGroupCard>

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
    </>
  );
}
