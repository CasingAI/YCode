import assert from "node:assert/strict";
import test from "node:test";
import {
  BROWSER_PREVIEW_CAPTURE_DEFAULTS,
  BROWSER_PREVIEW_CAPTURE_RANGES,
  BROWSER_PREVIEW_CHANNEL_LABEL,
  BROWSER_PREVIEW_CODEC,
  BROWSER_PREVIEW_ERROR_BRIDGE,
  BROWSER_PREVIEW_STREAM_PATH,
  PHONE_CONNECT_VIDEO_ERROR_BRIDGE,
  captureIntervalMs,
  hostBrowserPreviewCaptureConfigResultMessageSchema,
  hostBrowserPreviewControlResponseSchema,
  hostBrowserPreviewFrameMessageSchema,
  hostBrowserPreviewStatusMessageSchema,
  parseBrowserPreviewCaptureConfig,
} from "../src/index.js";

test("浏览器画面流常量固定且与手机画面流互不串扰", () => {
  assert.equal(BROWSER_PREVIEW_STREAM_PATH, "/api/browser-use/stream");
  assert.equal(BROWSER_PREVIEW_CHANNEL_LABEL, "zcode-browser-video");
  assert.equal(BROWSER_PREVIEW_CODEC, "mjpeg");
  // 默认参数即既有固定上限：帧率 3 ≈ 300ms 节拍，画质 60，最大 1280×1280。
  assert.deepEqual(BROWSER_PREVIEW_CAPTURE_DEFAULTS, {
    fps: 3,
    quality: 60,
    maxWidth: 1280,
    maxHeight: 1280,
  });
  assert.equal(captureIntervalMs(BROWSER_PREVIEW_CAPTURE_DEFAULTS), 333);
  assert.deepEqual(BROWSER_PREVIEW_CAPTURE_RANGES, {
    fps: { min: 1, max: 30 },
    quality: { min: 1, max: 100 },
    size: { min: 240, max: 2560 },
  });
  // 两条流的错误桥必须是不同 Symbol，界面按流各自订阅错误。
  assert.notEqual(BROWSER_PREVIEW_ERROR_BRIDGE, PHONE_CONNECT_VIDEO_ERROR_BRIDGE);
  assert.equal(
    BROWSER_PREVIEW_ERROR_BRIDGE,
    Symbol.for("ycode.browserPreviewErrorBridge"),
    "跨包多副本加载时错误桥必须指向同一个 Symbol",
  );
});

test("采集参数校验：范围内整数通过，越界/非整数/缺字段整体拒绝", () => {
  assert.deepEqual(
    parseBrowserPreviewCaptureConfig({
      fps: 30,
      quality: 100,
      maxWidth: 2560,
      maxHeight: 240,
    }),
    { fps: 30, quality: 100, maxWidth: 2560, maxHeight: 240 },
  );
  assert.deepEqual(
    parseBrowserPreviewCaptureConfig(BROWSER_PREVIEW_CAPTURE_DEFAULTS),
    BROWSER_PREVIEW_CAPTURE_DEFAULTS,
  );
  // 范围边界两侧都验。
  assert.equal(
    parseBrowserPreviewCaptureConfig({ fps: 1, quality: 1, maxWidth: 240, maxHeight: 240 }) !==
      null,
    true,
  );
  assert.equal(
    parseBrowserPreviewCaptureConfig({ fps: 31, quality: 60, maxWidth: 1280, maxHeight: 1280 }),
    null,
  );
  assert.equal(
    parseBrowserPreviewCaptureConfig({ fps: 0, quality: 60, maxWidth: 1280, maxHeight: 1280 }),
    null,
  );
  assert.equal(
    parseBrowserPreviewCaptureConfig({ fps: 3, quality: 101, maxWidth: 1280, maxHeight: 1280 }),
    null,
  );
  assert.equal(
    parseBrowserPreviewCaptureConfig({ fps: 3, quality: 0, maxWidth: 1280, maxHeight: 1280 }),
    null,
  );
  assert.equal(
    parseBrowserPreviewCaptureConfig({ fps: 3, quality: 60, maxWidth: 239, maxHeight: 1280 }),
    null,
  );
  assert.equal(
    parseBrowserPreviewCaptureConfig({ fps: 3, quality: 60, maxWidth: 1280, maxHeight: 2561 }),
    null,
  );
  assert.equal(
    parseBrowserPreviewCaptureConfig({ fps: 3.5, quality: 60, maxWidth: 1280, maxHeight: 1280 }),
    null,
  );
  assert.equal(
    parseBrowserPreviewCaptureConfig({ fps: 3, quality: 60, maxWidth: 1280 }),
    null,
    "缺字段整体拒绝",
  );
  assert.equal(parseBrowserPreviewCaptureConfig(null), null);
  assert.equal(parseBrowserPreviewCaptureConfig("30/60/1280/1280"), null);
});

