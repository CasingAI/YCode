/**
 * 桌面 Host 用 daemon `status` 回复刷新会话事实（含 Stopped 异常结束去重与
 * 状态 epoch 防护）。纯依赖注入，不直接持有 runtime 状态。
 */
import { createServiceLogger } from "@zcode/services/node";
import type { PhoneConnectStatus } from "@zcode/services";
import type { PhoneConnectDaemonPorts } from "./phoneConnectPorts.js";
import { projectDaemonReply, sessionStopFailure } from "./phoneConnectProjection.js";
import { hostCommand } from "./phoneConnectServiceMethods.js";

const logger = createServiceLogger("phone-connect");

export interface PhoneConnectRefreshContext {
  ports: PhoneConnectDaemonPorts;
  isDisposed(): boolean;
  getEpoch(): number;
  nextRequestSeq(): number;
  shouldDiscard(requestSeq: number): boolean;
  markApplied(requestSeq: number): void;
  isDaemonRunning(): boolean;
  setDaemonRunning(available: boolean): void;
  retryStream(): void;
  getStatus(): PhoneConnectStatus;
  getLastStopSeq(): number | null;
  setLastStopSeq(seq: number | null): void;
  publish(next: PhoneConnectStatus): PhoneConnectStatus;
}

export async function refreshPhoneConnectStatus(
  ctx: PhoneConnectRefreshContext,
): Promise<PhoneConnectStatus> {
  const version = ctx.getEpoch();
  const requestSeq = ctx.nextRequestSeq();
  try {
    const reply = await ctx.ports.sendCommand(hostCommand("status"));
    if (ctx.isDisposed() || version !== ctx.getEpoch() || ctx.shouldDiscard(requestSeq)) {
      return ctx.getStatus();
    }
    if (reply.ok !== true) {
      return ctx.getStatus();
    }
    ctx.markApplied(requestSeq);
    // status 有应答说明 daemon 可达：完成兜底启用心跳。
    if (ctx.isDaemonRunning() === false) ctx.setDaemonRunning(true);
    // 状态刷新是 watcher socket 的自愈时机：面板先开、daemon 后起（连接优先
    // 面板的标准时序），或 daemon 重启换端口后，订阅意愿仍在时在这里补连。
    ctx.retryStream();
    const status = ctx.getStatus();
    const projection = projectDaemonReply(
      reply,
      status.stream,
      status.streamConfig,
      status.display,
    );
    const stopFailure = projection.streaming ? undefined : sessionStopFailure(reply);
    if (stopFailure) {
      let lastStopSeq = ctx.getLastStopSeq();
      if (stopFailure.seq !== null && lastStopSeq !== null && stopFailure.seq < lastStopSeq) {
        // state_seq 回退 = 换了新 daemon（计数从 0 重来）：旧去重记录作废，
        // 否则新实例的 Stopped 可能恰好撞上旧序号被当成「已报过」。
        lastStopSeq = null;
        ctx.setLastStopSeq(null);
      }
      const alreadyReported = stopFailure.seq !== null && stopFailure.seq === lastStopSeq;
      if (!alreadyReported) {
        if (stopFailure.seq !== null) ctx.setLastStopSeq(stopFailure.seq);
        return ctx.publish({
          state: "error",
          streaming: false,
          errorCode: "command-failed",
          error: stopFailure.reason,
        });
      }
    }
    // 不 spread 旧 status：错误态里的 errorCode/error 不能被带进 running
    // 投影（错误只在 state==="error" 时有效）。
    return ctx.publish({ state: "running", ...projection });
  } catch (cause: unknown) {
    logger.warn("status 查询失败", {
      message: cause instanceof Error ? cause.message : String(cause),
    });
    return ctx.getStatus();
  }
}
