import assert from "node:assert/strict";
import test from "node:test";
import {
  BROWSER_PREVIEW_CAPTURE_LIMITS,
  BROWSER_PREVIEW_CHANNEL_LABEL,
  BROWSER_PREVIEW_CODEC,
  BROWSER_PREVIEW_ERROR_BRIDGE,
  BROWSER_PREVIEW_STREAM_PATH,
  PHONE_CONNECT_VIDEO_ERROR_BRIDGE,
  hostBrowserPreviewControlResponseSchema,
  hostBrowserPreviewFrameMessageSchema,
  hostBrowserPreviewStatusMessageSchema,
} from "../src/index.js";

test("浏览器画面流常量固定且与手机画面流互不串扰", () => {
  assert.equal(BROWSER_PREVIEW_STREAM_PATH, "/api/browser-use/stream");
  assert.equal(BROWSER_PREVIEW_CHANNEL_LABEL, "zcode-browser-video");
  assert.equal(BROWSER_PREVIEW_CODEC, "mjpeg");
  assert.equal(BROWSER_PREVIEW_CAPTURE_LIMITS.intervalMs, 300);
  assert.equal(BROWSER_PREVIEW_CAPTURE_LIMITS.quality, 60);
  assert.equal(BROWSER_PREVIEW_CAPTURE_LIMITS.maxWidth, 1280);
  assert.equal(BROWSER_PREVIEW_CAPTURE_LIMITS.maxHeight, 1280);
  // 两条流的错误桥必须是不同 Symbol，界面按流各自订阅错误。
  assert.notEqual(BROWSER_PREVIEW_ERROR_BRIDGE, PHONE_CONNECT_VIDEO_ERROR_BRIDGE);
  assert.equal(
    BROWSER_PREVIEW_ERROR_BRIDGE,
    Symbol.for("ycode.browserPreviewErrorBridge"),
    "跨包多副本加载时错误桥必须指向同一个 Symbol",
  );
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
