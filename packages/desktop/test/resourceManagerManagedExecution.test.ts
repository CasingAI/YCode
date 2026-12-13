import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { HostMessageTypes } from "@zcode/shared";
import {
  forgetHostManagedExecutions,
  recordHostManagedExecutions,
  requestManagedExecutionStop,
  resolveManagedExecutionStopResult,
} from "../src/main/resourceManagerManagedExecution.js";

/**
 * 资源管理器受管执行终止的 main 侧路由
 * （docs/specs/resource-manager-process-session-attribution.md「终止目标标注」）。
 *
 * 授权单位是「当前快照里某个 Host 回报的已核验目标」：不匹配的条目直接 stale，
 * 只向原归属 Host 转发，不广播、不启动新 Host、不回退到按 PID 终止。
 */

interface PostedStop {
  type: string;
  requestId: string;
  sessionId: string;
  targets: Array<{ workId: string; target: string }>;
}

function useTimers(t: TestContext): void {
  t.mock.timers.enable({ apis: ["setTimeout"] });
}

function managedRow(sessionId: string, workId: string, target: string) {
  return { sessionId, managedExecution: { workId, target } };
}

function hostChild(): {
  child: { postMessage: (message: PostedStop) => void };
  posted: PostedStop[];
} {
  const posted: PostedStop[] = [];
  return {
    posted,
    child: {
      postMessage: (message) => {
        if (message.type === HostMessageTypes.ManagedExecutionStopRequest) posted.push(message);
      },
    },
  };
}

/** 清理本测试登记的 Host 目标，避免模块级登记簿串到下一个用例 */
function forgetAll(labels: string[]): void {
  for (const label of labels) forgetHostManagedExecutions(label);
}

test("命中完整采样登记的目标时只转发给原 Host", async (t) => {
  useTimers(t);
  const label = "host-a";
  recordHostManagedExecutions(label, [managedRow("s1", "w1", "i1")], "complete");
  const { child, posted } = hostChild();
  const promise = requestManagedExecutionStop(
    { sessionId: "s1", targets: [{ workId: "w1", target: "i1" }] },
    (requested) => (requested === label ? child : undefined),
  );

  assert.equal(posted.length, 1);
  assert.equal(posted[0]?.type, HostMessageTypes.ManagedExecutionStopRequest);
  assert.deepEqual(posted[0]?.targets, [{ workId: "w1", target: "i1" }]);

  resolveManagedExecutionStopResult(label, {
    type: "managed-execution-stop-result",
    requestId: posted[0]!.requestId,
    status: "done",
    results: [{ workId: "w1", outcome: "accepted" }],
  });
  assert.deepEqual(await promise, {
    status: "done",
    results: [{ workId: "w1", outcome: "accepted" }],
  });
  forgetAll([label]);
});

test("非完整采样的目标不登记，请求直接回 stale 且不转发", async () => {
  const label = "host-pending";
  recordHostManagedExecutions(label, [managedRow("s2", "w2", "i2")], "pending");
  const { child, posted } = hostChild();

  const result = await requestManagedExecutionStop(
    { sessionId: "s2", targets: [{ workId: "w2", target: "i2" }] },
    () => child,
  );

  assert.equal(posted.length, 0);
  assert.deepEqual(result, { status: "done", results: [{ workId: "w2", outcome: "stale" }] });
  forgetAll([label]);
});

test("target 与新快照不一致时回 stale：PID 复用后不能停错执行", async (t) => {
  useTimers(t);
  const label = "host-b";
  recordHostManagedExecutions(label, [managedRow("s1", "w1", "i-new")], "complete");
  const { child, posted } = hostChild();

  const result = await requestManagedExecutionStop(
    { sessionId: "s1", targets: [{ workId: "w1", target: "i-old" }] },
    () => child,
  );

  assert.equal(posted.length, 0);
  assert.deepEqual(result, { status: "done", results: [{ workId: "w1", outcome: "stale" }] });
  forgetAll([label]);
});

test("Host 已退出时按 stale 交付，不重启也不报失败", async () => {
  const label = "host-gone";
  recordHostManagedExecutions(label, [managedRow("s1", "w1", "i1")], "complete");

  const result = await requestManagedExecutionStop(
    { sessionId: "s1", targets: [{ workId: "w1", target: "i1" }] },
    () => undefined,
  );

  assert.deepEqual(result, { status: "done", results: [{ workId: "w1", outcome: "stale" }] });
  forgetAll([label]);
});

test("重复 workId 只提交一次", async (t) => {
  useTimers(t);
  const label = "host-dedup";
  recordHostManagedExecutions(label, [managedRow("s1", "w1", "i1")], "complete");
  const { child, posted } = hostChild();
  const promise = requestManagedExecutionStop(
    {
      sessionId: "s1",
      targets: [
        { workId: "w1", target: "i1" },
        { workId: "w1", target: "i1" },
      ],
    },
    () => child,
  );

  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0]?.targets, [{ workId: "w1", target: "i1" }]);

  resolveManagedExecutionStopResult(label, {
    type: "managed-execution-stop-result",
    requestId: posted[0]!.requestId,
    status: "done",
    results: [{ workId: "w1", outcome: "accepted" }],
  });
  const result = await promise;
  assert.deepEqual(result.results, [{ workId: "w1", outcome: "accepted" }]);
  forgetAll([label]);
});

