/* eslint-disable max-lines -- 资源管理器窗口已有进程注册、OS 采样与窗口生命周期等职责，本次保持其现有布局。 */
import { app, BrowserWindow, webContents as electronWebContents } from "electron";
import type { UtilityProcess as ElectronUtilityProcess } from "electron";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  formatZCodeAgentProcessName,
  formatZCodeGpuProcessName,
  formatZCodeHostProcessName,
  formatZCodeMainProcessName,
  formatZCodeRendererProcessName,
  formatZCodeUtilityProcessName,
  type ResourceUsageProcess,
  type ResourceUsageSnapshot,
  type SessionBackgroundWorksCleanupRequest,
  type SessionBackgroundWorksCleanupResult,
  HostMessageTypes,
  type HostSessionBackgroundWorksCleanupResultResponse,
  type ZCodeProvider,
} from "@zcode/shared";
import { logger } from "./logger.js";
import {
  setDiskIoMonitoringInterval,
  startDiskIoMonitoringSession,
  stopDiskIoMonitoringSession,
} from "./diskIoTelemetry.js";
import { normalizeElectronCpuToMachinePercent } from "./electronCpuNormalization.js";
import type { ChromiumProcessRolePids } from "./processResourceRoleClassifier.js";
import { buildAuxiliaryRendererName } from "./resourceManagerProcessNames.js";
import {
  forgetHostResourceUsage,
  requestHostResourceUsage,
  type HostResourceUsageRequestResult,
} from "./resourceManagerHostSampling.js";
import { buildResourceUsageProcessSummary } from "./resourceManagerSnapshot.js";

/**
 * 资源管理器。
 *
 * main 只做三件事：Electron 自身进程指标（app.getAppMetrics）、系统总量（os）、
 * 合并 Host 回报的外部进程行。外部进程采样一律在 Host 内完成——
 * 历史 bug：main 里同步/异步起 ps、PowerShell 都会卡住整个 App。
 */

const preloadPath = join(import.meta.dirname, "../preload/resourceManager.cjs");
const RESOURCE_MANAGER_WINDOW_TITLE = "Resource Manager";
const BROWSER_USE_PLUGIN_NAME = "browser-use";

/** 系统整机 CPU：两次 os.cpus() 之间 busy / total 的差分 */
interface SystemCpuMeter {
  read(): number;
  reset(): void;
}

function createSystemCpuMeter(
  readCpus: () => Array<{ times: Record<string, number> }> = () => os.cpus(),
): SystemCpuMeter {
  let previous: { busy: number; total: number } | null = null;
  return {
    reset() {
      previous = null;
    },
    read() {
      let busy = 0;
      let total = 0;
      for (const cpu of readCpus()) {
        for (const [key, value] of Object.entries(cpu.times)) {
          total += value;
          if (key !== "idle") busy += value;
        }
      }
      const current = { busy, total };
      const baseline = previous;
      previous = current;
      if (!baseline || current.total <= baseline.total) return 0;
      const percent = ((current.busy - baseline.busy) / (current.total - baseline.total)) * 100;
      return Math.max(0, Math.min(100, Math.round(percent * 10) / 10));
    },
  };
}

// 单例：同一时刻只允许一个资源管理器窗口
let instance: BrowserWindow | null = null;
let samplingController: AbortController | undefined;
let diskIoMonitoringActive = false;
const RESOURCE_MANAGER_REFRESH_INTERVALS = [1_000, 2_000, 5_000, 10_000] as const;
let resourceManagerRefreshIntervalMs = 2_000;

function stopResourceUsageSampling(): void {
  systemCpuMeter.reset();
  samplingController?.abort();
  samplingController = undefined;
  for (const label of hostProcesses.keys()) forgetHostResourceUsage(label);
}

/** 只有资源管理器本身能启停观测；Main 持有唯一生命周期。 */
export function setResourceUsageSamplingActive(senderId: number, active: boolean): void {
  if (!instance || instance.isDestroyed() || instance.webContents.id !== senderId) return;
  if (active) {
    samplingController ??= new AbortController();
    // Renderer 崩溃后若重新挂载，恢复已中断的窗口级采集；正常效果清理不清空磁盘会话。
    if (!diskIoMonitoringActive) {
      startDiskIoMonitoringSession(resourceManagerRefreshIntervalMs);
      syncHostDiskIoMonitoring(true);
    }
  } else {
    stopResourceUsageSampling();
  }
}

