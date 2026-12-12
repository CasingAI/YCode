// 大会话读取性能基准（计划《行内重发反馈与大会话读取性能改进方案》性能验收）：
// 基线用阶段三/四改造前（c6efef4b）的装配口径在脚本内逐段复刻，改进版走当前
// 生产入口（readSession / readSessionIndexSnapshot）。等价性由
// sessionIndexSnapshotLightRead.test.ts 与 snapshotEventMaterialReuse.test.ts
// 钉死，本脚本只负责数值：旧→新同机交替采样、P50/P95、阶段组成、峰值内存、
// 最长事件循环阻塞代理、响应字节与每样本计时细节。
//
// 判定口径（与 packages/shared/scripts/bench-wire-encoding.mjs 一致）：
// - 耗时下降比例 = 1 - new/old；方案建议预算：任务索引回源端到端中位数
//   较旧路径降低 ≥ 50% 且不内联图片、不扫描命令目录；session/read 三路事件
//   派生由 3 次全量读降为 1 次，端到端只作参考披露（不设硬 ≥50%），原因在报告中说明。
// - 预热分开（每场景改进版×2、基线×1 先跑，不计入样本）；正式样本交替顺序
//   （第 1、3、5… 轮改进版先手，第 2、4、6… 轮基线先手），默认 `--samples 7`。
// - 编辑预览无改造前后之分（本次未改预览实现）：只测合成慢 IO 下的当前串行
//   实现成本与计数构成，作阶段 4.3 条件项的决策依据，不设达标线。
//
// 运行：mise exec -- node --import tsx apps/zcode-cli/packages/bootstrap/scripts/bench-read-paths.mjs [--samples 7] [--quick]
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { SessionEventType } from "@zcode/contracts/events";
import { InMemorySessionEventStore } from "@zcode/contracts/events";
import { RewindScope, FileSystemPortError, parseWorkspaceCheckpointArtifact } from "@zcode/contracts";
import { getZCodeUserVisibleMessages } from "@zcode/shared";
import {
  readSession,
  readSessionIndexSnapshot,
} from "../src/zcode-protocol/server-operations.ts";
import {
  buildSessionSnapshot,
  buildSessionIndexSnapshot,
  mapSessionEventForProtocol,
  shouldExposeSessionEventToProtocol,
} from "../src/zcode-protocol/session-mapper.ts";
import { previewWorkspaceFileRewind } from "../../core/src/runtime/methods/file-rewind.ts";
import { stringifyWorkspaceCheckpointArtifact } from "../../core/src/runtime/helpers/rewind.ts";

// ── 命令行与常量 ──────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const QUICK = args.includes("--quick");
const samplesArg = args.indexOf("--samples");
const SAMPLES = QUICK ? 3 : samplesArg >= 0 ? Number(args[samplesArg + 1]) || 7 : 7;
const SESSION_ID = "sess-bench-read";
const T0 = 1_700_000_000_000;
const IMAGE_URI = "ycode-artifact://images/bench.png";
const IMAGE_B64 = Buffer.alloc(64 * 1024, 65).toString("base64"); // 约 87KB 图片内容
const MESSAGE_COUNT = QUICK ? 600 : 9_000;
const EVENT_COUNT = QUICK ? 300 : 40_000;
const PREVIEW_FILES = QUICK ? 6 : 40;
const PREVIEW_IO_DELAY_MS = QUICK ? 2 : 5;
const ROUND2 = (value) => Math.round(value * 100) / 100;

// ── 合成 fixture ──────────────────────────────────────────────────────────

function makeText(length, seed) {
  const unit = `会话基准正文${seed}-` ;
  let out = "";
  while (out.length < length) out += unit;
  return out.slice(0, length);
}

function buildMessages(count) {
  const messages = [];
  for (let index = 0; index < count; index += 1) {
    const created = T0 + index * 1_000;
    if (index % 2 === 0) {
      const parts = [
        {
          id: `part-${index}-text`,
          sessionID: SESSION_ID,
          messageID: `msg-${index}`,
          type: "text",
          text: makeText(400, index % 7),
        },
      ];
      // 每 50 轮用户消息带一张图片，覆盖「有图片」场景的内联成本。
      if (index % 100 === 0) {
        parts.push({
          id: `part-${index}-img`,
          sessionID: SESSION_ID,
          messageID: `msg-${index}`,
          type: "file",
          mime: "image/png",
          filename: "bench.png",
          url: IMAGE_URI,
        });
      }
      messages.push({
        info: {
          id: `msg-${index}`,
          sessionID: SESSION_ID,
          role: "user",
          time: { created },
          agent: "main",
        },
        parts,
      });
    } else {
      messages.push({
        info: {
          id: `msg-${index}`,
          sessionID: SESSION_ID,
          role: "assistant",
          parentID: `msg-${index - 1}`,
          time: { created, completed: created + 500 },
          mode: "build",
          agent: "main",
          path: { cwd: "C:/ws/bench", root: "C:/ws/bench" },
          cost: 0,
          tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
          providerId: "bench-provider",
          modelId: "bench-model",
          finish: "stop",
        },
        parts: [
          {
            id: `part-${index}-text`,
            sessionID: SESSION_ID,
            messageID: `msg-${index}`,
            type: "text",
            text: makeText(800, index % 5),
          },
          {
            id: `part-${index}-tool`,
            sessionID: SESSION_ID,
            messageID: `msg-${index}`,
            type: "tool",
            tool: "grep",
            callID: `call-${index}`,
            state: {
              status: "completed",
              input: {},
              output: "hit",
              title: "grep",
              time: { start: created, end: created + 10 },
            },
          },
        ],
      });
    }
  }
  return messages;
}

