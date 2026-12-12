import {
  SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION,
  type MessageId,
  type MessageWithParts,
  type SessionId,
  type SessionStorePort,
  type StableForkGoalBoundaryMetadata,
} from "@zcode/contracts";
import { isConversationRealUserTurnStarter } from "@zcode/shared";
import type { StableForkTarget } from "@zcode/shared/zcode-protocol-v4";
import type { V4StableForkTargetResolution } from "./commands/types.js";
import type { StableForkCandidate } from "./product-projection.js";

function idsAreOrdered(
  messages: readonly MessageWithParts[],
  orderedMessageIds: readonly string[],
  boundaryMessageId: string,
): boolean {
  if (
    orderedMessageIds.length === 0 ||
    orderedMessageIds.at(-1) !== boundaryMessageId ||
    new Set(orderedMessageIds).size !== orderedMessageIds.length
  ) {
    return false;
  }
  const indexById = new Map(messages.map((message, index) => [String(message.info.id), index]));
  let previous = -1;
  for (const messageId of orderedMessageIds) {
    const index = indexById.get(messageId);
    if (index === undefined || index <= previous) return false;
    previous = index;
  }
  return true;
}

function persistedTarget(
  messages: readonly MessageWithParts[],
  candidate: StableForkCandidate,
):
  | { goalBoundary?: StableForkGoalBoundaryMetadata; target: StableForkTarget }
  | null
  | "ambiguous" {
  const boundary = messages.find(
    (message) => String(message.info.id) === candidate.boundaryMessageId,
  );
  const anchor = boundary?.info.anchor;
  if (!anchor || (!anchor.productTurnId && !anchor.orderedMessageIds && !anchor.boundaryMessageId)) {
    return null;
  }
  if (
    (anchor.productTurnId !== undefined && anchor.productTurnId !== candidate.productTurnId) ||
    anchor.boundaryMessageId !== candidate.boundaryMessageId ||
    !anchor.orderedMessageIds ||
    !idsAreOrdered(messages, anchor.orderedMessageIds, candidate.boundaryMessageId)
  ) {
    return "ambiguous";
  }
  return {
    target: {
      productTurnId: anchor.productTurnId ?? candidate.productTurnId,
      transcriptTurnId: String(anchor.turnId ?? candidate.transcriptTurnId),
      orderedMessageIds: anchor.orderedMessageIds.map(String),
      boundaryMessageId: anchor.boundaryMessageId,
    },
    ...(anchor.goalBoundary ? { goalBoundary: anchor.goalBoundary } : {}),
  };
}

/**
 * projection 已证明 product turn 成功且 row 是轮尾 completed assistant；这里再以
 * transcript 顺序固定 raw user/assistant/tool message 边界。历史数据只有 parent/user
 * 边界唯一时才 fallback，随后把 anchor 惰性补写，后续重试固定使用同一组 id。
 */
export async function resolveStableForkTargetFromTranscript(options: {
  candidate: StableForkCandidate;
  messages: readonly MessageWithParts[];
  store: SessionStorePort;
}): Promise<V4StableForkTargetResolution> {
  const persisted = persistedTarget(options.messages, options.candidate);
  if (persisted === "ambiguous") {
    return { ok: false, reasonCode: "guard.forkTargetAmbiguous" };
  }
  if (persisted) {
    const goalBoundary =
      persisted.goalBoundary ??
      (await legacyGoalBoundary(options.store, options.messages, persisted.target.boundaryMessageId));
    if (!goalBoundary) return { ok: false, reasonCode: "guard.forkTargetAmbiguous" };
    const boundary = options.messages.find(
      (message) => String(message.info.id) === persisted.target.boundaryMessageId,
    );
    if (!persisted.goalBoundary || boundary?.info.anchor?.productTurnId === undefined) {
      await persistResolvedAnchor(options, persisted.target, goalBoundary);
    }
    return { ok: true, target: persisted.target, goalBoundary };
  }

  const boundaryIndex = options.messages.findIndex(
    (message) => String(message.info.id) === options.candidate.boundaryMessageId,
  );
  const boundary = options.messages[boundaryIndex];
  if (boundaryIndex < 0 || boundary?.info.role !== "assistant" || boundary.info.error) {
    return { ok: false, reasonCode: "guard.forkTargetAmbiguous" };
  }
  const boundaryParentId = boundary.info.parentID;

  let startIndex = options.candidate.startMessageId
    ? options.messages.findIndex(
        (message) => String(message.info.id) === options.candidate.startMessageId,
      )
    : -1;
  if (startIndex < 0) {
    startIndex = options.messages.findIndex(
      (message) => String(message.info.id) === String(boundaryParentId),
    );
  }
  if (startIndex < 0 || startIndex > boundaryIndex) {
    return { ok: false, reasonCode: "guard.forkTargetAmbiguous" };
  }
  const start = options.messages[startIndex];
  if (!start || start.info.role !== "user") {
    return { ok: false, reasonCode: "guard.forkTargetAmbiguous" };
  }
  const nestedRealUser = options.messages
    .slice(startIndex + 1, boundaryIndex + 1)
    .some((message) => isConversationRealUserTurnStarter(message));
  if (nestedRealUser) {
    return { ok: false, reasonCode: "guard.forkTargetAmbiguous" };
  }

  const orderedMessageIds = options.messages
    .slice(startIndex, boundaryIndex + 1)
    .map((message) => String(message.info.id));
  const target: StableForkTarget = {
    productTurnId: options.candidate.productTurnId,
    transcriptTurnId: String(boundary.info.anchor?.turnId ?? options.candidate.transcriptTurnId),
    orderedMessageIds,
    boundaryMessageId: options.candidate.boundaryMessageId,
  };
  const goalBoundary = await legacyGoalBoundary(
    options.store,
    options.messages,
    target.boundaryMessageId,
  );
  if (!goalBoundary) return { ok: false, reasonCode: "guard.forkTargetAmbiguous" };
  await persistResolvedAnchor(options, target, goalBoundary);
  return { ok: true, target, goalBoundary };
}

