import type { WorkspaceId } from "@zcode/contracts";
import { buildExecutionStateEntry, readRuntimeExecutionState } from "../execution-state.js";
import { buildSessionLanguageEntry, readRuntimeSessionLanguage } from "../session-language.js";
import {
  SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION,
  SESSION_ENTRY_USER_INPUT_AUTO_RESOLUTION,
  SessionEventType,
  createMessageId,
  createPartId,
  createSessionEvent,
  traceContextToLogContext,
} from "../deps.js";
import type {
  MessageId,
  ModelSelection,
  PartId,
  SessionEvent,
  SessionId,
  TargetCompletionVerificationPayload,
  TraceContext,
  TurnCompletePayload,
  TurnInputIntentMetadata,
  TurnStartedPayload,
  UserInputAutoResolutionUpdatedPayload,
} from "../deps.js";
import { titleFromInput, slugify, projectIdFromDirectory } from "../helpers/index.js";
import {
  BOUNDED_READ_PAGE_SIZE,
  requireBoundedMessageReader,
} from "../helpers/bounded-message-reads.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { buildPersistedConversationInputIntent } from "./input-intent-persistence.js";
import { recordToolUsageFromEvent } from "./usage-observability.js";
import { persistSessionShellEnvironmentSnapshot } from "./session-shell-environment.js";
import { persistRuntimeModelSelection } from "./turn-model.js";
import {
  persistWorkspaceCheckpointEntry,
  persistWorkspaceFileRewindEntry,
} from "./workspace-checkpoint-persistence.js";

const SESSION_EVENT_APPEND_SUMMARY_FLUSH_COUNT = 100;

/**
 * appendEvent 在 eventStore.append 成功后还可能因 notifyEventSinks 等步骤拒绝，
 * 此时事件已进入权威事件流。把该事实挂到错误上，供终态收口区分“部分提交”和
 * “完全未提交”，避免追加第二个 TurnComplete。
 */
export const SESSION_EVENT_STORED_ERROR = Symbol.for("zcode.sessionEventStoredError");

export function isSessionEventStoredError(error: unknown): boolean {
  return Boolean(
    error &&
    (typeof error === "object" || typeof error === "function") &&
    (error as Record<symbol, unknown>)[SESSION_EVENT_STORED_ERROR] === true,
  );
}

const SUMMARY_SESSION_EVENT_TYPES = new Set<SessionEventType>([
  SessionEventType.ModelStreaming,
  SessionEventType.ModelNetworkStatus,
  SessionEventType.StreamingToolLedgerUpdated,
  SessionEventType.ToolCallProgress,
]);

// 生产环境只记录会改变 Turn/Session 生命周期的低频事件；stream/progress 仍由
// 现有 debug 聚合日志覆盖，避免诊断日志和消息流同频刷盘。
const LIFECYCLE_SESSION_EVENT_TYPES = new Set<SessionEventType>([
  SessionEventType.SessionTitleUpdated,
  SessionEventType.TurnStarted,
  SessionEventType.ModelRequest,
  SessionEventType.ModelComplete,
  SessionEventType.TurnComplete,
  SessionEventType.TurnError,
  SessionEventType.TurnResumed,
]);

interface SessionEventAppendAggregate {
  eventCount: number;
  eventType: SessionEventType;
  firstEventId: string;
  firstSessionEventSequenceNumber: number;
  lastEventId: string;
  lastSessionEventSequenceNumber: number;
  payloadBytes: number;
  payloadKinds: Record<string, number>;
}

const sessionEventAppendAggregates = new WeakMap<
  AgentRuntimeInternal,
  Map<string, SessionEventAppendAggregate>
>();

export function createEvent(
  this: AgentRuntimeInternal,
  type: SessionEventType,
  payload: unknown,
  traceContext: TraceContext,
): SessionEvent {
  return createSessionEvent(type, this.sessionId, payload, {
    turnId: traceContext.turnId,
    traceId: traceContext.traceId,
  });
}

