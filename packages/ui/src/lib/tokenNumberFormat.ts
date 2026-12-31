export function formatCompactTokenNumber(
  locale: string,
  value: number,
  options: { maximumFractionDigits?: number } = {},
): string {
  if (!Number.isFinite(value)) {
    return "";
  }

  const maximumFractionDigits = options.maximumFractionDigits ?? 1;
  const absValue = Math.abs(value);

  // token 数值仍应走本地化 compact；中文展示万/亿，英文展示 K/M/B。
  // 之前为了修 Start Plan 的英文 long unit 误把所有 locale 都强制成 K/M/B。
  return new Intl.NumberFormat(locale || undefined, {
    notation: absValue >= 1_000 ? "compact" : "standard",
    maximumFractionDigits,
    minimumFractionDigits: 0,
  }).format(value);
}

/**
 * 固定 K/M/B 口径的紧凑写法：用于容量/规格类数字（模型上下文窗口、上下文容量浮层的
 * used/size），不随中文 locale 变成「万/亿」——同一个 200K 窗口不该在两处显示成两种单位。
 * 消耗量类展示（用量统计、Start Plan 明细）继续用 formatCompactTokenNumber 的本地化口径，
 * 口径边界见 docs/specs/token-number-units.md。
 */
export function formatCompactTokenNumberWithMetricUnits(
  value: number,
  options: { maximumFractionDigits?: number } = {},
): string {
  return formatCompactTokenNumber("en-US", value, options);
}

/**
 * 固定 K/M 两档单位：千位以下原样，千位起用 K，百万起用 M；不产生万/亿/B 等其他单位。
 * 用于输入框下方会话 Token 消耗展示，口径见 docs/specs/composer-session-token-usage.md。
 */
export function formatCompactTokenNumberWithKMUnits(
  value: number,
  options: { maximumFractionDigits?: number } = {},
): string {
  if (!Number.isFinite(value)) {
    return "";
  }

  const maximumFractionDigits = options.maximumFractionDigits ?? 1;
  const absValue = Math.abs(value);
  if (absValue < 1_000) {
    return new Intl.NumberFormat("en-US", {
      maximumFractionDigits: 0,
      useGrouping: false,
    }).format(Math.round(value));
  }

  const useMillion = absValue >= 1_000_000;
  let scale = useMillion ? 1_000_000 : 1_000;
  let unit = useMillion ? "M" : "K";
  let scaled = value / scale;
  // 999,999 这类接近百万的数值按一位小数会进位成 1000K，改用 M 表达为 1M。
  if (!useMillion && Math.abs(Number(scaled.toFixed(maximumFractionDigits))) >= 1_000) {
    scale = 1_000_000;
    unit = "M";
    scaled = value / scale;
  }
  const formatted = new Intl.NumberFormat("en-US", {
    maximumFractionDigits,
    minimumFractionDigits: 0,
    useGrouping: false,
  }).format(scaled);
  return `${formatted}${unit}`;
}

export function formatModelContextWindowLabel(contextWindow: number, _locale = "en-US"): string {
  // 模型列表的容量 badge 是技术规格，不应随中文 locale 变成“万/亿”。
  return formatCompactTokenNumberWithMetricUnits(contextWindow);
}

export function formatContextUsageBreakdownLabel({
  locale,
  percent,
  tokens,
}: {
  locale: string;
  percent: number;
  tokens: number | null | undefined;
}): string {
  const percentageFormatter = new Intl.NumberFormat(locale, {
    maximumFractionDigits: 1,
    style: "percent",
  });
  const percentageLabel = percentageFormatter.format(percent);
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens)) {
    return percentageLabel;
  }

  // 明细行是 token 计数，千位以下不该出现小数位；千位及以上是 K/M 缩放值，保留一位。
  const maximumFractionDigits = Math.abs(tokens) < 1_000 ? 0 : 1;
  return `${formatCompactTokenNumberWithMetricUnits(tokens, { maximumFractionDigits })} (${percentageLabel})`;
}

export function formatContextUsageSummary({
  locale,
  percent,
  size,
  used,
}: {
  locale: string;
  percent: number;
  size: number;
  used: number;
}): string {
  const percentageFormatter = new Intl.NumberFormat(locale, {
    maximumFractionDigits: 1,
    style: "percent",
  });
  return `${formatCompactTokenNumberWithMetricUnits(used)}/${formatCompactTokenNumberWithMetricUnits(
    size,
    {
      maximumFractionDigits: 0,
    },
  )} (${percentageFormatter.format(percent)})`;
}
