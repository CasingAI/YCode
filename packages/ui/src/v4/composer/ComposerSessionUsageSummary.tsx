import type { SessionUsageState } from "@zcode/shared/zcode-protocol-v4";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { formatCompactTokenNumber } from "@/lib/tokenNumberFormat.js";

export interface ComposerSessionUsageSummaryValue {
  inputTokens: number;
  outputTokens: number;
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
 * 分别展示输入 Token、输出 Token；平均缓存率沿用 contextWindow.cache.hitRate
 * （cacheRead / input 加权总体值）。
 */
export function resolveComposerSessionUsageSummary(
  usage: SessionUsageState | null | undefined,
): ComposerSessionUsageSummaryValue | null {
  if (!usage) return null;
  const inputTokens = nonNegativeTokenCount(usage.cumulative?.inputTokens);
  const outputTokens = nonNegativeTokenCount(usage.cumulative?.outputTokens);
  if (inputTokens <= 0 && outputTokens <= 0) return null;
  const rawHitRate = usage.contextWindow?.cache?.hitRate;
  const cacheHitRate =
    typeof rawHitRate === "number" && Number.isFinite(rawHitRate) ? Math.max(0, rawHitRate) : null;
  return { inputTokens, outputTokens, cacheHitRate };
}

export function ComposerSessionUsageSummary({ usage }: { usage: SessionUsageState | null }) {
  const { intl, locale } = useZCodeIntl();
  const summary = resolveComposerSessionUsageSummary(usage);
  if (!summary) return null;
  const input = formatCompactTokenNumber(locale, summary.inputTokens);
  const output = formatCompactTokenNumber(locale, summary.outputTokens);
  const rate =
    summary.cacheHitRate === null
      ? "--"
      : new Intl.NumberFormat(locale, {
          maximumFractionDigits: 1,
          style: "percent",
        }).format(summary.cacheHitRate);
  const text = intl.formatMessage(
    { id: "chat.composer.sessionUsage.summary" },
    { input, output, rate },
  );
  return (
    // 贴在输入卡片下方、dock 现有底部留白内的绝对定位行，不参与文档流，避免撑高输入区。
    <div
      className="pointer-events-none absolute inset-x-0 top-full z-10 flex h-4 min-w-0 items-center px-1"
      data-composer-session-usage-slot
    >
      <span
        className="block min-w-0 flex-1 truncate whitespace-nowrap text-left text-ui-sm leading-4 tabular-nums text-foreground-subtle"
        data-testid="v4-composer-session-usage"
        title={text}
      >
        {text}
      </span>
    </div>
  );
}
