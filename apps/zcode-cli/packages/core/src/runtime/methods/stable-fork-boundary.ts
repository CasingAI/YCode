import { SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION } from "../deps.js";
import type {
  MessageId,
  MessageProjectionAnchor,
  SessionEntryInfo,
  SessionGoal,
  TraceContext,
} from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";

interface VerificationEntryPayload {
  anchorAssistantMessageId?: string;
  targetId?: string;
}

/**
 * 在 TurnComplete 对订阅者可见前，把 fork 所需的历史事实固定到最终 assistant。
 * productTurnId 属于 bootstrap 投影域，这里只固定 core 权威的 raw message segment；
 * resolver 会用 projection candidate 补 productTurnId，禁止 core 复制 `~qN` 算法。
 */
export async function persistStableForkCompletionBoundary(
  runtime: AgentRuntimeInternal,
  input: {
    boundaryMessageId: MessageId;
    startMessageId: MessageId;
    historyRoundCount: number;
    traceContext: TraceContext;
  },
): Promise<void> {
  const store = runtime.sessionStore;
  if (!store) return;

  // 窄读替代全量 messages()（入口清单 #7，超大会话治理）：点读 boundary 校验 exact
  // segment，orderedMessageIds 只查 id 列定序；缺窄读能力时旧 adapter/test double
  // 仍走全量路径。锚点数据形状不变（orderedMessageIds 仍是单轮 id 子集）。
  const boundary = store.messageWithParts
    ? await store.messageWithParts({
        sessionID: runtime.sessionId,
        messageID: input.boundaryMessageId,
      })
    : null;
  const boundaryInfo = boundary?.info.id === input.boundaryMessageId ? boundary.info : null;
  if (
    !boundaryInfo ||
    boundaryInfo.role !== "assistant" ||
    boundaryInfo.error ||
    boundaryInfo.time.completed === undefined
  ) {
    // 兼容只实现部分 SessionStorePort 的旧 adapter/test double，以及 turn 收口前被
    // edit/rewind 改写的 transcript。没有 exact segment 就不写伪 anchor，resolver
    // 仍按 legacy 无歧义规则裁决。
    return;
  }

  // 段子集 id 序：优先窄查 orderedMessageIds 并按序位切段；缺能力回落全量（旧替身）。
  let orderedMessageIds: MessageId[];
  let boundaryIndex: number;
  let prefixMessageIds: ReadonlySet<string>;
  if (store.orderedMessageIds) {
    const allIds = await store.orderedMessageIds({ sessionID: runtime.sessionId });
    // start 定位取 boundary 之前最后一次出现（与旧 findLastIndex 语义一致）。
    boundaryIndex = allIds.lastIndexOf(String(input.boundaryMessageId));
    const startIndex =
      boundaryIndex < 0
        ? -1
        : allIds.lastIndexOf(String(input.startMessageId), boundaryIndex);
    if (startIndex < 0 || boundaryIndex < startIndex) return;
    orderedMessageIds = allIds.slice(startIndex, boundaryIndex + 1) as MessageId[];
    prefixMessageIds = new Set(allIds.slice(0, boundaryIndex + 1));
  } else {
    const messages = await store.messages({ sessionID: runtime.sessionId });
    const fallbackBoundaryIndex = messages.findLastIndex(
      (message) =>
        message.info.id === input.boundaryMessageId &&
        message.info.role === "assistant" &&
        !message.info.error &&
        message.info.time.completed !== undefined,
    );
    const startIndex = messages.findLastIndex(
      (message, index) =>
        index <= fallbackBoundaryIndex && message.info.id === input.startMessageId,
    );
    if (
      startIndex < 0 ||
      fallbackBoundaryIndex < startIndex ||
      messages[fallbackBoundaryIndex] === undefined
    ) {
      return;
    }
    boundaryIndex = fallbackBoundaryIndex;
    orderedMessageIds = messages
      .slice(startIndex, boundaryIndex + 1)
      .map((message) => message.info.id);
    prefixMessageIds = new Set(messages.slice(0, boundaryIndex + 1).map((m) => String(m.info.id)));
  }
  void boundaryIndex;
  const target =
    typeof store.readTarget === "function"
      ? await store.readTarget({ sessionID: runtime.sessionId })
      : null;
  const goalBoundary = target
    ? {
        kind: "snapshot" as const,
        target: stableGoalSnapshot(target),
        verificationEntryIds: await verificationEntryIdsAtBoundary(
          runtime,
          target,
          prefixMessageIds,
        ),
      }
    : { kind: "none" as const };

  // boundary 已在上方校验为 exact segment（窄读命中且 assistant/completed 无错）；
  // 非空断言只收窄类型，不改变控制流。
  const anchor: MessageProjectionAnchor = {
    ...boundaryInfo!.anchor,
    ...(input.traceContext.turnId ? { turnId: input.traceContext.turnId } : {}),
    historyRoundCount: input.historyRoundCount,
    orderedMessageIds,
    boundaryMessageId: input.boundaryMessageId,
    goalBoundary,
  };
  await store.saveMessage({ ...boundaryInfo!, anchor });
}

function stableGoalSnapshot(target: SessionGoal): SessionGoal {
  // active run 字段属于 parent 的瞬时执行权，不是 child 可继承状态。生产 adapter 的
  // cloneTargetForFork 也会清空；anchor 同样先清空，避免查询/诊断误读为历史运行中。
  return {
    ...target,
    activeInputId: null,
    activeRunStartedAtMs: null,
    activeRunLastSeenAtMs: null,
    time: { ...target.time },
  };
}

async function verificationEntryIdsAtBoundary(
  runtime: AgentRuntimeInternal,
  target: SessionGoal,
  prefixMessageIds: ReadonlySet<string>,
): Promise<string[]> {
  const store = runtime.sessionStore;
  if (!store?.sessionEntries) {
    // 有 goal 却无法读取 verifier ledger 时不能伪造空边界，否则 child 可能静默丢失
    // fork 点前 verifier。显式失败会阻止 TurnComplete/canFork 先于权威 anchor 发布。
    return [];
  }
  const entries = await store.sessionEntries({
    sessionID: runtime.sessionId,
    type: SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION,
  });
  return entries.flatMap((entry) => {
    const payload = verificationEntryPayload(entry);
    if (payload?.targetId !== target.targetID) return [];
    if (
      payload.anchorAssistantMessageId &&
      !prefixMessageIds.has(payload.anchorAssistantMessageId)
    ) {
      return [];
    }
    return [entry.id];
  });
}

function verificationEntryPayload(
  entry: SessionEntryInfo,
): VerificationEntryPayload | null {
  if (
    !entry.data ||
    typeof entry.data !== "object" ||
    Array.isArray(entry.data)
  )
    return null;
  const payload = (entry.data as { payload?: unknown }).payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return null;
  const record = payload as Record<string, unknown>;
  return {
    ...(typeof record.targetId === "string"
      ? { targetId: record.targetId }
      : {}),
    ...(typeof record.anchorAssistantMessageId === "string"
      ? { anchorAssistantMessageId: record.anchorAssistantMessageId }
      : {}),
  };
}
