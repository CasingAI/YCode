import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

test("resolveComposerSessionUsageSummary：分别保留输入/输出 Token 与缓存率", () => {
  assert.deepEqual(
    resolveComposerSessionUsageSummary(
      makeUsage({ inputTokens: 150_000, outputTokens: 50_000, hitRate: 0.456 }),
    ),
    { inputTokens: 150_000, outputTokens: 50_000, cacheHitRate: 0.456 },
  );

  // 0% 是有效值，不当作缺失。
  assert.deepEqual(
    resolveComposerSessionUsageSummary(
      makeUsage({ inputTokens: 100, outputTokens: 20, hitRate: 0 }),
    ),
    { inputTokens: 100, outputTokens: 20, cacheHitRate: 0 },
  );
  // 缓存命中率缺失或非法时保留占位，不伪造未知值。
  assert.deepEqual(
    resolveComposerSessionUsageSummary(
      makeUsage({ inputTokens: 100, outputTokens: 20, hitRate: null }),
    ),
    { inputTokens: 100, outputTokens: 20, cacheHitRate: null },
  );
  assert.deepEqual(
    resolveComposerSessionUsageSummary(
      makeUsage({ inputTokens: 100, outputTokens: 20, hitRate: Number.NaN }),
    ),
    { inputTokens: 100, outputTokens: 20, cacheHitRate: null },
  );
  // 单边为 0 仍展示三个位置；输入输出同时为 0 或缺失时不展示。
  assert.deepEqual(
    resolveComposerSessionUsageSummary(
      makeUsage({ inputTokens: 0, outputTokens: 20, hitRate: 0.5 }),
    ),
    { inputTokens: 0, outputTokens: 20, cacheHitRate: 0.5 },
  );
  // 非法负数按 0 计。
  assert.deepEqual(
    resolveComposerSessionUsageSummary(
      makeUsage({ inputTokens: -10, outputTokens: 20, hitRate: 0.5 }),
    ),
    { inputTokens: 0, outputTokens: 20, cacheHitRate: 0.5 },
  );
  assert.equal(resolveComposerSessionUsageSummary(null), null);
  assert.equal(resolveComposerSessionUsageSummary(makeUsage({})), null);
  assert.equal(
    resolveComposerSessionUsageSummary(
      makeUsage({ inputTokens: -10, outputTokens: 0, hitRate: 0.5 }),
    ),
    null,
  );
});

test("中文界面：输入、输出与平均缓存率三个数值，居中可选中并定位在输入卡片下方现有留白", () => {
  const markup = renderUsage(
    makeUsage({ inputTokens: 150_000, outputTokens: 50_000, hitRate: 0.456 }),
  );
  assert.match(markup, /输入 150K · 输出 50K · 平均缓存率 45\.6%/);
  assert.match(markup, /data-testid="v4-composer-session-usage"/);
  assert.match(markup, /data-composer-session-usage-slot/);
  assert.match(markup, /absolute/);
  assert.match(markup, /inset-x-0/);
  assert.match(markup, /top-full/);
  assert.match(markup, /justify-center/);
  assert.match(markup, /text-center/);
  assert.match(markup, /translate-y-px/);
  assert.match(markup, /max-w-full/);
  assert.match(markup, /select-text/);
  assert.match(markup, /cursor-text/);
  assert.doesNotMatch(markup, /pointer-events-none/);
  assert.doesNotMatch(markup, /text-left|flex-1/);
  assert.match(markup, /h-4/);
  assert.match(markup, /text-ui-sm/);
  assert.match(markup, /leading-4/);
  assert.match(markup, /text-foreground-subtle/);
  assert.match(markup, /tabular-nums/);
  assert.match(markup, /truncate/);
  assert.match(markup, /whitespace-nowrap/);
  assert.match(markup, /title="输入 150K · 输出 50K · 平均缓存率 45\.6%"/);
  assert.doesNotMatch(markup, /万|亿|[0-9]B\b/);
});

test("英文界面：只使用 K/M 单位且 0% 缓存率照常显示", () => {
  const markup = renderUsage(
    makeUsage({ inputTokens: 1_200_000, outputTokens: 500_000, hitRate: 0 }),
    "en-US",
  );
  assert.match(markup, /Input 1\.2M · Output 500K · Avg cache hit rate 0%/);
  assert.doesNotMatch(markup, /[0-9]B\b|[万亿]/);
});

test("中文界面：特别大的数值也只用 M，不出现万/亿/B 等其他单位", () => {
  const markup = renderUsage(
    makeUsage({ inputTokens: 2_000_000_000, outputTokens: 1_500, hitRate: 0.5 }),
  );
  assert.match(markup, />输入 2000M · 输出 1\.5K · 平均缓存率 50%</);
  assert.doesNotMatch(markup, /万|亿|[0-9]B\b/);
});

test("缓存率缺失时展示占位，单项为 0 时显示 0，输入输出均为 0 时不渲染", () => {
  const withoutCache = renderUsage(
    makeUsage({ inputTokens: 2_400, outputTokens: 600, hitRate: null }),
  );
  assert.match(withoutCache, />输入 2\.4K · 输出 600 · 平均缓存率 --</);

  const zeroInput = renderUsage(makeUsage({ inputTokens: 0, outputTokens: 600, hitRate: 0.5 }));
  assert.match(zeroInput, />输入 0 · 输出 600 · 平均缓存率 50%</);

  assert.equal(renderUsage(makeUsage({ inputTokens: 0, outputTokens: 0 })), "");
  assert.equal(renderUsage(null), "");
});

test("摘要挂在输入壳下方，不再占据底栏控件插槽", () => {
  const read = (path: string) =>
    readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const composer = read("../src/v4/ConversationComposer.tsx");
  const editor = read("../src/prompt-editor/ChatPromptEditor.tsx");
  assert.doesNotMatch(editor, /toolbarSummary|data-composer-leading-summary/);
  assert.doesNotMatch(composer, /toolbarSummary=/);
  assert.match(composer, /"chat-composer-region relative z-20/);
  assert.match(composer, /\{composerSessionUsage\}/);
  assert.ok(
    composer.indexOf("{composerSessionUsage}") > composer.indexOf("chat-composer-input-surface"),
    "展示必须放在输入壳之后，而不是底栏内部",
  );
});
