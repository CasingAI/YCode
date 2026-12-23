import type { StateCreator } from "zustand";
import type { TaskPopupNotificationSupport } from "@zcode/shared";
import {
  getTaskNotificationPopupPreference,
  persistTaskNotificationPopupPreference,
} from "@/lib/taskNotificationPreferences.js";

export interface NotificationPopupSlice {
  /** Web 端系统通知弹窗能力；桌面端保持 native（行不渲染）。探测结果由 Root 层写入。 */
  notificationPopupSupport: TaskPopupNotificationSupport;
  applyNotificationPopupSupport: (support: TaskPopupNotificationSupport) => void;
  /** Web 端「系统通知」弹窗偏好；null 表示用户从未设置，缺省值按能力合成（bridge 开、browser 关）。 */
  notificationPopupPreference: boolean | null;
  setNotificationPopupPreference: (enabled: boolean) => void;
}

// 弹窗偏好 slice：localStorage 是唯一事实源，store 只做内存镜像。
// 纯本地偏好，不经广播同步，无回环问题。
export const createNotificationPopupSlice: StateCreator<
  NotificationPopupSlice,
  [],
  [],
  NotificationPopupSlice
> = (set) => ({
  notificationPopupSupport: "native",
  applyNotificationPopupSupport: (support: TaskPopupNotificationSupport) => {
    set({ notificationPopupSupport: support });
  },
  notificationPopupPreference: getTaskNotificationPopupPreference(),
  setNotificationPopupPreference: (enabled: boolean) => {
    persistTaskNotificationPopupPreference(enabled);
    set({ notificationPopupPreference: enabled });
  },
});
