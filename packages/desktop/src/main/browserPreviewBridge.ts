/**
 * 浏览器画面预览的 main ↔ host 桥。
 *
 * 主进程持有标签事实与采集泵；每个窗口 Host 进程承载预览服务（远端观看会话）。
 * 订阅控制从 Host 到 main，画面帧与标签状态快照从 main 到订阅所在的 Host。
 * 引用计数以（Host, 标签）为粒度：多个观看会话共享同一路采集，最后一个离开
 * 即停止。规则见 docs/specs/browser-use-preview-stream.md。
 */
import type { ElectronUtilityProcess } from "electron";
import {
  BROWSER_PREVIEW_CAPTURE_DEFAULTS,
  HostMessageTypes,
  captureIntervalMs,
  parseBrowserPreviewCaptureConfig,
  type BrowserPreviewCaptureConfig,
  type BrowserPreviewStatus,
  type HostBrowserPreviewCaptureConfigResultMessage,
  type HostBrowserPreviewFrameMessage,
  type HostBrowserPreviewStatusMessage,
} from "@zcode/shared";
import {
  createBrowserPreviewCaptureController,
  type BrowserPreviewCaptureSource,
} from "./browserView/browserPreviewCapture.js";

/** 无标签可看时的订阅哨兵：会话存在但不启动采集，标签出现后观看端重新订阅。 */
const NO_TAB_TARGET = "";

/**
 * Host 转发来的控制：订阅（subscribe/unsubscribe，可选目标标签）与采集参数
 * 请求（查询/应用/恢复默认；requestId 用于关联回执）。完整线上消息经
 * desktopHostProcess 解析后原样传入，这里只声明实际用到的字段。
 */
export interface BrowserPreviewControlInput {
  op:
    | "subscribe"
    | "unsubscribe"
    | "get-capture-config"
    | "apply-capture-config"
    | "reset-capture-config";
  requestId?: string;
  target?: string;
  config?: unknown;
}

export interface BrowserPreviewBridge {
  /** Host 转发来的订阅控制与采集参数请求。 */
  handleControl(child: ElectronUtilityProcess, control: BrowserPreviewControlInput): void;
  /** 当前采集参数（主进程内存中的唯一副本；观看面板经宿主服务读写它）。 */
  getCaptureConfig(): BrowserPreviewCaptureConfig;
  /** 标签事实变化（关闭/被操作/标题变化）：刷新快照并广播给有订阅的 Host。 */
  notifyStatusDirty(): void;
  /** Host 进程退出：释放它名下的全部观看引用。 */
  detachChild(child: ElectronUtilityProcess): void;
  dispose(): void;
}

