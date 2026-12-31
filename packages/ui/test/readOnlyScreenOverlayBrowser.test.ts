import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import type { BrowserContext, Page } from "playwright-core";
import { loadChromium, resolveSource, uiRoot } from "./helpers/chromiumFixture.js";

// 只读遮罩的真实浏览器回归：验证两处预览共用的「此画面只读」遮罩在真实 DOM
// 里的鼠标悬停显隐、触摸按下显示/松开不满 1 秒补满/满 1 秒立即消失、多指收尾
// 以及长按/右键菜单拦截。只启动测试自己的 headless Chromium 与临时 profile，
// 不连接或操作正在运行的 YCode。

const TARGET_SELECTOR = '[data-testid="read-only-screen-overlay-target"]';
const LABEL = "此画面只读";

function fixtureSource(): string {
  const overlayPath = JSON.stringify(
    join(uiRoot, "src", "phone-connect", "ReadOnlyScreenOverlay.tsx").replace(/\\/g, "/"),
  );
  return `
import { createRoot } from "react-dom/client";
import { ReadOnlyScreenOverlay } from ${overlayPath};

function Fixture() {
  return (
    <div
      data-testid="screen-box"
      style={{ position: "relative", width: 400, height: 300, margin: 40, background: "#222" }}
    >
      <ReadOnlyScreenOverlay label=${JSON.stringify(LABEL)} />
    </div>
  );
}

createRoot(document.getElementById("root")).render(<Fixture />);
`;
}

const FIXTURE_CSS = `
* { box-sizing: border-box; }
html, body { margin: 0; }
.absolute { position: absolute; }
.inset-0 { inset: 0; }
.relative { position: relative; }
.pointer-events-auto { pointer-events: auto; }
.pointer-events-none { pointer-events: none; }
.touch-pan-y { touch-action: pan-y; }
.select-none { user-select: none; }
.flex { display: flex; }
.items-center { align-items: center; }
.justify-center { justify-content: center; }
[class~="bg-black/60"] { background-color: rgb(0 0 0 / 0.6); }
[class~="text-white/95"] { color: rgb(255 255 255 / 0.95); }
`;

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

async function createPage(context: BrowserContext, bundlePath: string): Promise<Page> {
  const page = await context.newPage();
  await page.setViewportSize({ width: 700, height: 500 });
  await page.setContent(
    '<!doctype html><html><head><script>globalThis.__name = (value) => value;</script></head><body style="margin:0"><div id="root"></div></body></html>',
  );
  await page.addStyleTag({ content: FIXTURE_CSS });
  await page.addScriptTag({ path: bundlePath });
  await page.waitForSelector(TARGET_SELECTOR);
  return page;
}

async function overlayTextCount(page: Page): Promise<number> {
  return page.getByText(LABEL, { exact: true }).count();
}

async function dispatchTouchPointer(
  page: Page,
  type: "pointerdown" | "pointerup" | "pointercancel",
  pointerId: number,
): Promise<void> {
  await page.evaluate(
    ({ selector, eventType, id }) => {
      const element = document.querySelector(selector) as HTMLElement;
      element.dispatchEvent(
        new PointerEvent(eventType, {
          bubbles: true,
          cancelable: true,
          pointerId: id,
          pointerType: "touch",
          isPrimary: id === 7,
          buttons: eventType === "pointerdown" ? 1 : 0,
        }),
      );
    },
    { selector: TARGET_SELECTOR, eventType: type, id: pointerId },
  );
}

