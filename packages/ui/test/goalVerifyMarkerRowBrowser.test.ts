import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { loadChromium, resolveSource, uiRoot } from "./helpers/chromiumFixture.js";

// docs/specs/goal-verification-background-tasks.md 的界面验收：
// goalVerify 行按真实终态选择文案，失败行显示收敛后的原因，中断不展示错误详情，
// 窄屏不横向溢出。只启动测试自己的 Chromium 与临时 profile，不连接正在运行的 YCode。

const KNOWN_FAILURE_DETAIL =
  "Completion verifier request failed: The completion verifier did not return a valid result with a reason.";
const UNKNOWN_FAILURE_DETAIL =
  "Completion verifier request failed: 401 invalid api key sk-live-secret at internal.host.local";

const sourcePath = (name: string) => JSON.stringify(join(uiRoot, "src", name).replace(/\\/g, "/"));

function fixtureSource(): string {
  return `
import { createRoot } from "react-dom/client";
import { ConversationRowView } from ${sourcePath("v4/ConversationRowView.tsx")};
import { ZCodeIntlProvider } from ${sourcePath("i18n/IntlProvider.tsx")};
import { TooltipProvider } from ${sourcePath("components/ui/tooltip.tsx")};
import { DEFAULT_CODE_PREVIEW_SETTINGS } from ${sourcePath("lib/codePreviewSettings.ts")};

const KNOWN_FAILURE_DETAIL = ${JSON.stringify(KNOWN_FAILURE_DETAIL)};
const UNKNOWN_FAILURE_DETAIL = ${JSON.stringify(UNKNOWN_FAILURE_DETAIL)};

const context = {
  workspacePath: "/workspace",
  theme: "system",
  codePreviewSettings: DEFAULT_CODE_PREVIEW_SETTINGS,
};

function markerRow(rowId, marker) {
  return {
    kind: "timelineMarker",
    rowId,
    turnId: "turn-goal-verify",
    entityId: "marker-" + rowId,
    createdAt: 1,
    createdAtSeq: rowId,
    lane: "turnTailBoundary",
    marker,
  };
}

const ROWS = [
  // 1: 有效未通过且会继续
  markerRow(1, {
    type: "goalVerify",
    iteration: 4,
    outcome: "notSatisfied",
    hasNextAction: true,
    detail: "缺少构建结果",
  }),
  // 2: 有效未通过但没有下一步
  markerRow(2, {
    type: "goalVerify",
    iteration: 4,
    outcome: "notSatisfied",
    hasNextAction: false,
    detail: "缺少构建结果",
  }),
  // 3: 旧主机帧缺少续跑字段
  markerRow(3, {
    type: "goalVerify",
    iteration: 4,
    outcome: "notSatisfied",
    detail: "缺少构建结果",
  }),
  // 4: 已知校验故障
  markerRow(4, {
    type: "goalVerify",
    iteration: 4,
    outcome: "failed",
    detail: KNOWN_FAILURE_DETAIL,
  }),
  // 5: 未知供应商异常
  markerRow(5, {
    type: "goalVerify",
    iteration: 5,
    outcome: "failed",
    detail: UNKNOWN_FAILURE_DETAIL,
  }),
  // 6: 用户中断
  markerRow(6, {
    type: "goalVerify",
    iteration: 5,
    outcome: "failed",
    detail: "cancelled",
  }),
  // 7: 通过
  markerRow(7, {
    type: "goalVerify",
    iteration: 6,
    outcome: "pass",
    detail: "构建通过",
  }),
];

function Fixture() {
  return (
    <ZCodeIntlProvider initialLocale="zh-CN">
      <TooltipProvider>
        <main className="mx-auto w-full max-w-3xl p-4">
          {ROWS.map((row) => (
            <ConversationRowView key={row.rowId} row={row} context={context} />
          ))}
        </main>
      </TooltipProvider>
    </ZCodeIntlProvider>
  );
}

createRoot(document.getElementById("root")).render(<Fixture />);
`;
}

