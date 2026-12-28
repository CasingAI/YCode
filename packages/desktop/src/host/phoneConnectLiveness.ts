/**
 * 手机互联 daemon 的存活感知（宿主侧定时器集合）：
 *
 * - 租约心跳：daemon 可达期间每 10 秒刷新 `last_seen`（TTL 30s），同时盯
 *   控制权归属——JSVM 自动拉起的 daemon 没有 spawn 句柄，AI 拿/放控制权只能
 *   在心跳的 `status` 回复里被看见（规格「AI 操作手机侧边 Tab」的感知链路）。
 *   心跳本身不 publish，归属变化交给调用方走既有 refreshFromDaemon（epoch 防串台）。
 * - 外部守望：host 未感知 daemon 时（JSVM 自动拉起、用户手工启动或面板重启后
 *   daemon 仍在）每 3 秒看一次端点文件；可达即回调调用方，由它走 refreshFromDaemon
 *   复用外部实例。已感知 daemon 时 tick 直接短路，零开销。
 *
 * 两个定时器都 unref，不拖住宿主进程退出。
 */
import type { PhoneConnectDaemonPorts } from "./phoneConnectPorts.js";
import { controlOwnerFromReply } from "./phoneConnectProjection.js";
import { hostCommand } from "./phoneConnectServiceMethods.js";
import { pingPhoneConnectDaemon } from "./phoneConnectDaemonProbe.js";
import { createServiceLogger } from "@zcode/services/node";

const logger = createServiceLogger("phone-connect");

/** 租约心跳间隔；测试可经 runtime 选项注入更短值。 */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;
/** 外部 daemon 守望间隔；0 表示关闭守望（测试用）。 */
export const DEFAULT_DAEMON_WATCH_INTERVAL_MS = 3_000;

function unrefTimer(timer: ReturnType<typeof setInterval>): void {
  (timer as { unref?: () => void }).unref?.();
}

export interface PhoneConnectLivenessDeps {
  ports: PhoneConnectDaemonPorts;
  /** `status`/控制命令超时（daemon 侧同款上限）。 */
  commandTimeoutMs: number;
  heartbeatIntervalMs: number;
  daemonWatchIntervalMs: number;
  /** 宿主已销毁：心跳与守望全部静默停手。 */
  isDisposed(): boolean;
  /** daemon 是否可达（daemonRunning）：心跳的启用条件。 */
  isDaemonReachable(): boolean;
  /** 当前已发布投影的控制权归属（undefined 与 null 归一成 null）。 */
  getPublishedControlOwner(): string | null;
  /** 心跳发现归属变化：调用方走既有 refreshFromDaemon 发布，心跳自身不 publish。 */
  onControlOwnerChanged(): void;
  /** 守望 tick 前置：已销毁 / 已感知 daemon / ensure 进行中则跳过。 */
  mayWatchTick(): boolean;
  /** ping 往返后的二次校验：期间可能已感知 daemon 或销毁。 */
  watchStillValid(): boolean;
  /** 守望发现外部 mirror-serve daemon（端点可达）。 */
  onExternalDaemonDiscovered(): void;
}

export interface PhoneConnectLiveness {
  startHeartbeat(): void;
  stopHeartbeat(): void;
  /** 停掉心跳与守望定时器（宿主销毁时调用；不影响 daemon 进程本身）。 */
  dispose(): void;
}

export function createPhoneConnectLiveness(deps: PhoneConnectLivenessDeps): PhoneConnectLiveness {
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatInFlight = false;
  let daemonWatchTimer: ReturnType<typeof setInterval> | null = null;

  function stopHeartbeat(): void {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  async function sendHeartbeat(): Promise<void> {
    if (deps.isDisposed() || !deps.isDaemonReachable() || heartbeatInFlight) return;
    heartbeatInFlight = true;
    try {
      const reply = await deps.ports.sendCommand(
        hostCommand("status"),
        deps.commandTimeoutMs,
      );
      const owner = controlOwnerFromReply(reply) ?? null;
      if (!deps.isDisposed() && owner !== deps.getPublishedControlOwner()) {
        deps.onControlOwnerChanged();
      }
    } catch {
      // daemon 死亡由 child exit 回调或下一次命令暴露；心跳失败保持静默。
    } finally {
      heartbeatInFlight = false;
    }
  }

  function startHeartbeat(): void {
    if (heartbeatTimer !== null || deps.isDisposed() || !deps.isDaemonReachable()) return;
    if (deps.heartbeatIntervalMs <= 0) return;
    const timer = setInterval(() => {
      void sendHeartbeat();
    }, deps.heartbeatIntervalMs);
    unrefTimer(timer);
    heartbeatTimer = timer;
  }

  // 守望 tick：端点可达说明有 daemon 在跑（自己 spawn 的之外），交调用方复用。
  async function watchExternalDaemon(): Promise<void> {
    if (!deps.mayWatchTick()) return;
    if (!(await pingPhoneConnectDaemon(deps.ports))) return;
    if (!deps.watchStillValid()) return;
    logger.info("守望发现外部 mirror-serve daemon（端点可达）");
    deps.onExternalDaemonDiscovered();
  }

  if (deps.daemonWatchIntervalMs > 0) {
    const watchTimer = setInterval(() => {
      void watchExternalDaemon();
    }, deps.daemonWatchIntervalMs);
    unrefTimer(watchTimer);
    daemonWatchTimer = watchTimer;
  }

  return {
    startHeartbeat,
    stopHeartbeat,
    dispose(): void {
      stopHeartbeat();
      if (daemonWatchTimer !== null) {
        clearInterval(daemonWatchTimer);
        daemonWatchTimer = null;
      }
    },
  };
}
