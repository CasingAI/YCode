import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import enUS from "../src/i18n/locales/en-US.js";
import zhCN from "../src/i18n/locales/zh-CN.js";

/**
 * 远程控制弹窗「状态条 + 单一入口面板 + 固定操作区」改版的接线校验。
 *
 * 本包没有 DOM 渲染基建，沿用仓库的源码断言风格：只校验结构关键点，
 * 不作为浏览器交互验证。交互验收场景见 docs/specs/mobile-remote-control.md。
 */

const dialogSource = readFileSync(
  new URL("../src/MobileRemoteControlDialog.tsx", import.meta.url),
  "utf8",
);
const accessCardSource = readFileSync(
  new URL("../src/mobile-remote-control/AccessCard.tsx", import.meta.url),
  "utf8",
);
const publicSectionSource = readFileSync(
  new URL("../src/mobile-remote-control/PublicTunnelSection.tsx", import.meta.url),
  "utf8",
);
const specSource = readFileSync(
  new URL("../../../docs/specs/mobile-remote-control.md", import.meta.url),
  "utf8",
);

test("弹窗只有一条二维码渲染路径：局域网与公网共用 AccessCard", () => {
  assert.match(dialogSource, /<AccessCard/, "局域网入口必须走 AccessCard");
  assert.match(publicSectionSource, /<AccessCard/, "公网运行态必须走 AccessCard");
  // AccessCard 里只允许一个 <img>（二维码），杜绝同屏两个二维码的旧布局回归。
  const imgMatches = accessCardSource.match(/<img/g) ?? [];
  assert.equal(imgMatches.length, 1, "AccessCard 只能渲染一个二维码");
  assert.doesNotMatch(
    dialogSource,
    /QRCode/,
    "弹窗本体不再直接生成二维码，二维码生成收进 useQrDataUrl",
  );
});

