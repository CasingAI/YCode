import assert from "node:assert/strict";
import test from "node:test";
import {
  LONG_PRESS_RIPPLE_MS,
  POINTER_MOVE_MS,
  RIPPLE_MS,
  SWIPE_MAX_MS,
  SWIPE_MIN_MS,
  SWIPE_TO_START_MS,
  isSandboxClient,
  mapPhonePointToRect,
  swipeDurationMs,
} from "../src/phone-connect/phonePointerOverlayModel.js";

const PHONE = { width: 1080, height: 2400 };

test("cover 换算：scale 取 max，画面居中裁剪，坐标落在矩形内", () => {
  // 矩形 360x800（宽比 1/3、高比 1/3）：手机 1080/2400 = 0.45 宽比、0.333 高比，
  // 高比较小 → cover 取宽比 1/3，画面高 2400/3 = 800，恰好无裁剪。
  const rect = { width: 360, height: 800 };
  assert.deepEqual(mapPhonePointToRect(0, 0, PHONE, rect, "cover"), { x: 0, y: 0 });
  assert.deepEqual(mapPhonePointToRect(1080, 2400, PHONE, rect, "cover"), { x: 360, y: 800 });
  assert.deepEqual(mapPhonePointToRect(540, 1200, PHONE, rect, "cover"), { x: 180, y: 400 });
});

test("cover 换算：画面溢出方向有居中偏移，裁掉区域映射到矩形外", () => {
  // 矩形 400x700：宽比 400/1080≈0.370、高比 700/2400≈0.292 → 取宽比，画面高
  // 2400*0.370≈889 > 700，上下各裁 (889-700)/2≈94.4。
  const rect = { width: 400, height: 700 };
  const point = mapPhonePointToRect(0, 0, PHONE, rect, "cover");
  assert.ok(point);
  assert.equal(point.x, 0);
  assert.ok(point.y < 0, "顶部裁掉区域的 y 应为负");
  const bottom = mapPhonePointToRect(1080, 2400, PHONE, rect, "cover");
  assert.ok(bottom);
  assert.equal(bottom.x, 400);
  assert.ok(bottom.y > 700, "底部裁掉区域的 y 应超出矩形");
});

test("contain 换算：scale 取 min，画面完整居中留黑边", () => {
  // 矩形 400x700：取高比 700/2400，画面宽 1080*700/2400=315，左右黑边 (400-315)/2=42.5。
  const rect = { width: 400, height: 700 };
  assert.deepEqual(mapPhonePointToRect(0, 0, PHONE, rect, "contain"), { x: 42.5, y: 0 });
  assert.deepEqual(mapPhonePointToRect(540, 1200, PHONE, rect, "contain"), {
    x: 42.5 + 157.5,
    y: 350,
  });
  assert.deepEqual(mapPhonePointToRect(1080, 2400, PHONE, rect, "contain"), { x: 357.5, y: 700 });
});

test("非法尺寸或坐标返回 null，不产生 NaN 坐标", () => {
  const rect = { width: 360, height: 800 };
  assert.equal(mapPhonePointToRect(0, 0, { width: 0, height: 100 }, rect, "cover"), null);
  assert.equal(mapPhonePointToRect(0, 0, PHONE, { width: 360, height: 0 }, "cover"), null);
  assert.equal(mapPhonePointToRect(Number.NaN, 0, PHONE, rect, "cover"), null);
  assert.equal(mapPhonePointToRect(0, Number.POSITIVE_INFINITY, PHONE, rect, "cover"), null);
});

test("sandbox 客户端判定：只画 AI 会话，桌面自注入不画", () => {
  assert.equal(isSandboxClient("sandbox-abc123"), true);
  assert.equal(isSandboxClient("desktop-host"), false);
  assert.equal(isSandboxClient(""), false);
  assert.equal(isSandboxClient("sandbox"), false);
});

test("swipe 时序规划：动作 ms 夹在 80–300，缺省 200，各段时长固定", () => {
  assert.equal(swipeDurationMs(undefined), 200);
  assert.equal(swipeDurationMs(Number.NaN), 200);
  assert.equal(swipeDurationMs(30), SWIPE_MIN_MS);
  assert.equal(swipeDurationMs(250), 250);
  assert.equal(swipeDurationMs(1200), SWIPE_MAX_MS);
  // 常量契约：指针移动与起点段固定，涟漪时长 tap 短、long-press 长。
  assert.equal(POINTER_MOVE_MS, 120);
  assert.equal(SWIPE_TO_START_MS, 80);
  assert.ok(RIPPLE_MS < LONG_PRESS_RIPPLE_MS);
});
