import { uiMemoryDiagnosticsRegistry } from "@/lib/memoryDiagnostics.js";

const openState = new Map<string, boolean>();
const listeners = new Map<string, Set<() => void>>();

uiMemoryDiagnosticsRegistry.register("toolLayout", () => ({ openState: openState.size }));

export function readToolLayoutOpen(key: string): boolean | undefined {
  return openState.get(key);
}

export function setToolLayoutOpen(key: string, open: boolean): void {
  if (openState.get(key) === open) return;
  openState.set(key, open);
  listeners.get(key)?.forEach((listener) => listener());
}

export function subscribeToolLayoutOpen(key: string, listener: () => void): () => void {
  let subscribers = listeners.get(key);
  if (!subscribers) {
    subscribers = new Set();
    listeners.set(key, subscribers);
  }
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
    if (subscribers.size === 0) listeners.delete(key);
  };
}
