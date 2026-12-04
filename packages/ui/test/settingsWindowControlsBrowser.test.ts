import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { loadChromium, uiRoot } from "./helpers/chromiumFixture.js";

const fixture = `
import { createRoot } from "react-dom/client";
import { SettingsPage } from "./src/SettingsPage.tsx";
import { TooltipProvider } from "./src/components/ui/tooltip.tsx";
import { PlatformProvider } from "./src/hooks/usePlatform.tsx";
import { ServiceProvider } from "./src/hooks/useServices.tsx";
import { ZCodeIntlProvider } from "./src/i18n/IntlProvider.tsx";
import { TabStoreProvider } from "./src/store/TabStoreProvider.tsx";
import { StoreProvider } from "./src/store/StoreProvider.tsx";

const [os, layout] = location.pathname.slice(1).split("/");
const services = {
  broadcastService: { onMessage: () => ({ dispose() {} }), send: async () => {} },
  settingService: { get: async () => ({}) },
  systemService: {
    info: async () => ({ homedir: "/fixture", platform: os }),
    listIntegratedTerminalShells: async () => [],
  },
};
const commands = [];
const platform = {
  executeDesktopCommand: async (command) => {
    commands.push(command);
    document.querySelector("output").textContent = JSON.stringify(commands);
  },
  getDesktopWindowChromeState: async () => ({ isMaximized: false }),
};

createRoot(document.getElementById("root")).render(
  <ZCodeIntlProvider initialLocale="zh-CN">
    <PlatformProvider platform={platform}><ServiceProvider services={services}>
      <StoreProvider broadcastService={services.broadcastService}><TabStoreProvider><TooltipProvider>
        <SettingsPage layout={layout} isDesktop={os !== "web"} isMacDesktop={os === "darwin"}
          isWindowsDesktop={os === "win32"} initialNavigationPosition={{ section: "general" }} />
      </TooltipProvider></TabStoreProvider></StoreProvider>
    </ServiceProvider></PlatformProvider>
  </ZCodeIntlProvider>,
);
`;

test("设置页只在 Windows/Linux 显示一组可点击的自绘窗口按钮", { timeout: 60_000 }, async (t) => {
  const loaded = await loadChromium();
  if (!loaded) {
    t.skip("未找到独立 Chromium，可设置 ZCODE_TEST_CHROMIUM_PATH 后重跑");
    return;
  }
  const [{ build }, { compile }, { Scanner }] = await Promise.all([
    import("esbuild"),
    import("@tailwindcss/node"),
    import("@tailwindcss/oxide"),
  ]);
  const src = join(uiRoot, "src");
  const [bundle, cssCompiler] = await Promise.all([
    build({
      absWorkingDir: uiRoot,
      stdin: { contents: fixture, loader: "tsx", resolveDir: uiRoot },
      bundle: true,
      write: false,
      format: "esm",
      jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"', "import.meta.env": '{"PROD":true}' },
      loader: { ".svg": "dataurl", ".png": "dataurl", ".mp3": "dataurl", ".wav": "dataurl" },
    }),
    readFile(join(src, "styles.css"), "utf8").then((css) =>
      compile(css, { base: src, onDependency: () => undefined }),
    ),
  ]);
  const css = cssCompiler.build(
    new Scanner({
      sources: [{ base: src, pattern: "**/*.{ts,tsx}", negated: false }],
    }).scan(),
  );
  const browser = await loaded.chromium.launch({
    executablePath: loaded.executablePath,
    headless: true,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 680, height: 540 } });
    page.setDefaultTimeout(5_000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("http://127.0.0.1/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><html><body><output hidden>[]</output><div id="root" style="height:100dvh"></div></body></html>',
      }),
    );
    for (const [os, layout, hasControls] of [
      ["win32", "embedded", true],
      ["linux", "embedded", true],
      ["darwin", "embedded", false],
      ["web", "embedded", false],
      ["win32", "standalone", true],
    ] as const) {
      await t.test(`${os} / ${layout}`, async () => {
        errors.length = 0;
        await page.goto(`http://127.0.0.1/${os}/${layout}`);
        await page.addStyleTag({ content: css });
        await page.addScriptTag({
          type: "module",
          content: bundle.outputFiles[0].text,
        });
        const settings = page.getByTestId("settings-page");
        await settings.waitFor().catch((error) => {
          throw new Error(`设置页未挂载：${errors.join("；")}`, { cause: error });
        });
        const controls = settings.getByTestId("desktop-window-controls");
        assert.equal(await controls.count(), hasControls ? 1 : 0);
        if (hasControls) {
          const close = controls.getByTestId("window-control-close");
          const bounds = await close.boundingBox();
          assert.ok(bounds && bounds.y < 48 && bounds.x + bounds.width > 650);
          const scrollTop = await settings.locator("main").evaluate((main) => {
            main.scrollTop = main.scrollHeight;
            return main.scrollTop;
          });
          assert.ok(scrollTop > 0);
          assert.deepEqual(await close.boundingBox(), bounds);
          await controls.getByTestId("window-control-minimize").click();
          await controls.getByTestId("window-control-maximize").click();
          await close.click();
          assert.deepEqual(JSON.parse((await page.locator("output").textContent()) ?? "null"), [
            "minimizeWindow",
            "toggleMaximizeWindow",
            "closeWindow",
          ]);
        }
        assert.deepEqual(errors, []);
      });
    }
  } finally {
    await browser.close();
  }
});
