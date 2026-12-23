import assert from "node:assert/strict";
import test from "node:test";
import type { TaskNotificationPayload } from "@zcode/shared";
import {
  isKeepBrowserBridgeAvailable,
  isSecureNotificationApiAvailable,
  probeKeepBrowserBridge,
  resolveWebTaskPopupSupport,
  showWebTaskNotification,
  type WebTaskNotificationContext,
} from "../src/webTaskNotification.js";

const task = { taskId: "task", title: "Title", body: "Body" };
const soundOnly = { kind: "sound-only", workspaceKey: "workspace", terminalActivityAt: 1 } as const;
const popupOnly = { kind: "popup-only" } as const;

interface DeliverOptions {
  focused?: boolean;
  permission?: NotificationPermission | "unsupported";
  popupEnabled?: boolean;
  bridge?: {
    onMessage?: (message: string) => void;
    captured?: string[];
  };
  onNotificationClick?: (taskId: string) => void;
}

function deliver(
  status: TaskNotificationPayload["status"],
  delivery?: TaskNotificationPayload["delivery"],
  {
    focused = false,
    permission = "granted",
    popupEnabled = true,
    bridge,
    onNotificationClick,
  }: DeliverOptions = {},
) {
  const events: unknown[] = [];
  const created: Array<{ onclick: (() => void) | null }> = [];
  class Notification {
    static permission = permission;
    onclick: (() => void) | null = null;
    constructor(title: string, options: NotificationOptions) {
      events.push([title, options]);
      created.push(this);
    }
  }
  const keepBrowser = bridge
    ? {
        postMessage: (message: string) => {
          bridge.captured?.push(message);
          bridge.onMessage?.(message);
        },
      }
    : undefined;
  Object.assign(globalThis, {
    document: { hasFocus: () => focused },
    window: {
      Notification: permission === "unsupported" ? undefined : Notification,
      focus: () => events.push("focus"),
      ...(keepBrowser ? { keepBrowser } : {}),
    },
  });
  const ctx: WebTaskNotificationContext = {
    bridgeAvailable: () => Boolean(bridge),
    popupEnabled: () => popupEnabled,
    onNotificationClick: onNotificationClick ?? (() => {}),
  };
  try {
    showWebTaskNotification(
      { ...task, status, delivery },
      async (sound) => {
        events.push(sound);
      },
      ctx,
    );
    return { events, created };
  } finally {
    Reflect.deleteProperty(globalThis, "document");
    Reflect.deleteProperty(globalThis, "window");
  }
}

const popup = [task.title, { body: task.body, silent: true }];

test("sound-only 立即播放终态声音，不依赖焦点、通知支持或权限，也不弹窗", () => {
  for (const status of ["completed", "failed"] as const) {
    assert.deepEqual(deliver(status, soundOnly).events, [status]);
    assert.deepEqual(deliver(status, soundOnly, { focused: true }).events, [status]);
    assert.deepEqual(deliver(status, soundOnly, { permission: "denied" }).events, [status]);
    assert.deepEqual(deliver(status, soundOnly, { permission: "unsupported" }).events, [status]);
  }
  assert.deepEqual(deliver("permission_request", soundOnly).events, []);
  assert.deepEqual(deliver("elicitation_request", soundOnly).events, []);
});

test("popup-only 仅失焦、生效偏好开且获授权时静音弹窗，不重复播放", () => {
  assert.deepEqual(deliver("completed", popupOnly).events, [popup]);
  assert.deepEqual(deliver("failed", popupOnly).events, [popup]);
  assert.deepEqual(deliver("completed", popupOnly, { focused: true }).events, []);
  assert.deepEqual(deliver("completed", popupOnly, { permission: "default" }).events, []);
  assert.deepEqual(deliver("completed", popupOnly, { permission: "unsupported" }).events, []);
  // 生效偏好关闭（browser 未显式打开）时整条弹窗路径停发。
  assert.deepEqual(deliver("completed", popupOnly, { popupEnabled: false }).events, []);
  assert.deepEqual(
    deliver("completed", popupOnly, { popupEnabled: false, focused: true }).events,
    [],
  );
});

test("未指定 delivery 时保留弹窗后按状态播放的行为", () => {
  for (const status of [
    "permission_request",
    "elicitation_request",
    "completed",
    "failed",
  ] as const) {
    assert.deepEqual(deliver(status).events, [popup, status]);
    assert.deepEqual(deliver(status, undefined, { focused: true }).events, []);
    assert.deepEqual(deliver(status, undefined, { permission: "denied" }).events, []);
  }
  assert.deepEqual(deliver("feedback_update").events, [popup]);
  assert.deepEqual(deliver("background_retained").events, [popup]);
});

