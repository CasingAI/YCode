// ============================================================
// Sandbox 阶段4测试：后台 ID、TaskOutput 窗口 console、用户停止终止前台、
// 超时摘后台、重置旧 ID 失败、未完成后台挡回收
// ============================================================
// 验收场景 8/9/10 的单测版：显式后台拿 ID；未完成只有 console 无 return；
// filter 只返回命中行；用户停止按条终止前台求值、到期仍摘后台；重置后旧 ID 失败。

import assert from "node:assert/strict";
import test from "node:test";
import {
  CoreErrorType,
  SandboxOutputSchema,
  isCoreError,
  type HttpClientPort,
  type SessionId,
  type ToolExecutionContext,
} from "@zcode/contracts";
import {
  InMemoryRuntimeTaskRegistry,
  hasRunningBackgroundRuntimeTask,
} from "../src/runtime-task/registry.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import { stopBackgroundTask } from "../src/runtime/methods/background.js";
import { SandboxBackgroundEvalManager } from "../src/sandbox/background-eval-manager.js";
import { SandboxInstance } from "../src/sandbox/instance.js";
import { getSandboxInstanceTable } from "../src/sandbox/session.js";
import { executeWithTimeout, ToolDeadline } from "../src/tool/executor/timeout.js";
import { sandboxToolEntry } from "../src/tool/handlers/sandbox.js";
import { projectTask } from "../src/tool/handlers/task-output-projection.js";

function fakeContext(sessionId: SessionId, abortSignal?: AbortSignal): ToolExecutionContext {
  return {
    toolCallId: "call_sandbox_bg_1",
    abortSignal: abortSignal ?? new AbortController().signal,
    sessionId,
    workingDirectory: "/work",
    workspaceRoot: "/work",
  } as unknown as ToolExecutionContext;
}

function fakeProjectContext(sessionId: SessionId): ToolExecutionContext {
  return {
    toolCallId: "call_task_output_1",
    abortSignal: new AbortController().signal,
    sessionId,
    workingDirectory: "/work",
    workspaceRoot: "/work",
  } as unknown as ToolExecutionContext;
}

function freshSession(prefix: string): SessionId {
  return `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}` as SessionId;
}

/** Worker 化后 console 经消息通道回传：轮询主线程镜像，避免用固定 sleep 猜时序。 */
async function waitForConsole(taskId: string, needle: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const window = getSandboxInstanceTable().readConsoleWindowForBackground(taskId, {});
    if (window.consoleLines.some((line) => line.text.includes(needle))) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`console line not projected before timeout: ${needle}`);
}

test("后台快照保存失败仍唤醒终态 waiter", { timeout: 1_000 }, async () => {
  const sessionId = freshSession("sess_sandbox_bg_save_failure");
  const entry = {
    instance: {
      consoleRing: { watermark: () => 0 },
      // 管理器经 startEval 启动（拿 requestId 供按条终止），桩同步给回终态。
      startEval: () => ({
        requestId: 1,
        done: Promise.resolve({
          alive: true,
          result: { kind: "completed", returnText: "ok", consoleLines: [], consoleTruncated: false },
        }),
      }),
      heapBytes: () => undefined,
    } as unknown as SandboxInstance,
    fresh: true,
    executions: [],
  };
  const manager = new SandboxBackgroundEvalManager({
    getEntry: () => entry,
    appendExecution: () => undefined,
    saveEntrySnapshot: async () => {
      throw new Error("save failed");
    },
    disposeEntry: () => undefined,
  });
  const taskId = manager.start({ sessionId, code: "return 'ok';", timeoutMs: 1_000 }, entry);
  const settled = await manager.waitFor(taskId);
  assert.equal(settled?.status, "completed");
  assert.equal(settled?.returnText, "ok");
});

test("显式后台：返回 backgrounded + sandbox_ 前缀 ID，后台态文案带 ID 与 TaskOutput 指引", async () => {
  const sessionId = freshSession("sess_sandbox_bg_explicit");
  try {
    const output = SandboxOutputSchema.parse(
      await sandboxToolEntry.handler(
        { description: "后台算一下", code: "return 1+1;", runInBackground: true },
        fakeContext(sessionId),
      ),
    );
    assert.equal(output.status, "backgrounded");
    assert.ok(output.backgroundTaskId?.startsWith("sandbox_"));
    const text = sandboxToolEntry.formatModelContent?.(output) ?? "";
    assert.ok(text.includes(output.backgroundTaskId as string));
    assert.ok(text.includes("TaskOutput"));
    // 后台结算：等终态后实例表的快照为 completed。
    const settled = await getSandboxInstanceTable().waitForBackgroundEval(
      output.backgroundTaskId as string,
    );
    assert.equal(settled?.status, "completed");
    assert.equal(settled?.returnText, "2");
  } finally {
    getSandboxInstanceTable().dispose(sessionId);
  }
});

