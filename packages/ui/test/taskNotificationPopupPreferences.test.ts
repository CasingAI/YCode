import assert from "node:assert/strict";
import test from "node:test";

// taskNotificationPreferences 直接读写全局 localStorage；Node 下没有，
// 这里挂一个内存实现（用完恢复，避免污染其他测试文件）。
class MemoryStorage implements Storage {
  private data = new Map<string, string>();

  get length(): number {
    return this.data.size;
  }

  clear(): void {
    this.data.clear();
  }

  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.data.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.data.delete(key);
  }

  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
}

const previousLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;
(globalThis as { localStorage?: unknown }).localStorage = new MemoryStorage();
test.after(() => {
  (globalThis as { localStorage?: unknown }).localStorage = previousLocalStorage;
});

const {
  getTaskNotificationPopupPreference,
  persistTaskNotificationPopupPreference,
  resolveEffectivePopupEnabled,
} = await import("../src/lib/taskNotificationPreferences.js");

function resetStorage(): void {
  (globalThis.localStorage as Storage).clear();
}

test("弹窗偏好：缺省 null，仅接受 true/false，非法值回退 null", { concurrency: false }, () => {
  resetStorage();
  assert.equal(getTaskNotificationPopupPreference(), null);
  persistTaskNotificationPopupPreference(true);
  assert.equal(getTaskNotificationPopupPreference(), true);
  persistTaskNotificationPopupPreference(false);
  assert.equal(getTaskNotificationPopupPreference(), false);
  (globalThis.localStorage as Storage).setItem("zcode-notification-popup-enabled", "bogus");
  assert.equal(getTaskNotificationPopupPreference(), null);
  resetStorage();
});

test(
  "弹窗生效值矩阵：bridge 缺省开、browser 需显式开、native/none 恒关",
  { concurrency: false },
  () => {
    const supports = ["native", "bridge", "browser", "none"] as const;
    const preferences = [null, true, false] as const;
    for (const support of supports) {
      for (const preference of preferences) {
        const expected =
          support === "bridge"
            ? (preference ?? true)
            : support === "browser"
              ? preference === true
              : false;
        assert.equal(
          resolveEffectivePopupEnabled(preference, support),
          expected,
          `support=${support} preference=${String(preference)}`,
        );
      }
    }
    resetStorage();
  },
);
