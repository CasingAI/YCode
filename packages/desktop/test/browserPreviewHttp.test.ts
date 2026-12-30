import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AU_KIND_META,
  AU_KIND_VIDEO,
  AuStreamAssembler,
  parsePhoneConnectVideoMeta,
  type AuStreamFrame,
} from "@zcode/shared";
import { createBrowserPreviewRuntime } from "../src/host/browserPreviewService.js";
import { registerBrowserPreviewVideoRoutes } from "../src/host/browserPreviewHttp.js";
import { BROWSER_PREVIEW_STREAM_PATH } from "@zcode/shared";

const silentLogger = { info: () => undefined, warn: () => undefined };

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timeout waiting for condition");
    await delay(5);
  }
}

interface RecordedRoute {
  path: string;
  handler: (c: unknown) => Promise<Response>;
}

function createHarness() {
  const controls: Array<{ op: string; target?: string }> = [];
  const runtime = createBrowserPreviewRuntime({
    postControl: (control) => {
      controls.push({ ...control });
    },
    logger: silentLogger,
  });
  const routes: RecordedRoute[] = [];
  const app = {
    get(path: string, handler: RecordedRoute["handler"]) {
      routes.push({ path, handler });
    },
  };
  const routeList = registerBrowserPreviewVideoRoutes(app as never, {
    runtime,
    logger: silentLogger,
  });
  return { runtime, controls, routes, routeList };
}

function statusMessage(tabs: Array<{ tabId: string; title: string; url: string; active: boolean }>, lastOperatedTabId: string | null) {
  return {
    type: "browser-preview-status" as const,
    tabs,
    lastOperatedTabId,
  };
}

function frameMessage(params: {
  tabId: string;
  seq: number;
  keyframe?: boolean;
  payload?: Uint8Array;
  meta?: { codec: string; width: number; height: number };
}) {
  return {
    type: "browser-preview-frame" as const,
    tabId: params.tabId,
    seq: params.seq,
    keyframe: params.keyframe ?? true,
    payload: params.payload ?? new Uint8Array([7, 8, 9]),
    ...(params.meta ? { meta: params.meta } : {}),
  };
}

/** 持续泵读响应体直到流尾；与手机拉流测试同一写法，中途断流由异常/结束落定。 */
function startPump(body: ReadableStream<Uint8Array>): {
  frames: AuStreamFrame[];
  done: () => boolean;
  pump: Promise<void>;
} {
  const reader = body.getReader();
  const assembler = new AuStreamAssembler();
  const frames: AuStreamFrame[] = [];
  let finished = false;
  const pump = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        assembler.push(value, (frame) => frames.push(frame));
      }
    } catch {
      // 客户端断开时 read 可能抛错，测试只关心已收到帧与订阅释放。
    } finally {
      finished = true;
    }
  })();
  return { frames, done: () => finished, pump };
}

describe("浏览器画面预览 HTTP 拉流路由", () => {
  it("注册在预览路径上；带 tab 参数的请求按显式目标出流", async () => {
    const { runtime, controls, routes, routeList } = createHarness();
    try {
      assert.equal(routes.length, 1);
      assert.equal(routes[0].path, BROWSER_PREVIEW_STREAM_PATH);

      runtime.handleStatus(
        statusMessage(
          [
            { tabId: "tab-1", title: "文档", url: "https://a.example/", active: true },
            { tabId: "tab-2", title: "控制台", url: "https://b.example/", active: false },
          ],
          "tab-2",
        ),
      );

      const controller = new AbortController();
      const response = await routes[0].handler({
        req: {
          url: `http://localhost:9/${BROWSER_PREVIEW_STREAM_PATH.replace(/^\//, "")}?tab=tab-1`,
          raw: { signal: controller.signal },
        },
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("Content-Type"), "application/octet-stream");
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      // HTTP 单向不能送控制帧：目标经查询参数在创建连接时已订阅；登记先于订阅。
      assert.deepEqual(controls, [{ op: "subscribe" }, { op: "subscribe", target: "tab-1" }]);

      runtime.handleFrame(
        frameMessage({ tabId: "tab-1", seq: 1, meta: { codec: "mjpeg", width: 800, height: 600 } }),
      );
      runtime.handleFrame(frameMessage({ tabId: "tab-1", seq: 2, keyframe: false }));
      const read = startPump(response.body as ReadableStream<Uint8Array>);
      await waitUntil(() => read.frames.length >= 3);
      const frames = read.frames;
      assert.equal(frames.length, 3);
      assert.equal(frames[0].kind, AU_KIND_META);
      assert.deepEqual(parsePhoneConnectVideoMeta(frames[0].payload), {
        codec: "mjpeg",
        width: 800,
        height: 600,
      });
      assert.equal(frames[1].kind, AU_KIND_VIDEO);
      assert.equal(frames[1].seq, 1);
      assert.equal(frames[2].kind, AU_KIND_VIDEO);
      assert.equal(frames[2].seq, 2);
      assert.equal(frames[2].flags, 0);

      // 客户端断开（abort）→ 释放订阅，响应流结束。
      controller.abort();
      await waitUntil(() => read.done());
      assert.deepEqual(controls, [
        { op: "subscribe" },
        { op: "subscribe", target: "tab-1" },
        { op: "unsubscribe", target: "tab-1" },
      ]);
    } finally {
      routeList.closeAll();
      runtime.dispose();
    }
  });

  it("缺省 tab 参数按跟随模式订阅最近被操作的标签", async () => {
    const { runtime, controls, routes, routeList } = createHarness();
    try {
      runtime.handleStatus(
        statusMessage([{ tabId: "tab-1", title: "文档", url: "https://a.example/", active: true }], "tab-1"),
      );
      const controller = new AbortController();
      const response = await routes[0].handler({
        req: {
          url: `http://localhost:9/${BROWSER_PREVIEW_STREAM_PATH.replace(/^\//, "")}`,
          raw: { signal: controller.signal },
        },
      });
      assert.equal(response.status, 200);
      assert.deepEqual(controls, [{ op: "subscribe" }, { op: "subscribe", target: "tab-1" }]);
      controller.abort();
      await delay(10);
    } finally {
      routeList.closeAll();
      runtime.dispose();
    }
  });

  it("closeAll 结束全部活动响应并释放订阅", async () => {
    const { runtime, controls, routes, routeList } = createHarness();
    try {
      runtime.handleStatus(
        statusMessage([{ tabId: "tab-1", title: "文档", url: "https://a.example/", active: true }], "tab-1"),
      );
      const controller = new AbortController();
      const response = await routes[0].handler({
        req: {
          url: `http://localhost:9/${BROWSER_PREVIEW_STREAM_PATH.replace(/^\//, "")}?tab=tab-1`,
          raw: { signal: controller.signal },
        },
      });
      runtime.handleFrame(
        frameMessage({ tabId: "tab-1", seq: 1, meta: { codec: "mjpeg", width: 800, height: 600 } }),
      );
      const read = startPump(response.body as ReadableStream<Uint8Array>);
      await waitUntil(() => read.frames.length >= 1);
      routeList.closeAll();
      // closeAll 后流结束，订阅释放。
      await waitUntil(() => read.done());
      assert.deepEqual(controls, [
        { op: "subscribe" },
        { op: "subscribe", target: "tab-1" },
        { op: "unsubscribe", target: "tab-1" },
      ]);
      // 幂等：再 closeAll 不抛错、不重复退订。
      routeList.closeAll();
      assert.equal(controls.length, 3);
    } finally {
      routeList.closeAll();
      runtime.dispose();
    }
  });
});
