import assert from "node:assert/strict";
import test from "node:test";
import type { WorkspaceSidePaneState } from "../src/lib/workspaceSidePane.js";
import {
  BROWSER_PREVIEW_SIDE_PANE_TAB_ID,
  getVisibleSidePaneTabs,
  pruneBrowserPreviewSidePane,
  upsertBrowserPreviewSidePane,
} from "../src/lib/workspaceSidePane.js";

// 「正在操作浏览器」tab：桌面浏览器是机器全局事实，单例只读预览壳。
// 出现/消失由预览状态派生（有可看标签才在），归属不绑定单个会话，
// 可见性按 workspace + 远端会话收窄，避免多个远端串台。

const EXISTING: WorkspaceSidePaneState = {
  tabs: [
    {
      id: "code-viewer:/repo/README.md",
      type: "code-viewer",
      source: { type: "file", path: "/repo/README.md" },
    },
  ],
  activeTabId: "code-viewer:/repo/README.md",
};

test("upsert：空状态建单例 tab 但不激活（只出现不展开）", () => {
  const next = upsertBrowserPreviewSidePane(null, {
    workspaceKey: "/repo",
    remoteSessionId: "r1",
  });
  assert.equal(next?.tabs.length, 1);
  assert.equal(next?.tabs[0]?.id, BROWSER_PREVIEW_SIDE_PANE_TAB_ID);
  assert.equal(next?.tabs[0]?.type, "browser-preview");
  assert.equal(next?.activeTabId, "");
});

test("upsert：已有面板时追加且不改激活；重复状态刷新幂等", () => {
  const once = upsertBrowserPreviewSidePane(EXISTING, { workspaceKey: "/repo" });
  assert.equal(once?.tabs.length, 2);
  assert.equal(once?.activeTabId, "code-viewer:/repo/README.md");

  // 状态刷新会反复触发 upsert：已存在时原样返回，不覆盖归属也不重复追加。
  const twice = upsertBrowserPreviewSidePane(once, { workspaceKey: "/other" });
  assert.equal(twice, once);
});

test("upsert：首次出现带 activate 时落到激活位（入口自动浮现）", () => {
  // 远控网页侧栏从未展开时整条标签栏不渲染，首次写入必须同时激活才能被看到。
  const fresh = upsertBrowserPreviewSidePane(null, {
    workspaceKey: "/repo",
    remoteSessionId: "r1",
    activate: true,
  });
  assert.equal(fresh?.activeTabId, BROWSER_PREVIEW_SIDE_PANE_TAB_ID);

  const appended = upsertBrowserPreviewSidePane(EXISTING, {
    workspaceKey: "/repo",
    activate: true,
  });
  assert.equal(appended?.tabs.length, 2);
  assert.equal(appended?.activeTabId, BROWSER_PREVIEW_SIDE_PANE_TAB_ID);
});

test("upsert：已存在时即便要求激活也原样返回（不打扰用户当前视图）", () => {
  const present = upsertBrowserPreviewSidePane(EXISTING, { workspaceKey: "/repo" });
  const viewingOtherTab: WorkspaceSidePaneState = {
    ...present!,
    activeTabId: "code-viewer:/repo/README.md",
  };
  const again = upsertBrowserPreviewSidePane(viewingOtherTab, {
    workspaceKey: "/repo",
    activate: true,
  });
  assert.equal(again, viewingOtherTab);
  assert.equal(again?.activeTabId, "code-viewer:/repo/README.md");
});

test("prune：标签清空删壳，其他 tab 与激活位保留", () => {
  const withPreview = upsertBrowserPreviewSidePane(EXISTING, { workspaceKey: "/repo" });
  const pruned = pruneBrowserPreviewSidePane(withPreview);
  assert.deepEqual(
    pruned?.tabs.map((tab) => tab.id),
    ["code-viewer:/repo/README.md"],
  );
  assert.equal(pruned?.activeTabId, "code-viewer:/repo/README.md");
});

test("prune：删掉激活中的预览 tab 时回退到最后保留 tab", () => {
  const state: WorkspaceSidePaneState = {
    tabs: [
      { id: BROWSER_PREVIEW_SIDE_PANE_TAB_ID, type: "browser-preview", workspaceKey: "/repo" },
      {
        id: "code-viewer:/repo/README.md",
        type: "code-viewer",
        source: { type: "file", path: "/repo/README.md" },
      },
    ],
    activeTabId: BROWSER_PREVIEW_SIDE_PANE_TAB_ID,
  };
  const pruned = pruneBrowserPreviewSidePane(state);
  assert.deepEqual(
    pruned?.tabs.map((tab) => tab.id),
    ["code-viewer:/repo/README.md"],
  );
  assert.equal(pruned?.activeTabId, "code-viewer:/repo/README.md");
});

test("prune：没有预览 tab 时原样返回", () => {
  assert.equal(pruneBrowserPreviewSidePane(EXISTING), EXISTING);
});

test("prune：只剩预览 tab 时清空整个面板", () => {
  const only = upsertBrowserPreviewSidePane(null, { workspaceKey: "/repo" });
  assert.equal(pruneBrowserPreviewSidePane(only), null);
});

test("可见性：同一 workspace + 同一远端会话的所有对话都可见", () => {
  const withPreview = upsertBrowserPreviewSidePane(null, {
    workspaceKey: "/repo",
    remoteSessionId: "r1",
  });
  const tabs = withPreview?.tabs ?? [];
  for (const ownerTaskId of ["task-a", "task-b"]) {
    const matching = getVisibleSidePaneTabs(tabs, {
      workspaceKey: "/repo",
      ownerTaskId,
      remoteSessionId: "r1",
    });
    assert.deepEqual(
      matching.map((tab) => tab.id),
      [BROWSER_PREVIEW_SIDE_PANE_TAB_ID],
    );
  }
});

test("可见性：远端会话不同则隔离，本地作用域看不到远端预览", () => {
  const withPreview = upsertBrowserPreviewSidePane(null, {
    workspaceKey: "/repo",
    remoteSessionId: "r1",
  });
  const tabs = withPreview?.tabs ?? [];
  const otherRemote = getVisibleSidePaneTabs(tabs, {
    workspaceKey: "/repo",
    ownerTaskId: "task-a",
    remoteSessionId: "r2",
  });
  assert.deepEqual(
    otherRemote.map((tab) => tab.id),
    [],
  );

  const local = getVisibleSidePaneTabs(tabs, {
    workspaceKey: "/repo",
    ownerTaskId: "task-a",
    remoteSessionId: null,
  });
  assert.deepEqual(
    local.map((tab) => tab.id),
    [],
  );
});

test("可见性：workspace 不同则不可见", () => {
  const withPreview = upsertBrowserPreviewSidePane(null, {
    workspaceKey: "/repo",
    remoteSessionId: "r1",
  });
  const tabs = withPreview?.tabs ?? [];
  const other = getVisibleSidePaneTabs(tabs, {
    workspaceKey: "/other-repo",
    ownerTaskId: "task-a",
    remoteSessionId: "r1",
  });
  assert.deepEqual(
    other.map((tab) => tab.id),
    [],
  );
});
