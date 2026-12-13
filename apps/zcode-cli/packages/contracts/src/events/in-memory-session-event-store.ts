import type { SessionEventStorePort, SessionEventStoreStats } from "../interfaces/session.port.js";
import type { SessionId } from "../interfaces/shared.js";
import type { SessionEvent } from "./session.events.js";
import {
  createSessionEventRetentionPolicy,
  isTransientSessionEvent,
  SEALED_TURN_TRANSIENT_GRACE_MS,
  type SessionEventRetentionMode,
  type SessionEventRetentionPolicy,
} from "./session-event-retention.js";

export interface InMemorySessionEventStoreOptions {
  /** 默认 `turn-window`；`unbounded` 供回滚与对照测试。也可注入自定义策略工厂（按 session 创建）。 */
  retention?: SessionEventRetentionMode | (() => SessionEventRetentionPolicy);
  /** 供测试注入的时钟；生产用 Date.now。 */
  now?: () => number;
}

interface SessionEventState {
  events: SessionEvent[];
  /**
   * 按类型维护的 append 序事件引用列表（与 events 数组同一批对象，不复制正文）。
   * 唯一写入点是 append 与 evictTransientEvents；eventsPage 单类型分页用它做
   * 切片跳页，避免每页从头重扫全会话前缀（多类型仍回退全序扫描）。
   */
  typeIndex: Map<SessionEvent["type"], SessionEvent[]>;
  latestSequenceNumber: number;
  policy: SessionEventRetentionPolicy;
  evictedEvents: number;
}

/**
 * 进程内 session event store。
 *
 * 它是 live / replay / snapshot 序号的唯一来源，因此所有事件都经 `append` 分配 seq；
 * 但瞬态事件只按 turn 窗口驻留，已完成并被下一 turn 取代的桶会从内存淘汰。
 * append 若每次全量拷贝数组且永不淘汰，长会话内存就会按 token 线性增长。
 */
export class InMemorySessionEventStore implements SessionEventStorePort {
  private readonly sessions = new Map<SessionId, SessionEventState>();
  private readonly createPolicy: () => SessionEventRetentionPolicy;
  private readonly now: () => number;

  constructor(options: InMemorySessionEventStoreOptions = {}) {
    const retention = options.retention ?? "turn-window";
    this.createPolicy =
      typeof retention === "function"
        ? retention
        : () => createSessionEventRetentionPolicy(retention);
    this.now = options.now ?? (() => Date.now());
  }

