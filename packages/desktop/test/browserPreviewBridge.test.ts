import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BROWSER_PREVIEW_CAPTURE_DEFAULTS } from "@zcode/shared";
import { createBrowserPreviewBridge } from "../src/main/browserPreviewBridge.js";

const silentLogger = { log: () => undefined, warn: () => undefined };

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface RecordedMessage {
  type?: string;
  tabs?: Array<{ tabId: string }>;
  lastOperatedTabId?: string | null;
  tabId?: string;
  seq?: number;
  requestId?: string;
  ok?: boolean;
  config?: { fps: number; quality: number; maxWidth: number; maxHeight: number };
}

function statusOf(
  tabs: Array<{ tabId: string; title: string; url: string; active: boolean }>,
  lastOperatedTabId: string | null,
) {
  return { tabs, lastOperatedTabId };
}

function createHarness() {
  let current = statusOf([], null);
  const acquireCalls: string[] = [];
  let captureCounter = 0;
  const source = {
    acquirePreviewCapture: async (tabId: string) => {
      acquireCalls.push(tabId);
      return {
        // 每次采帧内容都变化，保证泵每拍都出帧（节拍可观测）。
        captureOnce: async () => ({
          payload: Uint8Array.of(captureCounter++),
          width: 100,
          height: 100,
        }),
        invalidated: new AbortController().signal,
        release: () => undefined,
      };
    },
    getPreviewStatus: () => current,
  };
  const bridge = createBrowserPreviewBridge({
    source,
    log: silentLogger.log,
    warn: silentLogger.warn,
  });
  const makeChild = () => {
    const received: RecordedMessage[] = [];
    return {
      pid: received.length + 1000,
      received,
      postMessage(message: RecordedMessage) {
        received.push(message);
      },
    };
  };
  const setStatus = (
    tabs: Array<{ tabId: string; title: string; url: string; active: boolean }>,
    lastOperatedTabId: string | null,
  ) => {
    current = statusOf(tabs, lastOperatedTabId);
  };
  return { bridge, makeChild, setStatus, acquireCalls };
}

