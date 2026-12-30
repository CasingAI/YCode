import assert from "node:assert/strict";
import { describe, it } from "node:test";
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
}

function statusOf(tabs: Array<{ tabId: string; title: string; url: string; active: boolean }>, lastOperatedTabId: string | null) {
  return { tabs, lastOperatedTabId };
}

function createHarness() {
  let current = statusOf([], null);
  const acquireCalls: string[] = [];
  const source = {
    acquirePreviewCapture: async (tabId: string) => {
      acquireCalls.push(tabId);
      return null;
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
  const setStatus = (tabs: Array<{ tabId: string; title: string; url: string; active: boolean }>, lastOperatedTabId: string | null) => {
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
    assert.deepEqual(child.received, [{ type: "browser-preview-status", tabs: [], lastOperatedTabId: null }]);
    assert.deepEqual(acquireCalls, []);

    // 标签出现：登记在案的宿主收到事实推送，采集仍不被登记触发。
    setStatus([{ tabId: "tab-1", title: "文档", url: "https://a.example/", active: true }], "tab-1");
    bridge.notifyStatusDirty();
    await delay(0);
    assert.equal(child.received.length, 2);
    assert.deepEqual(child.received[1]?.tabs?.map((t) => t.tabId), ["tab-1"]);
    assert.deepEqual(acquireCalls, []);
    bridge.dispose();
  });

  it("带目标订阅按引用启动采集并路由帧；采集订阅不改变事实推送行为", async () => {
    const { bridge, makeChild, setStatus, acquireCalls } = createHarness();
    setStatus([{ tabId: "tab-1", title: "文档", url: "https://a.example/", active: true }], "tab-1");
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
    setStatus([{ tabId: "tab-2", title: "新页", url: "https://b.example/", active: true }], "tab-2");
    bridge.notifyStatusDirty();
    await delay(0);
    assert.equal(child.received.length, before);
    bridge.dispose();
  });
});
