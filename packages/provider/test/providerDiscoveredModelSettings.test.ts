import assert from "node:assert/strict";
import test from "node:test";
import {
  ModelConfig,
  ModelConfigRules,
  ProviderConfig,
  ProviderConfigMap,
  ProviderConfigResolver,
  ProviderSettingsFacade,
  type ProviderRegistryServiceSnapshot,
} from "../src/index.js";

test("设置视图只从发现层投影同步标签，完整模型 ID 不变", () => {
  const providerId = "personal:proxy-test";
  const syncedId = "codex-test/vendor/model";
  const manualId = "vendor/manual";
  const personalProviders = new ProviderConfigMap([
    [providerId, new ProviderConfig({ personalModelIds: [syncedId, manualId] })],
  ]);
  const personalModels = ModelConfigRules.empty().setExact(
    providerId,
    manualId,
    new ModelConfig({ displayName: "手动模型名称" }),
  );
  const discoveredModelRules = ModelConfigRules.empty().setExact(
    providerId,
    syncedId,
    new ModelConfig({ displayName: "vendor/model" }),
  );
  const config = {
    zcodeBuiltinProviders: ProviderConfigMap.empty(),
    zcodeBuiltinModelRules: ModelConfigRules.empty(),
    personalProviders,
    personalModels,
    discoveredModelRules,
  };
  const snapshot = {
    config,
    registry: { revision: 1 },
    account: { states: {} },
    resolution: new ProviderConfigResolver().resolve({
      ...config,
      accountProviders: ProviderConfigMap.empty(),
    }),
  } as ProviderRegistryServiceSnapshot;
  const view = new ProviderSettingsFacade({
    getSnapshot: () => snapshot,
    getView: () => snapshot.registry,
    refresh: async () => snapshot,
    onDidChange: () => () => undefined,
  }).getView();
  const models = view.providers.find((provider) => provider.providerId === providerId)?.models;
  assert.deepEqual(
    models?.map(({ modelId, discoveredDisplayName }) => [modelId, discoveredDisplayName]),
    [
      [syncedId, "vendor/model"],
      [manualId, undefined],
    ],
  );
});
