// 助手回复朗读的界面验收：在测试自己的 Chromium 中挂载真实操作行组件，
// 用可控的音频上下文验证按钮位置、朗读/停止、分段续播与切换回复时的停播。
// 不连接、不操作正在运行的 YCode；没有独立 Chromium 时显式跳过。
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadChromium, uiRoot } from "./helpers/chromiumFixture.js";

function sourcePath(relativePath: string): string {
  return JSON.stringify(join(uiRoot, relativePath).replace(/\\/g, "/"));
}

const LONG_REPLY = "第二段回复很长。".repeat(16);

function fixtureSource(): string {
  return `
import { createRoot } from "react-dom/client";
import { ConversationAssistantTextActions } from ${sourcePath("src/v4/ConversationRowView.tsx")};
import { ZCodeIntlProvider } from ${sourcePath("src/i18n/IntlProvider.tsx")};
import { TooltipProvider } from ${sourcePath("src/components/ui/tooltip.tsx")};

const audio = { contexts: 0, sources: [] };
globalThis.__readAloudAudio = audio;

class FakeBufferSource {
  constructor() {
    this.buffer = null;
    this.onended = null;
    this.started = false;
    this.stopped = false;
    this.disconnected = false;
  }
  connect() {}
  disconnect() { this.disconnected = true; }
  start() {
    this.started = true;
    audio.sources.push(this);
  }
  stop() { this.stopped = true; }
}

class FakeAudioContext {
  constructor() {
    audio.contexts += 1;
    this.state = "running";
    this.destination = {};
  }
  createBuffer(channels, length, sampleRate) {
    const data = new Float32Array(length);
    return {
      numberOfChannels: channels,
      length,
      sampleRate,
      getChannelData: () => data,
    };
  }
  createBufferSource() { return new FakeBufferSource(); }
  resume() { return Promise.resolve(); }
}

globalThis.AudioContext = FakeAudioContext;
globalThis.webkitAudioContext = FakeAudioContext;

function Fixture() {
  return (
    <ZCodeIntlProvider initialLocale="zh-CN">
      <TooltipProvider>
        <div data-testid="row-1">
          <ConversationAssistantTextActions
            rowId={11}
            text={"第一条回复。\\n\\n\`\`\`js\\nconsole.log(1)\\n\`\`\`"}
            createdAt={1700000000000}
          />
        </div>
        <div data-testid="row-2">
          <ConversationAssistantTextActions rowId={22} text={${JSON.stringify(LONG_REPLY)}} createdAt={1700000000000} />
        </div>
        <div data-testid="row-empty">
          <ConversationAssistantTextActions
            rowId={33}
            text={"\\\`\\\`\\\`js\\nonly code here\\n\\\`\\\`\\\`"}
            createdAt={1700000000000}
          />
        </div>
      </TooltipProvider>
    </ZCodeIntlProvider>
  );
}

createRoot(document.getElementById("root")).render(<Fixture />);
`;
}