test("宿主画面帧模式：合法帧通过，缺字段/负序号/非二进制载荷被拒绝", () => {
  const payload = new Uint8Array([0xff, 0xd8, 0xff]);
  const valid = hostBrowserPreviewFrameMessageSchema.safeParse({
    type: "browser-preview-frame",
    tabId: "tab-1",
    seq: 7,
    keyframe: true,
    payload,
    meta: { codec: "mjpeg", width: 1280, height: 720 },
  });
  assert.equal(valid.success, true);
  if (valid.success) {
    assert.deepEqual(valid.data.payload, payload);
    assert.equal(valid.data.meta?.codec, "mjpeg");
  }
  // meta 可选：首帧之后不再重复携带。
  assert.equal(
    hostBrowserPreviewFrameMessageSchema.safeParse({
      type: "browser-preview-frame",
      tabId: "tab-1",
      seq: 8,
      keyframe: true,
      payload,
    }).success,
    true,
  );
  assert.equal(
    hostBrowserPreviewFrameMessageSchema.safeParse({
      type: "browser-preview-frame",
      tabId: "tab-1",
      seq: -1,
      keyframe: true,
      payload,
    }).success,
    false,
  );
  assert.equal(
    hostBrowserPreviewFrameMessageSchema.safeParse({
      type: "browser-preview-frame",
      tabId: "tab-1",
      seq: 1,
      keyframe: true,
      payload: "not-binary",
    }).success,
    false,
  );
  assert.equal(
    hostBrowserPreviewFrameMessageSchema.safeParse({
      type: "browser-preview-frame",
      seq: 1,
      keyframe: true,
      payload,
    }).success,
    false,
  );
  assert.equal(
    hostBrowserPreviewFrameMessageSchema.safeParse({
      type: "browser-preview-frame",
      tabId: "tab-1",
      seq: 1,
      keyframe: true,
      payload,
      meta: { codec: "mjpeg", width: 0, height: 10 },
    }).success,
    false,
  );
});

test("宿主标签状态模式：列表与最近被操作标签严格校验", () => {
  assert.equal(
    hostBrowserPreviewStatusMessageSchema.safeParse({
      type: "browser-preview-status",
      tabs: [
        { tabId: "tab-1", title: "页面", url: "https://example.com", active: true },
        { tabId: "tab-2", title: "", url: "about:blank", active: false },
      ],
      lastOperatedTabId: "tab-1",
    }).success,
    true,
  );
  assert.equal(
    hostBrowserPreviewStatusMessageSchema.safeParse({
      type: "browser-preview-status",
      tabs: [],
      lastOperatedTabId: null,
    }).success,
    true,
  );
  assert.equal(
    hostBrowserPreviewStatusMessageSchema.safeParse({
      type: "browser-preview-status",
      tabs: [{ tabId: "tab-1", title: "页面", url: "https://example.com", active: "yes" }],
      lastOperatedTabId: null,
    }).success,
    false,
  );
  assert.equal(
    hostBrowserPreviewStatusMessageSchema.safeParse({
      type: "browser-preview-status",
      tabs: [],
      lastOperatedTabId: 9,
    }).success,
    false,
    "最近被操作标签为字符串或 null，不允许数字等其它类型",
  );
});

test("宿主订阅控制模式：subscribe 可带目标，目标缺失/空串被拒绝", () => {
  assert.equal(
    hostBrowserPreviewControlResponseSchema.safeParse({
      type: "browser-preview-control",
      requestId: "req-1",
      op: "subscribe",
      target: "tab-1",
    }).success,
    true,
  );
  assert.equal(
    hostBrowserPreviewControlResponseSchema.safeParse({
      type: "browser-preview-control",
      requestId: "req-1",
      op: "subscribe",
    }).success,
    true,
    "target 缺省表示使用默认标签",
  );
  assert.equal(
    hostBrowserPreviewControlResponseSchema.safeParse({
      type: "browser-preview-control",
      requestId: "req-1",
      op: "unsubscribe",
    }).success,
    true,
  );
  assert.equal(
    hostBrowserPreviewControlResponseSchema.safeParse({
      type: "browser-preview-control",
      requestId: "req-1",
      op: "subscribe",
      target: "",
    }).success,
    false,
  );
  assert.equal(
    hostBrowserPreviewControlResponseSchema.safeParse({
      type: "browser-preview-control",
      requestId: "req-1",
      op: "resubscribe",
    }).success,
    false,
  );
});

test("采集参数请求与回执模式：三操作可带参数，回执必带当前生效值", () => {
  const config = { fps: 10, quality: 80, maxWidth: 1920, maxHeight: 1080 };
  assert.equal(
    hostBrowserPreviewControlResponseSchema.safeParse({
      type: "browser-preview-control",
      requestId: "req-2",
      op: "apply-capture-config",
      config,
    }).success,
    true,
  );
  assert.equal(
    hostBrowserPreviewControlResponseSchema.safeParse({
      type: "browser-preview-control",
      requestId: "req-2",
      op: "get-capture-config",
    }).success,
    true,
  );
  assert.equal(
    hostBrowserPreviewControlResponseSchema.safeParse({
      type: "browser-preview-control",
      requestId: "req-2",
      op: "reset-capture-config",
    }).success,
    true,
  );
  // 越界参数在线上就被拒绝（范围由共享层校验，主进程只做防御性复核）。
  assert.equal(
    hostBrowserPreviewControlResponseSchema.safeParse({
      type: "browser-preview-control",
      requestId: "req-2",
      op: "apply-capture-config",
      config: { ...config, fps: 0 },
    }).success,
    false,
  );
  // 回执：ok=false 也必须带 config（当前生效值），观看端据此如实展示。
  assert.equal(
    hostBrowserPreviewCaptureConfigResultMessageSchema.safeParse({
      type: "browser-preview-capture-config-result",
      requestId: "req-2",
      ok: true,
      config,
    }).success,
    true,
  );
  assert.equal(
    hostBrowserPreviewCaptureConfigResultMessageSchema.safeParse({
      type: "browser-preview-capture-config-result",
      requestId: "req-2",
      ok: false,
      config: BROWSER_PREVIEW_CAPTURE_DEFAULTS,
    }).success,
    true,
  );
  assert.equal(
    hostBrowserPreviewCaptureConfigResultMessageSchema.safeParse({
      type: "browser-preview-capture-config-result",
      requestId: "req-2",
      ok: true,
    }).success,
    false,
  );
});
