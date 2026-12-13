import { randomUUID } from "node:crypto";
import {
  HostMessageTypes,
  type HostManagedExecutionStopResultResponse,
  type ManagedExecutionStopOutcome,
  type ManagedExecutionStopRequest,
  type ManagedExecutionStopResult,
  type ResourceUsageSamplingStatus,
} from "@zcode/shared";
import { logger } from "./logger.js";

/**
 * 资源管理器受管执行终止的 main 侧路由。
 *
 * 授权边界：请求里的 `workId` + `target` 必须与**当前快照**中某个 Host 回报的已核验目标
 * 逐字一致，main 才会把它转发给那个 Host。调用方不能指定 Host，也不能用裸 PID 换取转发；
 * 不匹配的条目直接回 stale，不猜测、不广播。
 *
 * 记录只在完整采样上生效（`complete`），采样降级时该 Host 的旧目标整体作废：
 * 目标标识是采样事实的投影，不能在采样失败后继续沿用。
 */

/** 每个 Host 只保留当前快照；null 表示同一工作有冲突，不能选择最后一个。 */
const targetsByHost = new Map<string, Map<string, string | null>>();

function addTarget(targets: Map<string, string | null>, key: string, target: string): void {
  const previous = targets.get(key);
  targets.set(key, previous === undefined || previous === target ? target : null);
}

/**
 * 清理结算涉及逐项 RPC，给足多项的总时限；到点用已收集的回帖汇总，
 * 不打断仍在途的 Host（迟到回帖按旧 requestId 丢弃）。
 */
const MANAGED_STOP_TIMEOUT_MS = 15_000;

interface PendingManagedStop {
  label: string;
  timer: ReturnType<typeof setTimeout>;
  settle: (result: ManagedExecutionStopResult) => void;
}

const pendingStops = new Map<string, PendingManagedStop>();

function ownerKey(sessionId: string, workId: string): string {
  return `${sessionId}\u0000${workId}`;
}

/**
 * 记录某 Host 本轮完整采样报出的可终止目标。
 *
 * 非 complete 的采样不写入；同时把该 Host 上一轮登记全部移除，
 * 避免某行在采样降级后仍保留「可终止」记忆。
 */
export function recordHostManagedExecutions(
  label: string,
  processes: readonly {
    sessionId?: string;
    managedExecution?: { workId: string; target: string };
  }[],
  samplingStatus: ResourceUsageSamplingStatus,
): void {
  forgetHostManagedExecutions(label);
  if (samplingStatus !== "complete") return;
  const targets = new Map<string, string | null>();
  for (const row of processes) {
    if (!row.sessionId || !row.managedExecution) continue;
    addTarget(
      targets,
      ownerKey(row.sessionId, row.managedExecution.workId),
      row.managedExecution.target,
    );
  }
  if (targets.size) targetsByHost.set(label, targets);
}

/** Host 退出时清掉它的目标登记：迟到结果不得再被转发。 */
export function forgetHostManagedExecutions(label: string): void {
  targetsByHost.delete(label);
}

/**
 * 把请求里的目标解析成「按 Host 分组的已核验列表」。
 *
 * 每一项都要么命中当前快照，要么明确 stale；重复的 workId 只保留一次，
 * 避免同一执行被同一次点击提交两遍。
 */
function groupTargetsByHost(request: ManagedExecutionStopRequest): {
  byLabel: Map<string, { workId: string; target: string }[]>;
  stale: ManagedExecutionStopOutcome[];
} {
  const byLabel = new Map<string, { workId: string; target: string }[]>();
  const stale: ManagedExecutionStopOutcome[] = [];
  const unique = new Map<string, string | null>();
  for (const entry of request.targets) addTarget(unique, entry.workId, entry.target);
  for (const [workId, target] of unique) {
    const key = ownerKey(request.sessionId, workId);
    // 同一个工作若被多个 Host 声明，即使实例标识相同也不能任选其一路由。
    const owners = [...targetsByHost].filter(([, targets]) => targets.has(key));
    const owner = owners[0];
    if (!target || !owner || owners.length !== 1 || owner[1].get(key) !== target) {
      stale.push({ workId, outcome: "stale" });
      continue;
    }
    const [label] = owner;
    const list = byLabel.get(label) ?? [];
    list.push({ workId, target });
    byLabel.set(label, list);
  }
  return { byLabel, stale };
}

