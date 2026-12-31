import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ZCodeIntlProvider } from "../src/i18n/IntlProvider.js";
import { WorkspaceShellPrimaryTabBar } from "../src/app-shell/WorkspaceShellPrimaryTabBar.js";

/**
 * 左栏底栏主视图选中态回归。
 *
 * Zai 深色主题里 bg-card-selected 与外壳底色同为 #2b2b2b，选中格会完全失去底色；
 * 选中态必须使用 bg-selected 这个半透明选中层，并加粗文字。
 */
function renderTabBar(activeView: "tasks" | "files" | "settings"): string {
  return renderToStaticMarkup(
    createElement(
      ZCodeIntlProvider,
      { initialLocale: "zh-CN" },
      createElement(WorkspaceShellPrimaryTabBar, {
        activeView,
        onShowTasks: () => undefined,
        onShowFiles: () => undefined,
        onShowSettings: () => undefined,
        moreMenu: createElement("button", { type: "button" }, "更多"),
      }),
    ),
  );
}

test("当前主视图用 bg-selected 底色与加粗文字强调", () => {
  const markup = renderTabBar("tasks");
  const selected = markup.match(/<button[^>]*aria-current="page"[^>]*>/)?.[0] ?? "";

  assert.match(selected, /\bbg-selected\b/);
  assert.match(selected, /\bfont-medium\b/);
  assert.match(selected, /\btext-foreground\b/);
  assert.doesNotMatch(markup, /bg-card-selected/);
});

test("未选中的主视图不带选中底色", () => {
  const markup = renderTabBar("tasks");
  const files =
    markup.match(/<button[^>]*data-testid="workspace-shell-primary-tab-files"[^>]*>/)?.[0] ?? "";

  assert.ok(files.length > 0);
  assert.doesNotMatch(files, /\bbg-selected\b/);
  assert.match(files, /\btext-foreground-subtle\b/);
});
