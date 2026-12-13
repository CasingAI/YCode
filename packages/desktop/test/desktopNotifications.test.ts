import assert from "node:assert/strict";
import { test } from "node:test";
import { PlatformChannels } from "@zcode/shared";
import { BrowserWindow, Notification, type IpcMainEvent } from "electron";
import { dispatchTaskNotification } from "../src/main/desktopNotifications.js";

const sound = { kind: "sound-only", workspaceKey: "workspace", terminalActivityAt: 1 };
const payload = { taskId: "task", status: "completed", title: "Title", body: "Body" };

function renderer() {
  const sent: unknown[][] = [];
  const event = {
    sender: { send: (...args: unknown[]) => sent.push(args) },
  } as unknown as IpcMainEvent;
  const logger = { info() {}, warn() {} };
  return {
    sent,
    dispatch: (payload: unknown) => dispatchTaskNotification({ event, payload, logger }),
  };
}

test("sound-only 在系统支持和焦点判断前回传原窗口，跨窗口按终态去重 3 秒", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const supported = t.mock.method(Notification, "isSupported", () => false);
  const windows = t.mock.method(BrowserWindow, "getAllWindows");
  const show = t.mock.method(Notification.prototype, "show");
  const first = renderer();
  const second = renderer();
  const request = { ...payload, delivery: sound };
  assert.equal(first.dispatch(request), true);
  assert.deepEqual(first.sent, [[PlatformChannels.TaskNotificationSound, { status: "completed" }]]);
  t.mock.timers.tick(2999);
  assert.equal(second.dispatch(request), false);
  assert.deepEqual(second.sent, []);
  assert.equal(second.dispatch({ ...request, status: "failed" }), true);
  assert.deepEqual(second.sent, [[PlatformChannels.TaskNotificationSound, { status: "failed" }]]);
  assert.equal(second.dispatch({ ...request, taskId: "other" }), true);
  assert.equal(
    second.dispatch({ ...payload, delivery: { ...sound, workspaceKey: "other" } }),
    true,
  );
  assert.equal(
    second.dispatch({ ...payload, delivery: { ...sound, terminalActivityAt: 2 } }),
    true,
  );
  assert.equal(second.dispatch({ ...request, status: "permission_request" }), false);
  t.mock.timers.tick(1);
  assert.equal(second.dispatch(request), true);
  assert.equal(supported.mock.callCount(), 0);
  assert.equal(windows.mock.callCount(), 0);
  assert.equal(show.mock.callCount(), 0);
});

test("popup-only 与声音独立去重，不重复回传声音；旧通知仍回传", (t) => {
  const show = t.mock.method(Notification.prototype, "show");
  const { dispatch, sent } = renderer();
  const terminal = { ...payload, taskId: "popup" };
  const popup = { ...terminal, delivery: { kind: "popup-only" } };
  assert.equal(dispatch({ ...terminal, delivery: sound }), true);
  const focused = t.mock.method(BrowserWindow, "getAllWindows", () => [
    { isDestroyed: () => false, isFocused: () => true },
  ]);
  assert.equal(dispatch(popup), false);
  focused.mock.restore();
  assert.equal(dispatch(popup), true);
  assert.equal(dispatch(popup), false);
  assert.equal(show.mock.callCount(), 1);
  assert.equal(sent.length, 1);
  assert.equal(dispatch({ ...payload, status: "permission_request" }), true);
  assert.equal(show.mock.callCount(), 2);
  assert.deepEqual(sent[1], [
    PlatformChannels.TaskNotificationSound,
    { status: "permission_request" },
  ]);
});
