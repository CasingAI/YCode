// queue 命令组：deleteQueueItem / editQueueItem / reorderQueueItem / setAutoDrain /
// setFollowupMode / sendQueuedNow（原生重做，组文件样板见 session-flow.ts）。
// 决策逻辑直驱 core（app 层 queue API，批1 已搬运）；queueItemId ≡ core 的
// pendingInputId（同一 id 空间，无需翻译）。queue 变更的事件由 core runtime 自发，
// 经 gateway ingest 推进 v4 投影——本组不需要 legacy 广播钩子。
import type {
  CommandEnvelope,
  CommandPayloadMap,
  CommandResult,
} from "@zcode/shared/zcode-protocol-v4";
import type { PendingInputReservationOutcome } from "@zcode/contracts";
import { mapAttachmentRefsToTurnAttachments } from "../attachment-refs.js";
import { inputIntentMetadataFromQueueItem } from "../input-intent.js";
import { startPromptTurn } from "../prompt-turn.js";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost, V4SessionRecordView } from "../types.js";
import {
  applyGoalCommand,
  parseGoalObjectiveFromCommandText,
  startManualCompact,
  V4GoalCompactRejectedError,
} from "./goal-compact.js";
import { preemptActiveTurnAndWait } from "./session-flow.js";
import { V4CommandNoopError } from "../../v4-gateway.js";
import { commandExecutionContextOf } from "../executor.js";
export { V4SessionIdleTimeoutError } from "./session-flow.js";

/** sendQueuedNow 在投影里查不到该项原文（已被 drain/删除或 id 无效）→ 拒绝。 */
class V4QueueItemTextUnavailableError extends Error {
  constructor(queueItemId: string) {
    super(`v4 sendQueuedNow queue item text unavailable: ${queueItemId}`);
    this.name = "V4QueueItemTextUnavailableError";
  }
}

class V4QueueItemReservedError extends Error {
  readonly reasonCode = "guard.queueItemReserved";
  constructor(queueItemId: string) {
    super(`v4 sendQueuedNow queue item already reserved: ${queueItemId}`);
    this.name = "V4QueueItemReservedError";
  }
}

/** 完全访问授权挂起期间无法预留队列项；与真实占用分开，避免误导用户重试。 */
class V4QueueItemPermissionPendingError extends Error {
  readonly reasonCode = "guard.queueItemPermissionPending";
  constructor(queueItemId: string) {
    super(`v4 sendQueuedNow blocked by pending full-access permission: ${queueItemId}`);
    this.name = "V4QueueItemPermissionPendingError";
  }
}

/**
 * Core 投影查不到该排队项的目标轮次（历史根因：事件淘汰使增量投影游标越界，
 * 排队项事件丢失；也可能是项已消费）。与「已被占用」分开，UI 可给出准确反馈。
 */
class V4QueueItemUnavailableError extends Error {
  readonly reasonCode = "guard.queueItemUnavailable";
  constructor(queueItemId: string) {
    super(`v4 sendQueuedNow queue item target unavailable: ${queueItemId}`);
    this.name = "V4QueueItemUnavailableError";
  }
}

/** 准入拒绝按真实原因映射 reasonCode；boolean 时代只能统一误报 already reserved。 */
function reservationRejectionError(
  queueItemId: string,
  outcome: Extract<PendingInputReservationOutcome, { kind: "rejected" }>,
): Error {
  switch (outcome.reason) {
    case "alreadyReserved":
    case "ownerChanged":
      return new V4QueueItemReservedError(queueItemId);
    case "permissionPending":
      return new V4QueueItemPermissionPendingError(queueItemId);
    case "targetNotFound":
      return new V4QueueItemUnavailableError(queueItemId);
  }
}

class V4QueuePromotionCommitError extends Error {
  readonly reasonCode = "fault.command.queuePromotionCommitFailed";
  constructor(queueItemId: string) {
    super(`v4 sendQueuedNow started but failed to remove queue item: ${queueItemId}`);
    this.name = "V4QueuePromotionCommitError";
  }
}

class V4QueueItemNotEditableError extends Error {
  readonly reasonCode = "guard.queueItemNotEditable";
  constructor(queueItemId: string) {
    super(`v4 queue item is not editable: ${queueItemId}`);
    this.name = "V4QueueItemNotEditableError";
  }
}

