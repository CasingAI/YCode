import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { __clearWebContents, __setWebContents } from "./helpers/electronStub.mjs";
import { BrowserGuestManager } from "../src/main/browserView/browserGuestManager.js";
import type {
  BrowserScreenshotSurfaceCoordinator,
  BrowserScreenshotSurfaceLease,
} from "../src/main/browserView/browserScreenshotSurfaceContracts.js";

type Listener = (...args: unknown[]) => void;

/** 构造可被尺寸解析的最小 JPEG：SOI + SOF0(尺寸) + EOI。 */
function makeJpeg(width: number, height: number): Uint8Array {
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
  out.set([1, 1], 18);
  return out;
}

/**
 * 最小 fake `<webview>`：attach 与预览采集实际读取的面。截图命令按方法名应答
 * JPEG（SOF 尺寸可解析），并记录全部命令供断言。
 */
function createFakeGuest(options: { id: number }) {
  const emitter = new EventEmitter();
  let destroyed = false;
  let attached = false;
  const commands: Array<{ method: string; params: unknown }> = [];
  const jpeg = Buffer.from(makeJpeg(800, 600));
  const guest = {
    id: options.id,
    mainFrame: { url: "https://example.com/", name: "", parent: null },
    getType: () => "webview",
    getOSProcessId: () => 5001,
    getZoomFactor: () => 1,
    setZoomFactor: () => {},
    isDestroyed: () => destroyed,
    loadURL: async () => {},
    getURL: () => "https://example.com/",
    getTitle: () => "example",
    reload: () => {},
    stop: () => {},
    capturePage: async () => ({ toPNG: () => Buffer.alloc(0) }),
    executeJavaScript: async (script?: string) =>
      script?.includes("innerWidth") ? { width: 800, height: 600 } : undefined,
    navigationHistory: {
      canGoBack: () => false,
      canGoForward: () => false,
      goBack: () => {},
      goForward: () => {},
      getAllEntries: () => [],
      getActiveIndex: () => 0,
      restore: async () => {},
    },
    close: () => {
      destroyed = true;
      emitter.emit("destroyed");
    },
    isCurrentlyAudible: () => false,
    isBeingCaptured: () => false,
    debugger: {
      isAttached: () => attached,
      attach: () => {
        attached = true;
      },
      detach: () => {
        attached = false;
      },
      sendCommand: async (method: string, params: unknown) => {
        commands.push({ method, params });
        if (method === "Page.captureScreenshot") return { data: jpeg.toString("base64") };
        return {};
      },
      on: (event: string, listener: Listener) => emitter.on(`debugger:${event}`, listener),
      removeListener: (event: string, listener: Listener) =>
        emitter.removeListener(`debugger:${event}`, listener),
    },
    on(event: string, listener: Listener) {
      emitter.on(event, listener);
    },
    once(event: string, listener: Listener) {
      emitter.once(event, listener);
    },
    removeListener(event: string, listener: Listener) {
      emitter.removeListener(event, listener);
    },
    emit(event: string) {
      emitter.emit(event);
    },
    listenerCount(event: string) {
      return emitter.listenerCount(event);
    },
  };
  return { guest, commands };
}

/** 假表面协调者：记录 prepare 入参，签发可手动失效的租约。 */
function createFakeCoordinator() {
  const prepares: Array<Parameters<BrowserScreenshotSurfaceCoordinator["prepare"]>[0]> = [];
  const leases: Array<{ lease: BrowserScreenshotSurfaceLease; releaseCount: number }> = [];
  let lastController: AbortController | undefined;
  const coordinator: BrowserScreenshotSurfaceCoordinator = {
    prepare: async (input) => {
      prepares.push(input);
      lastController = new AbortController();
      const record = {
        releaseCount: 0,
        lease: {
          invalidated: lastController.signal,
          surfaceScale: 1,
          webContentsId: input.webContentsId,
          viewport: { ...input.viewport },
          release: () => {
            record.releaseCount += 1;
          },
        },
      };
      leases.push(record);
      return record.lease;
    },
  };
  return {
    coordinator,
    prepares,
    leases,
    invalidateLast: () => lastController?.abort(new Error("surface invalidated")),
  };
}

