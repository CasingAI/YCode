import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import enUS from "../src/i18n/locales/en-US.js";
import zhCN from "../src/i18n/locales/zh-CN.js";

/**
 * 「设置 → 网络 → 远程控制」高级配置分组的接线校验。
 *
 * 本包没有 DOM 渲染基建，沿用仓库的源码断言风格：只校验结构关键点，
 * 不作为浏览器交互验证。交互验收场景见 docs/specs/mobile-remote-control.md（35–43）。
 */

const groupSource = readFileSync(
  new URL("../src/settings/RemoteControlSettingsGroup.tsx", import.meta.url),
  "utf8",
);
const settingsPageSource = readFileSync(
  new URL("../src/SettingsPage.tsx", import.meta.url),
  "utf8",
);
const publicSectionSource = readFileSync(
  new URL("../src/mobile-remote-control/PublicTunnelSection.tsx", import.meta.url),
  "utf8",
);
const hookSource = readFileSync(
  new URL("../src/hooks/useMobileRemoteControl.ts", import.meta.url),
  "utf8",
);
const specSource = readFileSync(
  new URL("../../../docs/specs/mobile-remote-control.md", import.meta.url),
  "utf8",
);

test("设置组走远控服务 RPC，不走全局 settings patch（凭据不进 settings.json 链路）", () => {
  assert.match(groupSource, /useMobileRemoteControl/, "读写必须经远控服务的 hook");
  assert.match(groupSource, /view\.updateConfig/, "保存必须走 updateConfig 单一命令入口");
  assert.doesNotMatch(
    groupSource,
    /useSettings|settingsStore|patchSettings/,
    "不允许接全局设置链路",
  );
});