function buildEvents(count) {
  const events = [];
  for (let index = 0; index < count; index += 1) {
    const kind = index % 10;
    const base = {
      id: `evt-${index + 1}`,
      sessionId: SESSION_ID,
      turnId: `turn-${Math.floor(index / 4)}`,
      sequenceNumber: index + 1,
      timestamp: new Date(T0 + index * 250),
      traceId: "trace-bench-read",
    };
    if (kind === 0) {
      events.push({ ...base, type: SessionEventType.SessionCreated, payload: { contextWindow: 200_000 } });
    } else if (kind <= 7) {
      events.push({
        ...base,
        type: SessionEventType.ModelStreaming,
        payload: {
          kind: "text_delta",
          delta: makeText(120, index % 3),
          assistantMessageId: `msg-${index}`,
        },
      });
    } else if (kind === 8) {
      events.push({
        ...base,
        type: SessionEventType.ModelComplete,
        payload: { usage: { inputTokens: 100, outputTokens: 50 } },
      });
    } else {
      events.push({
        ...base,
        type: "model_network_status",
        payload: { querySource: "session_title" },
      });
    }
  }
  return events;
}

const PIXEL_GOAL = undefined;

function buildProjection() {
  return {
    id: SESSION_ID,
    createdAt: new Date(T0),
    updatedAt: new Date(T0 + MESSAGE_COUNT * 1_000 + 9_000),
    mode: "build",
    status: "completed",
    turnCount: Math.ceil(MESSAGE_COUNT / 2),
    totalTokenCount: 1_234,
    contextUsed: 150,
    contextWindow: 200_000,
    pendingPermissions: [],
    pendingSteerInputs: [],
    activeToolCalls: [],
    streamingToolLedger: [],
    backgroundTasks: [],
    target: null,
    targetCompletionVerifications: [],
    targetCompletionVerificationTimeline: [],
  };
}

function buildSession() {
  return {
    id: SESSION_ID,
    projectID: "project-bench",
    taskType: "interactive",
    slug: SESSION_ID,
    directory: "C:/ws/bench",
    path: "C:/ws/bench",
    title: "大会话基准",
    traceID: "trace-bench-read",
    version: "bench",
    time: { created: T0, updated: T0 + MESSAGE_COUNT * 1_000 + 9_000 },
  };
}

const GOAL = {
  sessionID: SESSION_ID,
  targetID: "target-bench",
  objective: "大会话回源基准目标",
  summaryTitle: null,
  status: "complete",
  tokenBudget: null,
  tokensUsed: 100,
  timeUsedSeconds: 42,
  time: { created: T0, updated: T0 + 8_000 },
};

// ── 假 app / record / context（沿用 snapshotEventMaterialReuse.test.ts 夹具形状）──

function makeApp(counters) {
  return {
    sessionId: SESSION_ID,
    traceId: "trace-bench-read",
    getMode: () => "build",
    getModel: () => "bench-provider/bench-model",
    getCurrentModelOption: () => {
      counters.currentModelOptionCalls += 1;
      return undefined;
    },
    listModels: () => {
      counters.modelListCalls += 1;
      return [];
    },
    listThoughtLevels: () => ["low", "high"],
    getThoughtLevel: () => "high",
    getDefaultThoughtLevel: () => "low",
    readToolResultArtifact: async (uri) => {
      counters.artifactReads += 1;
      return { uri, content: IMAGE_B64, contentType: "image/png", bytes: IMAGE_B64.length };
    },
    readTarget: async () => GOAL,
    readTodos: async () => [],
    runtime: {
      getProjection: async () => buildProjection(),
      getActiveTurnInfo: () => undefined,
      getSessionModelSelection: () => ({
        providerId: "bench-provider",
        modelId: "bench-model",
      }),
    },
  };
}