function settleStop(
  requestId: string,
  pending: PendingManagedStop,
  result: ManagedExecutionStopResult,
): void {
  if (pendingStops.get(requestId) !== pending) return;
  pendingStops.delete(requestId);
  clearTimeout(pending.timer);
  pending.settle(result);
}

/**
 * 资源管理器发起的受管执行终止请求。
 *
 * 只向持有该目标的原 Host 实例逐项转发，不广播、不启动新 Host；
 * 汇总时保留请求顺序语义：未命中快照的条目回 stale，其余按 Host 回帖逐项汇报。
 */
export function requestManagedExecutionStop(
  request: ManagedExecutionStopRequest,
  resolveHostChild: (label: string) => { postMessage: (message: unknown) => void } | undefined,
): Promise<ManagedExecutionStopResult> {
  const { byLabel, stale } = groupTargetsByHost(request);
  if (byLabel.size === 0) {
    // 全部条目都已失效：请求本身合法，只是目标不在了。
    return Promise.resolve({ status: "done", results: stale });
  }
  return Promise.all(
    [...byLabel].map(([label, targets]) =>
      sendToHost(label, request.sessionId, targets, resolveHostChild),
    ),
  ).then((perHost) => mergeResults(perHost, stale));
}

function sendToHost(
  label: string,
  sessionId: string,
  targets: { workId: string; target: string }[],
  resolveHostChild: (label: string) => { postMessage: (message: unknown) => void } | undefined,
): Promise<ManagedExecutionStopOutcome[]> {
  const child = resolveHostChild(label);
  if (!child) {
    // Host 已退出：目标不再成立，按 stale 交付而不是失败。
    return Promise.resolve(targets.map((t) => ({ workId: t.workId, outcome: "stale" as const })));
  }
  const requestId = randomUUID();
  return new Promise((resolve) => {
    const pending: PendingManagedStop = {
      label,
      timer: setTimeout(() => {
        logger.warn(`managed execution stop timed out label=${label} requestId=${requestId}`);
        settleStop(requestId, pending, {
          status: "failed",
          error: "timeout",
          // 逐项保留超时原因：上层汇总只按 outcome 计数，但排查需要知道不是业务拒绝。
          results: targets.map((t) => ({
            workId: t.workId,
            outcome: "failed" as const,
            reasonCode: "timeout",
          })),
        });
      }, MANAGED_STOP_TIMEOUT_MS),
      settle: (result) => {
        if (result.status === "done" && result.results) {
          resolve(result.results);
          return;
        }
        // unsupported / unavailable / failed 都按逐项失败上报，不能报成全部成功。
        resolve(
          targets.map((t) => ({
            workId: t.workId,
            outcome: "failed" as const,
            ...(result.error ? { reasonCode: result.error } : {}),
          })),
        );
      },
    };
    pendingStops.set(requestId, pending);
    try {
      child.postMessage({
        type: HostMessageTypes.ManagedExecutionStopRequest,
        requestId,
        sessionId,
        targets,
      });
    } catch {
      settleStop(requestId, pending, {
        status: "failed",
        error: "host unavailable",
        results: targets.map((t) => ({ workId: t.workId, outcome: "failed" as const })),
      });
    }
  });
}

function mergeResults(
  perHost: ManagedExecutionStopOutcome[][],
  stale: ManagedExecutionStopOutcome[],
): ManagedExecutionStopResult {
  return { status: "done", results: [...perHost.flat(), ...stale] };
}

/** desktopHostProcess 收到 Host 终止回帖时调用 */
export function resolveManagedExecutionStopResult(
  label: string,
  result: HostManagedExecutionStopResultResponse,
): void {
  const pending = pendingStops.get(result.requestId);
  // 回帖必须来自被转发的那一个 Host；其它 Host 的同名 requestId 不参与。
  if (!pending || pending.label !== label) return;
  settleStop(result.requestId, pending, {
    status: result.status,
    ...(result.error ? { error: result.error } : {}),
    ...(result.results ? { results: result.results } : {}),
  });
}