describe("浏览器预览主进程桥（订阅控制契约）", () => {
  it("冷启动登记：不带目标的订阅只登记并立即回推当前事实，不启动采集", async () => {
    const { bridge, makeChild, setStatus, acquireCalls } = createHarness();
    const child = makeChild();
    bridge.handleControl(child as never, { op: "subscribe" });
    await delay(0);
    // 立即回推当前（为空的）标签事实；不触碰采集。
    assert.deepEqual(child.received, [
      { type: "browser-preview-status", tabs: [], lastOperatedTabId: null },
    ]);
    assert.deepEqual(acquireCalls, []);

    // 标签出现：登记在案的宿主收到事实推送，采集仍不被登记触发。
    setStatus(
      [{ tabId: "tab-1", title: "文档", url: "https://a.example/", active: true }],
      "tab-1",
    );
    bridge.notifyStatusDirty();
    await delay(0);
    assert.equal(child.received.length, 2);
    assert.deepEqual(
      child.received[1]?.tabs?.map((t) => t.tabId),
      ["tab-1"],
    );
    assert.deepEqual(acquireCalls, []);
    bridge.dispose();
  });

  it("带目标订阅按引用启动采集并路由帧；采集订阅不改变事实推送行为", async () => {
    const { bridge, makeChild, setStatus, acquireCalls } = createHarness();
    setStatus(
      [{ tabId: "tab-1", title: "文档", url: "https://a.example/", active: true }],
      "tab-1",
    );
    const child = makeChild();
    // 先登记（新契约下宿主总是先登记）。
    bridge.handleControl(child as never, { op: "subscribe" });
    // 再带目标订阅：启动采集。
    bridge.handleControl(child as never, { op: "subscribe", target: "tab-1" });
    await delay(0);
    assert.deepEqual(acquireCalls, ["tab-1"]);
    // 登记与采集各回推一次事实。
    const pushes = child.received.filter((m) => m.type === "browser-preview-status");
    assert.equal(pushes.length, 2);

    bridge.dispose();
  });

  it("不带目标的退订清掉该宿主名下登记与订阅，此后事实不再推送", async () => {
    const { bridge, makeChild, setStatus } = createHarness();
    const child = makeChild();
    bridge.handleControl(child as never, { op: "subscribe" });
    bridge.handleControl(child as never, { op: "subscribe", target: "tab-1" });
    await delay(0);
    const before = child.received.length;

    bridge.handleControl(child as never, { op: "unsubscribe" });
    await delay(0);
    setStatus(
      [{ tabId: "tab-2", title: "新页", url: "https://b.example/", active: true }],
      "tab-2",
    );
    bridge.notifyStatusDirty();
    await delay(0);
    assert.equal(child.received.length, before);
    bridge.dispose();
  });

  it("采集参数请求：查询回默认，应用生效回执，非法被拒保持原值，恢复默认回起点", () => {
    const { bridge, makeChild } = createHarness();
    const child = makeChild();
    const RESULT_TYPE = "browser-preview-capture-config-result";
    const replies = (): Array<{
      type?: string;
      requestId?: string;
      ok?: boolean;
      config?: RecordedMessage["config"];
    }> => child.received.filter((message) => message.type === RESULT_TYPE);

    bridge.handleControl(child as never, { op: "get-capture-config", requestId: "g" });
    assert.deepEqual(replies(), [
      {
        type: RESULT_TYPE,
        requestId: "g",
        ok: true,
        config: { fps: 3, quality: 60, maxWidth: 1280, maxHeight: 1280 },
      },
    ]);

    bridge.handleControl(child as never, {
      op: "apply-capture-config",
      requestId: "a",
      config: { fps: 30, quality: 80, maxWidth: 1920, maxHeight: 1080 },
    });
    bridge.handleControl(child as never, { op: "get-capture-config", requestId: "g2" });
    assert.deepEqual(replies()[1], {
      type: RESULT_TYPE,
      requestId: "a",
      ok: true,
      config: { fps: 30, quality: 80, maxWidth: 1920, maxHeight: 1080 },
    });
    assert.equal(replies()[2]?.ok, true);
    assert.deepEqual(replies()[2]?.config, {
      fps: 30,
      quality: 80,
      maxWidth: 1920,
      maxHeight: 1080,
    });

    // 非法应用被拒：回执 ok=false 且 config 保持原值（spec：应用失败保持原值）。
    bridge.handleControl(child as never, {
      op: "apply-capture-config",
      requestId: "x",
      config: { fps: 0, quality: 80, maxWidth: 1920, maxHeight: 1080 },
    });
    assert.deepEqual(replies()[3], {
      type: RESULT_TYPE,
      requestId: "x",
      ok: false,
      config: { fps: 30, quality: 80, maxWidth: 1920, maxHeight: 1080 },
    });

    bridge.handleControl(child as never, { op: "reset-capture-config", requestId: "r" });
    assert.deepEqual(replies()[4], {
      type: RESULT_TYPE,
      requestId: "r",
      ok: true,
      config: { fps: 3, quality: 60, maxWidth: 1280, maxHeight: 1280 },
    });
    assert.deepEqual(bridge.getCaptureConfig(), BROWSER_PREVIEW_CAPTURE_DEFAULTS);
    bridge.dispose();
  });

  it("多个观看宿主共享同一份采集参数：一个应用后另一个查询得到新值，恢复默认同样共享", () => {
    const { bridge, makeChild } = createHarness();
    const first = makeChild();
    const second = makeChild();
    const RESULT_TYPE = "browser-preview-capture-config-result";
    const lastReply = (child: ReturnType<typeof makeChild>) =>
      child.received.filter((message) => message.type === RESULT_TYPE).at(-1);

    bridge.handleControl(first as never, {
      op: "apply-capture-config",
      requestId: "a1",
      config: { fps: 12, quality: 75, maxWidth: 1000, maxHeight: 800 },
    });
    bridge.handleControl(second as never, { op: "get-capture-config", requestId: "g1" });
    assert.equal(lastReply(second)?.ok, true);
    assert.deepEqual(lastReply(second)?.config, {
      fps: 12,
      quality: 75,
      maxWidth: 1000,
      maxHeight: 800,
    });

    bridge.handleControl(second as never, { op: "reset-capture-config", requestId: "r1" });
    bridge.handleControl(first as never, { op: "get-capture-config", requestId: "g2" });
    assert.equal(lastReply(first)?.ok, true);
    assert.deepEqual(lastReply(first)?.config, BROWSER_PREVIEW_CAPTURE_DEFAULTS);
    bridge.dispose();
  });

  it("改帧率即时改变采集节拍且不重启采集会话（不闪断）", async () => {
    const { bridge, makeChild, setStatus, acquireCalls } = createHarness();
    const child = makeChild();
    setStatus(
      [{ tabId: "tab-1", title: "文档", url: "https://a.example/", active: true }],
      "tab-1",
    );
    bridge.handleControl(child as never, { op: "subscribe" });
    bridge.handleControl(child as never, { op: "subscribe", target: "tab-1" });
    const frames = (): number =>
      child.received.filter((message) => message.type === "browser-preview-frame").length;
    // 默认 3 帧/秒：起步先出首帧，随后的 250ms 内没有第二帧。
    await delay(30);
    const initial = frames();
    assert.equal(initial >= 1, true, "订阅后首帧先到");
    await delay(250);
    assert.equal(frames(), initial, "默认节拍下 250ms 内不出新帧");

    // 应用 30 帧/秒：既有泵直接加速，采集会话不重新获取（不闪断）。
    bridge.handleControl(child as never, {
      op: "apply-capture-config",
      requestId: "a",
      config: { fps: 30, quality: 60, maxWidth: 1280, maxHeight: 1280 },
    });
    await delay(500);
    assert.equal(
      frames() - initial >= 5,
      true,
      `提速后 500ms 内应出多帧，实际 ${frames() - initial}`,
    );
    assert.deepEqual(acquireCalls, ["tab-1"], "改帧率不得重启采集会话");
    bridge.dispose();
  });
});
