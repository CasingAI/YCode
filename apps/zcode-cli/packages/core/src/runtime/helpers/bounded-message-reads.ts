import type { MessageId, MessageWithParts, SessionId, SessionStorePort } from "@zcode/contracts";
import { selectActiveConversationBranch } from "../deps.js";

/**
 * 超大会话治理共用有界读辅助（入口清单 #7/#14/#15/#17/#18/#19/#21/#22）：
 * 只用 `orderedMessageIds`（id 列）+ `messagesPage`（分块解码）拼目标集合，
 * 禁止先整包读 `store.messages()` 再切片。缺窄查能力时显式报错拒绝回退
 * 全量——生产 store 均已实现窄查，fail-closed 与冷恢复同口径。
 */

export const BOUNDED_READ_PAGE_SIZE = 32;

export interface BoundedMessageReader {
  sessionID: SessionId;
  messagesPage: NonNullable<SessionStorePort["messagesPage"]>;
  orderedMessageIds: NonNullable<SessionStorePort["orderedMessageIds"]>;
}

/** 解析窄查能力；缺失即 fail-closed（与 resume.ts 冷路径守卫同口径）。 */
export function requireBoundedMessageReader(
  store: SessionStorePort | undefined,
  sessionID: SessionId,
  operation: string,
): BoundedMessageReader {
  if (!store?.messagesPage || !store.orderedMessageIds) {
    throw new Error(
      `${operation} requires bounded message reads (messagesPage/orderedMessageIds); refusing unbounded store.messages() read`,
    );
  }
  return {
    sessionID,
    messagesPage: store.messagesPage.bind(store),
    orderedMessageIds: store.orderedMessageIds.bind(store),
  };
}

/** 按序分块读取给定 id 集；每块只解码该块的行，页不满即停（与 resume 同口径）。 */
export async function readMessagesByIdsBounded(
  reader: BoundedMessageReader,
  ids: readonly MessageId[],
  options?: { pageSize?: number },
): Promise<MessageWithParts[]> {
  const pageSize = Math.max(1, options?.pageSize ?? BOUNDED_READ_PAGE_SIZE);
  const result: MessageWithParts[] = [];
  for (let offset = 0; offset < ids.length; offset += pageSize) {
    const slice = ids.slice(offset, offset + pageSize);
    const page = await reader.messagesPage({
      sessionID: reader.sessionID,
      messageIds: slice,
      limit: slice.length,
    });
    result.push(...page);
    if (page.length < slice.length) break;
  }
  return result;
}

/**
 * 逐页喂入消费面：回调只见当前页，不持有跨页整包。Fork 流水线用此入口逐页
 * 克隆并交给存储层暂存，避免 Core 先攒完整源前缀与克隆结果（清单 #18）。
 */
export async function feedMessagesByIdsBounded(
  reader: BoundedMessageReader,
  ids: readonly MessageId[],
  feed: (page: MessageWithParts[]) => Promise<void>,
  options?: { pageSize?: number },
): Promise<void> {
  const pageSize = Math.max(1, options?.pageSize ?? BOUNDED_READ_PAGE_SIZE);
  for (let offset = 0; offset < ids.length; offset += pageSize) {
    const slice = ids.slice(offset, offset + pageSize);
    const page = await reader.messagesPage({
      sessionID: reader.sessionID,
      messageIds: slice,
      limit: slice.length,
    });
    await feed(page);
    if (page.length < slice.length) break;
  }
}

/**
 * 在 id 集上以 `selectActiveConversationBranch` 定活动分支（与整包
 * `activeSessionMessages` 的分支合成同口径；compact 裁剪不在此——校验/定位
 * 语义用 branch 集，provider 水合仍走整包 hydrator 或 resume 的 boundary 口径）。
 */
export function activeBranchIdsFromOrdered(
  orderedIds: readonly MessageId[],
  options: {
    branchCutAfterMessageId?: MessageId;
    rewindCreatedMessageId?: MessageId;
    rewindKeptMessageIds?: readonly MessageId[];
    rewindTargetMessageId?: MessageId;
  },
): MessageId[] {
  return selectActiveConversationBranch(
    orderedIds.map((id) => ({ info: { id } })),
    options,
  ).map((entry) => entry.info.id);
}

/** revert 四字段 → ActiveConversationBranchOptions 的统一投影。 */
export function branchOptionsFromRevert(
  revert:
    | {
        branchCutAfterMessageID?: MessageId;
        createdMessageID?: MessageId;
        keptMessageIDs?: readonly MessageId[];
        targetMessageID?: MessageId;
      }
    | undefined
    | null,
): {
  branchCutAfterMessageId?: MessageId;
  rewindCreatedMessageId?: MessageId;
  rewindKeptMessageIds?: readonly MessageId[];
  rewindTargetMessageId?: MessageId;
} {
  return {
    branchCutAfterMessageId: revert?.branchCutAfterMessageID,
    rewindCreatedMessageId: revert?.createdMessageID,
    rewindKeptMessageIds: revert?.keptMessageIDs,
    rewindTargetMessageId: revert?.targetMessageID,
  };
}
