import type { SessionUsageState } from "@zcode/shared/zcode-protocol-v4";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { formatCompactTokenNumberWithKMUnits } from "@/lib/tokenNumberFormat.js";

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
  const input = formatCompactTokenNumberWithKMUnits(summary.inputTokens);
  const output = formatCompactTokenNumberWithKMUnits(summary.outputTokens);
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
    // 水平居中占满卡片宽度；translate-y-px 补偿字形视觉中心略偏上，使 16px 留白内垂直居中。
    <div
      className="absolute inset-x-0 top-full z-10 flex h-4 min-w-0 items-center justify-center px-1"
      data-composer-session-usage-slot
    >
      <span
        className="block max-w-full min-w-0 translate-y-px cursor-text truncate whitespace-nowrap text-center text-ui-sm leading-4 tabular-nums text-foreground-subtle select-text"
        data-testid="v4-composer-session-usage"
        title={text}
      >
        {text}
      </span>
    </div>
  );
}