export class V4QueuePromotionLeaseUnavailableError extends Error {
  readonly reasonCode = "guard.queuePromotionBusy";
  constructor(activeLeaseId?: string) {
    super(
      activeLeaseId
        ? `v4 queue promotion is owned by another lease: ${activeLeaseId}`
        : "v4 queue promotion requires an idle Core runtime",
    );
    this.name = "V4QueuePromotionLeaseUnavailableError";
  }
}

/**
 * 队列项准入：目标项是否仍可操作。
 *
 * 判据只认目标队列项自身，不看整会话 revision——队列项命令的目标是「某个队列项」，
 * 会话 revision 会被与该队列项无关的变化推进（其它消息入队、控制态切换、A 区派生
 * 状态），Web 端推送间隔又长于一次命令往返，整会话 revision 相等会把「删除一条仍在
 * 队列里的消息」误判成 proto.staleRevision（见 docs/specs/queue-item-command-admission.md）。
 *
 * - 投影里已没有该项 → 已消费 / 已删除。noop：撤回编辑不得把已消费的旧投影恢复到
 *   composer，重复删除也要幂等收口。
 * - dispatch.state ≠ "queued" → 正在派发（reserved / promoting）。拒绝：该项已被
 *   sendQueuedNow 占用，删除/改写会与派发竞争。
 */
function requireActionableQueueItem(
  host: V4CommandCoreHost,
  sessionId: string,
  queueItemId: string,
): void {
  const item = host.getQueueItem?.(sessionId, queueItemId) ?? null;
  if (item === null) {
    throw new V4CommandNoopError("queue.itemMissing");
  }
  if (item.dispatch.state !== "queued") {
    throw new V4QueueItemReservedError(queueItemId);
  }
}

async function deleteQueueItem(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["deleteQueueItem"];
  const record = requireRecord(host, envelope.sessionId);
  requireActionableQueueItem(host, record.app.sessionId, payload.queueItemId);
  // 未命中（并发 drain/重复删除的竞态）= noop，不算失败；留 warn 供观测。
  const removed = await record.app.removeQueueItem(payload.queueItemId);
  if (!removed) {
    host.logger?.warn?.("v4 deleteQueueItem missed", {
      queueItemId: payload.queueItemId,
      sessionId: record.app.sessionId,
    });
    // 未命中曾返回 undefined，gateway 会把并发 drain/重复删除误报为 accepted；
    // queue 撤回编辑因此可能把已消费的旧投影再次恢复到 composer。
    throw new V4CommandNoopError("queue.itemMissing");
  }
  return undefined;
}

async function editQueueItem(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["editQueueItem"];
  const record = requireRecord(host, envelope.sessionId);
  const queueItem = host.getQueueItem?.(record.app.sessionId, payload.queueItemId) ?? null;
  if (queueItem?.kind === "compact") {
    // compact 是 typed maintenance intent；允许改文本会把它伪装成普通输入，
    // 但 commandKind 仍是 compact，消费时产生与 UI 文案不一致的压缩副作用。
    throw new V4QueueItemNotEditableError(payload.queueItemId);
  }
  requireActionableQueueItem(host, record.app.sessionId, payload.queueItemId);
  // core reducer 同 id 原地更新（保位）；未命中 = noop + warn（同 delete 的竞态语义）。
  const edited = await record.app.editQueueItem(payload.queueItemId, payload.newText);
  if (!edited) {
    host.logger?.warn?.("v4 editQueueItem missed", {
      queueItemId: payload.queueItemId,
      sessionId: record.app.sessionId,
    });
  }
  return undefined;
}

async function reorderQueueItem(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["reorderQueueItem"];
  const record = requireRecord(host, envelope.sessionId);
  // 锚点（beforeQueueItemId）消失时 runtime 会退化成移到队尾，不丢项；被移动的项
  // 本身必须仍可操作。
  requireActionableQueueItem(host, record.app.sessionId, payload.queueItemId);
  // beforeQueueItemId = null → 移到队尾（协议与 app API 同形，直传）。
  const moved = await record.app.reorderQueueItem(payload.queueItemId, payload.beforeQueueItemId);
  if (!moved) {
    host.logger?.warn?.("v4 reorderQueueItem missed", {
      queueItemId: payload.queueItemId,
      sessionId: record.app.sessionId,
    });
  }
  return undefined;
}

async function setAutoDrain(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["setAutoDrain"];
  const record = requireRecord(host, envelope.sessionId);
  await record.app.setQueueAutoDrain(payload.autoDrain);
  if (payload.autoDrain) {
    // 不能只翻授权位：idle 暂停队列没有 active turn 可替它启动队首。复用 CLI
    // 权威 ready hook，busy 时只武装，idle 时立即按 sendQueuedNow 原子路径提升。
    await host.afterLegacyStateMutation?.(record, "queue_auto_drain_resumed");
  }
  return undefined;
}

