import { useSyncExternalStore } from "react";

/**
 * 页面/窗口是否可见：切到后台标签、最小化窗口或被系统遮挡时
 * `document.visibilityState` 变为 `hidden`。
 */
function subscribe(onStoreChange: () => void): () => void {
  if (typeof document === "undefined") return () => undefined;
  document.addEventListener("visibilitychange", onStoreChange);
  return () => document.removeEventListener("visibilitychange", onStoreChange);
}

function getSnapshot(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

function getServerSnapshot(): boolean {
  return true;
}

export function useDocumentVisible(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