function makeHarness({ messages, events }) {
  const counters = { artifactReads: 0, modelListCalls: 0, currentModelOptionCalls: 0 };
  const app = makeApp(counters);

  const realStore = new InMemorySessionEventStore({ retention: "unbounded" });
  // 一次性灌入事件（retention unbounded 避免瞬态淘汰改动事件规模）。
  let seedPromise = Promise.resolve();
  for (const event of events) {
    seedPromise = seedPromise.then(() => realStore.append(event));
  }

  let getEventsCalls = 0;
  const eventStore = {
    getEvents: async (sessionId) => {
      getEventsCalls += 1;
      return realStore.getEvents(sessionId);
    },
    // 与生产 eventsByType 同口径的内存等价实现（过滤后返回全序子集），仅供 bench fixture。
    eventsByType: async (sessionId, types) => {
      const wanted = new Set(types);
      const all = await realStore.getEvents(sessionId);
      return all.filter((event) => wanted.has(event.type));
    },
  };

  const record = {
    app,
    eventStore,
    taskType: "interactive",
    persistence: "immediate",
    workspace: { workspacePath: "C:/ws/bench/__bench_read_fixture__", workspaceKey: "ws-bench-read" },
    createdAt: T0,
    updatedAt: T0 + MESSAGE_COUNT * 1_000 + 9_000,
    stateRevision: 1,
    traceContext: { traceId: "trace-bench-read", spanId: "span-bench-read" },
    protocolEventSequences: new Map(),
    protocolToolInputTransmissions: new Map(),
    memoryEnabled: false,
    nativeSearchEnhancementsEnabled: false,
    modelContextBudgetStrategy: "default",
  };
  const sessionStore = {
    getSession: async () => buildSession(),
    messages: async () => messages,
    readTarget: async () => GOAL,
    listSessions: async () => [],
    sessionEntries: async () => [],
    orderedMessageIds: async () => messages.map((message) => message.info.id),
    // 与仓储 sessionIndexFacts 同口径的内存等价实现（隔离基准只测生产入口耗时，
    // 派生正确性由 sessionIndexSnapshotLightRead.test.ts 钉死）；仅供 bench fixture。
    sessionIndexFacts: async ({ activeMessageIds } = {}) => {
      const allowed = activeMessageIds ? new Set(activeMessageIds) : undefined;
      const scoped = allowed ? messages.filter((m) => allowed.has(m.info.id)) : messages;
      let latestModel;
      let hasUserVisibleContent = false;
      let hasCompletedVisibleAssistantTurn = false;
      let derivedTitleText;
      let firstUserMessage;
      const searchableParts = [];
      for (const message of scoped) {
        const info = message.info;
        if (info.role === "assistant" && info.providerId && info.modelId) {
          latestModel = { providerId: info.providerId, modelId: info.modelId };
        }
        const text = message.parts
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n");
        if (!text) continue;
        hasUserVisibleContent = true;
        if (firstUserMessage === undefined && info.role === "user") {
          firstUserMessage = { createdAt: info.time.created, text };
          if (derivedTitleText === undefined) derivedTitleText = text;
        }
        if (info.role === "assistant" && info.finish === "stop") {
          hasCompletedVisibleAssistantTurn = true;
        }
        const textParts = message.parts.filter((part) => part.type === "text");
        searchableParts.push(
          ...(info.role === "assistant" ? textParts.slice(-1) : textParts).map((part) =>
            part.text.trim(),
          ),
        );
      }
      // 与 searchableTextFromMessages 同算法（含 20 万上限口径），保证两路逐字可比。
      let searchableText = "";
      {
        const parts = [];
        let total = 0;
        for (const content of searchableParts) {
          if (!content) continue;
          parts.push(content);
          total += content.length;
          if (total >= 200_000) break;
        }
        searchableText = parts.join("\n").slice(0, 200_000);
      }
      return {
        ...(latestModel ? { latestModel } : {}),
        hasUserVisibleContent,
        hasCompletedVisibleAssistantTurn,
        ...(derivedTitleText !== undefined ? { derivedTitleText } : {}),
        ...(firstUserMessage ? { firstUserMessage } : {}),
        searchableText,
      };
    },
  };
  const slowLogger = { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} };
  const context = {
    deps: { sessionStore, env: process.env },
    logger: slowLogger,
    sessions: new Map([[SESSION_ID, record]]),
    v4Interactions: {},
    notify: () => {},
    requestClient: async () => {
      throw new Error("unexpected requestClient call");
    },
    appRuntimePreferences: {
      askUserQuestionAutoResolutionEnabled: false,
      modelIoRecordingEnabled: false,
      modelIoFullRetentionEnabled: false,
      offPeakToolEnabled: false,
      dynamicWorkflowEnabled: false,
      automationEnabled: false,
      webSearchEnabled: false,
    },
  };
  return {
    record,
    context,
    counters,
    seedPromise,
    getEventsCalls: () => getEventsCalls,
    resetCounters: () => {
      getEventsCalls = 0;
      counters.artifactReads = 0;
      counters.modelListCalls = 0;
      counters.currentModelOptionCalls = 0;
    },
  };
}

// ── 基线复刻（c6efef4b 装配口径，脚本内逐段复刻；不导入生产代码内部助手）──

function asRecord(value) {
  return typeof value === "object" && value !== null ? value : {};
}
function stringValue(value) {
  return typeof value === "string" ? value : undefined;
}

function shouldHideProtocolSessionEvent(event) {
  const payload = asRecord(event.payload);
  const querySource = stringValue(payload.querySource);
  if (event.type === "model_request" && querySource === "session_title") return true;
  if (event.type === "model_network_status" && querySource === "session_title") return true;
  if (event.type === "model_complete" && querySource === "session_title") return true;
  return false;
}

