import type { BrowserPreviewTabInfo } from "@zcode/shared";

/**
 * Web 端浏览器预览的观看目标投影（宿主跟随规则的镜像，spec：只读地址栏/自动回跟随）。
 *
 * 钉住优先（须存活）→ 最近被 AI 操作的存活标签 → 激活标签 → 第一个标签；
 * 没有可看标签返回 null。宿主是事实所有者并已保证"最近被操作"指向存活标签，
 * 这里按同一规则镜像，用于地址栏显示与钉住解除判定。
 */
export function resolveWatchedTab(
  tabs: readonly BrowserPreviewTabInfo[],
  pinnedTabId: string | null,
  lastOperatedTabId: string | null,
): BrowserPreviewTabInfo | null {
  if (tabs.length === 0) return null;
  const byId = (tabId: string | null): BrowserPreviewTabInfo | undefined =>
    tabId === null ? undefined : tabs.find((tab) => tab.tabId === tabId);
  return (
    byId(pinnedTabId) ??
    byId(lastOperatedTabId) ??
    tabs.find((tab) => tab.active) ??
    tabs[0] ??
    null
  );
}

/** 钉住的标签被关闭后自动回跟随：不在存活列表里即解除钉住（返回 null）。 */
export function resolveAlivePinnedTabId(
  pinnedTabId: string | null,
  tabs: readonly BrowserPreviewTabInfo[],
): string | null {
  if (pinnedTabId === null) return null;
  return tabs.some((tab) => tab.tabId === pinnedTabId) ? pinnedTabId : null;
}
