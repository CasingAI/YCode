import assert from "node:assert/strict";
import test from "node:test";
import { appRuntimePreferencesChangedBroadcastPayloadSchema } from "../src/app-runtime-preferences.js";
import {
  appSettingsPatchSchema,
  appSettingsSchema,
  ocrModelTierSchema,
} from "../src/validationAppSettings.js";
import {
  zcodeWorkspaceUpdateOcrModelTierParamsSchema,
  zcodeWorkspaceUpdateOcrModelTierResultSchema,
} from "../src/zcode-protocol/index.js";

// spec: docs/specs/sandbox-tiny-image.md
// AppSettings.ocrModelTier 是唯一事实：缺省 small，只允许 tiny/small 两档（不含 Medium）。

test("AppSettings 离线 OCR 档位默认 small，只接受 tiny 与 small", () => {
  const settings = appSettingsSchema.parse({});
  assert.equal(settings.ocrModelTier, "small");

  assert.equal(ocrModelTierSchema.parse("tiny"), "tiny");
  assert.equal(ocrModelTierSchema.parse("small"), "small");
  for (const invalid of ["medium", "large", "", "TINY", null, 1]) {
    assert.equal(ocrModelTierSchema.safeParse(invalid).success, false);
    assert.equal(appSettingsSchema.safeParse({ ocrModelTier: invalid }).success, false);
    assert.equal(appSettingsPatchSchema.safeParse({ ocrModelTier: invalid }).success, false);
  }

  assert.equal(appSettingsSchema.parse({ ocrModelTier: "tiny" }).ocrModelTier, "tiny");
  assert.equal(appSettingsPatchSchema.parse({ ocrModelTier: "small" }).ocrModelTier, "small");
  assert.equal(appSettingsPatchSchema.parse({}).ocrModelTier, undefined);
});

test("运行时偏好广播缺省 small，拒绝非法档位", () => {
  const defaults = appRuntimePreferencesChangedBroadcastPayloadSchema.parse({
    askUserQuestionAutoResolutionEnabled: true,
    modelIoRecordingEnabled: true,
    modelIoFullRetentionEnabled: false,
    dynamicWorkflowEnabled: true,
    automationEnabled: false,
  });
  assert.equal(defaults.ocrModelTier, "small");

  const tiny = appRuntimePreferencesChangedBroadcastPayloadSchema.parse({
    askUserQuestionAutoResolutionEnabled: true,
    modelIoRecordingEnabled: true,
    modelIoFullRetentionEnabled: false,
    dynamicWorkflowEnabled: true,
    automationEnabled: false,
    ocrModelTier: "tiny",
  });
  assert.equal(tiny.ocrModelTier, "tiny");

  assert.equal(
    appRuntimePreferencesChangedBroadcastPayloadSchema.safeParse({
      askUserQuestionAutoResolutionEnabled: true,
      modelIoRecordingEnabled: true,
      modelIoFullRetentionEnabled: false,
      dynamicWorkflowEnabled: true,
      automationEnabled: false,
      ocrModelTier: "medium",
    }).success,
    false,
  );
});

test("workspace/updateOcrModelTier 协议参数与结果只接受两档且禁止额外字段", () => {
  const workspace = { workspacePath: "C:/ws/demo", workspaceKey: "C:/ws/demo" };
  assert.equal(
    zcodeWorkspaceUpdateOcrModelTierParamsSchema.safeParse({ workspace, tier: "tiny" }).success,
    true,
  );
  assert.equal(
    zcodeWorkspaceUpdateOcrModelTierParamsSchema.safeParse({ workspace, tier: "small" }).success,
    true,
  );
  assert.equal(
    zcodeWorkspaceUpdateOcrModelTierParamsSchema.safeParse({ workspace, tier: "medium" }).success,
    false,
  );
  assert.equal(
    zcodeWorkspaceUpdateOcrModelTierParamsSchema.safeParse({
      workspace,
      tier: "tiny",
      extra: true,
    }).success,
    false,
  );
  assert.equal(
    zcodeWorkspaceUpdateOcrModelTierResultSchema.safeParse({ workspace, tier: "small" }).success,
    true,
  );
  assert.equal(
    zcodeWorkspaceUpdateOcrModelTierResultSchema.safeParse({ workspace, tier: "large" }).success,
    false,
  );
});
