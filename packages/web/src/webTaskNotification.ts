import type { TaskNotificationPayload, TaskPopupNotificationSupport } from "@zcode/shared";
import type { playSoundForStatus } from "@zcode/ui";

/**
 * KeepBrowser 注入的原生桥对象（WebViewCompat.addWebMessageListener，对象名与壳侧约定一致）。
 * 回包以「message」事件派发在桥对象自身（androidx.webkit 契约），window 兜底监听只作冗余。
 */
interface KeepBrowserBridge {
  postMessage(message: string): void;
  addEventListener?: (type: string, listener: (event: MessageEvent) => void) => void;
  removeEventListener?: (type: string, listener: (event: MessageEvent) => void) => void;
}

type BridgeWindow = typeof window & { keepBrowser?: KeepBrowserBridge };

export interface WebTaskNotificationContext {
  /** KeepBrowser 原生桥是否已确认可用（probe-ok 之后为 true）。 */
  bridgeAvailable: () => boolean;
  /** 弹窗最终生效值：偏好 × 弹窗能力（bridge/browser），由宿主按 spec 合成。 */
  popupEnabled: () => boolean;
  /** 系统通知点击回调（对应 IPlatformService.onTaskNotificationClick 注册的跳转逻辑）。 */
  onNotificationClick: (taskId: string) => void;
}

// 桥探测结果模块内缓存：null 表示探测未落地，此时一律按标准浏览器路径处理（spec C9）。
let bridgeProbeResult: boolean | null = null;

/** 桥是否已确认可用；探测进行中或失败时为 false。 */
export function isKeepBrowserBridgeAvailable(): boolean {
  return bridgeProbeResult === true;
}

/** 标准浏览器弹窗路径的前置条件：安全上下文 + Notification API 存在（iOS 16.0–16.3、局域网 http 均不满足）。 */
export function isSecureNotificationApiAvailable(): boolean {
  try {
    return globalThis.isSecureContext === true && "Notification" in globalThis;
  } catch {
    return false;
  }
}

/** 由桥确认结果合成 Web 宿主弹窗能力；未确认桥时回到标准浏览器能力判定。 */
export function resolveWebTaskPopupSupport(bridgeConfirmed: boolean): TaskPopupNotificationSupport {
  if (bridgeConfirmed) return "bridge";
  return isSecureNotificationApiAvailable() ? "browser" : "none";
}

const BRIDGE_PROBE_TIMEOUT_MS = 1_000;

/**
 * 探测 KeepBrowser 原生桥（docs/specs/web-task-notification.md 产品规则 C9）：
 * 注入对象存在只是初判，以收到 probe-ok 回包为权威；超时或对象缺失按不可用处理。
 * 结果缓存供弹窗路由与能力查询同步读取，探测未落地前弹窗走标准浏览器路径。
 */
export function probeKeepBrowserBridge(timeoutMs = BRIDGE_PROBE_TIMEOUT_MS): Promise<boolean> {
  const bridge = (window as BridgeWindow).keepBrowser;
  if (!bridge || typeof bridge.postMessage !== "function") {
    bridgeProbeResult = false;
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown } | null;
      if (data && data.type === "probe-ok") finish(true);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    const targets: Array<
      | {
          addEventListener?: KeepBrowserBridge["addEventListener"];
          removeEventListener?: KeepBrowserBridge["removeEventListener"];
        }
      | typeof window
    > = [bridge, window];
    const finish = (available: boolean) => {
      if (settled) return;
      settled = true;
      bridgeProbeResult = available;
      clearTimeout(timer);
      for (const target of targets) target.removeEventListener?.("message", onMessage);
      resolve(available);
    };
    for (const target of targets) target.addEventListener?.("message", onMessage);
    try {
      bridge.postMessage(JSON.stringify({ type: "probe" }));
    } catch {
      finish(false);
    }
  });
}

/** Web 端任务通知分发：sound-only 本地播；popup 按桥/浏览器路由，失焦 + 生效偏好缺一不可。 */
export function showWebTaskNotification(
  payload: TaskNotificationPayload,
  playSound: typeof playSoundForStatus,
  ctx: WebTaskNotificationContext,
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

  if (document.hasFocus() || !ctx.popupEnabled()) {
    return;
  }

  // KeepBrowser 原生桥：免索权、免浏览器权限，由壳发系统通知（spec 产品规则 C）。
  if (ctx.bridgeAvailable()) {
    const bridge = (window as BridgeWindow).keepBrowser;
    if (bridge) {
      try {
        bridge.postMessage(JSON.stringify({ type: "task-notification", payload }));
      } catch {
        // 桥失效（如标签刚被回收）时静默忽略，避免打断主流程。
      }
    }
    return;
  }

  if (window.Notification?.permission !== "granted") {
    return;
  }

  try {
    const notification = new window.Notification(payload.title, {
      body: payload.body,
      silent: true,
    });
    // 点击通知回到页面并跳到对应会话，对齐桌面「恢复前台 + 定位任务」的行为。
    notification.onclick = () => {
      try {
        window.focus();
      } catch {
        // 移动端可能不允许脚本聚焦，跳转回调不受影响。
      }
      ctx.onNotificationClick(payload.taskId);
    };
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
