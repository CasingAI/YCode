import type { IZCodeAgentService, IZCodeTaskService } from "@zcode/services";
import type { IPlatformService } from "@zcode/shared";
import type { ZCodeTaskMeta } from "@zcode/shared";
import type { IntlInstance } from "@/i18n/index.js";
import type { ConfirmDialogRequest } from "@/store/confirmDialogStore.js";
import { getTaskListRowActivity, isTaskListRowActive } from "@/v4/taskListRowActivity.js";

/**
 * 归档运行中会话的知情闸门（docs/specs/archive-running-session-gate.md）。
 *
 * archiveTask 只做列表簿记，不停止任何后台进程；活跃会话直接归档会留下
 * "界面已归档、后台还在跑"的盲区。这里在展示层统一拦截，各归档入口共用同一决策。
 */
export type ArchiveGatePlan =
  | { kind: "archive-direct" }
  | { kind: "confirm-running"; hasBackgroundWork: boolean }
  | { kind: "confirm-background-only" };

/**
 * 按列表行 activity sidecar 判定归档闸门形态。
 * 没有 sidecar（sessions-index 尚未同步）按不活跃处理：闸门是知情增强，
 * 不能因数据缺席阻塞归档。
 */
export function resolveArchiveGatePlan(task: ZCodeTaskMeta): ArchiveGatePlan {
  const activity = getTaskListRowActivity(task);
  if (!activity || !isTaskListRowActive(task)) {
    return { kind: "archive-direct" };
  }
  const running = activity.phase === "prewarming" || activity.phase === "running";
  if (running) {
    return {
      kind: "confirm-running",
      hasBackgroundWork: activity.hasBackgroundWork === true,
    };
  }
  return { kind: "confirm-background-only" };
}

export type ArchiveGateOutcome = "archived" | "archived-with-retained-work" | "cancelled";

export interface ArchiveGateParams {
  task: ZCodeTaskMeta;
  remoteSessionId?: string | null;
  services: {
    zcodeTaskService: Pick<IZCodeTaskService, "stopGeneration">;
    zcodeAgentService: Pick<
      IZCodeAgentService,
      "sessionBackgroundWorksV4" | "cancelSessionBackgroundWorksV4"
    >;
  };
  /** 展示用标题；空标题由调用方解析为「未命名任务」前的原始值，这里统一兜底。 */
  taskTitle: string;
  formatMessage: IntlInstance["formatMessage"];
  requestChoice: (payload: ConfirmDialogRequest) => Promise<"confirm" | "cancel" | "dismiss">;
  onStopFailed: (message: string) => void;
  /** Web 等无桌面通知的平台允许缺席；缺席时只跳过通知，不影响归档。 */
  platform: Pick<IPlatformService, "showTaskNotification"> | null | undefined;
  /** 入口既有的归档动作（含各自归档后的列表清理）。 */
  archiveTask: () => Promise<unknown>;
}

export function sendBackgroundRetainedNotification(
  platform: Pick<IPlatformService, "showTaskNotification"> | null | undefined,
  formatMessage: IntlInstance["formatMessage"],
  params: { taskId: string; taskTitle: string },
): void {
  if (!platform?.showTaskNotification) {
    return;
  }
  const title = params.taskTitle.trim();
  platform.showTaskNotification({
    taskId: params.taskId,
    status: "background_retained",
    title: formatMessage({ id: "notification.backgroundRetainedTitle" }),
    body: formatMessage(
      { id: "notification.backgroundRetainedBody" },
      {
        taskTitle: title || formatMessage({ id: "taskList.untitled" }),
      },
    ),
  });
}

async function stopArchiveWork(params: ArchiveGateParams, running: boolean): Promise<boolean> {
  const { task, remoteSessionId, services } = params;
  const workspace = {
    workspacePath: task.workspacePath,
    ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
  };
  if (running) {
    await services.zcodeTaskService.stopGeneration({ ...workspace, taskId: task.taskId });
  }
  // 弹窗期间可能新增后台工作，不能用打开时的标记跳过查询，也不能把不支持当作空清单。
  const target = {
    ...workspace,
    sessionId: task.taskId,
    ...(remoteSessionId ? { remoteSessionId } : {}),
  };
  const result = await services.zcodeAgentService.sessionBackgroundWorksV4(target);
  if (result.kind !== "works") return false;
  const pending = new Set(
    result.works.filter((work) => work.status === "running").map((work) => work.workId),
  );
  if (!pending.size) return true;
  const outcomes = await services.zcodeAgentService.cancelSessionBackgroundWorksV4({
    ...target,
    workIds: [...pending],
  });
  // 批量接口会把单项异常结算为 failed；Promise 成功不代表所有目标均已取消。
  for (const { workId, outcome } of outcomes) {
    if (outcome !== "cancelled" || !pending.delete(workId)) return false;
  }
  return pending.size === 0;
}

export async function archiveTaskWithRunningGate(
  params: ArchiveGateParams,
): Promise<ArchiveGateOutcome> {
  const plan = resolveArchiveGatePlan(params.task);
  if (plan.kind === "archive-direct") {
    await params.archiveTask();
    return "archived";
  }
  const taskTitle = params.taskTitle.trim() || params.formatMessage({ id: "taskList.untitled" });
  const choice = await params.requestChoice({
    title: params.formatMessage({ id: "confirmDialog.archiveRunningTitle" }),
    description: params.formatMessage(
      {
        id:
          plan.kind === "confirm-running"
            ? "confirmDialog.archiveRunningDescription"
            : "confirmDialog.archiveBackgroundOnlyDescription",
      },
      { taskTitle },
    ),
    confirmLabel: params.formatMessage({ id: "confirmDialog.archiveStopAndArchive" }),
    cancelLabel: params.formatMessage({ id: "confirmDialog.archiveKeepRunning" }),
    showCloseButton: true,
    showKeyboardHints: false,
  });
  if (choice === "dismiss") return "cancelled";
  if (choice === "confirm") {
    const stopped = await stopArchiveWork(params, plan.kind === "confirm-running").catch(
      () => false,
    );
    if (!stopped) {
      params.onStopFailed(params.formatMessage({ id: "confirmDialog.archiveStopFailed" }));
      return "cancelled";
    }
  }
  await params.archiveTask();
  if (choice === "cancel" && (plan.kind === "confirm-background-only" || plan.hasBackgroundWork)) {
    sendBackgroundRetainedNotification(params.platform, params.formatMessage, {
      taskId: params.task.taskId,
      taskTitle,
    });
  }
  return choice === "cancel" ? "archived-with-retained-work" : "archived";
}
