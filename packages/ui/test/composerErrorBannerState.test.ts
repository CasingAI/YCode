import assert from "node:assert/strict";
import test from "node:test";
import { resolveComposerErrorBannerAction } from "../src/v4/composer/composerErrorBannerState.js";

// 输入区上方错误横幅的动作判定（docs/specs/composer-model-switch-continuity.md）：
// composerError 按「readiness 门禁 → 发送失败 → workspace 草稿目录水合失败 →
// 会话 lastError 投影」取第一个非空错误，横幅动作必须跟当前展示的那一个错误走。

function resolve(input: {
  readiness?: boolean;
  send?: boolean;
  draft?: boolean;
  continuable?: string | null;
}) {
  return resolveComposerErrorBannerAction({
    hasDraftModelReadinessError: input.readiness ?? false,
    hasSendSubmissionError: input.send ?? false,
    hasWorkspaceDraftError: input.draft ?? false,
    continuableFailedTurnId: input.continuable ?? null,
  });
}

test("最高优先级错误存在时不挂任何动作（readiness 门禁自有横幅）", () => {
  assert.deepEqual(resolve({ readiness: true, draft: true, continuable: "turn-1" }), {
    kind: "none",
  });
  assert.deepEqual(resolve({ send: true, draft: true, continuable: "turn-1" }), {
    kind: "none",
  });
});

test("草稿目录水合失败：动作是重新触发同一单飞水合，不叠加「继续」", () => {
  assert.deepEqual(resolve({ draft: true, continuable: "turn-1" }), {
    kind: "retryDraftCatalogHydration",
  });
  assert.deepEqual(resolve({ draft: true }), { kind: "retryDraftCatalogHydration" });
});

test("可续跑的会话中断：沿用既有「继续」动作", () => {
  assert.deepEqual(resolve({ continuable: "turn-2" }), { kind: "continueSuspendedTurn" });
});

test("没有可展示动作时为 none", () => {
  assert.deepEqual(resolve({}), { kind: "none" });
  assert.deepEqual(resolve({ continuable: null }), { kind: "none" });
});