export async function appendEvent(
  this: AgentRuntimeInternal,
  event: SessionEvent,
  traceContext: TraceContext,
): Promise<void> {
  // live sink 以前拿到的是 createSessionEvent 默认的 sequenceNumber=0，
  // 而 replay/read 路径拿到的是 eventStore 补号后的事件，导致同一 session 有两套顺序事实。
  // 这里只发布已落库事件，让 live、replay、snapshot 的 eventSeq 全部来自同一个 event store。
  const shouldLogLifecycle = LIFECYCLE_SESSION_EVENT_TYPES.has(event.type);
  const startedAt = Date.now();
  if (shouldLogLifecycle) {
    this.logger?.info("Session event persistence started", {
      ...traceContextToLogContext(traceContext),
      event: "session.event.persistence.started",
      module: "core.runtime",
      sessionEventType: event.type,
      status: "started",
    });
  }

  let phase = "event_store.append";
  try {
    const storedEvent = await this.eventStore.append(event);
    // eventStore 序号在此刻已被消耗。持久化与用量记账是 best-effort：失败只降级为
    // warn，绝不能中断到 notifyEventSinks 的投递。少了这一步，一次内部写入失败就会
    // 让已分配的序号永远不抵达 live sink，消费端 normalizeRuntimeEventSequence 随即
    // 出现 raw seq 空洞，投影永久冻结在缺口之前（列表上表现为「运行中 + 等待确认」）。
    phase = "session_event.persist_durable";
    try {
      const timelineActivityAt = await persistDurableSessionEvent.call(
        this,
        storedEvent,
        traceContext,
      );
      // 持久化汇已完成分类并成功落库后才回填：live sink 同步内存时间线时间时
      // 只能读该值，分类不通过或写入失败都保持缺席，禁止用事件时间戳冒充。
      if (timelineActivityAt !== undefined) {
        storedEvent.timelineActivityAt = timelineActivityAt;
      }
    } catch (error) {
      this.logger?.warn("Session event durable persistence failed", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session.event.persist_durable.failed",
        module: "core.runtime",
        sessionEventSequenceNumber: storedEvent.sequenceNumber,
        sessionEventType: storedEvent.type,
        status: "failed",
      });
    }
    phase = "session_event.record_usage";
    try {
      await recordToolUsageFromEvent(this, storedEvent, traceContext);
    } catch (error) {
      this.logger?.warn("Session event tool usage recording failed", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session.event.record_usage.failed",
        module: "core.runtime",
        sessionEventSequenceNumber: storedEvent.sequenceNumber,
        sessionEventType: storedEvent.type,
        status: "failed",
      });
    }
    phase = "session_event.notify_sinks";
    await this.notifyEventSinks(storedEvent, traceContext);
    if (shouldLogLifecycle) {
      this.logger?.info("Session event persistence completed", {
        ...traceContextToLogContext(traceContext),
        durationMs: Date.now() - startedAt,
        event: "session.event.persistence.completed",
        module: "core.runtime",
        sessionEventSequenceNumber: storedEvent.sequenceNumber,
        sessionEventType: storedEvent.type,
        status: "completed",
      });
    }
    if (recordSessionEventAppendAggregate.call(this, storedEvent, traceContext)) {
      return;
    }
    flushSessionEventAppendAggregates.call(this, traceContext, "low_frequency_event");
    this.logger?.debug("Session event appended", {
      ...traceContextToLogContext(traceContext),
      event: "event_store.appended",
      module: "core.runtime",
      sessionEventSequenceNumber: storedEvent.sequenceNumber,
      sessionEventType: storedEvent.type,
    });
  } catch (error) {
    if (shouldLogLifecycle) {
      this.logger?.warn("Session event persistence failed", {
        ...traceContextToLogContext(traceContext),
        durationMs: Date.now() - startedAt,
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session.event.persistence.failed",
        module: "core.runtime",
        phase,
        sessionEventType: event.type,
        status: "failed",
      });
    }
    // phase 已越过 event_store.append 说明事件已被权威事件流接受；
    // 终态收口必须把它当作“已提交”，不能再写一个取消/错误终态。
    if (phase !== "event_store.append") {
      try {
        Object.defineProperty(error, SESSION_EVENT_STORED_ERROR, {
          configurable: true,
          value: true,
        });
      } catch {
        // 非对象错误或冻结错误无法标记；调用方仍会回查 eventStore。
      }
    }
    throw error;
  }
}

function recordSessionEventAppendAggregate(
  this: AgentRuntimeInternal,
  event: SessionEvent,
  traceContext: TraceContext,
): boolean {
  if (!SUMMARY_SESSION_EVENT_TYPES.has(event.type)) {
    return false;
  }

  const aggregateKey = `${traceContext.turnId ?? "session"}:${event.type}`;
  const aggregateMap = getSessionEventAppendAggregateMap(this);
  const payloadKind = getPayloadKind(event.payload);
  const existing = aggregateMap.get(aggregateKey);
  if (existing) {
    existing.eventCount += 1;
    existing.lastEventId = String(event.id);
    existing.lastSessionEventSequenceNumber = event.sequenceNumber;
    existing.payloadBytes += measureJsonBytes(event.payload);
    existing.payloadKinds[payloadKind] = (existing.payloadKinds[payloadKind] ?? 0) + 1;
    if (existing.eventCount >= SESSION_EVENT_APPEND_SUMMARY_FLUSH_COUNT) {
      flushSessionEventAppendAggregate.call(
        this,
        aggregateKey,
        existing,
        traceContext,
        "count_threshold",
      );
    }
    return true;
  }

  aggregateMap.set(aggregateKey, {
    eventCount: 1,
    eventType: event.type,
    firstEventId: String(event.id),
    firstSessionEventSequenceNumber: event.sequenceNumber,
    lastEventId: String(event.id),
    lastSessionEventSequenceNumber: event.sequenceNumber,
    payloadBytes: measureJsonBytes(event.payload),
    payloadKinds: { [payloadKind]: 1 },
  });
  return true;
}