function measureJsonBytes(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");
  } catch {
    return 0;
  }
}

const SEQ_KEY = "__default__";
const MAX_CHARS_TOOL = 4 * 1024;
const MAX_CHARS_TEXT = 2 * 1024;
const INTERVAL_TOOL_MS = 750;
const INTERVAL_TEXT_MS = 250;

function seqState(record) {
  let state = record.protocolEventSequences.get(SEQ_KEY);
  if (!state) {
    state = { lastSeq: 0, seqBySourceEventKey: new Map() };
    record.protocolEventSequences.set(SEQ_KEY, state);
  }
  return state;
}
function toolInputState(record) {
  let state = record.protocolToolInputTransmissions.get(SEQ_KEY);
  if (!state) {
    state = { streamedToolCallIdsWithInput: new Set() };
    record.protocolToolInputTransmissions.set(SEQ_KEY, state);
  }
  return state;
}
function assignSeq(record, event) {
  const state = seqState(record);
  const key = event.sequenceNumber > 0 ? `seq:${event.sequenceNumber}` : `event:${String(event.id)}`;
  const existing = state.seqBySourceEventKey.get(key);
  if (existing !== undefined) return existing;
  const next = state.lastSeq + 1;
  state.lastSeq = next;
  state.seqBySourceEventKey.set(key, next);
  return next;
}

function markStreamed(mappedEvent, transmissions) {
  if (mappedEvent.type !== "model.streaming") return;
  const payload = asRecord(mappedEvent.payload);
  if (payload.kind !== "tool_call" || !("input" in payload)) return;
  const toolCallId = stringValue(payload.toolCallId);
  if (!toolCallId) return;
  transmissions.streamedToolCallIdsWithInput.add(toolCallId);
}

function omitDuplicate(event, mappedEvent, transmissions) {
  markStreamed(mappedEvent, transmissions);
  if (event.type !== SessionEventType.ToolCallScheduled || mappedEvent.type !== "tool.updated") {
    return mappedEvent;
  }
  const payload = asRecord(mappedEvent.payload);
  if (payload.kind !== "scheduled" || !("input" in payload)) return mappedEvent;
  const toolCallId = stringValue(payload.toolCallId);
  if (!toolCallId || !transmissions.streamedToolCallIdsWithInput.has(toolCallId)) return mappedEvent;
  const nextPayload = { ...payload };
  const input = nextPayload.input;
  delete nextPayload.input;
  nextPayload.inputByteLength = measureJsonBytes(input);
  nextPayload.inputOmitted = true;
  nextPayload.inputRef = "model_stream";
  return { ...mappedEvent, payload: nextPayload };
}

function readDeltaInfo(event) {
  if (event.type !== SessionEventType.ModelStreaming) return null;
  const payload = asRecord(event.payload);
  const kind = stringValue(payload.kind);
  if (kind !== "tool_input_delta" && kind !== "text_delta" && kind !== "reasoning_delta") return null;
  const delta = stringValue(payload.delta);
  if (!delta) return null;
  const toolCallId = stringValue(payload.toolCallId);
  if (kind === "tool_input_delta" && !toolCallId) return null;
  const batchKey = [
    kind,
    stringValue(payload.assistantMessageId) ?? "",
    stringValue(payload.inputId) ?? "",
    stringValue(payload.partId) ?? "",
    "",
    toolCallId ?? "",
  ].join(":");
  return {
    batchKey,
    delta,
    kind,
    maxChars: kind === "tool_input_delta" ? MAX_CHARS_TOOL : MAX_CHARS_TEXT,
    timestampMs: event.timestamp.getTime(),
  };
}