test("未开启时只渲染入口卡，不渲染链接、二维码或公网表单", () => {
  const branch = dialogSource.match(/\{running \? \(([\s\S]*?)\) : \(/);
  assert.ok(branch, "running 分支必须存在");
  assert.match(branch[1], /TID_MOBILE_REMOTE_TAB_LAN/, "运行分支渲染模式切换");
  assert.doesNotMatch(branch[1], /mobileRemote\.entry\.title/, "入口卡不能出现在运行分支里");
  const stoppedBranch = dialogSource.slice(branch.index + branch[0].length - 2);
  assert.match(stoppedBranch, /mobileRemote\.entry\.title/, "关闭态必须有入口卡标题");
  assert.match(stoppedBranch, /TID_MOBILE_REMOTE_START/, "入口卡必须带开启按钮");
});

test("运行态用局域网/公网两个 tab 切换，且状态条展示设备数", () => {
  assert.match(dialogSource, /role="tablist"/, "必须有模式切换 tablist");
  assert.match(dialogSource, /TID_MOBILE_REMOTE_TAB_LAN/);
  assert.match(dialogSource, /TID_MOBILE_REMOTE_TAB_PUBLIC/);
  assert.match(dialogSource, /TID_MOBILE_REMOTE_STATUS/, "必须有状态条");
  assert.match(dialogSource, /mobileRemote\.status\.devices/, "状态条必须展示已连接设备数");
  assert.match(
    dialogSource,
    /publicState === "running"[\s\S]*?setActiveTab\("public"\)/,
    "公网创建成功必须自动切到公网 tab",
  );
});

test("主链接默认单行省略，展开开关控制完整显示，复制始终复制完整地址", () => {
  assert.match(accessCardSource, /expanded \? "break-all whitespace-pre-wrap" : "truncate"/);
  assert.match(
    dialogSource,
    /expandTestId=\{TID_MOBILE_REMOTE_LINK_EXPAND\}/,
    "局域网入口必须接展开开关的测试标识",
  );
  assert.match(accessCardSource, /aria-expanded/, "展开开关必须可被读屏识别");
  const copyCall = accessCardSource.match(/<CopyLinkButton text=\{(\w+)\}/);
  assert.ok(copyCall, "复制按钮必须绑定完整链接变量");
  assert.equal(copyCall[1], "url", "复制按钮的 text 必须是完整 url");
});

test("重置 Token 收进「更多」菜单并经确认框二次确认", () => {
  assert.match(dialogSource, /TID_MOBILE_REMOTE_MORE/, "必须存在更多菜单触发器");
  assert.match(
    dialogSource,
    /data-testid=\{TID_MOBILE_REMOTE_RESET_TOKEN\}[\s\S]*?onSelect=\{\(\) => setResetConfirmOpen\(true\)\}/,
    "重置 Token 菜单项必须先打开确认框而不是直接执行",
  );
  assert.match(dialogSource, /<AlertDialog/, "必须有二次确认框");
  assert.match(
    dialogSource,
    /data-testid=\{TID_MOBILE_REMOTE_RESET_TOKEN_CONFIRM\}[\s\S]*?void view\.resetToken\(\)/,
    "确认按钮才执行 resetToken",
  );
  assert.equal(
    (dialogSource.match(/setResetConfirmOpen\(true\)/g) ?? []).length,
    1,
    "只有确认框这一条路径触发重置",
  );
});

test("公网失败拆「摘要 + 原始日志」，日志默认折叠，错误只归属失败 Provider 并提供替代动作", () => {
  assert.match(
    publicSectionSource,
    /const newlineIndex = rawError\.indexOf\("\\n"\)/,
    "错误必须按首个换行拆分摘要与日志",
  );
  assert.match(
    publicSectionSource,
    /const \[rawLogOpen, setRawLogOpen\] = useState\(false\)/,
    "原始日志必须默认折叠",
  );
  assert.match(
    publicSectionSource,
    /publicStatus\?\.state === "error" && publicStatus\.provider === provider/,
    "错误卡只归属失败时使用的 Provider",
  );
  assert.match(
    publicSectionSource,
    /const alternativeProviders = PUBLIC_TUNNEL_PROVIDERS\.filter\(/,
    "替代 Provider 按钮按目录生成",
  );
  assert.match(
    publicSectionSource,
    /item\.id !== provider && \(!item\.requiresToken \|\| namedConfigured\)/,
    "排除当前 Provider 与未配齐凭据的 named",
  );
  assert.match(publicSectionSource, /mobileRemote\.public\.switchToProvider/);
  assert.match(publicSectionSource, /mobileRemote\.public\.rawLog/);
  assert.doesNotMatch(
    publicSectionSource,
    /mobileRemote\.public\.switchProvider/,
    "旧的单一替代文案不得回归",
  );
});

test("创建中提供独立取消按钮并走 closePublicUrl，named 展示目标端口与漂移禁用", () => {
  assert.match(
    publicSectionSource,
    /\{creating \? \([\s\S]*?TID_MOBILE_REMOTE_PUBLIC_CANCEL[\s\S]*?onClick=\{\(\) => void view\.closePublicUrl\(\)\}/,
    "starting 时必须提供取消按钮并调用 closePublicUrl",
  );
  assert.match(publicSectionSource, /mobileRemote\.public\.cancel/);
  assert.match(publicSectionSource, /provider === "cloudflare-named" &&/);
  assert.match(publicSectionSource, /status\.port !== status\.config\.port/);
  assert.match(publicSectionSource, /Boolean\(namedPortDriftMessage\)/);
  assert.match(publicSectionSource, /mobileRemote\.public\.named\.target/);
  assert.match(publicSectionSource, /mobileRemote\.public\.named\.portDrift/);
});

test("操作区只在 enabled 时渲染，停止按钮常驻右侧", () => {
  const footer = dialogSource.match(/\{status\.enabled \? \(([\s\S]*?)\) : null\}/);
  assert.ok(footer, "操作区必须由 status.enabled 门控");
  assert.match(footer[1], /TID_MOBILE_REMOTE_STOP/, "操作区必须带停止按钮");
  assert.equal(
    (dialogSource.match(/data-testid=\{TID_MOBILE_REMOTE_STOP\}/g) ?? []).length,
    1,
    "停止按钮只能出现在操作区一处",
  );
});

test("中英文提供改版所需的全部文案，且被替换的旧文案已删除", () => {
  const requiredIds = [
    "mobileRemote.status.on",
    "mobileRemote.status.starting",
    "mobileRemote.status.off",
    "mobileRemote.status.devices",
    "mobileRemote.tab.lan",
    "mobileRemote.tab.public",
    "mobileRemote.entry.title",
    "mobileRemote.entry.desc",
    "mobileRemote.entry.hint",
    "mobileRemote.more",
    "mobileRemote.link.expand",
    "mobileRemote.link.collapse",
    "mobileRemote.tokenWarning",
    "mobileRemote.otherAddresses",
    "mobileRemote.resetToken.confirmTitle",
    "mobileRemote.resetToken.confirmAction",
    "mobileRemote.resetToken.cancel",
    "mobileRemote.public.badge",
    "mobileRemote.public.qrHint",
    "mobileRemote.public.switchToProvider",
    "mobileRemote.public.rawLog",
    "mobileRemote.public.cancel",
    "mobileRemote.public.named.target",
    "mobileRemote.public.named.portDrift",
    "mobileRemote.public.named.needsConfig",
    "mobileRemote.public.named.openSettings",
  ];
  for (const id of requiredIds) {
    assert.ok(id in zhCN, `zh-CN 缺少文案：${id}`);
    assert.ok(id in enUS, `en-US 缺少文案：${id}`);
  }
  for (const removedId of [
    "mobileRemote.connectedDevices",
    "mobileRemote.public.title",
    "mobileRemote.public.switchProvider",
  ]) {
    assert.ok(!(removedId in zhCN), `zh-CN 应删除不再使用的文案：${removedId}`);
    assert.ok(!(removedId in enUS), `en-US 应删除不再使用的文案：${removedId}`);
  }
});

test("spec 记录了新布局与错误展示规则", () => {
  assert.match(specSource, /状态条 \+ 单一入口面板 \+ 固定操作区/);
  assert.match(specSource, /查看原始日志/);
  assert.match(specSource, /改用 <Provider 名称>/);
  assert.match(specSource, /切换 Provider 后旧错误自动隐藏/);
  assert.match(specSource, /独立的「取消」按钮/);
});

test("浏览器观看画面设置只在 Web 端手机预览界面出现，桌面客户端各入口都不显示", () => {
  const connectDialogSource = readFileSync(
    new URL("../src/phone-connect/PhoneConnectDialog.tsx", import.meta.url),
    "utf8",
  );
  const sidePaneSource = readFileSync(
    new URL("../src/phone-connect/PhoneUseSidePaneContent.tsx", import.meta.url),
    "utf8",
  );
  const chromeMenuSource = readFileSync(
    new URL("../src/app-shell/WorkspaceShellChromeMenu.tsx", import.meta.url),
    "utf8",
  );
  const settingsGroupSource = readFileSync(
    new URL("../src/settings/PhoneConnectSettingsGroup.tsx", import.meta.url),
    "utf8",
  );
  const settingsPageSource = readFileSync(
    new URL("../src/SettingsPage.tsx", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(
    dialogSource,
    /PhoneStreamDebugPanel/,
    "桌面「手机远控」弹窗不得显示浏览器观看压缩设置",
  );
  assert.doesNotMatch(
    sidePaneSource,
    /PhoneStreamDebugPanel/,
    "AI 侧边只读预览不得显示浏览器观看压缩设置",
  );
  assert.match(
    connectDialogSource,
    /import \{ PhoneStreamDebugPanel \} from "@\/phone-connect\/PhoneStreamDebugPanel\.js"/,
    "手机互联面板接入浏览器观看画面设置",
  );
  assert.match(
    connectDialogSource,
    /\{showStreamSettings \? <PhoneStreamDebugPanel view=\{view\} \/> : null\}/,
    "只有 Web 端调用方显式开启时才在投屏画面下方显示设置区",
  );
  assert.match(
    chromeMenuSource,
    /<PhoneConnectDialog[\s\S]*?showStreamSettings=\{!isDesktop\}/,
    "chrome 菜单的手机面板只在非桌面端开启设置区",
  );
  assert.match(
    settingsGroupSource,
    /<PhoneConnectDialog[\s\S]*?showStreamSettings=\{!isDesktop\}/,
    "设置页的手机面板只在非桌面端开启设置区",
  );
  assert.match(
    settingsPageSource,
    /<PhoneConnectSettingsGroup isDesktop=\{Boolean\(isDesktop\)\} \/>/,
    "设置页把客户端桌面标志传给手机互联分组，Web 端才能显示设置区",
  );
  assert.equal(zhCN["phoneStreamDebug.title"], "浏览器观看画面设置");
  assert.match(zhCN["phoneStreamDebug.hint"] ?? "", /不影响 AI 截图与电脑端预览/);
  assert.match(
    enUS["phoneStreamDebug.hint"] ?? "",
    /AI screenshots and desktop preview are unaffected/,
  );
});
