import { MD_PATH, TS_PATH, TXT_PATH } from "./constants.mjs";

const label = "在资源管理器中显示";
const errorMessage = "无法在系统文件管理器中打开";

export async function runFileManagerScenario({ page, check, mount, snapshot, pathInfo }) {
  await page.evaluate(() => window.__filesE2E.setLocale("zh-CN"));
  const openMenu = async (viewId) => {
    await page.locator(`[data-editor-view-id="${viewId}"]`).click({ button: "right" });
    await page.getByRole("menu").waitFor({ state: "visible" });
  };
  const showInExplorer = () => page.getByRole("menuitem", { name: label, exact: true });

  await mount("reveal");
  const before = await snapshot();
  const activeViewId = (await pathInfo(MD_PATH)).viewId;
  const targetViewId = (await pathInfo(TS_PATH)).viewId;
  check(
    "系统定位：右键目标不是活动标签",
    before.groups[0].activeViewId === activeViewId && activeViewId !== targetViewId,
    before.groups,
  );
  await openMenu(targetViewId);
  await showInExplorer().click({ timeout: 5000 });
  const after = await snapshot();
  check(
    "系统定位：只发送一次目标文件的完整路径",
    JSON.stringify(after.fileManagerCalls) ===
      JSON.stringify([{ editorId: "explorer", path: TS_PATH, options: { pathKind: "file" } }]),
    after.fileManagerCalls,
  );
  check(
    "系统定位：不更改标签、文件树选择或保存文件",
    after.groups[0].activeViewId === activeViewId &&
      after.focusedGroupId === before.focusedGroupId &&
      after.explorerWorkspaceKey === before.explorerWorkspaceKey &&
      after.revealPath === before.revealPath &&
      after.saveCalls.length === 0,
    after.groups,
  );

  for (const path of [TXT_PATH, "/workspace/demo/README.md"]) {
    await openMenu((await pathInfo(path)).viewId);
    await showInExplorer().click({ timeout: 5000 });
  }
  const toasts = await page.evaluate(() => window.__filesE2E.toasts);
  check(
    "系统定位：平台返回失败或拒绝时均提示",
    toasts.length === 2 && toasts.every((message) => message === errorMessage),
    toasts,
  );

  const untitled = before.buffers.find((buffer) => !buffer.path);
  await openMenu(before.views.find((view) => view.bufferId === untitled.id).viewId);
  check("系统定位：未命名标签不显示菜单项", (await showInExplorer().count()) === 0);
  await page.keyboard.press("Escape");

  await mount("reveal-web");
  await openMenu((await pathInfo(TS_PATH)).viewId);
  check(
    "系统定位：Web 不显示菜单项，也不调用平台",
    (await showInExplorer().count()) === 0 && (await snapshot()).fileManagerCalls.length === 0,
  );
  await page.keyboard.press("Escape");
}