export async function getResourceUsageSnapshot(senderId: number): Promise<ResourceUsageSnapshot> {
  if (
    !instance ||
    instance.isDestroyed() ||
    instance.webContents.id !== senderId ||
    !samplingController
  ) {
    throw new Error("Resource sampling is inactive");
  }
  const signal = samplingController.signal;
  const result = await buildResourceUsageSnapshot({ signal });
  signal.throwIfAborted();
  return result;
}

/** 更新周期仅接受 UI 提供的固定选项，并且只允许资源管理器窗口修改。 */
export function setResourceManagerRefreshInterval(senderId: number, intervalMs: unknown): void {
  if (!instance || instance.isDestroyed() || instance.webContents.id !== senderId) return;
  if (
    typeof intervalMs !== "number" ||
    !RESOURCE_MANAGER_REFRESH_INTERVALS.includes(
      intervalMs as (typeof RESOURCE_MANAGER_REFRESH_INTERVALS)[number],
    )
  )
    return;
  if (intervalMs === resourceManagerRefreshIntervalMs) return;
  resourceManagerRefreshIntervalMs = intervalMs;
  if (diskIoMonitoringActive) {
    setDiskIoMonitoringInterval(intervalMs);
    syncHostDiskIoMonitoring(true);
  }
}

export function getResourceManagerWindowId(): number | null {
  if (!instance || instance.isDestroyed()) {
    return null;
  }
  return instance.id;
}

/**
 * 记录活跃的 host process（utility process）。
 * 每个 BrowserWindow 只注册一个 window-scoped Host；远程连接不再产生独立 Host PID。
 * key = 窗口 label（如 "local-2"），value = UtilityProcess
 */
const hostProcesses = new Map<string, ElectronUtilityProcess>();

interface RegisteredAgentProcess {
  pid: number;
  provider: ZCodeProvider;
  workspacePath: string;
  command: string;
  args: string[];
  startedAt: number;
}

const hostAgentProcesses = new Map<string, Map<number, RegisteredAgentProcess>>();

export function listRegisteredHostAgentProcessIds(): number[] {
  return [...hostAgentProcesses.values()].flatMap((processes) => [...processes.keys()]);
}

/**
 * 主应用窗口（createWindow 创建的承载 workspace 的窗口）的 webContents id。
 * 唯一数据源：资源遥测据此把主窗口 renderer 归 `renderer_main`，
 * 资源管理器 / about / update-status 等辅助窗口归 `chromium_other`。
 */
const mainApplicationWindowWebContentsIds = new Set<number>();

export function registerMainApplicationWindow(webContentsId: number): void {
  if (webContentsId > 0) {
    mainApplicationWindowWebContentsIds.add(webContentsId);
  }
}

export function unregisterMainApplicationWindow(webContentsId: number): void {
  mainApplicationWindowWebContentsIds.delete(webContentsId);
}

/** renderer heap 样本按发送方 webContents 判断是否属于 `renderer_main`。 */
export function isMainApplicationWindowWebContents(webContentsId: number): boolean {
  return mainApplicationWindowWebContentsIds.has(webContentsId);
}

/** cron scheduler 的 utilityProcess，由 spawn 点登记。 */
const schedulerProcesses = new Set<ElectronUtilityProcess>();

export function registerSchedulerProcess(child: ElectronUtilityProcess): void {
  schedulerProcesses.add(child);
}

export function unregisterSchedulerProcess(child: ElectronUtilityProcess): void {
  schedulerProcesses.delete(child);
}

function collectUtilityProcessPids(children: Iterable<ElectronUtilityProcess>): Set<number> {
  const pids = new Set<number>();
  for (const child of children) {
    if (child.pid != null && child.pid > 0) {
      pids.add(child.pid);
    }
  }
  return pids;
}

