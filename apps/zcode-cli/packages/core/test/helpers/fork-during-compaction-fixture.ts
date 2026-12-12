import type { ForkCommitBundle, MessageWithParts } from "@zcode/contracts";
import {
  buildCompactTimelinePayload,
  finishCompactTimelineFailure,
  persistCompactSummary,
  persistCompactTimeline,
} from "../../src/runtime/methods/compact-persistence.js";
import { persistMessage, persistPart } from "../../src/runtime/methods/message-persistence.js";
import { persistAssistantTimelinePartForSession } from "../../src/runtime/methods/timeline-persistence.js";

export const TRACE = { traceId: "trace_fork_compaction" } as never;
const WORKSPACE = "/workspace/fixture";

export type StoredMessage = { info: Record<string, any>; parts: Record<string, any>[] };

/** 可被压缩与 Fork 同时读取的内存 session store；saveMessage/savePart 走真实持久化方法。 */
export function createStore(
  session: Record<string, any>,
  initialMessages: readonly StoredMessage[],
) {
  const order: string[] = [];
  const byId = new Map<string, StoredMessage>();
  const commits: ForkCommitBundle[] = [];

  const upsertMessage = (info: Record<string, any>) => {
    const existing = byId.get(info.id);
    if (existing) {
      existing.info = { ...existing.info, ...clone(info) };
      return existing;
    }
    const entry: StoredMessage = { info: clone(info), parts: [] };
    byId.set(info.id, entry);
    order.push(info.id);
    return entry;
  };

  for (const message of initialMessages) {
    const entry = upsertMessage(message.info);
    entry.parts = message.parts.map(clone);
  }

  const store = {
    async getSession(id: string) {
      return id === session.id ? clone(session) : null;
    },
    async messages() {
      return order.map((id) => {
        const entry = byId.get(id)!;
        return { info: clone(entry.info), parts: entry.parts.map(clone) };
      });
    },
    // forkStableConversationAtMessage 经 requireBoundedMessageReader 守卫，
    // 只接受窄读；按生产语义（成员集过滤 + 锚点切片 + limit/tail）在内存序上复刻。
    async orderedMessageIds() {
      return [...order];
    },
    async messagesPage(input: {
      messageIds?: readonly string[];
      afterMessageId?: string;
      beforeMessageId?: string;
      limit?: number;
      tail?: boolean;
    }) {
      let ids =
        input.messageIds !== undefined
          ? order.filter((id) => new Set(input.messageIds!.map(String)).has(id))
          : [...order];
      const indexOf = (id: string) => ids.indexOf(id);
      let start = 0;
      let end = ids.length;
      if (input.afterMessageId !== undefined) {
        const index = indexOf(String(input.afterMessageId));
        start = index >= 0 ? index + 1 : 0;
      }
      if (input.beforeMessageId !== undefined) {
        const index = indexOf(String(input.beforeMessageId));
        end = index >= 0 ? index : 0;
      }
      let selected = ids.slice(start, Math.max(start, end));
      if (input.limit !== undefined) {
        const limit = Math.max(0, Math.floor(input.limit));
        selected =
          input.tail === true
            ? selected.slice(limit === 0 ? selected.length : -limit)
            : selected.slice(0, limit);
      }
      return selected.map((id) => {
        const entry = byId.get(id)!;
        return { info: clone(entry.info), parts: entry.parts.map(clone) };
      });
    },
    async sessionEntries() {
      return [];
    },
    async listSessions() {
      return [];
    },
    async saveSessionEntry() {},
    async resolveSubagentForkCheckpointGraph() {
      return { boundaryMessageId: "unused", children: [] };
    },
    async saveMessage(input: Record<string, any>) {
      upsertMessage(input);
    },
    async savePart(input: Record<string, any>) {
      const entry =
        byId.get(input.messageID) ??
        upsertMessage({
          id: input.messageID,
          sessionID: input.sessionID,
          role: "assistant",
          time: { created: 1 },
        });
      const index = entry.parts.findIndex((part) => part.id === input.id);
      if (index >= 0) entry.parts[index] = clone(input);
      else entry.parts.push(clone(input));
    },
    async commitForkBundle(bundle: ForkCommitBundle) {
      // 生产入口走 messagesSource 异步源；替身在提交时完整消费并回填 messages
      // 兼容字段，现有断言继续读取克隆结果，不改变测试语义。
      if (bundle.messagesSource) {
        const messages: MessageWithParts[] = [];
        for await (const message of bundle.messagesSource) messages.push(message);
        bundle.messages = messages;
      }
      commits.push(bundle);
      return { ...clone(session), id: bundle.child.id };
    },
  };

  return { store, commits };
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export function createRuntime(
  store: Record<string, any>,
  sessionId: string,
  options: {
    activeEntries?: readonly Record<string, any>[];
    latestConversationMessageId?: string;
  } = {},
) {
  const events: Record<string, any>[] = [];
  const activeEntries = options.activeEntries ?? [];
  const runtime: Record<string, any> = {
    sessionId,
    sessionStore: store,
    config: { agentName: "fixture-agent", mode: "yolo", modelStreaming: "off" },
    rootTraceContext: TRACE,
    workspaceRoot: WORKSPACE,
    workingDirectory: WORKSPACE,
    appVersion: "0.0.0-test",
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    getSessionModelSelection: () => undefined,
    getSessionModelGroupState: () => undefined,
    getPlanEnabled: () => false,
    createEvent(type: string, payload: unknown, traceContext: unknown) {
      return {
        id: `evt_${events.length + 1}`,
        sessionID: sessionId,
        type,
        payload,
        timestamp: new Date(),
        traceContext,
      };
    },
    appendEvent: async (event: Record<string, any>) => {
      events.push(event);
    },
    persistMessage,
    persistPart,
    persistAssistantTimelinePartForSession,
    persistCompactTimeline,
    persistCompactSummary,
    buildCompactTimelinePayload,
    finishCompactTimelineFailure,
    agentTelemetry: {
      compaction: () => ({
        finishCancelled() {},
        finishCompleted() {},
        finishFailed() {},
        run: (operation: () => Promise<unknown>) => operation(),
        setInputTokens() {},
        setOutputTokens() {},
      }),
    },
    messageHistory: {
      borrowReadOnlyRuntimeEntries: () => activeEntries,
      replaceMessages() {},
    },
    initializeMcp: async () => {},
    getTools: () => [],
    createModelStatusSink: () => () => {},
    extractToolCallsFromResult: () => [],
    readFileState: new Map(),
    latestConversationMessageId: options.latestConversationMessageId,
  };
  return { runtime, events };
}

export function createGate() {
  let release!: () => void;
  let signalModelStarted!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    signalModelStarted = resolve;
  });
  return { promise, started, release, signalModelStarted };
}

/** 模型流在 gate 处挂起；真正 await 前已先执行 CompactStarted 持久化。 */
export function createGatedCompactModel(gate: ReturnType<typeof createGate>) {
  return {
    providerId: "test-provider",
    modelId: "test-model",
    options: {},
    properties: { inputFormat: "text", supportsMidConversationSystem: false },
    optionSpecs: { maxOutputTokens: { max: 8_192 } },
    streamText: () =>
      (async function* () {
        gate.signalModelStarted();
        await gate.promise;
        yield { type: "start" };
        yield { type: "text_start", id: "summary_1" };
        yield { type: "text_delta", id: "summary_1", text: "Compaction summary for fixture." };
        yield { type: "text_end", id: "summary_1" };
        yield {
          type: "finish",
          finishReason: "stop",
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      })(),
  };
}

export const COMPACT_ACTIVE_ENTRIES = [
  { message: { role: "user", content: "first question" } },
  { message: { role: "assistant", content: "first answer" } },
  { message: { role: "user", content: "second question" } },
  { message: { role: "assistant", content: "second answer" } },
];
