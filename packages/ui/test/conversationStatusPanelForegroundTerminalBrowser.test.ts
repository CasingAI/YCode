import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { loadChromium, resolveSource, uiRoot } from "./helpers/chromiumFixture.js";

// 隔离的真实浏览器回归：只启动本测试自己的 Chromium 与临时 profile，
// 不连接、不下载、不操作正在运行的 YCode。
//
// 覆盖 docs/specs/conversation-status-panel-terminals.md 的前台终端行交互：
//   1. 终端分区里的前台 Bash 行题名优先取 description，而不是 command / 工具名；
//   2. 手动收起运行中的过程组后，激活前台行会展开实际过程组与工具卡并定位到该行；
//   3. 重复激活只展开、不切换成收起，用户仍可手动收起；
//   4. 点击后台行只走后台回调，前台行没有停止按钮；
//   5. 宽屏 / 窄屏、键盘 Enter、触摸（环境支持时）都能激活。
//
// fixture 直接挂载真实 ConversationStatusPanel 与 ConversationTimeline，
// 点击通过生产 scrollToQueryActionRef 入口展开和定位，不复制折叠与滚动算法。

const FOREGROUND_ROW_ID = 3;
const FOREGROUND_CALL_ID = "call-3";
const FOREGROUND_DESCRIPTION = "构建前端应用";
const FOREGROUND_COMMAND = "pnpm --filter @zcode/web build";
const BACKGROUND_WORK_ID = "bg-preview";
const BACKGROUND_TITLE = "后台预览服务";
const TURN_ID = "turn-foreground";

const sourcePath = (name: string) => JSON.stringify(join(uiRoot, "src", name).replace(/\\/g, "/"));