test("未完成时 TaskOutput 只有窗口 console、无 return；完成时带 return", async () => {
  const sessionId = freshSession("sess_sandbox_bg_window");
  const registry = new InMemoryRuntimeTaskRegistry();
  try {
    const output = SandboxOutputSchema.parse(
      await sandboxToolEntry.handler(
        {
          description: "慢任务",
          code: 'console.log("hello-bg"); await new Promise((r) => setTimeout(r, 300)); return "done-bg";',
          runInBackground: true,
        },
        fakeContext(sessionId),
      ),
    );
    const taskId = output.backgroundTaskId as string;
    registry.register({
      taskId,
      agentId: taskId,
      agentType: "local_sandbox",
      description: "Sandbox background evaluation",
      isBackgrounded: true,
      startedAt: new Date(),
      status: "running",
      taskType: "local_sandbox",
      type: "local_sandbox",
    });
    // 未完成投影：有 console、无 result（return）。
    // Worker 化后 console 经消息通道回传，等事件落到主线程镜像再投影。
    await waitForConsole(taskId, "hello-bg");
    const running = await projectTask(registry.get(taskId)!, fakeProjectContext(sessionId));
    assert.equal(running.status, "running");
    assert.ok(running.output.includes("hello-bg"));
    assert.equal((running as { result?: string }).result, undefined);
    // 完成后投影：console + return 都在。
    const settled = await getSandboxInstanceTable().waitForBackgroundEval(taskId);
    assert.equal(settled?.status, "completed");
    registry.update(taskId, (current) => ({
      ...current,
      status: "completed",
      completedAt: new Date(),
    }));
    const done = await projectTask(registry.get(taskId)!, fakeProjectContext(sessionId));
    assert.equal(done.status, "completed");
    assert.ok(done.output.includes("hello-bg"));
    assert.ok(done.output.includes("done-bg"));
    assert.equal((done as { result?: string }).result, "done-bg");
  } finally {
    getSandboxInstanceTable().dispose(sessionId);
  }
});

test("consoleFilter 只返回命中行", async () => {
  const sessionId = freshSession("sess_sandbox_bg_filter");
  const registry = new InMemoryRuntimeTaskRegistry();
  try {
    const output = SandboxOutputSchema.parse(
      await sandboxToolEntry.handler(
        {
          description: "多行日志",
          code: 'console.log("apple one"); console.log("banana two"); return "ok";',
          runInBackground: true,
        },
        fakeContext(sessionId),
      ),
    );
    const taskId = output.backgroundTaskId as string;
    registry.register({
      taskId,
      agentId: taskId,
      agentType: "local_sandbox",
      description: "Sandbox background evaluation",
      isBackgrounded: true,
      startedAt: new Date(),
      status: "running",
      taskType: "local_sandbox",
      type: "local_sandbox",
    });
    await getSandboxInstanceTable().waitForBackgroundEval(taskId);
    registry.update(taskId, (current) => ({
      ...current,
      status: "completed",
      completedAt: new Date(),
    }));
    const filtered = await projectTask(registry.get(taskId)!, fakeProjectContext(sessionId), {
      consoleFilter: "banana",
    });
    assert.ok(filtered.output.includes("banana two"));
    assert.ok(!filtered.output.includes("apple one"));
    // return 不受 filter 影响，仍带上。
    assert.equal((filtered as { result?: string }).result, "ok");
  } finally {
    getSandboxInstanceTable().dispose(sessionId);
  }
});

