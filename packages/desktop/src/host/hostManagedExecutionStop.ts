import type { IZCodeAgentService } from "@zcode/services";
import {
  HostResponseTypes,
  type HostManagedExecutionStopRequestMessage,
  type HostManagedExecutionStopResultResponse,
  type ManagedExecutionStopOutcome,
} from "@zcode/shared";

interface CreateHostManagedExecutionStopResponderOptions {
  getAgentService:
    | (() => Pick<IZCodeAgentService, "stopManagedExecutionsV4"> | undefined)
    | undefined;
  getWorkspace:
    | (() => { workspacePath: string; workspaceIdentity?: string } | undefined)
    | undefined;
  postMessage: (message: HostManagedExecutionStopResultResponse) => void;
}

export interface HostManagedExecutionStopResponder {
  handleRequest(message: HostManagedExecutionStopRequestMessage): Promise<void>;
}

/**
 * 资源管理器受管执行终止的 Host 侧响应器。
 *
 * 与「停止后台工作」不同，这个请求只来自持有该目标的原 Host：
 * main 不会广播，因此这里没有「非归属 Host 回 done 空结果」的分支，
 * 也不做会话枚举确认——授权单位是登记簿里的那一次执行，不是会话是否还有后台工作。
 *
 * 目标不透明、原样透传：Host 不解析 `target`，也不能从 PID 或 workId 拼装它；
 * 实例身份的最终核验在 CLI 停止路径内部同步完成。
 */
export function createHostManagedExecutionStopResponder(
  options: CreateHostManagedExecutionStopResponderOptions,
): HostManagedExecutionStopResponder {
  const postResult = (message: HostManagedExecutionStopResultResponse): void => {
    try {
      options.postMessage(message);
    } catch {
      // 回帖失败只丢弃本轮，不能以未处理异常影响 Host 生命周期。
    }
  };

  return {
    async handleRequest(message) {
      const agentService = options.getAgentService?.();
      const workspace = options.getWorkspace?.();
      if (!agentService || !workspace) {
        postResult({
          type: HostResponseTypes.ManagedExecutionStopResult,
          requestId: message.requestId,
          status: "failed",
          error: "agent service unavailable",
        });
        return;
      }
      const target = {
        workspacePath: workspace.workspacePath,
        ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
        sessionId: message.sessionId,
      };
      try {
        // 请求体已由协议严格校验（非空、有界、逐项完整三元组），这里不再裁剪：
        // 丢弃调用方给的条目会把「目标不存在」静默变成成功。
        const outcomes = await agentService.stopManagedExecutionsV4({
          ...target,
          targets: message.targets.map((entry) => ({
            workId: entry.workId,
            target: entry.target,
          })),
        });
        const normalized: ManagedExecutionStopOutcome[] = outcomes.map((outcome) => ({
          workId: outcome.workId,
          outcome: outcome.outcome,
          ...(outcome.reasonCode ? { reasonCode: outcome.reasonCode } : {}),
        }));
        postResult({
          type: HostResponseTypes.ManagedExecutionStopResult,
          requestId: message.requestId,
          status: "done",
          results: normalized,
        });
      } catch (error) {
        postResult({
          type: HostResponseTypes.ManagedExecutionStopResult,
          requestId: message.requestId,
          status: "failed",
          ...(error instanceof Error && error.message ? { error: error.message } : {}),
        });
      }
    },
  };
}