function flushSessionEventAppendAggregates(
  this: AgentRuntimeInternal,
  traceContext: TraceContext,
  reason: "count_threshold" | "low_frequency_event",
): void {
  const aggregateMap = sessionEventAppendAggregates.get(this);
  if (!aggregateMap || aggregateMap.size === 0) {
    return;
  }
  for (const [aggregateKey, aggregate] of aggregateMap) {
    flushSessionEventAppendAggregate.call(this, aggregateKey, aggregate, traceContext, reason);
  }
}

function flushSessionEventAppendAggregate(
  this: AgentRuntimeInternal,
  aggregateKey: string,
  aggregate: SessionEventAppendAggregate,
  traceContext: TraceContext,
  reason: "count_threshold" | "low_frequency_event",
): void {
  const aggregateMap = sessionEventAppendAggregates.get(this);
  aggregateMap?.delete(aggregateKey);
  // 日志治理原因：model streaming / progress 类事件与 token 流同频，
  // 逐条写默认日志会把 eventStore 索引复制成巨量 daily log；这里保留 seq 范围和 kind 分布用于定位。
  this.logger?.debug("Session event append summary", {
    ...traceContextToLogContext(traceContext),
    event: "event_store.appended.summary",
    eventCount: aggregate.eventCount,
    firstEventId: aggregate.firstEventId,
    firstSessionEventSequenceNumber: aggregate.firstSessionEventSequenceNumber,
    flushReason: reason,
    lastEventId: aggregate.lastEventId,
    lastSessionEventSequenceNumber: aggregate.lastSessionEventSequenceNumber,
    module: "core.runtime",
    payloadBytes: aggregate.payloadBytes,
    payloadKinds: aggregate.payloadKinds,
    sessionEventType: aggregate.eventType,
  });
}

function getSessionEventAppendAggregateMap(
  runtime: AgentRuntimeInternal,
): Map<string, SessionEventAppendAggregate> {
  let aggregateMap = sessionEventAppendAggregates.get(runtime);
  if (!aggregateMap) {
    aggregateMap = new Map();
    sessionEventAppendAggregates.set(runtime, aggregateMap);
  }
  return aggregateMap;
}

function getPayloadKind(payload: unknown): string {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const kind = (payload as Record<string, unknown>).kind;
    if (typeof kind === "string" && kind.length > 0) {
      return kind;
    }
  }
  return "<missing>";
}

function measureJsonBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");
  } catch {
    return 0;
  }
}

