import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ZCodeIntlProvider } from "../src/i18n/IntlProvider.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { PhoneConnectAccountCard } from "../src/phone-connect/PhoneConnectAccountCard.js";
import type { PhoneConnectView } from "../src/hooks/usePhoneConnect.js";
import type { PhoneConnectLoginState, PhoneConnectStatus } from "@zcode/services";

// 账号管理卡（设置页「小米手机控制」分区）：登录/切换账号的唯一入口。
// spec「小米账号管理」——未登录/证书缺失显示「扫码登录」，已登录且证书齐全
// 显示「切换账号」，流程相同（mcl login --force）。
// renderToStaticMarkup 不跑 useEffect：success 横幅与「二维码已过期」分支
// 依赖 effect 后的本地状态，静态渲染覆盖不到，由宿主交互验证。

function createView(overrides: {
  account?: PhoneConnectView["account"];
  login?: Partial<PhoneConnectLoginState>;
}): PhoneConnectView {
  const status: PhoneConnectStatus = { state: "stopped", streaming: false };
  const login: PhoneConnectLoginState = { phase: "idle", ...overrides.login };
  return {
    available: true,
    status,
    pending: false,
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

function renderCard(view: PhoneConnectView): string {
  return renderToStaticMarkup(
    createElement(
      ZCodeIntlProvider,
      { initialLocale: "zh-CN" },
      createElement(TooltipProvider, null, createElement(PhoneConnectAccountCard, { view })),
    ),
  );
}

test("未登录：显示「扫码登录」入口，不出「切换账号」", () => {
  const markup = renderCard(createView({ account: { loggedIn: false, certOk: false } }));
  assert.match(markup, /未登录/);
  assert.match(markup, /phone-connect-account-login/);
  assert.match(markup, /扫码登录/);
  assert.doesNotMatch(markup, /切换账号/);
});

test("已登录且证书齐全：显示「切换账号」，不再出「扫码登录」", () => {
  // 2026-12-31 缺口回归：旧面板在已登录后隐藏登录按钮，换小米账号无路可走。
  const markup = renderCard(createView({ account: { loggedIn: true, certOk: true } }));
  assert.match(markup, /已登录/);
  assert.match(markup, /切换账号/);
  assert.match(markup, /phone-connect-account-login/);
  assert.doesNotMatch(markup, /扫码登录/);
});

test("证书缺失：显示证书缺失态并给「扫码登录」修复入口", () => {
  const markup = renderCard(createView({ account: { loggedIn: true, certOk: false } }));
  assert.match(markup, /已登录 · 设备证书缺失/);
  assert.match(markup, /扫码登录/);
  assert.doesNotMatch(markup, /切换账号/);
});

test("扫码中：渲染二维码占位与取消入口", () => {
  const markup = renderCard(
    createView({
      account: { loggedIn: false, certOk: false },
      login: { phase: "waiting", qrUrl: "https://example.com/login" },
    }),
  );
  assert.match(markup, /请用小米手机扫码确认/);
  assert.match(markup, /phone-connect-account-cancel-login/);
  // 二维码 data URL 由 effect 计算，静态渲染落占位块（img 与占位都不带 testid，
  // 「真二维码」的可见性由宿主交互验证）。
  assert.match(markup, /aspect-square w-44/);
});

test("登记证书中：显示 enrolling 进度", () => {
  const markup = renderCard(
    createView({
      account: { loggedIn: true, certOk: false },
      login: { phase: "enrolling" },
    }),
  );
  assert.match(markup, /正在登记设备证书/);
});

test("登录失败按 errorCode 人话化，不直出 mcl 原文", () => {
  const markup = renderCard(
    createView({
      account: { loggedIn: false, certOk: false },
      login: { phase: "failed", errorCode: "qr-expired", error: "QR login failed: raw" },
    }),
  );
  assert.match(markup, /二维码已过期，请重新扫码/);
  assert.match(markup, /QR login failed: raw/);
});
