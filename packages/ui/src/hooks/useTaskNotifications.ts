import { useEffect, useRef } from "react";
import type { IPlatformService } from "@zcode/shared";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import { useServices } from "@/hooks/useServices.js";
import { useZCodeTaskService } from "@/hooks/useZCodeTaskService.js";
import type { IntlInstance } from "@/i18n/index.js";
import { collectPendingInteractionNotificationPayloads } from "@/lib/taskNotificationOrchestrator.js";
import { playSoundForStatus, prepareTerminalSounds } from "@/lib/taskNotificationSound.js";
import {
  isRendererForeground,
  sendTaskNotification,
  subscribeTerminalTaskNotifications,
} from "@/lib/terminalTaskNotifications.js";
import { useZCodeStore } from "@/store/StoreProvider.js";
import {
  acquireSessionsIndex,
  releaseSessionsIndex,
  type SessionsIndexScope,
} from "@/v4/sessionsIndexRegistry.js";

type FormatMessage = IntlInstance["formatMessage"];
type TaskNotificationPlatform = Pick<IPlatformService, "showTaskNotification">;

interface WorkspaceTerminalTaskNotificationsParams {
  workspacePath: string;
  workspaceIdentity?: string;
  endpointKey?: string | null;
  enabled: boolean;
  rpcReady: boolean;
  isDesktop: boolean;
  platform: TaskNotificationPlatform | null | undefined;
  formatMessage: FormatMessage;
}

interface PendingInteractionTaskNotificationsParams {
  snapshot: ConversationSnapshot | null;
  enabled: boolean;
  platform: TaskNotificationPlatform | null | undefined;
  formatMessage: FormatMessage;
}

export function useWorkspaceTerminalTaskNotifications({
  workspacePath,
  workspaceIdentity: rawWorkspaceIdentity,
  endpointKey: rawEndpointKey,
  enabled,
  rpcReady,
  isDesktop,
  platform,
  formatMessage,
}: WorkspaceTerminalTaskNotificationsParams): void {
  const { zcodeAgentService } = useServices();
  const workspaceIdentity = rawWorkspaceIdentity?.trim() || undefined;
  const endpointKey = rawEndpointKey?.trim() || undefined;
  const zcodeTaskService = useZCodeTaskService(
    workspacePath || undefined,
    endpointKey ?? null,
    workspaceIdentity ?? null,
  );
  const workspaceKey = workspaceIdentity ?? workspacePath;
  const soundEnabled = useZCodeStore((state) => state.notificationSoundEnabled);
  const completed = useZCodeStore((state) => state.notificationSoundMap.completed);
  const failed = useZCodeStore((state) => state.notificationSoundMap.failed);
  useEffect(() => {
    if (!enabled || !soundEnabled) return;
    return prepareTerminalSounds(!isDesktop);
  }, [enabled, soundEnabled, isDesktop, completed, failed]);

  useEffect(() => {
    if (!enabled || !rpcReady || !platform) return;
    const registryScope: SessionsIndexScope = {
      workspaceKey,
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      ...(endpointKey ? { endpointKey } : {}),
    };
    const store = acquireSessionsIndex(registryScope, zcodeAgentService);
    const unsubscribe = subscribeTerminalTaskNotifications({
      store,
      platform,
      formatMessage,
      service: zcodeTaskService,
      workspacePath,
      workspaceIdentity,
    });
    return () => {
      unsubscribe();
      releaseSessionsIndex(registryScope, store);
    };
  }, [
    enabled,
    endpointKey,
    formatMessage,
    platform,
    rpcReady,
    workspaceIdentity,
    workspaceKey,
    workspacePath,
    zcodeAgentService,
    zcodeTaskService,
  ]);
}

/**
 * 当前 conversation snapshot 的阻塞交互通知。
 *
 * 首个 snapshot 只作为基线，避免订阅历史/恢复 replayable snapshot 时重放旧权限弹窗通知；
 * 后续新增 interactionId 才发通知，重复 pending 不会刷屏。
 */
export function usePendingInteractionTaskNotifications({
  snapshot,
  enabled,
  platform,
  formatMessage,
}: PendingInteractionTaskNotificationsParams): void {
  const seenRef = useRef<{ sessionId: string; seenRequestIds: Set<string> } | null>(null);

  useEffect(() => {
    if (!enabled || !snapshot) {
      seenRef.current = null;
      return;
    }

    const currentRequestIds = snapshot.pendingInteractions.map(
      (interaction) => interaction.interactionId,
    );
    const currentSeen = seenRef.current;
    if (!currentSeen || currentSeen.sessionId !== snapshot.sessionId) {
      seenRef.current = {
        sessionId: snapshot.sessionId,
        seenRequestIds: new Set(currentRequestIds),
      };
      return;
    }

    if (platform) {
      const payloads = collectPendingInteractionNotificationPayloads({
        snapshot,
        seenRequestIds: currentSeen.seenRequestIds,
        formatMessage,
      });
      for (const payload of payloads) {
        if (isRendererForeground()) {
          if (payload.status === "permission_request" || payload.status === "elicitation_request") {
            void playSoundForStatus(payload.status);
          }
        } else {
          sendTaskNotification(platform, payload);
        }
      }
    }

    for (const requestId of currentRequestIds) {
      currentSeen.seenRequestIds.add(requestId);
    }
  }, [enabled, formatMessage, platform, snapshot]);
}
