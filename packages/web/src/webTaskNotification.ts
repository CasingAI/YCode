import type { TaskNotificationPayload } from "@zcode/shared";
import type { playSoundForStatus } from "@zcode/ui";

export function showWebTaskNotification(
  payload: TaskNotificationPayload,
  playSound: typeof playSoundForStatus,
): void {
  const { status, delivery } = payload;
  const terminal = status === "completed" || status === "failed";
  // 实时终态声音独立于系统弹窗，不能被前台焦点或浏览器通知权限拦截。
  if (delivery?.kind === "sound-only") {
    if (terminal) {
      void playSound(status);
    }
    return;
  }

  if (document.hasFocus() || window.Notification?.permission !== "granted") {
    return;
  }

  try {
    new window.Notification(payload.title, { body: payload.body, silent: true });
    // 分开发送的弹窗不能重播终态声音；旧请求仍在弹窗成功后按状态播放。
    if (
      !delivery &&
      (terminal || status === "permission_request" || status === "elicitation_request")
    ) {
      void playSound(status);
    }
  } catch {
    // 浏览器通知不可用时静默忽略，避免打断主流程。
  }
}
