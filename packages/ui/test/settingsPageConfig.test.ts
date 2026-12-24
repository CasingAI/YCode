import assert from "node:assert/strict";
import test from "node:test";
import enUS from "../src/i18n/locales/en-US.js";
import zhCN from "../src/i18n/locales/zh-CN.js";
import { createSettingsPageConfig } from "../src/settings/settingsPageConfig.js";
import { isSettingsSectionEnabled } from "../src/lib/settingsNavigation.js";

test("模型供应商入口位于独立模型分类，并保留原 section id", () => {
  const { settingsSectionGroups, settingsSections } =
    createSettingsPageConfig();
  const groupIds = settingsSectionGroups.map((group) => group.id);

  assert.deepEqual(groupIds, [
    "basics",
    "models",
    "agentCapabilities",
    "dataAndStats",
  ]);

  const modelGroup = settingsSectionGroups.find(
    (group) => group.id === "models",
  );
  assert.ok(modelGroup, "模型分类应出现在设置侧栏分组中");
  assert.deepEqual(
    modelGroup.sections.map((section) => section.id),
    ["modelProvider", "modelGroups"],
  );
  assert.equal(modelGroup.sections[0]?.titleId, "settings.modelProviderTitle");
  assert.equal(modelGroup.sections[1]?.titleId, "settings.modelGroupsTitle");

  const basicsGroup = settingsSectionGroups.find(
    (group) => group.id === "basics",
  );
  assert.ok(basicsGroup, "基础设置分类应存在");
  assert.equal(
    basicsGroup.sections.some((section) => section.id === "modelProvider"),
    false,
  );
  assert.equal(
    settingsSections.find((section) => section.id === "modelProvider")?.groupId,
    "models",
  );
});

test("模型分类和供应商入口提供中英文文案", () => {
  assert.equal(zhCN["settings.sidebar.group.models"], "模型");
  assert.equal(zhCN["settings.modelProviderTitle"], "供应商和模型");
  assert.equal(enUS["settings.sidebar.group.models"], "Models");
  assert.equal(enUS["settings.modelProviderTitle"], "Providers and models");
});

test("声音与提醒是基础分区、紧跟外观，并提供中英文文案", () => {
  const { settingsSectionGroups, settingsSections } =
    createSettingsPageConfig();
  const basicsGroup = settingsSectionGroups.find(
    (group) => group.id === "basics",
  );
  assert.ok(basicsGroup, "基础设置分类应存在");
  const ids = basicsGroup.sections.map((section) => section.id);
  assert.ok(ids.includes("sounds"), "基础分区应包含声音与提醒");
  assert.ok(
    ids.indexOf("sounds") > ids.indexOf("appearance"),
    "声音与提醒应排在外观之后",
  );
  assert.equal(
    settingsSections.find((section) => section.id === "sounds")?.titleId,
    "settings.sounds.title",
  );

  assert.equal(zhCN["settings.sounds.title"], "声音与提醒");
  assert.equal(enUS["settings.sounds.title"], "Sounds & notifications");
  assert.equal(zhCN["settings.sounds.event.completed"], "任务完成");
  assert.equal(enUS["settings.sounds.event.failed"], "Task failed");
  assert.equal(zhCN["settings.sounds.pack.minimal"], "简约");
  assert.equal(enUS["settings.sounds.pack.zen"], "Zen");
  // 全量 12 包风格名中英齐备。
  assert.equal(zhCN["settings.sounds.pack.mechanical"], "机械");
  assert.equal(enUS["settings.sounds.pack.cinematic"], "Cinematic");
  assert.equal(zhCN["settings.sounds.pack.arcade"], "街机");
  assert.equal(enUS["settings.sounds.pack.scifi"], "Sci-Fi");
});

test("存储分区始终存在；Computer Use 分组与小米手机控制条目只在服务可用时出现", () => {
  for (const config of [
    createSettingsPageConfig(),
    createSettingsPageConfig({ phoneConnectAvailable: true }),
  ]) {
    assert.ok(
      config.settingsSections.some((section) => section.id === "storage"),
    );
  }
  // CUA（computerUse 条目）在隐藏清单里：插件实体未开源，入口可见即报 Plugin not found。
  assert.equal(isSettingsSectionEnabled("computerUse"), false);
  assert.equal(
    createSettingsPageConfig().settingsSections.some((s) => s.id === "phoneConnect"),
    false,
  );

  const withService = createSettingsPageConfig({ phoneConnectAvailable: true });
  assert.ok(
    withService.settingsSections.some((s) => s.id === "phoneConnect"),
    "服务可用时应出现「小米手机控制」条目",
  );
  const computerUseGroup = withService.settingsSectionGroups.find(
    (group) => group.id === "computerUse",
  );
  assert.ok(computerUseGroup, "服务可用时应出现 Computer Use 一级分组");
  assert.deepEqual(
    computerUseGroup.sections.map((section) => section.id),
    ["phoneConnect"],
  );
  // 组标题字面使用 "Computer Use"（不译作「电脑控制」）。
  assert.equal(computerUseGroup.titleId, "settings.computerUse.title");
  assert.equal(zhCN["settings.computerUse.title"], "Computer Use");
  assert.equal(enUS["settings.computerUse.title"], "Computer Use");
});
