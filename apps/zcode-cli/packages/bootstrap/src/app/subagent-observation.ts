import {
  EventReducer,
  SessionEventType,
  type SessionEvent,
  type SessionId,
  type SessionStorePort,
} from "@zcode/contracts";
import type { AgentRuntime } from "@zcode/core";
import type { MessageWithParts } from "@zcode/contracts";
import type { ZCodeSessionSubagentsResult } from "@zcode/shared";
import { projectSessionTranscript, type SessionTranscriptMessage } from "../session-transcript.js";
import {
  paginateEndedSubagents,
  projectSessionSubagents,
  readChildSubagentOutcome,
  readParentSubagentCandidates,
} from "../zcode-protocol/subagent-session-query.js";

export interface SubagentTranscriptSnapshot {
  sessionId: string;
  sequenceNumber: number;
  messages: Array<SessionTranscriptMessage & { id?: string }>;
  events: SessionEvent[];
  replayMessageIds: string[];
}

type ObservationDeps = {
  sessionId: SessionId;
  sessionStore: SessionStorePort;
  runtime: AgentRuntime;
};

/** 分块页大小与全仓有界读取约定一致（32）。 */
const CHILD_TRANSCRIPT_PAGE_SIZE = 32;

/**
 * 子代理历史分块迭代（入口清单 #30）：先在存储层定有序 id 集，再按页
 * messagesPage 逐条交给消费回调，消费顺序与整包读时逐字一致。
 * 缺窄查能力显式报错（fail-closed），禁止回落全量整包。
 */
export async function forEachChildMessageBounded(
  store: SessionStorePort,
  sessionID: SessionId,
  consume: (message: MessageWithParts) => void,
): Promise<void> {
  if (!store.orderedMessageIds || !store.messagesPage) {
    throw new Error(
      "session store does not implement orderedMessageIds/messagesPage; refusing unbounded child transcript read",
    );
  }
  // 真实 SqliteSessionStore 依赖实例 this（this.db），解构出的裸函数丢 this
  // 会在运行时崩溃；统一 bind 后再当局部别名使用。
  const orderedMessageIds = store.orderedMessageIds.bind(store);
  const messagesPage = store.messagesPage.bind(store);
  const ids = await orderedMessageIds({ sessionID });
  for (let offset = 0; offset < ids.length; offset += CHILD_TRANSCRIPT_PAGE_SIZE) {
    const slice = ids.slice(offset, offset + CHILD_TRANSCRIPT_PAGE_SIZE);
    const page = await messagesPage({ sessionID, messageIds: slice, limit: slice.length });
    for (const message of page) {
      consume(message);
    }
  }
}

/** The app owns storage and lifecycle interpretation; the TUI receives a read model. */
export function createSubagentObservation(deps: ObservationDeps) {
  return {
    async readSubagents(
      input: { endedCursor?: string; endedLimit?: number } = {},
    ): Promise<ZCodeSessionSubagentsResult> {
      const eventStore = deps.runtime.getSessionEventStore();
      const parentSession = await deps.sessionStore.getSession(deps.sessionId);
      if (!parentSession)
        return { revision: 0, childSessionIds: [], running: [], ended: { total: 0, items: [] } };
      const parentEvents = await eventStore.getEvents(deps.sessionId);
      const candidates = await readParentSubagentCandidates(
        deps.sessionStore,
        parentSession,
        parentEvents,
      );
      const ids = [...new Set(candidates.map((candidate) => candidate.childSessionId))];
      const children = await Promise.all(
        ids.map(async (id) => {
          const sessionId = id as SessionId;
          const session = await deps.sessionStore.getSession(sessionId);
          if (
            !session ||
            session.parentID !== deps.sessionId ||
            session.taskType !== "subagent_child"
          )
            return null;
          const [childOutcome, events] = await Promise.all([
            readChildSubagentOutcome(deps.sessionStore, sessionId),
            eventStore.getEvents(sessionId),
          ]);
          return {
            session,
            childOutcome,
            projection: events.length ? new EventReducer().reduce(events) : undefined,
          };
        }),
      );
      const valid = children.filter((child) => child !== null);
      const projection = projectSessionSubagents({
        revision: await eventStore.getLatestSequenceNumber(deps.sessionId),
        parentSession,
        candidates,
        parentEvents,
        parentProjection: await deps.runtime.getProjection(),
        childSessionsById: new Map(valid.map((child) => [child.session.id, child.session])),
        childOutcomesById: new Map(valid.map((child) => [child.session.id, child.childOutcome])),
        childProjectionsById: new Map(
          valid.flatMap((child) =>
            child.projection ? [[child.session.id, child.projection] as const] : [],
          ),
        ),
      });
      const ended = paginateEndedSubagents(projection.ended, {
        cursor: input.endedCursor,
        limit: Math.min(100, Math.max(1, input.endedLimit ?? 20)),
      });
      return {
        revision: projection.revision,
        childSessionIds: valid.map((child) => child.session.id),
        running: projection.running,
        ended: { total: projection.ended.length, ...ended },
      };
    },
    async readSubagentTranscript(childSessionId: string): Promise<SubagentTranscriptSnapshot> {
      const eventStore = deps.runtime.getSessionEventStore();
      const sessionId = childSessionId as SessionId;
      const child = await deps.sessionStore.getSession(sessionId);
      if (!child || child.parentID !== deps.sessionId || child.taskType !== "subagent_child") {
        throw new Error("Subagent does not belong to the current session.");
      }
      // Read persisted history first, then the event tail. For messages with a
      // complete live stream, replay replaces persisted text instead of appending
      // it twice. Later events are admitted strictly after this watermark.
      // 历史消息改分块逐条消费（入口清单 #30）：解码峰值不随历史增长；
      // 事件面三处 getEvents 仍按 E5 登记残留，不在本批收窄。
      const events = await eventStore.getEvents(sessionId);
      const replayMessageIds = new Set<string>();
      for (const event of events) {
        const payload = event.payload as Record<string, unknown>;
        if (
          event.type === SessionEventType.ModelStreaming &&
          payload.kind === "start" &&
          typeof payload.assistantMessageId === "string"
        ) {
          replayMessageIds.add(payload.assistantMessageId);
        }
      }
      const messages: Array<SessionTranscriptMessage & { id?: string }> = [];
      await forEachChildMessageBounded(deps.sessionStore, sessionId, (message) => {
        if (replayMessageIds.has(message.info.id)) {
          messages.push({ id: message.info.id, content: "", role: "agent" });
        } else {
          for (const projected of projectSessionTranscript([message])) {
            messages.push({ ...projected, id: message.info.id });
          }
        }
      });
      return {
        sessionId,
        messages,
        events,
        replayMessageIds: [...replayMessageIds],
        sequenceNumber: events.at(-1)?.sequenceNumber ?? 0,
      };
    },
  };
}
