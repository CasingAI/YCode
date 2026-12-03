import {
  formatContextQuotaTitle,
  type ChatProviderQuotaIdentity,
} from "@/chat-input-toolbar/contextQuotaTitle.js";
import { useEffect, useRef } from "react";
import { Loader2 } from "lucide-react";
import type { OpenCodeUsageErrorKind } from "@zcode/shared";
import { CodingPlanUsageHeaderAction } from "@/chat-input-toolbar/CodingPlanUsageHeaderAction.js";
import { CodingPlanUsageNotice } from "@/chat-input-toolbar/CodingPlanUsageNotice.js";
import { useOpenCodeZenBalance } from "@/hooks/useOpenCodeZenBalance.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { formatCurrencyAmount } from "@/settings/model-provider-section/openCodeCurrencyDisplay.js";
import { toOpenCodeZenBalanceLines } from "@/settings/model-provider-section/openCodeZenBalanceDisplay.js";
export interface ChatOpenCodeZenBalanceConfig extends ChatProviderQuotaIdentity {
  /** Provider Registry revision；Key 保存后让已打开的 Composer 浮层刷新余额。 */
  configRevision?: number;
  /** 头部「配置」入口：跳设置页 Zen Provider 卡片管理其 API Key。
   *  只读面板（子代理 footer）不传，标题行不渲染管理入口。 */
  onManage?: () => void;
}

export function hasChatOpenCodeZenBalance(
  config: ChatOpenCodeZenBalanceConfig | undefined,
): boolean {
  return Boolean(config?.providerId);
}

const ERROR_MESSAGE_IDS: Record<Exclude<OpenCodeUsageErrorKind, "not-configured">, string> = {
  "credential-stale": "settings.modelProvider.opencodeUsage.error.apiKeyRejected",
  "subscription-required": "settings.modelProvider.opencodeUsage.error.unavailable",
  unavailable: "settings.modelProvider.opencodeUsage.error.unavailable",
};

/**
 * Composer context 浮层里的 Zen 余额段。
 * 与 ChatDeepSeekBalancePanel 同构：名称行 + 数值行，无进度条；直接复用 Provider API Key。
 */
export function ChatOpenCodeZenBalancePanel({
  config,
  intl,
  locale,
  separated = false,
}: {
  config: ChatOpenCodeZenBalanceConfig;
  intl: ReturnType<typeof useZCodeIntl>["intl"];
  locale: string;
  separated?: boolean;
}) {
  const balance = useOpenCodeZenBalance(config.providerId);
  const refreshRef = useRef(balance.refresh);
  refreshRef.current = balance.refresh;
  const observedRevisionRef = useRef(config.configRevision);
  useEffect(() => {
    if (observedRevisionRef.current === config.configRevision) return;
    observedRevisionRef.current = config.configRevision;
    refreshRef.current();
  }, [config.configRevision]);
  const errorKind = balance.error;
  const lines = toOpenCodeZenBalanceLines(balance.balances);

  return (
    <div className={separated ? "border-t border-border pt-2" : undefined}>
      <div className="mb-2 flex min-w-0 items-center gap-3">
        <span className="min-w-0 flex-1 break-words text-ui-base font-medium text-foreground">
          {formatContextQuotaTitle(intl, config.providerName)}
        </span>
        <CodingPlanUsageHeaderAction
          error={errorKind}
          loading={balance.loading}
          openLabel={intl.formatMessage({ id: "chat.opencodeZenBalance.manage" })}
          refreshingLabel={intl.formatMessage({ id: "sidebar.usage.plan.refreshing" })}
          updatedLabel={intl.formatMessage({ id: "sidebar.usage.plan.updated" })}
          onUsageClick={config.onManage}
        />
      </div>
      {errorKind === "not-configured" ? (
        <p className="mb-2 text-ui-xs text-foreground-subtle">
          {intl.formatMessage({ id: "settings.modelProvider.opencodeZenBalance.notConfigured" })}
        </p>
      ) : errorKind ? (
        <div className="mb-2">
          <CodingPlanUsageNotice
            message={intl.formatMessage({ id: ERROR_MESSAGE_IDS[errorKind] })}
            refreshLabel={intl.formatMessage({ id: "sidebar.usage.plan.refresh" })}
            onRefresh={balance.refresh}
          />
        </div>
      ) : null}
      {balance.loading && lines.length === 0 ? (
        <div className="flex items-center gap-2 p-2 text-ui-base text-foreground-subtle">
          <Loader2 className="size-3.5 animate-spin" />
          {intl.formatMessage({ id: "sidebar.usage.plan.loading" })}
        </div>
      ) : (
        <div className="grid gap-2">
          {lines.map((line) => (
            <div key={line.currency} className="min-w-0 space-y-1.5">
              <div className="min-w-0 space-y-0.5 text-ui-sm">
                <div className="min-w-0 truncate text-foreground-subtle">{line.currency}</div>
                <div className="min-w-0 text-ui-sm tabular-nums">
                  <span className="font-mono text-foreground">
                    {formatCurrencyAmount(line.amount, line.currency, locale)}
                  </span>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