test("前台 Stop：该条求值被按条终止（死循环也停），实例与 LocalStorage 存活", { timeout: 15_000 }, async () => {
  const sessionId = freshSession("sess_sandbox_bg_stop");
  const controller = new AbortController();
  try {
    // 先落一个 LocalStorage 标记：终止后再读，证明按条终止不伤实例状态。
    const seeded = SandboxOutputSchema.parse(
      await sandboxToolEntry.handler(
        {
          description: "落标记",
          code: 'localStorage.setItem("stop-marker", "kept"); return "seeded";',
          timeout: 30_000,
        },
        fakeContext(sessionId),
      ),
    );
    assert.equal(seeded.status, "success");
    // 前台死循环，150ms 后用户停止：终止的是这一条 JS，不再摘后台。
    const pending = sandboxToolEntry.handler(
      {
        description: "停得掉的任务",
        code: 'console.log("before-abort"); while (true) {}',
        timeout: 60_000,
      },
      fakeContext(sessionId, controller.signal),
    );
    setTimeout(() => controller.abort(), 150);
    let caught: unknown;
    let threw = false;
    try {
      await pending;
    } catch (error) {
      threw = true;
      caught = error;
    }
    assert.ok(threw, "用户停止应以取消错误收尾，而非交回 backgrounded");
    assert.ok(isCoreError(caught));
    assert.equal(caught.type, CoreErrorType.ToolCancelled);
    const context = caught.context as { code?: string; backgroundTaskId?: string };
    assert.equal(context.code, "sandbox_eval_cancelled");
    const taskId = context.backgroundTaskId as string;
    assert.ok(taskId?.startsWith("sandbox_"));
    // 该条结算为取消失败。终止可能落在求值尚未开跑（先停后跑）或已开跑两种
    // 时序：取消语义不受影响，但「终止前的 console 是否进环」依赖时序，
    // 确定性覆盖放在实例层用例（见下方「终止前的 console 保留」）。
    const settled = await getSandboxInstanceTable().waitForBackgroundEval(taskId);
    assert.equal(settled?.status, "failed");
    assert.equal(settled?.error?.code, "sandbox_eval_cancelled");
    // 实例存活：LocalStorage 保留，后续求值照常完成。
    const followUp = SandboxOutputSchema.parse(
      await sandboxToolEntry.handler(
        {
          description: "终止后跟进",
          code: 'return localStorage.getItem("stop-marker");',
          timeout: 30_000,
        },
        fakeContext(sessionId),
      ),
    );
    assert.equal(followUp.status, "success");
    assert.equal(followUp.returnText, "kept");
  } finally {
    getSandboxInstanceTable().dispose(sessionId);
  }
});

test("重置后旧 ID 读失败（error），LocalStorage 提示仍在", async () => {
  const sessionId = freshSession("sess_sandbox_bg_reset");
  const registry = new InMemoryRuntimeTaskRegistry();
  try {
    const output = SandboxOutputSchema.parse(
      await sandboxToolEntry.handler(
        { description: "后台任务", code: "return 1;", runInBackground: true },
        fakeContext(sessionId),
      ),
    );
    const taskId = output.backgroundTaskId as string;
    registry.register({
      taskId,
      agentId: taskId,
      agentType: "local_sandbox",
      description: "Sandbox background evaluation",
      isBackgrounded: true,
      startedAt: new Date(),
      status: "running",
      taskType: "local_sandbox",
      type: "local_sandbox",
    });
    await getSandboxInstanceTable().waitForBackgroundEval(taskId);
    // 重置销毁实例：旧 ID 失效。
    await getSandboxInstanceTable().reset(sessionId);
    const projected = await projectTask(registry.get(taskId)!, fakeProjectContext(sessionId));
    assert.ok(projected.error);
    assert.ok(projected.error.includes("已销毁"));
  } finally {
    getSandboxInstanceTable().dispose(sessionId);
  }
});

test("未完成沙盒后台挡回收：running 计入，结算后不再挡", async () => {
  const sessionId = freshSession("sess_sandbox_bg_residency");
  const registry = new InMemoryRuntimeTaskRegistry();
  try {
    const output = SandboxOutputSchema.parse(
      await sandboxToolEntry.handler(
        {
          description: "挡回收的任务",
          code: 'await new Promise((r) => setTimeout(r, 200)); return "ok";',
          runInBackground: true,
        },
        fakeContext(sessionId),
      ),
    );
    const taskId = output.backgroundTaskId as string;
    registry.register({
      taskId,
      agentId: taskId,
      agentType: "local_sandbox",
      description: "Sandbox background evaluation",
      isBackgrounded: true,
      startedAt: new Date(),
      status: "running",
      taskType: "local_sandbox",
      type: "local_sandbox",
    });
    // 未完成：挡回收（与 Bash 后台同一口径）。
    assert.equal(hasRunningBackgroundRuntimeTask(registry), true);
    await getSandboxInstanceTable().waitForBackgroundEval(taskId);
    registry.update(taskId, (current) => ({
      ...current,
      status: "completed",
      completedAt: new Date(),
    }));
    assert.equal(hasRunningBackgroundRuntimeTask(registry), false);
  } finally {
    getSandboxInstanceTable().dispose(sessionId);
  }
});