async function legacyGoalBoundary(
  store: SessionStorePort,
  messages: readonly MessageWithParts[],
  boundaryMessageId: string,
): Promise<StableForkGoalBoundaryMetadata | null> {
  const boundary = messages.find((message) => String(message.info.id) === boundaryMessageId);
  if (!boundary) return null;
  // Legacy transcript 没有 fork 点 goal 版本；parent 当前仍有 target 时不能把未来状态
  // 冒充历史。无 current target 且无 verifier ledger 才可无歧义降级为 explicit none。
  if (await store.readTarget({ sessionID: boundary.info.sessionID })) return null;
  if (!store.sessionEntries) return { kind: "none" };
  const entries = await store.sessionEntries({
    sessionID: boundary.info.sessionID,
    type: SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION,
  });
  return entries.length === 0 ? { kind: "none" } : null;
}

async function persistResolvedAnchor(
  options: {
    candidate: StableForkCandidate;
    messages: readonly MessageWithParts[];
    store: SessionStorePort;
  },
  target: StableForkTarget,
  goalBoundary: StableForkGoalBoundaryMetadata,
): Promise<void> {
  const boundary = options.messages.find(
    (message) => String(message.info.id) === target.boundaryMessageId,
  );
  if (!boundary) return;
  await options.store.saveMessage({
    ...boundary.info,
    anchor: {
      ...boundary.info.anchor,
      productTurnId: target.productTurnId,
      orderedMessageIds: target.orderedMessageIds as MessageId[],
      boundaryMessageId: target.boundaryMessageId as MessageId,
      goalBoundary,
    },
  });
}

/**
 * stable fork 目标有界解析（入口清单 #32）：逐分支镜像整包纯函数
 * {@link resolveStableForkTargetFromTranscript}，但只用点读 + id 集序位 +
 * 区间分块读。整包版保留作差分预言机，不得删除。缺窄查能力显式报错
 * （fail-closed），禁止回落全量整包。
 */
