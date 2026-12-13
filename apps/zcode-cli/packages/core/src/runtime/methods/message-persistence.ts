import type { RuntimeInputPresentation } from "@zcode/contracts";
import { createModelId, createModelProviderId } from "@zcode/contracts";
import { SessionEventType, createPartId, traceContextToLogContext } from "../deps.js";
import type {
  EnvInfo,
  MessageId,
  MessagePart,
  MessageVisibility,
  Model,
  SessionId,
  SessionProjection,
  SessionStorePort,
  TraceContext,
  SyntheticUserMessageSource,
  TurnInputIntentMetadata,
  TurnExecutionKind,
} from "../deps.js";
import { emptyTokenUsageInfo, toTokenUsageInfo } from "../helpers/index.js";
import type { ResolvedTurnAttachment } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  buildSyntheticUserNoticeMessageMetadata,
  buildSyntheticUserNoticePartMetadata,
  buildSyntheticUserNoticeSemantics,
} from "./synthetic-notice-metadata.js";
import { buildPersistedConversationInputIntent } from "./input-intent-persistence.js";
import { buildProjectionAnchor, mapSyntheticSourceToAnchorOrigin } from "./projection-anchor.js";

export interface PersistUserPromptOutcome {
  /**
   * 升格事务跳过挂载的共享上下文 contextId（见 promoteSessionInput）。非原子
   * 持久化路径没有事务结果，不带该字段。补投调用方据此补写仅模型可见的降级说明。
   */
  skippedSharedContextIds?: string[];
}

