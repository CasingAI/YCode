import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import enUS from "../src/i18n/locales/en-US.js";
import zhCN from "../src/i18n/locales/zh-CN.js";

// spec: docs/specs/sandbox-tiny-image.md
// 设置页只提供 Tiny/Small 两档，默认 Small；变更通过共享设置链路同步到 Host/CLI。

function readSource(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), "utf8");
}

const settingsPage = readSource("../src/SettingsPage.tsx");
const settingsHelpers = readSource("../src/settingsPageHelpers.tsx");
const settingService = readSource("../src/hooks/useSettingService.ts");
const rootSource = readSource("../src/Root.tsx");

test("通用设置渲染离线 OCR 档位下拉，只含 Tiny 与 Small", () => {
  assert.match(
    settingsHelpers,
    /const OCR_MODEL_TIER_OPTIONS[^=]*=\s*\["tiny",\s*"small"\]/,
    "档位选项只包含 tiny 与 small",
  );
  assert.match(settingsHelpers, /ocrModelTier\s*=\s*"small"/, "界面缺省档位为 small");
  assert.match(settingsHelpers, /settings\.ocrModelTierDescription/);
  assert.match(
    settingsHelpers,
    /data-testid=\{TID_SETTINGS_OCR_MODEL_TIER_SELECT_TRIGGER\}/,
    "下拉触发器带稳定测试标记",
  );
  assert.match(
    settingsHelpers,
    /data-testid=\{testId\(TID_SETTINGS_OCR_MODEL_TIER_SELECT_ITEM, tier\)\}/,
    "每个档位选项带稳定测试标记",
  );
});

test("设置页把档位读写到共享设置，并同步运行时偏好", () => {
  assert.match(settingsPage, /sharedSettings\?\.ocrModelTier === "tiny" \? "tiny" : "small"/);
  assert.match(settingsPage, /featureId: "settings\.ocr"/);
  assert.match(settingsPage, /updateSharedSettings\(\{ ocrModelTier: tier \}\)/);
  assert.match(settingsPage, /ocrModelTier=\{ocrModelTier\}/);
  assert.match(settingsPage, /onOcrModelTierChange=\{handleOcrModelTierChange\}/);

  assert.match(settingService, /patch\.ocrModelTier !== undefined/);
  assert.match(settingService, /settingsStore\.snapshot\.settings\?\.ocrModelTier === "tiny"/);
  assert.match(settingService, /syncAppRuntimePreferences\(preferences\)/);
  assert.match(settingService, /APP_RUNTIME_PREFERENCES_CHANGED_BROADCAST_CHANNEL/);

  assert.match(
    rootSource,
    /ocrModelTier: appSettings\.ocrModelTier === "tiny" \? "tiny" : "small"/,
  );
});

test("中英文均提供 OCR 档位设置文案", () => {
  const requiredIds = [
    "settings.ocrModelTier",
    "settings.ocrModelTierDescription",
    "settings.ocrModelTier.tiny",
    "settings.ocrModelTier.small",
  ] as const;
  for (const id of requiredIds) {
    assert.equal(typeof zhCN[id], "string", `zh-CN 缺少 ${id}`);
    assert.equal(typeof enUS[id], "string", `en-US 缺少 ${id}`);
  }
});
