import type {
  CompactPreservedSegment,
  MessageId,
  MessageWithParts,
  SessionId,
  SessionStorePort,
} from "@zcode/contracts";
import { selectActiveConversationBranch } from "../deps.js";
import { isCompactPreservableSessionMessage } from "../../agent/compact-session.js";
import { isRuntimeAttachmentEntry, type RuntimeMessageEntry } from "../../agent/message-history.js";
import { groupByAssistantStartedRounds } from "../../compact/rounds.js";
import { SYSTEM_REMINDER_PERSISTED_SOURCES } from "../../system-reminder/source.js";
import {
  activeBranchIdsFromOrdered,
  branchOptionsFromRevert,
  readMessagesByIdsBounded,
  requireBoundedMessageReader,
} from "./bounded-message-reads.js";

export async function selectPersistedCompactTail(input: {
  sessionStore: SessionStorePort;
  sessionId: SessionId;
  summaryMessageId: MessageId;
  groupsPreserved: number;
}): Promise<{ preservedSegment?: CompactPreservedSegment; keptMessageCount: number }> {
  if (input.groupsPreserved <= 0) return { keptMessageCount: 0 };
  const session = await input.sessionStore.getSession(input.sessionId);
  const revert = session?.revert;
  if (!input.sessionStore.compactionParts) {
    throw new Error(
      "Compact preservation requires bounded compaction part reads (compactionParts); refusing unbounded store.messages() read",
    );
  }
  const reader = requireBoundedMessageReader(
    input.sessionStore,
    input.sessionId,
    "Compact preservation",
  );
  const orderedIds = (await reader.orderedMessageIds({
    sessionID: input.sessionId,
  })) as MessageId[];
  const branchOptions = branchOptionsFromRevert(revert);
  const compactionParts = await input.sessionStore.compactionParts({
    sessionID: input.sessionId,
  });
  const activeBoundaryPart = (ids: readonly MessageId[]) => {
    const idSet = new Set<string>(ids);
    let found: (typeof compactionParts)[number] | undefined;
    for (const part of compactionParts) {
      if (!idSet.has(part.messageID)) continue;
      // isActiveCompactionBoundaryPart 同口径：有 compactBoundary 或无 timelineStatus。
      if (part.compactBoundary || !part.timelineStatus) found = part;
    }
    return found;
  };

  // 旧整包 activeSessionMessages 顺序：无 branchCut 时 compact-first（先自 boundary
  // 切片、kept 与切片无交集时直接返回切片、否则在切片上走分支合成）；
  // 有 branchCut 时先分支合成、再自 boundary 切片。两个序都只在全序 id 集上复刻。
  let preservedSegment: CompactPreservedSegment | undefined;
  let providerSourceIds: MessageId[];
  if (!revert?.branchCutAfterMessageID) {
    const boundaryPart = activeBoundaryPart(orderedIds);
    const boundaryIndex = boundaryPart
      ? orderedIds.indexOf(boundaryPart.messageID as MessageId)
      : -1;
    const compactIds = boundaryIndex >= 0 ? orderedIds.slice(boundaryIndex) : orderedIds;
    const keptIds = revert?.keptMessageIDs;
    if (keptIds && boundaryIndex >= 0) {
      const slicedSet = new Set<string>(compactIds);
      if (!keptIds.some((id) => slicedSet.has(id))) {
        providerSourceIds = compactIds;
      } else {
        providerSourceIds = selectActiveConversationBranch(
          compactIds.map((id) => ({ info: { id } })),
          branchOptions,
        ).map((entry) => entry.info.id) as MessageId[];
      }
    } else {
      providerSourceIds = selectActiveConversationBranch(
        compactIds.map((id) => ({ info: { id } })),
        branchOptions,
      ).map((entry) => entry.info.id) as MessageId[];
    }
    preservedSegment =
      boundaryIndex >= 0 ? boundaryPart?.compactBoundary?.preservedSegment : undefined;
  } else {
    const branchIds = activeBranchIdsFromOrdered(orderedIds, branchOptions);
    const boundaryPart = activeBoundaryPart(branchIds);
    const boundaryIndex = boundaryPart
      ? branchIds.indexOf(boundaryPart.messageID as MessageId)
      : -1;
    providerSourceIds = boundaryIndex >= 0 ? branchIds.slice(boundaryIndex) : branchIds;
    preservedSegment =
      boundaryIndex >= 0 ? boundaryPart?.compactBoundary?.preservedSegment : undefined;
  }

  // 保留段只回读 head..tail 这一段并按旧克隆口径过滤（此处只为分组计数；
  // 克隆清零 tokens 不影响分组与计数，与旧整包过滤口径一致）。
  let preservedMessages: MessageWithParts[] = [];
  if (preservedSegment) {
    const headIndex = orderedIds.indexOf(preservedSegment.headMessageId);
    const tailIndex = orderedIds.indexOf(preservedSegment.tailMessageId);
    const boundaryId = orderedIds.findLast((id) =>
      compactionParts.some(
        (part) => part.messageID === id && (part.compactBoundary || !part.timelineStatus),
      ),
    );
    const boundaryIndexForSegment = boundaryId ? orderedIds.indexOf(boundaryId) : -1;
    if (
      headIndex >= 0 &&
      tailIndex >= headIndex &&
      (boundaryIndexForSegment < 0 || tailIndex < boundaryIndexForSegment)
    ) {
      preservedMessages = (
        await readMessagesByIdsBounded(reader, orderedIds.slice(headIndex, tailIndex + 1))
      ).filter(isCompactPreservableSessionMessage);
    }
  }

  // provider 主段分块读取后在 anchor 后插入保留段，与 compactActiveSessionMessages
  // 同口径（anchor 缺席时插入下标 1）。
  const providerMain = await readMessagesByIdsBounded(reader, providerSourceIds);
  let activeMessages = providerMain;
  if (preservedMessages.length > 0) {
    const anchorIndex = providerMain.findIndex(
      (message) => message.info.id === preservedSegment?.anchorMessageId,
    );
    const insertIndex = anchorIndex >= 0 ? anchorIndex + 1 : 1;
    activeMessages = [
      ...providerMain.slice(0, insertIndex),
      ...preservedMessages,
      ...providerMain.slice(insertIndex),
    ];
  }
  const active = activeMessages.filter(isCompactPreservableSessionMessage);
  // 原因：runtime 与数据库的 user/attachment 数量不是一一对应，尤其 synthetic
  // 来源改变后会错位。复用 compact 的 assistant 分组，数量只统计选定结果。
  const kept = groupByAssistantStartedRounds(active, (message) => message.info.role)
    .slice(-input.groupsPreserved)
    .flat();
  if (kept.length === 0) return { keptMessageCount: 0 };
  return {
    keptMessageCount: kept.length,
    preservedSegment: {
      anchorMessageId: input.summaryMessageId,
      headMessageId: kept[0]!.info.id,
      tailMessageId: kept.at(-1)!.info.id,
    },
  };
}

/** 无 SessionStore 时仅用于统计，不能用此数量选择持久化区间。 */
export function countCompactPreservedRuntimeMessages(
  entries: readonly RuntimeMessageEntry[],
): number {
  return entries.filter((entry) => {
    if (isRuntimeAttachmentEntry(entry)) {
      return SYSTEM_REMINDER_PERSISTED_SOURCES.some((source) => source === entry.metadata.source);
    }
    return (
      !entry.queryScope && (entry.message.role === "assistant" || entry.message.role === "user")
    );
  }).length;
}
