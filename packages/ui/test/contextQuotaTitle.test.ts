import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { UsageEntitlementSnapshot, ZCodeProviderAccountAccess } from "@zcode/shared";
import { ChatCodingPlanUsageRemainingPanel } from "../src/chat-input-toolbar/CodingPlanContextUsage.js";
import { ChatStartPlanBalancePanel } from "../src/chat-input-toolbar/StartPlanContextBalance.js";
import { ZCodeIntlProvider, useZCodeIntl } from "../src/i18n/IntlProvider.js";

function renderPanel(render: (context: ReturnType<typeof useZCodeIntl>) => React.ReactNode) {
  function Panel() {
    return render(useZCodeIntl());
  }
  return renderToStaticMarkup(
    createElement(ZCodeIntlProvider, { initialLocale: "zh-CN" }, createElement(Panel)),
  );
}

const accountAccess: ZCodeProviderAccountAccess = {
  type: "zhipu-account",
  accountType: "bigmodel",
  mode: "individual-coding-plan",
  entitled: true,
};

function makeSnapshot(id: string, name: string): UsageEntitlementSnapshot {
  return {
    generatedAt: 0,
    authenticated: true,
    provider: { id, name },
    remaining: null,
    subscription: null,
    quota: null,
  };
}

test("编程套餐加载时使用当前显示的供应商名称", () => {
  const markup = renderPanel(({ intl, locale }) =>
    createElement(ChatCodingPlanUsageRemainingPanel, {
      config: {
        selectedProviderId: "selected",
        availableProviders: [
          { providerId: "other", label: "其他供应商", accountAccess },
          { providerId: "selected", label: "目录中的供应商名", accountAccess },
        ],
        entitlements: [
          { providerId: "other", accountAccess, snapshot: null, loading: true, error: null },
          { providerId: "selected", accountAccess, snapshot: null, loading: true, error: null },
        ],
        modelProvidersLoading: false,
      },
      intl,
      locale,
    }),
  );
  assert.match(markup, />目录中的供应商名 额度</);
  assert.doesNotMatch(markup, />其他供应商 额度</);
});

test("体验套餐优先显示快照里的供应商名称，首屏没有快照时仍显示供应商", () => {
  for (const [snapshot, title] of [
    [makeSnapshot("trial", "快照中的供应商名"), "快照中的供应商名 额度"],
    [null, "初始供应商名 额度"],
  ] as const) {
    const markup = renderPanel(({ intl, locale }) =>
      createElement(ChatStartPlanBalancePanel, {
        config: { providerName: "初始供应商名", loading: true, snapshot },
        intl,
        locale,
      }),
    );
    assert.ok(markup.includes(`>${title}<`));
  }
});
