import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import type { BrowserContext, Page } from "playwright-core";
import { loadChromium, resolveSource, uiRoot } from "./helpers/chromiumFixture.js";

// Web 端两处只读预览侧栏的真实浏览器回归：没有常驻横幅、共用「此画面只读」遮罩、
// 浏览器预览的只读地址栏与钉住标签被关后的自动回跟随、画面参数调试区的预填/应用/
// 校验/失败/恢复默认。只启动测试自己的 headless Chromium 与临时 profile，不连接
// 或操作正在运行的 YCode。

const OVERLAY_TARGET_SELECTOR = '[data-testid="read-only-screen-overlay-target"]';
const DEBUG_TOGGLE_SELECTOR = '[data-testid="browser-preview-stream-debug-toggle"]';
const DEBUG_APPLY_SELECTOR = '[data-testid="browser-preview-stream-debug-apply"]';
const DEBUG_RESET_SELECTOR = '[data-testid="browser-preview-stream-debug-reset"]';
const DEBUG_ERROR_SELECTOR = '[data-testid="browser-preview-stream-debug-error"]';
const READ_ONLY_LABEL = "此画面只读";

const REMOVED_BANNER_TEXTS = [
  "AI 正在操作手机，此画面仅供观看",
  "关闭此标签页即夺回控制权，AI 会立即停手并向你说明",
  "AI 正在操作浏览器，画面仅供观看",
  "画面默认跟随 AI 正在操作的标签，也可以点开其他标签查看",
];

function sourcePath(relative: string): string {
  return JSON.stringify(join(uiRoot, "src", relative).replace(/\\/g, "/"));
}

