import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionUsageState } from "@zcode/shared/zcode-protocol-v4";
import { ZCodeIntlProvider } from "../src/i18n/IntlProvider.js";
import {
  ComposerSessionUsageSummary,
  resolveComposerSessionUsageSummary,
} from "../src/v4/composer/ComposerSessionUsageSummary.js";

function makeUsage(options: {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  hitRate?: number | null;
}): SessionUsageState {
  const {
    inputTokens = 0,
    outputTokens = 0,
    cacheReadTokens = 0,
    cacheWriteTokens = 0,
    hitRate = 0.5,
  } = options;
  return {
    contextWindow: {
      usedTokens: 20_000,
      maxTokens: 200_000,
      autoCompactThresholdTokens: null,
      cache:
        hitRate === null
          ? undefined
          : {
              inputTokens: 100,
              cacheReadTokens: 50,
              cacheWriteTokens: 0,
              latestHitRate: hitRate,
              hitRate,
              hitRateRequestCount: 1,
              totalInputTokens: 100,
              totalCacheReadTokens: 50,
              totalCacheWriteTokens: 0,
            },
    },
    cumulative: {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
    },
  } as unknown as SessionUsageState;
}

function renderUsage(usage: SessionUsageState | null, locale: "zh-CN" | "en-US" = "zh-CN"): string {
  return renderToStaticMarkup(
    createElement(
      ZCodeIntlProvider,
      { initialLocale: locale },
      createElement(ComposerSessionUsageSummary, { usage }),
    ),
  );
}

test("resolveComposerSessionUsageSummary：总消耗为输入+输出，缓存率沿用上下文命中率", () => {
  const resolved = resolveComposerSessionUsageSummary(
    makeUsage({ inputTokens: 150_000, outputTokens: 50_000, hitRate: 0.456 }),
  );
  assert.deepEqual(resolved, { totalTokens: 200_000, cacheHitRate: 0.456 });

  // 0% 是有效值，不当作缺失。
  assert.deepEqual(
    resolveComposerSessionUsageSummary(
      makeUsage({ inputTokens: 100, outputTokens: 20, hitRate: 0 }),
    ),
    { totalTokens: 120, cacheHitRate: 0 },
  );
  // 缓存命中率缺失或非法时只保留总消耗。
  assert.deepEqual(
    resolveComposerSessionUsageSummary(
      makeUsage({ inputTokens: 100, outputTokens: 20, hitRate: null }),
    ),
    { totalTokens: 120, cacheHitRate: null },
  );
  assert.deepEqual(
    resolveComposerSessionUsageSummary(
      makeUsage({ inputTokens: 100, outputTokens: 20, hitRate: Number.NaN }),
    ),
    { totalTokens: 120, cacheHitRate: null },
  );
  // 总消耗为 0 或缺失时不展示；非法负数按 0 计。
  assert.equal(resolveComposerSessionUsageSummary(null), null);
  assert.equal(resolveComposerSessionUsageSummary(makeUsage({})), null);
  assert.equal(
    resolveComposerSessionUsageSummary(
      makeUsage({ inputTokens: -10, outputTokens: 0, hitRate: 0.5 }),
    ),
    null,
  );
});

test("中文界面：万单位 Token 与一位小数缓存率，灰色小字单行截断", () => {
  const markup = renderUsage(
    makeUsage({ inputTokens: 150_000, outputTokens: 50_000, hitRate: 0.456 }),
  );
  assert.match(markup, /总消耗 20万 Token · 平均缓存命中率 45\.6%/);
  assert.match(markup, /data-testid="v4-composer-session-usage"/);
  assert.match(markup, /text-ui-sm/);
  assert.match(markup, /text-foreground-subtle/);
  assert.match(markup, /tabular-nums/);
  assert.match(markup, /truncate/);
  assert.match(markup, /whitespace-nowrap/);
  assert.match(markup, /title="总消耗 20万 Token · 平均缓存命中率 45\.6%"/);
});

test("英文界面：K/M/B 单位且 0% 缓存率照常显示", () => {
  const markup = renderUsage(
    makeUsage({ inputTokens: 1_000_000, outputTokens: 500_000, hitRate: 0 }),
    "en-US",
  );
  assert.match(markup, /Total 1\.5M tokens · Average cache hit rate 0%/);
});

test("缓存命中率缺失时只显示总消耗，总消耗为 0 时不渲染", () => {
  const withoutCache = renderUsage(
    makeUsage({ inputTokens: 2_400, outputTokens: 600, hitRate: null }),
  );
  assert.match(withoutCache, />总消耗 3000 Token</);
  assert.doesNotMatch(withoutCache, /平均缓存命中率/);

  assert.equal(renderUsage(makeUsage({ inputTokens: 0, outputTokens: 0 })), "");
  assert.equal(renderUsage(null), "");
});
