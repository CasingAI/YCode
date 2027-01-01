import assert from "node:assert/strict";
import test from "node:test";
import type { ZCodeProtocolAgentServerContext } from "../src/zcode-protocol/server-types.js";
import { updateOcrModelTier } from "../src/zcode-protocol/ocr-model-tier.js";

// spec: docs/specs/sandbox-tiny-image.md
// Host 同步离线 OCR 档位到 CLI，CLI 只写入 workspace 级运行时偏好；
// 已开始的识别保持原档位，后续新识别读取最新值。

const WORKSPACE = {
  workspacePath: "C:/ws/demo",
  workspaceKey: "C:/ws/demo",
};

function context(): ZCodeProtocolAgentServerContext {
  return {
    appRuntimePreferences: {
      ocrModelTier: "small",
    },
  } as unknown as ZCodeProtocolAgentServerContext;
}

test("workspace/updateOcrModelTier：写入档位并回显", async () => {
  const target = context();
  const result = await updateOcrModelTier(target, {
    workspace: WORKSPACE,
    tier: "tiny",
  });
  assert.equal(target.appRuntimePreferences.ocrModelTier, "tiny");
  assert.deepEqual(result, { workspace: WORKSPACE, tier: "tiny" });

  await updateOcrModelTier(target, { workspace: WORKSPACE, tier: "small" });
  assert.equal(target.appRuntimePreferences.ocrModelTier, "small");
});

test("workspace/updateOcrModelTier：非法档位与额外字段被 parseParams 拒绝且不污染缓存", async () => {
  const target = context();
  for (const params of [
    { workspace: WORKSPACE, tier: "medium" },
    { workspace: WORKSPACE, tier: "large" },
    { workspace: WORKSPACE, tier: 1 },
    { workspace: WORKSPACE, tier: "tiny", extra: true },
  ]) {
    await assert.rejects(
      updateOcrModelTier(target, params),
      (error: unknown) => (error as { code?: number }).code === -32602,
    );
    assert.equal(target.appRuntimePreferences.ocrModelTier, "small");
  }
});
