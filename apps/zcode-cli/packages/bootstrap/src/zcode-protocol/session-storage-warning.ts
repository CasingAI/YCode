import {
  cleanupSessionArtifacts,
  dismissSessionStorageWarning,
  isSessionStorageWarningDismissed,
  scanSessionStorageUsage,
} from "@zcode/adapters";
import type { SessionId } from "@zcode/contracts";
import type {
  V4ConversationSessionStorageResult,
  V4SessionArtifactCleanupResult,
  V4SessionArtifactCleanupSkippedReason,
} from "@zcode/shared/zcode-protocol-v4";
import type { ZCodeProtocolAgentServerContext } from "./server-types.js";

function collectSubagentDescendantIds(
  rootSessionId: string,
  childLinks: readonly { sessionId: string; parentSessionId: string }[],
): string[] {
  const childrenByParent = new Map<string, string[]>();
  for (const link of childLinks) {
    const children = childrenByParent.get(link.parentSessionId) ?? [];
    children.push(link.sessionId);
    childrenByParent.set(link.parentSessionId, children);
  }

  const visited = new Set([rootSessionId]);
  const pending = [rootSessionId];
  while (pending.length > 0) {
    const parentId = pending.pop();
    if (!parentId) continue;
    for (const childId of childrenByParent.get(parentId) ?? []) {
      if (visited.has(childId)) continue;
      visited.add(childId);
      pending.push(childId);
    }
  }
  return [...visited];
}

