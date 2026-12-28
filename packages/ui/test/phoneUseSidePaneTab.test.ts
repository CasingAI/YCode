import assert from "node:assert/strict";
import test from "node:test";
import type { WorkspaceSidePaneState } from "../src/lib/workspaceSidePane.js";
import {
  getVisibleSidePaneTabs,
  prunePhoneUseSidePane,
  upsertPhoneUseSidePane,
} from "../src/lib/workspaceSidePane.js";

// 「正在操作手机」tab 的纯函数行为：只追加不激活（用户点了才算展开）、
// 重复归属幂等、归属变化时自动清理并回退激活 tab。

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

test("upsert：空状态建 tab 但不激活（只出现不展开）", () => {
  const next = upsertPhoneUseSidePane(null, {
    sessionId: "s1",
    workspaceKey: "/repo",
  });
  assert.equal(next?.tabs.length, 1);
  assert.equal(next?.tabs[0]?.type, "phone-use");
  assert.equal(next?.activeTabId, "");
});

test("upsert：已有面板时追加且不改激活 tab；重复归属幂等", () => {
  const once = upsertPhoneUseSidePane(EXISTING, {
    sessionId: "s1",
    workspaceKey: "/repo",
  });
  assert.equal(once?.tabs.length, 2);
  assert.equal(once?.activeTabId, "code-viewer:/repo/README.md");

  const twice = upsertPhoneUseSidePane(once, {
    sessionId: "s1",
    workspaceKey: "/repo",
  });
  assert.equal(twice, once);
});

test("prune：归属清空时删光 phone tab，其他 tab 与激活位保留", () => {
  const withPhone = upsertPhoneUseSidePane(EXISTING, {
    sessionId: "s1",
    workspaceKey: "/repo",
  });
  const pruned = prunePhoneUseSidePane(withPhone, null);
  assert.deepEqual(
    pruned?.tabs.map((tab) => tab.id),
    ["code-viewer:/repo/README.md"],
  );
  assert.equal(pruned?.activeTabId, "code-viewer:/repo/README.md");
});

test("prune：删掉激活中的 phone tab 时回退到最后保留 tab", () => {
  const state: WorkspaceSidePaneState = {
    tabs: [
      { id: "phone-use:s1", type: "phone-use", sessionId: "s1", ownerTaskId: "s1" },
      {
        id: "code-viewer:/repo/README.md",
        type: "code-viewer",
        source: { type: "file", path: "/repo/README.md" },
      },
    ],
    activeTabId: "phone-use:s1",
  };
  const pruned = prunePhoneUseSidePane(state, "s2");
  assert.deepEqual(
    pruned?.tabs.map((tab) => tab.id),
    ["code-viewer:/repo/README.md"],
  );
  assert.equal(pruned?.activeTabId, "code-viewer:/repo/README.md");
});

test("prune：归属命中的 tab 原样保留（引用不变）", () => {
  const withPhone = upsertPhoneUseSidePane(EXISTING, {
    sessionId: "s1",
    workspaceKey: "/repo",
  });
  assert.equal(prunePhoneUseSidePane(withPhone, "s1"), withPhone);
});

test("可见性：phone tab 只在归属会话是当前作用域时可见", () => {
  const withPhone = upsertPhoneUseSidePane(null, {
    sessionId: "s1",
    workspaceKey: "/repo",
  });
  const tabs = withPhone?.tabs ?? [];
  assert.deepEqual(
    tabs.map((tab) => tab.id),
    ["phone-use:s1"],
  );
  const matching = getVisibleSidePaneTabs(tabs, {
    workspaceKey: "/repo",
    ownerTaskId: "s1",
    remoteSessionId: null,
  });
  assert.deepEqual(
    matching.map((tab) => tab.id),
    ["phone-use:s1"],
  );
  const otherSession = getVisibleSidePaneTabs(tabs, {
    workspaceKey: "/repo",
    ownerTaskId: "s2",
    remoteSessionId: null,
  });
  assert.deepEqual(otherSession.map((tab) => tab.id), []);
});
