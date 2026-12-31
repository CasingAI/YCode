import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ZCodeIntlProvider } from "../src/i18n/IntlProvider.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { PhoneConnectSettingsGroup } from "../src/settings/PhoneConnectSettingsGroup.js";

// 设置分区（spec「设置页入口」+「小米账号管理」）：账号管理卡（登录/切换账号
// 的唯一入口）在入口行上方，两卡同屏。renderToStaticMarkup 不跑 useEffect，
// 账号查询/登录事件由宿主交互验证，这里断言结构与入口齐备。

const platform = {} as never;

function createPhoneConnectService(): Record<string, unknown> {
  return {
    onDidChangeStatus: () => ({ dispose: () => undefined }),
    onDidChangeLogin: () => ({ dispose: () => undefined }),
    getStatus: () => Promise.resolve({ state: "stopped", streaming: false }),
    getAccount: () => Promise.resolve({ loggedIn: false, certOk: false }),
    startLogin: () => Promise.resolve(),
    cancelLogin: () => Promise.resolve(),
  };
}

function renderGroup(serviceOverrides: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(
    createElement(
      ZCodeIntlProvider,
      { initialLocale: "zh-CN" },
      createElement(
        TooltipProvider,
        null,
        createElement(
          PlatformProvider,
          { platform },
          createElement(
            ServiceProvider,
            {
              services: {
                phoneConnectService: { ...createPhoneConnectService(), ...serviceOverrides },
              } as never,
            },
            createElement(PhoneConnectSettingsGroup, null),
          ),
        ),
      ),
    ),
  );
}

test("账号管理卡与面板入口同屏；服务缺失时分区不出现", () => {
  const markup = renderGroup();
  // 账号卡（登录/切换入口的唯一所在）+ 入口行（打开面板）都在。
  // 静态渲染不跑 effect，账号尚未查询：卡内是查询转圈而非登录按钮。
  assert.match(markup, /小米账号/);
  assert.match(markup, /animate-spin/);
  assert.match(markup, /settings-phone-connect/);
  assert.match(markup, /phone-connect-trigger/);
  assert.match(markup, /打开面板/);

  // Web 直连 server 无手机互联服务：分区与整组都不出现。
  const hidden = renderToStaticMarkup(
    createElement(
      ZCodeIntlProvider,
      { initialLocale: "zh-CN" },
      createElement(
        TooltipProvider,
        null,
        createElement(
          PlatformProvider,
          { platform },
          createElement(
            ServiceProvider,
            { services: {} as never },
            createElement(PhoneConnectSettingsGroup, null),
          ),
        ),
      ),
    ),
  );
  assert.doesNotMatch(hidden, /settings-phone-connect/);
});
