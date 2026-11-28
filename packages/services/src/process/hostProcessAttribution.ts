/**
 * Host 进程树归属：把整机进程表里的 Host 后代按“最近的已知祖先”归到
 * 基础服务 / 内置插件 / 社区插件，并沿同一棵树继承会话归属。
 *
 * 会话归属是独立的一层：MCP 独占连接与工具派生进程根都带会话，
 * 沿进程树向下继承，让整棵子树都标出“来自哪个会话”。
 */
import { basename } from "node:path";
import {
  formatZCodeAgentProcessName,
  type HostResourceUsageProcess,
  type ZCodeProcessChildProcess,
  type ZCodeProcessManagedExecution,
  type ZCodeProcessToolProcess,
} from "@zcode/shared";
import type { ProcessResourceSample } from "./processResourceSampler.js";

export interface HostResourceUsageAgent {
  pid: number;
  provider: string;
  workspacePath: string;
  /** CLI `process/childProcesses` 的回报；请求失败时为空数组，其后代全部归入 cli */
  children: readonly ZCodeProcessChildProcess[];
  /** 工具（Bash 等）派生进程根 → 会话；用于给进程行标注来源会话 */
  toolProcesses: readonly ZCodeProcessToolProcess[];
  /** 执行器核验过的可终止执行根；旧 CLI 不带该字段 */
  managedExecutions?: readonly ZCodeProcessManagedExecution[];
}

interface AttributeHostProcessTreeOptions {
  samples: ReadonlyMap<number, ProcessResourceSample>;
  hostPid: number;
  agents: readonly HostResourceUsageAgent[];
  /** Host 直接管理的内置插件进程（如 Windows CUA Helper）：pid → 插件名 */
  builtinPluginPids?: ReadonlyMap<number, string>;
  /**
   * 统计用 Job 的存活成员 PID。成员身份说明“由本 Host 派生”，
   * 用于补入 PPID 链已断开、但进程仍存活的孤儿根。
   */
  inclusionPids?: ReadonlySet<number>;
}

type Owner =
  | { kind: "agent"; agent: HostResourceUsageAgent }
  | { kind: "mcp"; child: ZCodeProcessChildProcess }
  | { kind: "builtin"; pluginName: string };

/** 进程归属的会话：进程由某个会话独占时才存在 */
interface ProcessSession {
  sessionId: string;
  sessionTitle?: string;
}

function commandDisplayName(command: string): string {
  const name = basename(command.trim()).replace(/\.exe$/i, "");
  return name || command.trim() || "process";
}

function ownerToRow(
  owner: Owner | undefined,
  sample: ProcessResourceSample,
  isOwnerRoot: boolean,
  session: ProcessSession | undefined,
  managedExecution: { workId: string; instance: string } | undefined,
): HostResourceUsageProcess {
  const cpuPercent = sample.cpuPercent;
  const memoryBytes = sample.rssKb * 1024;
  const sessionFields = session
    ? {
        sessionId: session.sessionId,
        ...(session.sessionTitle ? { sessionTitle: session.sessionTitle } : {}),
      }
    : {};
  // 终止能力只挂在核验过的执行根行上；`target` 原样透出实例标识，
  // 采样侧不解析它，调用方也只允许原样回传。
  const managedField = managedExecution
    ? { managedExecution: { workId: managedExecution.workId, target: managedExecution.instance } }
    : {};
  if (!owner) {
    return {
      pid: sample.pid,
      name: commandDisplayName(sample.command),
      category: "base",
      groupKey: "host",
      groupLabel: "host",
      cpuPercent,
      memoryBytes,
      ...sessionFields,
      ...managedField,
    };
  }
  if (owner.kind === "agent") {
    return {
      pid: sample.pid,
      name: isOwnerRoot
        ? formatZCodeAgentProcessName(owner.agent.provider, owner.agent.workspacePath)
        : commandDisplayName(sample.command),
      category: "base",
      groupKey: "cli",
      groupLabel: "cli",
      cpuPercent,
      memoryBytes,
      ...sessionFields,
      ...managedField,
    };
  }
  if (owner.kind === "builtin") {
    return {
      pid: sample.pid,
      name: commandDisplayName(sample.command),
      category: "builtin-plugin",
      groupKey: owner.pluginName,
      groupLabel: owner.pluginName,
      cpuPercent,
      memoryBytes,
      ...sessionFields,
      ...managedField,
    };
  }
  const { child } = owner;
  const groupLabel = child.pluginName ?? child.serverName;
  return {
    pid: sample.pid,
    name: isOwnerRoot ? child.serverName : commandDisplayName(sample.command),
    // 用户裁决：官方市场插件是内置插件，其余（第三方市场 + 自定义 MCP）全部算社区插件。
    category: child.mcpSource === "builtin" ? "builtin-plugin" : "community-plugin",
    groupKey: `${child.mcpSource}:${groupLabel}`,
    groupLabel,
    cpuPercent,
    memoryBytes,
    ...sessionFields,
    ...managedField,
  };
}

