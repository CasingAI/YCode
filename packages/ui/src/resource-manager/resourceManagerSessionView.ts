import type { ResourceUsageProcess } from "@zcode/shared";
import { roundPercent } from "./resourceUsageView.js";

/**
 * 会话页的派生视图（specs/resource-manager-ui.md）。
 *
 * 唯一来源是当前快照：这里只按 `sessionId` 聚合已有行，不缓存进程表，
 * 也不重新推断归属。`sessionId` 由 CLI 生成且全局唯一，因此按它分组不会把
 * 不同工作区或不同宿主的会话合并到一起；缺少该字段的行不进会话页。
 */

/** 一个已核验的可终止目标；键由 `sessionId` + `workId` 组成，用于在途去重 */
export interface ManagedExecutionTargetView {
  workId: string;
  /** 不透明实例标识，原样回传 */
  target: string;
}

export interface ResourceUsageSessionView {
  sessionId: string;
  sessionTitle?: string;
  archived: boolean;
  processCount: number;
  cpuPercent: number;
  memoryBytes: number;
  /** 组内是否有指标尚未采到 */
  hasUnsampled: boolean;
  /** 按 CPU 降序、内存降序、pid 升序 */
  processes: ResourceUsageProcess[];
  /** 点击时刻组内可终止目标，已去重；空数组表示该会话没有终止入口 */
  targets: ManagedExecutionTargetView[];
}

/** 目标在途状态键：同一目标跨页签、跨批量都只允许一个在途请求 */
export function managedTargetKey(sessionId: string, workId: string): string {
  return `${sessionId}\u0000${workId}`;
}

/** 从快照派生会话分组；没有会话标注的行不参与。 */
export function groupSessionUsage(
  processes: readonly ResourceUsageProcess[],
): ResourceUsageSessionView[] {
  const bySession = new Map<string, ResourceUsageSessionView>();
  for (const process of processes) {
    const sessionId = process.sessionId;
    if (!sessionId) continue;
    const existing = bySession.get(sessionId);
    if (!existing) {
      bySession.set(sessionId, {
        sessionId,
        ...(process.sessionTitle ? { sessionTitle: process.sessionTitle } : {}),
        archived: process.sessionArchived ?? false,
        processCount: 1,
        cpuPercent: roundPercent(process.cpuPercent),
        memoryBytes: process.memoryBytes,
        hasUnsampled: !process.sampled,
        processes: [process],
        targets: process.managedExecution
          ? [{ workId: process.managedExecution.workId, target: process.managedExecution.target }]
          : [],
      });
      continue;
    }
    existing.processCount += 1;
    existing.cpuPercent = roundPercent(existing.cpuPercent + process.cpuPercent);
    existing.memoryBytes += process.memoryBytes;
    existing.hasUnsampled ||= !process.sampled;
    existing.processes.push(process);
    // 归档是会话级事实：任一行标注即视为已归档，避免同会话行分散在不同分组里。
    if (process.sessionArchived) existing.archived = true;
    if (process.managedExecution) {
      const duplicate = existing.targets.some(
        (target) => target.workId === process.managedExecution?.workId,
      );
      if (!duplicate) {
        existing.targets.push({
          workId: process.managedExecution.workId,
          target: process.managedExecution.target,
        });
      }
    }
  }
  const sessions = [...bySession.values()];
  for (const session of sessions) {
    session.processes.sort(
      (left, right) =>
        right.cpuPercent - left.cpuPercent ||
        right.memoryBytes - left.memoryBytes ||
        left.pid - right.pid,
    );
  }
  // 资源大户排前面；同量级时已归档会话优先，便于先清理残留。
  return sessions.sort(
    (left, right) =>
      right.memoryBytes - left.memoryBytes ||
      right.cpuPercent - left.cpuPercent ||
      Number(right.archived) - Number(left.archived),
  );
}
