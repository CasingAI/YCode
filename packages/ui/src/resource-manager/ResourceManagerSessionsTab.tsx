import { StopUnavailable } from "./StopUnavailable.js";
import { ChevronRight } from "lucide-react";
import { useState } from "react";
import type { ResourceUsageProcess } from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/index.js";
import { formatBytes, formatPercent } from "./resourceUsageView.js";
import { UNSAMPLED_PLACEHOLDER } from "./resourceUsageParts.js";
import { managedTargetKey, type ResourceUsageSessionView } from "./resourceManagerSessionView.js";

/** 操作结果四态：与 CLI 词表一一对应，另加本地超时 */
export interface StopNotice {
  tone: "ok" | "warn" | "error";
  text: string;
}

export interface SessionStopHandlers {
  canStop: boolean;
  /** 在途目标键集合；同目标跨页签、跨单项与批量都不可重复提交 */
  pendingTargetKeys: ReadonlySet<string>;
  /** 提交终止；`targets` 是点击时刻该范围的可终止目标 */
  onStopTargets: (sessionId: string, targets: { workId: string; target: string }[]) => void;
  stopNotice: StopNotice | null;
}

function stopLabel(intl: ReturnType<typeof useZCodeIntl>["intl"], pending: boolean): string {
  return intl.formatMessage({
    id: pending ? "resourceManager.stopPending" : "resourceManager.stopAction",
  });
}

function ProcessStopButton({
  pending,
  onClick,
  testId,
}: {
  pending: boolean;
  onClick: () => void;
  testId: string;
}) {
  const { intl } = useZCodeIntl();
  return (
    <button
      type="button"
      className="shrink-0 rounded-md border border-card-border px-2 py-1 text-ui-xs text-foreground hover:bg-hover disabled:cursor-default disabled:opacity-50"
      disabled={pending}
      onClick={onClick}
      data-testid={testId}
    >
      {stopLabel(intl, pending)}
    </button>
  );
}

function SessionProcessRow({
  sessionId,
  process,
  stop,
}: {
  sessionId: string;
  process: ResourceUsageProcess;
  stop: SessionStopHandlers;
}) {
  const { intl } = useZCodeIntl();
  const target = stop.canStop && process.managedExecution;
  const pending = target
    ? stop.pendingTargetKeys.has(managedTargetKey(sessionId, target.workId))
    : false;
  return (
    <div
      className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-2 gap-y-1 border-b border-border px-3 py-2 text-ui-sm last:border-b-0 md:grid-cols-[minmax(0,1fr)_72px_96px_auto] md:items-center md:py-1"
      data-testid="resource-manager-session-process-row"
      data-process-name={process.name}
    >
      <div className="min-w-0 md:col-start-1">
        <span
          className="block min-w-0 font-medium text-foreground [overflow-wrap:anywhere] md:truncate"
          title={process.name}
        >
          {process.name}
        </span>
        {process.category !== "base" || !process.sampled ? (
          <span
            className="block min-w-0 text-ui-xs text-foreground-subtlest [overflow-wrap:anywhere] md:truncate"
            title={process.groupLabel}
          >
            {process.category !== "base" ? process.groupLabel : null}
            {!process.sampled ? intl.formatMessage({ id: "resourceManager.sampling" }) : null}
          </span>
        ) : null}
      </div>
      <span
        className="col-start-1 row-start-2 font-mono text-ui-xs text-foreground-subtlest md:col-start-2 md:row-start-1 md:text-right"
        data-testid="resource-manager-session-process-pid"
      >
        <span className="md:hidden">
          {intl.formatMessage({ id: "resourceManager.column.pid" })}
        </span>{" "}
        {process.pid}
      </span>
      <div className="col-start-2 row-start-1 text-right font-mono text-foreground-subtle md:col-start-3">
        {!process.sampled
          ? UNSAMPLED_PLACEHOLDER
          : `${formatPercent(process.cpuPercent)} · ${formatBytes(process.memoryBytes)}`}
      </div>
      <div className="col-start-1 row-start-3 justify-self-start md:col-start-4 md:row-start-1 md:justify-self-end">
        {target ? (
          <ProcessStopButton
            pending={pending}
            onClick={() =>
              stop.onStopTargets(sessionId, [{ workId: target.workId, target: target.target }])
            }
            testId="resource-manager-stop-managed-execution"
          />
        ) : stop.canStop ? (
          <StopUnavailable />
        ) : null}
      </div>
    </div>
  );
}

