// ============================================================
// actor 会话转录的两件事：边界计数与种子截断复制（amend-resume）
// ============================================================
//
// 这两件事必须同住一个模块，因为它们共享一条**载荷性**的不变式：
//
//   边界 N ⇒ 复制源会话前 N 条消息，恰好得到「到该 ask 为止」的完整转录。
//
// 而它成立的唯一理由是：数消息与复制消息走**同一个存取面**（{@link ActorTranscriptStore} 的计数与分块读），
// 也正是 core 的 `resumeFromStore` 重水化时读的那一个（core/src/runtime/methods/resume.ts）。三处都必须数
// **落库全会话消息**（非 active branch），且复制按同一落库序取前缀；禁止换成活动分支口径。
// 三个读者只要有一个换成别的口径（比如只数 active branch、或按 part 数计），边界在两个读者眼里
// 就是两个长度，截断出来的转录会多一条或少一条——而那正是「模型看见的上文」与「journal 记的边界」
// 悄悄错位的样子。所以：**要改计数口径，三处一起改**。
//
// count offset（而不是消息 id 区间）的关键性质是**前缀复制下不变**：复制进新会话后 id 全变、
// count 不变，于是被复制 ask 的边界值在新会话里原样有效——链式修订（B 从 A 抄、C 再从 B 抄）
// 的根基就是这一条。

import {
  createMessageId,
  createPartId,
  type MessageId,
  type MessageInfo,
  type MessagePart,
  type MessageWithParts,
  type PartId,
  type SessionId,
} from "@zcode/contracts";
import { cloneMessageForFork, clonePartForFork } from "@zcode/core";
import { WorkflowError, type ActorSessionSeed } from "@zcode/dynamic-workflow";

/**
 * driver 侧需要的会话转录存取面：计数窄查、分块读、写一条消息 / 一个 part。
 *
 * 结构上是 {@link import("@zcode/contracts").SessionStorePort} 的真子集，所以生产直接把
 * session store 传进来即可。窄化的理由与 run service 的 journal / task-link 端口同款：driver
 * 只需要这几个方法，声明成整个 store 会让"driver 依赖会话存储的全部能力"变成一句真话。
 */
export interface ActorTranscriptStore {
  sessionMessageCounts?(input: { sessionIDs: SessionId[] }): Promise<Record<string, number>>;
  orderedMessageIds?(input: { sessionID: SessionId }): Promise<string[]>;
  messagesPage?(input: {
    sessionID: SessionId;
    messageIds?: readonly string[];
    afterMessageId?: string;
    beforeMessageId?: string;
    limit?: number;
    tail?: boolean;
  }): Promise<MessageWithParts[]>;
  saveMessage(input: MessageInfo): Promise<void>;
  savePart(input: MessagePart): Promise<void>;
}

/** 分块页大小与全仓有界读取约定一致（32）。 */
const ACTOR_SEED_PAGE_SIZE = 32;

/**
 * 取齐窄读能力并绑定 this（仓储实现按方法形态调用，解构会丢 this）。
 * 缺任一能力显式报错（fail-closed），禁止回落整包 messages() 读取。
 */
function actorReaderFns(store: ActorTranscriptStore) {
  if (!store.sessionMessageCounts || !store.orderedMessageIds || !store.messagesPage) {
    throw new Error(
      "session store does not implement sessionMessageCounts/orderedMessageIds/messagesPage; refusing unbounded messages() read",
    );
  }
  return {
    sessionMessageCounts: store.sessionMessageCounts.bind(store),
    orderedMessageIds: store.orderedMessageIds.bind(store),
    messagesPage: store.messagesPage.bind(store),
  };
}

/**
 * 一个 actor 会话当前**已持久化**的消息条数（ask 边界记账的值）。
 *
 * 只数落库的那些：driver 在一次交换结束时问这个数，而 runtime 的消息持久化在 turn 内就已 await
 * 完成（core 的 persistMessage / persistPart），所以此刻的落库量就是这次交换的全部产出。
 */
export async function countActorTranscript(
  store: ActorTranscriptStore,
  sessionId: SessionId,
): Promise<number> {
  if (!store.sessionMessageCounts) {
    throw new Error(
      "countActorTranscript requires sessionMessageCounts; refusing unbounded messages() read",
    );
  }
  const counts = await store.sessionMessageCounts({ sessionIDs: [sessionId] });
  return counts[String(sessionId)] ?? 0;
}