export async function persistUserPrompt(
  this: AgentRuntimeInternal,
  messageID: MessageId,
  input: string,
  attachments: ResolvedTurnAttachment[] | undefined,
  traceContext: TraceContext,
  options?: {
    /**
     * drain 注入的输入把投递语义落到持久事实（metadata.turnSteerDelivery），
     * 冷恢复据此还原「queue=独立轮 / guide=内联当前轮」的切分，与 live 结构一致。
     */
    steerDelivery?: "guide" | "queue";
    inputPresentation?: RuntimeInputPresentation;
    /**
     * （promotion 原子性）：给定账本 id 且 store 支持时，账本置 promoted
     * 与 message/parts 持久化走同一事务——杜绝「queue 已消费但 transcript 无
     * user message」的孤儿窗口（旧 drain 跨 store 无事务）。
     */
    sessionInputId?: string;
    /** V4 command 幂等锚点；必须来自 CLI admission，不能在 drain 时换新 id。 */
    sourceCommandId?: string;
    clientId?: string;
    intent?: TurnInputIntentMetadata;
    /** 冷恢复所需的执行语义；不能只存在于 live TurnStarted。 */
    executionKind?: TurnExecutionKind;
    /** 引擎附加文本的起点；同样为冷恢复而存。 */
    epilogueStart?: number;
    /**
     * 消息创建时间；缺省为当前时刻。补投（冷恢复/回合逃逸升格）必须传入账本
     * time.created，气泡与模型历史才会落回原发送位置而不是「刚刚」。
     */
    createdAt?: number;
  },
): Promise<PersistUserPromptOutcome> {
  this.latestConversationMessageId = messageID;
  if (!this.sessionStore) return {};

  const created = options?.createdAt ?? Date.now();
  const tools = Object.fromEntries(this.getTools().map((tool) => [tool.name, true]));
  const conversationInputIntent = buildPersistedConversationInputIntent(
    input,
    options?.intent,
    "drained",
  );
  const message: Parameters<SessionStorePort["saveMessage"]>[0] = {
    id: messageID,
    sessionID: this.sessionId,
    role: "user",
    time: {
      created,
    },
    agent: this.config.agentName ?? "zcode-agent",
    modelSelection: this.getSessionModelSelection(),
    contextSnapshot: buildPersistedContextSnapshot(this.config.envInfo),
    semantics: {
      origin: "real_user",
      kind: "user_prompt",
      uiVisibility: "visible",
      providerVisibility: "visible",
      transcriptVisibility: "visible",
    },
    anchor: buildProjectionAnchor(
      traceContext,
      "realUser",
      options?.intent?.sourceCommandId ?? options?.sourceCommandId,
    ),
    system: this.config.systemPrompt,
    tools,
    ...(options?.inputPresentation ||
    options?.steerDelivery ||
    options?.clientId ||
    options?.intent ||
    options?.executionKind ||
    options?.epilogueStart !== undefined
      ? {
          metadata: {
            ...(options?.steerDelivery ? { turnSteerDelivery: options.steerDelivery } : {}),
            ...(options?.inputPresentation ? { inputPresentation: options.inputPresentation } : {}),
            ...(options?.intent ? { inputIntent: options.intent } : {}),
            ...(conversationInputIntent ? { conversationInputIntent } : {}),
            ...((options?.intent?.clientId ?? options?.clientId)
              ? { inputClientId: options?.intent?.clientId ?? options?.clientId }
              : {}),
            ...(options?.executionKind ? { executionKind: options.executionKind } : {}),
            ...(options?.epilogueStart === undefined
              ? {}
              : { epilogueStart: options.epilogueStart }),
          },
        }
      : {}),
  };
  const parts: MessagePart[] = [
    {
      id: createPartId(),
      sessionID: this.sessionId,
      messageID,
      type: "text",
      text: input,
      time: {
        start: created,
        end: created,
      },
    },
    ...(attachments ?? []).map(
      (attachment): MessagePart => ({
        id: createPartId(),
        sessionID: this.sessionId,
        messageID,
        type: "file",
        mime: attachment.mime,
        filename: attachment.filename,
        url: attachment.url,
        source: attachment.source,
        metadata: attachment.metadata,
      }),
    ),
  ];

  if (options?.sessionInputId && this.sessionStore.promoteSessionInput) {
    const outcome = await this.sessionStore.promoteSessionInput({
      id: options.sessionInputId,
      sessionID: this.sessionId,
      message,
      parts,
      timelineActivityAt: options.intent?.admittedAt,
    });
    this.logger?.debug("Session input promoted", {
      ...traceContextToLogContext(traceContext),
      event: "session_input.promoted",
      messageId: messageID,
      module: "core.runtime",
      sessionInputId: options.sessionInputId,
      status: "completed",
    });
    const sourceCommandId =
      options.intent?.sourceCommandId ?? options.sourceCommandId ?? options.sessionInputId;
    // promotion 事务提交后再发事件：gateway 只能在此边界解除 live-input pin。
    // 若在 queue remove/TurnStarted 就解除，LRU churn 会在 transcript 尚未落盘时把
    // commands/query 退化成 unknown，重复执行同一输入。
    await this.appendEvent(
      this.createEvent(
        SessionEventType.SessionInputPromoted,
        {
          pendingInputId: options.sessionInputId,
          sourceCommandId,
          messageId: messageID,
          // 与 promotion 事务写入的 timelineActivityAt 同源（intent 的 admittedAt）：
          // bootstrap 内存同步取事件载荷原值，避免用处理时刻冒充确认时刻。
          ...(options.intent?.admittedAt !== undefined
            ? { timelineActivityAt: options.intent.admittedAt }
            : {}),
        },
        traceContext,
      ),
      traceContext,
    );
    return outcome;
  }

  await this.persistMessage(message, traceContext);
  for (const part of parts) {
    await this.persistPart(part, traceContext);
  }
  return {};
}

export async function persistSyntheticUserNotice(
  this: AgentRuntimeInternal,
  messageID: MessageId,
  text: string,
  traceContext: TraceContext,
): Promise<void> {
  await this.persistSyntheticUserNoticeForSession({
    messageID,
    sessionId: this.sessionId,
    source: "rewind",
    text,
    traceContext,
  });
}