/**
 * 当前各进程角色的 pid 快照，供资源遥测按 process_role 拆分使用
 *
 * getAppMetrics 不直接给 renderer / host / scheduler 的角色，需结合
 * BrowserWindow / webContents / utilityProcess 注册表才能可靠归类。
 */
export function collectChromiumProcessRolePids(): ChromiumProcessRolePids {
  const mainWindowRendererPids = new Set<number>();
  const guestRendererPids = new Set<number>();

  for (const contents of electronWebContents.getAllWebContents()) {
    if (contents.isDestroyed()) {
      continue;
    }
    const rendererPid = contents.getOSProcessId();
    if (rendererPid <= 0) {
      continue;
    }
    if (mainApplicationWindowWebContentsIds.has(contents.id)) {
      mainWindowRendererPids.add(rendererPid);
      continue;
    }
    // 内置浏览器 tab 是真实 `<webview>` guest；辅助窗口与 DevTools 落到 chromium_other。
    if (contents.getType() === "webview") {
      guestRendererPids.add(rendererPid);
    }
  }

  return {
    mainPid: process.pid,
    mainWindowRendererPids,
    guestRendererPids,
    hostPids: collectUtilityProcessPids(hostProcesses.values()),
    schedulerPids: collectUtilityProcessPids(schedulerProcesses),
  };
}

/** 不保留 Host 的采集任务引用；窗口生命周期只推送一个轻量模式开关。 */
function syncHostDiskIoMonitoring(active: boolean): void {
  diskIoMonitoringActive = active;
  const intervalMs = active ? resourceManagerRefreshIntervalMs : 5_000;
  for (const child of hostProcesses.values()) {
    try {
      child.postMessage({ type: HostMessageTypes.DiskIoMonitoringActive, active, intervalMs });
    } catch {
      // Host 退出竞态不能影响窗口生命周期。
    }
  }
}

export function registerHostProcess(label: string, child: ElectronUtilityProcess): void {
  hostProcesses.set(label, child);
  try {
    child.postMessage({
      type: HostMessageTypes.DiskIoMonitoringActive,
      active: diskIoMonitoringActive,
      intervalMs: diskIoMonitoringActive ? resourceManagerRefreshIntervalMs : 5_000,
    });
  } catch {
    // Host 启动失败会由原本的生命周期处理，不影响监控。
  }
}

export function unregisterHostProcess(label: string): void {
  hostProcesses.delete(label);
  hostAgentProcesses.delete(label);
  forgetHostResourceUsage(label);
}

// ---------------------------------------------------------------------------
// 会话后台工作清理（archive-running-session-gate.md）
// ---------------------------------------------------------------------------

/**
 * 清理结算涉及逐项 cancelBackgroundWork RPC（串行），给足多项工作的总时限；
 * 到点用已收集的回帖汇总交付，不打断仍在途的 Host（迟到回帖按旧 requestId 丢弃）。
 */
const SESSION_CLEANUP_TIMEOUT_MS = 15_000;

interface PendingSessionCleanupFanout {
  remainingLabels: Set<string>;
  responses: HostSessionBackgroundWorksCleanupResultResponse[];
  timer: ReturnType<typeof setTimeout>;
  settle: (result: SessionBackgroundWorksCleanupResult) => void;
}

const pendingSessionCleanups = new Map<string, PendingSessionCleanupFanout>();

/** 会话归属唯一：至多一个 Host 能枚举到该会话的运行中后台工作。 */
function mergeSessionCleanupResponses(
  responses: HostSessionBackgroundWorksCleanupResultResponse[],
): SessionBackgroundWorksCleanupResult {
  const nonEmptyDone = responses.find(
    (response) => response.status === "done" && (response.results?.length ?? 0) > 0,
  );
  if (nonEmptyDone) {
    return {
      status: "done",
      ...(nonEmptyDone.results ? { results: nonEmptyDone.results } : {}),
    };
  }
  if (responses.some((response) => response.status === "unsupported")) {
    return { status: "unsupported" };
  }
  if (responses.some((response) => response.status === "unavailable")) {
    return { status: "unavailable" };
  }
  const failed = responses.find((response) => response.status === "failed");
  if (failed) {
    return { status: "failed", ...(failed.error ? { error: failed.error } : {}) };
  }
  // 其余全部是空结果的 done：会话当前没有任何运行中后台工作，按成功收口。
  return { status: "done", results: [] };
}