function fixtureSource(): string {
  return `
import { createRoot } from "react-dom/client";
import { ServiceProvider } from ${sourcePath("hooks/useServices.tsx")};
import { ZCodeIntlProvider } from ${sourcePath("i18n/IntlProvider.tsx")};
import { BrowserPreviewSidePaneContent } from ${sourcePath("browser-preview/BrowserPreviewSidePaneContent.tsx")};
import { PhoneUseSidePaneContent } from ${sourcePath("phone-connect/PhoneUseSidePaneContent.tsx")};

const DEFAULTS = { fps: 3, quality: 60, maxWidth: 1280, maxHeight: 1280 };
let status = {
  tabs: [
    { tabId: "tab-1", title: "文档", url: "https://a.example/docs", active: false },
    { tabId: "tab-2", title: "控制台", url: "https://b.example/console", active: true },
  ],
  lastOperatedTabId: "tab-1",
};
const statusListeners = new Set();
const metaListeners = new Set();
let captureConfig = { ...DEFAULTS };
const calls = {
  setVideoTarget: [],
  openStream: [],
  closeStream: [],
  apply: [],
  reset: 0,
  phoneOpenStream: [],
};

const decoderLog = { configs: [], chunks: [], instanceCount: 0 };
class FakeVideoDecoder {
  state = "unconfigured";
  constructor(init) {
    this.init = init;
    decoderLog.instanceCount += 1;
  }
  configure(config) {
    this.state = "configured";
    decoderLog.configs.push(config);
  }
  decode(chunk) {
    decoderLog.chunks.push(chunk.type);
  }
  close() {
    this.state = "closed";
  }
}
class FakeEncodedVideoChunk {
  constructor(init) {
    this.type = init.type;
    this.timestamp = init.timestamp;
    this.data = init.data;
  }
}
Object.defineProperty(globalThis, "VideoDecoder", {
  configurable: true,
  writable: true,
  value: FakeVideoDecoder,
});
Object.defineProperty(globalThis, "EncodedVideoChunk", {
  configurable: true,
  writable: true,
  value: FakeEncodedVideoChunk,
});

const mode = window.__MODE__ ?? "browser";
const isPhoneMode = mode === "phone" || mode === "phone-remote" || mode === "phone-local";
const phoneRemote = mode === "phone-remote";
let phoneStatus = phoneRemote
  ? { state: "running", streaming: true, stream: { codec: "hevc", width: 1440, height: 3200 } }
  : { state: "stopped", streaming: false };
const phoneStatusListeners = new Set();
const phoneVideoListeners = new Set();
const phoneMetaListeners = new Set();
const META_BRIDGE = Symbol.for("ycode.phoneConnectVideoMetaBridge");

const mock = {
  calls,
  failMessage: null,
  decoderLog,
  pushStatus(next) {
    status = next;
    for (const listener of [...statusListeners]) listener(next);
  },
  pushMeta(meta) {
    for (const listener of [...metaListeners]) listener(meta);
  },
  pushPhoneStatus(next) {
    phoneStatus = next;
    for (const listener of [...phoneStatusListeners]) listener(next);
  },
  pushPhoneVideo(chunk) {
    for (const listener of [...phoneVideoListeners]) listener(chunk);
  },
  pushPhoneMeta(meta) {
    for (const listener of [...phoneMetaListeners]) listener(meta);
  },
  setCaptureConfig(next) {
    captureConfig = { ...next };
  },
};
window.__mock = mock;

const browserPreviewService = {
  getStatus: async () => status,
  onDidChangeStatus(listener) {
    statusListeners.add(listener);
    return { dispose: () => statusListeners.delete(listener) };
  },
  openStream: async (subscriptionId) => {
    calls.openStream.push(subscriptionId ?? null);
  },
  closeStream: async (subscriptionId) => {
    calls.closeStream.push(subscriptionId ?? null);
  },
  setVideoTarget: (target) => {
    calls.setVideoTarget.push(target);
  },
  onVideo: () => ({ dispose() {} }),
  onStreamMeta(listener) {
    metaListeners.add(listener);
    return { dispose: () => metaListeners.delete(listener) };
  },
  getCaptureConfig: async () => ({ ...captureConfig }),
  applyCaptureConfig: async (next) => {
    calls.apply.push({ ...next });
    if (mock.failMessage !== null) throw new Error(mock.failMessage);
    captureConfig = { ...next };
    return { ...captureConfig };
  },
  resetCaptureConfig: async () => {
    calls.reset += 1;
    captureConfig = { ...DEFAULTS };
    return { ...captureConfig };
  },
};

const phoneConnectService = {
  getStatus: async () => phoneStatus,
  onDidChangeStatus(listener) {
    phoneStatusListeners.add(listener);
    return { dispose: () => phoneStatusListeners.delete(listener) };
  },
  onDidChangeLogin: () => ({ dispose() {} }),
  onPointerEvent: () => ({ dispose() {} }),
  onVideo(listener) {
    phoneVideoListeners.add(listener);
    return { dispose: () => phoneVideoListeners.delete(listener) };
  },
  openStream: async (subscriptionId) => {
    calls.phoneOpenStream.push(subscriptionId ?? null);
  },
  closeStream: async () => {},
  requestIdr: async () => {},
};
// 远端视频通道投影：流信息桥挂在 Symbol 上；本地桌面服务没有这条桥。
if (phoneRemote) {
  phoneConnectService[META_BRIDGE] = {
    subscribe(listener) {
      phoneMetaListeners.add(listener);
      return { dispose: () => phoneMetaListeners.delete(listener) };
    },
  };
}

const services = { browserPreviewService, phoneConnectService };

function Fixture() {
  return (
    <ServiceProvider services={services}>
      <ZCodeIntlProvider initialLocale="zh-CN">
        {isPhoneMode ? <PhoneUseSidePaneContent visible /> : <BrowserPreviewSidePaneContent visible />}
      </ZCodeIntlProvider>
    </ServiceProvider>
  );
}

createRoot(document.getElementById("root")).render(<Fixture />);
`;
}

