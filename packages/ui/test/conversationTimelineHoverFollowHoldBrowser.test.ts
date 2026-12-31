import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { loadChromium, resolveSource, uiRoot } from "./helpers/chromiumFixture.js";

// 隔离的真实浏览器交互回归：只启动本测试自己的 Chromium 与临时 profile，
// 不连接、不下载、不操作正在运行的 YCode。
//
// docs/specs/conversation-timeline-pointer-hover-follow-hold.md：
// 挂载真实 ConversationTimeline（自管跟随吸底的唯一 owner），复现「流式输出时
// 悬停失败状态词」场景：
//   1. 流式期间指针悬停消息层 → 自动贴底让位：scrollTop 冻结，悬停行不被顶走，
//      失败详情气泡能挂载并持续 ≥600ms（修复前 ~120ms 行即滑走、气泡永不挂载）；
//   2. 指针移出消息层 → 一次性补底，之后流式继续照常吸底（自动贴底未被破坏）。

const sourcePath = (name: string) => JSON.stringify(join(uiRoot, "src", name).replace(/\\/g, "/"));

function fixtureSource(): string {
  return `
import { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { ConversationTimeline } from ${sourcePath("v4/ConversationTimeline.tsx")};
import { ZCodeIntlProvider } from ${sourcePath("i18n/IntlProvider.tsx")};
import { TooltipProvider } from ${sourcePath("components/ui/tooltip.tsx")};
import { PlatformProvider } from ${sourcePath("hooks/usePlatform.tsx")};
import { ServiceProvider } from ${sourcePath("hooks/useServices.tsx")};
import { DEFAULT_CODE_PREVIEW_SETTINGS } from ${sourcePath("lib/codePreviewSettings.ts")};

const TURN_ID = "turn-1";
const STREAM_TICK_MS = 120;

function headerRow(state) {
  return {
    kind: "turnHeader",
    rowId: 1,
    turnId: TURN_ID,
    origin: "userInput",
    executionKind: "agent",
    state,
    startedAt: Date.now() - 5_000,
    endedAt: state === "running" ? undefined : Date.now() - 4_000,
    createdAt: Date.now() - 6_000,
    createdAtSeq: 1,
  };
}

const USER_ROW = {
  kind: "userInput",
  rowId: 2,
  turnId: TURN_ID,
  createdAt: 2,
  createdAtSeq: 2,
  text: "先出方案再动手",
  origin: "realUser",
};

// 失败的沙盒卡：折叠行带「执行失败」状态词（有详情 ⇒ 可弹失败气泡）。
const FAILED_SANDBOX_ROW = {
  kind: "toolCall",
  rowId: 3,
  turnId: TURN_ID,
  createdAt: 3,
  createdAtSeq: 3,
  toolCallId: "call-3",
  toolName: "JSVM",
  status: "error",
  inputText: '{"description":"计算弹道修正量","code":"return compute();"}',
  input: { description: "计算弹道修正量", code: "return compute();" },
  error: {
    code: "tool_execution_failed",
    message: "沙盒执行失败：ReferenceError: compute is not defined\\n    at sandbox:1:1",
  },
};

function buildRows(streamed) {
  return [
    headerRow("running"),
    USER_ROW,
    FAILED_SANDBOX_ROW,
    {
      kind: "assistantText",
      rowId: 4,
      turnId: TURN_ID,
      createdAt: 4,
      createdAtSeq: 4,
      state: "streaming",
      // 流式正文逐段增长：悬停行下方的内容持续变高，配合自动贴底形成
      // 「内容从指针下滑走」的压力（与真实流式输出同构）。
      text: Array.from(
        { length: streamed + 2 },
        (_, index) => "流式正文第 " + index + " 段：持续输出中的回答内容，用来撑起时间线的实时增长。",
      ).join("\\n\\n"),
    },
  ];
}

const CONTEXT = {
  sessionId: "sess-hover-follow-hold",
  logEpoch: "epoch-1",
  workspacePath: "/workspace",
  theme: "zai-light",
  codePreviewSettings: DEFAULT_CODE_PREVIEW_SETTINGS,
};

// 行渲染链会读平台与服务；隔离 fixture 只提供不会触达原生能力的空实现。
const PLATFORM = {
  onSettingsChanged: () => () => {},
  syncAppSettings: () => {},
};
const SERVICES = {
  broadcastService: { send: async () => ({}) },
  settingService: { get: async () => ({}), update: async () => ({}) },
  zcodeAgentService: { syncAppRuntimePreferences: async () => ({}) },
  fileService: { readMediaPreview: async () => ({ dataBase64: "", mimeType: "image/png" }) },
};

function Fixture() {
  const [streamed, setStreamed] = useState(0);
  const [streaming, setStreaming] = useState(false);
  useEffect(() => {
    if (!streaming) return undefined;
    const timer = window.setInterval(() => {
      setStreamed((current) => current + 1);
    }, STREAM_TICK_MS);
    return () => window.clearInterval(timer);
  }, [streaming]);
  const rows = useMemo(() => buildRows(streamed), [streamed]);
  return (
    <ZCodeIntlProvider initialLocale="zh-CN">
      <TooltipProvider>
        <ServiceProvider services={SERVICES}>
          <PlatformProvider platform={PLATFORM}>
            <div style={{ width: 800, margin: "0 auto" }}>
              <button data-testid="stream-toggle" onClick={() => setStreaming(true)}>
                start
              </button>
              <div style={{ height: 560 }} className="flex flex-col">
                <ConversationTimeline
                  rows={rows}
                  totalCount={rows.length}
                  sessionKey="sess-hover-follow-hold"
                  rowContext={CONTEXT}
                />
              </div>
              <div
                data-testid="hover-release-strip"
                style={{ height: 96, padding: 24, border: "1px solid #888" }}
              >
                释放区（消息层外）
              </div>
            </div>
          </PlatformProvider>
        </ServiceProvider>
      </TooltipProvider>
    </ZCodeIntlProvider>
  );
}

createRoot(document.getElementById("root")).render(<Fixture />);
`;
}