function settleSessionCleanup(requestId: string, fanout: PendingSessionCleanupFanout): void {
  if (pendingSessionCleanups.get(requestId) !== fanout) return;
  pendingSessionCleanups.delete(requestId);
  clearTimeout(fanout.timer);
  fanout.settle(mergeSessionCleanupResponses(fanout.responses));
}

/**
 * 资源管理器发起的会话后台工作结算请求：广播给全部存活 window Host。
 * Host 自己判会话归属（枚举为空即回空结果），main 按 requestId 汇总唯一归属结果。
 * 没有存活 Host 时按 unavailable 交付——清理语义是请求结算，不是本地伪造成功。
 */
export function requestSessionBackgroundWorksCleanup(
  request: SessionBackgroundWorksCleanupRequest,
): Promise<SessionBackgroundWorksCleanupResult> {
  const children = [...hostProcesses.entries()];
  if (children.length === 0) {
    return Promise.resolve({ status: "unavailable" });
  }
  const requestId = randomUUID();
  return new Promise((resolve) => {
    const fanout: PendingSessionCleanupFanout = {
      remainingLabels: new Set(children.map(([label]) => label)),
      responses: [],
      timer: setTimeout(() => {
        logger.warn(`session background works cleanup timed out requestId=${requestId}`);
        settleSessionCleanup(requestId, fanout);
      }, SESSION_CLEANUP_TIMEOUT_MS),
      settle: resolve,
    };
    pendingSessionCleanups.set(requestId, fanout);
    for (const [label, child] of children) {
      try {
        child.postMessage({
          type: HostMessageTypes.SessionBackgroundWorksCleanupRequest,
          requestId,
          sessionId: request.sessionId,
          ...(request.workIds ? { workIds: request.workIds } : {}),
        });
      } catch {
        // Host 已退出：从等待名单移除；全部退出时按已收回帖（可能为空）汇总。
        fanout.remainingLabels.delete(label);
        if (fanout.remainingLabels.size === 0) {
          settleSessionCleanup(requestId, fanout);
        }
      }
    }
  });
}

/** desktopHostProcess 收到 Host 清理回帖时调用 */
export function resolveSessionBackgroundWorksCleanupResult(
  label: string,
  result: HostSessionBackgroundWorksCleanupResultResponse,
): void {
  const fanout = pendingSessionCleanups.get(result.requestId);
  if (!fanout || !fanout.remainingLabels.has(label)) return;
  fanout.remainingLabels.delete(label);
  fanout.responses.push(result);
  if (fanout.remainingLabels.size === 0) {
    settleSessionCleanup(result.requestId, fanout);
  }
}

export function registerHostAgentProcess(label: string, process: RegisteredAgentProcess): void {
  let processes = hostAgentProcesses.get(label);
  if (!processes) {
    processes = new Map();
    hostAgentProcesses.set(label, processes);
  }

  processes.set(process.pid, process);
}

export function unregisterHostAgentProcess(label: string, pid: number): void {
  const processes = hostAgentProcesses.get(label);
  if (!processes) {
    return;
  }

  processes.delete(pid);
  if (processes.size === 0) {
    hostAgentProcesses.delete(label);
  }
}

/** browser-use 的浏览器 guest 是 main 里的 WebContentsView，其 renderer 归内置插件 browser-use */
let browserUseGuestWebContentsIdsProvider: () => Iterable<number> = () => [];

export function setBrowserUseGuestWebContentsIdsProvider(provider: () => Iterable<number>): void {
  browserUseGuestWebContentsIdsProvider = provider;
}

// ---------------------------------------------------------------------------
// 窗口
// ---------------------------------------------------------------------------

/**
 * 打开资源管理器窗口（单例）。
 * 如果已有实例则聚焦，不重复创建。
 */