export function createSessionStorageWarningHost(
  context: ZCodeProtocolAgentServerContext,
  options: {
    scanTimeoutMs?: number;
    beforeFilesystemOperation?: () => Promise<void>;
  } = {},
) {
  const scanTimeoutMs = options.scanTimeoutMs ?? 30_000;
  const resolveSessionIds = async (sessionId: string): Promise<string[]> => {
    const live = context.sessions.get(sessionId);
    const stored = await context.deps.sessionStore?.getSession(sessionId as SessionId);
    if (!live && !stored) throw new Error("fault.session.notFound");

    const children = context.deps.sessionStore
      ? await context.deps.sessionStore.listSessions({
          includeArchived: true,
          taskTypes: ["subagent_child"],
        })
      : [];
    const links = children.flatMap((session) =>
      session.parentID && session.taskType === "subagent_child"
        ? [{ sessionId: String(session.id), parentSessionId: String(session.parentID) }]
        : [],
    );
    for (const record of context.sessions.values()) {
      if (record.taskType === "subagent_child" && record.parentSessionId) {
        links.push({
          sessionId: String(record.app.sessionId),
          parentSessionId: String(record.parentSessionId),
        });
      }
    }
    return collectSubagentDescendantIds(sessionId, links);
  };

  // 扫描合并（docs/specs/session-storage-warning.md §查询通道与扫描调度）：
  // 同会话并发查询共享一个在途扫描（settle 即释放，不缓存结果）；
  // 全 Host 同时至多运行一个实际目录扫描，其余会话排队合并，避免 IO 洪峰。
  // 排队等待计入每个调用方自己的 30 秒预算；全局执行槽按底层 IO 的真实
  // settle 释放，而不是超时 race 提前失败。
  type ScanOutput = Omit<V4ConversationSessionStorageResult, "sessionId" | "dismissed">;
  interface SharedScan {
    promise: Promise<ScanOutput>;
    waiters: number;
  }
  const inflightScans = new Map<string, SharedScan>();
  let scanChain: Promise<unknown> = Promise.resolve();
  // 进程清理入口（§通道与进程退出）：停止接新任务并中止在途扫描；
  // 扫描器在当前文件系统调用返回后停止，退出不为等扫描延长。
  let terminated = false;
  const inflightControllers = new Set<AbortController>();
  const disposedError = new Error("fault.sessionStorage.disposed");
  const terminate = () => {
    terminated = true;
    for (const controller of inflightControllers) controller.abort(disposedError);
    inflightControllers.clear();
  };

  const executeScan = async (
    sessionIds: string[],
    slot: { raw?: Promise<unknown> },
  ): Promise<ScanOutput> => {
    const roots = context.deps.sessionStorageRoots;
    if (!roots || roots.length === 0) {
      throw new Error("fault.sessionStorage.unavailable");
    }
    const controller = new AbortController();
    inflightControllers.add(controller);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutError = new Error("fault.sessionStorage.scanTimeout");
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(timeoutError);
        reject(timeoutError);
      }, scanTimeoutMs);
    });
    const raw = scanSessionStorageUsage({
      storageRoots: roots,
      sessionIds,
      signal: controller.signal,
      ...(options.beforeFilesystemOperation
        ? { beforeFilesystemOperation: options.beforeFilesystemOperation }
        : {}),
    });
    // 全局槽跟随底层 IO 的真实 settle：超时 race 提前失败不等价于遍历已停止，
    // 且这里顺带给 raw 挂上 handler，避免 race 输给 timeout 后的未处理拒绝。
    slot.raw = Promise.resolve(raw).then(
      () => undefined,
      () => undefined,
    );
    try {
      return await Promise.race([raw, timeout]);
    } finally {
      inflightControllers.delete(controller);
      if (timer) clearTimeout(timer);
    }
  };

  const acquireScan = (sessionId: string, sessionIds: string[]): SharedScan => {
    const existing = inflightScans.get(sessionId);
    if (existing) {
      existing.waiters += 1;
      return existing;
    }
    const shared: SharedScan = {
      promise: null as unknown as Promise<ScanOutput>,
      waiters: 1,
    };
    const slot: { raw?: Promise<unknown> } = {};
    const scan = scanChain.then(() => {
      // 排队期间所有 waiter 已各自到期离开（或 host 已终止）：job 不再启动，
      // 无人认领的目录扫描不得稍后自跑。
      if (terminated || shared.waiters <= 0) {
        throw new Error("fault.sessionStorage.scanTimeout");
      }
      return executeScan(sessionIds, slot);
    });
    // 全局单飞槽跟随底层 IO 真实停止释放（见 executeScan 的 slot.raw）；
    // 失败不阻断后续扫描的链。
    scanChain = scan
      .then(
        () => slot.raw,
        () => slot.raw ?? Promise.resolve(),
      )
      .then(() => undefined, () => undefined);
    shared.promise = scan;
    inflightScans.set(sessionId, shared);
    void scan
      .catch(() => undefined)
      .then(() => {
        // settle 即释放：后续查询拿到的是新扫描，不是缓存结果。
        if (inflightScans.get(sessionId) === shared) inflightScans.delete(sessionId);
      });
    return shared;
  };

  const readSessionStorageUsage = async (
    sessionId: string,
  ): Promise<V4ConversationSessionStorageResult> => {
    if (terminated) throw new Error("fault.sessionStorage.unavailable");
    const stateRoot = context.deps.sessionStorageWarningStateRoot;
    if (!stateRoot) {
      throw new Error("fault.sessionStorage.unavailable");
    }
    // 调用方自己的 30 秒预算覆盖后代解析、排队等待与实际遍历全程。
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutError = new Error("fault.sessionStorage.scanTimeout");
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(timeoutError);
        reject(timeoutError);
      }, scanTimeoutMs);
    });
    try {
      const sessionIds = await Promise.race([resolveSessionIds(sessionId), timeout]);
      const shared = acquireScan(sessionId, sessionIds);
      let scan: ScanOutput;
      try {
        scan = await Promise.race([shared.promise, timeout]);
      } finally {
        // 该调用方离开（成功/超时/异常都算）：排队中的共享 job 靠这个计数
        // 决定拿到执行槽时是否仍值得启动。
        shared.waiters -= 1;
      }
      const dismissed = await Promise.race([
        isSessionStorageWarningDismissed(stateRoot, sessionId),
        timeout,
      ]);
      return { sessionId, ...scan, dismissed };
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  return {
    readSessionStorageUsage,
    dispose: terminate,
    dismissSessionStorageWarning: async (sessionId: string): Promise<void> => {
      if (terminated) throw new Error("fault.sessionStorage.unavailable");
      await resolveSessionIds(sessionId);
      const stateRoot = context.deps.sessionStorageWarningStateRoot;
      if (!stateRoot) throw new Error("fault.sessionStorage.unavailable");
      await dismissSessionStorageWarning(stateRoot, sessionId);
    },
    cleanupSessionArtifacts: async (
      sessionId: string,
      input: { mode: "before" | "archived"; before?: string; preserveModelTrajectory: boolean },
    ): Promise<V4SessionArtifactCleanupResult> => {
      if (terminated) throw new Error("fault.sessionStorage.unavailable");
      // 运行时 activity 检查：会话未 resident、runtime API 缺失/抛错时 fail closed。
      // server 层每个 request 的 operation lease 只保并发，不代表 runtime 空闲。
      const busyResult: V4SessionArtifactCleanupResult = {
        sessionId,
        deletedCount: 0,
        skippedCount: 1,
        skippedReasons: ["busy_or_unknown" as V4SessionArtifactCleanupSkippedReason],
      };
      const record = context.sessions.get(sessionId);
      if (!record) return busyResult;
      let hasBlockingWork: boolean;
      try {
        const runtime = record.app.runtime as unknown as {
          hasResidencyBlockingWork?: () => boolean;
        };
        if (typeof runtime.hasResidencyBlockingWork !== "function") return busyResult;
        hasBlockingWork = runtime.hasResidencyBlockingWork();
      } catch {
        return busyResult;
      }
      if (hasBlockingWork) return busyResult;

      const roots = context.deps.sessionStorageRoots;
      if (!roots || roots.length === 0) throw new Error("fault.sessionStorage.unavailable");
      // 只用当前配置的唯一存储根（首个即 ZCODE_STORAGE_DIR 解析结果），不扫多个共享根。
      const storageRoot = roots[0];
      const preserveModelTrajectory =
        input.preserveModelTrajectory || context.appRuntimePreferences.modelIoFullRetentionEnabled;
      const result = await cleanupSessionArtifacts({
        storageRoot,
        sessionId,
        mode: input.mode,
        ...(input.before !== undefined ? { before: input.before } : {}),
        preserveModelTrajectory,
      });
      return { sessionId, ...result };
    },
  };
}