function fixtureSource(): string {
  return `
import { useCallback, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ConversationTimeline } from ${sourcePath("v4/ConversationTimeline.tsx")};
import { ConversationStatusPanel } from ${sourcePath("v4/ConversationStatusPanel.tsx")};
import { ZCodeIntlProvider } from ${sourcePath("i18n/IntlProvider.tsx")};
import { TooltipProvider } from ${sourcePath("components/ui/tooltip.tsx")};
import { PlatformProvider } from ${sourcePath("hooks/usePlatform.tsx")};
import { ServiceProvider } from ${sourcePath("hooks/useServices.tsx")};
import { DEFAULT_CODE_PREVIEW_SETTINGS } from ${sourcePath("lib/codePreviewSettings.ts")};

const TURN_ID = ${JSON.stringify(TURN_ID)};
const FOREGROUND_ROW_ID = ${FOREGROUND_ROW_ID};
const FOREGROUND_CALL_ID = ${JSON.stringify(FOREGROUND_CALL_ID)};
const FOREGROUND_DESCRIPTION = ${JSON.stringify(FOREGROUND_DESCRIPTION)};
const FOREGROUND_COMMAND = ${JSON.stringify(FOREGROUND_COMMAND)};
const BACKGROUND_WORK_ID = ${JSON.stringify(BACKGROUND_WORK_ID)};
const BACKGROUND_TITLE = ${JSON.stringify(BACKGROUND_TITLE)};
const STARTED_AT = Date.now() - 65_000;

const CONTEXT = {
  sessionId: "sess-foreground-browser",
  logEpoch: "epoch-foreground",
  workspacePath: "/workspace",
  theme: "zai-light",
  codePreviewSettings: DEFAULT_CODE_PREVIEW_SETTINGS,
};

// 激活事件与 reveal 结果写回页面；断言只读 DOM 与这些事件，不在测试里解析源码。
window.__foregroundCalls = [];
window.__backgroundCalls = [];
window.__backgroundCancelCalls = [];
window.__revealResults = [];
window.__scrolledRowIds = [];

function headerRow() {
  return {
    kind: "turnHeader",
    rowId: 1,
    turnId: TURN_ID,
    origin: "userInput",
    executionKind: "agent",
    state: "running",
    startedAt: STARTED_AT,
    createdAt: 1,
    createdAtSeq: 1,
  };
}

const USER_ROW = {
  kind: "userInput",
  rowId: 2,
  turnId: TURN_ID,
  createdAt: 2,
  createdAtSeq: 2,
  text: "构建一下前端",
  origin: "realUser",
};

function foregroundBashRow() {
  const input = { description: FOREGROUND_DESCRIPTION, command: FOREGROUND_COMMAND };
  return {
    kind: "toolCall",
    rowId: FOREGROUND_ROW_ID,
    turnId: TURN_ID,
    createdAt: STARTED_AT,
    createdAtSeq: FOREGROUND_ROW_ID,
    toolCallId: FOREGROUND_CALL_ID,
    toolName: "Bash",
    status: "running",
    startedAt: STARTED_AT,
    inputText: JSON.stringify(input),
    input,
  };
}

function buildRows(scenario) {
  return [headerRow(), USER_ROW, foregroundBashRow()];
}

const BACKGROUND_WORKS = [
  {
    workId: BACKGROUND_WORK_ID,
    kind: "bash",
    title: BACKGROUND_TITLE,
    status: "running",
    startedAt: STARTED_AT - 10_000,
    cancellable: true,
  },
];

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
  const [scenario, setScenario] = useState("foreground");
  const rows = useMemo(() => buildRows(scenario), [scenario]);
  const scrollToRowRef = useRef(null);

  const handleOpenForeground = useCallback(
    (work) => {
      window.__foregroundCalls.push(work.workId);
      const row = rows.find((candidate) => candidate.rowId === work.anchorRowId);
      if (!row || !scrollToRowRef.current) return;
      scrollToRowRef.current({ rowId: row.rowId, turnId: row.turnId, revealTool: true });
      window.__revealResults.push(true);
      window.__scrolledRowIds.push(row.rowId);
    },
    [rows],
  );

  const handleOpenBackground = useCallback((work) => {
    window.__backgroundCalls.push(work.workId);
  }, []);
  const handleCancelBackground = useCallback((workId) => {
    window.__backgroundCancelCalls.push(workId);
  }, []);

  return (
    <ZCodeIntlProvider initialLocale="zh-CN">
      <TooltipProvider>
        <ServiceProvider services={SERVICES}>
          <PlatformProvider platform={PLATFORM}>
            <div style={{ display: "flex", flexDirection: "column", height: "900px" }}>
              <div style={{ position: "relative", flex: "0 0 auto", height: "260px" }}>
                <ConversationStatusPanel
                  workspacePath={CONTEXT.workspacePath}
                  conversationRows={rows}
                  backgroundWorks={scenario === "mixed" ? BACKGROUND_WORKS : []}
                  summaryPanelVariantOverride="panel"
                  layoutMode="inline"
                  parentSessionId={CONTEXT.sessionId}
                  onOpenForegroundBash={handleOpenForeground}
                  onOpenBackgroundBash={handleOpenBackground}
                  onCancelBackgroundWork={handleCancelBackground}
                />
              </div>
              <div
                id="chat-scroll"
                style={{ flex: "1 1 auto", minHeight: "0", overflow: "auto", padding: "16px" }}
              >
                <button
                  type="button"
                  data-testid="scenario-foreground"
                  onClick={() => setScenario("foreground")}
                >
                  foreground
                </button>
                <button
                  type="button"
                  data-testid="scenario-mixed"
                  onClick={() => setScenario("mixed")}
                >
                  mixed
                </button>
                <div style={{ height: "500px", display: "flex" }}>
                  <ConversationTimeline
                    rows={rows}
                    totalCount={rows.length}
                    sessionKey={CONTEXT.sessionId}
                    rowContext={CONTEXT}
                    sessionPhase="running"
                    scrollToQueryActionRef={scrollToRowRef}
                  />
                </div>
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
  "独立浏览器验证前台终端行题名、点击展开定位与后台/前台回调隔离",
  { timeout: 180_000 },
  async (t) => {
    // 只使用测试自己的 Chromium；找不到就显式跳过，不连接运行中的应用。
    const loaded = await loadChromium();
    if (!loaded) {
      t.skip("未找到独立 Chromium；可设置 ZCODE_TEST_CHROMIUM_PATH 后重跑前台终端行交互测试");
      return;
    }
    const { chromium, executablePath } = loaded;
    const [{ build }, { compile }] = await Promise.all([
      import("esbuild"),
      import("@tailwindcss/node"),
    ]);
    const directory = await mkdtemp(join(tmpdir(), "ycode-foreground-terminal-browser-"));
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
              // Vite 风格的资源导入（含 pdf.js worker 的 `?worker&url` 组合后缀）在
              // esbuild 里没有默认导出：隔离 fixture 用空串替身，测试不加载这些
              // 运行时资源。过滤器必须匹配整个查询串，只认 `?url`/`?raw` 会漏掉组合后缀。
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
        // 触摸只在本测试自己的临时浏览器里打开；触摸用例在支持时才执行。
        hasTouch: true,
        viewport: { width: 1000, height: 900 },
      });
      try {
        const page = await context.newPage();
        page.on("pageerror", (error) => errors.push(error.stack ?? error.message));
        await page.setContent(
          '<!doctype html><html><head><script>globalThis.__name = value => value;</script></head><body><div id="root"></div></body></html>',
        );
        await page.addScriptTag({ path: bundle });

        const panel = page.getByTestId("chat-summary-panel");
        await panel.waitFor({ state: "visible" }).catch(async (error: unknown) => {
          const body = await page.evaluate(() => document.body.innerText.slice(0, 1200));
          throw new Error(
            `状态面板未渲染: ${(error as Error).message}\npage errors: ${errors.join(" | ")}\nbody: ${body}`,
          );
        });

        // 编译真实 Tailwind 类，让面板与聊天行的盒模型接近应用内表现。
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

        const terminalTrigger = panel.locator('[data-status-section-trigger="terminal"]');
        const foregroundItem = panel.locator(
          `[data-testid="v4-background-work-item-${FOREGROUND_CALL_ID}"]`,
        );
        const processTrigger = page.locator('[data-testid^="tool-summary-trigger-process:"]');
        const toolTrigger = page.locator(
          `[data-testid="tool-summary-trigger-${FOREGROUND_CALL_ID}"]`,
        );
        const row = page.locator(`[data-row-id="${FOREGROUND_ROW_ID}"]`);

        const textOf = (locator: ReturnType<typeof page.locator>) =>
          locator.evaluate((element) => element.textContent ?? "");

        const ensureTerminalOpen = async () => {
          await terminalTrigger.waitFor({ state: "visible" });
          if ((await terminalTrigger.getAttribute("aria-expanded")) !== "true") {
            await terminalTrigger.click();
            await terminalTrigger
              .and(page.locator('[aria-expanded="true"]'))
              .waitFor({ state: "visible" });
          }
          await foregroundItem.waitFor({ state: "visible" });
        };

        const ensureProcessVisible = async () => {
          // 运行中的轮默认展开工作历史；若实现改变默认值则手动展开，
          // 本用例只关心过程组与工具卡的交互，不把历史折叠默认态当断言。
          const historyTrigger = page.locator('[data-testid^="chat-assistant-history-trigger-"]');
          if (
            (await historyTrigger.count()) > 0 &&
            (await historyTrigger.first().getAttribute("data-history-open")) === "false"
          ) {
            await historyTrigger.first().click();
          }
          await processTrigger.waitFor({ state: "visible", timeout: 10_000 });
        };

        const expandActivationTarget = async () => {
          // 前台行按规范渲染可点击入口；入口可能是整行按钮、透明覆盖按钮或 role=button。
          // 优先取行内可聚焦控件，取不到时退回行本身（行自身若是 button/role=button）。
          const nested = foregroundItem
            .locator('button, [role="button"], a[href], [tabindex="0"]')
            .first();
          if ((await nested.count()) > 0) return nested;
          return foregroundItem;
        };

        const waitForRevealed = async () => {
          await page.waitForFunction(
            ({ toolId, rowId }: { toolId: string; rowId: number }) => {
              const process = document.querySelector(
                '[data-testid^="tool-summary-trigger-process:"]',
              );
              const tool = document.querySelector(
                '[data-testid="tool-summary-trigger-' + toolId + '"]',
              );
              const rowElement = document.querySelector('[data-row-id="' + rowId + '"]');
              return (
                process?.getAttribute("aria-expanded") === "true" &&
                tool?.getAttribute("aria-expanded") === "true" &&
                rowElement !== null
              );
            },
            { toolId: FOREGROUND_CALL_ID, rowId: FOREGROUND_ROW_ID },
            { timeout: 10_000 },
          );
        };

        const collapseProcess = async () => {
          await ensureProcessVisible();
          if ((await processTrigger.getAttribute("aria-expanded")) === "true") {
            await processTrigger.click();
            await processTrigger
              .and(page.locator('[aria-expanded="false"]'))
              .waitFor({ state: "visible" });
          }
          // 折叠内容有 300ms 卸载延迟；等工具摘要真正离开 DOM 再进入下一步。
          await page.waitForFunction(
            (toolId) =>
              document.querySelectorAll('[data-testid="tool-summary-trigger-' + toolId + '"]')
                .length === 0,
            FOREGROUND_CALL_ID,
            { timeout: 10_000 },
          );
        };

        const readEvents = () =>
          page.evaluate(() => {
            const scope = globalThis as any;
            return {
              foreground: [...scope.__foregroundCalls],
              background: [...scope.__backgroundCalls],
              backgroundCancel: [...scope.__backgroundCancelCalls],
              revealResults: [...scope.__revealResults],
              scrolledRowIds: [...scope.__scrolledRowIds],
            };
          });

        const resetEvents = () =>
          page.evaluate(() => {
            const scope = globalThis as any;
            scope.__foregroundCalls = [];
            scope.__backgroundCalls = [];
            scope.__backgroundCancelCalls = [];
            scope.__revealResults = [];
            scope.__scrolledRowIds = [];
          });

        // === 场景 1：前台行题名取 description，不是 command / 工具名 ===
        await ensureTerminalOpen();
        const foregroundText = await textOf(foregroundItem);
        assert.match(foregroundText, new RegExp(FOREGROUND_DESCRIPTION));
        assert.equal(foregroundText.includes("pnpm"), false, "前台行题名不得是 command");
        assert.equal(foregroundText.includes("Bash"), false, "前台行题名不得是工具名");
        assert.equal(await foregroundItem.getAttribute("data-background-task-kind"), "bash");
        assert.equal(await foregroundItem.getAttribute("data-work-status"), "running");
        assert.match(await textOf(panel.locator('[data-status-section="terminal"]')), /1 个运行中/);

        // 前台行没有停止按钮，也不提供后台输出侧栏入口。
        assert.equal(
          await foregroundItem.locator('[data-testid^="v4-background-work-cancel"]').count(),
          0,
          "前台行不得有停止按钮",
        );
        assert.equal(foregroundText.includes("停止"), false, "前台行不得出现停止文案");
        assert.equal(
          await foregroundItem.locator('[data-testid="background-bash-open"]').count(),
          0,
          "前台行不得打开后台输出侧栏",
        );

        // === 场景 2：手动收起运行中的过程组后，激活前台行展开两层并定位 ===
        await resetEvents();
        await ensureProcessVisible();
        assert.equal(
          await processTrigger.getAttribute("aria-expanded"),
          "true",
          "运行中的过程组默认展开",
        );
        await collapseProcess();
        await expandActivationTarget().then((target) => target.click());

        await waitForRevealed();
        await page.waitForFunction(
          (rowId) => ((globalThis as any).__scrolledRowIds ?? []).includes(rowId),
          FOREGROUND_ROW_ID,
          { timeout: 10_000 },
        );
        assert.match(
          await textOf(row),
          new RegExp(FOREGROUND_COMMAND.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
        );
        assert.equal(await row.isVisible(), true, "定位后工具行应可见");
        const rowBox = await row.boundingBox();
        assert.ok(rowBox, "定位后工具行应有布局盒");
        assert.ok(rowBox.y >= -1 && rowBox.y < 900, `定位后工具行应落在视口内，实际 y=${rowBox.y}`);

        const afterFirstReveal = await readEvents();
        assert.deepEqual(afterFirstReveal.foreground, [FOREGROUND_CALL_ID]);
        assert.deepEqual(afterFirstReveal.background, []);
        assert.deepEqual(afterFirstReveal.revealResults, [true]);
        assert.ok(afterFirstReveal.scrolledRowIds.includes(FOREGROUND_ROW_ID));

        // 重复激活只展开、不收起。
        await expandActivationTarget().then((target) => target.click());
        await waitForRevealed();
        const afterSecondReveal = await readEvents();
        assert.deepEqual(afterSecondReveal.foreground, [FOREGROUND_CALL_ID, FOREGROUND_CALL_ID]);
        assert.deepEqual(afterSecondReveal.revealResults, [true, true]);
        assert.equal(await processTrigger.getAttribute("aria-expanded"), "true");
        assert.equal(await toolTrigger.getAttribute("aria-expanded"), "true");
        assert.equal(await row.count(), 1, "重复激活后工具行仍挂载");

        // 用户仍可手动收起过程组。
        await collapseProcess();
        assert.equal(await processTrigger.getAttribute("aria-expanded"), "false");
        assert.equal(await toolTrigger.count(), 0, "收起过程组后工具卡不挂载");

        // 重新展开后，用户仍可单独收起工具卡。
        await expandActivationTarget().then((target) => target.click());
        await waitForRevealed();
        await toolTrigger.click();
        await toolTrigger
          .and(page.locator('[aria-expanded="false"]'))
          .waitFor({ state: "visible" });
        assert.equal(await toolTrigger.getAttribute("aria-expanded"), "false");

        // === 场景 3：宽屏键盘 Enter 激活 ===
        await collapseProcess();
        const keyboardTarget = await expandActivationTarget();
        await keyboardTarget.focus();
        await page.keyboard.press("Enter");
        await waitForRevealed();

        // === 场景 4：后台 + 前台并存，回调不串台 ===
        await page.getByTestId("scenario-mixed").click();
        await ensureTerminalOpen();
        const backgroundItem = panel.locator(
          `[data-testid="v4-background-work-item-${BACKGROUND_WORK_ID}"]`,
        );
        await backgroundItem.waitFor({ state: "visible" });
        assert.match(await textOf(backgroundItem), new RegExp(BACKGROUND_TITLE));
        assert.equal(
          await backgroundItem
            .locator(`[data-testid="v4-background-work-cancel-${BACKGROUND_WORK_ID}"]`)
            .count(),
          1,
          "后台行保留停止按钮",
        );
        assert.equal(
          await backgroundItem.locator('[data-testid="background-bash-open"]').count(),
          1,
          "后台行保留输出打开入口",
        );
        assert.equal(
          await foregroundItem.locator('[data-testid^="v4-background-work-cancel"]').count(),
          0,
          "混排时前台行仍无停止按钮",
        );
        // 先收起过程组，确保随后点击前台行确实需要展开两层，而不是沿用旧展开态。
        await collapseProcess();

        await resetEvents();
        await backgroundItem.locator('[data-testid="background-bash-open"]').click();
        const afterBackgroundClick = await readEvents();
        assert.deepEqual(afterBackgroundClick.background, [BACKGROUND_WORK_ID]);
        assert.deepEqual(afterBackgroundClick.foreground, [], "点击后台行不得走前台回调");

        await expandActivationTarget().then((target) => target.click());
        await waitForRevealed();
        const afterMixedForegroundClick = await readEvents();
        assert.deepEqual(afterMixedForegroundClick.foreground, [FOREGROUND_CALL_ID]);
        assert.deepEqual(
          afterMixedForegroundClick.background,
          [BACKGROUND_WORK_ID],
          "前台点击不得重复触发后台回调",
        );

        // === 场景 5：窄屏鼠标/触摸激活 ===
        await page.setViewportSize({ width: 375, height: 900 });
        await ensureTerminalOpen();
        await collapseProcess();
        const narrowTarget = await expandActivationTarget();
        await narrowTarget.click();
        await waitForRevealed();
        await page.waitForFunction(
          (rowId) => ((globalThis as any).__scrolledRowIds ?? []).includes(rowId),
          FOREGROUND_ROW_ID,
          { timeout: 10_000 },
        );
        const narrowRowBox = await row.boundingBox();
        assert.ok(narrowRowBox, "窄屏定位后工具行应有布局盒");
        assert.ok(
          narrowRowBox.y >= -1 && narrowRowBox.y < 900,
          `窄屏定位后工具行应落在视口内，实际 y=${narrowRowBox.y}`,
        );

        // 触摸仅在浏览器确实提供触摸输入时覆盖；当前临时上下文已开启 hasTouch。
        const hasTouch = await page.evaluate(
          () => typeof window.ontouchstart !== "undefined" && navigator.maxTouchPoints > 0,
        );
        if (hasTouch) {
          await collapseProcess();
          const touchTarget = await expandActivationTarget();
          await touchTarget.scrollIntoViewIfNeeded();
          const box = await touchTarget.boundingBox();
          assert.ok(box, "触摸激活入口应有布局盒");
          await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
          await waitForRevealed();
        }

        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