test(
  "真实 Chromium 验证只读遮罩：鼠标悬停显隐、触摸按压 1 秒规则与长按菜单拦截",
  { timeout: 60_000 },
  async (t) => {
    const loaded = await loadChromium();
    if (!loaded) {
      t.skip("未找到独立 Chrome/Chromium；可设置 ZCODE_TEST_CHROMIUM_PATH 后重跑只读遮罩浏览器回归");
      return;
    }
    const { chromium, executablePath } = loaded;
    const fixtureDirectory = await mkdtemp(join(tmpdir(), "ycode-readonly-overlay-"));
    const profileDirectory = await mkdtemp(join(tmpdir(), "ycode-readonly-overlay-profile-"));
    try {
      const bundlePath = await buildFixtureBundle(fixtureDirectory);
      const context = await chromium.launchPersistentContext(profileDirectory, {
        executablePath,
        headless: true,
        viewport: { width: 700, height: 500 },
      });
      try {
        const page = await createPage(context, bundlePath);
        const box = await page.locator(TARGET_SELECTOR).boundingBox();
        assert.ok(box, "遮罩命中层必须覆盖画面区域");
        const centerX = box.x + box.width / 2;
        const centerY = box.y + box.height / 2;

        // 初始：画面上没有任何常驻提示或遮罩。
        assert.equal(await overlayTextCount(page), 0, "未交互时不得显示遮罩文案");

        // 鼠标悬停：出现半透明灰色遮罩 + 居中「此画面只读」。
        await page.mouse.move(centerX, centerY);
        await page.waitForFunction(
          (label) => document.body.innerText.includes(label),
          LABEL,
          { timeout: 2000 },
        );
        const maskStyle = await page.evaluate(() => {
          const element = document.querySelector('[class~="bg-black/60"]');
          if (!element) return null;
          const style = getComputedStyle(element);
          return {
            backgroundColor: style.backgroundColor,
            pointerEvents: style.pointerEvents,
            text: element.textContent,
          };
        });
        assert.ok(maskStyle, "遮罩元素必须存在");
        assert.equal(maskStyle.text, LABEL);
        assert.equal(maskStyle.backgroundColor, "rgba(0, 0, 0, 0.6)", "遮罩必须是半透明灰色");
        assert.equal(maskStyle.pointerEvents, "none", "遮罩不得拦截鼠标事件");

        // 鼠标移开：遮罩消失。
        await page.mouse.move(5, 5);
        await page.waitForFunction((label) => !document.body.innerText.includes(label), LABEL, {
          timeout: 2000,
        });

        // 右键/长按菜单被拦截：命中层阻止 contextmenu 默认行为。
        const contextMenuPrevented = await page.evaluate((selector) => {
          const element = document.querySelector(selector) as HTMLElement;
          return !element.dispatchEvent(
            new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }),
          );
        }, TARGET_SELECTOR);
        assert.equal(contextMenuPrevented, true, "右键/长按菜单必须被阻止");
        await page.evaluate(() => {
          (window as Window & { __contextMenuEvents?: Array<{ prevented: boolean }> }).__contextMenuEvents = [];
          document.addEventListener("contextmenu", (event) => {
            (
              window as Window & { __contextMenuEvents?: Array<{ prevented: boolean }> }
            ).__contextMenuEvents?.push({ prevented: event.defaultPrevented });
          });
        });
        await page.mouse.click(centerX, centerY, { button: "right" });
        const realContextMenu = await page.evaluate(
          () =>
            (window as Window & { __contextMenuEvents?: Array<{ prevented: boolean }> })
              .__contextMenuEvents ?? [],
        );
        assert.equal(realContextMenu.length, 1, "真实右键必须触发 contextmenu");
        assert.equal(realContextMenu[0]?.prevented, true, "真实右键菜单必须被阻止");
        await page.mouse.move(5, 5);
        await page.waitForFunction((label) => !document.body.innerText.includes(label), LABEL, {
          timeout: 2000,
        });

        // 触摸按下 → 显示；按住不足 1 秒松开 → 从按下起算补满 1 秒才消失。
        await dispatchTouchPointer(page, "pointerdown", 7);
        await page.waitForFunction((label) => document.body.innerText.includes(label), LABEL, {
          timeout: 2000,
        });
        await page.waitForTimeout(400);
        await dispatchTouchPointer(page, "pointerup", 7);
        await page.waitForTimeout(300); // 当前约 700ms，仍不满 1 秒：必须保持可见。
        assert.equal(await overlayTextCount(page), 1, "松开不满 1 秒时遮罩必须继续显示");
        await page.waitForFunction((label) => !document.body.innerText.includes(label), LABEL, {
          timeout: 2000,
        });

        // 触摸按住满 1 秒后松开 → 立即消失，不额外拖延。
        await dispatchTouchPointer(page, "pointerdown", 7);
        await page.waitForTimeout(1100);
        assert.equal(await overlayTextCount(page), 1, "按住期间遮罩必须一直显示");
        await dispatchTouchPointer(page, "pointerup", 7);
        await page.waitForFunction((label) => !document.body.innerText.includes(label), LABEL, {
          timeout: 300,
        });

        // 多指：只按第一指计时，全部手指离开后才按松开规则收尾。
        await dispatchTouchPointer(page, "pointerdown", 7);
        await page.waitForTimeout(200);
        await dispatchTouchPointer(page, "pointerdown", 8);
        await dispatchTouchPointer(page, "pointerup", 7);
        await page.waitForTimeout(1000); // 第一指已满 1 秒，但第二指仍按着：不能消失。
        assert.equal(await overlayTextCount(page), 1, "仍有手指按着时遮罩不得消失");
        await dispatchTouchPointer(page, "pointerup", 8);
        await page.waitForFunction((label) => !document.body.innerText.includes(label), LABEL, {
          timeout: 300,
        });

        // 触摸按下被系统中断（pointercancel）：与松开同样按 1 秒规则收尾。
        await dispatchTouchPointer(page, "pointerdown", 9);
        await page.waitForTimeout(200);
        await dispatchTouchPointer(page, "pointercancel", 9);
        await page.waitForTimeout(300);
        assert.equal(await overlayTextCount(page), 1, "取消不满 1 秒时遮罩需补满 1 秒");
        await page.waitForFunction((label) => !document.body.innerText.includes(label), LABEL, {
          timeout: 2000,
        });
      } finally {
        await context.close();
      }
    } finally {
      await rm(fixtureDirectory, { recursive: true, force: true });
      await rm(profileDirectory, { recursive: true, force: true });
    }
  },
);