test("弹窗 onclick 回调触发页面聚焦与任务跳转", () => {
  const clicked: string[] = [];
  const { created } = deliver("completed", popupOnly, {
    onNotificationClick: (taskId) => clicked.push(taskId),
  });
  assert.equal(created.length, 1);
  created[0]?.onclick?.();
  assert.deepEqual(clicked, [task.taskId]);
  assert.deepEqual(deliver("completed", popupOnly).events, [popup]);
});

test("桥可用时弹窗改走原生桥：无浏览器通知、无声音回放，消息形状为 spec 约定", () => {
  const captured: string[] = [];
  const { events, created } = deliver("completed", popupOnly, {
    permission: "unsupported",
    bridge: { captured },
  });
  assert.deepEqual(events, []);
  assert.equal(created.length, 0);
  assert.equal(captured.length, 1);
  assert.deepEqual(JSON.parse(captured[0] ?? "{}"), {
    type: "task-notification",
    payload: { ...task, status: "completed", delivery: popupOnly },
  });
  // sound-only 仍本地播放，不经桥。
  const soundEvents = deliver("completed", soundOnly, { bridge: { captured: [] } }).events;
  assert.deepEqual(soundEvents, ["completed"]);
});

test("桥路径的弹窗同样受生效偏好与失焦条件约束", () => {
  const captured: string[] = [];
  assert.deepEqual(
    deliver("completed", popupOnly, { focused: true, bridge: { captured } }).events,
    [],
  );
  assert.equal(captured.length, 0);
  deliver("completed", popupOnly, { popupEnabled: false, bridge: { captured } });
  assert.equal(captured.length, 0);
  deliver("completed", popupOnly, { bridge: { captured } });
  assert.equal(captured.length, 1);
});

test("能力判定：桥确认即 bridge，否则按安全上下文与 Notification API 合成 browser/none", () => {
  const withGlobals = (isSecureContext: boolean, hasNotification: boolean) => {
    const previous = {
      isSecureContext: (globalThis as { isSecureContext?: unknown }).isSecureContext,
      Notification: (globalThis as { Notification?: unknown }).Notification,
    };
    Object.assign(globalThis, {
      isSecureContext,
      ...(hasNotification ? { Notification: class {} } : {}),
    });
    try {
      return {
        api: isSecureNotificationApiAvailable(),
        support: resolveWebTaskPopupSupport(false),
      };
    } finally {
      const target = globalThis as {
        isSecureContext?: unknown;
        Notification?: unknown;
      };
      if (previous.isSecureContext === undefined) Reflect.deleteProperty(target, "isSecureContext");
      else target.isSecureContext = previous.isSecureContext;
      if (previous.Notification === undefined) Reflect.deleteProperty(target, "Notification");
      else target.Notification = previous.Notification;
    }
  };
  assert.deepEqual(withGlobals(true, true), { api: true, support: "browser" });
  assert.deepEqual(withGlobals(true, false), { api: false, support: "none" });
  assert.deepEqual(withGlobals(false, true), { api: false, support: "none" });
  assert.equal(resolveWebTaskPopupSupport(true), "bridge");
});

test("桥探测：对象缺失直接不可用；probe-ok 确认可用并缓存", async () => {
  // 对象缺失：探测同步失败，缓存为不可用。
  Object.assign(globalThis, { window: {} });
  try {
    assert.equal(await probeKeepBrowserBridge(), false);
    assert.equal(isKeepBrowserBridgeAvailable(), false);
  } finally {
    Reflect.deleteProperty(globalThis, "window");
  }

  // 对象存在且回包 probe-ok：确认可用并缓存；发出的探测消息形状为 spec 约定。
  const sent: string[] = [];
  const listeners = new Set<(event: MessageEvent) => void>();
  const keepBrowser = {
    postMessage: (message: string) => {
      sent.push(message);
      setTimeout(() => {
        for (const listener of listeners) listener({ data: { type: "probe-ok" } } as MessageEvent);
      }, 0);
    },
    addEventListener: (_type: string, listener: (event: MessageEvent) => void) => {
      listeners.add(listener);
    },
    removeEventListener: (_type: string, listener: (event: MessageEvent) => void) => {
      listeners.delete(listener);
    },
  };
  Object.assign(globalThis, { window: { keepBrowser } });
  try {
    const available = await probeKeepBrowserBridge();
    assert.equal(available, true);
    assert.equal(isKeepBrowserBridgeAvailable(), true);
    assert.deepEqual(JSON.parse(sent[0] ?? "{}"), { type: "probe" });
  } finally {
    Reflect.deleteProperty(globalThis, "window");
  }
});

test("桥探测：无回包时按超时回退不可用，缓存不置真", async () => {
  const keepBrowser = { postMessage: () => {} };
  Object.assign(globalThis, { window: { keepBrowser } });
  try {
    assert.equal(await probeKeepBrowserBridge(10), false);
    assert.equal(isKeepBrowserBridgeAvailable(), false);
  } finally {
    Reflect.deleteProperty(globalThis, "window");
  }
});