const settle = (ms = 30): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function attach(manager: BrowserGuestManager, guest: { id: number }) {
  __setWebContents([guest as unknown as Record<string, unknown>]);
  return manager.attachGuest("tab-1", guest.id, {
    active: true,
    windowId: 1,
    workspaceKey: "/workspace",
    sessionId: "session-1",
  });
}

test("获取预览会话：表面准备入参与截图命令符合上限与占用登记", async () => {
  const surface = createFakeCoordinator();
  const { guest, commands } = createFakeGuest({ id: 101 });
  const manager = new BrowserGuestManager(
    undefined, // log
    undefined, // attachTimeoutMs
    undefined, // onCloseTabRequested
    undefined, // onOpenTabRequested
    undefined, // onVisibilityChanged
    undefined, // onViewportChanged
    undefined, // resizeScreenshotToCssPixels
    surface.coordinator,
    undefined, // residencyOptions
    undefined, // resolveOwnerWindow
    5, // cdpIdleReleaseMs：短阈值放大闲置回收防护的可观察性
  );
  try {
    assert.equal(attach(manager, guest).ok, true);
    // attach 时挂上的调试通道在 5ms 闲置阈值后必然被释放；等它落定再采集，
    // 命令序列因此确定为「恢复会话态 → 一次性截图」。
    await settle(30);
    const session = await manager.acquirePreviewCapture("tab-1");
    assert.ok(session);
    const frame = await session.captureOnce();
    assert.ok(frame);
    assert.deepEqual(
      { width: frame.width, height: frame.height },
      { width: 800, height: 600 },
    );
    assert.equal(frame.payload[0], 0xff);
    // 表面准备：与截图同一握手；预览租约与订阅同寿命，不设短超时。
    assert.equal(surface.prepares.length, 1);
    const prepare = surface.prepares[0];
    assert.equal(prepare.tabId, "tab-1");
    assert.equal(prepare.webContentsId, guest.id);
    assert.deepEqual(prepare.viewport, { width: 800, height: 600 });
    assert.equal(prepare.viewportMode, "natural");
    assert.equal(prepare.activityTimeoutMs, 2_147_483_647);
    assert.match(prepare.requestId, /^preview:tab-1:/);
    // CDP：attach 时的对话框接线已发过一次 Page.enable，随后被闲置释放；
    // 采集前恢复会话态再发一次，最后才是节拍截图命令。
    assert.deepEqual(
      commands.map((entry) => entry.method),
      ["Page.enable", "Page.enable", "Page.captureScreenshot"],
    );
    const screenshot = commands[2];
    const params = screenshot.params as {
      format: string;
      quality: number;
      clip: { width: number; height: number; scale: number };
    };
    assert.equal(params.format, "jpeg");
    assert.equal(params.quality, 60);
    assert.deepEqual(
      { width: params.clip.width, height: params.clip.height, scale: params.clip.scale },
      { width: 800, height: 600, scale: 1 },
    );
    // 同标签重复获取复用现有底层会话：不再重新准备表面，失效信号同源。
    const again = await manager.acquirePreviewCapture("tab-1");
    assert.equal(again?.invalidated, session.invalidated);
    assert.equal(surface.prepares.length, 1);
    session.release();
  } finally {
    manager.disposeAll();
    __clearWebContents();
  }
});

test("采集占用期间调试通道不参与闲置回收", async () => {
  const surface = createFakeCoordinator();
  const { guest } = createFakeGuest({ id: 102 });
  const manager = new BrowserGuestManager(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    surface.coordinator,
    undefined,
    undefined,
    5, // cdpIdleReleaseMs=5：远小于等待窗，占用守卫若失效必然 detach
  );
  try {
    assert.equal(attach(manager, guest).ok, true);
    const session = await manager.acquirePreviewCapture("tab-1");
    assert.ok(session);
    await session.captureOnce();
    assert.equal(guest.debugger.isAttached(), true);
    // 闲置回收计时远超阈值：预览占用期间命令通道就是采集通道本身，不被 detach。
    await settle(60);
    assert.equal(guest.debugger.isAttached(), true);
    // 释放后占用解除：租约释放、标题监听拆除。
    session.release();
    await settle();
    assert.equal(surface.leases[0]?.releaseCount, 1);
    assert.equal(guest.listenerCount("page-title-updated"), 0);
  } finally {
    manager.disposeAll();
    __clearWebContents();
  }
});

