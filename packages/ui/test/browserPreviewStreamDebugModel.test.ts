import assert from "node:assert/strict";
import test from "node:test";
import { BROWSER_PREVIEW_CAPTURE_DEFAULTS } from "@zcode/shared";
import {
  draftFromCaptureConfig,
  parseCaptureDraft,
  sameCaptureConfig,
} from "../src/browser-preview/browserPreviewStreamDebugModel.js";

test("草稿往返：生效参数转草稿再校验回原值", () => {
  const draft = draftFromCaptureConfig(BROWSER_PREVIEW_CAPTURE_DEFAULTS);
  assert.deepEqual(draft, { fps: "3", quality: "60", maxWidth: "1280", maxHeight: "1280" });
  const parsed = parseCaptureDraft(draft);
  assert.equal(parsed.errorId, null);
  assert.deepEqual(parsed.config, BROWSER_PREVIEW_CAPTURE_DEFAULTS);
});

test("非法输入按共享层范围逐项报错，错误 key 可本地化", () => {
  // 非整数。
  assert.equal(
    parseCaptureDraft({ fps: "abc", quality: "60", maxWidth: "1280", maxHeight: "1280" }).errorId,
    "browserPreviewStreamDebug.error.integer",
  );
  assert.equal(
    parseCaptureDraft({ fps: "3.5", quality: "60", maxWidth: "1280", maxHeight: "1280" }).errorId,
    "browserPreviewStreamDebug.error.integer",
  );
  // 各自越界。
  assert.equal(
    parseCaptureDraft({ fps: "0", quality: "60", maxWidth: "1280", maxHeight: "1280" }).errorId,
    "browserPreviewStreamDebug.error.fpsRange",
  );
  assert.equal(
    parseCaptureDraft({ fps: "31", quality: "60", maxWidth: "1280", maxHeight: "1280" }).errorId,
    "browserPreviewStreamDebug.error.fpsRange",
  );
  assert.equal(
    parseCaptureDraft({ fps: "3", quality: "101", maxWidth: "1280", maxHeight: "1280" }).errorId,
    "browserPreviewStreamDebug.error.qualityRange",
  );
  assert.equal(
    parseCaptureDraft({ fps: "3", quality: "60", maxWidth: "239", maxHeight: "1280" }).errorId,
    "browserPreviewStreamDebug.error.widthRange",
  );
  assert.equal(
    parseCaptureDraft({ fps: "3", quality: "60", maxWidth: "1280", maxHeight: "2561" }).errorId,
    "browserPreviewStreamDebug.error.heightRange",
  );
  // 合法边界值通过。
  assert.equal(
    parseCaptureDraft({ fps: "1", quality: "1", maxWidth: "240", maxHeight: "2560" }).errorId,
    null,
  );
  assert.deepEqual(
    parseCaptureDraft({ fps: "30", quality: "100", maxWidth: "2560", maxHeight: "240" }).config,
    { fps: 30, quality: 100, maxWidth: 2560, maxHeight: 240 },
  );
  // 输入两侧空白被容忍。
  assert.deepEqual(
    parseCaptureDraft({ fps: " 30 ", quality: "60", maxWidth: "1280", maxHeight: "1280" }).config,
    {
      fps: 30,
      quality: 60,
      maxWidth: 1280,
      maxHeight: 1280,
    },
  );
});

test("相同参数判定：全等才相同", () => {
  const a = { fps: 3, quality: 60, maxWidth: 1280, maxHeight: 1280 };
  assert.equal(sameCaptureConfig(a, { ...a }), true);
  assert.equal(sameCaptureConfig(a, { ...a, fps: 5 }), false);
  assert.equal(sameCaptureConfig(a, { ...a, maxHeight: 1080 }), false);
});