  private stateFor(sessionId: SessionId): SessionEventState {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = {
        events: [],
        typeIndex: new Map(),
        latestSequenceNumber: 0,
        policy: this.createPolicy(),
        evictedEvents: 0,
      };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  async append(event: SessionEvent): Promise<SessionEvent> {
    const state = this.stateFor(event.sessionId);
    const sequenceNumber =
      event.sequenceNumber > 0 ? event.sequenceNumber : state.latestSequenceNumber + 1;
    // 计数器只增不减：淘汰不能让后续 getLatestSequenceNumber()+1 生成重复 seq。
    state.latestSequenceNumber = Math.max(state.latestSequenceNumber, sequenceNumber);
    const storedEvent = { ...event, sequenceNumber };
    state.events.push(storedEvent);
    let typed = state.typeIndex.get(storedEvent.type);
    if (!typed) {
      typed = [];
      state.typeIndex.set(storedEvent.type, typed);
    }
    typed.push(storedEvent);
    const evictTurnIds = state.policy.onAppend(storedEvent, this.now());
    if (evictTurnIds.length > 0) {
      this.evictTransientEvents(state, new Set(evictTurnIds));
    }
    return storedEvent;
  }

  /**
   * 时间兜底（由 60s 低频 tick 调用）：淘汰结束超过 grace 且没有后继 turn 的 sealed turn 的瞬态事件。
   * 覆盖 subagent 子 session 这类一次性 session。返回本次淘汰条数。
   */
  pruneTransientEvents(
    nowMs: number = this.now(),
    graceMs: number = SEALED_TURN_TRANSIENT_GRACE_MS,
  ): number {
    let evicted = 0;
    for (const state of this.sessions.values()) {
      const expired = state.policy.collectExpired(nowMs, graceMs);
      if (expired.length === 0) {
        continue;
      }
      const before = state.evictedEvents;
      this.evictTransientEvents(state, new Set(expired));
      evicted += state.evictedEvents - before;
    }
    return evicted;
  }

  private evictTransientEvents(state: SessionEventState, turnIds: ReadonlySet<string>): void {
    const isEvicted = (event: SessionEvent): boolean =>
      isTransientSessionEvent(event) && !!event.turnId && turnIds.has(event.turnId);
    const retained: SessionEvent[] = [];
    for (const event of state.events) {
      if (isEvicted(event)) {
        state.evictedEvents += 1;
        continue;
      }
      retained.push(event);
    }
    state.events = retained;
    // 类型索引与主数组保持同一裁剪，否则淘汰后 eventsPage 单类型分页会读到
    // 已淘汰事件或错位的游标。
    for (const [type, list] of state.typeIndex) {
      let write = 0;
      let removed = false;
      for (const event of list) {
        if (isEvicted(event)) {
          removed = true;
          continue;
        }
        list[write] = event;
        write += 1;
      }
      if (removed) list.length = write;
      if (list.length === 0) state.typeIndex.delete(type);
    }
  }

  async getEvents(sessionId: SessionId): Promise<SessionEvent[]> {
    return [...(this.sessions.get(sessionId)?.events ?? [])];
  }

  async getEventsAfter(sessionId: SessionId, sequenceNumber: number): Promise<SessionEvent[]> {
    return (this.sessions.get(sessionId)?.events ?? []).filter(
      (event) => event.sequenceNumber > sequenceNumber,
    );
  }

  /**
   * 按类型窄读：单类型走 typeIndex 切片跳页，多类型回退全序扫描；
   * 输出顺序与旧「getEvents 后 filter」逐条一致（append 序保留）。
   */
  async eventsByType(input: {
    sessionID: SessionId;
    types: readonly SessionEvent["type"][];
  }): Promise<SessionEvent[]> {
    const wanted = new Set(input.types);
    const state = this.sessions.get(input.sessionID);
    if (!state) return [];
    if (wanted.size === 1) {
      return [...(state.typeIndex.get(wanted.values().next().value!) ?? [])];
    }
    const out: SessionEvent[] = [];
    for (const event of state.events) {
      if (wanted.has(event.type)) out.push(event);
    }
    return out;
  }

  /**
   * 按 append 序位分页窄读：跳过已扫描的 afterAppendedCount 条类型匹配事件后，
   * 收集紧随其后的前 limit 条；limit <= 0 返回空页。
   *
   * 游标不用 sequenceNumber：append 允许预分配序号（可低于当前水位、可与
   * 已分配序号重复，见 assistant-feedback / fork-child-error 两处注入点），
   * 因此数组顺序（append 序）与 seq 顺序不一致。用页尾 seq 作下一页游标会
   * 重扫已返回事件或漏掉低 seq 的后续事件，破坏「分页拼接 = 过滤全序」。
   * 已扫描匹配条数与 append 位置单调对应，拼接恒等价于一次全量过滤，
   * 与 eventsByType 的 append 序输出逐条一致。
   *
   * 跳页实现：无筛选按主数组切片、单类型按 typeIndex 切片，均为 O(limit)，
   * 连续分页不重复扫描前缀（淘汰裁剪在 evictTransientEvents 同步维护）。
   * 多类型筛选缺少跨类型 append 位次索引，仍按主数组顺序扫描（当前无
   * 分页消费方）；扫描从 skip 条匹配开始计数，语义与切片路径一致。
   */
  async eventsPage(input: {
    sessionID: SessionId;
    afterAppendedCount?: number;
    types?: readonly SessionEvent["type"][];
    limit: number;
  }): Promise<SessionEvent[]> {
    if (input.limit <= 0) return [];
    const wanted = input.types ? new Set(input.types) : null;
    const skip = Math.max(0, Math.floor(input.afterAppendedCount ?? 0));
    const state = this.sessions.get(input.sessionID);
    if (!state) return [];
    if (!wanted) {
      return state.events.slice(skip, skip + input.limit);
    }
    if (wanted.size === 1) {
      const list = state.typeIndex.get(wanted.values().next().value!) ?? [];
      return list.slice(skip, skip + input.limit);
    }
    const out: SessionEvent[] = [];
    let skipped = 0;
    for (const event of state.events) {
      if (!wanted.has(event.type)) continue;
      if (skipped < skip) {
        skipped += 1;
        continue;
      }
      out.push(event);
      if (out.length >= input.limit) break;
    }
    return out;
  }

  /**
   * 游标钳点（append 序位游标的权威水位）：驻留数 + 累计淘汰数单次同源读取。
   * 淘汰会缩短 events 数组并递增 evictedEvents；等长替换（淘汰数 == 追加数）时
   * 驻留数恢复游标值，只有累计淘汰数能证明「前缀已移位」。O(1) 只读，不拷贝。
   */
  async appendPositionFacts(input: {
    sessionID: SessionId;
  }): Promise<{ residentCount: number; evictedTotal: number }> {
    const state = this.sessions.get(input.sessionID);
    return {
      residentCount: state?.events.length ?? 0,
      evictedTotal: state?.evictedEvents ?? 0,
    };
  }

  /**
   * 自尾向前取最近匹配：逆序扫描首命中即停，不构造中间数组。
   */
  async latestEventOfTypes(input: {
    sessionID: SessionId;
    types: readonly SessionEvent["type"][];
  }): Promise<SessionEvent | null> {
    const wanted = new Set(input.types);
    const events = this.sessions.get(input.sessionID)?.events ?? [];
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index]!;
      if (wanted.has(event.type)) return event;
    }
    return null;
  }

  /** 按事件 id 点查：线性扫描命中即停，不构造中间数组。 */
  async findEventById(input: {
    sessionID: SessionId;
    eventID: string;
  }): Promise<SessionEvent | null> {
    const events = this.sessions.get(input.sessionID)?.events ?? [];
    for (const event of events) {
      if (event.id === input.eventID) return event;
    }
    return null;
  }

  async getLatestSequenceNumber(sessionId: SessionId): Promise<number> {
    return this.sessions.get(sessionId)?.latestSequenceNumber ?? 0;
  }

  async deleteSession(sessionId: SessionId): Promise<void> {
    this.sessions.delete(sessionId);
  }

  /** 供内存诊断日志读取驻留规模；只数长度，不拷贝。 */
  getStats(): SessionEventStoreStats {
    let events = 0;
    let evictedEvents = 0;
    let retainedTransient = 0;
    for (const state of this.sessions.values()) {
      events += state.events.length;
      evictedEvents += state.evictedEvents;
      for (const event of state.events) {
        if (isTransientSessionEvent(event)) {
          retainedTransient += 1;
        }
      }
    }
    return { sessions: this.sessions.size, events, evictedEvents, retainedTransient };
  }
}

export function createInMemorySessionEventStore(
  options?: InMemorySessionEventStoreOptions,
): InMemorySessionEventStore {
  return new InMemorySessionEventStore(options);
}