export async function persistSyntheticUserNoticeForSession(
  this: AgentRuntimeInternal,
  options: {
    messageID: MessageId;
    sessionId: SessionId;
    source: SyntheticUserMessageSource;
    text: string;
    traceContext: TraceContext;
    /** 额外结构化 metadata，会与 `{ source }` 合并写到 part.metadata 上，供 UI 识别消息类型。 */
    metadata?: Record<string, unknown>;
    visibility?: MessageVisibility;
  },
): Promise<void> {
  if (options.sessionId === this.sessionId) {
    this.latestConversationMessageId = options.messageID;
  }
  if (!this.sessionStore) return;

  const created = Date.now();
  const visibility = options.visibility ?? "model-only";
  const messageMetadata = buildSyntheticUserNoticeMessageMetadata(
    options.source,
    visibility,
    options.metadata,
  );
  const partMetadata = buildSyntheticUserNoticePartMetadata(
    options.source,
    visibility,
    options.metadata,
  );
  await this.persistMessage(
    {
      id: options.messageID,
      sessionID: options.sessionId,
      role: "user",
      time: {
        created,
      },
      agent: this.config.agentName ?? "zcode-agent",
      metadata: messageMetadata,
      modelSelection: this.getSessionModelSelection(),
      semantics: buildSyntheticUserNoticeSemantics(options.source, visibility),
      anchor: buildProjectionAnchor(
        options.traceContext,
        mapSyntheticSourceToAnchorOrigin(options.source),
      ),
      source: options.source,
      system: this.config.systemPrompt,
      synthetic: true,
      tools: Object.fromEntries(this.getTools().map((tool) => [tool.name, true])),
      visibility,
    },
    options.traceContext,
  );
  await this.persistPart(
    {
      id: createPartId(),
      sessionID: options.sessionId,
      messageID: options.messageID,
      type: "text",
      text: options.text,
      synthetic: true,
      time: {
        start: created,
        end: created,
      },
      metadata: partMetadata,
    },
    options.traceContext,
  );
}

export async function persistAssistantMessage(
  this: AgentRuntimeInternal,
  messageID: MessageId,
  parentID: MessageId,
  created: number,
  update:
    | {
        completed?: number;
        error?: { name: string; data?: Record<string, unknown> };
        finish?: string;
        tokens?: ReturnType<typeof toTokenUsageInfo>;
      }
    | undefined,
  traceContext: TraceContext,
  model?: Model,
): Promise<void> {
  this.latestConversationMessageId = messageID;
  this.latestAssistantMessageId = messageID;
  if (traceContext.turnId) {
    this.latestAssistantTurnId = traceContext.turnId;
  }
  if (!this.sessionStore) return;
  const selection = this.getSessionModelSelection();
  const providerId =
    model?.providerId ?? (selection && createModelProviderId(selection.providerId));
  const modelId = model?.modelId ?? (selection && createModelId(selection.modelId));

  await this.persistMessage(
    {
      id: messageID,
      sessionID: this.sessionId,
      role: "assistant",
      time: {
        created,
        completed: update?.completed,
      },
      error: update?.error,
      parentID,
      // 默认模型可能在请求进行中切换；模型请求路径必须显式传入生成这条
      // 消息的模型。默认值只保留给不经过模型结果的既有 synthetic/fallback 路径。
      modelId,
      providerId,
      mode: this.config.mode ?? "yolo",
      planEnabled: this.getPlanEnabled(),
      agent: this.config.agentName ?? "zcode-agent",
      path: {
        cwd: this.workingDirectory,
        // cwd 可随 Bash cd 变化，root 必须保留会话初始工作区身份。
        root: this.workspaceRoot,
      },
      cost: 0,
      tokens: update?.tokens ?? emptyTokenUsageInfo(),
      finish: update?.finish,
      semantics: {
        origin: "agent_runtime",
        kind: "assistant_response",
        uiVisibility: "visible",
        providerVisibility: "visible",
        transcriptVisibility: "visible",
      },
      anchor: buildProjectionAnchor(traceContext),
    },
    traceContext,
  );
}