// 基线 projectProtocolSessionEvents 逐字复刻（事件数组由调用方传入，计数由调用方控制）。
async function projectBaseline(record, events) {
  const visible = [];
  const transmissions = { streamedToolCallIdsWithInput: new Set() };
  let pending;
  const flushedFirst = new Set();
  const lastFlushAt = new Map();
  const pushMapped = (event) => {
    if (shouldHideProtocolSessionEvent(event)) return;
    if (!shouldExposeSessionEventToProtocol(event)) return;
    const protocolSeq = assignSeq(record, event);
    const mappedEvent = mapSessionEventForProtocol(event, undefined, { seq: protocolSeq });
    if (!mappedEvent) return;
    visible.push(omitDuplicate(event, mappedEvent, transmissions));
  };
  const flush = () => {
    if (!pending) return;
    lastFlushAt.set(pending.batchKey, pending.updatedAtMs);
    const payload = asRecord(pending.event.payload);
    pushMapped({ ...pending.event, payload: { ...payload, delta: pending.delta } });
    pending = undefined;
  };
  const resetBatch = () => {
    flush();
    flushedFirst.clear();
    lastFlushAt.clear();
  };
  for (const event of events) {
    if (shouldHideProtocolSessionEvent(event) || !shouldExposeSessionEventToProtocol(event)) {
      resetBatch();
      pushMapped(event);
      continue;
    }
    const info = readDeltaInfo(event);
    if (info) {
      if (pending && pending.batchKey !== info.batchKey) flush();
      pending =
        pending && pending.batchKey === info.batchKey
          ? {
              batchKey: info.batchKey,
              delta: pending.delta + info.delta,
              event,
              kind: info.kind,
              maxChars: info.maxChars,
              startedAtMs: pending.startedAtMs,
              updatedAtMs: info.timestampMs,
            }
          : {
              batchKey: info.batchKey,
              delta: info.delta,
              event,
              kind: info.kind,
              maxChars: info.maxChars,
              startedAtMs: info.timestampMs,
              updatedAtMs: info.timestampMs,
            };
      if (flushedFirst.has(info.batchKey) === false) {
        // shouldFlushFirstDelta 在生产代码恒为 true（含三种 kind 已在 readDeltaInfo 内筛选）。
        flush();
        flushedFirst.add(info.batchKey);
        continue;
      }
      const intervalMs =
        pending.kind === "tool_input_delta" ? INTERVAL_TOOL_MS : INTERVAL_TEXT_MS;
      const lastFlush = lastFlushAt.get(pending.batchKey);
      if (
        pending.delta.length >= pending.maxChars ||
        (lastFlush !== undefined && pending.updatedAtMs - lastFlush >= intervalMs)
      ) {
        flush();
      }
      continue;
    }
    resetBatch();
    pushMapped(event);
  }
  flush();
  return visible;
}

async function baselineGetProtocolEventSeq(harness) {
  const events = await harness.record.eventStore.getEvents(SESSION_ID);
  await projectBaseline(harness.record, events);
  return seqState(harness.record).lastSeq;
}
async function baselineRewindEvents(harness) {
  const events = await harness.record.eventStore.getEvents(SESSION_ID);
  return events.filter((event) => event.type === SessionEventType.RewindTriggered);
}
async function baselineUsageEvents(harness) {
  const events = await harness.record.eventStore.getEvents(SESSION_ID);
  return events.filter((event) => event.type === SessionEventType.ModelComplete);
}
async function baselineMessages(harness) {
  return harness.context.deps.sessionStore.messages({ sessionID: SESSION_ID });
}
function baselineActiveMessages(messages) {
  // fixture 无 rewind 事件、无 session.revert：活动分支投影恒等。
  return messages;
}

async function baselineFullSnapshot(harness) {
  const record = harness.record;
  const [eventSeq, persistedMessages, rewindEvents, persistedContextUsageBreakdownEvents] =
    await Promise.all([
      baselineGetProtocolEventSeq(harness),
      baselineMessages(harness),
      baselineRewindEvents(harness),
      baselineUsageEvents(harness),
    ]);
  const messages = baselineActiveMessages(persistedMessages);
  return buildSessionSnapshot({
    app: record.app,
    eventSeq,
    fallbackCreatedAt: record.createdAt,
    fallbackUpdatedAt: record.updatedAt,
    messages,
    modelAvailability: "current",
    persistedContextUsageBreakdownEvents,
    persistedGoalVerificationEvents: [],
    session: buildSession(),
    slashCommandOptions: {
      dynamicWorkflowEnabled: false,
      env: process.env,
    },
    stateRevision: record.stateRevision,
    target: GOAL,
    todos: [],
    workspace: record.workspace,
  });
}

async function baselineIndexResync(harness) {
  // 旧回源：完整 readSession 对应装配 + 搜索文本（buildSearchableTextFromSnapshot 同算法）。
  const snapshot = await baselineFullSnapshot(harness);
  const searchable = searchableTextFromMessages(snapshot.messages, snapshot.projection.target);
  return { snapshot, searchable };
}

// 与 syncer buildSearchableTextFromSnapshot / FromMessages 同算法逐段复刻（含常量）。
const TASK_SEARCH_TEXT_MAX_CHARS = 200_000;
function searchableTextFromMessages(messages, target) {
  const parts = [];
  let total = 0;
  for (const message of getZCodeUserVisibleMessages(messages, { target })) {
    const textParts = message.parts.filter((part) => part.type === "text");
    if (textParts.length === 0) continue;
    const chosen = message.info.role === "assistant" ? textParts.slice(-1) : textParts;
    for (const part of chosen) {
      const content = part.text.trim();
      if (!content) continue;
      parts.push(content);
      total += content.length;
      if (total >= TASK_SEARCH_TEXT_MAX_CHARS) break;
    }
    if (total >= TASK_SEARCH_TEXT_MAX_CHARS) break;
  }
  return parts.join("\n").slice(0, TASK_SEARCH_TEXT_MAX_CHARS);
}

// ── 改进版生产入口 ────────────────────────────────────────────────────────

async function improvedFullRead(harness) {
  return readSession(harness.context, { sessionId: SESSION_ID });
}
async function improvedIndexResync(harness) {
  const light = await readSessionIndexSnapshot(harness.context, { sessionId: SESSION_ID });
  // 轻量契约不再内嵌 messages（见 buildSessionIndexSnapshot）：搜索正文由存储窄查
  // 派生后经 indexFacts.searchableText 承载，与基线同算法结果逐字对比即等价证明。
  const searchable = light.indexFacts.searchableText;
  return { light, searchable };
}