async function setFollowupMode(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["setFollowupMode"];
  const record = requireRecord(host, envelope.sessionId);
  await record.app.setFollowupMode(payload.mode);
  return undefined;
}

/**
 * sendQueuedNow：reserve → Core promotion lease → stop barrier → start/promote → remove。
 * - 必须读取完整 QueueItem；text-only fallback 会丢 sourceCommandId/附件/client/order，禁止使用。
 * - stop 复用 session-flow 的语义：goal-pause barrier（否则 verifier 未收 abort 时
 *   queue 无法 drain）→ abort；只 abort 不 await。
 * - 等 idle 语义：锁由后台 turn 的 finally 释放（见 prompt-turn 文件头 3），
 *   abort 后立刻重发会撞 "A prompt is already running"，必须轮询等锁释放。
 * - start 之前任一步失败都 release reservation，原项原位保留；start 成功后才 remove。
 */
async function sendQueuedNow(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["sendQueuedNow"];
  const record = requireRecord(host, envelope.sessionId);
  const reservationId = envelope.commandId;
  const autoDrainPromotion = commandExecutionContextOf(envelope)?.autoDrainPromotion === true;
  const foregroundPromotionLeaseId = `queue-promotion:${reservationId}`;
  const traceOptions = { traceContext: record.traceContext };
  let queueItemReserved = false;
  let startAdmitted = false;
  let leaseReleaseOwnedByBackground = false;
  let foregroundPromotionLeaseAcquired = false;
  try {
    const queueItem = host.getQueueItem?.(record.app.sessionId, payload.queueItemId) ?? null;
    if (queueItem === null) {
      throw new V4QueueItemTextUnavailableError(payload.queueItemId);
    }
    const acquirePromotionLease = (mode: "after-current" | "idle-only"): void => {
      const leaseResult = record.app.runtime.acquireForegroundPromotionLease({
        leaseId: foregroundPromotionLeaseId,
        mode,
        promotedInputId: queueItem.sourceCommandId,
      });
      if (leaseResult.kind !== "acquired") {
        throw new V4QueuePromotionLeaseUnavailableError(
          leaseResult.kind === "conflict" ? leaseResult.leaseId : undefined,
        );
      }
      foregroundPromotionLeaseAcquired = true;
    };
    if (autoDrainPromotion) acquirePromotionLease("idle-only");
    const reservation = await record.app.reserveQueueItem(
      payload.queueItemId,
      reservationId,
      traceOptions,
    );
    if (reservation.kind !== "granted") {
      throw reservationRejectionError(payload.queueItemId, reservation);
    }
    queueItemReserved = true;
    const objective =
      queueItem.kind === "sendGoalCommand"
        ? parseGoalObjectiveFromCommandText(queueItem.text)
        : undefined;
    if (queueItem.kind === "sendGoalCommand" && !objective) {
      throw new V4GoalCompactRejectedError("emptyObjective", "Usage: /goal <objective>");
    }
    const attachments =
      queueItem.kind === "compact"
        ? undefined
        : await mapAttachmentRefsToTurnAttachments(record.app, queueItem.attachments);
    if (!autoDrainPromotion) acquirePromotionLease("after-current");
    let preempted = false;
    if (!autoDrainPromotion) {
      preempted = await preemptActiveTurnAndWait(host, record, {
        abortMessage: "v4 sendQueuedNow preempts active turn",
        goalPausedMutationReason: "send_queued_now_goal_paused",
        preserveQueueAutoDrainOnCancel: true,
        // 自己持有的 promotion lease 不算 busy，否则轮询看到自己直到超时。
        waitExcludeForegroundPromotionLeaseId: foregroundPromotionLeaseId,
      });
    }
    const promoting = await record.app.markQueueItemPromoting(
      payload.queueItemId,
      reservationId,
      traceOptions,
    );
    if (promoting.kind !== "granted") {
      throw reservationRejectionError(payload.queueItemId, promoting);
    }
    if (queueItem.kind === "compact") {
      // 队列项里冻结的模型选择（含绑定默认）必须在真正开跑时原样传下去；
      // 「是否仅本轮」由 startManualCompact 内部比对当前绑定默认推导。
      // 摘要指令随入队正文冻结（忙时 compact() 已拼好 canonical 文本），提升时原样带回；
      // legacy 旧项正文无参，回落 bare "/compact"（queueItem.text 为空时）。
      const queuedCompactCommand = queueItem.text.trim() || "/compact";
      await startManualCompact(
        host,
        record,
        queueItem.sourceCommandId,
        foregroundPromotionLeaseId,
        inputIntentMetadataFromQueueItem(queueItem, queuedCompactCommand),
        queuedCompactCommand,
      );
      leaseReleaseOwnedByBackground = true;
    } else if (queueItem.kind === "sendGoalCommand") {
      const intent = inputIntentMetadataFromQueueItem(queueItem, objective ?? queueItem.text);
      const planBlocked =
        intent.planEnabled ??
        record.app.runtime?.getPlanEnabled?.() ??
        record.app.getMode?.() === "plan";
      const readOnlyBlocked =
        intent.readOnlyEnabled ??
        record.app.runtime?.getReadOnlyEnabled?.() ??
        record.app.getMode?.() === "readonly";
      const goalContinuationWillStart = !planBlocked && !readOnlyBlocked;
      // 队列消费显式标 queue：档位以执行当时会话档位为准，不把入队时冻结的档位落进会话
      // （docs/specs/agent-mode-axis.md「档位有两份，消费时机决定谁说了算」）。
      await applyGoalCommand(host, record, {
        delivery: "queue",
        displayText: queueItem.text,
        foregroundPromotionLeaseId,
        inputId: queueItem.sourceCommandId,
        intent,
        objective: objective!,
      });
      leaseReleaseOwnedByBackground = goalContinuationWillStart;
    } else {
      const intent = inputIntentMetadataFromQueueItem(queueItem, queueItem.text);
      const started = await startPromptTurn(host, record, {
        content: queueItem.text,
        inputId: queueItem.sourceCommandId,
        // 手动提升若实际抢占旧执行，同样是 human steer；自动 drain 不产生此标记。
        ...(preempted && !attachments?.length ? { inputPresentation: "user_steer" as const } : {}),
        intent,
        // 「仅本轮」声明从冻结的 queue item 原样带回（与 compact 提升分支同形状）。
        // 只放进 intent 不够：startPromptTurn 的模型闸门与 Core admission 读的是
        // 这个顶层参数，缺它会让提升后的 turn 按会话模型跑并写回会话。
        ...(intent.modelExecution?.selectionScope === "execution"
          ? { modelExecution: { selectionScope: "execution" as const } }
          : {}),
        requireIdle: true,
        toolDisallowlist: queueItem.toolDisallowlist,
        ...(attachments ? { attachments } : {}),
      });
      // 旧 fake app/兼容命令可能不返回 admission receipt；真实 app 已在 Core admission
      // 处完成 started 校验。只有明确 queued/rejected 才能判定 promotion 未启动。
      if (started.admission.kind === "queued" || started.admission.kind === "rejected") {
        throw new V4QueuePromotionLeaseUnavailableError();
      }
    }
    startAdmitted = true;
    const removed = await record.app.removeQueueItem(payload.queueItemId, {
      reason: "promoted",
      reservationId,
      ...traceOptions,
    });
    if (!removed) throw new V4QueuePromotionCommitError(payload.queueItemId);
    if (queueItem.kind === "compact") {
      // no-op compact 可能在 promoting 项删除前就完成；它的 ready hook 此时看见的
      // 仍是 dispatch=promoting，无法继续消费下一条 typed intent。删除后再过一次 mutation
      // 边界可关闭这个竞态；正常慢 compact 因 active controller 存在不会重复 drain。
      await host.afterLegacyStateMutation?.(record, "queue_compact_promoted");
    }
    return undefined;
  } finally {
    if (foregroundPromotionLeaseAcquired && !leaseReleaseOwnedByBackground) {
      record.app.runtime.releaseForegroundPromotionLease(foregroundPromotionLeaseId);
    }
    // start 一旦 admitted 就不能 release，否则 remove 异常时另一端会重复执行；此时保持
    // promoting 供显式 resync/故障处理。start 前失败则安全回滚到 queued。
    if (queueItemReserved && !startAdmitted) {
      await record.app.releaseQueueItemReservation(
        payload.queueItemId,
        reservationId,
        traceOptions,
      );
    }
  }
}

export const queueHandlers = {
  deleteQueueItem,
  editQueueItem,
  reorderQueueItem,
  setAutoDrain,
  setFollowupMode,
  sendQueuedNow,
};