export function createBrowserPreviewBridge(input: {
  source: BrowserPreviewCaptureSource & { getPreviewStatus(): BrowserPreviewStatus };
  log(message: string): void;
  warn(message: string): void;
}): BrowserPreviewBridge {
  /** child → (tabId → 观看引用数)；NO_TAB_TARGET 表示已登记但暂无标签可看。 */
  const refsByChild = new Map<ElectronUtilityProcess, Map<string, number>>();
  /** tabId → 订阅它的 child 集合（帧路由用）。 */
  const childrenByTab = new Map<string, Set<ElectronUtilityProcess>>();
  let latestStatus: BrowserPreviewStatus = { tabs: [], lastOperatedTabId: null };

  const postToChild = (child: ElectronUtilityProcess, message: unknown): void => {
    try {
      child.postMessage(message);
    } catch {
      // Host 已退出：订阅引用随 detachChild 清理，迟到帧就地丢弃。
    }
  };

  const pushStatusToChild = (child: ElectronUtilityProcess): void => {
    const message: HostBrowserPreviewStatusMessage = {
      type: HostMessageTypes.BrowserPreviewStatus,
      tabs: latestStatus.tabs,
      lastOperatedTabId: latestStatus.lastOperatedTabId,
    };
    postToChild(child, message);
  };

  // 采集参数的唯一副本（spec：只存运行中的主进程内存，重启回默认）。帧率经
  // 节拍对象活更新——采集泵每轮都重读 intervalMs，改帧率不重启泵、不闪断；
  // 画质由标签管理者在每次采帧时活读（见 acquirePreviewCapture 的 provider）；
  // 最大尺寸按观看会话快照，对下一次观看会话生效。
  let captureConfig: BrowserPreviewCaptureConfig = { ...BROWSER_PREVIEW_CAPTURE_DEFAULTS };
  const pumpLimits = {
    intervalMs: captureIntervalMs(captureConfig),
    maxWidth: captureConfig.maxWidth,
    maxHeight: captureConfig.maxHeight,
  };

  const replyCaptureConfig = (
    child: ElectronUtilityProcess,
    requestId: string | undefined,
    ok: boolean,
  ): void => {
    // 订阅控制不带 requestId；没有请求标识就没有等待中的请求可回。
    if (!requestId) return;
    const message: HostBrowserPreviewCaptureConfigResultMessage = {
      type: HostMessageTypes.BrowserPreviewCaptureConfigResult,
      requestId,
      ok,
      config: captureConfig,
    };
    postToChild(child, message);
  };

  const controller = createBrowserPreviewCaptureController({
    source: input.source,
    limits: pumpLimits,
    log: input.log,
    warn: input.warn,
    onFrame: (frame) => {
      const message: HostBrowserPreviewFrameMessage = {
        type: HostMessageTypes.BrowserPreviewFrame,
        tabId: frame.tabId,
        seq: frame.seq,
        keyframe: frame.keyframe,
        payload: frame.payload,
        ...(frame.meta ? { meta: frame.meta } : {}),
      };
      for (const child of childrenByTab.get(frame.tabId) ?? []) {
        postToChild(child, message);
      }
    },
  });

  const dropRef = (child: ElectronUtilityProcess, tabId: string): void => {
    const refs = refsByChild.get(child);
    if (!refs) return;
    const next = (refs.get(tabId) ?? 0) - 1;
    if (next > 0) {
      refs.set(tabId, next);
      return;
    }
    refs.delete(tabId);
    if (refs.size === 0) refsByChild.delete(child);
    const children = childrenByTab.get(tabId);
    if (children) {
      children.delete(child);
      if (children.size === 0) childrenByTab.delete(tabId);
    }
    controller.removeWatcher(tabId);
  };

  const resolveTarget = (target?: string): string | null => {
    const live = (tabId: string | null): string | null =>
      tabId && latestStatus.tabs.some((tab) => tab.tabId === tabId) ? tabId : null;
    if (target) return live(target);
    return (
      live(latestStatus.lastOperatedTabId) ??
      latestStatus.tabs.find((tab) => tab.active)?.tabId ??
      null
    );
  };

  return {
    getCaptureConfig() {
      return captureConfig;
    },
    handleControl(child, control) {
      // 采集参数请求：主进程再校验一遍（唯一校验口在共享层）；应用/恢复成功后
      // 活更新泵节拍，失败保持原值；两种结果都回执当前生效值供观看端如实展示。
      if (
        control.op === "get-capture-config" ||
        control.op === "apply-capture-config" ||
        control.op === "reset-capture-config"
      ) {
        if (control.op === "reset-capture-config") {
          captureConfig = { ...BROWSER_PREVIEW_CAPTURE_DEFAULTS };
          pumpLimits.intervalMs = captureIntervalMs(captureConfig);
          pumpLimits.maxWidth = captureConfig.maxWidth;
          pumpLimits.maxHeight = captureConfig.maxHeight;
          replyCaptureConfig(child, control.requestId, true);
          return;
        }
        if (control.op === "apply-capture-config") {
          const parsed = parseBrowserPreviewCaptureConfig(control.config);
          if (!parsed) {
            replyCaptureConfig(child, control.requestId, false);
            return;
          }
          captureConfig = parsed;
          pumpLimits.intervalMs = captureIntervalMs(captureConfig);
          pumpLimits.maxWidth = captureConfig.maxWidth;
          pumpLimits.maxHeight = captureConfig.maxHeight;
        }
        replyCaptureConfig(child, control.requestId, true);
        return;
      }
      if (control.op === "subscribe") {
        latestStatus = input.source.getPreviewStatus();
        const refs = refsByChild.get(child) ?? new Map<string, number>();
        refsByChild.set(child, refs);
        if (!control.target) {
          // 不带目标的订阅 = 事实登记（spec 冷启动契约）：只登记并立即回推当前
          // 标签事实，不启动采集。跟随目标由宿主依事实解析后以带目标订阅发起；
          // 若这里擅自跟随采集，宿主侧尚无事实的登记会引发无主采集。
          refs.set(NO_TAB_TARGET, (refs.get(NO_TAB_TARGET) ?? 0) + 1);
          pushStatusToChild(child);
          return;
        }
        const target = resolveTarget(control.target);
        const key = target ?? NO_TAB_TARGET;
        const next = (refs.get(key) ?? 0) + 1;
        refs.set(key, next);
        if (next === 1 && target) {
          let children = childrenByTab.get(target);
          if (!children) {
            children = new Set();
            childrenByTab.set(target, children);
          }
          children.add(child);
          controller.addWatcher(target);
          input.log(`[browser-preview] watcher added tabId=${target} host=${child.pid ?? "?"}`);
        }
        pushStatusToChild(child);
        return;
      }
      // unsubscribe：target 由宿主按其会话绑定回传；缺省清理该 Host 名下全部订阅。
      const refs = refsByChild.get(child);
      if (!refs) return;
      if (control.target) {
        if (refs.has(control.target)) dropRef(child, control.target);
        return;
      }
      for (const tabId of [...refs.keys()]) {
        const count = refs.get(tabId) ?? 0;
        for (let i = 0; i < count; i += 1) dropRef(child, tabId);
      }
    },
    notifyStatusDirty() {
      const previous = latestStatus;
      latestStatus = input.source.getPreviewStatus();
      if (
        previous.tabs.length === latestStatus.tabs.length &&
        previous.lastOperatedTabId === latestStatus.lastOperatedTabId &&
        previous.tabs.every((tab, index) => {
          const next = latestStatus.tabs[index];
          return (
            next &&
            next.tabId === tab.tabId &&
            next.title === tab.title &&
            next.url === tab.url &&
            next.active === tab.active
          );
        })
      ) {
        return;
      }
      for (const child of refsByChild.keys()) {
        pushStatusToChild(child);
      }
    },
    detachChild(child) {
      const refs = refsByChild.get(child);
      if (!refs) return;
      for (const tabId of [...refs.keys()]) {
        const count = refs.get(tabId) ?? 0;
        for (let i = 0; i < count; i += 1) {
          dropRef(child, tabId);
        }
      }
      refsByChild.delete(child);
    },
    dispose() {
      controller.dispose();
      refsByChild.clear();
      childrenByTab.clear();
    },
  };
}