function SessionGroup({
  session,
  stop,
  expanded,
  onToggle,
}: {
  session: ResourceUsageSessionView;
  stop: SessionStopHandlers;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { intl } = useZCodeIntl();
  const title = session.sessionTitle?.trim() || session.sessionId;
  const batchPending =
    session.targets.length > 0 &&
    session.targets.every((target) =>
      stop.pendingTargetKeys.has(managedTargetKey(session.sessionId, target.workId)),
    );
  return (
    <div
      className="shrink-0 overflow-hidden rounded-xl border border-card-border bg-card"
      data-testid="resource-manager-session-group"
      data-session-id={session.sessionId}
    >
      <div className="flex min-h-11 items-center gap-2 px-3 py-2 md:min-h-9 md:py-1">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
          aria-expanded={expanded}
          onClick={onToggle}
          data-testid="resource-manager-session-toggle"
        >
          <ChevronRight
            className={cn(
              "size-4 shrink-0 text-foreground-subtle transition-transform",
              expanded && "rotate-90",
            )}
            aria-hidden="true"
          />
          <span
            className="min-w-0 flex-1 truncate font-medium text-foreground"
            title={title}
            data-testid="resource-manager-session-title"
          >
            {title}
          </span>
          {session.archived ? (
            <span
              className="shrink-0 rounded-sm bg-tag px-1.5 text-ui-xs text-foreground-subtle"
              data-testid="resource-manager-session-archived-badge"
            >
              {intl.formatMessage({ id: "resourceManager.archivedBadge" })}
            </span>
          ) : null}
          <span className="shrink-0 rounded-sm bg-tag px-1.5 text-ui-xs text-foreground-subtle">
            {session.processCount}
          </span>
        </button>
        {stop.canStop && session.targets.length > 0 ? (
          <button
            type="button"
            className="shrink-0 rounded-md border border-card-border px-2 py-1 text-ui-xs text-foreground hover:bg-hover disabled:cursor-default disabled:opacity-50"
            disabled={batchPending}
            onClick={() => stop.onStopTargets(session.sessionId, session.targets)}
            data-testid="resource-manager-stop-session-executions"
          >
            {intl.formatMessage(
              {
                id: batchPending
                  ? "resourceManager.stopAllPending"
                  : "resourceManager.stopAllAction",
              },
              { count: session.targets.length },
            )}
          </button>
        ) : stop.canStop ? (
          <StopUnavailable />
        ) : null}
      </div>
      {expanded ? (
        <div className="border-t border-border" data-testid="resource-manager-session-processes">
          {session.processes.map((process) => (
            <SessionProcessRow
              key={process.pid}
              sessionId={session.sessionId}
              process={process}
              stop={stop}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * 会话页（specs/resource-manager-ui.md）。
 *
 * 只呈现快照里带 `sessionId` 的行，按会话折叠；终止入口只出现在快照标记为
 * 已核验受管执行的树成员上，批量按钮按点击时刻该组的目标去重提交。
 */
export function ResourceManagerSessionsTab({
  sessions,
  snapshotReady,
  error,
  stop,
}: {
  sessions: ResourceUsageSessionView[];
  /** 快照是否已到（null 表示仍在首次加载） */
  snapshotReady: boolean;
  error: string | null;
  stop: SessionStopHandlers;
}) {
  const { intl } = useZCodeIntl();
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const toggle = (sessionId: string): void => {
    setCollapsed((current) => ({ ...current, [sessionId]: !current[sessionId] }));
  };

  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto bg-background-alt px-4 py-4"
      data-testid="resource-manager-session-list"
    >
      {error ? (
        <div
          className="mb-3 rounded-xl border border-destructive/30 bg-card px-4 py-3 text-ui-sm text-destructive"
          data-testid="resource-manager-error"
          role="alert"
        >
          {error}
        </div>
      ) : null}
      {stop.stopNotice ? (
        <div
          className={cn(
            "mb-3 rounded-lg border px-3 py-2 text-ui-sm",
            stop.stopNotice.tone === "ok"
              ? "border-border bg-card text-foreground-subtle"
              : stop.stopNotice.tone === "warn"
                ? "border-warning/30 bg-card text-warning"
                : "border-destructive/30 bg-card text-destructive",
          )}
          data-testid="resource-manager-stop-notice"
          role="status"
        >
          {stop.stopNotice.text}
        </div>
      ) : null}
      {!snapshotReady ? (
        <div className="text-ui-sm text-foreground-subtlest">
          {intl.formatMessage({ id: "resourceManager.loading" })}
        </div>
      ) : sessions.length === 0 ? (
        <div
          className="text-ui-sm text-foreground-subtlest"
          data-testid="resource-manager-no-sessions"
        >
          {intl.formatMessage({ id: "resourceManager.sessionsEmpty" })}
        </div>
      ) : (
        <>
          <div className="mb-2 flex items-center gap-2">
            <h2 className="text-ui-sm font-medium">
              {intl.formatMessage({ id: "resourceManager.sessions" })}
            </h2>
            <span className="text-ui-xs text-foreground-subtle">{sessions.length}</span>
          </div>
          <div className="flex flex-col gap-3">
            {sessions.map((session) => (
              <SessionGroup
                key={session.sessionId}
                session={session}
                stop={stop}
                expanded={!collapsed[session.sessionId]}
                onToggle={() => toggle(session.sessionId)}
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
}
