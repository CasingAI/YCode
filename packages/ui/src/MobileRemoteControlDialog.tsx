import { useEffect, useState } from "react";
import { Loader2, MoreHorizontal, Smartphone } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { setPendingSettingsSection } from "@/lib/settingsNavigation.js";
import type { MobileRemoteControlView } from "@/hooks/useMobileRemoteControl.js";
import type { PhoneConnectView } from "@/hooks/usePhoneConnect.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { AccessCard, OtherAddressList } from "@/mobile-remote-control/AccessCard.js";
import { PublicTunnelSection } from "@/mobile-remote-control/PublicTunnelSection.js";
import { PhoneStreamDebugPanel } from "@/phone-connect/PhoneStreamDebugPanel.js";
import {
  TID_MOBILE_REMOTE_COPY_URL,
  TID_MOBILE_REMOTE_DIALOG,
  TID_MOBILE_REMOTE_ERROR,
  TID_MOBILE_REMOTE_LINK_EXPAND,
  TID_MOBILE_REMOTE_MORE,
  TID_MOBILE_REMOTE_OTHER_ADDRESSES,
  TID_MOBILE_REMOTE_QR,
  TID_MOBILE_REMOTE_RESET_TOKEN,
  TID_MOBILE_REMOTE_RESET_TOKEN_CONFIRM,
  TID_MOBILE_REMOTE_START,
  TID_MOBILE_REMOTE_STATUS,
  TID_MOBILE_REMOTE_STOP,
  TID_MOBILE_REMOTE_TAB_LAN,
  TID_MOBILE_REMOTE_TAB_PUBLIC,
} from "@zcode/shared";

/**
 * 远程控制弹窗。
 *
 * 纯展示：所有状态都来自 useMobileRemoteControl（也就是窗口 Host），
 * 弹窗自己不维护"已开启"之类的本地事实。
 *
 * 布局是「状态条 + 单一入口面板 + 固定操作区」：
 * - 未开启时只有一张入口卡（唯一主按钮），不渲染链接/二维码/公网表单；
 * - 运行时用「局域网 / 公网」两个 tab 切换，同一时刻只渲染一个入口面板；
 * - 操作区只在 enabled 时出现，「重置 Token」收进「更多」菜单并二次确认。
 */
