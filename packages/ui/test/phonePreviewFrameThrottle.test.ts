import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  LOCAL_PHONE_PREVIEW_FPS,
  previewFrameDelayMs,
} from "../src/phone-connect/phonePreviewFrameThrottle.js";

test("桌面本地原始预览固定按 6fps 上限刷新画布", () => {
  assert.equal(LOCAL_PHONE_PREVIEW_FPS, 6);
  // 首帧立即绘制。
  assert.equal(previewFrameDelayMs(1000, 0, LOCAL_PHONE_PREVIEW_FPS), 0);
  // 画过首帧后，同一时刻到达的帧需等待约 1/6 秒；间隔拉满立即更新下一帧。
  const wait = previewFrameDelayMs(1100, 1000, LOCAL_PHONE_PREVIEW_FPS);
  assert.ok(wait > 60 && wait < 70, `expected ~66.7ms wait, got ${wait}`);
  assert.equal(previewFrameDelayMs(1167, 1000, LOCAL_PHONE_PREVIEW_FPS), 0);
  assert.equal(previewFrameDelayMs(200, 1000, LOCAL_PHONE_PREVIEW_FPS), 0);
  // 关闭限制或非法帧率时不等待。
  assert.equal(previewFrameDelayMs(1001, 1000, 0), 0);
  assert.equal(previewFrameDelayMs(1001, 1000, Number.NaN), 0);
});

test("6fps 显示上限只用于本地原始流预览，不作用于远端 Web 压缩流或浏览器预览", () => {
  const decoderSource = readFileSync(
    new URL("../src/phone-connect/usePhoneStreamDecoder.ts", import.meta.url),
    "utf8",
  );
  const connectDialogSource = readFileSync(
    new URL("../src/phone-connect/PhoneConnectDialog.tsx", import.meta.url),
    "utf8",
  );
  const sidePaneSource = readFileSync(
    new URL("../src/phone-connect/PhoneUseSidePaneContent.tsx", import.meta.url),
    "utf8",
  );
  const browserPreviewSource = readFileSync(
    new URL("../src/browser-preview/BrowserPreviewSidePaneContent.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    decoderSource,
    /if \(!localMaxFps \|\| metaBridge\)/,
    "远端流信息桥存在时不套用本地 6fps 上限，只有本地原始流受限",
  );
  assert.match(
    decoderSource,
    /previewFrameDelayMs\(performance\.now\(\), lastDrawAtRef\.current, localMaxFps\)/,
  );
  assert.match(decoderSource, /cloneable\.clone\(\)/);
  assert.match(decoderSource, /pending\.close\(\)/, "限频期间保留的最新帧必须关闭，避免视频帧泄漏");
  assert.match(connectDialogSource, /localMaxFps: LOCAL_PHONE_PREVIEW_FPS/);
  assert.match(sidePaneSource, /localMaxFps: LOCAL_PHONE_PREVIEW_FPS/);
  assert.doesNotMatch(
    browserPreviewSource,
    /localMaxFps/,
    "浏览器画面预览不套用手机本地预览的 6fps 上限",
  );
});
