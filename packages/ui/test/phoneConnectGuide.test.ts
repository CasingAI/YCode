import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ZCodeIntlProvider } from "../src/i18n/IntlProvider.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { PhoneConnectGuide } from "../src/phone-connect/PhoneConnectGuide.js";
import type { PhoneConnectView } from "../src/hooks/usePhoneConnect.js";
import type { PhoneConnectLoginState, PhoneConnectStatus } from "@zcode/services";

// 面板引导页（spec「面板交互」）：账号管理收敛到设置页后，引导页账号行只读，
// 恒给「去设置」入口；任何账号态都不再内嵌登录按钮/二维码。
// renderToStaticMarkup 不跑 useEffect，纯投影断言即可覆盖。

function createView(overrides: {
  account?: PhoneConnectView["account"];
  login?: Partial<PhoneConnectLoginState>;
  pending?: boolean;
}): PhoneConnectView {
  const status: PhoneConnectStatus = { state: "stopped", streaming: false };
  const login: PhoneConnectLoginState = { phase: "idle", ...overrides.login };
  return {
    available: true,
    status,
    pending: overrides.pending ?? false,
    ensureDaemon: () => Promise.resolve(),
    listDevices: () => Promise.resolve([]),
    startMirror: () => Promise.resolve(),
    stopMirror: () => Promise.resolve(),
    applyStreamConfig: () => Promise.resolve(status),
    resetStreamConfig: () => Promise.resolve(status),
    stopDaemon: () => Promise.resolve(),
    input: () => Promise.resolve(),
    inputError: null,
    releaseControl: () => Promise.resolve(),
    requestIdr: () => Promise.resolve(),
    account: overrides.account ?? null,
    refreshAccount: () => Promise.resolve(),
    login,
    startLogin: () => Promise.resolve(),
    cancelLogin: () => Promise.resolve(),
  } as never;
}

function renderGuide(view: PhoneConnectView): string {
  return renderToStaticMarkup(
    createElement(
      ZCodeIntlProvider,
      { initialLocale: "zh-CN" },
      createElement(
        TooltipProvider,
        null,
        createElement(PhoneConnectGuide, {
          view,
          onConnect: () => undefined,
          onOpenSettings: () => undefined,
        }),
      ),
    ),
  );
}

test("未登录：账号行只读 + 「去设置」，不再内嵌登录按钮", () => {
  const markup = renderGuide(createView({ account: { loggedIn: false, certOk: false } }));
  assert.match(markup, /未登录/);
  assert.match(markup, /phone-connect-account-go-settings/);
  assert.match(markup, /去设置/);
  assert.doesNotMatch(markup, /phone-connect-account-login/);
  // 连接硬前置：未登录时「连接手机」禁用并说明原因、指向设置页。
  assert.match(markup, /phone-connect-connect[^"]*" disabled/);
  assert.match(markup, /请先在设置中登录小米账号/);
});

test("已登录且证书齐全：「去设置」与可用的「连接手机」并存", () => {
  const markup = renderGuide(createView({ account: { loggedIn: true, certOk: true } }));
  assert.match(markup, /已登录/);
  assert.match(markup, /去设置/);
  assert.doesNotMatch(markup, /phone-connect-connect[^"]*" disabled/);
});

test("设置页扫码中途打开面板：连接按钮照样禁用（login 快照归 Host）", () => {
  const markup = renderGuide(
    createView({
      account: { loggedIn: true, certOk: true },
      login: { phase: "waiting", qrUrl: "https://example.com/login" },
    }),
  );
  assert.match(markup, /phone-connect-connect[^"]*" disabled/);
  assert.doesNotMatch(markup, /phone-connect-account-qr/);
});