/**
 * 把 Host 的全部后代按“最近的已知祖先”归属：
 * MCP 根 pid → 对应插件；Agent pid → 基础服务 cli；无归属 → 基础服务 host 子进程。
 * Host 自身不在结果里（它的指标由 main 的 app.getAppMetrics 提供）。
 *
 * 会话归属是独立的一层：MCP 独占连接与工具派生进程根都带会话，
 * 沿进程树向下继承，让整棵子树都标出“来自哪个会话”。
 */
export function attributeHostProcessTree(
  options: AttributeHostProcessTreeOptions,
): HostResourceUsageProcess[] {
  const childrenByParent = new Map<number, number[]>();
  for (const sample of options.samples.values()) {
    const siblings = childrenByParent.get(sample.ppid) ?? [];
    siblings.push(sample.pid);
    childrenByParent.set(sample.ppid, siblings);
  }

  const ownerRoots = new Map<number, Owner>();
  /** 需要以“根名称”展示的已知根（Agent / MCP / 内置插件），工具根不在其中。 */
  const namedOwnerRootPids = new Set<number>();
  /** pid → 该进程（或其子树）归属的会话 */
  const sessionRoots = new Map<number, ProcessSession>();
  /**
   * pid → 可单独终止的执行目标。
   *
   * 只登记执行器确认过的执行根；终止能力不沿进程树继承，所以只按 pid 精确匹配，
   * 子进程一律保持只读。同一 pid 出现多个目标（理论上不可能，执行根各自独立）时
   * 丢全部而不是任选其一：无法唯一定位就不能宣称这一行可终止。
   */
  const managedByPid = new Map<
    number,
    { agentPid: number; sessionId: string; workId: string; instance: string }
  >();
  const ambiguousManagedPids = new Set<number>();

  const registerNamedOwnerRoot = (pid: number, owner: Owner): void => {
    ownerRoots.set(pid, owner);
    namedOwnerRootPids.add(pid);
  };
  // 工具根只是“归属到某 Agent”的补链证据，不能覆盖更明确的 MCP / 内置插件根。
  const registerFallbackOwnerRoot = (pid: number, owner: Owner): void => {
    if (!ownerRoots.has(pid)) ownerRoots.set(pid, owner);
  };
  const registerFallbackSessionRoot = (pid: number, session: ProcessSession): void => {
    if (!sessionRoots.has(pid)) sessionRoots.set(pid, session);
  };

  // 第一轮只登记明确的 Agent / MCP 根，保证后续工具根补链不会掩盖 MCP 归属。
  for (const agent of options.agents) {
    registerNamedOwnerRoot(agent.pid, { kind: "agent", agent });
    for (const child of agent.children) {
      registerNamedOwnerRoot(child.pid, { kind: "mcp", child });
      if (child.sessionId) {
        sessionRoots.set(child.pid, {
          sessionId: child.sessionId,
          ...(child.sessionTitle ? { sessionTitle: child.sessionTitle } : {}),
        });
      }
    }
  }
  for (const agent of options.agents) {
    for (const toolProcess of agent.toolProcesses) {
      // CLI 已报告的工具根即使因 ppid 重排脱离 Host 子树，也要沿 PPID 递归补入；
      // owner 归到对应 Agent，忽略 session 字段时仍能按树统计资源。
      registerFallbackOwnerRoot(toolProcess.pid, { kind: "agent", agent });
      registerFallbackSessionRoot(toolProcess.pid, {
        sessionId: toolProcess.sessionId,
        ...(toolProcess.sessionTitle ? { sessionTitle: toolProcess.sessionTitle } : {}),
      });
    }
  }
  for (const [pid, pluginName] of options.builtinPluginPids ?? []) {
    registerNamedOwnerRoot(pid, { kind: "builtin", pluginName });
  }

  // 受管执行目标：只登记执行器核验过的执行根，且只按 pid 精确匹配。
  // 实例标识在这里不参与比对——采样侧的创建时间来自 CIM，与 CLI 侧的原生
  // `GetProcessTimes` 存在数个 100ns 刻度的固有差异，逐字比较永远不相等；
  // 实例身份必须由 CLI 在停止前同步复核，Host 只负责「这一行是不是那个执行根」。
  for (const agent of options.agents) {
    for (const managed of agent.managedExecutions ?? []) {
      const existing = managedByPid.get(managed.pid);
      if (existing && (existing.workId !== managed.workId || existing.agentPid !== agent.pid)) {
        ambiguousManagedPids.add(managed.pid);
        managedByPid.delete(managed.pid);
        continue;
      }
      if (ambiguousManagedPids.has(managed.pid)) continue;
      managedByPid.set(managed.pid, {
        agentPid: agent.pid,
        sessionId: managed.sessionId,
        workId: managed.workId,
        instance: managed.instance,
      });
    }
  }

  /**
   * 取某行可用的终止目标。
   *
   * 行必须与执行根 pid 一致，且会话归属一致：归属冲突（行被继承成别的会话）
   * 或该行没有会话归属时一律只读，避免把「碰巧同 pid」当成同一次执行。
   */
  const managedTargetFor = (
    pid: number,
    session: ProcessSession | undefined,
  ): { workId: string; instance: string } | undefined => {
    const managed = managedByPid.get(pid);
    if (!managed || !session) return undefined;
    if (managed.sessionId !== session.sessionId) return undefined;
    return { workId: managed.workId, instance: managed.instance };
  };

  const rows: HostResourceUsageProcess[] = [];
  const visited = new Set<number>([options.hostPid]);
  const visit = (
    pid: number,
    inheritedOwner: Owner | undefined,
    inheritedSession: ProcessSession | undefined,
  ): void => {
    for (const childPid of childrenByParent.get(pid) ?? []) {
      if (visited.has(childPid)) continue;
      visited.add(childPid);
      const sample = options.samples.get(childPid);
      if (!sample) continue;
      const rootOwner = ownerRoots.get(childPid);
      const owner = rootOwner ?? inheritedOwner;
      const session = sessionRoots.get(childPid) ?? inheritedSession;
      rows.push(
        ownerToRow(
          owner,
          sample,
          namedOwnerRootPids.has(childPid),
          session,
          managedTargetFor(childPid, session),
        ),
      );
      visit(childPid, owner, session);
    }
  };
  visit(options.hostPid, undefined, undefined);

  // Agent 注册表里已知但不在 Host 子树下的进程（极端情况：ppid 被重排为 1）也补进来，避免拓扑丢行。
  for (const [pid, owner] of ownerRoots) {
    if (visited.has(pid)) continue;
    const sample = options.samples.get(pid);
    if (!sample) continue;
    visited.add(pid);
    const session = sessionRoots.get(pid);
    rows.push(
      ownerToRow(
        owner,
        sample,
        namedOwnerRootPids.has(pid),
        session,
        managedTargetFor(pid, session),
      ),
    );
    visit(pid, owner, session);
  }

  // 统计 Job 成员是成员身份证据：中间父进程退出后 PPID 链断开，
  // 这些后代既不在 Host 子树下、也没有工具根登记，但仍属于本次 Host 的工作负载。
  // 放在最后补入，已知 owner 与会话优先，不会被匿名行覆盖。
  for (const pid of options.inclusionPids ?? []) {
    if (visited.has(pid)) continue;
    const sample = options.samples.get(pid);
    if (!sample) continue;
    visited.add(pid);
    rows.push(ownerToRow(undefined, sample, false, undefined, undefined));
    visit(pid, undefined, undefined);
  }

  return rows.sort((left, right) => left.pid - right.pid);
}