async function persistDurableSessionEvent(
  this: AgentRuntimeInternal,
  event: SessionEvent,
  traceContext: TraceContext,
): Promise<number | undefined> {
  if (!this.sessionStore) return;

  if (event.type === SessionEventType.CheckpointCreated) {
    await persistWorkspaceCheckpointEntry(this, event, traceContext);
    return;
  }

  if (event.type === SessionEventType.RewindTriggered) {
    await persistWorkspaceFileRewindEntry(this, event, traceContext);
    return;
  }

  if (event.type === SessionEventType.UserInputAutoResolutionUpdated) {
    const payload = event.payload as UserInputAutoResolutionUpdatedPayload;
    try {
      await this.sessionStore.saveSessionEntry?.({
        id: `user-input-auto-resolution:${payload.interactionId}`,
        sessionID: event.sessionId,
        type: SESSION_ENTRY_USER_INPUT_AUTO_RESOLUTION,
        time: {
          created: payload.autoResolution.startedAt,
          updated: event.timestamp.getTime(),
        },
        data: {
          interactionId: payload.interactionId,
          toolCallId: payload.toolCallId,
          autoResolution: payload.autoResolution,
          eventId: event.id,
          sequenceNumber: event.sequenceNumber,
          traceId: event.traceId,
          ...(event.turnId ? { turnId: event.turnId } : {}),
        },
      });
    } catch (error) {
      // 原因：自动结束绝对时间若只在内存 eventStore，CLI 重启会错误重开五分钟窗口。
      // session entry 使用 interactionId 稳定覆写最新阶段，恢复时只读取最终状态。
      this.logger?.warn("Failed to persist user input auto-resolution state", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "user_input_auto_resolution.persist_failed",
        interactionId: payload.interactionId,
        module: "core.runtime",
        status: "failed",
      });
    }
    return;
  }

  // ── session_input 账本：queue/steer 生命周期集中记账 ──
  // 在事件汇处理（而非各发射点）：TurnSteerQueued/Discarded 有 5+ 个发射点
  // （steer/编辑重发/单删/清空/resume 清扫），单点接线保证不漏。promotion 在
  // drain 持久化处原子完成（persistUserPrompt sessionInputId 路径），不经此处。
  if (event.type === SessionEventType.TurnSteerQueued) {
    const payload = event.payload as {
      pendingInputId: string;
      input: string;
      commandKind?: string;
      delivery?: "guide" | "queue";
      intent?: TurnInputIntentMetadata;
    };
    const conversationInputIntent = buildPersistedConversationInputIntent(
      payload.input,
      payload.intent,
      "queued",
    );
    try {
      await this.sessionStore.saveSessionInput?.({
        id: payload.pendingInputId,
        sessionID: event.sessionId,
        kind: payload.intent?.kind ?? payload.commandKind ?? "sendText",
        delivery: payload.delivery ?? "queue",
        payload: {
          text: payload.input,
          ...(payload.intent ? { intent: payload.intent } : {}),
          ...(conversationInputIntent ? { conversationInputIntent } : {}),
        },
      });
    } catch (error) {
      this.logger?.warn("Failed to admit session input to ledger", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session_input.admit_failed",
        module: "core.runtime",
        pendingInputId: payload.pendingInputId,
        status: "failed",
      });
    }
    return;
  }
  if (event.type === SessionEventType.TurnSteerDeliveryChanged) {
    const payload = event.payload as {
      admittedDelivery: "queue";
      intent?: TurnInputIntentMetadata;
      pendingInputId: string;
    };
    try {
      await this.sessionStore.updateSessionInputs?.({
        sessionID: event.sessionId,
        updates: [
          {
            delivery: payload.admittedDelivery,
            id: payload.pendingInputId,
            ...(payload.intent ? { intent: payload.intent } : {}),
          },
        ],
      });
    } catch (error) {
      this.logger?.warn("Failed to persist session input delivery fallback", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session_input.delivery_change_failed",
        module: "core.runtime",
        pendingInputId: payload.pendingInputId,
        status: "failed",
      });
    }
    return;
  }
  if (event.type === SessionEventType.TurnSteerDiscarded) {
    const payload = event.payload as {
      pendingInputIds: string[];
      reason?: string;
    };
    // sendQueuedNow 只是在执行权已保留后把项从 queue 投影摘除；此时若把 ledger
    // 标成 cancelled，会制造 remove→后台 user message promotion 之间的崩溃丢失窗口。
    // 保持 admitted，随后由 persistUserPrompt 原子置 promoted；若进程先退出，恢复清扫
    // 会把它明确置 discarded/session_resumed。
    if (payload.reason === "promoted") return;
    // session_resumed=重启不保留队列（裁决，留痕不静默）；其余用户动作归 cancelled。
    const status = payload.reason === "session_resumed" ? "discarded" : "cancelled";
    for (const pendingInputId of payload.pendingInputIds) {
      try {
        await this.sessionStore.settleSessionInput?.({
          id: pendingInputId,
          sessionID: event.sessionId,
          status,
          reason: payload.reason,
        });
      } catch (error) {
        this.logger?.warn("Failed to settle session input in ledger", {
          ...traceContextToLogContext(traceContext),
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "session_input.settle_failed",
          module: "core.runtime",
          pendingInputId,
          status: "failed",
        });
      }
    }
    return;
  }

  if (event.type === SessionEventType.TurnComplete) {
    return persistTimelineActivityForTurnComplete.call(this, event, traceContext);
  }

  if (event.type !== SessionEventType.TargetCompletionVerification) {
    return;
  }

  try {
    const timestamp = event.timestamp.getTime();
    const payload = event.payload as TargetCompletionVerificationPayload;
    const timelinePartId = targetCompletionVerificationTimelinePartId(payload);
    const existingTimeline = await readExistingTimelineTiming.call(this, {
      partID: timelinePartId,
      sessionID: event.sessionId,
    });
    const created = existingTimeline?.messageCreated ?? timestamp;
    const startedAt = existingTimeline?.partStarted ?? timestamp;
    if (this.sessionStore.saveSessionEntry) {
      await this.sessionStore.saveSessionEntry({
        id: String(event.id),
        sessionID: event.sessionId,
        type: SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION,
        time: {
          created: timestamp,
          updated: timestamp,
        },
        // goal verifier 生命周期是恢复 UI 轮次和分割线的业务事实；
        // 只写内存 eventStore 会导致冷启动后 goal iteration/todo 分组丢失。
        data: {
          eventId: event.id,
          payload: event.payload,
          sequenceNumber: event.sequenceNumber,
          traceId: event.traceId,
          ...(event.turnId ? { turnId: event.turnId } : {}),
        },
      });
    }
    await this.persistAssistantTimelinePartForSession({
      sessionId: event.sessionId,
      messageID: targetCompletionVerificationTimelineMessageId(payload),
      partID: timelinePartId,
      parentID: payload.anchorAssistantMessageId,
      created,
      completed: payload.status === "started" ? undefined : timestamp,
      finish: payload.status,
      timeline: {
        timelineType: "goal_verification",
        display: "separator",
        status: payload.status,
        anchorMessageId: payload.anchorAssistantMessageId,
        anchorTurnId: payload.anchorTurnId,
        targetId: payload.targetId,
        verificationId: payload.verificationId,
        goalIteration: payload.goalIteration,
        verification: payload.verification,
        time: {
          start: startedAt,
          end: payload.status === "started" ? undefined : timestamp,
        },
      },
      traceContext,
    });
  } catch (error) {
    this.logger?.warn("Failed to persist target completion verification event", {
      ...traceContextToLogContext(traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "session_entry.target_completion_verification.persist_failed",
      module: "core.runtime",
      sessionEventType: event.type,
      status: "failed",
    });
  }
}

