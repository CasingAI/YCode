import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import test from "node:test";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");

const indexHtml = readFileSync(resolve(HERE, "../index.html"), "utf-8");

/** 提取启动看门狗内联脚本（包含 __ZCODE_BOOT__ 的那段）。 */
function extractWatchdogScript(): string {
  const scripts = [...indexHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? "");
  const watchdog = scripts.find((code) => code.includes("__ZCODE_BOOT__"));
  assert.ok(watchdog, "index.html 必须包含 __ZCODE_BOOT__ 启动诊断内联脚本");
  return watchdog;
}

interface FakeElement {
  tagName: string;
  style: { cssText: string };
  type: string;
  textContent: string;
  children: FakeElement[];
  parentNode: FakeElement | null;
  appendChild(child: FakeElement): FakeElement;
  removeChild(child: FakeElement): FakeElement;
  listeners: Map<string, () => void>;
  addEventListener(type: string, listener: () => void): void;
}

function createElement(tagName: string): FakeElement {
  const element: FakeElement = {
    tagName,
    style: { cssText: "" },
    type: "",
    textContent: "",
    children: [],
    parentNode: null,
    listeners: new Map(),
    appendChild(child) {
      element.children.push(child);
      child.parentNode = element;
      return child;
    },
    removeChild(child) {
      const index = element.children.indexOf(child);
      if (index !== -1) element.children.splice(index, 1);
      child.parentNode = null;
      return child;
    },
    addEventListener(type, listener) {
      element.listeners.set(type, listener);
    },
  };
  return element;
}

function collectText(element: FakeElement): string {
  let text = element.textContent;
  for (const child of element.children) {
    text += "\n" + collectText(child);
  }
  return text;
}

interface Harness {
  fireInterval(): void;
  emitWindowEvent(type: string, event: unknown): void;
  setStage(stage: string): void;
  lastPanel(): FakeElement | undefined;
  panelButtons(): FakeElement[];
  panelText(): string;
  clearPanelRecord(): void;
}

/**
 * 在最小 DOM 桩里执行看门狗脚本；时间由 now() 控制，脚本内只使用 Date.now()。
 */
function runWatchdog(options: { now: () => number }): Harness {
  const code = extractWatchdogScript();
  const intervals: Array<() => void> = [];
  let cleared = false;
  const windowListeners = new Map<string, (event: unknown) => void>();
  const body = createElement("body");
  let lastAppended: FakeElement | undefined;

  // body.appendChild 在原始桩实现之上记录最近挂载的面板，供断言读取。
  const baseAppendChild = body.appendChild;
  body.appendChild = (child: FakeElement) => {
    const appended = baseAppendChild(child);
    lastAppended = child;
    return appended;
  };

  const windowStub = {
    addEventListener(type: string, listener: (event: unknown) => void) {
      windowListeners.set(type, listener);
    },
    location: { href: "https://example.test/?token=fake" },
  };
  const documentStub = {
    createElement(tagName: string) {
      return createElement(tagName);
    },
    getElementById(_id: string) {
      return null;
    },
    body,
  };
  const navigatorStub = { language: "zh-CN" };
  const setIntervalStub = (callback: () => void) => {
    intervals.push(callback);
    return 1;
  };
  const clearIntervalStub = () => {
    cleared = true;
  };
  const DateStub = () => 0;
  DateStub.now = options.now;

  // 看门狗只依赖 window/document/navigator/setInterval/Date 这几个全局，逐个注入桩。
  const run = new Function(
    "window",
    "document",
    "navigator",
    "setInterval",
    "clearInterval",
    "Date",
    code,
  );
  run(windowStub, documentStub, navigatorStub, setIntervalStub, clearIntervalStub, DateStub);

  return {
    fireInterval() {
      assert.ok(intervals.length > 0, "看门狗必须注册轮询定时器");
      assert.ok(!cleared, "定时器已停止后不应再触发");
      for (const callback of intervals) callback();
    },
    emitWindowEvent(type, event) {
      const listener = windowListeners.get(type);
      assert.ok(listener, `缺少 ${type} 监听`);
      listener(event);
    },
    setStage(stage: string) {
      const boot = (windowStub as { __ZCODE_BOOT__?: { stage: string } }).__ZCODE_BOOT__;
      assert.ok(boot, "脚本必须先初始化 __ZCODE_BOOT__");
      boot.stage = stage;
    },
    lastPanel() {
      return lastAppended;
    },
    panelButtons() {
      const panel = lastAppended;
      if (!panel) return [];
      return panel.children.filter((child) => child.tagName === "button");
    },
    panelText() {
      const panel = lastAppended;
      return panel ? collectText(panel) : "";
    },
    clearPanelRecord() {
      lastAppended = undefined;
    },
  };
}

