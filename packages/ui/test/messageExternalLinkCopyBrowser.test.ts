// 消息外链菜单「复制链接」的行为测试：在测试自己的 Chromium 中挂载真实
// MessageResponse，走真实的右键菜单与统一剪贴板入口。不连接、不操作正在运行的 YCode；
// 没有独立 Chromium 时显式跳过。
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadChromium, uiRoot } from "./helpers/chromiumFixture.js";

const HREF = "https://example.com/goods1.html?ps=EZVjJZeM8R";

function sourcePath(relativePath: string): string {
  return JSON.stringify(join(uiRoot, relativePath).replace(/\\/g, "/"));
}

function fixtureSource(): string {
  return `
import { createRoot } from "react-dom/client";
import { MessageResponse } from ${sourcePath("src/components/ai-elements/message.tsx")};
import { ZCodeIntlProvider } from ${sourcePath("src/i18n/IntlProvider.tsx")};

const href = ${JSON.stringify(HREF)};
const clipboard = { text: "", mode: "success" };
globalThis.__clipboardTest = clipboard;

// 覆盖 Clipboard API，避免 headless 浏览器权限差异影响断言。
Object.defineProperty(navigator, "clipboard", {
  configurable: true,
  value: {
    writeText: async (text) => {
      if (clipboard.mode === "fail") {
        throw new Error("denied");
      }
      clipboard.text = text;
    },
  },
});
// 失败路径要求统一入口的 execCommand 兜底同样失败。
document.execCommand = () => false;

function Fixture() {
  return (
    <ZCodeIntlProvider initialLocale="zh-CN">
      <MessageResponse onOpenExternalUrl={() => undefined}>
        {\`[商品链接](\${href})\`}
      </MessageResponse>
    </ZCodeIntlProvider>
  );
}

createRoot(document.getElementById("root")).render(<Fixture />);
`;
}

test("消息外链右键菜单提供复制链接，成功与失败都有可见反馈", { timeout: 120_000 }, async (t) => {
  const chromiumFixture = await loadChromium();
  if (!chromiumFixture) {
    t.skip("未找到独立 Chromium；可设置 ZCODE_TEST_CHROMIUM_PATH 后重跑外链复制菜单测试");
    return;
  }
  const { chromium, executablePath } = chromiumFixture;
  const { build } = await import("esbuild");
  const directory = await mkdtemp(join(tmpdir(), "ycode-message-link-copy-"));
  try {
    const entry = join(directory, "entry.tsx");
    const bundle = join(directory, "fixture.js");
    await writeFile(entry, fixtureSource());
    await build({
      entryPoints: [entry],
      outfile: bundle,
      bundle: true,
      format: "iife",
      platform: "browser",
      jsx: "automatic",
      target: ["chrome120"],
      logLevel: "silent",
      absWorkingDir: uiRoot,
      tsconfig: join(uiRoot, "tsconfig.json"),
      nodePaths: [join(uiRoot, "node_modules"), join(uiRoot, "..", "..", "node_modules")],
      loader: { ".svg": "dataurl", ".png": "dataurl", ".mp3": "dataurl", ".wav": "dataurl" },
      define: { "process.env.NODE_ENV": '"production"', "import.meta.env": '{"PROD":true}' },
    });

    const instance = await chromium.launch({ executablePath, headless: true });
    try {
      const page = await instance.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.setContent(
        '<!doctype html><html><head><script>globalThis.__name = value => value;</script></head><body><div id="root"></div></body></html>',
      );
      await page.addScriptTag({ path: bundle });

      const link = page.getByRole("button", { name: "商品链接" });
      await link.waitFor({ timeout: 5_000 });

      // 第一次：右键菜单保留既有两项，并新增复制链接。
      await link.click({ button: "right" });
      await page.getByRole("menuitem", { name: "打开", exact: true }).waitFor();
      await page.getByRole("menuitem", { name: "在浏览器中打开" }).waitFor();
      const copyItem = page.getByRole("menuitem", { name: "复制链接" });
      await copyItem.waitFor();
      await copyItem.click();

      await page.waitForFunction(
        (expected) => globalThis.__clipboardTest.text === expected,
        HREF,
        { timeout: 3_000 },
      );
      await page.getByText("已复制链接").waitFor({ timeout: 3_000 });
      assert.equal(await page.evaluate(() => globalThis.__clipboardTest.text), HREF);
      // 等成功 toast 自动消失，避免与失败路径的断言互相干扰。
      await page.getByText("已复制链接").waitFor({ state: "detached", timeout: 5_000 });

      // 第二次：Clipboard API 与 execCommand 都失败时只出现统一失败提示，不弹成功提示。
      await page.evaluate(() => {
        globalThis.__clipboardTest.mode = "fail";
      });
      await link.click({ button: "right" });
      await page.getByRole("menuitem", { name: "复制链接" }).click();
      await page.getByText("复制失败：clipboard-write-unavailable").waitFor({ timeout: 3_000 });
      assert.equal(await page.evaluate(() => globalThis.__clipboardTest.text), HREF);
      assert.equal(await page.getByText("已复制链接").count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await instance.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
