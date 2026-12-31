import assert from "node:assert/strict";
import test from "node:test";
import type { BrowserPreviewTabInfo } from "@zcode/shared";
import {
  resolveAlivePinnedTabId,
  resolveWatchedTab,
} from "../src/browser-preview/browserPreviewView.js";

const TABS: BrowserPreviewTabInfo[] = [
  { tabId: "tab-a", title: "文档", url: "https://a.example/", active: false },
  { tabId: "tab-b", title: "搜索", url: "https://b.example/", active: true },
  { tabId: "tab-c", title: "", url: "https://c.example/", active: false },
];

test("观看目标：钉住优先且必须存活", () => {
  assert.equal(resolveWatchedTab(TABS, "tab-c", null)?.tabId, "tab-c");
  assert.equal(resolveWatchedTab(TABS, "tab-dead", "tab-a")?.tabId, "tab-a", "死钉住回退跟随");
});

test("观看目标：跟随最近被操作 → 激活 → 第一个", () => {
  assert.equal(resolveWatchedTab(TABS, null, "tab-a")?.tabId, "tab-a");
  assert.equal(resolveWatchedTab(TABS, null, "tab-dead")?.tabId, "tab-b", "死指针回退激活");
  assert.equal(resolveWatchedTab(TABS, null, null)?.tabId, "tab-b", "无跟随取激活");
  const noActive = TABS.map((tab) => ({ ...tab, active: false }));
  assert.equal(resolveWatchedTab(noActive, null, null)?.tabId, "tab-a", "无激活取第一个");
  assert.equal(resolveWatchedTab([], null, null), null);
});

test("钉住解除：标签被关闭后回 null，存活保持", () => {
  assert.equal(resolveAlivePinnedTabId("tab-b", TABS), "tab-b");
  assert.equal(resolveAlivePinnedTabId("tab-dead", TABS), null);
  assert.equal(resolveAlivePinnedTabId(null, TABS), null);
});