test("多个 Host 的目标分别转发，各自回帖后合并", async (t) => {
  useTimers(t);
  const labelA = "host-multi-a";
  const labelB = "host-multi-b";
  recordHostManagedExecutions(labelA, [managedRow("s1", "w1", "i1")], "complete");
  recordHostManagedExecutions(labelB, [managedRow("s1", "w2", "i2")], "complete");
  const a = hostChild();
  const b = hostChild();
  const promise = requestManagedExecutionStop(
    {
      sessionId: "s1",
      targets: [
        { workId: "w1", target: "i1" },
        { workId: "w2", target: "i2" },
      ],
    },
    (requested) => (requested === labelA ? a.child : b.child),
  );

  assert.equal(a.posted.length, 1);
  assert.equal(b.posted.length, 1);
  resolveManagedExecutionStopResult(labelA, {
    type: "managed-execution-stop-result",
    requestId: a.posted[0]!.requestId,
    status: "done",
    results: [{ workId: "w1", outcome: "accepted" }],
  });
  resolveManagedExecutionStopResult(labelB, {
    type: "managed-execution-stop-result",
    requestId: b.posted[0]!.requestId,
    status: "done",
    results: [{ workId: "w2", outcome: "stale" }],
  });

  const result = await promise;
  assert.deepEqual(result.results, [
    { workId: "w1", outcome: "accepted" },
    { workId: "w2", outcome: "stale" },
  ]);
  forgetAll([labelA, labelB]);
});

test("回帖来自别的 Host 时被忽略：只有被转发的那一个 Host 能结算", async (t) => {
  useTimers(t);
  const label = "host-owner";
  recordHostManagedExecutions(label, [managedRow("s1", "w1", "i1")], "complete");
  const { child, posted } = hostChild();
  const promise = requestManagedExecutionStop(
    { sessionId: "s1", targets: [{ workId: "w1", target: "i1" }] },
    () => child,
  );
  const requestId = posted[0]!.requestId;

  resolveManagedExecutionStopResult("host-imposter", {
    type: "managed-execution-stop-result",
    requestId,
    status: "done",
    results: [{ workId: "w1", outcome: "accepted" }],
  });
  // 仍未结算：用超时证明 impostor 的回帖没有被采纳。
  t.mock.timers.tick(15_000);
  const result = await promise;
  // 顶层 done 表示「请求已逐项结算」；单 Host 无回帖的结论落在逐项结果里。
  assert.equal(result.status, "done");
  assert.deepEqual(result.results, [{ workId: "w1", outcome: "failed", reasonCode: "timeout" }]);
  forgetAll([label]);
});

test("Host 回 unsupported 时逐项记 failed，不报成成功", async (t) => {
  useTimers(t);
  const label = "host-unsupported";
  recordHostManagedExecutions(label, [managedRow("s1", "w1", "i1")], "complete");
  const { child, posted } = hostChild();
  const promise = requestManagedExecutionStop(
    { sessionId: "s1", targets: [{ workId: "w1", target: "i1" }] },
    () => child,
  );

  resolveManagedExecutionStopResult(label, {
    type: "managed-execution-stop-result",
    requestId: posted[0]!.requestId,
    status: "unsupported",
    error: "method not found",
  });
  const result = await promise;
  assert.deepEqual(result.results, [
    { workId: "w1", outcome: "failed", reasonCode: "method not found" },
  ]);
  forgetAll([label]);
});

test("Host 无回帖时超时按逐项 failed 结算", async (t) => {
  useTimers(t);
  const label = "host-timeout";
  recordHostManagedExecutions(label, [managedRow("s1", "w1", "i1")], "complete");
  const { child } = hostChild();
  const promise = requestManagedExecutionStop(
    { sessionId: "s1", targets: [{ workId: "w1", target: "i1" }] },
    () => child,
  );

  t.mock.timers.tick(15_000);
  const result = await promise;
  assert.equal(result.status, "done");
  assert.deepEqual(result.results, [{ workId: "w1", outcome: "failed", reasonCode: "timeout" }]);
  forgetAll([label]);
});

test("Host 注销后旧目标立即失效", async () => {
  const label = "host-forget";
  recordHostManagedExecutions(label, [managedRow("s1", "w1", "i1")], "complete");
  forgetHostManagedExecutions(label);

  const result = await requestManagedExecutionStop(
    { sessionId: "s1", targets: [{ workId: "w1", target: "i1" }] },
    () => undefined,
  );
  assert.deepEqual(result, { status: "done", results: [{ workId: "w1", outcome: "stale" }] });
});

test("同一工作在快照、Host 或请求内有冲突时不按顺序任选目标", async () => {
  const a = managedRow("session", "work", "a");
  const b = managedRow("session", "work", "b");
  for (const [rows, other, targets] of [
    [[a, b], [], [b.managedExecution]],
    [[a], [a], [a.managedExecution]],
    [[a, a], [], [a.managedExecution, b.managedExecution]],
  ] as const) {
    recordHostManagedExecutions("first", rows, "complete");
    recordHostManagedExecutions("second", other, "complete");
    let forwarded = false;
    const result = await requestManagedExecutionStop(
      { sessionId: "session", targets: [...targets] },
      () => {
        forwarded = true;
        return undefined;
      },
    );
    assert.equal(forwarded, false);
    assert.deepEqual(result.results, [{ workId: "work", outcome: "stale" }]);
    forgetAll(["first", "second"]);
  }
});
