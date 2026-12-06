import type { RuntimeTaskRegistry } from "../../runtime-task/registry.js";

const MAX_TASKS = 20;
const MAX_DESCRIPTION_LENGTH = 160;

export function formatGoalBackgroundTaskEvidence(
  registry: RuntimeTaskRegistry,
  branchGeneration: number,
): string | undefined {
  const tasks = Object.values(registry.all())
    .filter((task) => task.isBackgrounded && task.branchGeneration === branchGeneration)
    .sort(
      (a, b) =>
        Number(b.status === "running") - Number(a.status === "running") ||
        (b.completedAt ?? b.startedAt).getTime() - (a.completedAt ?? a.startedAt).getTime(),
    )
    .slice(0, MAX_TASKS)
    .map(({ taskId, type, status, description, exitCode }) => ({
      taskId,
      type,
      status,
      description: description.slice(0, MAX_DESCRIPTION_LENGTH),
      exitCode,
    }));
  return tasks.length > 0 ? JSON.stringify(tasks) : undefined;
}