// ── 编辑预览 fixture（注入慢 IO 假端口；无改造前后之分，只测当前成本）────

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function makePreviewHarness() {
  const wsRoot = join(process.cwd(), "bench-preview-ws");
  const files = new Map();
  const artifacts = new Map();
  const events = [];
  let readPaths = 0;

  const addCheckpoint = (checkpointId, messageId, fileRelPath, afterContent, beforeContent) => {
    const snapshotRef = `artifact://bench-${checkpointId}`;
    events.push({
      id: `evt-${checkpointId}`,
      type: SessionEventType.CheckpointCreated,
      sessionId: "sess-preview-bench",
      turnId: "turn-preview-bench",
      sequenceNumber: events.length + 1,
      timestamp: new Date(T0),
      payload: {
        checkpointId,
        messageId,
        targetMessageId: messageId,
        scope: RewindScope.Workspace,
        snapshotRef,
        diffRef: snapshotRef,
        fileCount: 1,
      },
    });
    artifacts.set(
      snapshotRef,
      stringifyWorkspaceCheckpointArtifact(
        { content: afterContent, filePath: fileRelPath, originalFile: beforeContent, structuredPatch: [] },
        { toolCallId: `call-${checkpointId}`, toolName: "Write" },
      ),
    );
  };

  for (let index = 0; index < PREVIEW_FILES; index += 1) {
    const rel = `src/bench-${index}.ts`;
    const after = makeText(4_000, index % 4);
    addCheckpoint(`cp-${index}`, "msg-preview-target", rel, after, `before-${index}`);
    files.set(join(wsRoot, rel), after);
  }

  const runtime = {
    sessionId: "sess-preview-bench",
    workspaceRoot: wsRoot,
    rootTraceContext: { traceId: "trace-preview-bench", turnId: "turn-preview-bench" },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    eventStore: {
      getEvents: async () => events,
      // 与生产 eventsByType 同口径的内存等价实现，仅供 bench fixture。
      eventsByType: async (_sessionId, types) => {
        const wanted = new Set(types);
        return events.filter((event) => wanted.has(event.type));
      },
    },
    artifactStore: {
      readToolResultArtifact: async ({ uri }) => {
        await delay(PREVIEW_IO_DELAY_MS);
        const content = artifacts.get(uri);
        if (content === undefined) throw new Error(`artifact not found: ${uri}`);
        return { content };
      },
    },
    fileSystemPort: {
      readTextFile: async ({ path }) => {
        readPaths += 1;
        await delay(PREVIEW_IO_DELAY_MS);
        const content = files.get(path);
        if (content === undefined) {
          throw new FileSystemPortError({ code: "not_found", path, message: `not found: ${path}` });
        }
        return { content };
      },
    },
  };
  return { runtime, readPaths: () => readPaths };
}

// ── 计时基础设施 ──────────────────────────────────────────────────────────

function resetSeqState(harness) {
  harness.record.protocolEventSequences.clear();
  harness.record.protocolToolInputTransmissions.clear();
}

function percentile(sorted, p) {
  if (sorted.length === 0) return Number.NaN;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function stats(samples) {
  const sorted = [...samples].map((s) => s.ms).sort((a, b) => a - b);
  return {
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    min: sorted[0],
    max: sorted[sorted.length - 1],
    n: samples.length,
  };
}

function eventLoopBlocker() {
  // 每 10ms 期望唤醒一次；实际唤醒晚于期望即视为一次阻塞样本（粗粒度代理）。
  let maxDelay = 0;
  let stopped = false;
  let expected = performance.now() + 10;
  const timer = setInterval(() => {
    const now = performance.now();
    const delayMs = now - expected;
    if (delayMs > maxDelay) maxDelay = delayMs;
    expected = now + 10;
    if (stopped) clearInterval(timer);
  }, 10);
  timer.unref?.();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
      return maxDelay;
    },
  };
}

async function runOnce(fn, harness) {
  if (harness) harness.resetCounters();
  const blocker = eventLoopBlocker();
  const heapBefore = process.memoryUsage().heapUsed;
  const started = performance.now();
  const result = await fn();
  const ms = performance.now() - started;
  const blockMs = blocker.stop();
  const heapAfter = process.memoryUsage().heapUsed;
  return { ms, blockMs, heapDeltaKb: (heapAfter - heapBefore) / 1024, result };
}

