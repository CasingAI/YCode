import assert from "node:assert/strict";
import test from "node:test";
import type { TaskNotificationPayload } from "@zcode/shared";
import { showWebTaskNotification } from "../src/webTaskNotification.js";

const task = { taskId: "task", title: "Title", body: "Body" };
const soundOnly = { kind: "sound-only", workspaceKey: "workspace", terminalActivityAt: 1 } as const;
const popupOnly = { kind: "popup-only" } as const;

function deliver(
  status: TaskNotificationPayload["status"],
  delivery?: TaskNotificationPayload["delivery"],
  focused = false,
  permission: NotificationPermission | "unsupported" = "granted",
) {
  const events: unknown[] = [];
  class Notification {
    static permission = permission;
    constructor(title: string, options: NotificationOptions) {
      events.push([title, options]);
    }
  }
  Object.assign(globalThis, {
    document: { hasFocus: () => focused },
    window: { Notification: permission === "unsupported" ? undefined : Notification },
  });
  try {
    showWebTaskNotification({ ...task, status, delivery }, async (sound) => {
      events.push(sound);
    });
    return events;
  } finally {
    Reflect.deleteProperty(globalThis, "document");
    Reflect.deleteProperty(globalThis, "window");
  }
}

const popup = [task.title, { body: task.body, silent: true }];

test("sound-only 立即播放终态声音，不依赖焦点、通知支持或权限，也不弹窗", () => {
  for (const status of ["completed", "failed"] as const) {
    assert.deepEqual(deliver(status, soundOnly), [status]);
    assert.deepEqual(deliver(status, soundOnly, true), [status]);
    assert.deepEqual(deliver(status, soundOnly, false, "denied"), [status]);
    assert.deepEqual(deliver(status, soundOnly, false, "unsupported"), [status]);
  }
  assert.deepEqual(deliver("permission_request", soundOnly), []);
  assert.deepEqual(deliver("elicitation_request", soundOnly), []);
});

test("popup-only 仅失焦且获授权时静音弹窗，不重复播放", () => {
  assert.deepEqual(deliver("completed", popupOnly), [popup]);
  assert.deepEqual(deliver("failed", popupOnly), [popup]);
  assert.deepEqual(deliver("completed", popupOnly, true), []);
  assert.deepEqual(deliver("completed", popupOnly, false, "default"), []);
  assert.deepEqual(deliver("completed", popupOnly, false, "unsupported"), []);
});

test("未指定 delivery 时保留弹窗后按状态播放的行为", () => {
  for (const status of [
    "permission_request",
    "elicitation_request",
    "completed",
    "failed",
  ] as const) {
    assert.deepEqual(deliver(status), [popup, status]);
    assert.deepEqual(deliver(status, undefined, true), []);
    assert.deepEqual(deliver(status, undefined, false, "denied"), []);
  }
  assert.deepEqual(deliver("feedback_update"), [popup]);
  assert.deepEqual(deliver("background_retained"), [popup]);
});
