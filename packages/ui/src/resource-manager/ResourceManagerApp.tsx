import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type DiskIoSnapshot,
  type ManagedExecutionStopOutcome,
  type ManagedExecutionStopRequest,
  type ManagedExecutionStopResult,
  type ResourceUsageCategory,
  type ResourceUsageProcess,
  type ResourceUsageSnapshot,
} from "@zcode/shared";
import { useZCodeIntl } from "@/i18n/index.js";
import { ResourceManagerHeader, type ResourceManagerTab } from "./ResourceManagerHeader.js";
import { ResourceManagerUsageTab, UsageMetricSummary } from "./ResourceManagerUsageTab.js";
import {
  ResourceManagerCpuFooter,
  ResourceManagerMemoryFooter,
} from "./ResourceManagerOverviewFooter.js";
import { createResourceManagerSample, type ResourceManagerSample } from "./resourceOverviewView.js";
import { DiskIoTab } from "./DiskIoTab.js";
import { groupResourceUsage } from "./resourceUsageView.js";
import type { ProcessStopHandlers } from "./resourceUsageParts.js";
import {
  ResourceManagerSessionsTab,
  type SessionStopHandlers,
  type StopNotice,
} from "./ResourceManagerSessionsTab.js";
import { groupSessionUsage, managedTargetKey } from "./resourceManagerSessionView.js";

export interface ResourceManagerAppProps {
  /** 缺省表示桥接不可用（例如非桌面环境） */
  getSnapshot?: () => Promise<ResourceUsageSnapshot>;
  /** Main 内存中的 I/O 快照；读取不会启动或停止后台采集。 */
  getDiskIoSnapshot?: () => Promise<DiskIoSnapshot>;
  setSamplingActive?: (active: boolean) => void;
  setRefreshInterval?: (intervalMs: number) => void;
  /**
   * 终止已核验的受管执行（docs/specs/resource-manager-process-session-attribution.md）。
   * 缺省时所有终止入口都不出现：不支持就不伪装成可用。
   */
  stopManagedExecutions?: (
    request: ManagedExecutionStopRequest,
  ) => Promise<ManagedExecutionStopResult>;
  /** 显式初始周期（测试或嵌入场景）；桌面窗口默认读取自己的持久化选择。 */
  refreshIntervalMs?: number;
  /** 初始 tab，默认 CPU */
  initialTab?: ResourceManagerTab;
}

export type { ResourceManagerTab } from "./ResourceManagerHeader.js";
const DEFAULT_REFRESH_INTERVAL_MS = 2_000;
const OVERVIEW_SAMPLE_LIMIT = 60;
const REFRESH_INTERVAL_STORAGE_KEY = "zcode-resource-manager-refresh-interval-ms";
const STOP_NOTICE_TTL_MS = 6_000;

function resolveInitialRefreshIntervalMs(explicitIntervalMs?: number): number {
  if (explicitIntervalMs !== undefined) return explicitIntervalMs;
  if (typeof window === "undefined") return DEFAULT_REFRESH_INTERVAL_MS;
  try {
    const stored = Number(window.localStorage.getItem(REFRESH_INTERVAL_STORAGE_KEY));
    if ([1_000, 2_000, 5_000, 10_000].includes(stored)) {
      return stored;
    }
  } catch {
    // 存储不可用时仍使用当前窗口默认值。
  }
  return DEFAULT_REFRESH_INTERVAL_MS;
}

/** 逐项结果汇总成一条人话：四态分开计数，不把部分失败报成全部成功。 */
function summarizeOutcomes(outcomes: readonly ManagedExecutionStopOutcome[]): {
  accepted: number;
  stale: number;
  failed: number;
  unsupported: number;
} {
  const counts = { accepted: 0, stale: 0, failed: 0, unsupported: 0 };
  for (const outcome of outcomes) {
    if (outcome.outcome === "accepted") counts.accepted += 1;
    else if (outcome.outcome === "stale") counts.stale += 1;
    else if (outcome.outcome === "failed") counts.failed += 1;
    else counts.unsupported += 1;
  }
  return counts;
}

/**
 * 资源管理器窗口 UI。
 * 组件放在 packages/ui 内是为了纳入 Tailwind 扫描；desktop 的独立 renderer 入口只负责挂载。
 */