test("表面租约失效即释放采集会话", async () => {
  const surface = createFakeCoordinator();
  const { guest } = createFakeGuest({ id: 103 });
  const manager = new BrowserGuestManager(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    surface.coordinator,
    undefined,
    undefined,
    5,
  );
  try {
    assert.equal(attach(manager, guest).ok, true);
    const session = await manager.acquirePreviewCapture("tab-1");
    assert.ok(session);
    assert.equal(session.invalidated.aborted, false);
    surface.invalidateLast();
    await settle();
    assert.equal(session.invalidated.aborted, true);
    assert.equal(surface.leases[0]?.releaseCount, 1);
  } finally {
    manager.disposeAll();
    __clearWebContents();
  }
});

test("状态投影：标签列表、最近操作标签与标题变化通知", async () => {
  const surface = createFakeCoordinator();
  const { guest } = createFakeGuest({ id: 104 });
  const dirtyEvents: number[] = [];
  const manager = new BrowserGuestManager(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    surface.coordinator,
    undefined,
    undefined,
    5,
    undefined, // guestRendererPriority
    undefined, // resolveEmbeddedBrowserProxy
    () => dirtyEvents.push(dirtyEvents.length), // onPreviewStatusDirty
  );
  try {
    assert.equal(attach(manager, guest).ok, true);
    // 用户标签 attach：列表进投影并广播；"最近被 AI 操作"保持空——attach 本身不算 AI 操作。
    const status = manager.getPreviewStatus();
    assert.equal(status.lastOperatedTabId, null);
    assert.deepEqual(status.tabs, [
      { tabId: "tab-1", title: "example", url: "https://example.com/", active: true },
    ]);
    assert.equal(dirtyEvents.length, 1);
    // AI 首次操作标签后：最近操作标签更新并再广播。
    const result = await manager.execute(
      {
        requestId: "req-op-1",
        browserId: "unclaimed-iab",
        browserGeneration: 0,
        windowId: 1,
        workspaceKey: "/workspace",
        sessionId: "session-1",
        clientMode: "desktop-continuous",
      },
      { method: "playwrightWaitForTimeout", timeoutMs: 1 },
    );
    assert.equal(result.ok, true);
    assert.equal(manager.getPreviewStatus().lastOperatedTabId, "tab-1");
    assert.equal(dirtyEvents.length, 2);
    // 观看期间（采集会话持有标题监听）标题变化也进广播。
    const watched = await manager.acquirePreviewCapture("tab-1");
    assert.ok(watched);
    guest.emit("page-title-updated");
    assert.equal(dirtyEvents.length, 3);
    watched.release();
  } finally {
    manager.disposeAll();
    __clearWebContents();
  }
});

test("窗口关闭拆掉预览占用并广播标签消失", async () => {
  const surface = createFakeCoordinator();
  const { guest } = createFakeGuest({ id: 105 });
  let dirtyCount = 0;
  const manager = new BrowserGuestManager(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    surface.coordinator,
    undefined,
    undefined,
    5,
    undefined,
    undefined,
    () => {
      dirtyCount += 1;
    },
  );
  try {
    assert.equal(attach(manager, guest).ok, true);
    const session = await manager.acquirePreviewCapture("tab-1");
    assert.ok(session);
    manager.closeWindow(1);
    assert.equal(session.invalidated.aborted, true);
    assert.equal(surface.leases[0]?.releaseCount, 1);
    assert.deepEqual(manager.getPreviewStatus().tabs, []);
    assert.ok(dirtyCount >= 2); // attach 一次 + 关闭广播一次
    const reacquired = await manager.acquirePreviewCapture("tab-1");
    assert.equal(reacquired, null);
  } finally {
    manager.disposeAll();
    __clearWebContents();
  }
});
