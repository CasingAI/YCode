import type { IZCodeAgentService } from "@zcode/services";
import {
  HostResponseTypes,
  type HostSessionBackgroundWorksCleanupRequestMessage,
  type HostSessionBackgroundWorksCleanupResultResponse,
} from "@zcode/shared";

interface CreateHostSessionBackgroundWorkResponderOptions {
  getAgentService:
    | (() =>
        | Pick<
            IZCodeAgentService,
            "sessionBackgroundWorksV4" | "cancelSessionBackgroundWorksV4"
          >
        | undefined)
    | undefined;
  getWorkspace:
    | (() => { workspacePath: string; workspaceIdentity?: string } | undefined)
    | undefined;
  postMessage: (message: HostSessionBackgroundWorksCleanupResultResponse) => void;
}

export interface HostSessionBackgroundWorkResponder {
  handleRequest(message: HostSessionBackgroundWorksCleanupRequestMessage): Promise<void>;
}

/**
 * 资源管理器「停止后台工作 / 一键清理」的 Host 侧响应器。
 *
 * 清理 = 请求结算，不是裸杀进程：先在 CLI 进程内枚举运行中后台工作（零 hydrate 快照），
 * 再逐项经 cancelBackgroundWork 命令链路结算；CLI 回 ACK 后逐项汇报 outcome。
 * workIds 省略 = 该会话全部运行中后台工作（一键清理）；显式列表 = 停止单项。
 * 成功和失败都必须显式回帖；一次请求一轮，不排队、不去重（requestId 由 main 关联）。
 */
export function createHostSessionBackgroundWorkResponder(
  options: CreateHostSessionBackgroundWorkResponderOptions,
): HostSessionBackgroundWorkResponder {
  const postResult = (
    message: HostSessionBackgroundWorksCleanupResultResponse,
  ): void => {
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
          type: HostResponseTypes.SessionBackgroundWorksCleanupResult,
          requestId: message.requestId,
          status: "failed",
          error: "agent service unavailable",
        });
        return;
      }
      const target = {
        workspacePath: workspace.workspacePath,
        ...(workspace.workspaceIdentity
          ? { workspaceIdentity: workspace.workspaceIdentity }
          : {}),
        sessionId: message.sessionId,
      };
      let workIds = message.workIds;
      try {
        const works = await agentService.sessionBackgroundWorksV4(target);
        if (works.kind !== "works") {
          postResult({
            type: HostResponseTypes.SessionBackgroundWorksCleanupResult,
            requestId: message.requestId,
            status: works.kind,
          });
          return;
        }
        // 归属判断：枚举为空说明该会话不在本 Host 的 workspace——main 会把清理请求
        // 广播给全部存活 Host，非归属 Host 必须回 done 空结果而不是盲发 cancel。
        if (works.works.length === 0) {
          postResult({
            type: HostResponseTypes.SessionBackgroundWorksCleanupResult,
            requestId: message.requestId,
            status: "done",
            results: [],
          });
          return;
        }
        // 一键清理以枚举结果为准；显式 workIds（停止单项）只提交本会话枚举命中的项，
        // 未命中的项回业务拒绝，用户能看到「已不存在」而非假成功。
        const enumeratedIds = new Set(works.works.map((work) => work.workId));
        if (!workIds) {
          workIds = [...enumeratedIds];
        } else if (workIds.some((workId) => !enumeratedIds.has(workId))) {
          workIds = workIds.filter((workId) => enumeratedIds.has(workId));
        }
        if (workIds.length === 0) {
          postResult({
            type: HostResponseTypes.SessionBackgroundWorksCleanupResult,
            requestId: message.requestId,
            status: "done",
            results: [],
          });
          return;
        }
        const outcomes = await agentService.cancelSessionBackgroundWorksV4({
          ...target,
          workIds,
        });
        postResult({
          type: HostResponseTypes.SessionBackgroundWorksCleanupResult,
          requestId: message.requestId,
          status: "done",
          results: outcomes,
        });
      } catch (error) {
        postResult({
          type: HostResponseTypes.SessionBackgroundWorksCleanupResult,
          requestId: message.requestId,
          status: "failed",
          ...(error instanceof Error && error.message ? { error: error.message } : {}),
        });
      }
    },
  };
}
