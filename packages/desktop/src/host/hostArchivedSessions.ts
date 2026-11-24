import type { IZCodeTaskService } from "@zcode/services";

/**
 * Host 侧归档会话 id 缓存：资源采样给进程行标注 sessionArchived 用。
 *
 * 归档集合的所有者是任务索引 SQLite（archived=1 AND deleted=0）；Host 只缓存投影。
 * 刷新时机：懒触发 + 30 秒 TTL + workspace_task_list_changed 事件宽松失效——
 * 该事件不区分归档/取消归档/删除，全部重新拉取，避免在 Host 里维护第二份簿记。
 * 查询失败保留旧值：标注缺失（按未归档处理）好过整份采样失败。
 */

const ARCHIVED_IDS_TTL_MS = 30_000;

interface CreateHostArchivedSessionCacheOptions {
  getTaskService:
    | (() =>
        | Pick<
            IZCodeTaskService,
            "listArchivedTaskIds" | "onDynamicWorkspaceEvent"
          >
        | undefined)
    | undefined;
  getWorkspace:
    | (() => { workspacePath: string; workspaceIdentity?: string } | undefined)
    | undefined;
}

export interface HostArchivedSessionCache {
  isArchived(sessionId: string): boolean;
  dispose(): void;
}

export function createHostArchivedSessionCache(
  options: CreateHostArchivedSessionCacheOptions,
): HostArchivedSessionCache {
  let archivedIds: ReadonlySet<string> | undefined;
  let refreshInFlight: Promise<void> | null = null;
  let lastRefreshAt = 0;
  let unsubscribe: (() => void) | undefined;

  function ensureInvalidationSubscription(): void {
    if (unsubscribe) return;
    const taskService = options.getTaskService?.();
    const workspace = options.getWorkspace?.();
    if (!taskService || !workspace) return;
    try {
      const subscribe = taskService.onDynamicWorkspaceEvent({
        workspacePath: workspace.workspacePath,
        ...(workspace.workspaceIdentity
          ? { workspaceIdentity: workspace.workspaceIdentity }
          : {}),
      });
      const disposable = subscribe((event) => {
        // 宽松失效：任何 task 列表变化都重拉。归档/取消归档/删除共用该通道，
        // Host 不在此之外维护第二份归档簿记（多写入路径会漂移）。
        if (event.type === "workspace_task_list_changed") {
          lastRefreshAt = 0;
        }
      });
      unsubscribe =
        typeof disposable === "function"
          ? disposable
          : typeof disposable?.dispose === "function"
            ? () => disposable.dispose()
            : undefined;
    } catch {
      // 订阅失败只损失实时失效，TTL 到期仍会重拉。
    }
  }

  async function refresh(): Promise<void> {
    const taskService = options.getTaskService?.();
    const workspace = options.getWorkspace?.();
    if (!taskService || !workspace) return;
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = (async () => {
      try {
        const ids = await taskService.listArchivedTaskIds({
          workspacePath: workspace.workspacePath,
          ...(workspace.workspaceIdentity
            ? { workspaceIdentity: workspace.workspaceIdentity }
            : {}),
        });
        archivedIds = new Set(ids);
        lastRefreshAt = Date.now();
      } catch {
        // 保留旧值；下次采样再试。标注缺失按未归档处理，不阻断采样。
      } finally {
        refreshInFlight = null;
      }
    })();
    return refreshInFlight;
  }

  return {
    isArchived(sessionId: string): boolean {
      const now = Date.now();
      if (!archivedIds || now - lastRefreshAt >= ARCHIVED_IDS_TTL_MS) {
        ensureInvalidationSubscription();
        void refresh();
      }
      return archivedIds?.has(sessionId) ?? false;
    },
    dispose() {
      unsubscribe?.();
      unsubscribe = undefined;
      archivedIds = undefined;
    },
  };
}