test("看门狗：15 秒未 ready 显示等待提示且不出现重试按钮", () => {
  let now = 0;
  const harness = runWatchdog({ now: () => now });
  now = 16_000;
  harness.fireInterval();
  assert.ok(harness.lastPanel(), "超过 15 秒应展示诊断面板");
  const text = harness.panelText();
  assert.match(text, /页面加载较慢/);
  assert.match(text, /已等待 16 秒/);
  assert.match(text, /请保持页面打开等待/);
  assert.equal(harness.panelButtons().length, 0, "下载进行中不得诱导重试");
});

test("看门狗：90 秒仍未 ready 才出现重试按钮与过期产物提示", () => {
  let now = 0;
  const harness = runWatchdog({ now: () => now });
  now = 91_000;
  harness.fireInterval();
  assert.ok(harness.lastPanel(), "超过 90 秒仍应展示诊断面板");
  const text = harness.panelText();
  assert.match(text, /可能加载了过期产物或链路卡住/);
  const buttons = harness.panelButtons();
  assert.equal(buttons.length, 1, "90 秒后应出现重试按钮");
  assert.equal(buttons[0]?.textContent, "重试");
});

test("看门狗：已等待秒数随时间推进", () => {
  let now = 0;
  const harness = runWatchdog({ now: () => now });
  now = 16_000;
  harness.fireInterval();
  assert.match(harness.panelText(), /已等待 16 秒/);
  now = 18_500;
  harness.fireInterval();
  assert.match(harness.panelText(), /已等待 19 秒/);
});

test("看门狗：捕获到错误时不等 90 秒，立即显示错误与重试按钮", () => {
  let now = 0;
  const harness = runWatchdog({ now: () => now });
  harness.emitWindowEvent("error", { message: "SyntaxError: Unexpected token" });
  now = 16_000;
  harness.fireInterval();
  assert.ok(harness.lastPanel(), "有错误时超过 15 秒即展示面板");
  const text = harness.panelText();
  assert.match(text, /启动遇到问题/);
  assert.match(text, /SyntaxError: Unexpected token/);
  assert.equal(harness.panelButtons().length, 1, "有错误时重试按钮立即出现");
});

test("看门狗：connecting 阶段维持原有连接提示与重试按钮", () => {
  let now = 0;
  const harness = runWatchdog({ now: () => now });
  harness.setStage("connecting");
  now = 16_000;
  harness.fireInterval();
  assert.ok(harness.lastPanel());
  assert.match(harness.panelText(), /正在连接桌面端/);
  assert.equal(harness.panelButtons().length, 1);
});

test("看门狗：ready 后面板消失且定时器停止", () => {
  let now = 0;
  const harness = runWatchdog({ now: () => now });
  now = 16_000;
  harness.fireInterval();
  assert.ok(harness.lastPanel());
  harness.setStage("ready");
  harness.clearPanelRecord();
  harness.fireInterval();
  assert.equal(harness.lastPanel(), undefined, "ready 后不得再渲染面板");
  assert.throws(() => harness.fireInterval(), /定时器已停止/, "ready 后轮询应已清除");
});

test("看门狗内联脚本可按基线语法解析（无构建转译兜底）", () => {
  const requireRepo = createRequire(join(REPO_ROOT, "package.json"));
  const acorn = requireRepo("acorn") as { parse: (code: string, opts: unknown) => unknown };
  assert.doesNotThrow(() =>
    acorn.parse(extractWatchdogScript(), { ecmaVersion: 2022, sourceType: "script" }),
  );
});