export function ResourceManagerApp({
  getSnapshot,
  getDiskIoSnapshot,
  setSamplingActive,
  setRefreshInterval,
  stopManagedExecutions,
  refreshIntervalMs: initialRefreshIntervalMs,
  initialTab = "cpu",
}: ResourceManagerAppProps) {
  const { intl } = useZCodeIntl();
  const footerText = useCallback(
    (key: string) => intl.formatMessage({ id: `resourceManager.${key}` }),
    [intl],
  );
  useEffect(() => {
    document.title = intl.formatMessage({ id: "resourceManager.title" });
  }, [intl]);
  const [tab, setTab] = useState<ResourceManagerTab>(initialTab);
  // 磁盘采集由宿主注入；Web 没有该能力时回到 CPU，不留在空白页签。
  const selectedTab = tab === "disk-io" && !getDiskIoSnapshot ? "cpu" : tab;
  const [refreshIntervalMs, setRefreshIntervalMs] = useState(() =>
    resolveInitialRefreshIntervalMs(initialRefreshIntervalMs),
  );
  const [snapshot, setSnapshot] = useState<ResourceUsageSnapshot | null>(null);
  const [samples, setSamples] = useState<ResourceManagerSample[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<ResourceUsageCategory, boolean>>({
    base: true,
    "builtin-plugin": true,
    "community-plugin": true,
  });

  useEffect(() => {
    if (!getSnapshot) {
      setError(intl.formatMessage({ id: "resourceManager.unavailable" }));
      return;
    }
    setSamplingActive?.(true);
    return () => {
      // 停止 renderer 定时器还不够，Host 在途采样也必须随页面生命周期取消。
      setSamplingActive?.(false);
    };
  }, [getSnapshot, intl, setSamplingActive]);

  useEffect(() => {
    try {
      window.localStorage.setItem(REFRESH_INTERVAL_STORAGE_KEY, String(refreshIntervalMs));
    } catch {
      // 本地偏好保存失败不应中断实时采样。
    }
    setRefreshInterval?.(refreshIntervalMs);
  }, [refreshIntervalMs, setRefreshInterval]);

  useEffect(() => {
    const fetchSnapshot = getSnapshot;
    if (!fetchSnapshot) return;
    let disposed = false;
    let inFlight = false;

    async function refresh() {
      // 请求串行：上一轮未返回（Host 采样慢）时不叠加新请求。
      if (inFlight) return;
      inFlight = true;
      try {
        const next = await fetchSnapshot!();
        if (disposed) return;
        setSnapshot(next);
        setSamples((current) =>
          [...current, createResourceManagerSample(next)].slice(-OVERVIEW_SAMPLE_LIMIT),
        );
        setError(null);
      } catch (err) {
        if (disposed) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        inFlight = false;
      }
    }

    void refresh();
    const interval = window.setInterval(() => void refresh(), refreshIntervalMs);
    return () => {
      disposed = true;
      window.clearInterval(interval);
    };
  }, [getSnapshot, refreshIntervalMs]);

  const groups = useMemo(() => groupResourceUsage(snapshot?.processes ?? []), [snapshot]);
  const toggleGroup = useCallback((category: ResourceUsageCategory) => {
    setExpanded((current) => ({ ...current, [category]: !current[category] }));
  }, []);

  // 终止入口只在宿主提供桥接时出现；不支持的平台并不降级成假的可用按钮。
  const canStop = Boolean(stopManagedExecutions);
  // 在途状态以目标标识为键：同目标跨页签、跨单项与批量只允许一个请求。
  const [pendingTargetKeys, setPendingTargetKeys] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const pendingRef = useRef(pendingTargetKeys);
  pendingRef.current = pendingTargetKeys;
  const [stopNotice, setStopNotice] = useState<StopNotice | null>(null);
  const stopNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (stopNoticeTimerRef.current) clearTimeout(stopNoticeTimerRef.current);
    };
  }, []);
  const showStopNotice = useCallback((notice: StopNotice) => {
    if (stopNoticeTimerRef.current) clearTimeout(stopNoticeTimerRef.current);
    setStopNotice(notice);
    stopNoticeTimerRef.current = setTimeout(() => {
      setStopNotice(null);
      stopNoticeTimerRef.current = null;
    }, STOP_NOTICE_TTL_MS);
  }, []);

  // 快照刷新后清理已不在快照里的在途键：目标消失即不再等待它的结果。
  const liveTargetKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const process of snapshot?.processes ?? []) {
      if (process.sessionId && process.managedExecution) {
        keys.add(managedTargetKey(process.sessionId, process.managedExecution.workId));
      }
    }
    return keys;
  }, [snapshot]);
  useEffect(() => {
    setPendingTargetKeys((current) => {
      const next = new Set([...current].filter((key) => liveTargetKeys.has(key)));
      return next.size === current.size ? current : next;
    });
  }, [liveTargetKeys]);

  const handleStopTargets = useCallback(
    (sessionId: string, targets: { workId: string; target: string }[]) => {
      if (!stopManagedExecutions || targets.length === 0) return;
      // 已在途的目标不再重复提交；批量也只提交点击时刻尚未在途的那部分。
      const fresh = targets.filter(
        (target) => !pendingRef.current.has(managedTargetKey(sessionId, target.workId)),
      );
      if (fresh.length === 0) return;
      const keys = fresh.map((target) => managedTargetKey(sessionId, target.workId));
      setPendingTargetKeys((current) => new Set([...current, ...keys]));
      stopManagedExecutions({ sessionId, targets: fresh })
        .then((result: ManagedExecutionStopResult) => {
          if (result.status !== "done") {
            showStopNotice({
              tone: result.status === "failed" ? "error" : "warn",
              text: intl.formatMessage(
                {
                  id:
                    result.status === "unsupported"
                      ? "resourceManager.stopUnsupported"
                      : result.status === "unavailable"
                        ? "resourceManager.stopUnavailable"
                        : "resourceManager.stopFailed",
                },
                { error: result.error ?? result.status },
              ),
            });
            return;
          }
          const counts = summarizeOutcomes(result.results ?? []);
          // 一项都没成功、也没有「已经退出」的条目时，按整体失败报原因，而不是
          // 说成「已终止 0 项」的部分成功。
          if (
            counts.failed + counts.unsupported > 0 &&
            counts.accepted === 0 &&
            counts.stale === 0
          ) {
            const reason = result.results?.find(
              (outcome) => outcome.outcome === "failed" || outcome.outcome === "unsupported",
            )?.reasonCode;
            showStopNotice({
              tone: "error",
              text: intl.formatMessage(
                { id: "resourceManager.stopFailed" },
                { error: reason ?? result.status },
              ),
            });
            return;
          }
          // 部分失败必须显式说明，不能报成全部成功。
          if (counts.failed > 0 || counts.unsupported > 0) {
            showStopNotice({
              tone: "warn",
              text: intl.formatMessage(
                { id: "resourceManager.stopPartial" },
                {
                  accepted: counts.accepted,
                  stale: counts.stale,
                  failed: counts.failed + counts.unsupported,
                },
              ),
            });
            return;
          }
          if (counts.accepted > 0) {
            showStopNotice({
              tone: "ok",
              text: intl.formatMessage(
                { id: "resourceManager.stopAccepted" },
                { count: counts.accepted },
              ),
            });
            return;
          }
          // 全部 stale：目标已退出或身份不再匹配，不是失败。
          showStopNotice({
            tone: "warn",
            text: intl.formatMessage({ id: "resourceManager.stopStale" }),
          });
        })
        .catch((err: unknown) => {
          showStopNotice({
            tone: "error",
            text: intl.formatMessage(
              { id: "resourceManager.stopFailed" },
              { error: err instanceof Error ? err.message : String(err) },
            ),
          });
        })
        .finally(() => {
          setPendingTargetKeys((current) => {
            const next = new Set(current);
            for (const key of keys) next.delete(key);
            return next;
          });
        });
    },
    [intl, showStopNotice, stopManagedExecutions],
  );

  const processStopHandlers: ProcessStopHandlers | undefined = useMemo(() => {
    if (!canStop) return undefined;
    return {
      pendingTargetKeys,
      onStopProcess: (process: ResourceUsageProcess) => {
        const target = process.managedExecution;
        if (!process.sessionId || !target) return;
        handleStopTargets(process.sessionId, [{ workId: target.workId, target: target.target }]);
      },
    };
  }, [canStop, handleStopTargets, pendingTargetKeys]);

  const sessionStopHandlers: SessionStopHandlers = useMemo(
    () => ({
      pendingTargetKeys,
      canStop,
      onStopTargets: handleStopTargets,
      stopNotice,
    }),
    [canStop, handleStopTargets, pendingTargetKeys, stopNotice],
  );

  const sessions = useMemo(() => groupSessionUsage(snapshot?.processes ?? []), [snapshot]);

  return (
    <main
      className="flex h-dvh min-h-0 flex-col bg-background text-foreground"
      data-testid="resource-manager"
    >
      <ResourceManagerHeader
        selectedTab={selectedTab}
        hasDiskIo={Boolean(getDiskIoSnapshot)}
        onTabChange={setTab}
        snapshot={snapshot}
        refreshIntervalMs={refreshIntervalMs}
        onRefreshIntervalChange={setRefreshIntervalMs}
      />

      {selectedTab !== "sessions" && stopNotice ? (
        <div role="status" className="bg-card px-4 py-2 text-ui-sm">
          {stopNotice.text}
        </div>
      ) : null}
      {selectedTab === "disk-io" ? (
        getDiskIoSnapshot ? (
          <DiskIoTab getDiskIoSnapshot={getDiskIoSnapshot} refreshIntervalMs={refreshIntervalMs} />
        ) : null
      ) : selectedTab === "sessions" ? (
        <ResourceManagerSessionsTab
          sessions={sessions}
          snapshotReady={snapshot !== null}
          error={error}
          stop={sessionStopHandlers}
        />
      ) : (
        <ResourceManagerUsageTab
          metric={selectedTab}
          snapshot={snapshot}
          error={error}
          groups={groups}
          expanded={expanded}
          onToggleGroup={toggleGroup}
          stop={processStopHandlers}
          overviewFooter={
            selectedTab === "cpu" ? (
              <ResourceManagerCpuFooter
                snapshot={snapshot}
                samples={samples}
                text={footerText}
                mobileSummary={
                  <UsageMetricSummary
                    metric="cpu"
                    snapshot={snapshot}
                    testId="resource-manager-cpu-mobile"
                  />
                }
              />
            ) : (
              <ResourceManagerMemoryFooter
                snapshot={snapshot}
                samples={samples}
                text={footerText}
                mobileSummary={
                  <UsageMetricSummary
                    metric="memory"
                    snapshot={snapshot}
                    testId="resource-manager-memory-mobile"
                  />
                }
              />
            )
          }
        />
      )}
    </main>
  );
}
