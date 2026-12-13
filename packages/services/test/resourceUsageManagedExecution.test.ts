import assert from "node:assert/strict";
import test from "node:test";
import {
  attributeHostProcessTree,
  type HostResourceUsageAgent,
} from "../src/process/hostProcessAttribution.js";
import type { ProcessResourceSample } from "../src/process/processResourceSampler.js";

// 资源管理器的可终止目标标注（docs/specs/resource-manager-process-session-attribution.md）：
// 目标来自执行器核验过的执行根，且该行会话必须与目标会话一致；
// 同树子孙共用根目标，归属冲突或没有会话归属时一律只读。
//
// 实例标识（instance）不参与 Host 侧比对：采样侧创建时间来自 CIM，与 CLI 侧原生
// GetProcessTimes 有几个 100ns 刻度的固有差异，逐字比较永远不相等；
// 实例身份由 CLI 在停止前同步复核，Host 只负责「这一行是不是那个执行根」。

const HOST_PID = 100;

function sample(pid: number, ppid: number, command: string): ProcessResourceSample {
  return { pid, ppid, rssKb: 1024, cpuPercent: 1, command };
}

function agent(overrides: Partial<HostResourceUsageAgent> = {}): HostResourceUsageAgent {
  return {
    pid: 200,
    provider: "glm",
    workspacePath: "/repo/YCode",
    children: [],
    toolProcesses: [],
    ...overrides,
  };
}

function managed(
  overrides: Partial<{ sessionId: string; workId: string; pid: number; instance: string }> = {},
) {
  return {
    sessionId: "sess-1",
    workId: "work-1",
    pid: 300,
    instance: "639313857320189978",
    ...overrides,
  };
}

test("已核验执行根行带 target，同树子孙共用根目标终止能力", () => {
  const samples = new Map<number, ProcessResourceSample>([
    [HOST_PID, sample(HOST_PID, 1, "ycode-host")],
    [200, sample(200, HOST_PID, "ycode-cli")],
    [300, sample(300, 200, "bash")],
    [301, sample(301, 300, "node")],
  ]);

  const rows = attributeHostProcessTree({
    samples,
    hostPid: HOST_PID,
    agents: [
      agent({
        toolProcesses: [{ pid: 300, sessionId: "sess-1", sessionTitle: "开发服务器" }],
        managedExecutions: [managed()],
      }),
    ],
  });
  const byPid = new Map(rows.map((row) => [row.pid, row]));

  assert.deepEqual(byPid.get(300)?.managedExecution, {
    workId: "work-1",
    target: "639313857320189978",
  });
  // 子进程行只能回传同一个根目标。
  assert.equal(byPid.get(301)?.sessionId, "sess-1");
  assert.deepEqual(byPid.get(301)?.managedExecution, byPid.get(300)?.managedExecution);
});

test("目标会话与行会话不一致时只读：不把撞 pid 的行当成同一次执行", () => {
  const samples = new Map<number, ProcessResourceSample>([
    [HOST_PID, sample(HOST_PID, 1, "ycode-host")],
    [200, sample(200, HOST_PID, "ycode-cli")],
    [300, sample(300, 200, "bash")],
  ]);

  const rows = attributeHostProcessTree({
    samples,
    hostPid: HOST_PID,
    agents: [
      agent({
        toolProcesses: [{ pid: 300, sessionId: "sess-other" }],
        managedExecutions: [managed({ sessionId: "sess-1" })],
      }),
    ],
  });

  assert.equal(rows.find((row) => row.pid === 300)?.managedExecution, undefined);
});

test("没有会话归属的根行不带目标", () => {
  const samples = new Map<number, ProcessResourceSample>([
    [HOST_PID, sample(HOST_PID, 1, "ycode-host")],
    [200, sample(200, HOST_PID, "ycode-cli")],
    [300, sample(300, 200, "bash")],
  ]);

  const rows = attributeHostProcessTree({
    samples,
    hostPid: HOST_PID,
    agents: [agent({ managedExecutions: [managed()] })],
  });

  assert.equal(rows.find((row) => row.pid === 300)?.managedExecution, undefined);
});