test("Web 端没有远控服务时不渲染该分组", () => {
  assert.match(
    groupSource,
    /if \(!view\.available\) \{\s*return null;/,
    "available 为 false 时必须返回 null",
  );
});

test("四行配置齐全：端口、首选网卡地址、默认服务商、自建 Tunnel 凭据", () => {
  assert.match(groupSource, /settings\.remoteControl\.port\.label/);
  assert.match(groupSource, /settings\.remoteControl\.preferredAddress\.label/);
  assert.match(groupSource, /settings\.remoteControl\.defaultProvider\.label/);
  assert.match(groupSource, /settings\.remoteControl\.named\.title/);
  // named 是密码态输入，且不回显已保存原文（localNamedToken 初始为空串）。
  assert.match(groupSource, /type="password"/, "token 输入必须是密码态");
  assert.match(groupSource, /useState\(""\)/, "token 不从 config 回显原文");
});

test("运行中改端口必须先过确认框，确认后才提交 updateConfig", () => {
  assert.match(groupSource, /setRestartConfirmOpen\(true\)/, "端口重建前必须弹确认框");
  assert.equal(
    (groupSource.match(/setRestartConfirmOpen\(true\)/g) ?? []).length,
    1,
    "只有运行中改端口这一条路径触发确认框",
  );
  assert.match(
    groupSource,
    /<AlertDialogAction[\s\S]*?void applyPatch\(\{ port: parsedPort \}\)/,
    "确认动作才提交端口修改",
  );
  assert.match(groupSource, /settings\.remoteControl\.portRestart\.body/, "后果说明写在确认框里");
});

test("保存前用契约层校验拦截非法输入，Host 抛错时展示可读文案", () => {
  assert.match(groupSource, /validateRemoteControlConfigPatch/, "本地预检用契约层同一套规则");
  assert.match(groupSource, /role="alert"/, "错误要可被读屏识别");
});

test("设置页把分组接进网络分区", () => {
  assert.match(
    settingsPageSource,
    /<RemoteControlSettingsGroup \/>/,
    "network 分支必须渲染远程控制分组",
  );
  assert.match(
    settingsPageSource,
    /import \{ RemoteControlSettingsGroup \} from "@\/settings\/RemoteControlSettingsGroup\.js"/,
  );
});

test("弹窗公网 tab：named 无子域名输入、凭据摘要或可点的直达设置入口", () => {
  assert.match(
    publicSectionSource,
    /status\.config\.defaultPublicProvider/,
    "下拉初始选中项必须来自设置的默认服务商",
  );
  assert.match(publicSectionSource, /needsCredential/, "named 的表单分支必须存在");
  assert.match(publicSectionSource, /mobileRemote\.public\.named\.summary/, "已配置时显示凭据摘要");
  assert.match(
    publicSectionSource,
    /const namedNeedsConfig = needsCredential && !namedConfigured/,
    "未配置判定复用同一份凭据完整性",
  );
  assert.match(
    publicSectionSource,
    /namedNeedsConfig \? \([\s\S]*?TID_MOBILE_REMOTE_PUBLIC_OPEN_SETTINGS[\s\S]*?onClick=\{onOpenSettings\}/,
    "未配置时主按钮必须是直达设置的「去设置配置」",
  );
  assert.doesNotMatch(
    publicSectionSource,
    /\(needsCredential && !namedConfigured\)/,
    "未配置时不再渲染禁用态的创建按钮",
  );
});

test("弹窗「去设置配置」关闭弹窗并带意图直达设置 → 网络分区", () => {
  const dialogSource = readFileSync(
    new URL("../src/MobileRemoteControlDialog.tsx", import.meta.url),
    "utf8",
  );
  assert.match(dialogSource, /setPendingSettingsSection\("network"\)/);
  assert.match(dialogSource, /openSettingsTab\(\)/, "必须打开设置标签页");
  assert.match(dialogSource, /onOpenChange\(false\)/, "跳转前关闭弹窗");
  assert.match(
    dialogSource,
    /<PublicTunnelSection view=\{view\} onOpenSettings=\{handleOpenRemoteSettings\}/,
  );
});

test("named 配置完整性与清除：徽标共用判定，保存清空 token，支持清除配置", () => {
  assert.match(groupSource, /isNamedPublicTunnelConfigured/);
  assert.match(groupSource, /const namedConfigured = isNamedPublicTunnelConfigured\(config\)/);
  assert.match(groupSource, /namedConfigured\s*\?\s*"settings\.remoteControl\.named\.configured"/);
  assert.match(
    groupSource,
    /applyPatch\(patch\)\.then\(\(saved\) => \{[\s\S]*?if \(saved\) setLocalNamedToken\(""\)/,
    "保存成功后清空 token 输入框，不在渲染层滞留凭据",
  );
  assert.match(groupSource, /handleNamedClear/);
  assert.match(
    groupSource,
    /applyPatch\(\{ cloudflareNamedToken: null, cloudflarePublicUrl: null \}\)/,
    "清除配置同时撤销 token 与公网地址",
  );
  assert.match(groupSource, /onClick=\{handleNamedClear\}/);
  assert.match(groupSource, /settings\.remoteControl\.named\.clear/);
  assert.match(groupSource, /settings\.remoteControl\.named\.target/);
});

test("创建公网链接不占用全局 pending，创建期间取消与停止仍可点", () => {
  assert.match(hookSource, /if \(action !== "createPublicUrl"\) setPending\(true\)/);
  assert.match(
    hookSource,
    /if \(action !== "createPublicUrl" && mountedRef\.current\) setPending\(false\)/,
  );
});

test("hook 提供 updateConfig 且只对它冒泡异常（其余动作的失败由状态事件广播）", () => {
  assert.match(hookSource, /updateConfig: \(patch: MobileRemoteControlConfigPatch\)/);
  assert.match(
    hookSource,
    /if \(action === "updateConfig"\) \{\s*throw cause;/,
    "校验错误只对 updateConfig 冒泡",
  );
});

test("中英文提供设置分组所需的全部文案", () => {
  const requiredIds = [
    "mobileRemote.public.provider.cloudflare-named",
    "mobileRemote.public.providerHint.cloudflare-named",
    "mobileRemote.public.named.summary",
    "mobileRemote.public.named.needsConfig",
    "mobileRemote.public.named.openSettings",
    "mobileRemote.public.named.target",
    "mobileRemote.public.named.portDrift",
    "settings.remoteControl.title",
    "settings.remoteControl.description",
    "settings.remoteControl.port.label",
    "settings.remoteControl.port.description",
    "settings.remoteControl.port.placeholder",
    "settings.remoteControl.preferredAddress.label",
    "settings.remoteControl.preferredAddress.description",
    "settings.remoteControl.preferredAddress.placeholder",
    "settings.remoteControl.defaultProvider.label",
    "settings.remoteControl.defaultProvider.description",
    "settings.remoteControl.named.title",
    "settings.remoteControl.named.description",
    "settings.remoteControl.named.tokenPlaceholder",
    "settings.remoteControl.named.publicUrlPlaceholder",
    "settings.remoteControl.named.configured",
    "settings.remoteControl.named.notConfigured",
    "settings.remoteControl.named.target",
    "settings.remoteControl.named.clear",
    "settings.remoteControl.portRestart.title",
    "settings.remoteControl.portRestart.body",
    "settings.remoteControl.portRestart.confirm",
    "settings.remoteControl.portRestart.cancel",
  ];
  for (const id of requiredIds) {
    assert.ok(id in zhCN, `zh-CN 缺少文案：${id}`);
    assert.ok(id in enUS, `en-US 缺少文案：${id}`);
  }
});

test("spec 记录了设置分区与 cloudflare-named 规则", () => {
  assert.match(specSource, /设置分区承载高级配置/);
  assert.match(specSource, /cloudflare-named/);
  assert.match(specSource, /updateConfig/);
  assert.match(specSource, /version 3/);
});