// 每场景：预热（改进版×2、基线×1，不计入样本）后交替正式样本。
async function benchPair({ improvedFn, baselineFn, harness, improvedHarness }) {
  const impHarness = improvedHarness ?? harness;
  const baseHarness = harness;
  // 预热
  for (let index = 0; index < 2; index += 1) {
    if (impHarness) resetSeqState(impHarness);
    await runOnce(() => improvedFn(), impHarness);
  }
  if (baseHarness) resetSeqState(baseHarness);
  await runOnce(() => baselineFn(), baseHarness);

  const improved = [];
  const baseline = [];
  for (let round = 0; round < SAMPLES; round += 1) {
    const improvedFirst = round % 2 === 0;
    const order = improvedFirst
      ? [
          ["improved", improvedFn, impHarness],
          ["baseline", baselineFn, baseHarness],
        ]
      : [
          ["baseline", baselineFn, baseHarness],
          ["improved", improvedFn, impHarness],
        ];
    for (const [kind, fn, h] of order) {
      if (h) resetSeqState(h);
      const sample = await runOnce(fn, h);
      (kind === "improved" ? improved : baseline).push(sample);
    }
  }
  return { improved, baseline };
}

function bytesOf(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

// ── 主流程 ────────────────────────────────────────────────────────────────

async function main() {
  const messages = buildMessages(MESSAGE_COUNT);
  const events = buildEvents(EVENT_COUNT);
  const harness = makeHarness({ messages, events });
  await harness.seedPromise;

  const rows = [];
  const details = [];

  function report(title, { improved, baseline, improvedBytes, baselineBytes, note }) {
    const imp = stats(improved);
    const base = stats(baseline);
    const reduction = base.p50 > 0 ? 1 - imp.p50 / base.p50 : Number.NaN;
    const speedup = imp.p50 > 0 ? base.p50 / imp.p50 : Number.NaN;
    const impBlock = Math.max(...improved.map((s) => s.blockMs));
    const baseBlock = Math.max(...baseline.map((s) => s.blockMs));
    const impHeap = Math.max(...improved.map((s) => s.heapDeltaKb));
    const baseHeap = Math.max(...baseline.map((s) => s.heapDeltaKb));
    rows.push({
      title,
      impP50: imp.p50,
      impP95: imp.p95,
      baseP50: base.p50,
      baseP95: base.p95,
      reduction,
      speedup,
      n: SAMPLES,
      impBlock,
      baseBlock,
      impHeap,
      baseHeap,
      improvedBytes,
      baselineBytes,
      note,
    });
    details.push(
      `【${title}】基线样本(ms)=${baseline.map((s) => ROUND2(s.ms)).join(", ")}｜改进样本(ms)=${improved.map((s) => ROUND2(s.ms)).join(", ")}`,
    );
  }

  // 场景 A：session/read 完整快照（基线 3 次事件读 vs 改进 1 次共享材料）。
  {
    const { improved, baseline } = await benchPair({
      harness,
      improvedFn: () => improvedFullRead(harness),
      baselineFn: () => baselineFullSnapshot(harness),
    });
    // 字节在代表样本上测（取各组第一样本结果重跑一次不计样本，只为报告）。
    resetSeqState(harness);
    const baseResult = await baselineFullSnapshot(harness);
    resetSeqState(harness);
    const impResult = await improvedFullRead(harness);
    report("session/read 完整快照", {
      improved,
      baseline,
      baselineBytes: bytesOf(baseResult),
      improvedBytes: bytesOf(impResult),
      note: "基线3次事件读 vs 改进1次共享；差异主要来自 getEvents 拷贝与两次过滤",
    });
  }

  // 场景 B：任务索引回源端到端（基线完整快照+搜索文本 vs 改进轻量契约+搜索文本）。
  {
    const { improved, baseline } = await benchPair({
      harness,
      improvedFn: () => improvedIndexResync(harness),
      baselineFn: () => baselineIndexResync(harness),
    });
    resetSeqState(harness);
    const baseResult = await baselineIndexResync(harness);
    const impResult = await improvedIndexResync(harness);
    report("任务索引回源端到端", {
      improved,
      baseline,
      baselineBytes: bytesOf(baseResult.snapshot) + Buffer.byteLength(baseResult.searchable, "utf8"),
      improvedBytes: bytesOf(impResult.light) + Buffer.byteLength(impResult.searchable, "utf8"),
      note: "基线走完整快照（含图片内联/slash扫描/模型枚举）vs 改进轻量契约（同搜索文本算法）",
    });
    // 计数证据：两条路径的 representational 差异
    harness.resetCounters();
    await baselineIndexResync(harness);
    const baseCounters = { ...harness.counters, getEventsCalls: harness.getEventsCalls() };
    harness.resetCounters();
    await improvedIndexResync(harness);
    const impCounters = { ...harness.counters, getEventsCalls: harness.getEventsCalls() };
    details.push(
      `【任务索引计数】基线 artifact=${baseCounters.artifactReads} modelList=${baseCounters.modelListCalls} currentModelOption=${baseCounters.currentModelOptionCalls} getEvents=${baseCounters.getEventsCalls}｜改进 artifact=${impCounters.artifactReads} modelList=${impCounters.modelListCalls} currentModelOption=${impCounters.currentModelOptionCalls} getEvents=${impCounters.getEventsCalls}`,
    );
    details.push(
      `【搜索文本等价】基线长度=${baseResult.searchable.length} 改进长度=${impResult.searchable.length} 逐字相等=${baseResult.searchable === impResult.searchable}`,
    );
  }

  // 场景 C：编辑预览（当前实现，注入慢 IO；只有改进版一列，基线列复用同一实现作对照口径）。
  {
    const previewHarness = makePreviewHarness();
    const previewFn = () =>
      previewWorkspaceFileRewind.call(previewHarness.runtime, { targetMessageIds: ["msg-preview-target"] });
    // 预热 2 次
    await previewFn();
    await previewFn();
    const samples = [];
    let lastResult;
    for (let index = 0; index < SAMPLES; index += 1) {
      const sample = await runOnce(previewFn, null);
      samples.push(sample);
      lastResult = sample.result;
    }
    const s = stats(samples);
    const block = Math.max(...samples.map((x) => x.blockMs));
    const heap = Math.max(...samples.map((x) => x.heapDeltaKb));
    rows.push({
      title: "编辑预览（当前串行实现）",
      impP50: s.p50,
      impP95: s.p95,
      baseP50: Number.NaN,
      baseP95: Number.NaN,
      reduction: Number.NaN,
      speedup: Number.NaN,
      n: SAMPLES,
      impBlock: block,
      baseBlock: Number.NaN,
      impHeap: heap,
      baseHeap: Number.NaN,
      improvedBytes: bytesOf(lastResult),
      baselineBytes: null,
      note: `慢IO=${PREVIEW_IO_DELAY_MS}ms×${PREVIEW_FILES}文件×2读（artifact+当前文件）串行；readTextFile累计=${previewHarness.readPaths()}`,
    });
    details.push(
      `【编辑预览】样本(ms)=${samples.map((x) => ROUND2(x.ms)).join(", ")} safe=${lastResult.safeFiles.length} unsafe=${lastResult.unsafeFiles.length} canApply=${lastResult.canApply}`,
    );
  }

  // ── 报告 ──────────────────────────────────────────────────────────────
  const cpu = (await import("node:os")).cpus()[0];
  console.log("== 大会话读取基准（旧路径复刻 vs 当前生产入口） ==");
  console.log(
    `node ${process.version} | ${process.platform} ${process.arch} | ${cpu?.model ?? "unknown"} × ${(await import("node:os")).cpus().length}`,
  );
  console.log(
    `fixture：消息=${MESSAGE_COUNT} 事件=${EVENT_COUNT} 图片每100轮1张（约64KB） 预览文件=${PREVIEW_FILES} 慢IO延迟=${PREVIEW_IO_DELAY_MS}ms 样本=${SAMPLES}（预热不计入）`,
  );
  console.log("时间单位 ms（P50/P95，wall-clock 含 GC/JIT 噪声）\n");

  const nameWidth = 22;
  console.log(
    "场景".padEnd(nameWidth) +
      "旧 P50".padStart(10) +
      "旧 P95".padStart(10) +
      "新 P50".padStart(10) +
      "新 P95".padStart(10) +
      "下降 P50".padStart(10) +
      "样本".padStart(8),
  );
  for (const row of rows) {
    const fmt = (value) => (Number.isFinite(value) ? value.toFixed(1) : "—").padStart(10);
    const reduction = Number.isFinite(row.reduction)
      ? `${(row.reduction * 100).toFixed(1)}%`.padStart(10)
      : "—".padStart(10);
    console.log(
      row.title.padEnd(nameWidth) +
        fmt(row.baseP50) +
        fmt(row.baseP95) +
        fmt(row.impP50) +
        fmt(row.impP95) +
        reduction +
        String(row.n).padStart(8),
    );
    console.log(
      `  阻塞max 旧=${Number.isFinite(row.baseBlock) ? ROUND2(row.baseBlock) : "—"} 新=${ROUND2(row.impBlock)}ms｜堆增量max 旧=${Number.isFinite(row.baseHeap) ? Math.round(row.baseHeap) : "—"} 新=${Math.round(row.impHeap)}KB｜响应字节 旧=${row.baselineBytes ?? "—"} 新=${row.improvedBytes}｜${row.note}`,
    );
  }

  console.log("\n--- 每样本耗时（ms）---");
  for (const line of details) console.log(line);

  const indexRow = rows.find((row) => row.title.startsWith("任务索引"));
  console.log("\n--- 判定 ---");
  console.log(
    `任务索引回源端到端中位数下降：${Number.isFinite(indexRow?.reduction) ? `${(indexRow.reduction * 100).toFixed(1)}%` : "—"}（方案建议预算 ≥50%，且改进版不内联图片、不扫描命令目录，见计数行）`,
  );
  console.log(
    "session/read 端到端只作参考披露（事件材料 3→1 是计数证据）；其余慢点（消息映射、图片内联、命令发现）仍在完整快照内，见数值。",
  );
  console.log(
    "编辑预览为当前串行实现成本（无改造对照）；若串行 IO 等待占端到端主导，则阶段 4.3 条件项成立，否则不启动。",
  );
  console.log(
    "口径：下降比例 = 1 - new/old；预热分开、交替取样；每场景样本数见上表（P95 在小样本下仅作参考，须披露样本量）。",
  );
}

await main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