export async function persistMessage(
  this: AgentRuntimeInternal,
  input: Parameters<SessionStorePort["saveMessage"]>[0],
  traceContext: TraceContext,
  copyFrom?: Parameters<SessionStorePort["saveMessage"]>[1],
): Promise<void> {
  if (!this.sessionStore) return;
  if (this.config.taskType === "subagent_child" && this.config.subagentExecutionFence) {
    // child Runtime 丢失执行权后仍可能有滞后回调；写入前校验 fencing，避免覆盖新 owner 的内容。
    const valid = await this.sessionStore.renewSubagentExecutionClaim?.({
      childSessionId: String(this.sessionId),
      ownerRuntimeId: this.config.subagentExecutionFence.ownerRuntimeId,
      fencingEpoch: this.config.subagentExecutionFence.fencingEpoch,
      expiresAt: Date.now() + 120_000,
    });
    if (valid !== true) throw new Error("Subagent execution fencing rejected stale writer");
  }
  await this.sessionStore.saveMessage(input, copyFrom);
  this.logger?.debug("Session message persisted", {
    ...traceContextToLogContext(traceContext),
    event: "session.message.persisted",
    messageId: input.id,
    module: "core.runtime",
    role: input.role,
    status: "completed",
  });
}

export async function persistPart(
  this: AgentRuntimeInternal,
  input: MessagePart,
  traceContext: TraceContext,
  copyFrom?: Parameters<SessionStorePort["savePart"]>[1],
): Promise<void> {
  if (!this.sessionStore) return;
  if (this.config.taskType === "subagent_child" && this.config.subagentExecutionFence) {
    const valid = await this.sessionStore.renewSubagentExecutionClaim?.({
      childSessionId: String(this.sessionId),
      ownerRuntimeId: this.config.subagentExecutionFence.ownerRuntimeId,
      fencingEpoch: this.config.subagentExecutionFence.fencingEpoch,
      expiresAt: Date.now() + 120_000,
    });
    if (valid !== true) throw new Error("Subagent execution fencing rejected stale writer");
  }
  await this.sessionStore.savePart(input, copyFrom);
  this.logger?.debug("Session part persisted", {
    ...traceContextToLogContext(traceContext),
    event: "session.part.persisted",
    messageId: input.messageID,
    module: "core.runtime",
    partId: input.id,
    partType: input.type,
    status: "completed",
  });
}

function buildPersistedContextSnapshot(envInfo: EnvInfo | undefined):
  | {
      envInfo: EnvInfo;
    }
  | undefined {
  if (!envInfo) {
    return undefined;
  }

  return { envInfo: { ...envInfo } };
}

/**
 * 增量投影（入口清单 #17）：缓存「已折叠投影 + 已折叠序号 + 已消费追加序位」，
 * 每轮只按追加位置分页折叠尾部新事件，不再每轮至少两次全量折叠。
 * 等价口径：`EventReducer.apply` 是纯函数（只读 payload、不回写），逐个增量
 * `apply` 与 `reduce(getEvents())` 全量折叠结果一致。安全边界：
 * - 尾部消费按 eventsPage 无筛选切片分页（追加序位），不用 getEventsAfter 的
 *   seq 过滤取尾：append 允许预分配低序/重复序号（seq 不是 append 全序），
 *   seq 过滤会把这类后追加事件永久漏在增量之外；位置分页不漏任何追加事件；
 * - 游标钳点（appendPositionFacts）：瞬态淘汰会缩短内存 append 数组，而 appendedCount
 *   按淘汰前总数计数。游标越界后 eventsPage 返回空页，空页会被当作「无新事件」
 *   而信任陈旧缓存——淘汰后追加的事件（含 TurnSteerQueued 排队项）全部丢失，
 *   且失败的 reserve 不产生新事件，陈旧永不收敛（队列「立即」发送误报
 *   already reserved 的根因，见 docs/specs/queue-item-command-admission.md）。
 *   累计淘汰数增长或驻留数低于游标（等长替换时驻留数会恢复游标值，只有累计
 *   淘汰数能证明淘汰发生过）任一命中即丢弃缓存整段重折叠；store 缺该能力时
 *   维持现状（不淘汰的 store 游标不会越界）；
 * - raw seq 只作连续性校验（cachedSeq+1 起逐个命中）：出现缺口（淘汰与未消费
 *   事件交错、或 append 预分配的乱序 seq）即整段回退全量重折叠并刷新缓存；
 *   store 缺 eventsPage 能力时同样回退全量；
 * - 已折叠的 `StreamingToolLedgerUpdated` 台账事实随缓存保留——源事件被
 *   淘汰不回退投影（该类型无终态清理，与全量折叠在「事件仍在 store」时的
 *   结果一致；淘汰后全量折叠会丢台账，增量缓存不丢，这是刻意保留的正确
 *   语义，见 session-event-retention.ts 注释）。
 * 首帧（无缓存）与旧 `reduce([])` 的 `id: "unknown"` 语义保持一致。
 */
