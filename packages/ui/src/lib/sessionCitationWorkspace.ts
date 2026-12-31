// 会话引用反查：sessionId → (workspacePath, workspaceIdentity)
// （docs/specs/assistant-session-citation.md「跳转范围」）。
//
// 纯函数 + 注入 items：本模块不碰 store、索引 hook 与 DOM，可直接单测。
// 反查只在本地已加载的会话索引里做，不做跨 Host 查询、不新增协议。
export interface SessionCitationWorkspace {
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface SessionCitationWorkspaceCandidate {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface SessionCitationTaskMetaLike {
  taskId: string;
  workspacePath?: string;
  workspaceIdentity?: string;
}

/**
 * 合并旧 taskListCache 与 V4 全局任务查询缓存作为反查候选。
 * V4 任务列表迁移后旧缓存常为空，只扫旧缓存会漏掉其他工作区的已加载会话。
 */
export function collectSessionCitationWorkspaceCandidates(params: {
  legacyTasks?: readonly SessionCitationTaskMetaLike[] | null;
  legacyWorkspacePath?: string;
  taskMetaByEntityKey?: Readonly<Record<string, SessionCitationTaskMetaLike>>;
}): SessionCitationWorkspaceCandidate[] {
  const candidates: SessionCitationWorkspaceCandidate[] = [];
  for (const task of params.legacyTasks ?? []) {
    const workspacePath = task.workspacePath ?? params.legacyWorkspacePath;
    if (!workspacePath) continue;
    candidates.push({
      taskId: task.taskId,
      workspacePath,
      ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
    });
  }
  for (const task of Object.values(params.taskMetaByEntityKey ?? {})) {
    if (!task.workspacePath) continue;
    candidates.push({
      taskId: task.taskId,
      workspacePath: task.workspacePath,
      ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
    });
  }
  return candidates;
}

/**
 * 从已加载的会话索引 items 里找 sessionId 所属的工作区。
 * 同一 sessionId 在多个 authority 下重复时优先返回与当前工作区同 key 的那条；
 * 都不匹配时返回第一条；找不到返回 null（调用方回退当前工作区）。
 */
export function resolveSessionCitationWorkspace(
  items: readonly SessionCitationWorkspaceCandidate[],
  sessionId: string,
  current?: { workspacePath: string; workspaceIdentity?: string },
): SessionCitationWorkspace | null {
  const target = sessionId.trim();
  if (!target) return null;
  let fallback: SessionCitationWorkspace | null = null;
  for (const item of items) {
    if (item.taskId !== target) continue;
    const candidate: SessionCitationWorkspace = {
      workspacePath: item.workspacePath,
      ...(item.workspaceIdentity ? { workspaceIdentity: item.workspaceIdentity } : {}),
    };
    if (!fallback) fallback = candidate;
    if (
      current &&
      item.workspacePath === current.workspacePath &&
      (item.workspaceIdentity ?? "") === (current.workspaceIdentity ?? "")
    ) {
      return candidate;
    }
  }
  return fallback;
}
