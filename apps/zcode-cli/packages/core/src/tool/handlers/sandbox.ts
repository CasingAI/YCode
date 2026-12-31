// ============================================================
// Sandbox Tool Handler（History 同级 always-on 系统工具）
// ============================================================
// 权限对齐 Compact（不是 History）：会改会话内存，不能标只读；Ask/Plan 放行
// 必须 allowedInPlanMode + sideEffectScope: session + 免审批 + 非破坏。
// 注册对齐 History：builtInTools 无条件加入，不加 includeX 门。
// handler 统一执行必填源码（后台/重置由阶段3/4加字段）；语法错、
// 未接住抛错 → 工具失败，实例留下。新建实例第一次返回包新实例提示（只一次）。

import {
  CoreErrorType,
  SANDBOX_DEFAULT_TIMEOUT_MS,
  SANDBOX_MAX_TIMEOUT_MS,
  SANDBOX_TOOL_NAME,
  SandboxInputJsonSchema,
  SandboxInputSchema,
  SandboxOutputJsonSchema,
  SandboxOutputSchema,
  createCoreError,
  type ModelMessageContent,
  type SandboxOutput,
  type ToolPermissionSpec,
} from "@zcode/contracts";
import { getSandboxInstanceTable } from "../../sandbox/session.js";
import type { ToolEntry, ToolHandler } from "../types.js";

const SANDBOX_TOOL_TIMEOUT_MS = SANDBOX_DEFAULT_TIMEOUT_MS;
const SANDBOX_MAX_MODEL_BYTES = 30_000;

function resolveSandboxTimeoutMs(inputTimeoutMs: number | undefined): number {
  return Math.min(inputTimeoutMs || SANDBOX_DEFAULT_TIMEOUT_MS, SANDBOX_MAX_TIMEOUT_MS);
}

const sandboxHandler: ToolHandler = async (input, context) => {
  const parsed = SandboxInputSchema.parse(input);
  const timeoutMs = resolveSandboxTimeoutMs(parsed.timeout);
  const table = getSandboxInstanceTable();
  const request = {
    sessionId: context.sessionId,
    code: parsed.code,
    timeoutMs,
    ...(parsed.reset === true ? { resetBeforeRun: true } : {}),
  };
  // 显式后台：启动即返回 ID（`sandbox_` 前缀），JS 在活实例里继续跑。
  // 登记走既有 BackgroundTaskTracker（status=backgrounded 触发，见 background-tasks.ts）。
  if (parsed.runInBackground === true) {
    const started = await table.startBackgroundEval(request, { signal: context.abortSignal });
    if ("error" in started) {
      throw createCoreError(CoreErrorType.ToolExecutionFailed, started.error.message, {
        context: {
          toolCallId: context.toolCallId,
          toolName: SANDBOX_TOOL_NAME,
          code: started.error.code,
        },
        recoverable: true,
      });
    }
    return {
      status: "backgrounded",
      console: "",
      backgroundTaskId: started.taskId,
    } satisfies SandboxOutput;
  }
  // 前台：到期摘的是等待，不是 JS（对齐 Bash auto_on_timeout）；用户停止则
  // 按条终止这条求值（对齐 Bash 前台停止杀进程树），工具行以已取消收尾。
  const outcome = await raceSandboxForeground(request, timeoutMs, context.abortSignal);
  if (outcome.kind === "cancelled") {
    // 原因与修复依据：该条已被按条终止（后台 ID 随之失效），走取消投影而非
    // 转后台，模型看到的是取消失败而不是后台 ID。
    throw createCoreError(CoreErrorType.ToolCancelled, "沙盒求值已被用户终止", {
      context: {
        toolCallId: context.toolCallId,
        toolName: SANDBOX_TOOL_NAME,
        code: "sandbox_eval_cancelled",
        backgroundTaskId: outcome.taskId,
      },
      recoverable: true,
    });
  }
  if (outcome.kind === "backgrounded") {
    return {
      status: "backgrounded",
      console: "",
      backgroundTaskId: outcome.taskId,
    } satisfies SandboxOutput;
  }
  if (outcome.result.kind === "failed") {
    // 原因与修复依据：spec「只写这一次（以成功为准）」——新实例第一次若失败，
    // 提示位不消耗，错误文本里携带提示（与成功态的 system-reminder 同文案），
    // 模型在失败里也能看到；下一次成功调用仍带，不重复。
    const message = outcome.isFirstResultOnNewInstance
      ? `${outcome.result.error.message}\n\n<system-reminder>这是新沙盒实例：旧堆内存没了，LocalStorage 还在。上一次实例因新建、重置、内存超限或会话回收而销毁。</system-reminder>`
      : outcome.result.error.message;
    throw createCoreError(CoreErrorType.ToolExecutionFailed, message, {
      context: {
        toolCallId: context.toolCallId,
        toolName: SANDBOX_TOOL_NAME,
        code: outcome.result.error.code,
      },
      recoverable: true,
    });
  }
  const output: SandboxOutput = {
    status: "success",
    ...(outcome.result.returnText !== undefined ? { returnText: outcome.result.returnText } : {}),
    console: outcome.result.consoleLines.map((line) => line.text).join("\n"),
    ...(outcome.result.consoleTruncated ? { consoleTruncated: true } : {}),
    ...(outcome.isFirstResultOnNewInstance ? { isNewInstance: true } : {}),
    ...(outcome.result.images !== undefined && outcome.result.images.length > 0
      ? { images: outcome.result.images }
      : {}),
    ...(outcome.result.imagesDropped !== undefined && outcome.result.imagesDropped > 0
      ? { imagesDropped: outcome.result.imagesDropped }
      : {}),
  };
  return output;
};