async function buildFixtureBundle(directory: string): Promise<string> {
  const entryPath = join(directory, "entry.tsx");
  const bundlePath = join(directory, "fixture.js");
  await writeFile(entryPath, fixtureSource(), "utf8");
  const { build: esbuild } = await import("esbuild");
  await esbuild({
    entryPoints: [entryPath],
    outfile: bundlePath,
    bundle: true,
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    target: ["chrome120"],
    nodePaths: [join(uiRoot, "node_modules"), join(uiRoot, "..", "..", "node_modules")],
    define: { "process.env.NODE_ENV": '"production"' },
    loader: { ".png": "dataurl", ".svg": "dataurl", ".mp3": "dataurl", ".wav": "dataurl" },
    plugins: [
      {
        name: "resolve-ui-source",
        setup(build) {
          build.onResolve({ filter: /^@\// }, async (args) => {
            const target = resolve(uiRoot, "src", args.path.slice(2));
            const resolvedPath = await resolveSource(target);
            return resolvedPath ? { path: resolvedPath } : undefined;
          });
          build.onResolve({ filter: /\.js$/ }, async (args) => {
            if (!args.path.startsWith(".")) return undefined;
            const target = resolve(args.resolveDir, args.path);
            const resolvedPath = await resolveSource(target);
            return resolvedPath ? { path: resolvedPath } : undefined;
          });
        },
      },
    ],
    logLevel: "silent",
  });
  return bundlePath;
}

async function createPage(
  context: BrowserContext,
  bundlePath: string,
  mode: "browser" | "phone" | "phone-remote" | "phone-local",
): Promise<Page> {
  const page = await context.newPage();
  await page.setViewportSize({ width: 720, height: 900 });
  await page.setContent(
    '<!doctype html><html><head><script>globalThis.__name = (value) => value;</script></head><body style="margin:0"><div id="root"></div></body></html>',
  );
  await page.evaluate((value) => {
    (window as Window & { __MODE__?: string }).__MODE__ = value;
  }, mode);
  await page.addScriptTag({ path: bundlePath });
  await page.waitForSelector(OVERLAY_TARGET_SELECTOR, { state: "attached" });
  // 画面参数调试只在浏览器预览侧栏提供；手机只读预览按规格不显示压缩设置面板。
  if (mode === "browser") {
    await page.getByRole("button", { name: "画面参数调试" }).waitFor({ state: "attached" });
  }
  // 真实组件依赖 Tailwind 的布局与尺寸：收集已渲染类名后用项目同款 Tailwind 编译注入。
  const classNames = await page.evaluate(() => {
    const names = new Set<string>(["bg-black/60", "pointer-events-auto", "pointer-events-none"]);
    for (const element of document.querySelectorAll("[class]")) {
      for (const className of element.classList) names.add(className);
    }
    return [...names];
  });
  const { compile } = await import("@tailwindcss/node");
  const compiledCss = await compile('@import "tailwindcss";', {
    base: uiRoot,
    onDependency: () => undefined,
  }).then((compiler) => compiler.build(classNames));
  await page.addStyleTag({ content: compiledCss });
  await page.waitForTimeout(50);
  return page;
}

interface MockCalls {
  setVideoTarget: Array<string | null>;
  openStream: Array<string | null>;
  closeStream: Array<string | null>;
  apply: Array<{ fps: number; quality: number; maxWidth: number; maxHeight: number }>;
  reset: number;
  phoneOpenStream: Array<string | null>;
}

interface DecoderLog {
  configs: Array<{ codec: string; format?: string }>;
  chunks: string[];
  instanceCount: number;
}

async function readCalls(page: Page): Promise<MockCalls> {
  return page.evaluate(
    () =>
      (
        window as Window & {
          __mock?: { calls: MockCalls };
        }
      ).__mock?.calls as MockCalls,
  );
}

async function waitForCalls(
  page: Page,
  predicate: (calls: MockCalls) => boolean,
  message: string,
): Promise<MockCalls> {
  const deadline = Date.now() + 2000;
  for (;;) {
    const calls = await readCalls(page);
    if (predicate(calls)) return calls;
    if (Date.now() > deadline) {
      assert.fail(`${message}（当前调用记录：${JSON.stringify(calls)}）`);
    }
    await page.waitForTimeout(20);
  }
}

async function readDecoderLog(page: Page): Promise<DecoderLog> {
  return page.evaluate(
    () =>
      (
        window as Window & {
          __mock?: { decoderLog: DecoderLog };
        }
      ).__mock?.decoderLog as DecoderLog,
  );
}

async function waitForDecoderLog(
  page: Page,
  predicate: (log: DecoderLog) => boolean,
  message: string,
): Promise<DecoderLog> {
  const deadline = Date.now() + 2000;
  for (;;) {
    const log = await readDecoderLog(page);
    if (predicate(log)) return log;
    if (Date.now() > deadline) {
      assert.fail(`${message}（当前解码记录：${JSON.stringify(log)}）`);
    }
    await page.waitForTimeout(20);
  }
}

