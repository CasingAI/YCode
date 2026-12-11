// 下线回归：Web 远控不再提供社群/外部反馈入口且不请求帮助配置；
// 所有端的新任务页不再展示推荐、不再为推荐读取 client scenes。
// ui 包测试为源码断言式（无 jsdom），浏览器请求由独立 Chromium 用例覆盖。
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import {
  appSettingsPatchSchema,
  appSettingsSchema,
} from "../../shared/src/validationAppSettings.js";
import { createQuickPickCommands } from "../src/quickpick/quickPickCommands.js";

function readUi(relative: string): string {
  return readFileSync(new URL(`../src/${relative}`, import.meta.url), "utf8");
}

function readRepo(relative: string): string {
  return readFileSync(new URL(`../../../${relative}`, import.meta.url), "utf8");
}

const noop = () => {};

function buildCommands(withHelpCapabilities: boolean) {
  return createQuickPickCommands({
    allowOpenWorkspace: true,
    canOpenCommunity: withHelpCapabilities,
    isSidebarVisible: true,
    isLoggedIn: false,
    themeTarget: "dark",
    shortcuts: {
      newTask: "Ctrl+N",
      openWorkspace: "Ctrl+O",
      toggleSidebar: "Ctrl+B",
      toggleTerminal: "Ctrl+`",
    },
    handlers: {
      createTask: noop,
      openWorkspace: noop,
      openSettings: noop,
      openSkillsSettings: noop,
      openMcpSettings: noop,
      switchTheme: noop,
      ...(withHelpCapabilities
        ? { openFeedback: noop, openCommunity: noop }
        : {}),
      openProductDocs: noop,
      toggleSidebar: noop,
      toggleTerminal: noop,
      togglePreview: noop,
      openTerminalTab: noop,
      openBrowserTab: noop,
      openReviewTab: noop,
    },
  });
}

test("命令中心按平台能力注册帮助命令：无能力平台不出现反馈与社群命令", () => {
  const webIds = buildCommands(false).map((command) => command.id);
  assert.ok(!webIds.includes("feedback"), "Web 命令中心不应有外部反馈命令");
  assert.ok(!webIds.includes("community"), "Web 命令中心不应有社群命令");
  assert.ok(webIds.includes("product-docs"), "文档入口必须保留");

  const desktopIds = buildCommands(true).map((command) => command.id);
  assert.ok(desktopIds.includes("feedback"), "Desktop 命令中心应保留反馈命令");
  assert.ok(desktopIds.includes("community"), "Desktop 命令中心应保留社群命令");
});

test("Web 平台不再实现远端帮助配置读取，communityUrl 已删除", () => {
  assert.equal(
    existsSync(new URL("../../web/src/communityUrl.ts", import.meta.url)),
    false,
    "packages/web/src/communityUrl.ts 必须删除",
  );
  const webMain = readRepo("packages/web/src/main.tsx");
  assert.doesNotMatch(webMain, /resolveWebHelpConfig|resolveWebCommunityUrl/);
  assert.doesNotMatch(webMain, /openFeedback|openCommunity|canOpenCommunity/);
});

test("共享界面不再为社群入口发起可用性检查", () => {
  const appSource = readUi("App.tsx");
  assert.doesNotMatch(appSource, /platform\.canOpenCommunity\(/);
  assert.doesNotMatch(appSource, /setCanOpenCommunityFromQuickPick/);
});

test("设置帮助菜单按平台能力渲染社群入口", () => {
  const helpMenu = readUi("WorkspaceHelpMenuButton.tsx");
  assert.match(helpMenu, /typeof platform\.openCommunity === "function"/);
  assert.match(helpMenu, /\{canOpenCommunity \? \(/);
});

test("新任务页不再挂载推荐容器，旧设置不会恢复推荐", () => {
  const sessionPane = readUi("v4/SessionPane.tsx");
  assert.doesNotMatch(sessionPane, /ConversationDraftSuggestedPromptsContainer/);
  assert.doesNotMatch(sessionPane, /proactiveSuggestionsEnabled/);
  assert.equal(
    existsSync(new URL("../src/v4/ConversationDraftSuggestedPromptsContainer.tsx", import.meta.url)),
    false,
    "推荐容器必须删除",
  );
  assert.equal(
    existsSync(new URL("../src/v4/featureSuggestedPrompts.ts", import.meta.url)),
    false,
    "办公模式内置推荐语料必须删除",
  );
  assert.equal(
    existsSync(new URL("../src/v4/useDraftSuggestedPromptItems.ts", import.meta.url)),
    false,
    "远端推荐读取钩子必须删除",
  );
});

test("推荐不会触发 clientScenesService.list，但自动化模板仍读取场景目录", () => {
  const sessionPane = readUi("v4/SessionPane.tsx");
  assert.doesNotMatch(sessionPane, /useDraftSuggestedPromptItems|clientScenesService/);
  const automationTemplates = readUi("settings/useAutomationTemplates.ts");
  assert.match(automationTemplates, /useClientScenesResource\(clientScenesService\)/);
});

test("设置页删除主动任务推荐入口，仅保留存量字段兼容读取", () => {
  const settingsHelpers = readUi("settingsPageHelpers.tsx");
  assert.doesNotMatch(settingsHelpers, /ProactiveSuggestionsSetting/);
  assert.equal(
    existsSync(new URL("../src/settings/ProactiveSuggestionsSetting.tsx", import.meta.url)),
    false,
    "主动任务推荐设置组件必须删除",
  );
  // 历史值 true 必须能被旧设置文件正常读取，字段不再产生效果由无读取方保证。
  const parsed = appSettingsSchema.parse({ proactiveSuggestionsEnabled: true });
  assert.equal(parsed.proactiveSuggestionsEnabled, true);
  const patched = appSettingsPatchSchema.parse({ proactiveSuggestionsEnabled: true });
  assert.equal(patched.proactiveSuggestionsEnabled, true);
});

test("推荐专属插件解析链已删除，通用插件目录保留", () => {
  const protocol = readRepo("packages/shared/src/zcode-protocol/index.ts");
  assert.doesNotMatch(protocol, /pluginsResolveSuggestedReference|ResolveSuggestedReference/);
  const pluginManagement = readRepo("packages/services/src/plugins/pluginManagement.ts");
  assert.doesNotMatch(pluginManagement, /resolveSuggestedPluginReference/);
  assert.match(pluginManagement, /getPluginReferenceCatalog/);
  const cliCatalog = readRepo(
    "apps/zcode-cli/packages/bootstrap/src/zcode-protocol/plugin-reference-catalog.ts",
  );
  assert.doesNotMatch(cliCatalog, /resolveSuggestedPluginReference/);
  assert.match(cliCatalog, /getPluginReferenceCatalog/);
});

test("Desktop 帮助配置链路保留", () => {
  const desktopHelpConfig = readRepo("packages/desktop/src/main/desktopHelpConfig.ts");
  assert.match(desktopHelpConfig, /buildHelpAppConfigUrl/);
  const sharedHelpConfig = readRepo("packages/shared/src/helpAppConfig.ts");
  assert.match(sharedHelpConfig, /createHelpAppConfigReader/);
});