// 前台与超时/停止竞速：到期摘的是等待，不是 JS（对齐 Bash auto_on_timeout）——
// 超时后返回后台 ID，JS 在实例里继续跑，TaskOutput 按 ID 取窗口 console + return。
// 用户停止/turn 级取消则按条终止这条求值（对齐 Bash 前台停止杀进程树）：
// 中断该条 JS、取消其在飞宿主调用，工具行以已取消收尾；实例与其他后台任务不受影响。
type SandboxForegroundOutcome =
  | {
      kind: "foreground";
      result: Exclude<import("@zcode/contracts").SandboxEvalResult, { kind: "backgrounded" }>;
      instanceAlive: boolean;
      isFirstResultOnNewInstance: boolean;
    }
  | { kind: "backgrounded"; taskId: string }
  | { kind: "cancelled"; taskId: string };

// 区分依据：执行器 deadline 到点会以 CoreError(ToolTimeout) 为 reason 中止本调用
// 的信号；用户停止走 turn 级信号（无参 abort，默认 AbortError），不带该类型。
function isDeadlineAbort(abortSignal: AbortSignal): boolean {
  return (abortSignal.reason as { type?: string } | undefined)?.type === CoreErrorType.ToolTimeout;
}

async function raceSandboxForeground(
  request: {
    sessionId: import("@zcode/contracts").SessionId;
    code: string;
    timeoutMs: number;
    resetBeforeRun?: boolean;
  },
  timeoutMs: number,
  abortSignal: AbortSignal,
): Promise<SandboxForegroundOutcome> {
  const table = getSandboxInstanceTable();
  // 先启动一次后台执行承载 ID（后台登记先行，保证超时/取消时 ID 已存在）；
  // 前台等待同一 taskId 的终态：前台跑完即同步返回，后台条目随之结算（不重复跑源码）。
  const started = await table.startBackgroundEval(request, { signal: abortSignal });
  if ("error" in started) {
    // 参数错误/读文件失败：同步失败，不进后台。
    return {
      kind: "foreground",
      result: { kind: "failed", error: started.error, consoleLines: [], consoleTruncated: false },
      instanceAlive: table.hasLiveInstance(request.sessionId),
      isFirstResultOnNewInstance: false,
    };
  }
  const taskId = started.taskId;
  // 启动即已被中止：到期仍转后台；用户停止则按条终止这条刚启动的求值。
  if (abortSignal.aborted) {
    if (isDeadlineAbort(abortSignal)) return { kind: "backgrounded", taskId };
    return settleForegroundAfterStop(request, taskId, abortSignal);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), Math.max(1, timeoutMs));
  });
  const aborted = new Promise<"aborted">((resolve) => {
    if (abortSignal.aborted) resolve("aborted");
    else abortSignal.addEventListener("abort", () => resolve("aborted"), { once: true });
  });
  try {
    const winner = await Promise.race([
      table
        .waitForBackgroundEval(taskId, { signal: abortSignal })
        .then((snapshot) => ({ kind: "settled" as const, snapshot })),
      timeout,
      aborted,
    ]);
    if (winner === "timeout") {
      // 到期摘等待：JS 继续跑，返回后台 ID（对齐 Bash auto_on_timeout）。
      return { kind: "backgrounded", taskId };
    }
    if (winner === "aborted") {
      if (isDeadlineAbort(abortSignal)) return { kind: "backgrounded", taskId };
      return settleForegroundAfterStop(request, taskId, abortSignal);
    }
    const snapshot = winner.snapshot;
    if (!snapshot || snapshot.status === "running") return { kind: "backgrounded", taskId };
    return foregroundFromSnapshot(taskId, request, snapshot);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** 用户停止的收束：先按条终止；终止前恰好已结算则交回真实结果，否则报已取消。 */
async function settleForegroundAfterStop(
  request: {
    sessionId: import("@zcode/contracts").SessionId;
    code: string;
    timeoutMs: number;
    resetBeforeRun?: boolean;
  },
  taskId: string,
  abortSignal: AbortSignal,
): Promise<SandboxForegroundOutcome> {
  const table = getSandboxInstanceTable();
  const stopped = await table.stopBackgroundEval(request.sessionId, taskId);
  if (!stopped) {
    const snapshot = await table.waitForBackgroundEval(taskId, { signal: abortSignal });
    if (snapshot && snapshot.status !== "running") {
      return foregroundFromSnapshot(taskId, request, snapshot);
    }
  }
  return { kind: "cancelled", taskId };
}

// 前台结算：后台快照转回同步结果（含 console 增量窗口与新实例提示）。
function foregroundFromSnapshot(
  taskId: string,
  request: {
    sessionId: import("@zcode/contracts").SessionId;
    code: string;
    timeoutMs: number;
    resetBeforeRun?: boolean;
  },
  snapshot: NonNullable<
    Awaited<ReturnType<ReturnType<typeof getSandboxInstanceTable>["waitForBackgroundEval"]>>
  >,
): SandboxForegroundOutcome {
  const table = getSandboxInstanceTable();
  const window = table.readConsoleWindowForBackground(taskId, {});
  const isFirst = snapshot.isFirstResultOnNewInstance === true;
  if (snapshot.error) {
    return {
      kind: "foreground",
      result: { kind: "failed", error: snapshot.error, ...window },
      instanceAlive: table.hasLiveInstance(request.sessionId),
      isFirstResultOnNewInstance: isFirst,
    };
  }
  return {
    kind: "foreground",
    result: {
      kind: "completed",
      ...(snapshot.returnText !== undefined ? { returnText: snapshot.returnText } : {}),
      ...(snapshot.images !== undefined && snapshot.images.length > 0
        ? { images: snapshot.images }
        : {}),
      ...(snapshot.imagesDropped !== undefined && snapshot.imagesDropped > 0
        ? { imagesDropped: snapshot.imagesDropped }
        : {}),
      ...window,
    },
    instanceAlive: table.hasLiveInstance(request.sessionId),
    isFirstResultOnNewInstance: isFirst,
  };
}

// 原因与修复依据：对齐 Compact 的放行位（allowedInPlanMode + session + 免审批 +
// 非破坏），Ask/Plan 档放行第一版能力；History 的只读位不适用（会改会话内存）。
const sandboxPermission: ToolPermissionSpec = {
  permission: "session.sandbox.eval",
  reason: "Sandbox runs isolated JS in the session QuickJS instance and its LocalStorage",
  riskLevel: "medium",
  sideEffectScope: "session",
  needsApproval: false,
  patternSources: ["toolName"],
  alwaysAllowPatternSources: ["toolName"],
  denyPriority: "beforeAsk",
};

export const sandboxToolEntry: ToolEntry = {
  capability: "Evaluate JavaScript in the session's isolated QuickJS sandbox",
  metadata: {
    name: SANDBOX_TOOL_NAME,
    description:
      "Run JavaScript in an isolated QuickJS sandbox owned by the current session. In Ask/Plan prefer this over Bash for computation (Bash there is a small command allowlist, not any read-only command). Provide required inline JavaScript `code` and a one-sentence description. State assigned to globals persists across calls; LocalStorage persists across restarts. Workspace files use permission-checked fs APIs in async, callback, and supported sync forms (Ask/Plan read-only, Agent may write); sync methods share the same FileSystemPort and mode gate. Workspace SQLite files use require('node:sqlite') read-only queries in every JSVM-capable mode. A frozen read-only `process` exposes `platform`, `arch`, and `cwd()`. Global fetch talks to servers in every JSVM-capable mode and never asks; WebFetch remains the page-to-markdown tool. Call `emitImage(image)` inside an eval to deliver PNG, JPEG, or WebP images to the model; image payloads do not count toward the text budget. No general Node module loader or child-process API. Load the `sandbox` skill for usage details when it is listed.",
    // 会改会话内存，不能标 readOnly；但它是会话内计算，不设审批（对齐 Compact）。
    allowedInPlanMode: true,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: SANDBOX_TOOL_TIMEOUT_MS,
    maxOutputBytes: SANDBOX_MAX_MODEL_BYTES,
    sideEffectScope: "session",
    riskLevel: "medium",
    needsApproval: false,
  },
  handler: sandboxHandler,
  formatModelContent: formatSandboxModelContent,
  inputSchema: SandboxInputJsonSchema,
  outputSchema: SandboxOutputJsonSchema,
  runtimeInputSchema: SandboxInputSchema,
  runtimeOutputSchema: SandboxOutputSchema,
  permission: sandboxPermission,
  resultBudget: {
    maxInlineBytes: SANDBOX_MAX_MODEL_BYTES,
    maxModelBytes: SANDBOX_MAX_MODEL_BYTES,
    strategy: "truncate",
    preview: {
      maxBytes: SANDBOX_MAX_MODEL_BYTES,
      direction: "tail",
    },
  },
  timeout: {
    defaultMs: SANDBOX_DEFAULT_TIMEOUT_MS,
    maxMs: SANDBOX_MAX_TIMEOUT_MS,
    allowCallOverride: true,
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    // 原因与修复依据：前台到期要转后台、用户停止要按条终止，两者都得由
    // handler 收束后交回正式结果。执行器在无 joinOnCancel 时会抢先判取消/超时，
    // handler 交回的 backgrounded 成不了正式结果（无后台 ID、无 residency 挡
    // 回收）。joinOnCancel 让取消只通知收束、等 handler 交回（同款见 agent.ts /
    // send-message.ts）。
    joinOnCancel: true,
    userVisibleMessage: "Sandbox evaluation was terminated by the user",
  },
  trace: {
    required: true,
    propagateToAdapters: false,
    recordInput: "summary",
    recordOutput: "summary",
  },
};

function formatSandboxModelContent(output: unknown): ModelMessageContent {
  const result = SandboxOutputSchema.parse(output);
  // 后台态：给出 ID、说明仍在跑、结果以 TaskOutput 按 ID 读取（带可选 console 子串过滤）。
  // 对齐 Bash backgrounded 文案的“三件套”，措辞与 Bash 可区分（沙盒无输出文件路径）。
  if (result.status === "backgrounded" && result.backgroundTaskId) {
    return `Sandbox evaluation is running in the background with ID: ${result.backgroundTaskId}. It is still running — read windowed console output plus the return value with TaskOutput on that task ID (optional consoleFilter keeps only matching console lines). You will be notified when it completes.`;
  }
  const blocks: string[] = [];
  if (result.isNewInstance === true) {
    // 原因与修复依据：新实例提示走工具返回文本（可包 system-reminder），只写这一次。
    blocks.push(
      "<system-reminder>这是新沙盒实例：旧堆内存没了，LocalStorage 还在。上一次实例因新建、重置、内存超限或会话回收而销毁。</system-reminder>",
    );
  }
  if (result.returnText !== undefined) blocks.push(`<return>\n${result.returnText}\n</return>`);
  if (result.console.trim().length > 0) blocks.push(`<console>\n${result.console}\n</console>`);
  if (result.imagesDropped !== undefined) {
    blocks.push(`[emitImage] ${result.imagesDropped} image(s) could not be delivered.`);
  }
  const text =
    blocks.length === 0 ? "Sandbox 调用成功，无返回值、无 console 输出。" : blocks.join("\n\n");
  const images = result.images ?? [];
  if (images.length === 0) return text;
  // 图片块在前、文本块在后；图片不占文本 30_000 字节预算。
  return [
    ...images.map((image) => ({
      type: "image" as const,
      mediaType: image.mimeType,
      dataUrl: `data:${image.mimeType};base64,${image.base64}`,
      source: {
        id: "sandbox-emit-image",
        kind: "inline" as const,
        mimeType: image.mimeType,
        placeholder: "Sandbox image",
      },
    })),
    { type: "text" as const, text },
  ];
}