export function openResourceManager(): void {
  if (instance && !instance.isDestroyed()) {
    instance.focus();
    return;
  }

  instance = new BrowserWindow({
    width: 900,
    height: 600,
    minWidth: 640,
    minHeight: 420,
    title: RESOURCE_MANAGER_WINDOW_TITLE,
    // 不继承主窗口的自定义标题栏，使用系统默认标题栏
    backgroundColor: "#1e1e1e",
    // 修复依据：Windows/Linux 会把 Menu.setApplicationMenu 的应用级菜单画进每个
    // 系统边框窗口；本窗口的「文件/编辑/帮助」条目全部面向主窗口，出现在监控
    // 窗口里只会误触或空操作。与更新状态窗口、CUA 指示窗一致，隐藏菜单栏。
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // 在窗口创建时开启所有监控采样，切换标签不会触发额外启停。
  startDiskIoMonitoringSession(resourceManagerRefreshIntervalMs);
  syncHostDiskIoMonitoring(true);

  // 与主窗口保持一致：生产包始终加载签名包内的渲染资源。
  if (!app.isPackaged && process.env["ELECTRON_RENDERER_URL"]) {
    const base = process.env["ELECTRON_RENDERER_URL"];
    instance.loadURL(`${base}/resource-manager.html`);
  } else {
    instance.loadFile(join(import.meta.dirname, "../renderer/resource-manager.html"));
  }

  instance.on("closed", () => {
    stopDiskIoMonitoringSession();
    syncHostDiskIoMonitoring(false);
    stopResourceUsageSampling();
    instance = null;
  });
  const stopSampling = () => {
    stopResourceUsageSampling();
    stopDiskIoMonitoringSession();
    syncHostDiskIoMonitoring(false);
  };
  instance.webContents.on("render-process-gone", stopSampling);
  instance.webContents.on("destroyed", stopSampling);

  logger.info("[resource-manager] window opened");
}

// ---------------------------------------------------------------------------
// 快照
// ---------------------------------------------------------------------------

function baseProcess(
  pid: number,
  name: string,
  groupKey: string,
  cpuPercent: number,
  memoryBytes: number,
): ResourceUsageProcess {
  return {
    pid,
    name,
    category: "base",
    groupKey,
    groupLabel: groupKey,
    cpuPercent,
    memoryBytes,
    sampled: true,
  };
}

/** Electron 自身进程（main / gpu / renderer / host / utility）→ 进程行 */
function collectElectronProcesses(): ResourceUsageProcess[] {
  const metrics = app.getAppMetrics();
  const metricsByPid = new Map(metrics.map((m) => [m.pid, m]));
  const assigned = new Set<number>();
  const rows: ResourceUsageProcess[] = [];
  const logicalCpuCount = os.cpus().length;

  const metricsOf = (pid: number): { cpuPercent: number; memoryBytes: number } => {
    const metric = metricsByPid.get(pid);
    return {
      cpuPercent: normalizeElectronCpuToMachinePercent(metric?.cpu.percentCPUUsage, {
        logicalCpuCount,
      }),
      // getAppMetrics 的 workingSetSize 单位是 KB
      memoryBytes: (metric?.memory.workingSetSize ?? 0) * 1024,
    };
  };
  const push = (row: ResourceUsageProcess): void => {
    if (assigned.has(row.pid)) return;
    assigned.add(row.pid);
    // 窗口 / Host 注册可能先于 Chromium 指标出现，缺失样本不能显示成真实零。
    rows.push({ ...row, sampled: metricsByPid.has(row.pid) });
  };

  const mainMetrics = metricsOf(process.pid);
  push(
    baseProcess(
      process.pid,
      formatZCodeMainProcessName(),
      "main",
      mainMetrics.cpuPercent,
      mainMetrics.memoryBytes,
    ),
  );

  for (const m of metrics) {
    if (m.type === "GPU") {
      const { cpuPercent, memoryBytes } = metricsOf(m.pid);
      push(baseProcess(m.pid, formatZCodeGpuProcessName(), "gpu", cpuPercent, memoryBytes));
    }
  }

  // 同一个 OS 进程可能承载多个 BrowserWindow，按 PID 去重。
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    const rendererPid = win.webContents.getOSProcessId();
    if (rendererPid <= 0) continue;
    const { cpuPercent, memoryBytes } = metricsOf(rendererPid);
    push(
      baseProcess(
        rendererPid,
        formatZCodeRendererProcessName(win.getTitle() || `Window ${win.id}`),
        "renderer",
        cpuPercent,
        memoryBytes,
      ),
    );
  }

  // browser-use 的浏览器 guest：renderer 进程但归内置插件。
  const browserUseGuestIds = new Set(browserUseGuestWebContentsIdsProvider());
  for (const contents of electronWebContents.getAllWebContents()) {
    if (contents.isDestroyed()) continue;
    const rendererPid = contents.getOSProcessId();
    if (rendererPid <= 0 || assigned.has(rendererPid)) continue;
    const { cpuPercent, memoryBytes } = metricsOf(rendererPid);
    const name = buildAuxiliaryRendererName(contents);
    if (browserUseGuestIds.has(contents.id)) {
      push({
        pid: rendererPid,
        name,
        category: "builtin-plugin",
        groupKey: `builtin:${BROWSER_USE_PLUGIN_NAME}`,
        groupLabel: BROWSER_USE_PLUGIN_NAME,
        cpuPercent,
        memoryBytes,
        sampled: true,
      });
      continue;
    }
    push(baseProcess(rendererPid, name, "renderer", cpuPercent, memoryBytes));
  }

  // host 是 main 通过 utilityProcess.fork() 创建的直接子进程。
  for (const [label, child] of hostProcesses) {
    if (child.pid == null) continue;
    const { cpuPercent, memoryBytes } = metricsOf(child.pid);
    push(
      baseProcess(child.pid, formatZCodeHostProcessName(label), "host", cpuPercent, memoryBytes),
    );
  }

  for (const m of metrics) {
    if (assigned.has(m.pid)) continue;
    const { cpuPercent, memoryBytes } = metricsOf(m.pid);
    push(
      baseProcess(
        m.pid,
        m.type === "Utility"
          ? formatZCodeUtilityProcessName(m.name || String(m.pid))
          : formatZCodeUtilityProcessName(m.type, "process"),
        "utility",
        cpuPercent,
        memoryBytes,
      ),
    );
  }

  return rows;
}

async function collectHostProcesses(
  signal?: AbortSignal,
): Promise<HostResourceUsageRequestResult[]> {
  return Promise.all(
    [...hostProcesses].map(([label, child]) =>
      child.pid != null
        ? requestHostResourceUsage(label, child, undefined, signal)
        : { processes: [], samplingStatus: "pending" as const },
    ),
  );
}

/** Agent 注册表只提供身份，合并时由已采样进程行优先覆盖。 */
function collectRegisteredAgentProcesses(): ResourceUsageProcess[] {
  const rows: ResourceUsageProcess[] = [];
  for (const processes of hostAgentProcesses.values()) {
    for (const agent of [...processes.values()].sort(
      (left, right) => left.startedAt - right.startedAt,
    )) {
      rows.push({
        pid: agent.pid,
        name: formatZCodeAgentProcessName(agent.provider, agent.workspacePath),
        category: "base",
        groupKey: "cli",
        groupLabel: "cli",
        cpuPercent: 0,
        memoryBytes: 0,
        sampled: false,
      });
    }
  }
  return rows;
}

const systemCpuMeter = createSystemCpuMeter();

/** 一次完整快照：Electron 进程 + Host 采样的外部进程 + 系统总量 */
async function buildResourceUsageSnapshot(
  options: { includeHosts?: boolean; signal?: AbortSignal } = {},
): Promise<ResourceUsageSnapshot> {
  const electronProcesses = collectElectronProcesses();
  const hostResults =
    options.includeHosts === false ? [] : await collectHostProcesses(options.signal);
  const summary = buildResourceUsageProcessSummary(
    electronProcesses,
    hostResults,
    collectRegisteredAgentProcesses(),
  );
  const memoryTotalBytes = os.totalmem();

  return {
    sampledAt: Date.now(),
    logicalCpuCount: os.cpus().length,
    system: {
      cpuPercent: systemCpuMeter.read(),
      memoryTotalBytes,
      memoryUsedBytes: Math.max(0, memoryTotalBytes - os.freemem()),
    },
    ...summary,
  };
}
