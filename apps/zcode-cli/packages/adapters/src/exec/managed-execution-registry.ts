/**
 * 受管执行登记簿（资源管理器终止入口，docs/specs/resource-manager-process-session-attribution.md）。
 *
 * 「受管执行」= 本次 CLI 执行器正在跑、仍可取消、且仍持有它自己那个 Windows 执行 Job 的一次
 * 后台 Bash 执行。登记簿只服务两件事：
 * - 告诉 Host/资源管理器「这一行是不是可以单独终止」（listManagedExecutions）；
 * - 收到停止请求时，同步复核后再停那一次执行（stopManagedExecution）。
 *
 * 边界：
 * - 只在 CLI 进程内存活，不落盘；执行结算即注销。
 * - 只登记后台 Bash；前台执行、通用 hook、MCP、插件与 Host 自身不在此列。
 * - 终止单位是「一次执行及其受管派生树」，不是会话，也不继承给执行树中的任意子进程。
 * - 停止前必须重新核对实例标识；PID 会被复用，PID 相等不等于同一个进程。
 */
import { readWindowsProcessStartTimeSync } from "./windows-process-start-time.js";

/** 一个可终止目标的公开形状（进 `process/childProcesses`）。不携带任何会话内容。 */
export interface ManagedExecutionTarget {
  sessionId: string;
  /** 后台工作 id（≡ CLI taskId） */
  workId: string;
  /** 执行根进程 pid；只用于匹配采样行，不构成终止授权。 */
  pid: number;
  /** 根进程实例标识（Windows 进程创建时间，与采样同源编码）。 */
  instance: string;
}

/** 停止请求的逐项结论。 */
export type ManagedExecutionStopOutcome =
  | { outcome: "accepted"; workId: string }
  /** 目标已退出、已被停止或身份不再匹配：无需（也不能）再终止。 */
  | { outcome: "stale"; workId: string }
  /** 该 workId 不是本进程的受管执行（非后台 Bash、旧版本或已注销）。 */
  | { outcome: "unsupported"; workId: string };

interface ManagedExecutionEntry {
  target: ManagedExecutionTarget;
  /** 执行器自己的停止闭包：同步终止该次执行的作业，不经过任何 await。 */
  stop: () => void;
  /** 该执行是否仍在执行器手里（未结算、未请求停止）。 */
  isAlive: () => boolean;
}

const entries = new Map<string, ManagedExecutionEntry>();

/** 登记一次受管执行；同一 workId 重复登记以最新为准。 */
export function publishManagedExecution(entry: {
  target: ManagedExecutionTarget;
  stop: () => void;
  isAlive: () => boolean;
}): void {
  const { target } = entry;
  if (!target.sessionId.trim() || !target.workId.trim() || !target.instance.trim()) return;
  if (!Number.isInteger(target.pid) || target.pid <= 0) return;
  entries.set(target.workId, entry);
}

/** 执行结算、被停止或不再受管时注销；未登记的 workId 静默忽略。 */
export function unpublishManagedExecution(workId: string): void {
  entries.delete(workId);
}

/** 当前受管执行（不含停止闭包）；按 workId 稳定排序，避免展示顺序抖动。 */
export function listManagedExecutions(): ManagedExecutionTarget[] {
  return [...entries.values()]
    .map((entry) => entry.target)
    .sort((left, right) => (left.workId < right.workId ? -1 : left.workId > right.workId ? 1 : 0));
}

/**
 * 停止一次受管执行。
 *
 * 复核与停止之间不经过任何异步等待：实例标识比较、根进程身份复核、存活判断与停止调用
 * 连续执行。身份不符或执行已不在手里一律按 stale 结算，绝不退回按 PID 终止。
 */
export function stopManagedExecution(input: {
  sessionId: string;
  workId: string;
  instance: string;
  /**
   * 同步读当前根进程实例标识；缺省用原生 GetProcessTimes。
   * 读不到（原生模块不可用、进程已退出）时无法证明「还是那个进程」，按 stale 处理（fail closed）。
   */
  readInstance?: (pid: number) => string | undefined;
}): ManagedExecutionStopOutcome {
  const entry = entries.get(input.workId);
  if (!entry || entry.target.sessionId !== input.sessionId) {
    return { outcome: "unsupported", workId: input.workId };
  }
  // 先比登记时的身份，再复核此刻的根进程身份：两者都必须与请求一致。
  const readInstance = input.readInstance ?? readWindowsProcessStartTimeSync;
  if (
    entry.target.instance !== input.instance ||
    readInstance(entry.target.pid) !== input.instance ||
    !entry.isAlive()
  ) {
    return { outcome: "stale", workId: input.workId };
  }
  // 存活与身份都成立才停；停止闭包内部只终止本次执行的 Job。
  entry.stop();
  return { outcome: "accepted", workId: input.workId };
}

/** 仅供测试：清空登记簿。 */
export function resetManagedExecutionRegistry(): void {
  entries.clear();
}