export async function resolveStableForkTargetBounded(options: {
  candidate: StableForkCandidate;
  sessionID: SessionId;
  store: SessionStorePort;
}): Promise<V4StableForkTargetResolution> {
  const { candidate, sessionID, store } = options;
  if (!store.orderedMessageIds || !store.messagesPage) {
    throw new Error(
      "session store does not implement orderedMessageIds/messagesPage; refusing unbounded stable fork target read",
    );
  }
  // 真实 SqliteSessionStore 依赖实例 this（this.db），解构出的裸函数丢 this
  // 会在运行时崩溃；统一 bind 后再当局部别名使用。
  const orderedMessageIds = store.orderedMessageIds.bind(store);
  const messagesPage = store.messagesPage.bind(store);
  const ambiguous = (): V4StableForkTargetResolution => ({
    ok: false,
    reasonCode: "guard.forkTargetAmbiguous",
  });

  // 点读 boundary，判 persisted anchor（productTurnId/orderedMessageIds/
  // boundaryMessageId 任一在场），与整包 persistedTarget 入口逐字一致。
  const boundary = await store.messageWithParts({
    sessionID,
    messageID: candidate.boundaryMessageId as MessageId,
  });
  const anchor = boundary?.info.anchor;
  const hasPersistedAnchor =
    !!anchor && !!(anchor.productTurnId || anchor.orderedMessageIds || anchor.boundaryMessageId);

  if (hasPersistedAnchor) {
    if (
      (anchor.productTurnId !== undefined && anchor.productTurnId !== candidate.productTurnId) ||
      anchor.boundaryMessageId !== candidate.boundaryMessageId ||
      !anchor.orderedMessageIds
    ) {
      return ambiguous();
    }
    // 在 id 集上校验序位：非空、末尾为 boundary、无重复、序位严格递增——
    // 与整包 idsAreOrdered 在消息数组上的判定逐字等价（id 集即稳定序本身）。
    const allIds = await orderedMessageIds({ sessionID });
    const ordered = anchor.orderedMessageIds.map(String);
    if (!idsAreOrderedInIdSet(allIds, ordered, candidate.boundaryMessageId)) {
      return ambiguous();
    }
    const target: StableForkTarget = {
      productTurnId: anchor.productTurnId ?? candidate.productTurnId,
      transcriptTurnId: String(anchor.turnId ?? candidate.transcriptTurnId),
      orderedMessageIds: ordered,
      boundaryMessageId: anchor.boundaryMessageId,
    };
    let goalBoundary: StableForkGoalBoundaryMetadata | undefined = anchor.goalBoundary;
    if (!goalBoundary) {
      const legacy = await legacyGoalBoundaryBounded(store, boundary!);
      if (!legacy) return ambiguous();
      goalBoundary = legacy;
    }
    if (!anchor.goalBoundary || anchor.productTurnId === undefined) {
      await persistResolvedAnchorBounded(store, boundary!, target, goalBoundary!);
    }
    return { ok: true, target, goalBoundary: goalBoundary! };
  }

  // fallback 分支：boundary 须为无 error 的 assistant。
  if (!boundary || boundary.info.role !== "assistant" || boundary.info.error) {
    return ambiguous();
  }
  const allIds = await orderedMessageIds({ sessionID });
  const boundaryIndex = allIds.indexOf(candidate.boundaryMessageId);
  if (boundaryIndex < 0) return ambiguous();
  let startIndex = candidate.startMessageId ? allIds.indexOf(candidate.startMessageId) : -1;
  if (startIndex < 0) {
    startIndex = allIds.indexOf(String(boundary.info.parentID));
  }
  if (startIndex < 0 || startIndex > boundaryIndex) return ambiguous();
  const start = await store.messageWithParts({
    sessionID,
    messageID: allIds[startIndex] as MessageId,
  });
  if (!start || start.info.role !== "user") return ambiguous();

  // 区间 (start, boundary] 按 32 分块逐块判嵌套真实用户，与整包 slice.some 等价。
  for (let offset = startIndex + 1; offset <= boundaryIndex; offset += 32) {
    const slice = allIds.slice(offset, Math.min(offset + 32, boundaryIndex + 1));
    const page = await messagesPage({ sessionID, messageIds: slice, limit: slice.length });
    if (page.some((message) => isConversationRealUserTurnStarter(message))) {
      return ambiguous();
    }
  }

  const ordered = allIds.slice(startIndex, boundaryIndex + 1);
  const target: StableForkTarget = {
    productTurnId: candidate.productTurnId,
    transcriptTurnId: String(boundary.info.anchor?.turnId ?? candidate.transcriptTurnId),
    orderedMessageIds: ordered,
    boundaryMessageId: candidate.boundaryMessageId,
  };
  const goalBoundary = await legacyGoalBoundaryBounded(store, boundary);
  if (!goalBoundary) return ambiguous();
  await persistResolvedAnchorBounded(store, boundary, target, goalBoundary);
  return { ok: true, target, goalBoundary };
}

/** id 集序位校验：与整包 idsAreOrdered 等价（allIds 即稳定序，子集须严格递增）。 */
function idsAreOrderedInIdSet(
  allIds: readonly string[],
  orderedMessageIds: readonly string[],
  boundaryMessageId: string,
): boolean {
  if (
    orderedMessageIds.length === 0 ||
    orderedMessageIds.at(-1) !== boundaryMessageId ||
    new Set(orderedMessageIds).size !== orderedMessageIds.length
  ) {
    return false;
  }
  const indexById = new Map(allIds.map((id, index) => [id, index]));
  let previous = -1;
  for (const messageId of orderedMessageIds) {
    const index = indexById.get(messageId);
    if (index === undefined || index <= previous) return false;
    previous = index;
  }
  return true;
}

/** legacy goalBoundary 有界版：与整包版逐分支一致，只把 boundary 改为点读结果。 */
async function legacyGoalBoundaryBounded(
  store: SessionStorePort,
  boundary: MessageWithParts,
): Promise<StableForkGoalBoundaryMetadata | null> {
  if (await store.readTarget({ sessionID: boundary.info.sessionID })) return null;
  if (!store.sessionEntries) return { kind: "none" };
  const entries = await store.sessionEntries({
    sessionID: boundary.info.sessionID,
    type: SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION,
  });
  return entries.length === 0 ? { kind: "none" } : null;
}

/** 锚点补写有界版：以点读到的 boundary.info 展开 saveMessage，与整包版等价。 */
async function persistResolvedAnchorBounded(
  store: SessionStorePort,
  boundary: MessageWithParts,
  target: StableForkTarget,
  goalBoundary: StableForkGoalBoundaryMetadata,
): Promise<void> {
  await store.saveMessage({
    ...boundary.info,
    anchor: {
      ...boundary.info.anchor,
      productTurnId: target.productTurnId,
      orderedMessageIds: target.orderedMessageIds as MessageId[],
      boundaryMessageId: target.boundaryMessageId as MessageId,
      goalBoundary,
    },
  });
}