test("回复操作行的朗读按钮可播放、停止与切换，空文本给出提示", { timeout: 120_000 }, async (t) => {
  const chromiumFixture = await loadChromium();
  if (!chromiumFixture) {
    t.skip("未找到独立 Chromium；可设置 ZCODE_TEST_CHROMIUM_PATH 后重跑朗读按钮测试");
    return;
  }
  const { chromium, executablePath } = chromiumFixture;
  const { build } = await import("esbuild");
  const directory = await mkdtemp(join(tmpdir(), "ycode-assistant-read-aloud-"));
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
      loader: {
        ".css": "empty",
        ".svg": "dataurl",
        ".png": "dataurl",
        ".jpg": "dataurl",
        ".webp": "dataurl",
        ".mp3": "dataurl",
        ".wav": "dataurl",
      },
      define: { "process.env.NODE_ENV": '"production"', "import.meta.env": '{"PROD":true}' },
      plugins: [
        {
          name: "read-aloud-asset-url-stub",
          setup(builder) {
            builder.onResolve({ filter: /\?(?:worker&url|url|raw)$/ }, () => ({
              path: "asset-url-stub",
              namespace: "asset-url-stub",
            }));
            builder.onLoad({ filter: /.*/, namespace: "asset-url-stub" }, () => ({
              contents: "export default '';",
              loader: "js",
            }));
          },
        },
      ],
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

      const read1 = page.getByTestId("v4-read-aloud-11");
      const read2 = page.getByTestId("v4-read-aloud-22");
      const readEmpty = page.getByTestId("v4-read-aloud-33");
      await read1.waitFor({ timeout: 5_000 });
      await read2.waitFor();
      await readEmpty.waitFor();

      // 朗读按钮紧跟在复制按钮之后。
      const nextAfterCopy = await page
        .getByTestId("v4-copy-11")
        .evaluate((element) => element.nextElementSibling?.getAttribute("data-testid"));
      assert.equal(nextAfterCopy, "v4-read-aloud-11");

      // 第一次播放：开始后处于播放中，播放结束自动回到空闲。
      await read1.click();
      await page.waitForFunction(() => globalThis.__readAloudAudio.sources.length === 1, {
        timeout: 5_000,
      });
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="v4-read-aloud-11"]')
            ?.getAttribute("aria-pressed") === "true",
        { timeout: 5_000 },
      );
      assert.equal(await read1.getAttribute("aria-label"), "停止朗读");
      assert.equal(await page.evaluate(() => globalThis.__readAloudAudio.contexts), 1);
      await page.evaluate(() => globalThis.__readAloudAudio.sources[0].onended());
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="v4-read-aloud-11"]')
            ?.getAttribute("aria-pressed") === "false",
        { timeout: 5_000 },
      );
      assert.equal(await read1.getAttribute("aria-label"), "朗读");

      // 长回复按段续播：第一段结束后自动开始第二段，再结束后回到空闲。
      await read2.click();
      await page.waitForFunction(() => globalThis.__readAloudAudio.sources.length === 2, {
        timeout: 5_000,
      });
      await page.evaluate(() => globalThis.__readAloudAudio.sources[1].onended());
      await page.waitForFunction(() => globalThis.__readAloudAudio.sources.length === 3, {
        timeout: 5_000,
      });
      assert.equal(await read2.getAttribute("aria-pressed"), "true");
      await page.evaluate(() => globalThis.__readAloudAudio.sources[2].onended());
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="v4-read-aloud-22"]')
            ?.getAttribute("aria-pressed") === "false",
        { timeout: 5_000 },
      );

      // 播放中点击同一按钮停止当前音源。
      await read2.click();
      await page.waitForFunction(() => globalThis.__readAloudAudio.sources.length === 4, {
        timeout: 5_000,
      });
      await read2.click();
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="v4-read-aloud-22"]')
            ?.getAttribute("aria-pressed") === "false",
        { timeout: 5_000 },
      );
      assert.equal(await page.evaluate(() => globalThis.__readAloudAudio.sources[3].stopped), true);

      // 点击另一条回复的朗读按钮会停掉上一条并开始新的。
      await read1.click();
      await page.waitForFunction(() => globalThis.__readAloudAudio.sources.length === 5, {
        timeout: 5_000,
      });
      await read2.click();
      await page.waitForFunction(() => globalThis.__readAloudAudio.sources.length === 6, {
        timeout: 5_000,
      });
      assert.equal(await page.evaluate(() => globalThis.__readAloudAudio.sources[4].stopped), true);
      assert.equal(await read1.getAttribute("aria-pressed"), "false");
      assert.equal(await read2.getAttribute("aria-pressed"), "true");
      await read2.click();
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="v4-read-aloud-22"]')
            ?.getAttribute("aria-pressed") === "false",
        { timeout: 5_000 },
      );

      // 只有代码块的回复没有可朗读文字，给出提示且不产生音源。
      const sourceCount = await page.evaluate(() => globalThis.__readAloudAudio.sources.length);
      await readEmpty.click();
      await page.getByText("这条回复没有可朗读的文字").waitFor({ timeout: 5_000 });
      assert.equal(
        await page.evaluate(() => globalThis.__readAloudAudio.sources.length),
        sourceCount,
      );
      assert.equal(await readEmpty.getAttribute("aria-pressed"), "false");
      assert.deepEqual(errors, []);
    } finally {
      await instance.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
