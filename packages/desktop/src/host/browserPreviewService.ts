/**
 * 浏览器画面预览（browser-use 只读观看）的宿主侧核心。
 *
 * 帧与标签事实来自桌面 main 进程（parentPort 转发）；本模块是它们在 Host 里的
 * 唯一所有者：对外提供两类消费面——
 *  - RPC 服务投影（IBrowserPreviewService）：只承载标签事实，永不过帧；
 *  - 每条观看连接的目标投影（phone 形状）：复用手机视频会话实现
 *    （流信息帧先于画面帧、关键帧闸门、有界背压），HTTP 拉流与 WebRTC 通道共用。
 *
 * 状态与事件顺序（所有者：本模块）：
 *   main 帧/状态 → handleFrame/handleStatus → 连接目标解析 → 帧扇出 / 状态事件
 *   连接 openStream → postControl(subscribe, target) → main 桥引用计数启泵
 *   连接关闭/退订   → postControl(unsubscribe)     → main 桥归零停泵
 * 规则与验收见 docs/specs/browser-use-preview-stream.md。
 */
import { randomUUID } from "node:crypto";
import { Emitter, type Event } from "@zcode/rpc";
import type {
  HostBrowserPreviewCaptureConfigResultMessage,
  HostBrowserPreviewFrameMessage,
  HostBrowserPreviewStatusMessage,
} from "@zcode/shared";
import {
  parseBrowserPreviewCaptureConfig,
  type BrowserPreviewCaptureConfig,
  type BrowserPreviewStatus,
} from "@zcode/shared";
import {
  createPhoneConnectVideoSession,
  type PhoneConnectVideoLogger,
  type PhoneConnectVideoService,
  type VideoStreamStatus,
} from "./phoneConnectVideoSession.js";

/** 目标标签的流信息（编码固定 mjpeg，尺寸随页面与采集上限）。 */
interface TargetMeta {
  codec: string;
  width: number;
  height: number;
}

/** host → main 的控制操作：订阅/退订与画面采集参数请求。 */
export type BrowserPreviewControlOp =
  | "subscribe"
  | "unsubscribe"
  | "get-capture-config"
  | "apply-capture-config"
  | "reset-capture-config";

/** 参数请求的回执等待上限：与 browser-use 命令同一量级，超时明确报错不挂死。 */
const CAPTURE_CONFIG_TIMEOUT_MS = 30_000;

export interface BrowserPreviewControlSender {
  (control: {
    requestId: string;
    op: BrowserPreviewControlOp;
    target?: string;
    config?: BrowserPreviewCaptureConfig;
  }): void;
}

interface Connection {
  /** 显式目标标签；null = 跟随最近被 AI 操作的标签。 */
  target: string | null;
  /** 当前已解析的目标（帧扇出与订阅控制都按它）；null = 尚无可看标签。 */
  resolvedTarget: string | null;
  readonly onVideo: Emitter<[number, boolean, Uint8Array]>;
  readonly onStatus: Emitter<VideoStreamStatus>;
}

/** 连接与其关闭入口成对存放：dispose 必须走与显式 close 相同的退订路径。 */
interface ConnectionEntry {
  conn: Connection;
  close(): void;
}

export interface BrowserPreviewConnection {
  /** 该连接请求的目标标签；null = 跟随最近被 AI 操作的标签。 */
  readonly target: string | null;
  /** 视频会话所需的流源投影（与手机互联服务形状一致）。 */
  readonly service: PhoneConnectVideoService;
  /** 关闭连接：退订主进程采集并停发帧；幂等。 */
  close(): void;
}

export interface BrowserPreviewRuntime {
  /** RPC 服务投影（标签事实 + 画面采集参数查询/应用/恢复默认）。 */
  readonly service: {
    getStatus(): Promise<BrowserPreviewStatus>;
    readonly onDidChangeStatus: Event<BrowserPreviewStatus>;
    getCaptureConfig(): Promise<BrowserPreviewCaptureConfig>;
    applyCaptureConfig(config: BrowserPreviewCaptureConfig): Promise<BrowserPreviewCaptureConfig>;
    resetCaptureConfig(): Promise<BrowserPreviewCaptureConfig>;
  };
  /** 为一条观看连接（HTTP 请求 / WebRTC 通道）创建目标投影。 */
  createConnection(key: string, target: string | null): BrowserPreviewConnection;
  /** main → host：画面帧。 */
  handleFrame(message: HostBrowserPreviewFrameMessage): void;
  /** main → host：标签事实快照。 */
  handleStatus(message: HostBrowserPreviewStatusMessage): void;
  /** main → host：画面采集参数请求的回执（按 requestId 关联到等待中的调用）。 */
  handleCaptureConfigResult(message: HostBrowserPreviewCaptureConfigResultMessage): void;
  dispose(): void;
}

