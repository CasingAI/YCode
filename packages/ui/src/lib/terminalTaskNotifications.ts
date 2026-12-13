import type { IPlatformService, TaskNotificationPayload } from "@zcode/shared";
import type { IntlInstance } from "@/i18n/index.js";
import { logger } from "@/logger.js";
import type { SessionsIndexStore } from "@/v4/sessionsIndexStore.js";
import { collectTerminalTaskNotificationPayloads } from "./taskNotificationOrchestrator.js";
import {
  awaitPendingTaskSeen,
  buildTaskReadWatermarkKey,
  isValidTerminalActivityVersion,
  resolveTerminalNotificationDecision,
  type TaskReadWatermarkQueryService,
} from "./taskReadWatermark.js";

type NotificationPlatform = Pick<IPlatformService, "showTaskNotification">;

export function isRendererForeground(): boolean {
  try {
    return typeof document !== "undefined" && document.hasFocus();
  } catch {
    return false;
  }
}

export function sendTaskNotification(
  platform: NotificationPlatform,
  payload: TaskNotificationPayload,
): void {
  try {
    platform.showTaskNotification(payload);
  } catch (error) {
    logger.warn("[task-notification] 触发平台通知失败", {
      status: payload.status,
      delivery: payload.delivery?.kind,
      error,
    });
  }
}

export function subscribeTerminalTaskNotifications(params: {
  store: SessionsIndexStore;
  platform: NotificationPlatform;
  service: TaskReadWatermarkQueryService | null | undefined;
  workspacePath: string;
  workspaceIdentity?: string;
  formatMessage: IntlInstance["formatMessage"];
}): () => void {
  const { store, platform, service, workspacePath, workspaceIdentity, formatMessage } = params;
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  let generation = 0;
  const unsubscribe = store.subscribe((online) => {
    if (!online) {
      // activate 可同步释放 ACK 前暂存的在线帧；随后的 live 通知不能取消刚发出的查询。
      if (store.getStatus() !== "live" || store.getState().logEpoch === null) generation++;
      return;
    }
    const currentGeneration = generation;
    const isCurrent = () => generation === currentGeneration;
    const { sessions } = store.getState();
    const payloads = collectTerminalTaskNotificationPayloads({
      previousBySessionId: online.previous,
      sessions: sessions.values(),
      deltas: online.payload.kind === "deltas" ? online.payload.deltas : undefined,
      formatMessage,
    });
    for (const payload of payloads) {
      const taskId = payload.taskId;
      const version = sessions.get(taskId)?.lastActivityAt;
      const terminalActivityAt = isValidTerminalActivityVersion(version) ? version : undefined;
      // 正文可能在同一帧先标为已读。已读只抑制弹窗，不能取消任一端的新完成音。
      sendTaskNotification(platform, {
        ...payload,
        delivery: { kind: "sound-only", workspaceKey, terminalActivityAt: terminalActivityAt ?? 0 },
      });
      if (isRendererForeground()) continue;

      const task = { taskId, workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) };
      void resolveTerminalNotificationDecision({
        ...task,
        terminalActivityAt,
        service,
        awaitPendingSeen: () => awaitPendingTaskSeen(buildTaskReadWatermarkKey(task)),
        isCurrent,
      }).then((decision) => {
        if (!isCurrent() || !decision.show || isRendererForeground()) return;
        if (decision.reason === "query_failed") {
          logger.warn("[task-notification] 读取跨端已读水位失败，保留系统通知");
        }
        sendTaskNotification(platform, { ...payload, delivery: { kind: "popup-only" } });
      });
    }
  });
  return () => {
    generation++;
    unsubscribe();
  };
}
