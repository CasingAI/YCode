import assert from "node:assert/strict";
import test from "node:test";
import {
  createBrowserPreviewCaptureController,
  readJpegSize,
  type BrowserPreviewCaptureSession,
} from "../src/main/browserView/browserPreviewCapture.js";

type FrameEvent = {
  tabId: string;
  seq: number;
  keyframe: boolean;
  payload: Uint8Array;
  meta?: { codec: string; width: number; height: number };
};

/** 构造可被 readJpegSize 解析的最小 JPEG：SOI + SOF0(尺寸) + EOI。 */
function makeJpeg(width: number, height: number, fill = 0): Uint8Array {
  const out = new Uint8Array(20);
  const view = new DataView(out.buffer);
  out[0] = 0xff;
  out[1] = 0xd8;
  out[2] = 0xff;
  out[3] = 0xc0;
  view.setUint16(4, 17, false);
  out[6] = 8;
  view.setUint16(7, height, false);
  view.setUint16(9, width, false);
  out[11] = 3;
  out.set([fill, fill], 18);
  return out;
}

interface ScriptedSession extends BrowserPreviewCaptureSession {
  invalidate(): void;
  releaseCount(): number;
}

function createScriptedSession(
  captureOnce: BrowserPreviewCaptureSession["captureOnce"],
): ScriptedSession {
  const controller = new AbortController();
  let releases = 0;
  const session: ScriptedSession = {
    captureOnce,
    invalidated: controller.signal,
    release: () => {
      releases += 1;
    },
    invalidate: () => controller.abort(new Error("surface invalidated")),
    releaseCount: () => releases,
  };
  return session;
}

const FAST_LIMITS = { intervalMs: 5, maxWidth: 1280, maxHeight: 1280 } as const;
const settle = (ms = 30): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test("readJpegSize 解析 SOF 尺寸并拒绝非 JPEG", () => {
  assert.deepEqual(readJpegSize(makeJpeg(320, 240)), { width: 320, height: 240 });
  assert.deepEqual(readJpegSize(makeJpeg(1, 1)), { width: 1, height: 1 });
  assert.equal(readJpegSize(new Uint8Array([0x00, 0x01, 0x02])), null);
  assert.equal(readJpegSize(new Uint8Array()), null);
});

test("引用计数：首个观看者启动采集，最后一个离开即释放", async () => {
  const acquireCalls: string[] = [];
  const sessions: ScriptedSession[] = [];
  let frameCount = 0;
  const controller = createBrowserPreviewCaptureController({
    source: {
      acquirePreviewCapture: async (tabId) => {
        acquireCalls.push(tabId);
        const session = createScriptedSession(async () => ({
          payload: makeJpeg(8, 8, 1),
          width: 8,
          height: 8,
        }));
        sessions.push(session);
        return session;
      },
    },
    limits: FAST_LIMITS,
    onFrame: () => {
      frameCount += 1;
    },
  });
  controller.addWatcher("tab-1");
  controller.addWatcher("tab-1");
  await settle();
  assert.ok(frameCount >= 1);
  // 仍有一个观看者：会话不释放。
  assert.equal(sessions.at(-1)?.releaseCount(), 0);
  controller.removeWatcher("tab-1");
  await settle();
  assert.equal(sessions.at(-1)?.releaseCount(), 0);
  // 最后一个观看者离开：停止采集并释放会话。
  controller.removeWatcher("tab-1");
  await settle();
  assert.equal(sessions.at(-1)?.releaseCount(), 1);
  const framesBefore = frameCount;
  await settle();
  assert.equal(frameCount, framesBefore);
  controller.dispose();
});

test("首帧携带流信息，静止页面零输出，会话失效后按新尺寸重发流信息", async () => {
  const frames: FrameEvent[] = [];
  const sessions: ScriptedSession[] = [];
  const frameSets: Array<Array<{ payload: Uint8Array; width: number; height: number }>> = [
    [
      { payload: makeJpeg(320, 240, 1), width: 320, height: 240 },
      { payload: makeJpeg(320, 240, 1), width: 320, height: 240 },
    ],
    [{ payload: makeJpeg(640, 480, 2), width: 640, height: 480 }],
  ];
  let sessionIndex = 0;
  const pump = createBrowserPreviewCaptureController({
    source: {
      acquirePreviewCapture: async () => {
        const scriptedFrames = frameSets[Math.min(sessionIndex, frameSets.length - 1)];
        sessionIndex += 1;
        let call = 0;
        const session = createScriptedSession(async () => {
          const next = scriptedFrames[Math.min(call, scriptedFrames.length - 1)];
          call += 1;
          return next;
        });
        sessions.push(session);
        return session;
      },
    },
    limits: FAST_LIMITS,
    onFrame: (frame) => frames.push(frame),
  });
  pump.addWatcher("tab-1");
  await settle();
  // 首帧带流信息；静止页面（相同字节）不重复发帧。
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0].meta, { codec: "mjpeg", width: 320, height: 240 });
  assert.equal(frames[0].keyframe, true);
  // 会话失效 → 重新获取并从新尺寸的流信息开始。
  sessions[0]?.invalidate();
  await settle();
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[1].meta, { codec: "mjpeg", width: 640, height: 480 });
  assert.equal(frames[1].seq, 2);
  pump.dispose();
});

test("采集持续失败达到上限后停止获取", async () => {
  let acquireCount = 0;
  const pump = createBrowserPreviewCaptureController({
    source: {
      acquirePreviewCapture: async () => {
        acquireCount += 1;
        return createScriptedSession(async () => {
          throw new Error("guest gone");
        });
      },
    },
    limits: { intervalMs: 2, maxWidth: 1280, maxHeight: 1280 },
    onFrame: () => {},
  });
  pump.addWatcher("tab-1");
  await settle(400);
  // 连续失败上限（10）后不再无限重试。
  assert.ok(acquireCount <= 12, `acquireCount=${acquireCount}`);
  assert.ok(acquireCount >= 10, `失败上限未触达 acquireCount=${acquireCount}`);
  const before = acquireCount;
  await settle(60);
  assert.equal(acquireCount, before);
  pump.dispose();
});

test("dispose 后不再出帧且释放会话", async () => {
  let frameCount = 0;
  const sessions: ScriptedSession[] = [];
  const pump = createBrowserPreviewCaptureController({
    source: {
      acquirePreviewCapture: async () => {
        const session = createScriptedSession(async () => ({
          payload: makeJpeg(8, 8, 3),
          width: 8,
          height: 8,
        }));
        sessions.push(session);
        return session;
      },
    },
    limits: FAST_LIMITS,
    onFrame: () => {
      frameCount += 1;
    },
  });
  pump.addWatcher("tab-1");
  await settle();
  assert.ok(frameCount >= 1);
  pump.dispose();
  assert.ok(sessions.every((session) => session.releaseCount() >= 1));
  const framesAtDispose = frameCount;
  await settle();
  assert.equal(frameCount, framesAtDispose);
});
