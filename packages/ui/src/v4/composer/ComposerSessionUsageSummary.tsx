import type { SessionUsageState } from "@zcode/shared/zcode-protocol-v4";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { formatCompactTokenNumber } from "@/lib/tokenNumberFormat.js";

export interface ComposerSessionUsageSummaryValue {
  totalTokens: number;
  cacheHitRate: number | null;
}

function nonNegativeTokenCount(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

/**
 * 会话累计消耗展示口径（docs/specs/composer-session-token-usage.md）：
 * 总消耗 = cumulative.inputTokens + cumulative.outputTokens；
 * 平均缓存命中率沿用 contextWindow.cache.hitRate（cacheRead / input 加权总体值）。
 */
export function resolveComposerSessionUsageSummary(
  usage: SessionUsageState | null | undefined,
): ComposerSessionUsageSummaryValue | null {
  if (!usage) return null;
  const totalTokens =
    nonNegativeTokenCount(usage.cumulative?.inputTokens) +
    nonNegativeTokenCount(usage.cumulative?.outputTokens);
  if (totalTokens <= 0) return null;
  const rawHitRate = usage.contextWindow?.cache?.hitRate;
  const cacheHitRate =
    typeof rawHitRate === "number" && Number.isFinite(rawHitRate) ? Math.max(0, rawHitRate) : null;
  return { totalTokens, cacheHitRate };
}

export function ComposerSessionUsageSummary({ usage }: { usage: SessionUsageState | null }) {
  const { intl, locale } = useZCodeIntl();
  const summary = resolveComposerSessionUsageSummary(usage);
  if (!summary) return null;
  const tokens = formatCompactTokenNumber(locale, summary.totalTokens);
  const rate =
    summary.cacheHitRate === null
      ? null
      : new Intl.NumberFormat(locale, {
          maximumFractionDigits: 1,
          style: "percent",
        }).format(summary.cacheHitRate);
  const text =
    rate === null
      ? intl.formatMessage({ id: "chat.composer.sessionUsage.total" }, { tokens })
      : intl.formatMessage({ id: "chat.composer.sessionUsage.totalWithCache" }, { tokens, rate });
  return (
    <span
      className="block min-w-0 truncate whitespace-nowrap text-right text-ui-sm tabular-nums text-foreground-subtle"
      data-testid="v4-composer-session-usage"
      title={text}
    >
      {text}
    </span>
  );
}