test(
  "流式输出时悬停消息层让位：失败气泡可挂载且行不被顶走，指针离开后补底",
  { timeout: 120_000 },
  async (t) => {
    // 只使用测试自己的 Chromium；找不到就显式跳过，不连接运行中的应用。
    const loaded = await loadChromium();
    if (!loaded) {
      t.skip("未找到独立 Chromium；可设置 ZCODE_TEST_CHROMIUM_PATH 后重跑悬停让位测试");
      return;
    }
    const { chromium, executablePath } = loaded;
    const [{ build }, { compile }] = await Promise.all([
      import("esbuild"),
      import("@tailwindcss/node"),
    ]);
    const directory = await mkdtemp(join(tmpdir(), "ycode-hover-hold-browser-"));
    const errors: string[] = [];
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
        nodePaths: [join(uiRoot, "node_modules"), join(uiRoot, "..", "..", "node_modules")],
        define: { "process.env.NODE_ENV": '"production"' },
        loader: {
          ".css": "empty",
          ".png": "dataurl",
          ".svg": "dataurl",
          ".webp": "dataurl",
          ".gif": "dataurl",
          ".woff": "dataurl",
          ".woff2": "dataurl",
          ".ttf": "dataurl",
          ".mp3": "dataurl",
          ".wav": "dataurl",
          ".ogg": "dataurl",
          ".m4a": "dataurl",
          ".mp4": "dataurl",
          ".webm": "dataurl",
        },
        plugins: [
          {
            name: "ui-source",
            setup(builder) {
              // Vite 风格的资源导入（含 ?worker&url 这类组合后缀）在 esbuild 里没有
              // 默认导出：隔离 fixture 用空串替身，测试不加载这些运行时资源。
              builder.onResolve({ filter: /\?[^?]*$/ }, () => ({
                path: "asset-url-stub",
                namespace: "asset-url-stub",
              }));
              builder.onLoad({ filter: /.*/, namespace: "asset-url-stub" }, () => ({
                contents: "export default '';",
                loader: "js",
              }));
              builder.onResolve({ filter: /^@\// }, async (args) => {
                const path = await resolveSource(resolve(uiRoot, "src", args.path.slice(2)));
                return path ? { path } : undefined;
              });
              builder.onResolve({ filter: /\.js$/ }, async (args) => {
                if (!args.path.startsWith(".")) return undefined;
                const path = await resolveSource(resolve(args.resolveDir, args.path));
                return path ? { path } : undefined;
              });
            },
          },
        ],
      });
      const context = await chromium.launchPersistentContext(join(directory, "profile"), {
        executablePath,
        headless: true,
        viewport: { width: 1000, height: 900 },
      });
      try {
        const page = await context.newPage();
        page.on("pageerror", (error) => errors.push(error.stack ?? error.message));
        await page.setContent(
          '<!doctype html><html><head><script>globalThis.__name = value => value;</script></head><body><div id="root"></div></body></html>',
        );
        await page.addScriptTag({ path: bundle });

        // 先编译真实 Tailwind 类再开始交互：悬停、贴底断言都依赖真实盒模型。
        const classes = await page.evaluate(() => [
          ...new Set(
            [...document.querySelectorAll("[class]")].flatMap((element) => [...element.classList]),
          ),
        ]);
        const sourceCss = await readFile(join(uiRoot, "src", "styles.css"), "utf8");
        const compiler = await compile(sourceCss, {
          base: join(uiRoot, "src"),
          onDependency: () => undefined,
        });
        await page.addStyleTag({ content: compiler.build(classes) });
        await page.addStyleTag({
          content:
            "html,body{margin:0;background:var(--color-background);color:var(--color-foreground)}",
        });

        const scrollState = () =>
          page.evaluate(() => {
            const element = document.querySelector('[data-testid="v4-timeline"]');
            if (!element) return null;
            return {
              scrollTop: element.scrollTop,
              scrollHeight: element.scrollHeight,
              clientHeight: element.clientHeight,
            };
          });
        const isAtBottom = () =>
          page.evaluate(() => {
            const element = document.querySelector('[data-testid="v4-timeline"]');
            if (!element) return false;
            return Math.abs(element.scrollTop - (element.scrollHeight - element.clientHeight)) <= 2;
          });
        // 交互期事件探针：指针边界事件、滚动写入与气泡挂载/卸载都按序记录，
        // 断言失败时随错误一并抛出，便于区分「行滑走」与「气泡自身未打开」。
        await page.evaluate(() => {
          const log = [];
          window.__hoverLog = log;
          const describe = (value) => {
            if (!(value instanceof Element)) return String(value);
            const marker =
              value.getAttribute("data-testid") ??
              value.getAttribute("role") ??
              (typeof value.className === "string" ? value.className.slice(0, 36) : "");
            return `${value.tagName}:${marker}:${(value.textContent ?? "").trim().slice(0, 24)}`;
          };
          for (const type of ["pointerover", "pointermove", "pointerleave", "pointerenter"]) {
            document.addEventListener(
              type,
              (event) => {
                log.push(
                  `${performance.now() | 0} ${type} ${event.pointerType} → ${describe(event.target)}`,
                );
              },
              true,
            );
          }
          const container = document.querySelector('[data-testid="v4-timeline"]');
          container?.addEventListener("scroll", () => {
            log.push(`${performance.now() | 0} scroll → ${container.scrollTop}`);
          });
          const observer = new MutationObserver((mutations) => {
            for (const mutation of mutations) {
              for (const node of mutation.addedNodes) {
                if (
                  node.nodeType === 1 &&
                  (node.matches?.('[role="tooltip"], [data-radix-popper-content-wrapper]') ||
                    node.querySelector?.('[role="tooltip"]'))
                ) {
                  log.push(`${performance.now() | 0} tooltip-mounted`);
                }
              }
              for (const node of mutation.removedNodes) {
                if (
                  node.nodeType === 1 &&
                  (node.matches?.("[data-radix-popper-content-wrapper]") ||
                    node.querySelector?.('[role="tooltip"]'))
                ) {
                  log.push(`${performance.now() | 0} tooltip-removed`);
                }
              }
            }
          });
          observer.observe(document.body, { childList: true, subtree: true });
        });

        const statusWord = page.getByText("执行失败", { exact: true });
        // 运行中的过程组默认折叠：先像真实用户一样展开「沙盒 1 次」，让失败行可见。
        // 展开点击发生在流式开始前，折叠锚点窗口（650ms）在悬停前就已过期，
        // 不与本测试的让位语义纠缠。
        const processTrigger = page.locator('[data-testid^="tool-summary-trigger-process:"]');
        await processTrigger.waitFor({ state: "visible" });
        await processTrigger.click();
        await processTrigger
          .and(page.locator('[aria-expanded="true"]'))
          .waitFor({ state: "visible" });
        // 等折叠锚点窗口（650ms 基础，上限 3s）过期：锚点补偿与让位是两套机制，
        // 不等它过期会让「行不动」断言被锚点补偿托住，测试空转。
        await page.waitForTimeout(900);
        await statusWord.waitFor({ state: "visible" }).catch(async (error: unknown) => {
          const body = await page.evaluate(() => document.body.innerText.slice(0, 1500));
          const layerHtml = await page.evaluate(() => {
            const layer = document.querySelector('[data-v4-timeline-message-layer="true"]');
            return layer ? layer.innerHTML.slice(0, 800) : "（消息层不存在）";
          });
          throw new Error(
            `失败状态词未渲染: ${(error as Error).message}\npage errors: ${errors.join(" | ")}\nbody: ${body}\nmessage layer: ${layerHtml}`,
          );
        });
        assert.equal(await statusWord.count(), 1, "失败状态词只有一处");
        const tooltip = page.locator('[role="tooltip"]');
        assert.equal(await tooltip.count(), 0, "悬停前失败气泡未挂载");

        // === 悬停让位：先悬停挂载气泡，再开流施加贴底压力 ===
        // 指针先停在失败状态词上（此时内容不足一屏、无竞态），气泡挂载后再开流。
        // 让位标记以指针位置为准，与「先流式后悬停」走同一道门。
        await statusWord.hover();
        await tooltip
          .waitFor({ state: "visible", timeout: 3_000 })
          .catch(async (error: unknown) => {
            const log = await page.evaluate(() => window.__hoverLog?.slice(-80) ?? []);
            const scrollNow = await scrollState();
            throw new Error(
              `失败气泡未挂载: ${(error as Error).message}\nscroll: ${JSON.stringify(scrollNow)}\n事件序列:\n${log.join("\n")}`,
            );
          });
        const tooltipText = (await tooltip.textContent()) ?? "";
        assert.match(tooltipText, /compute is not defined/, "失败气泡展示错误详情");
        const frozenScroll = await scrollState();
        const before = await statusWord.boundingBox();
        assert.ok(frozenScroll && before);

        // 开流后悬停行下方持续增高并越过一屏：修复前自动贴底会把行顶走、气泡关闭；
        // 修复后让位期间不写 scrollTop，行不动、气泡保持挂载。
        // 用键盘而不是鼠标点击开流：鼠标点击会把指针挪离状态词，气泡会被合法关闭。
        await page.getByTestId("stream-toggle").focus();
        await page.keyboard.press("Space");
        await page.waitForFunction(
          () => {
            const element = document.querySelector('[data-testid="v4-timeline"]');
            return Boolean(element && element.scrollHeight - element.clientHeight > 60);
          },
          undefined,
          { timeout: 8_000 },
        );
        for (const waitMs of [200, 700]) {
          await page.waitForTimeout(waitMs);
          try {
            const scrollNow = await scrollState();
            const wordNow = await statusWord.boundingBox();
            assert.ok(scrollNow && wordNow);
            assert.equal(
              scrollNow.scrollTop,
              frozenScroll.scrollTop,
              "悬停期间自动贴底让位，不写 scrollTop",
            );
            assert.ok(
              Math.abs(wordNow.y - before.y) <= 2,
              `悬停行不被贴底顶走（y 偏移 ${wordNow.y - before.y}）`,
            );
            assert.equal(await tooltip.count(), 1, "失败气泡在持续流式下保持挂载");
          } catch (error) {
            const log = await page.evaluate(() => window.__hoverLog?.slice(-60) ?? []);
            throw new Error(`${(error as Error).message}\n事件序列:\n${log.join("\n")}`);
          }
        }

        // === 指针移出消息层：一次性补底，之后照常跟随 ===
        const strip = page.getByTestId("hover-release-strip");
        const stripBox = await strip.boundingBox();
        assert.ok(stripBox);
        await page.mouse.move(stripBox.x + stripBox.width / 2, stripBox.y + stripBox.height / 2);
        await page.waitForFunction(
          () => {
            const element = document.querySelector('[data-testid="v4-timeline"]');
            if (!element) return false;
            return Math.abs(element.scrollTop - (element.scrollHeight - element.clientHeight)) <= 2;
          },
          undefined,
          { timeout: 3_000 },
        );
        assert.equal(await tooltip.count(), 0, "指针离开后失败气泡随悬停结束关闭");
        await page.waitForTimeout(400);
        assert.equal(await isAtBottom(), true, "指针在消息层外时流式继续照常吸底");

        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