test("执行器级停止：executeWithTimeout + abort 该条被终止并抛取消（用户停止≠到期）", async () => {
  const sessionId = freshSession("sess_sandbox_bg_exec_stop");
  // 原因与修复依据：用户停止（无类型 reason）与执行器 deadline 到期（ToolTimeout
  // reason）必须分流——前者按条终止并以取消收尾，后者仍摘后台（下一用例）。
  // joinOnCancel 语义保留：执行器等 handler 自行落地再收尾，交回的是真实结果——
  // 这里是取消错误而不是 backgrounded 输出。
  const executionAbortController = new AbortController();
  const deadline = new ToolDeadline(60_000);
  try {
    const pending = executeWithTimeout(
      sandboxToolEntry.handler,
      {
        description: "执行器级停止探针",
        code: 'console.log("exec-before-abort"); await new Promise((r) => setTimeout(r, 400)); console.log("exec-after-abort"); return "exec-late";',
        timeout: 60_000,
      },
      fakeContext(sessionId, executionAbortController.signal),
      deadline,
      executionAbortController,
      sandboxToolEntry,
    );
    setTimeout(() => executionAbortController.abort(), 50);
    let caught: unknown;
    let threw = false;
    try {
      await pending;
    } catch (error) {
      threw = true;
      caught = error;
    }
    assert.ok(threw, "用户停止应以取消错误收尾，而非交回 backgrounded");
    assert.ok(isCoreError(caught));
    assert.equal(caught.type, CoreErrorType.ToolCancelled);
    const context = caught.context as { code?: string; backgroundTaskId?: string };
    assert.equal(context.code, "sandbox_eval_cancelled");
    // 该条已终止：结算为取消失败。先停后跑的时序下终止前 console 可能为空，
    // 正向断言由实例层用例覆盖；这里只断言终止后的输出不再出现。
    const taskId = context.backgroundTaskId as string;
    assert.ok(taskId?.startsWith("sandbox_"));
    const settled = await getSandboxInstanceTable().waitForBackgroundEval(taskId);
    assert.equal(settled?.status, "failed");
    assert.equal(settled?.error?.code, "sandbox_eval_cancelled");
    assert.equal(settled?.returnText, undefined);
    const window = getSandboxInstanceTable().readConsoleWindowForBackground(taskId, {});
    const text = window.consoleLines.map((line) => line.text).join("\n");
    assert.ok(!text.includes("exec-after-abort"));
  } finally {
    deadline.clear();
    getSandboxInstanceTable().dispose(sessionId);
  }
});

test("执行器级超时：墙钟 deadline 到期仍交回 backgrounded，而非超时失败", async () => {
  const sessionId = freshSession("sess_sandbox_bg_exec_timeout");
  const executionAbortController = new AbortController();
  // 墙钟 50ms 到期 abort；handler 输入超时给 60s，保证先到期的是执行器 deadline。
  const deadline = new ToolDeadline(50);
  try {
    const output = SandboxOutputSchema.parse(
      await executeWithTimeout(
        sandboxToolEntry.handler,
        {
          description: "执行器级超时探针",
          code: 'console.log("timeout-before"); await new Promise((r) => setTimeout(r, 400)); console.log("timeout-after"); return "timeout-late";',
          timeout: 60_000,
        },
        fakeContext(sessionId, executionAbortController.signal),
        deadline,
        executionAbortController,
        sandboxToolEntry,
      ),
    );
    // 无 joinOnCancel 时这里会抛 ToolTimeout；有则摘后台。
    assert.equal(output.status, "backgrounded");
    assert.ok(output.backgroundTaskId?.startsWith("sandbox_"));
    const taskId = output.backgroundTaskId as string;
    const settled = await getSandboxInstanceTable().waitForBackgroundEval(taskId);
    assert.equal(settled?.status, "completed");
    assert.equal(settled?.returnText, "timeout-late");
  } finally {
    deadline.clear();
    getSandboxInstanceTable().dispose(sessionId);
  }
});