export function createBrowserPreviewRuntime(options: {
  /** host → main 的订阅控制出口（parentPort.postMessage 的类型化包装）。 */
  postControl: BrowserPreviewControlSender;
  logger: PhoneConnectVideoLogger;
}): BrowserPreviewRuntime {
  const { postControl, logger } = options;

  let status: BrowserPreviewStatus = { tabs: [], lastOperatedTabId: null };
  const metaByTarget = new Map<string, TargetMeta>();
  const connections = new Map<string, ConnectionEntry>();
  const onDidChangeStatus = new Emitter<BrowserPreviewStatus>();

  // 画面采集参数请求（查询/应用/恢复默认）：requestId → 等待中的调用方。
  interface PendingCaptureConfig {
    resolve(config: BrowserPreviewCaptureConfig): void;
    reject(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
  }
  const pendingCaptureConfig = new Map<string, PendingCaptureConfig>();

  const settleCaptureConfig = (
    requestId: string,
    message: HostBrowserPreviewCaptureConfigResultMessage | null,
  ): void => {
    const pending = pendingCaptureConfig.get(requestId);
    if (!pending) return;
    pendingCaptureConfig.delete(requestId);
    clearTimeout(pending.timer);
    if (message && message.ok) {
      pending.resolve(message.config);
      return;
    }
    // 超时或应用被拒（主进程校验不过保持原值）：明确报错，观看端保持原值。
    pending.reject(
      new Error(message ? "capture config request failed" : "capture config request timed out"),
    );
  };

  const requestCaptureConfig = (
    op: BrowserPreviewControlOp,
    config?: BrowserPreviewCaptureConfig,
  ): Promise<BrowserPreviewCaptureConfig> =>
    new Promise<BrowserPreviewCaptureConfig>((resolve, reject) => {
      const requestId = randomUUID();
      const timer = setTimeout(() => {
        logger.warn("browser preview capture config request timed out", { op });
        settleCaptureConfig(requestId, null);
      }, CAPTURE_CONFIG_TIMEOUT_MS);
      (timer as { unref?: () => void }).unref?.();
      pendingCaptureConfig.set(requestId, { resolve, reject, timer });
      try {
        postControl({ requestId, op, ...(config ? { config } : {}) });
      } catch (error) {
        // 出口不可用：清掉等待项并以原始错误拒绝，不留超时假象。
        const pending = pendingCaptureConfig.get(requestId);
        if (pending) {
          pendingCaptureConfig.delete(requestId);
          clearTimeout(pending.timer);
        }
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });

  // 冷启动契约（spec）：main 只向有登记的宿主推送标签事实；宿主若等解析出标签再订阅，
  // 两侧从零开始互相等待，标签事实永远过不来。网页端打开页面时先读取状态、
  // 拿到标签后才建立观看连接，所以首次读取状态/订阅状态事件就要登记，不能等到
  // 观看连接。登记发一次不带目标的订阅（与宿主同生命周期；宿主退出由 main 全量清理），
  // 此后事实自动流转。
  let factsRegistered = false;
  const ensureFactsRegistration = (): void => {
    if (factsRegistered) return;
    factsRegistered = true;
    try {
      postControl({ requestId: randomUUID(), op: "subscribe" });
    } catch (error) {
      factsRegistered = false;
      logger.warn("browser preview facts registration failed", {
        errorName: error instanceof Error ? error.name : typeof error,
      });
    }
  };

  const resolveTarget = (conn: Connection): string | null => {
    if (conn.target) {
      return status.tabs.some((tab) => tab.tabId === conn.target) ? conn.target : null;
    }
    // 跟随模式：最近被 AI 操作的标签优先（main 保证存活，这里再校验一层，
    // 死指针不退订不重解析会让连接卡在关掉的标签上），退而取任一激活标签。
    const operated = status.lastOperatedTabId;
    const operatedLive =
      operated !== null && status.tabs.some((tab) => tab.tabId === operated) ? operated : null;
    return (
      operatedLive ?? status.tabs.find((tab) => tab.active)?.tabId ?? status.tabs[0]?.tabId ?? null
    );
  };

  const statusForConnection = (conn: Connection): VideoStreamStatus => {
    const meta = conn.resolvedTarget ? metaByTarget.get(conn.resolvedTarget) : undefined;
    if (!conn.resolvedTarget || !meta) return { streaming: false };
    return {
      streaming: true,
      stream: { codec: meta.codec, width: meta.width, height: meta.height },
    };
  };

  /** 目标解析或流信息变化后，向该连接的视频会话重投状态（会话据此先发流信息帧）。 */
  const notifyConnection = (conn: Connection): void => {
    conn.onStatus.fire(statusForConnection(conn));
  };

  /** 应用新的解析目标：退订旧目标、订阅新目标并重投状态。 */
  const applyResolvedTarget = (conn: Connection, key: string): void => {
    const next = resolveTarget(conn);
    if (next === conn.resolvedTarget) {
      notifyConnection(conn);
      return;
    }
    const previous = conn.resolvedTarget;
    conn.resolvedTarget = next;
    if (previous) {
      try {
        postControl({ requestId: randomUUID(), op: "unsubscribe", target: previous });
      } catch (error) {
        logger.warn("browser preview unsubscribe failed", {
          errorName: error instanceof Error ? error.name : typeof error,
        });
      }
    }
    if (next) {
      try {
        postControl({ requestId: randomUUID(), op: "subscribe", target: next });
      } catch (error) {
        logger.warn("browser preview subscribe failed", {
          errorName: error instanceof Error ? error.name : typeof error,
        });
      }
    }
    notifyConnection(conn);
  };

  const handleStatus = (message: HostBrowserPreviewStatusMessage): void => {
    status = { tabs: message.tabs, lastOperatedTabId: message.lastOperatedTabId };
    // 标签事实变化即清理死目标残留的流信息：否则标签被关后连接仍以旧 meta
    // 误报"有流"，观看端冻在最后一帧且不退订（spec：宿主残留的死目标流信息同步清理）。
    const liveTabIds = new Set(message.tabs.map((tab) => tab.tabId));
    for (const tabId of Array.from(metaByTarget.keys())) {
      if (!liveTabIds.has(tabId)) metaByTarget.delete(tabId);
    }
    onDidChangeStatus.fire(status);
    for (const [key, entry] of connections) {
      applyResolvedTarget(entry.conn, key);
    }
  };

  const handleFrame = (message: HostBrowserPreviewFrameMessage): void => {
    if (message.meta) {
      metaByTarget.set(message.tabId, message.meta);
    }
    for (const entry of connections.values()) {
      const conn = entry.conn;
      if (conn.resolvedTarget !== message.tabId) continue;
      // 携带流信息的帧先更新 meta 并重投状态，保证会话先发流信息帧再发画面帧。
      if (message.meta) notifyConnection(conn);
      conn.onVideo.fire([message.seq, message.keyframe, message.payload]);
    }
  };

  const createConnection = (key: string, target: string | null): BrowserPreviewConnection => {
    // 同 key 重复创建先关旧连接，保证一条观看连接只有一个订阅。
    connections.get(key)?.close();
    ensureFactsRegistration();
    const conn: Connection = {
      target,
      resolvedTarget: null,
      onVideo: new Emitter<[number, boolean, Uint8Array]>(),
      onStatus: new Emitter<VideoStreamStatus>(),
    };
    const close = (): void => {
      if (connections.get(key)?.conn !== conn) return;
      connections.delete(key);
      const previous = conn.resolvedTarget;
      conn.resolvedTarget = null;
      if (previous) {
        try {
          postControl({ requestId: randomUUID(), op: "unsubscribe", target: previous });
        } catch {
          // 关闭路径的退订失败不影响资源回收；main 侧由进程退出兜底。
        }
      }
      conn.onVideo.dispose();
      conn.onStatus.dispose();
    };
    const entry: ConnectionEntry = { conn, close };
    connections.set(key, entry);
    applyResolvedTarget(conn, key);
    return {
      target,
      service: {
        getStatus: async () => statusForConnection(conn),
        openStream: async () => {
          if (conn.resolvedTarget) return;
          // 会话启动时尚无可看标签：等下一次标签事实到达再解析订阅。
          applyResolvedTarget(conn, key);
        },
        closeStream: async () => {
          close();
        },
        requestIdr: async () => {
          // 浏览器帧每帧独立完整，无需关键帧重同步。
        },
        onVideo: conn.onVideo.event,
        onDidChangeStatus: conn.onStatus.event,
      },
      close,
    };
  };

  return {
    service: {
      getStatus: async () => {
        // 远端查看状态即触发登记：入口按标签事实出现，观看连接要等入口出现后才建立。
        ensureFactsRegistration();
        return status;
      },
      onDidChangeStatus: (listener) => {
        ensureFactsRegistration();
        return onDidChangeStatus.event(listener);
      },
      // 参数真值在主进程采集桥：查询/应用/恢复默认都转发并等回执；应用前先在
      // 宿主侧按共享层校验口拒绝越界值，不发无效请求。
      getCaptureConfig: () => requestCaptureConfig("get-capture-config"),
      applyCaptureConfig: (config) => {
        const parsed = parseBrowserPreviewCaptureConfig(config);
        if (!parsed) {
          return Promise.reject(new Error("capture config out of range"));
        }
        return requestCaptureConfig("apply-capture-config", parsed);
      },
      resetCaptureConfig: () => requestCaptureConfig("reset-capture-config"),
    },
    createConnection,
    handleFrame,
    handleStatus,
    handleCaptureConfigResult: (message: HostBrowserPreviewCaptureConfigResultMessage) => {
      settleCaptureConfig(message.requestId, message);
    },
    dispose() {
      for (const entry of connections.values()) {
        entry.close();
      }
      connections.clear();
      metaByTarget.clear();
      // 宿主退出时未决的参数请求明确失败，不留挂着不落的调用方。
      for (const requestId of Array.from(pendingCaptureConfig.keys())) {
        settleCaptureConfig(requestId, null);
      }
      onDidChangeStatus.dispose();
    },
  };
}

/** 生成一条观看连接的连接键（HTTP 请求 / WebRTC 通道各一次）。 */
export function createBrowserPreviewConnectionKey(prefix: string): string {
  return `${prefix}:${randomUUID()}`;
}