test("同一 pid 被两个 Agent 报成不同目标时全部只读", () => {
  const samples = new Map<number, ProcessResourceSample>([
    [HOST_PID, sample(HOST_PID, 1, "ycode-host")],
    [200, sample(200, HOST_PID, "ycode-cli")],
    [201, sample(201, HOST_PID, "ycode-cli")],
    [300, sample(300, 200, "bash")],
  ]);

  const rows = attributeHostProcessTree({
    samples,
    hostPid: HOST_PID,
    agents: [
      agent({
        pid: 200,
        toolProcesses: [{ pid: 300, sessionId: "sess-1" }],
        managedExecutions: [managed({ workId: "work-a" })],
      }),
      agent({
        pid: 201,
        toolProcesses: [{ pid: 300, sessionId: "sess-1" }],
        managedExecutions: [managed({ workId: "work-b" })],
      }),
    ],
  });

  assert.equal(rows.find((row) => row.pid === 300)?.managedExecution, undefined);
});

test("旧 CLI 不带 managedExecutions 时保持只读但会话标注不变", () => {
  const samples = new Map<number, ProcessResourceSample>([
    [HOST_PID, sample(HOST_PID, 1, "ycode-host")],
    [200, sample(200, HOST_PID, "ycode-cli")],
    [300, sample(300, 200, "bash")],
  ]);

  const rows = attributeHostProcessTree({
    samples,
    hostPid: HOST_PID,
    agents: [agent({ toolProcesses: [{ pid: 300, sessionId: "sess-1" }] })],
  });
  const row = rows.find((entry) => entry.pid === 300);

  assert.equal(row?.sessionId, "sess-1");
  assert.equal(row?.managedExecution, undefined);
});

test("统计 Job 补入的断链行即便撞上执行根 pid 也不带目标", () => {
  const samples = new Map<number, ProcessResourceSample>([
    [HOST_PID, sample(HOST_PID, 1, "ycode-host")],
    [200, sample(200, HOST_PID, "ycode-cli")],
    // 300 已不在可见的 PPID 链上，只由统计 Job 成员补入，且没有会话归属。
    [300, sample(300, 999_999, "bash")],
  ]);

  const rows = attributeHostProcessTree({
    samples,
    hostPid: HOST_PID,
    agents: [agent({ managedExecutions: [managed()] })],
    inclusionPids: new Set([300]),
  });

  assert.deepEqual(
    rows.map((row) => row.pid),
    [200, 300],
  );
  assert.equal(rows.find((row) => row.pid === 300)?.managedExecution, undefined);
});

test("脱离 Host 的工具根仍覆盖多级后代，在同会话工具、插件及未核验执行根处截断", () => {
  const samples = new Map<number, ProcessResourceSample>();
  for (const [pid, parent] of [
    [300, 999],
    [301, 300],
    [302, 301],
    [310, 301],
    [311, 310],
    [320, 301],
    [321, 320],
    [330, 301],
    [331, 330],
    [340, 301],
    [341, 340],
    [350, 301],
    [351, 350],
  ] as const) {
    samples.set(pid, sample(pid, parent, "node"));
  }
  const rows = attributeHostProcessTree({
    samples,
    hostPid: HOST_PID,
    builtinPluginPids: new Map([[320, "helper"]]),
    agents: [
      agent({
        children: [{ pid: 350, serverName: "mcp", mcpSource: "builtin", sessionId: "sess-1" }],
        toolProcesses: [300, 310, 340].map((pid) => ({ pid, sessionId: "sess-1" })),
        managedExecutions: [
          managed(),
          managed({ pid: 330, workId: "missing-tool" }),
          managed({ pid: 340, workId: "nested", instance: "nested-instance" }),
        ],
      }),
    ],
  });
  assert.deepEqual(
    rows
      .filter((row) => row.managedExecution)
      .map((row) => [row.pid, row.managedExecution?.workId]),
    [
      [300, "work-1"],
      [301, "work-1"],
      [302, "work-1"],
      [340, "nested"],
      [341, "nested"],
    ],
  );
});

test("执行实例冲突、工具根来自其他 Agent 或多个会话时整树只读", () => {
  const samples = new Map([
    [300, sample(300, 999, "bash")],
    [301, sample(301, 300, "node")],
  ]);
  const tool = { pid: 300, sessionId: "sess-1" };
  for (const agents of [
    [
      agent({
        toolProcesses: [tool],
        managedExecutions: [managed(), managed({ instance: "replacement" })],
      }),
    ],
    [agent({ toolProcesses: [tool] }), agent({ pid: 201, managedExecutions: [managed()] })],
    [
      agent({
        toolProcesses: [tool, { ...tool, sessionId: "other" }],
        managedExecutions: [managed()],
      }),
    ],
  ]) {
    const rows = attributeHostProcessTree({ samples, hostPid: HOST_PID, agents });
    assert.equal(rows.length, 2);
    assert.ok(rows.every((row) => !row.managedExecution));
  }
});
