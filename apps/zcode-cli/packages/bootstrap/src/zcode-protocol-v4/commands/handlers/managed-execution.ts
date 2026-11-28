// 受管执行终止命令组：stopManagedExecution。
//
// 资源管理器「会话」页签的单项/批量终止入口。与 cancelBackgroundWork 的区别是语义：
// - 只停「执行器确认过、仍持有自己 Windows Job 的那一次执行」，不按 PID、不 taskkill；
// - 目标来自同一轮采样，逐项携带 workId + 实例标识，停止前同步复核（无 await 间隙）；
// - 不触发冷会话恢复，也不要求会话仍 resident：目标只存在于活着的执行器登记簿里，
//   登记簿自带 sessionId 归属，冷恢复出来的 runtime 不可能持有该执行。
//
// 逐项结论：目标不是本进程受管执行（旧版本、非后台 Bash、已注销）回 unsupported，
// 身份或存活已不成立回 stale；两者都不是失败，UI 据此把该行当「已结束」收口。
import type {
  CommandEnvelope,
  CommandPayloadMap,
  CommandResult,
} from "@zcode/shared/zcode-protocol-v4";
import { stopManagedExecution } from "@zcode/adapters";
import type { V4CommandCoreHost } from "../types.js";

/**
 * stopManagedExecution：逐项送入登记簿的同步停止路径。
 *
 * 逐项串行，保持与 CommandInbox 的会话串行语义一致，也让逐项结果的顺序与请求一致。
 * 不调用 requireRecord：命令的授权单位是「登记簿里那一次执行」，不是会话是否仍驻留。
 */
async function stopManagedExecutionCommand(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["stopManagedExecution"];
  const sessionId = envelope.sessionId;
  if (sessionId === null) {
    // 索引层已按 proto.sessionNotFound 拒绝空 sessionId；这里只做类型收窄。
    return undefined;
  }
  const results: Array<{
    workId: string;
    outcome: "accepted" | "stale" | "unsupported";
  }> = [];
  for (const target of payload.targets) {
    const outcome = stopManagedExecution({
      sessionId,
      workId: target.workId,
      instance: target.target,
    });
    results.push({ workId: outcome.workId, outcome: outcome.outcome });
  }
  host.logger?.info?.("v4 stopManagedExecution settled", {
    event: "zcode_protocol.v4.managed_execution_stop",
    sessionId,
    accepted: results.filter((entry) => entry.outcome === "accepted").length,
    stale: results.filter((entry) => entry.outcome === "stale").length,
    unsupported: results.filter((entry) => entry.outcome === "unsupported").length,
  });
  return { type: "stopManagedExecution", results };
}

export const managedExecutionHandlers = {
  stopManagedExecution: stopManagedExecutionCommand,
};