/**
 * 时间线活动时间只认已提交的整轮成功终态。这里按同轮 TurnStarted 关联分类，而不是
 * 把判定复制到每个 TurnComplete 发射点：控制轮、手动压缩、模型-only 内部轮与
 * parent_guide 都不是面向用户的最终回答。Hook 阻断的合成成功也不推进，尽管它
 * 已进入事件流。续跑沿用原 turnId，因此能找到原失败轮的 TurnStarted。
 */
export async function persistTimelineActivityForTurnComplete(
  this: AgentRuntimeInternal,
  event: SessionEvent,
  traceContext: TraceContext,
): Promise<number | undefined> {
  if (
    !this.sessionStore?.setSessionTimelineActivityAt ||
    event.type !== SessionEventType.TurnComplete
  ) {
    return;
  }
  const payload = event.payload as TurnCompletePayload;
  if (payload.resultType !== "success" || payload.terminationReason) return;

  let timelineActivityAt = event.timestamp.getTime();
  try {
    // 时间线活动定位窄查（清单 E2）：只需 TurnStarted 事件找同轮最近一条。
    // 旧实现是「整包读 → reverse → find」，即全序最后一个匹配；用 eventsPage
    // 按 append 序位分页向后扫描可保留等价语义而不整包驻留：扫完全部页、页内与页间
    // 都保留最后一个匹配（命中不提前停，直到确认没有更晚的匹配）。
    // 缺窄查能力按未找到开始轮处理（既有降级：直接 return 不更新活动时间），
    // 不回落全量整包。
    let started: SessionEvent | undefined;
    if (this.eventStore.eventsPage) {
      const pageSize = 64;
      // 页间游标只推进已扫描计数（append 口径），不得用页尾 sequenceNumber：
      // 预分配序号可低于已分配水位甚至重复，seq 不是 append 全序（见
      // InMemorySessionEventStore.eventsPage 契约）。计数游标在本轮扫描内
      // 单调推进、不重不漏；扫描期间新 append 的尾部事件至多多看，
      // seq < 当前事件序号的过滤仍保证不越过目标终态。
      let scannedTurnStartedCount = 0;
      for (;;) {
        const page = await this.eventStore.eventsPage({
          sessionID: this.sessionId,
          afterAppendedCount: scannedTurnStartedCount,
          types: [SessionEventType.TurnStarted],
          limit: pageSize,
        });
        if (page.length === 0) break;
        scannedTurnStartedCount += page.length;
        for (const candidate of page) {
          if (
            candidate.sequenceNumber < event.sequenceNumber &&
            ((event.turnId && candidate.turnId === event.turnId) ||
              (payload.inputId !== undefined &&
                (candidate.payload as TurnStartedPayload).inputId === payload.inputId))
          ) {
            // 向后扫描中不断覆盖：最终留下的就是全序最后一个匹配，与旧 reverse().find 等价。
            started = candidate;
          }
        }
        if (page.length < pageSize) break;
      }
    }
    const startedPayload = started?.payload as TurnStartedPayload | undefined;
    const hasProductBoundary =
      startedPayload?.messageId !== undefined &&
      payload.historyRoundCount !== undefined &&
      payload.historyRoundCount > 0;
    if (
      !startedPayload ||
      startedPayload.executionKind === "controlOnly" ||
      startedPayload.inputVisibility === "model-only" ||
      startedPayload.targetId !== undefined ||
      startedPayload.inputSource === "goal-continuation" ||
      startedPayload.inputSource === "subagent_message" ||
      !hasProductBoundary
    ) {
      return;
    }

    const boundary = await latestCompletedAssistantForTurn(this, startedPayload);
    if (!boundary) return;
    timelineActivityAt = boundary.time.completed ?? timelineActivityAt;
  } catch (error) {
    this.logger?.warn("Failed to resolve timeline activity for turn completion", {
      ...traceContextToLogContext(traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "session.timeline_activity.resolve_failed",
      module: "core.runtime",
      sessionEventSequenceNumber: event.sequenceNumber,
      sessionEventType: event.type,
      status: "failed",
    });
    return;
  }

  try {
    await this.sessionStore.setSessionTimelineActivityAt({
      sessionID: this.sessionId,
      timelineActivityAt,
    });
    // 只有落库成功才把已确认值交给 live sink（appendEvent 回填信封）；
    // 写入失败时保持缺席，内存记录不得领先持久事实。
    return timelineActivityAt;
  } catch (error) {
    this.logger?.warn("Failed to persist timeline activity for turn completion", {
      ...traceContextToLogContext(traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "session.timeline_activity.persist_failed",
      module: "core.runtime",
      sessionEventSequenceNumber: event.sequenceNumber,
      sessionEventType: event.type,
      status: "failed",
    });
  }
}

async function latestCompletedAssistantForTurn(
  runtime: AgentRuntimeInternal,
  startedPayload: TurnStartedPayload,
) {
  // 超大会话治理（清单 #17）：只读 startedPayload.messageId 之后的消息尾段，
  // 自尾向前分块找首个已完成 assistant，与旧整包 findLastIndex+slice 逐项等价。
  // 子代理/后台内部回合的来源不能冒充主对话最终交付；普通主回复没有该来源约束。
  if (runtime.config.taskType === "subagent_child") return undefined;
  const reader = requireBoundedMessageReader(
    runtime.sessionStore,
    runtime.sessionId,
    "Timeline activity",
  );
  const orderedIds = (await reader.orderedMessageIds({
    sessionID: runtime.sessionId,
  })) as MessageId[];
  const startIndex = orderedIds.lastIndexOf(String(startedPayload.messageId) as MessageId);
  if (startIndex < 0) return undefined;
  for (let end = orderedIds.length; end > startIndex + 1; end -= BOUNDED_READ_PAGE_SIZE) {
    const start = Math.max(startIndex + 1, end - BOUNDED_READ_PAGE_SIZE);
    const slice = orderedIds.slice(start, end);
    const page = await reader.messagesPage({
      sessionID: runtime.sessionId,
      messageIds: slice,
      limit: slice.length,
    });
    for (let index = page.length - 1; index >= 0; index -= 1) {
      const message = page[index]!;
      if (message.info.role !== "assistant" || message.info.error) continue;
      if (message.info.time.completed === undefined) continue;
      return message.info;
    }
    if (page.length < slice.length) break;
  }
  return undefined;
}

function targetCompletionVerificationTimelineMessageId(
  payload: TargetCompletionVerificationPayload,
): MessageId {
  return createMessageId(`goal_verify_${targetCompletionVerificationTimelineKey(payload)}`);
}

function targetCompletionVerificationTimelinePartId(
  payload: TargetCompletionVerificationPayload,
): PartId {
  return createPartId(`goal_verify_${targetCompletionVerificationTimelineKey(payload)}_timeline`);
}

function targetCompletionVerificationTimelineKey(
  payload: TargetCompletionVerificationPayload,
): string {
  return payload.goalIteration !== undefined
    ? `${payload.targetId}_${payload.goalIteration}`
    : payload.verificationId;
}

async function readExistingTimelineTiming(
  this: AgentRuntimeInternal,
  input: { partID: PartId; sessionID: SessionId },
): Promise<{ messageCreated?: number; partStarted?: number } | undefined> {
  if (!this.sessionStore?.messagesPage || !this.sessionStore.orderedMessageIds) {
    return undefined;
  }
  const reader = requireBoundedMessageReader(this.sessionStore, input.sessionID, "Timeline timing");
  const orderedIds = (await reader.orderedMessageIds({
    sessionID: input.sessionID,
  })) as MessageId[];
  // 超大会话治理（清单 #17）：按 partId 自尾向前分块定位 timeline part，
  // 与旧整包正序首命中逐项等价（同一 partId 只落一只消息）。
  for (let end = orderedIds.length; end > 0; end -= BOUNDED_READ_PAGE_SIZE) {
    const start = Math.max(0, end - BOUNDED_READ_PAGE_SIZE);
    const slice = orderedIds.slice(start, end);
    const page = await reader.messagesPage({
      sessionID: input.sessionID,
      messageIds: slice,
      limit: slice.length,
    });
    for (let index = page.length - 1; index >= 0; index -= 1) {
      const message = page[index]!;
      const part = message.parts.find((candidate) => candidate.id === input.partID);
      if (part?.type !== "timeline") continue;
      return {
        messageCreated: message.info.time.created,
        partStarted: part.time?.start,
      };
    }
    if (page.length < slice.length) break;
  }
  return undefined;
}

export async function notifyEventSinks(
  this: AgentRuntimeInternal,
  event: SessionEvent,
  traceContext: TraceContext,
): Promise<void> {
  for (const sink of this.eventSinks) {
    try {
      await sink.onSessionEvent(event);
    } catch (error) {
      // 单个 sink 失败不能拖垮其他 sink，但也不能只留一句 warn：eventStore 的序号
      // 已经消耗掉，这条事件对没接到它的 sink 而言是永久缺失。字段与 gateway 侧的
      // fault.projection.undelivered 对齐，让两侧能互相印证是哪一条、丢了多少。
      this.logger?.warn("Session event sink failed", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session_event_sink.failed",
        module: "core.runtime",
        sessionEventId: String(event.id),
        sessionEventSequenceNumber: event.sequenceNumber,
        sessionEventType: event.type,
        status: "failed",
        undelivered: true,
      });
    }
  }
}

/**
 * 会话是否已进入持久化 store（首条输入 / 外部活动 / 直接启动的启动轮 / 冷恢复任一路径落过行）。
 * 协议层的 session record 以它为 draft 判定的事实源（bootstrap `onSessionEvent` 每条事件对齐一次），
 * 不再靠各命令 handler 各自翻 `record.persistence`。
 */
export function isSessionPersisted(this: AgentRuntimeInternal): boolean {
  return this.sessionPersisted;
}

export async function ensureSessionPersisted(
  this: AgentRuntimeInternal,
  input: string,
  traceContext: TraceContext,
  options?: { readonly initialModelSelection?: ModelSelection | null },
): Promise<void> {
  if (!this.sessionStore || this.sessionPersisted) return;

  const startedAt = Date.now();
  let phase = "session_store.create";
  this.logger?.info("Session persistence started", {
    ...traceContextToLogContext(traceContext),
    event: "session.persistence.started",
    module: "core.runtime",
    sessionId: this.sessionId,
    status: "started",
  });

  try {
    const directory = this.workingDirectory;
    // bootstrap 会用 path.resolve 规范化执行 cwd；过去又把同一个值写入
    // session.path/directory，导致本地 workspacePath 的末尾 `/` 丢失。冷恢复随后按精确
    // workspaceKey 查 provider registry 时就会落到另一个身份。持久化必须保留协议入口路径。
    const persistedWorkspacePath = this.config.workspacePath ?? directory;
    const title = titleFromInput(input);
    const workspaceIdentity = this.config.memory?.workspaceIdentity?.trim();
    const createInput = {
      id: this.sessionId,
      projectID: projectIdFromDirectory(directory),
      // Memory workspaceIdentity 是上游提供的不透明隔离键。这里只做类型品牌化，
      // 不能调用会改写字符串的 ID 生成器，否则恢复后的 Memory root 会发生漂移。
      workspaceID: this.config.workspaceIdentity ?? (workspaceIdentity as WorkspaceId | undefined),
      parentID: this.config.parentSessionId,
      traceID: traceContext.traceId,
      taskType: this.config.taskType,
      slug: slugify(this.sessionId),
      directory: persistedWorkspacePath,
      path: persistedWorkspacePath,
      title,
      titleSource: "first_input" as const,
      version: this.appVersion,
      permission: {
        mode: this.config.mode ?? "yolo",
      },
    };
    // subagent child 必须与身份绑定同事务落库。裸 createSession 之后补写身份行会留下
    // “有 child 无身份”的窗口：那个 Agent 从此永远无法被 SendMessage 找到，且无迹可查。
    // 宿主未实现原子入口时退回普通创建，不静默声称身份已持久化。
    if (
      this.config.taskType === "subagent_child" &&
      this.config.subagentAgentId &&
      this.sessionStore.createSubagentChildSession
    ) {
      phase = "session_store.create_subagent_child";
      // 原子初始化已在 runner 首次执行前落库 child+身份+Claim；这里幂等复用同一映射，
      // 不得覆盖或重建，避免与首次 Claim 竞争形成双写。原因见 P0 修复需求。
      const existing = await this.sessionStore.getSession(this.sessionId).catch(() => null);
      if (!existing) {
        await this.sessionStore.createSubagentChildSession(createInput, {
          agentId: this.config.subagentAgentId,
          childSessionId: String(this.sessionId),
          agentType: this.config.subagentIdentity?.agentType ?? "",
          profile: this.config.subagentIdentity?.profile ?? {},
          workspaceIdentity: createInput.workspaceID
            ? String(createInput.workspaceID)
            : (workspaceIdentity ?? undefined),
          workspaceRoot: persistedWorkspacePath,
          contextResetGeneration: 0,
        });
      }
      // 父消息尚在本 turn 尚未提交时，child 检查点只能锚定到之前已持久化的父输入。
      // 检查点不由这里登记：child 首次落库时尚未持久化任何消息，无法形成边界快照。
      // 实际登记/Fork 时回填统一由 SessionStore 的 checkpoint resolver 负责。
    } else {
      await this.sessionStore.createSession(createInput);
    }
    // 初始模型过去只写进首条 user message，没有写稳定的 session selection。
    // 冷恢复从末尾 assistant 反推时只能得到 provider/model，必选 reasoning 会丢失，
    // Subagent 因此在 hydration 前就无法重新创建 Model。会话创建时同步固定完整选型，
    // 后续显式切模仍复用同一个稳定 entry 覆盖。
    // 调用方可显式覆盖这次初始化：undefined 保持 runtime 当前选择（既有语义），
    // null 表示本次执行模型只是 execution-only、不建立永久选择。
    phase = "session_model_selection";
    const initialSelection =
      options?.initialModelSelection === undefined
        ? this.getSessionModelSelection()
        : options.initialModelSelection;
    if (initialSelection) await persistRuntimeModelSelection(this, initialSelection);
    phase = "session_shell_snapshot";
    await persistSessionShellEnvironmentSnapshot(this, traceContext);
    phase = "session_execution_state";
    await this.sessionStore.saveSessionEntry?.(
      buildExecutionStateEntry(this.sessionId, readRuntimeExecutionState(this)),
    );
    // 会话语言与 execution_state 同一时机补写：draft 期没有可挂靠的 session 行，
    // 会话落库后才写，否则外键失败。
    phase = "session_language";
    const sessionLanguage = readRuntimeSessionLanguage(this);
    if (sessionLanguage) {
      await this.sessionStore.saveSessionEntry?.(
        buildSessionLanguageEntry(this.sessionId, sessionLanguage),
      );
    }
    this.sessionPersisted = true;
    this.logger?.debug("Session persisted", {
      ...traceContextToLogContext(traceContext),
      event: "session.persisted",
      module: "core.runtime",
      status: "completed",
    });
    // 之前只把 first_input title 写进 sessionStore 但不 appendEvent，
    // 导致下游 (z-code services 层的 task index sqlite syncer) 等不到 session.titleUpdated，
    // 侧边栏一直显示 "New session" 直到后台 LLM 生成 title。这里补一条 source="first_input"
    // 事件，让 desktop/web/mobile 三端的 syncer 走同一条收敛路径。
    phase = "session_title_event";
    await this.appendEvent(
      this.createEvent(
        SessionEventType.SessionTitleUpdated,
        {
          previousTitle: "",
          source: "first_input",
          title,
        },
        traceContext,
      ),
      traceContext,
    );
    this.logger?.info("Session persistence completed", {
      ...traceContextToLogContext(traceContext),
      durationMs: Date.now() - startedAt,
      event: "session.persistence.completed",
      module: "core.runtime",
      sessionId: this.sessionId,
      status: "completed",
    });
  } catch (error) {
    this.logger?.warn("Session persistence failed", {
      ...traceContextToLogContext(traceContext),
      durationMs: Date.now() - startedAt,
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "session.persistence.failed",
      module: "core.runtime",
      phase,
      sessionId: this.sessionId,
      status: "failed",
    });
    throw error;
  }
}