test("前台终止时在飞宿主调用一并取消：不等返回、实例可继续", { timeout: 15_000 }, async () => {
  const sessionId = freshSession("sess_sandbox_bg_host_cancel");
  // 永不返回的 fetch 宿主端口：终止必须绕过它按取消结算，而不是等宿主回来。
  let fetchDispatched = false;
  const hangingPort: HttpClientPort = {
    request: () => {
      fetchDispatched = true;
      return new Promise(() => {});
    },
  };
  const instance = await SandboxInstance.create(
    undefined,
    undefined,
    { sessionId, resolve: () => ({ sessionId, httpClientPort: hangingPort }) },
  );
  try {
    const { requestId, done } = instance.startEval(
      'const r = await fetch("http://127.0.0.1/slow"); return r.status;',
      "model",
    );
    // 等 fetch 已派发为在飞宿主调用再终止，保证覆盖「在飞」分支。
    const deadline = Date.now() + 2_000;
    while (!fetchDispatched && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(fetchDispatched, "fetch 宿主调用未派发");
    instance.cancelEval(requestId);
    const outcome = await done;
    assert.equal(outcome.alive, true);
    assert.equal(outcome.result.kind, "failed");
    if (outcome.result.kind === "failed") {
      assert.equal(outcome.result.error.code, "sandbox_eval_cancelled");
    }
    // 实例存活：同一实例再跑一次求值照常完成。
    const followUp = await instance.eval("return 1+1;");
    assert.equal(followUp.result.kind, "completed");
    if (followUp.result.kind === "completed") {
      assert.equal(followUp.result.returnText, "2");
    }
  } finally {
    instance.dispose();
  }
});

test("终止前的 console 保留：等访客开跑再停，输出不丢、实例可继续", { timeout: 15_000 }, async () => {
  const instance = await SandboxInstance.create();
  try {
    const { requestId, done } = instance.startEval(
      'console.log("kept-before-stop"); await new Promise((r) => setTimeout(r, 30_000)); return "late";',
      "model",
    );
    // 轮询主线程 console 镜像，等访客真正开跑再停（消除先停后跑的时序竞态）。
    const deadline = Date.now() + 5_000;
    let started = false;
    while (Date.now() < deadline) {
      const window = instance.readConsoleWindow({ fromSeq: 0 });
      if (window.lines.some((line) => line.text.includes("kept-before-stop"))) {
        started = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(started, "访客 console 未在时限内进环");
    instance.cancelEval(requestId);
    const outcome = await done;
    assert.equal(outcome.alive, true);
    assert.equal(outcome.result.kind, "failed");
    if (outcome.result.kind === "failed") {
      assert.equal(outcome.result.error.code, "sandbox_eval_cancelled");
    }
    // 终止前的输出保留在窗口里；被中断的 await 不会再醒来产出 return。
    const window = instance.readConsoleWindow({ fromSeq: 0 });
    assert.ok(window.lines.some((line) => line.text.includes("kept-before-stop")));
    // 实例存活：后续求值照常完成。
    const followUp = await instance.eval("return 1+1;");
    assert.equal(followUp.result.kind, "completed");
    if (followUp.result.kind === "completed") {
      assert.equal(followUp.result.returnText, "2");
    }
  } finally {
    instance.dispose();
  }
});

test("停止沙盒后台被显式拒绝：后台无单条终止入口，只能重置实例", async () => {
  const registry = new InMemoryRuntimeTaskRegistry();
  const taskId = "sandbox_unit_stop_probe";
  registry.register({
    taskId,
    agentId: taskId,
    agentType: "local_sandbox",
    description: "Sandbox background evaluation",
    isBackgrounded: true,
    startedAt: new Date(),
    status: "running",
    taskType: "local_sandbox",
    type: "local_sandbox",
  });
  // 最小 runtime stub：stopBackgroundTask 只读 registry + 投影；投影侧无该任务时
  // 回落到 registry 条目，足以走到 local_sandbox 显式分支。
  const runtime = {
    rootTraceContext: undefined,
    runtimeTaskRegistry: registry,
    rebuildProjection: async () => ({ backgroundTasks: [] }),
  } as unknown as AgentRuntimeInternal;
  const result = await stopBackgroundTask.call(runtime, taskId, {});
  assert.equal(result.ok, false);
  if (result.ok) return;
  // 原因与修复依据：用户停止只终止前台还在等待的那一条；已转后台的任务没有
  // 「停这一条」的入口（维持现状），可靠的整段停法只有重置实例。显式分支钉死该不变量。
  assert.equal(result.reason, "background_task_cancel_not_supported");
  assert.equal(result.type, "local_sandbox");
});