test(
  "goalVerify 行区分续跑、故障与中断，失败原因可见且不泄漏原始异常",
  { timeout: 120_000 },
  async (t) => {
    const chromiumFixture = await loadChromium();
    if (!chromiumFixture) {
      t.skip("未找到独立 Chromium；可设置 ZCODE_TEST_CHROMIUM_PATH 后重跑目标校验行界面测试");
      return;
    }
    const { chromium, executablePath } = chromiumFixture;
    const { build } = await import("esbuild");
    const directory = await mkdtemp(join(tmpdir(), "ycode-goal-verify-row-"));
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
          ".svg": "dataurl",
          ".png": "dataurl",
          ".jpg": "dataurl",
          ".webp": "dataurl",
          ".woff": "dataurl",
          ".woff2": "dataurl",
          ".ttf": "dataurl",
          ".mp3": "dataurl",
          ".wav": "dataurl",
        },
        plugins: [
          {
            name: "ui-source",
            setup(builder) {
              builder.onResolve({ filter: /\?(?:url|raw)$/ }, () => ({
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
        page.on("pageerror", (error: Error) => errors.push(error.message));
        await page.setContent(
          '<!doctype html><html><head><script>globalThis.__name = value => value;</script></head><body><div id="root"></div></body></html>',
        );
        await page.addScriptTag({ path: bundle });

        const rowText = async (rowId: number) =>
          page.locator(`[data-row-id="${rowId}"]`).evaluate((element) => element.textContent ?? "");

        await page.locator('[data-row-id="7"]').waitFor({ state: "visible", timeout: 15_000 });

        await t.test("有效未通过按续跑事实显示三种文案", async () => {
          assert.match(await rowText(1), /第 4 次迭代 · 目标未完成，任务继续/);
          assert.match(await rowText(2), /第 4 次迭代 · 目标未完成，未自动继续/);
          assert.match(await rowText(3), /第 4 次迭代 · 目标未完成$/);
          for (const rowId of [1, 2, 3]) {
            const text = await rowText(rowId);
            assert.equal(text.includes("缺少构建结果"), false, "未通过结论不展示原始理由");
            assert.equal(
              await page.locator(`[data-row-id="${rowId}"]`).getAttribute("data-status"),
              "notSatisfied",
            );
          }
        });

        await t.test("已知校验故障显示失败状态与本地化原因", async () => {
          const row = page.locator('[data-row-id="4"]');
          assert.equal(await row.getAttribute("data-status"), "failed");
          const text = (await row.evaluate((element) => element.textContent ?? "")).replace(
            /\s+/g,
            " ",
          );
          assert.match(text, /第 4 次迭代 · 目标校验失败，已停止自动续跑/);
          assert.match(text, /校验模型未返回带理由的有效结果/);
          assert.equal(text.includes("Completion verifier request failed"), false);
        });

        await t.test("未知供应商异常收敛为通用说明，页面不出现原始错误", async () => {
          const text = await rowText(5);
          assert.match(text, /目标校验失败，已停止自动续跑/);
          assert.match(text, /校验请求未能完成/);
          assert.equal(text.includes("401"), false);
          assert.equal(text.includes("sk-live-secret"), false);
          assert.equal(text.includes("internal.host.local"), false);
        });

        await t.test("用户中断显示中断文案，不展示错误详情", async () => {
          const text = await rowText(6);
          assert.match(text, /第 5 次迭代 · 目标校验已中断/);
          assert.equal(text.includes("cancelled"), false);
        });

        await t.test("校验通过显示完成文案，不展示理由", async () => {
          const text = await rowText(7);
          assert.match(text, /第 6 次迭代 · 目标已完成，任务结束/);
          assert.equal(text.includes("构建通过"), false);
        });

        await t.test("窄屏下失败原因换行且不横向溢出", async () => {
          await page.setViewportSize({ width: 341, height: 900 });
          const row = page.locator('[data-row-id="5"]');
          await row.waitFor({ state: "visible", timeout: 5_000 });
          const overflow = await row.evaluate((element) => ({
            clientWidth: element.clientWidth,
            scrollWidth: element.scrollWidth,
          }));
          assert.ok(
            overflow.scrollWidth <= overflow.clientWidth + 1,
            `失败行不得横向溢出：${JSON.stringify(overflow)}`,
          );
          const text = (await row.evaluate((element) => element.textContent ?? "")).replace(
            /\s+/g,
            " ",
          );
          assert.match(text, /第 5 次迭代 · 目标校验失败，已停止自动续跑/);
          assert.match(text, /校验请求未能完成/);
        });

        assert.deepEqual(errors, [], "页面渲染不应产生运行时错误");
      } finally {
        await context.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