export function MobileRemoteControlDialog({
  open,
  onOpenChange,
  view,
  phoneConnect,
  onStart,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  view: MobileRemoteControlView;
  /** 手机互联服务视图：提供时在运行态展示浏览器观看画面设置。 */
  phoneConnect?: PhoneConnectView;
  onStart: () => void;
}) {
  const { intl } = useZCodeIntl();
  const { status } = view;
  const running = status.state === "running";
  const starting = status.state === "starting" || view.pending;
  const [activeTab, setActiveTab] = useState<"lan" | "public">("lan");
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const openSettingsTab = useTabStore((state) => state.openSettingsTab);

  // 自建隧道凭据在「设置 → 网络」配置：关闭弹窗并带意图直达网络分区，不让用户自己找路径。
  const handleOpenRemoteSettings = () => {
    setPendingSettingsSection("network");
    openSettingsTab();
    onOpenChange(false);
  };

  const publicState = status.public?.state;
  useEffect(() => {
    // 公网创建成功自动切到公网 tab；公网关闭后切回局域网，
    // 不让用户停留在一个已经失效的空表单上。
    if (publicState === "running") {
      setActiveTab("public");
    } else if (publicState === undefined) {
      setActiveTab((tab) => (tab === "public" ? "lan" : tab));
    }
  }, [publicState]);

  const errorMessage = status.error
    ? status.errorCode === "web-root-missing"
      ? intl.formatMessage({ id: "mobileRemote.error.webRootMissing" })
      : intl.formatMessage({ id: "mobileRemote.error.startFailed" }, { detail: status.error })
    : null;

  const statusText = running
    ? `${intl.formatMessage({ id: "mobileRemote.status.on" })} · ${intl.formatMessage(
        { id: "mobileRemote.status.devices" },
        { count: status.connectedClients },
      )}`
    : status.state === "starting"
      ? intl.formatMessage({ id: "mobileRemote.status.starting" })
      : intl.formatMessage({ id: "mobileRemote.status.off" });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid={TID_MOBILE_REMOTE_DIALOG}
        // 内容高于视口时会被裁掉：限高并让中间行自己滚动，标题与操作区留在原位。
        className="flex max-h-[calc(100dvh-2rem)] w-[min(500px,calc(100vw-2rem))] flex-col gap-4 overflow-clip"
      >
        <DialogHeader className="pr-8">
          <div className="flex items-center gap-2">
            <DialogTitle className="flex items-center gap-2 text-ui-lg font-medium text-foreground">
              <Smartphone className="size-4" aria-hidden="true" />
              {intl.formatMessage({ id: "mobileRemote.title" })}
            </DialogTitle>
            {/* 状态条是弹窗里唯一的运行状态反馈；悬停说明端口与 token 固定、链接可收藏。 */}
            <Tooltip>
              <TooltipTrigger asChild>
                <span
                  data-testid={TID_MOBILE_REMOTE_STATUS}
                  className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface px-2 py-0.5 text-ui-xs text-foreground-subtle"
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "size-1.5 rounded-full",
                      running
                        ? "bg-success"
                        : status.state === "starting"
                          ? "bg-warning"
                          : "bg-foreground-subtlest",
                    )}
                  />
                  {statusText}
                </span>
              </TooltipTrigger>
              <TooltipContent>
                {intl.formatMessage({ id: "mobileRemote.stableHint" })}
              </TooltipContent>
            </Tooltip>
          </div>
          {/* 长说明从视觉布局撤掉，仅保留给读屏器。 */}
          <DialogDescription className="sr-only">
            {intl.formatMessage({ id: "mobileRemote.description" })}
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
          {/* 开启失败只在入口卡上方报一次；运行态弹窗里不出现这条 */}
          {!running && errorMessage ? (
            <div
              data-testid={TID_MOBILE_REMOTE_ERROR}
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-ui-sm break-words whitespace-pre-wrap text-destructive"
            >
              {errorMessage}
            </div>
          ) : null}

          {running ? (
            <>
              <div
                role="tablist"
                aria-label={intl.formatMessage({ id: "mobileRemote.title" })}
                className="flex gap-0.5 rounded-lg border border-border bg-surface p-0.5"
              >
                <ModeTab
                  testId={TID_MOBILE_REMOTE_TAB_LAN}
                  selected={activeTab === "lan"}
                  label={intl.formatMessage({ id: "mobileRemote.tab.lan" })}
                  onSelect={() => setActiveTab("lan")}
                />
                <ModeTab
                  testId={TID_MOBILE_REMOTE_TAB_PUBLIC}
                  selected={activeTab === "public"}
                  label={intl.formatMessage({ id: "mobileRemote.tab.public" })}
                  onSelect={() => setActiveTab("public")}
                />
              </div>

              {activeTab === "lan" && status.accessUrl ? (
                <AccessCard
                  url={status.accessUrl}
                  qrAlt={intl.formatMessage({ id: "mobileRemote.qrAlt" })}
                  qrTestId={TID_MOBILE_REMOTE_QR}
                  copyTestId={TID_MOBILE_REMOTE_COPY_URL}
                  expandTestId={TID_MOBILE_REMOTE_LINK_EXPAND}
                >
                  <p className="text-ui-sm text-foreground-subtle">
                    {intl.formatMessage({ id: "mobileRemote.scanHint" })}
                  </p>
                  <OtherAddressList
                    urls={status.lanUrls.slice(1)}
                    testId={TID_MOBILE_REMOTE_OTHER_ADDRESSES}
                  />
                  <p className="text-ui-xs text-foreground-subtlest">
                    {intl.formatMessage({ id: "mobileRemote.tokenWarning" })}
                  </p>
                </AccessCard>
              ) : null}
              {activeTab === "public" ? (
                <PublicTunnelSection view={view} onOpenSettings={handleOpenRemoteSettings} />
              ) : null}
              {phoneConnect?.available ? <PhoneStreamDebugPanel view={phoneConnect} /> : null}
            </>
          ) : (
            <div className="flex flex-col items-center gap-3 rounded-xl border border-border bg-surface px-6 py-8 text-center">
              <div className="flex size-10 items-center justify-center rounded-lg bg-accent text-foreground-subtle">
                <Smartphone className="size-5" aria-hidden="true" />
              </div>
              <p className="text-ui-base font-medium text-foreground">
                {intl.formatMessage({ id: "mobileRemote.entry.title" })}
              </p>
              <p className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "mobileRemote.entry.desc" })}
              </p>
              <Button
                type="button"
                size="lg"
                className="mt-1"
                data-testid={TID_MOBILE_REMOTE_START}
                disabled={starting}
                onClick={onStart}
              >
                {starting ? (
                  <Loader2 data-icon="inline-start" className="animate-spin" aria-hidden="true" />
                ) : null}
                {intl.formatMessage({
                  id: status.state === "error" ? "mobileRemote.retry" : "mobileRemote.start",
                })}
              </Button>
              <p className="text-ui-xs text-foreground-subtlest">
                {intl.formatMessage({ id: "mobileRemote.entry.hint" })}
              </p>
            </div>
          )}
        </div>

        {/* 操作区只在 enabled（用户开启过）时出现：
            「重置 Token」是会让所有已保存链接失效的维护动作，收进「更多」菜单并二次确认，
            右侧常驻停止。 */}
        {status.enabled ? (
          <div className="flex items-center justify-between gap-2 border-t border-border pt-3">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid={TID_MOBILE_REMOTE_MORE}
                >
                  {intl.formatMessage({ id: "mobileRemote.more" })}
                  <MoreHorizontal className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                <DropdownMenuItem
                  data-testid={TID_MOBILE_REMOTE_RESET_TOKEN}
                  disabled={view.pending}
                  onSelect={() => setResetConfirmOpen(true)}
                >
                  {intl.formatMessage({ id: "mobileRemote.resetToken" })}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid={TID_MOBILE_REMOTE_STOP}
              disabled={view.pending}
              onClick={() => void view.stop()}
            >
              {intl.formatMessage({ id: "mobileRemote.stop" })}
            </Button>
          </div>
        ) : null}
      </DialogContent>

      <AlertDialog open={resetConfirmOpen} onOpenChange={setResetConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {intl.formatMessage({ id: "mobileRemote.resetToken.confirmTitle" })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {intl.formatMessage({ id: "mobileRemote.resetTokenHint" })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              {intl.formatMessage({ id: "mobileRemote.resetToken.cancel" })}
            </AlertDialogCancel>
            <AlertDialogAction
              data-testid={TID_MOBILE_REMOTE_RESET_TOKEN_CONFIRM}
              disabled={view.pending}
              onClick={() => {
                // 确认即执行；AlertDialogAction 自带关闭，失败原因由 Host 广播回状态。
                void view.resetToken();
              }}
            >
              {intl.formatMessage({ id: "mobileRemote.resetToken.confirmAction" })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Dialog>
  );
}

/** 分段式模式切换：选中项用更强的表面对比，不引入品牌色填充。 */
function ModeTab({
  selected,
  label,
  testId,
  onSelect,
}: {
  selected: boolean;
  label: string;
  testId: string;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      data-testid={testId}
      onClick={onSelect}
      className={cn(
        "min-w-0 flex-1 rounded-md px-3 py-1 text-ui-sm",
        selected ? "bg-selected text-foreground" : "text-foreground-subtle hover:text-foreground",
      )}
    >
      {label}
    </button>
  );
}