export async function rebuildProjection(this: AgentRuntimeInternal): Promise<SessionProjection> {
  let cached = this.cachedProjection;
  // 钳点读取的位置事实同时作为增量路径写回缓存的水位：折叠期间若再发生淘汰，
  // seq 连续性校验会拦截并回退全量（届时刷新这份事实），因此沿用读取值是安全的。
  let facts: { residentCount: number; evictedTotal: number } | undefined;
  if (cached && this.eventStore.appendPositionFacts) {
    // 游标钳点：淘汰缩短数组后 appendedCount 越界，eventsPage 空页不再是
    // 「无新事件」的证据；等长替换（淘汰数 == 追加数）时驻留数恢复游标值，
    // 仅凭驻留数识别不了淘汰——累计淘汰数增长即证明前缀已移位。两条任一
    // 命中都必须整段重折叠，否则排队项等尾部事件永久丢失（队列「立即」发送
    // 误报 already reserved 的根因，见 docs/specs/queue-item-command-admission.md）。
    facts = await this.eventStore.appendPositionFacts({ sessionID: this.sessionId });
    if (
      facts.evictedTotal > (cached.evictedTotal ?? 0) ||
      facts.residentCount < cached.appendedCount
    ) {
      cached = undefined;
    }
  }
  if (cached) {
    if (this.eventStore.eventsPage) {
      const PAGE_SIZE = 256;
      let appendedCount = cached.appendedCount;
      let expected = cached.foldedSequenceNumber + 1;
      let projection = cached.projection;
      let continuous = true;
      for (;;) {
        const page = await this.eventStore.eventsPage({
          sessionID: this.sessionId,
          afterAppendedCount: appendedCount,
          limit: PAGE_SIZE,
        });
        if (page.length === 0) break;
        appendedCount += page.length;
        for (const event of page) {
          if (event.sequenceNumber !== expected) {
            continuous = false;
            break;
          }
          expected += 1;
          projection = this.eventReducer.apply(projection, event);
        }
        if (!continuous || page.length < PAGE_SIZE) break;
      }
      if (continuous) {
        this.cachedProjection = {
          projection,
          foldedSequenceNumber: expected - 1,
          appendedCount,
          ...(facts ? { evictedTotal: facts.evictedTotal } : {}),
        };
        return projection;
      }
    }
    // 序号缺口（淘汰或并发 append 交错）或 store 缺分页能力：丢弃缓存整段重折叠。
    this.cachedProjection = undefined;
  }

  const events = await this.eventStore.getEvents(this.sessionId);
  const projection = this.eventReducer.reduce(events);
  const last = events.at(-1);
  this.cachedProjection = {
    projection,
    foldedSequenceNumber: last?.sequenceNumber ?? 0,
    appendedCount: events.length,
    ...(facts ? { evictedTotal: facts.evictedTotal } : {}),
  };
  return projection;
}
