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

export type ArchiveGateOutcome =
  | "archived"
  | "archived-with-retained-work"
  | "cancelled";

export interface ArchiveGateParams {
  task: ZCodeTaskMeta;
  taskId: string;
  /** 展示用标题；空标题由调用方解析为「未命名任务」前的原始值，这里统一兜底。 */
  taskTitle: string;
  formatMessage: IntlInstance["formatMessage"];
  requestChoice: (payload: ConfirmDialogRequest) => Promise<"confirm" | "cancel" | "dismiss">;
  requestConfirmation: (payload: ConfirmDialogRequest) => Promise<boolean>;
  /** Web 等无桌面通知的平台允许缺席；缺席时只跳过通知，不影响归档。 */
  platform: Pick<IPlatformService, "showTaskNotification"> | null | undefined;
  /** 入口既有的归档动作（含各自归档后的列表清理）。 */
  archiveTask: () => Promise<unknown>;
  /** 回合在跑时的停止动作；失败不阻断归档。 */
  stopGeneration?: () => Promise<unknown>;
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
        taskTitle:
          title || formatMessage({ id: "taskList.untitled" }),
      },
    ),
  });
}

/**
 * 归档编排：按闸门形态结算确认框，执行归档与残留通知。
 * 三出口映射（confirm-running）：confirm=停止并归档、cancel=归档并保留运行、dismiss=取消。
 */
export async function archiveTaskWithRunningGate(
  params: ArchiveGateParams,
): Promise<ArchiveGateOutcome> {
  const plan = resolveArchiveGatePlan(params.task);
  if (plan.kind === "archive-direct") {
    await params.archiveTask();
    return "archived";
  }

  const taskTitle =
    params.taskTitle.trim() || params.formatMessage({ id: "taskList.untitled" });

  if (plan.kind === "confirm-background-only") {
    const confirmed = await params.requestConfirmation({
      title: params.formatMessage({ id: "confirmDialog.archiveRunningTitle" }),
      description: params.formatMessage(
        { id: "confirmDialog.archiveBackgroundOnlyDescription" },
        { taskTitle },
      ),
      confirmLabel: params.formatMessage({ id: "taskList.archive" }),
    });
    if (!confirmed) {
      return "cancelled";
    }
    await params.archiveTask();
    sendBackgroundRetainedNotification(params.platform, params.formatMessage, {
      taskId: params.taskId,
      taskTitle,
    });
    return "archived-with-retained-work";
  }

  const choice = await params.requestChoice({
    title: params.formatMessage({ id: "confirmDialog.archiveRunningTitle" }),
    description: params.formatMessage(
      { id: "confirmDialog.archiveRunningDescription" },
      { taskTitle },
    ),
    confirmLabel: params.formatMessage({ id: "confirmDialog.archiveStopAndArchive" }),
    cancelLabel: params.formatMessage({ id: "confirmDialog.archiveKeepRunning" }),
  });
  if (choice === "dismiss") {
    return "cancelled";
  }
  if (choice === "confirm") {
    if (params.stopGeneration) {
      try {
        await params.stopGeneration();
      } catch {
        // 停止失败不阻断归档：运行事实以 sessions-index 为准，归档本身是簿记动作。
      }
    }
    await params.archiveTask();
    if (plan.hasBackgroundWork) {
      sendBackgroundRetainedNotification(params.platform, params.formatMessage, {
        taskId: params.taskId,
        taskTitle,
      });
    }
    return "archived";
  }
  await params.archiveTask();
  // 通知条件与 spec 一致：归档后仍挂有后台工作才发；仅回合在跑的会话
  // 由既有终态通知链路覆盖，不在这里重复提醒。
  if (plan.hasBackgroundWork) {
    sendBackgroundRetainedNotification(params.platform, params.formatMessage, {
      taskId: params.taskId,
      taskTitle,
    });
  }
  return "archived-with-retained-work";
}