async function assertBannersRemoved(page: Page): Promise<void> {
  const text = await page.evaluate(() => document.body.innerText);
  for (const banner of REMOVED_BANNER_TEXTS) {
    assert.equal(text.includes(banner), false, `只读侧栏不得再出现旧横幅文案：${banner}`);
  }
}

async function assertOverlayHoverBehavior(page: Page): Promise<void> {
  const target = page.locator(OVERLAY_TARGET_SELECTOR);
  assert.equal(await target.count(), 1, "画面必须有一层只读遮罩命中层");
  assert.equal(await page.getByText(READ_ONLY_LABEL, { exact: true }).count(), 0);
  const box = await target.boundingBox();
  assert.ok(box, "遮罩命中层必须有可见区域");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.getByText(READ_ONLY_LABEL, { exact: true }).waitFor({ timeout: 2000 });
  await page.mouse.move(2, 2);
  await page
    .getByText(READ_ONLY_LABEL, { exact: true })
    .waitFor({ state: "detached", timeout: 2000 });
}

test(
  "真实 Chromium 验证浏览器预览侧栏：无横幅、地址栏、钉住被关自动回跟随与画面参数调试",
  { timeout: 90_000 },
  async (t) => {
    const loaded = await loadChromium();
    if (!loaded) {
      t.skip("未找到独立 Chrome/Chromium；可设置 ZCODE_TEST_CHROMIUM_PATH 后重跑侧栏浏览器回归");
      return;
    }
    const { chromium, executablePath } = loaded;
    const fixtureDirectory = await mkdtemp(join(tmpdir(), "ycode-browser-preview-pane-"));
    const profileDirectory = await mkdtemp(join(tmpdir(), "ycode-browser-preview-pane-profile-"));
    try {
      const bundlePath = await buildFixtureBundle(fixtureDirectory);
      const context = await chromium.launchPersistentContext(profileDirectory, {
        executablePath,
        headless: true,
        viewport: { width: 720, height: 900 },
      });
      try {
        // 场景一：无横幅、地址栏、遮罩与钉住/回跟随。
        {
          const page = await createPage(context, bundlePath, "browser");
          try {
            await page.getByRole("button", { name: /文档/ }).waitFor({ timeout: 2000 });
            await assertBannersRemoved(page);
            await assertOverlayHoverBehavior(page);

            // 默认跟随最近被 AI 操作的 tab-1：只读地址栏显示它的网址与标题。
            const initialText = await page.evaluate(() => document.body.innerText);
            assert.ok(
              initialText.includes("https://a.example/docs"),
              "地址栏应显示当前观看标签的网址",
            );
            assert.ok(
              (initialText.match(/文档/g) ?? []).length >= 2,
              "地址栏应同时显示当前观看标签的标题（与标签列表并存）",
            );
            assert.ok(!initialText.includes("https://b.example/console"));

            // 点其他标签固定观看：地址栏切换，跟随服务端目标同步变化。
            await page.getByRole("button", { name: /控制台/ }).click();
            await waitForCalls(
              page,
              (calls) => calls.setVideoTarget.at(-1) === "tab-2",
              "固定观看应切换目标",
            );
            await page.waitForFunction(
              () => document.body.innerText.includes("https://b.example/console"),
              undefined,
              { timeout: 2000 },
            );
            const pinnedText = await page.evaluate(() => document.body.innerText);
            assert.ok(!pinnedText.includes("https://a.example/docs"), "地址栏应只显示当前观看标签");
            assert.equal(
              await page.getByRole("button", { name: "跟随 AI" }).count(),
              1,
              "固定观看时出现跟随 AI 按钮",
            );
            assert.equal(
              await page.getByRole("button", { name: /控制台/ }).getAttribute("aria-pressed"),
              "true",
            );

            // 点跟随 AI：地址栏回默认标签。
            await page.getByRole("button", { name: "跟随 AI" }).click();
            await waitForCalls(
              page,
              (calls) => calls.setVideoTarget.at(-1) === null,
              "跟随 AI 应清空目标",
            );
            await page.waitForFunction(
              () => document.body.innerText.includes("https://a.example/docs"),
              undefined,
              { timeout: 2000 },
            );

            // 再次钉住 tab-2，然后桌面把它关掉（状态广播不再包含 tab-2）：
            // 自动回跟随并改订默认标签，死标签不再留在列表里。
            await page.getByRole("button", { name: /控制台/ }).click();
            await waitForCalls(
              page,
              (calls) => calls.setVideoTarget.at(-1) === "tab-2",
              "应钉住 tab-2",
            );
            const callsBeforeClose = (await readCalls(page)).setVideoTarget.length;
            await page.evaluate(() => {
              const mock = (
                window as Window & {
                  __mock?: { pushStatus: (status: unknown) => void };
                }
              ).__mock;
              mock?.pushStatus({
                tabs: [
                  { tabId: "tab-1", title: "文档", url: "https://a.example/docs", active: true },
                ],
                lastOperatedTabId: "tab-1",
              });
            });
            const afterClose = await waitForCalls(
              page,
              (calls) =>
                calls.setVideoTarget.length > callsBeforeClose &&
                calls.setVideoTarget.at(-1) === null,
              "钉住的标签被关后应自动回跟随",
            );
            assert.deepEqual(afterClose.setVideoTarget.slice(callsBeforeClose), [null]);
            await page.waitForFunction(
              () =>
                !document.body.innerText.includes("https://b.example/console") &&
                document.body.innerText.includes("https://a.example/docs"),
              undefined,
              { timeout: 2000 },
            );
            assert.equal(await page.getByRole("button", { name: /控制台/ }).count(), 0);
            assert.equal(await page.getByRole("button", { name: "跟随 AI" }).count(), 0);
          } finally {
            await page.close();
          }
        }

        // 场景二：画面参数调试区全流程。
        {
          const page = await createPage(context, bundlePath, "browser");
          try {
            await page.locator(DEBUG_TOGGLE_SELECTOR).click();
            const fpsInput = page.getByLabel("帧率（1–30）");
            const qualityInput = page.getByLabel("画质（1–100）");
            const widthInput = page.getByLabel("最大宽（240–2560）");
            const heightInput = page.getByLabel("最大高（240–2560）");
            await page.waitForFunction(
              () => {
                const inputs = [...document.querySelectorAll("input")];
                return inputs.length === 4 && inputs[0]?.value === "3";
              },
              undefined,
              { timeout: 2000 },
            );
            assert.equal(await fpsInput.inputValue(), "3");
            assert.equal(await qualityInput.inputValue(), "60");
            assert.equal(await widthInput.inputValue(), "1280");
            assert.equal(await heightInput.inputValue(), "1280");
            const body = () => page.evaluate(() => document.body.innerText);
            assert.ok((await body()).includes("当前参数：帧率 3 · 画质 60 · 最大 1280×1280"));

            // 改帧率应用：服务收到完整参数，状态区如实回显新值。
            await fpsInput.fill("10");
            await page.locator(DEBUG_APPLY_SELECTOR).click();
            let calls = await waitForCalls(
              page,
              (calls) => calls.apply.length === 1,
              "应用应调用服务",
            );
            assert.deepEqual(calls.apply[0], {
              fps: 10,
              quality: 60,
              maxWidth: 1280,
              maxHeight: 1280,
            });
            await page.waitForFunction(
              () =>
                document.body.innerText.includes("当前参数：帧率 10 · 画质 60 · 最大 1280×1280"),
              undefined,
              { timeout: 2000 },
            );

            // 越界输入：界面直接报错，不调用服务，当前参数保持不变。
            await fpsInput.fill("99");
            await page.locator(DEBUG_APPLY_SELECTOR).click();
            await page.locator(DEBUG_ERROR_SELECTOR).waitFor({ timeout: 2000 });
            assert.equal(
              await page.locator(DEBUG_ERROR_SELECTOR).innerText(),
              "帧率需在 1–30 之间",
            );
            calls = await readCalls(page);
            assert.equal(calls.apply.length, 1, "越界参数不得提交给服务");
            assert.ok((await body()).includes("当前参数：帧率 10 · 画质 60 · 最大 1280×1280"));

            // 服务拒绝：显示具体原因，已生效参数保持原值。
            await page.evaluate(() => {
              (window as Window & { __mock?: { failMessage: string | null } }).__mock!.failMessage =
                "桌面拒绝了这次调整";
            });
            await fpsInput.fill("15");
            await page.locator(DEBUG_APPLY_SELECTOR).click();
            await page.waitForFunction(
              () => document.body.innerText.includes("桌面拒绝了这次调整"),
              undefined,
              { timeout: 2000 },
            );
            assert.equal(
              await page.locator(DEBUG_ERROR_SELECTOR).innerText(),
              "桌面拒绝了这次调整",
            );
            calls = await readCalls(page);
            assert.equal(calls.apply.length, 2);
            assert.ok((await body()).includes("当前参数：帧率 10 · 画质 60 · 最大 1280×1280"));

            // 恢复默认：服务被调用，表单与状态区回到默认值。
            await page.evaluate(() => {
              (window as Window & { __mock?: { failMessage: string | null } }).__mock!.failMessage =
                null;
            });
            await page.locator(DEBUG_RESET_SELECTOR).click();
            calls = await waitForCalls(page, (calls) => calls.reset === 1, "恢复默认应调用服务");
            await page.waitForFunction(
              () => document.body.innerText.includes("当前参数：帧率 3 · 画质 60 · 最大 1280×1280"),
              undefined,
              { timeout: 2000 },
            );
            assert.equal(await fpsInput.inputValue(), "3");
          } finally {
            await page.close();
          }
        }

        // 场景三：手机只读预览同样无横幅、共用只读遮罩，画面完整显示不裁切。
        {
          const page = await createPage(context, bundlePath, "phone");
          try {
            await page.locator('[data-testid="phone-use-screen"]').waitFor({ timeout: 2000 });
            await assertBannersRemoved(page);
            const text = await page.evaluate(() => document.body.innerText);
            assert.equal(text.includes("此画面仅供观看"), false, "手机只读预览不得再有横幅提示");
            await assertOverlayHoverBehavior(page);

            // 画面完整显示在预览区内：canvas 元素铺满预览区内容盒，object-contain 等比缩放
            // 且不裁切画面（放不满的区域留黑边）。
            const fill = await page.evaluate(() => {
              const canvas = document.querySelector('[data-testid="phone-use-screen"]');
              const preview = canvas?.parentElement;
              if (!(canvas instanceof HTMLElement) || !(preview instanceof HTMLElement))
                return null;
              const canvasBox = canvas.getBoundingClientRect();
              const previewBox = preview.getBoundingClientRect();
              return {
                objectFit: getComputedStyle(canvas).objectFit,
                widthGap: Math.abs(canvasBox.width - previewBox.width),
                heightGap: Math.abs(canvasBox.height - previewBox.height),
              };
            });
            assert.ok(fill, "必须能取到手机画面与其预览区");
            assert.equal(fill.objectFit, "contain", "画面应完整显示，不得裁切");
            assert.ok(fill.widthGap <= 2.5, `画面宽应充满预览区（宽度差 ${fill.widthGap}px）`);
            assert.ok(fill.heightGap <= 2.5, `画面高应充满预览区（高度差 ${fill.heightGap}px）`);
          } finally {
            await page.close();
          }
        }

        // 场景四：远端手机互联预览以流内 meta 为唯一配置来源，忽略状态广播里的手机原始流信息。
        {
          const page = await createPage(context, bundlePath, "phone-remote");
          try {
            await page.locator('[data-testid="phone-use-screen"]').waitFor({ timeout: 2000 });
            await waitForCalls(
              page,
              (calls) => calls.phoneOpenStream.length > 0,
              "远端手机预览应打开视频流",
            );
            // 远端实际收到的是 Web 压缩流（h264 360×800），而状态广播里仍是手机原始流（hevc 1440×3200）。
            await page.evaluate(() => {
              const mock = (
                window as Window & {
                  __mock: {
                    pushPhoneMeta(meta: { codec: string; width: number; height: number }): void;
                    pushPhoneVideo(chunk: [number, boolean, Uint8Array]): void;
                  };
                }
              ).__mock;
              mock.pushPhoneMeta({ codec: "h264", width: 360, height: 800 });
              mock.pushPhoneVideo([1, true, new Uint8Array([1, 2, 3])]);
            });
            let log = await waitForDecoderLog(
              page,
              (log) => log.chunks.length === 1,
              "流内 meta 后的关键帧应进入解码器",
            );
            assert.equal(log.instanceCount, 1, "应只创建一个解码器实例");
            assert.equal(log.configs.length, 1, "应只配置一次解码器");
            assert.equal(log.configs[0]?.codec, "avc1.640034", "应按流内 meta 的 h264 配置");
            assert.deepEqual(log.chunks, ["key"]);
            assert.equal(
              await page.locator('[role="alert"]').count(),
              0,
              "正确按流内 meta 配置后不得出现解码错误提示",
            );
            const size = await page.evaluate(() => {
              const canvas = document.querySelector('[data-testid="phone-use-screen"]');
              if (!(canvas instanceof HTMLCanvasElement)) return null;
              return { width: canvas.width, height: canvas.height };
            });
            assert.deepEqual(size, { width: 360, height: 800 }, "画布尺寸应对齐压缩流分辨率");

            // 状态广播随后变成另一组原始流参数：不得触发远端解码器重建或画布改尺寸。
            await page.evaluate(() => {
              const mock = (
                window as Window & {
                  __mock: {
                    pushPhoneStatus(status: unknown): void;
                    pushPhoneVideo(chunk: [number, boolean, Uint8Array]): void;
                  };
                }
              ).__mock;
              mock.pushPhoneStatus({
                state: "running",
                streaming: true,
                stream: { codec: "hevc", width: 720, height: 1600 },
              });
              mock.pushPhoneVideo([2, false, new Uint8Array([4])]);
            });
            log = await waitForDecoderLog(
              page,
              (log) => log.chunks.length === 2,
              "后续帧应继续送入同一解码器",
            );
            assert.equal(log.instanceCount, 1, "状态广播变化不得重建解码器");
            assert.equal(log.configs.length, 1, "状态广播变化不得重新配置解码器");
            assert.deepEqual(log.chunks, ["key", "delta"]);
            assert.equal(await page.locator('[role="alert"]').count(), 0, "不得出现解码错误提示");
            const sizeAfter = await page.evaluate(() => {
              const canvas = document.querySelector('[data-testid="phone-use-screen"]');
              if (!(canvas instanceof HTMLCanvasElement)) return null;
              return { width: canvas.width, height: canvas.height };
            });
            assert.deepEqual(sizeAfter, { width: 360, height: 800 }, "画布尺寸不得随状态广播变化");
          } finally {
            await page.close();
          }
        }

        // 场景五：本地桌面没有流内 meta 桥，仍由状态广播的 stream 配置解码器。
        {
          const page = await createPage(context, bundlePath, "phone-local");
          try {
            await page.locator('[data-testid="phone-use-screen"]').waitFor({ timeout: 2000 });
            await waitForCalls(
              page,
              (calls) => calls.phoneOpenStream.length > 0,
              "本地手机预览应打开视频流",
            );
            await page.evaluate(() => {
              const mock = (
                window as Window & {
                  __mock: {
                    pushPhoneStatus(status: unknown): void;
                    pushPhoneVideo(chunk: unknown): void;
                  };
                }
              ).__mock;
              mock.pushPhoneStatus({
                state: "running",
                streaming: true,
                stream: { codec: "h264", width: 360, height: 800 },
              });
              mock.pushPhoneVideo([1, true, new Uint8Array([1, 2, 3])]);
            });
            const log = await waitForDecoderLog(
              page,
              (log) => log.chunks.length === 1,
              "本地桌面应按状态广播配置解码器并解码关键帧",
            );
            assert.equal(log.configs.length, 1);
            assert.equal(log.configs[0]?.codec, "avc1.640034");
            assert.deepEqual(log.chunks, ["key"]);
            assert.equal(await page.locator('[role="alert"]').count(), 0);
          } finally {
            await page.close();
          }
        }
      } finally {
        await context.close();
      }
    } finally {
      await rm(fixtureDirectory, { recursive: true, force: true });
      await rm(profileDirectory, { recursive: true, force: true });
    }
  },
);