/**
 * 把源会话的前 `seed.messageCount` 条消息（连同各自的 part）复制进目标会话。
 *
 * 三条性质：
 *
 * 1. **前驱只读**。复制出去的每条消息、每个 part 都铸新 id——`message.id` / `part.id` 是全库主键，
 *    而 `saveMessage` 的 upsert 在 id 冲突时会把 `session_id` 改成新值（adapters 的
 *    messages.ts）。原样搬 id 不是"复制"，是把前驱的转录**搬走**。id 重铸随之要求 `parentID`
 *    与 part 内嵌锚点跟着重映射，这正是 core 的 fork 克隆器 {@link cloneMessageForFork} /
 *    {@link clonePartForFork} 已经做对的事（fork 与本函数是同一个动作：按值复制一段转录到另一个
 *    会话，child 用本地 id 续写），所以这里复用它们而不是写第二份。
 * 2. **幂等**。目标会话已经有 ≥ messageCount 条消息即整段跳过：那是修订 run 崩溃后 resume 的情形
 *    ——会话 id 由 (runId, actorRef) 纯确定地铸出，重挂拿到的就是那个已经装着"复制的 + 新产的"
 *    内容的会话，再抄一遍等于把上文翻倍。不足则重抄（复制中途崩溃留下的半截前缀）：id 按
 *    (目标会话, 下标) 纯确定，重抄是对已有行的 upsert，不会产生重复。
 * 3. **缺料即大声失败**。源会话不存在（读回空）或短于边界，说明 service 从 journal 事实构造出的
 *    种子这个 store 兑现不了——corruption 级，不是可降级情形（可降级的那一半在 service 侧的门里：
 *    链上缺会话的候选在那里就该被弃置）。
 *
 * @returns 实际复制的条数；`undefined` 表示幂等跳过。
 */
export async function seedActorTranscript(input: {
  seed: ActorSessionSeed;
  store: ActorTranscriptStore;
  targetSessionId: SessionId;
}): Promise<number | undefined> {
  const { seed, store, targetSessionId } = input;
  if (seed.messageCount <= 0) return undefined;
  const { orderedMessageIds, messagesPage } = actorReaderFns(store);

  // 幂等跳过（性质 2）：目标已有 >= messageCount 条即整段跳过——只需尾窗存在性，
  // 不读目标整包。tail 取最后 messageCount 条，条数相等即达标。
  const existingTail = await messagesPage({
    sessionID: targetSessionId,
    limit: seed.messageCount,
    tail: true,
  });
  if (existingTail.length >= seed.messageCount) return undefined;

  // 源长度校验（性质 3）：只在存储层定有序 id 集取长度，不解码任何消息行；
  // 错误文案与旧整包版逐字一致（got 为 id 集长度）。
  const sourceSessionId = seed.sourceSessionId as SessionId;
  const sourceIds = await orderedMessageIds({ sessionID: sourceSessionId });
  if (sourceIds.length < seed.messageCount) {
    throw new WorkflowError(
      "DriverError",
      `Cannot seed the subagent transcript: source session ${seed.sourceSessionId} has only ` +
        `${sourceIds.length} messages, but the boundary requires the first ${seed.messageCount}.`,
      { mismatch: { expected: String(seed.messageCount), got: String(sourceIds.length) } },
    );
  }

  // 按序位分块读源前缀逐条落库：id 集在复制期间冻结，老 id → 新 id 映射随下标
  // 严格递增（每条消息引用到的更早消息必然已经处理过），与旧整包版等价。
  const messageIds = new Map<MessageId, MessageId>();
  for (let offset = 0; offset < seed.messageCount; offset += ACTOR_SEED_PAGE_SIZE) {
    const slice = sourceIds.slice(offset, Math.min(offset + ACTOR_SEED_PAGE_SIZE, seed.messageCount));
    const page = await messagesPage({
      sessionID: sourceSessionId,
      messageIds: slice,
      limit: slice.length,
    });
    for (const [pageIndex, message] of page.entries()) {
      const index = offset + pageIndex;
      const nextMessageId = seededMessageId(targetSessionId, index);
      const cloned = cloneMessageForFork(message.info, {
        forkedSessionId: targetSessionId,
        messageIdMap: messageIds,
        nextMessageId,
      });
      messageIds.set(message.info.id, nextMessageId);
      await store.saveMessage(cloned);
      for (const [partIndex, part] of message.parts.entries()) {
        await store.savePart(
          clonePartForFork(part, {
            forkedSessionId: targetSessionId,
            messageIdMap: messageIds,
            nextMessageId,
            nextPartId: seededPartId(targetSessionId, index, partIndex),
          }),
        );
      }
    }
  }
  return seed.messageCount;
}

/**
 * 种子副本的 id：按 (目标会话, 前缀下标) 纯确定。
 *
 * 确定性买到的是**半截复制的可修复性**：复制到一半崩溃，重挂时既有行会被同一个 id upsert 回去，
 * 而不是在旁边再长出一份。会话 id 已经含 runId 与 actorRef，所以两个不同目标会话的副本天然不撞。
 */
function seededMessageId(targetSessionId: SessionId, index: number): MessageId {
  return createMessageId(`${targetSessionId}-seed-${index}`);
}

function seededPartId(targetSessionId: SessionId, index: number, partIndex: number): PartId {
  return createPartId(`${targetSessionId}-seed-${index}-${partIndex}`);
}
