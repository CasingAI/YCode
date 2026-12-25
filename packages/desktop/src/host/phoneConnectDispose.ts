/** 窗口销毁时的 daemon 收尾：保留仍在投屏/被他人持有的 daemon，只让出桌面 Host 租约。 */
import {
  PHONE_CONNECT_HOST_CLIENT,
  type MirrorServeDaemon,
} from "@zcode/services/node";
import type { PhoneConnectStreamInfo } from "@zcode/services";
import type { PhoneConnectDaemonPorts } from "./phoneConnectPorts.js";
import { controlOwnerFromReply, projectDaemonReply } from "./phoneConnectProjection.js";
import { hostCommand } from "./phoneConnectServiceMethods.js";

export interface PhoneConnectDisposeContext {
  ports: PhoneConnectDaemonPorts;
  ownsDaemon: boolean;
  daemon: MirrorServeDaemon | null;
  daemonReachable: boolean;
  previousStream?: PhoneConnectStreamInfo;
  setDaemonRunning(available: boolean): void;
  closeStream(): Promise<void>;
  disposeListeners(): void;
  clearDaemon(): void;
}

export async function disposePhoneConnectRuntime(
  ctx: PhoneConnectDisposeContext,
): Promise<void> {
  ctx.setDaemonRunning(false);
  await ctx.closeStream();
  ctx.disposeListeners();
  const handle = ctx.ownsDaemon ? ctx.daemon : null;
  if (!handle && !ctx.daemonReachable) return;
  let keepDaemon = false;
  let statusOk = false;
  try {
    const reply = await ctx.ports.sendCommand(hostCommand("status"), 2_000);
    if (reply.ok === true) {
      statusOk = true;
      const projected = projectDaemonReply(reply, ctx.previousStream);
      const owner = controlOwnerFromReply(reply);
      keepDaemon =
        projected.streaming ||
        (owner !== undefined && owner !== null && owner !== PHONE_CONNECT_HOST_CLIENT);
    }
  } catch {
    // 探测失败按 daemon 不可用处理：自己 spawn 的实例走 shutdown/kill 清理。
  }
  if (!handle) {
    // 复用的外部 daemon 永不关闭；窗口退出时让出桌面 Host 的租约。
    if (statusOk) {
      try {
        await ctx.ports.sendCommand(hostCommand("lease-release"), 2_000);
      } catch {
        // 让出失败由 TTL 兜底。
      }
    }
    return;
  }
  if (keepDaemon) {
    // 仍在投屏或控制权属于其他 client：不掐断会话，只让出桌面 Host 的控制权。
    try {
      await ctx.ports.sendCommand(hostCommand("lease-release"), 2_000);
    } catch {
      // 让出失败不阻塞窗口销毁；租约由 TTL 兜底回收。
    }
  } else {
    try {
      await ctx.ports.sendCommand(hostCommand("shutdown"), 2_000);
    } catch {
      handle.kill();
    }
  }
  ctx.clearDaemon();
}
