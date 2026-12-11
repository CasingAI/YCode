import assert from "node:assert/strict";
import test from "node:test";
import {
  HISTORY_LIST_TOOL_NAME,
  HISTORY_READ_TOOL_NAME,
  HISTORY_SEARCH_TOOL_NAME,
  HistoryListOutputSchema,
  HistoryReadOutputSchema,
  HistorySearchOutputSchema,
  type MessageWithParts,
  type MessageSemantics,
  type SessionId,
  type SessionInfo,
  type IsolatedHistoryJob,
  type IsolatedHistoryJobResult,
  type SessionStorePort,
  type ToolExecutionContext,
  type UserMessageInfo,
  type AssistantMessageInfo,
} from "@zcode/contracts";
import { ToolRegistryImpl } from "../src/tool/registry.js";
import { registerBuiltInTools } from "../src/tool/handlers/index.js";
import { historyListToolEntry } from "../src/tool/handlers/history-list.js";
import { historyReadToolEntry } from "../src/tool/handlers/history-read.js";
import { historySearchToolEntry } from "../src/tool/handlers/history-search.js";
import {
  AI_HISTORY_SEARCH_SESSION_ID_PREFIX,
  buildTurns,
  countToolCalls,
  isHiddenHistorySession,
  makeSnippet,
  parseHistoryKeywords,
  renderTurnsPage,
  wantMessage,
} from "../src/session-history/session-history.js";

const DAY_MS = 86_400_000;

// -----------------------------------------------
// 测试数据构造
// -----------------------------------------------

let seq = 0;

function userTurn(
  text: string,
  opts: {
    origin?: "real_user" | "system";
    kind?: MessageSemantics["kind"];
    visibility?: "visible" | "hidden";
    at?: number;
  } = {},
): MessageWithParts {
  const id = `msg_u${++seq}`;
  return {
    info: {
      id,
      sessionID: "sess_test" as SessionId,
      role: "user",
      time: { created: opts.at ?? 1_700_000_000_000 },
      semantics: {
        origin: opts.origin ?? "real_user",
        kind: opts.kind ?? "user_prompt",
        uiVisibility: "visible",
        providerVisibility: "visible",
        transcriptVisibility: opts.visibility ?? "visible",
      },
    } as UserMessageInfo,
    parts: [{ id: `part_${id}`, sessionID: "sess_test" as SessionId, messageID: id, type: "text", text }],
  };
}

function assistantTurn(text: string, at = 1_700_000_000_000): MessageWithParts {
  const id = `msg_a${++seq}`;
  return {
    info: {
      id,
      sessionID: "sess_test" as SessionId,
      role: "assistant",
      time: { created: at },
      semantics: {
        origin: "agent_runtime",
        kind: "assistant_response",
        uiVisibility: "visible",
        providerVisibility: "visible",
        transcriptVisibility: "visible",
      },
    } as AssistantMessageInfo,
    parts: [{ id: `part_${id}`, sessionID: "sess_test" as SessionId, messageID: id, type: "text", text }],
  };
}

function sessionInfo(id: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: id as SessionId,
    projectID: "proj_test",
    taskType: "interactive",
    slug: id,
    directory: "/tmp/proj",
    title: "",
    version: "test",
    time: { created: 1_700_000_000_000, updated: 1_700_000_000_000 },
    ...overrides,
  } as SessionInfo;
}

/** 按 historyTextMessages 契约投影：片段只剩 text、无文本片段的消息缺席。 */
function projectTextOnly(messages: readonly MessageWithParts[]): MessageWithParts[] {
  return messages
    .map((row) => ({ info: row.info, parts: row.parts.filter((part) => part.type === "text") }))
    .filter((row) => row.parts.length > 0);
}

function stubStore(
  sessions: SessionInfo[],
  messagesBySession: Record<string, MessageWithParts[]>,
  counts?: Record<string, number>,
): SessionStorePort {
  return {
    listSessions: async () => sessions,
    getSession: async (sessionID: SessionId) => sessions.find((s) => s.id === sessionID) ?? null,
    messages: async ({ sessionID }: { sessionID: SessionId }) => messagesBySession[sessionID] ?? [],
    // 超大会话治理后窄读为必备能力（见 session-history-tools.md）：替身以纯函数
    // 投影模拟仓储窄读，坐标与全量路径逐字一致（仓储实现由 adapters 差分测试钉住）。
    historyTextMessages: async ({ sessionIDs }: { sessionIDs: SessionId[] }) =>
      Object.fromEntries(
        sessionIDs
          .filter((id) => id in messagesBySession)
          .map((id) => [id, projectTextOnly(messagesBySession[id])]),
      ),
    historyTextPage: async (input: {
      sessionID: SessionId;
      role: "assistant" | "user" | "both";
      fromSegment?: number | null;
      offset?: number;
      maxChars?: number;
    }) => {
      const messages = messagesBySession[input.sessionID] ?? [];
      const turns = buildTurns(messages, input.role);
      // renderTurnsPage 在 fromSegment 越界时会直接抛错；仓储窄读契约要求先返回
      // 真实段数由装配层判定越界，故越界时返回空页携带真实 totalSegments。
      const fromSegment = input.fromSegment ?? null;
      if (fromSegment !== null && (fromSegment < 1 || fromSegment > turns.length)) {
        return {
          content: "",
          totalSegments: turns.length,
          totalChars: 0,
          toolCallCount: countToolCalls(messages),
          startOffset: 0,
          endOffset: 0,
          nextOffset: null,
          viaSegment: fromSegment,
        };
      }
      const page = renderTurnsPage(
        turns,
        {
          offset: input.offset ?? 0,
          maxChars: input.maxChars ?? 24000,
          fromSegment: input.fromSegment ?? null,
        },
        countToolCalls(messages),
      );
      return {
        content: page.content,
        totalSegments: page.totalSegments,
        totalChars: page.totalChars,
        toolCallCount: page.toolCallCount,
        startOffset: page.startOffset,
        endOffset: page.endOffset,
        nextOffset: page.nextOffset,
        viaSegment: page.viaSegment,
      };
    },
    ...(counts
      ? {
          sessionMessageCounts: async ({ sessionIDs }: { sessionIDs: SessionId[] }) =>
            Object.fromEntries(sessionIDs.filter((id) => id in counts).map((id) => [id, counts[id]])),
        }
      : {}),
  } as unknown as SessionStorePort;
}

function fakeContext(store: SessionStorePort | undefined): ToolExecutionContext {
  return {
    sessionStore: store,
    toolCallId: "call_1",
    abortSignal: new AbortController().signal,
    sessionId: "sess_current",
  } as unknown as ToolExecutionContext;
}

// -----------------------------------------------
// 注册与元数据
// -----------------------------------------------

test("三个 History 工具 always-on 注册，只读免审批", () => {
  const registry = new ToolRegistryImpl();
  registerBuiltInTools(registry);
  for (const name of [HISTORY_LIST_TOOL_NAME, HISTORY_READ_TOOL_NAME, HISTORY_SEARCH_TOOL_NAME]) {
    const metadata = registry.getMetadata(name);
    assert.ok(metadata, `${name} 应注册`);
    assert.equal(metadata.readOnly, true);
    assert.equal(metadata.needsApproval, false);
  }
});

test("三个 entry 的权限与预算同档（session.history.read / low / 免审批）", () => {
  for (const entry of [historyListToolEntry, historyReadToolEntry, historySearchToolEntry]) {
    assert.equal(entry.permission?.permission, "session.history.read");
    assert.equal(entry.permission?.needsApproval, false);
    assert.equal(entry.metadata.riskLevel, "low");
    assert.equal(entry.metadata.readOnly, true);
  }
});

// -----------------------------------------------
// wantMessage / buildTurns
// -----------------------------------------------

test("wantMessage 过滤矩阵：role、timeline 事件、隐藏正文、非真实用户", () => {
  const realUser = userTurn("我说的话").info;
  const systemUser = userTurn("hook 注入", { origin: "system" }).info;
  const timeline = userTurn("模型切换", { kind: "timeline_event" }).info;
  const hidden = userTurn("系统提醒", { visibility: "hidden" }).info;
  const assistant = assistantTurn("模型回答").info;

  for (const role of ["assistant", "user", "both"] as const) {
    assert.equal(wantMessage(systemUser, role), false, `origin=system 的 user 消息在 role=${role} 下都不可见`);
    assert.equal(wantMessage(timeline, role), false, `timeline_event 在 role=${role} 下都不可见`);
    assert.equal(wantMessage(hidden, role), false, `transcriptVisibility=hidden 在 role=${role} 下都不可见`);
  }
  assert.equal(wantMessage(realUser, "user"), true);
  assert.equal(wantMessage(realUser, "both"), true);
  assert.equal(wantMessage(realUser, "assistant"), false);
  assert.equal(wantMessage(assistant, "assistant"), true);
  assert.equal(wantMessage(assistant, "both"), true);
  assert.equal(wantMessage(assistant, "user"), false);
});

test("buildTurns：同消息多 text part 用 \\n 拼接，空文本与非 text part 剔除", () => {
  const multi = userTurn("第一段");
  multi.parts.push({
    id: "part_extra",
    sessionID: "sess_test" as SessionId,
    messageID: multi.info.id,
    type: "text",
    text: "第二段",
  });
  const withNoise = assistantTurn("  ");
  withNoise.parts.push({
    id: "part_tool",
    sessionID: "sess_test" as SessionId,
    messageID: withNoise.info.id,
    type: "tool",
    callID: "call_x",
    tool: "Read",
    state: { status: "completed", input: {}, output: "工具输出不进存档", title: "Read", metadata: {}, time: { start: 1, end: 2 } },
  } as never);

  const turns = buildTurns([multi, withNoise], "both");
  assert.equal(turns.length, 1);
  assert.equal(turns[0].text, "第一段\n第二段");
});

// -----------------------------------------------
// 段号坐标系与分页
// -----------------------------------------------

function threeTurns(): MessageWithParts[] {
  return [
    userTurn("first 用户问题", { at: 1_700_000_000_000 }),
    assistantTurn("second 模型回答 alpha", 1_700_000_000_001),
    userTurn("third 追问 beta", { at: 1_700_000_000_002 }),
  ];
}

test("坐标系一致性：search 命中段 N ≡ read(role=both, fromSegment=N) 的起始段", () => {
  const turns = buildTurns(threeTurns(), "both");
  const keywords = parseHistoryKeywords("alpha");
  const hitIndex = turns.findIndex((turn) => keywords.every((k) => turn.text.toLowerCase().includes(k)));
  const hitSegment = hitIndex + 1;

  const page = renderTurnsPage(turns, { offset: 0, maxChars: 0, fromSegment: hitSegment });
  assert.equal(page.viaSegment, hitSegment);
  assert.ok(page.content.startsWith(`[${hitSegment}]`), "fromSegment 落地页必须从命中段的开头开始");
  assert.ok(page.content.includes("alpha"));
});

test("renderTurnsPage：默认截断给 nextOffset，maxChars=0 仍有界分页，offset 越界有明确文案", () => {
  const turns = buildTurns(threeTurns(), "both");

  const paged = renderTurnsPage(turns, { offset: 0, maxChars: 10, fromSegment: null });
  assert.equal(paged.content.length, 10);
  assert.equal(paged.nextOffset, 10);
  assert.equal(paged.startOffset, 0);
  assert.equal(paged.endOffset, 10);

  const full = renderTurnsPage(turns, { offset: 0, maxChars: 0, fromSegment: null });
  assert.equal(full.totalSegments, 3);
  assert.equal(full.endOffset, full.totalChars);
  assert.equal(full.nextOffset, null);

  const beyond = renderTurnsPage(turns, { offset: full.totalChars + 100, maxChars: 10, fromSegment: null });
  assert.ok(beyond.content.includes("没有更多内容"));
  assert.equal(beyond.nextOffset, null);
});

test("renderTurnsPage：fromSegment 优先于 offset", () => {
  const turns = buildTurns(threeTurns(), "both");
  const viaOffset = renderTurnsPage(turns, { offset: 0, maxChars: 0, fromSegment: 2 });
  assert.equal(viaOffset.viaSegment, 2);
  assert.ok(viaOffset.content.startsWith("[2]"));
});

test("makeSnippet：压平换行并高亮关键词", () => {
  const snippet = makeSnippet("前文\n关键词命中\n后文", ["关键词"]);
  assert.ok(!snippet.includes("\n"));
  assert.ok(snippet.includes("【关键词】"));
  assert.equal(parseHistoryKeywords("  Alpha beta  ALPHA  ").join("|"), "alpha|beta");
});

// -----------------------------------------------
// HistoryList handler
// -----------------------------------------------

test("HistoryList：days / 子代理前缀 / workspace 子串 / limit 过滤", async () => {
  const now = Date.now();
  const sessions = [
    sessionInfo("sess_recent", { title: "YCode 修复", time: { created: now, updated: now - 2 * DAY_MS } }),
    sessionInfo("sess_old", { title: "旧会话", time: { created: now, updated: now - 30 * DAY_MS } }),
    sessionInfo("sess_subagent_1", { title: "子代理", time: { created: now, updated: now - 1 * DAY_MS } }),
    sessionInfo("sess_other_dir", { directory: "/home/user/other", time: { created: now, updated: now - 3 * DAY_MS } }),
    sessionInfo("sess_fifth", { title: "第五个", time: { created: now, updated: now - 4 * DAY_MS } }),
  ];
  const output = HistoryListOutputSchema.parse(
    await historyListToolEntry.handler(
      { workspace: "ycode", limit: 2 },
      fakeContext(stubStore(sessions, {})),
    ),
  );
  assert.equal(output.status, "success");
  assert.deepEqual(output.sessions.map((s) => s.sessionId), ["sess_recent"]);
});

test("HistoryList：offset 分页不重叠、total/truncated 正确", async () => {
  const now = Date.now();
  const sessions = ["sess_a", "sess_b", "sess_c", "sess_d"].map((id) =>
    sessionInfo(id, { time: { created: now, updated: now } }),
  );
  const first = HistoryListOutputSchema.parse(
    await historyListToolEntry.handler({ limit: 2 }, fakeContext(stubStore(sessions, {}))),
  );
  assert.equal(first.total, 4);
  assert.equal(first.offset, 0);
  assert.equal(first.truncated, true);
  assert.deepEqual(first.sessions.map((s) => s.sessionId), ["sess_a", "sess_b"]);

  const second = HistoryListOutputSchema.parse(
    await historyListToolEntry.handler({ limit: 2, offset: 2 }, fakeContext(stubStore(sessions, {}))),
  );
  assert.equal(second.total, 4);
  assert.equal(second.offset, 2);
  assert.equal(second.truncated, false);
  assert.deepEqual(second.sessions.map((s) => s.sessionId), ["sess_c", "sess_d"]);

  const beyond = HistoryListOutputSchema.parse(
    await historyListToolEntry.handler({ limit: 2, offset: 10 }, fakeContext(stubStore(sessions, {}))),
  );
  assert.equal(beyond.sessions.length, 0);
  assert.equal(beyond.truncated, false);
  const text = historyListToolEntry.formatModelContent?.(beyond) ?? "";
  assert.ok(text.includes("offset 超出范围"));
});

test("HistoryList：默认 limit 截断被标记且文本给出续查指引", async () => {
  const now = Date.now();
  const sessions = ["sess_a", "sess_b", "sess_c"].map((id) =>
    sessionInfo(id, { time: { created: now, updated: now } }),
  );
  const output = HistoryListOutputSchema.parse(
    await historyListToolEntry.handler({ limit: 2 }, fakeContext(stubStore(sessions, {}))),
  );
  assert.equal(output.truncated, true);
  const text = historyListToolEntry.formatModelContent?.(output) ?? "";
  assert.ok(text.includes("第 1-2 个"));
  assert.ok(text.includes("共 3 个会话"));
  assert.ok(text.includes("offset=2"));

  const full = HistoryListOutputSchema.parse(
    await historyListToolEntry.handler({ limit: 10 }, fakeContext(stubStore(sessions, {}))),
  );
  assert.equal(full.truncated, false);
  const fullText = historyListToolEntry.formatModelContent?.(full) ?? "";
  assert.ok(fullText.includes("共 3 个会话"));
  assert.ok(!fullText.includes("还有更多"));
});

test("HistoryList：withSubagents=true 纳入子代理会话", async () => {
  const now = Date.now();
  const sessions = [
    sessionInfo("sess_main", { time: { created: now, updated: now - DAY_MS } }),
    sessionInfo("sess_subagent_1", { time: { created: now, updated: now - DAY_MS } }),
  ];
  const output = HistoryListOutputSchema.parse(
    await historyListToolEntry.handler({ withSubagents: true }, fakeContext(stubStore(sessions, {}))),
  );
  assert.equal(output.sessions.length, 2);
});

test("HistoryList：默认隐藏 AI 历史搜索一次性会话，withSubagents=true 纳入", async () => {
  const now = Date.now();
  const sessions = [
    sessionInfo("sess_main", { time: { created: now, updated: now - DAY_MS } }),
    sessionInfo(`${AI_HISTORY_SEARCH_SESSION_ID_PREFIX}abc`, {
      taskType: "ai_history_search",
      time: { created: now, updated: now - DAY_MS },
    }),
    // 仅 taskType 命中也应隐藏（id 前缀双重判定兜底）。
    sessionInfo("sess_plain_id", {
      taskType: "ai_history_search",
      time: { created: now, updated: now - DAY_MS },
    }),
  ];
  const hidden = HistoryListOutputSchema.parse(
    await historyListToolEntry.handler({}, fakeContext(stubStore(sessions, {}))),
  );
  assert.deepEqual(hidden.sessions.map((s) => s.sessionId), ["sess_main"]);

  const shown = HistoryListOutputSchema.parse(
    await historyListToolEntry.handler({ withSubagents: true }, fakeContext(stubStore(sessions, {}))),
  );
  assert.equal(shown.sessions.length, 3);
});

test("isHiddenHistorySession：子代理与 AI 搜索会话默认隐藏", () => {
  assert.equal(isHiddenHistorySession({ id: "sess_main" }, false), false);
  assert.equal(isHiddenHistorySession({ id: "sess_subagent_1" }, false), true);
  assert.equal(
    isHiddenHistorySession({ id: `${AI_HISTORY_SEARCH_SESSION_ID_PREFIX}abc` }, false),
    true,
  );
  assert.equal(isHiddenHistorySession({ id: "sess_x", taskType: "ai_history_search" }, false), true);
  assert.equal(isHiddenHistorySession({ id: "sess_subagent_1" }, true), false);
  assert.equal(
    isHiddenHistorySession({ id: `${AI_HISTORY_SEARCH_SESSION_ID_PREFIX}abc` }, true),
    false,
  );
});

test("HistoryList：messageCounts 在场补列、缺席降级省略", async () => {
  const now = Date.now();
  const sessions = [sessionInfo("sess_a", { time: { created: now, updated: now } })];
  const withCounts = HistoryListOutputSchema.parse(
    await historyListToolEntry.handler({}, fakeContext(stubStore(sessions, {}, { sess_a: 7 }))),
  );
  assert.equal(withCounts.sessions[0].messageCount, 7);

  const withoutCounts = HistoryListOutputSchema.parse(
    await historyListToolEntry.handler({}, fakeContext(stubStore(sessions, {}))),
  );
  assert.equal(withoutCounts.sessions[0].messageCount, undefined);
});

test("HistoryList：默认排除已归档，includeArchived=true 才纳入", async () => {
  const now = Date.now();
  let seenIncludeArchived: boolean | undefined;
  const sessions = [
    sessionInfo("sess_active", { time: { created: now, updated: now } }),
    sessionInfo("sess_archived", {
      time: { created: now, updated: now, archived: now },
    }),
  ];
  const store = {
    listSessions: async (input: { includeArchived?: boolean }) => {
      seenIncludeArchived = input.includeArchived;
      // 模拟 SQLite 存储：缺省/传 false 即走 time_archived is null 过滤。
      if (!input.includeArchived) {
        return sessions.filter((s) => s.time.archived === undefined);
      }
      return sessions;
    },
    getSession: async (sessionID: SessionId) => sessions.find((s) => s.id === sessionID) ?? null,
    messages: async () => [],
  } as unknown as SessionStorePort;

  const hidden = HistoryListOutputSchema.parse(
    await historyListToolEntry.handler({}, fakeContext(store)),
  );
  assert.equal(seenIncludeArchived, false);
  assert.deepEqual(hidden.sessions.map((s) => s.sessionId), ["sess_active"]);
  assert.ok(hidden.scopeNote.includes("已排除已归档会话（如需包含请传 includeArchived=true）"));

  const shown = HistoryListOutputSchema.parse(
    await historyListToolEntry.handler({ includeArchived: true }, fakeContext(store)),
  );
  assert.equal(seenIncludeArchived, true);
  assert.deepEqual(shown.sessions.map((s) => s.sessionId), ["sess_active", "sess_archived"]);
  assert.ok(shown.scopeNote.includes("含已归档会话"));
});

// -----------------------------------------------
// HistoryRead handler
// -----------------------------------------------

test("HistoryRead：not_found / 端口缺席 ConfigurationError", async () => {
  const output = HistoryReadOutputSchema.parse(
    await historyReadToolEntry.handler(
      { sessionId: "sess_missing" },
      fakeContext(stubStore([], {})),
    ),
  );
  assert.equal(output.status, "not_found");

  await assert.rejects(
    () => historyReadToolEntry.handler({ sessionId: "sess_x" }, fakeContext(undefined)),
    /SessionStorePort is not configured/u,
  );
});

test("HistoryRead：默认 role=both，结构化分页字段与正文一致", async () => {
  const messages = [
    userTurn("用户的问题", { at: 1_700_000_000_000 }),
    assistantTurn("模型的回答", 1_700_000_000_001),
  ];
  const output = HistoryReadOutputSchema.parse(
    await historyReadToolEntry.handler(
      { sessionId: "sess_full" },
      fakeContext(stubStore([sessionInfo("sess_full", { title: "完整会话" })], { sess_full: messages })),
    ),
  );
  assert.equal(output.status, "success");
  assert.equal(output.role, "both");
  assert.equal(output.title, "完整会话");
  assert.equal(output.totalSegments, 2);
  assert.ok(output.content.includes("模型的回答"));
  assert.ok(output.content.includes("用户的问题"));
  assert.equal(output.page.nextOffset, null);
});

test("HistoryRead：省略 sessionId 时读 context.sessionId 会话", async () => {
  const messages = [
    userTurn("本会话的问题", { at: 1_700_000_000_000 }),
    assistantTurn("本会话的回答", 1_700_000_000_001),
  ];
  const output = HistoryReadOutputSchema.parse(
    await historyReadToolEntry.handler(
      {},
      fakeContext(stubStore([sessionInfo("sess_current", { title: "当前会话" })], { sess_current: messages })),
    ),
  );
  assert.equal(output.status, "success");
  assert.equal(output.sessionId, "sess_current");
  assert.equal(output.role, "both");
  assert.equal(output.totalSegments, 2);
  assert.ok(output.content.includes("本会话的问题"));
  assert.ok(output.content.includes("本会话的回答"));
});

test("HistoryRead：显式 role=assistant 仍只返回模型话", async () => {
  const messages = [
    userTurn("用户的问题", { at: 1_700_000_000_000 }),
    assistantTurn("模型的回答", 1_700_000_000_001),
  ];
  const output = HistoryReadOutputSchema.parse(
    await historyReadToolEntry.handler(
      { sessionId: "sess_full", role: "assistant" },
      fakeContext(stubStore([sessionInfo("sess_full")], { sess_full: messages })),
    ),
  );
  assert.equal(output.status, "success");
  assert.equal(output.role, "assistant");
  assert.equal(output.totalSegments, 1);
  assert.ok(output.content.includes("模型的回答"));
  assert.ok(!output.content.includes("用户的问题"));
});

test("HistoryRead：from_segment 越界返回 failed 且带范围文案", async () => {
  const output = HistoryReadOutputSchema.parse(
    await historyReadToolEntry.handler(
      { sessionId: "sess_full", role: "both", fromSegment: 9 },
      fakeContext(stubStore([sessionInfo("sess_full")], { sess_full: threeTurns() })),
    ),
  );
  assert.equal(output.status, "failed");
  assert.ok(output.error?.includes("超出范围"));
  assert.ok(output.error?.includes("共 3 段"));
});

test("HistoryRead：无正文会话 success 且 0 段（formatter 给提示）", async () => {
  const output = HistoryReadOutputSchema.parse(
    await historyReadToolEntry.handler(
      { sessionId: "sess_empty" },
      fakeContext(stubStore([sessionInfo("sess_empty")], { sess_empty: [] })),
    ),
  );
  assert.equal(output.status, "success");
  assert.equal(output.totalSegments, 0);
  const text = historyReadToolEntry.formatModelContent?.(output) ?? "";
  assert.ok(text.includes("没有符合条件的正文"));
});

test("HistoryRead：formatter 输出续读提示与标题", () => {
  const text = historyReadToolEntry.formatModelContent?.({
    status: "success",
    sessionId: "sess_full",
    role: "both",
    title: "某会话",
    totalSegments: 3,
    totalChars: 1000,
    toolCallCount: 7,
    page: { start: 0, end: 10, nextOffset: 10, viaSegment: null },
    content: "[1] 11-14 10:00 user\nhello",
  });
  assert.ok(text?.includes("《某会话》"));
  assert.ok(text?.includes("续读传 offset=10"));
  assert.ok(text?.includes("工具调用 7 次"));
});

// -----------------------------------------------
// 工具调用计数（会话级事实，不随 role 过滤变化）
// -----------------------------------------------

/** 给一条 message 挂上工具调用 part，模拟子代理做过的调查。 */
function withToolCalls(message: MessageWithParts, count: number): MessageWithParts {
  for (let i = 0; i < count; i++) {
    message.parts.push({
      id: `part_tool_${message.info.id}_${i}`,
      sessionID: "sess_test" as SessionId,
      messageID: message.info.id,
      type: "tool",
      callID: `call_${message.info.id}_${i}`,
      tool: "Bash",
      state: {
        status: "completed",
        input: { command: "ls" },
        output: "工具输出不进正文",
        title: "Bash",
        metadata: {},
        time: { start: 1, end: 2 },
      },
    } as never);
  }
  return message;
}

test("countToolCalls：数会话全部工具 part，不受 role 过滤影响", () => {
  const messages = [
    withToolCalls(userTurn("问题"), 2),
    withToolCalls(assistantTurn("回答"), 5),
  ];
  assert.equal(countToolCalls(messages), 7);
  assert.equal(countToolCalls([]), 0);
});

test("HistoryRead：模型可见文本带工具调用次数", async () => {
  const messages = [
    userTurn("用户的问题", { at: 1_700_000_000_000 }),
    withToolCalls(assistantTurn("模型的回答", 1_700_000_000_001), 12),
  ];
  const output = HistoryReadOutputSchema.parse(
    await historyReadToolEntry.handler(
      { sessionId: "sess_tools" },
      fakeContext(stubStore([sessionInfo("sess_tools")], { sess_tools: messages })),
    ),
  );
  assert.equal(output.status, "success");
  assert.equal(output.toolCallCount, 12);
  const text = historyReadToolEntry.formatModelContent?.(output) ?? "";
  assert.ok(text.includes("工具调用 12 次"));
});

test("HistoryRead：role=user 时正文为空但计数仍是全会话总数", async () => {
  const messages = [
    userTurn("用户的问题", { at: 1_700_000_000_000 }),
    withToolCalls(assistantTurn("模型的回答", 1_700_000_000_001), 3),
  ];
  const output = HistoryReadOutputSchema.parse(
    await historyReadToolEntry.handler(
      { sessionId: "sess_tools", role: "user" },
      fakeContext(stubStore([sessionInfo("sess_tools")], { sess_tools: messages })),
    ),
  );
  assert.equal(output.totalSegments, 1);
  assert.equal(output.toolCallCount, 3);
});

test("HistoryRead：纯工具调用会话无正文时，提示仍带工具调用次数", async () => {
  const messages = [withToolCalls(assistantTurn("开工第一句", 1_700_000_000_001), 56)];
  // 去掉 text part：子代理只做工具调用、没留下正文。
  messages[0].parts = messages[0].parts.filter((part) => part.type !== "text");
  const output = HistoryReadOutputSchema.parse(
    await historyReadToolEntry.handler(
      { sessionId: "sess_tools_only" },
      fakeContext(stubStore([sessionInfo("sess_tools_only")], { sess_tools_only: messages })),
    ),
  );
  assert.equal(output.totalSegments, 0);
  assert.equal(output.toolCallCount, 56);
  const text = historyReadToolEntry.formatModelContent?.(output) ?? "";
  assert.ok(text.includes("没有符合条件的正文"));
  assert.ok(text.includes("56 次工具调用"));
});

test("HistoryRead：无工具调用的会话计数为 0", async () => {
  const output = HistoryReadOutputSchema.parse(
    await historyReadToolEntry.handler(
      { sessionId: "sess_plain" },
      fakeContext(stubStore([sessionInfo("sess_plain")], { sess_plain: threeTurns() })),
    ),
  );
  assert.equal(output.toolCallCount, 0);
});

// -----------------------------------------------
// HistorySearch handler
// -----------------------------------------------

test("HistorySearch：段号按 both 口径编号，role=user 命中不改编号", async () => {
  const messages = threeTurns(); // 段1=user、段2=assistant、段3=user
  const now = Date.now();
  const store = stubStore(
    [sessionInfo("sess_search", { title: "搜索会话", time: { created: now, updated: now } })],
    { sess_search: messages },
  );

  const bothHits = HistorySearchOutputSchema.parse(
    await historySearchToolEntry.handler({ query: "alpha" }, fakeContext(store)),
  );
  assert.equal(bothHits.status, "success");
  assert.equal(bothHits.hits.length, 1);
  assert.equal(bothHits.hits[0].segment, 2);
  assert.ok(bothHits.hits[0].snippet.includes("【alpha】"));

  const userHits = HistorySearchOutputSchema.parse(
    await historySearchToolEntry.handler({ query: "beta", role: "user" }, fakeContext(store)),
  );
  assert.equal(userHits.hits.length, 1);
  assert.equal(userHits.hits[0].segment, 3, "role 过滤只影响命中，不影响段号");
  assert.equal(userHits.hits[0].role, "user");
});

test("HistorySearch：多关键词 AND、子代理默认排除、withSubagents 纳入", async () => {
  const now = Date.now();
  const sessions = [
    sessionInfo("sess_main", { time: { created: now, updated: now } }),
    sessionInfo("sess_subagent_1", { time: { created: now, updated: now } }),
  ];
  const messagesBySession = {
    sess_main: [assistantTurn("讨论 root cause 与修复方案")],
    sess_subagent_1: [assistantTurn("root cause 分析子任务")],
  };
  const store = stubStore(sessions, messagesBySession);

  const andMissing = HistorySearchOutputSchema.parse(
    await historySearchToolEntry.handler({ query: "root cause 修复杂项" }, fakeContext(store)),
  );
  assert.equal(andMissing.hits.length, 0);

  const defaultScope = HistorySearchOutputSchema.parse(
    await historySearchToolEntry.handler({ query: "root cause" }, fakeContext(store)),
  );
  assert.deepEqual(defaultScope.hits.map((h) => h.sessionId), ["sess_main"]);

  const withSub = HistorySearchOutputSchema.parse(
    await historySearchToolEntry.handler({ query: "root cause", withSubagents: true }, fakeContext(store)),
  );
  assert.deepEqual(withSub.hits.map((h) => h.sessionId), ["sess_main", "sess_subagent_1"]);
});

test("HistorySearch：默认排除 AI 历史搜索一次性会话", async () => {
  const now = Date.now();
  const searchSessionId = `${AI_HISTORY_SEARCH_SESSION_ID_PREFIX}abc`;
  const sessions = [
    sessionInfo("sess_main", { time: { created: now, updated: now } }),
    sessionInfo(searchSessionId, {
      taskType: "ai_history_search",
      time: { created: now, updated: now },
    }),
  ];
  const messagesBySession = {
    sess_main: [assistantTurn("讨论 root cause 与修复方案")],
    [searchSessionId]: [assistantTurn("root cause 搜索过程自己的记录")],
  };
  const store = stubStore(sessions, messagesBySession);

  const defaultScope = HistorySearchOutputSchema.parse(
    await historySearchToolEntry.handler({ query: "root cause" }, fakeContext(store)),
  );
  assert.deepEqual(defaultScope.hits.map((h) => h.sessionId), ["sess_main"]);
});

test("HistorySearch：指定会话不存在 → not_found；限定会话内搜索不套时间窗", async () => {
  const old = Date.now() - 90 * DAY_MS;
  const messages = [assistantTurn("很久以前的 root cause 记录", old)];
  const store = stubStore(
    [sessionInfo("sess_archive", { time: { created: old, updated: old } })],
    { sess_archive: messages },
  );

  const scoped = HistorySearchOutputSchema.parse(
    await historySearchToolEntry.handler(
      { query: "root cause", sessionId: "sess_archive" },
      fakeContext(store),
    ),
  );
  assert.equal(scoped.status, "success");
  assert.equal(scoped.hits.length, 1, "session 限定不受默认 days=90 时间窗影响");

  const missing = HistorySearchOutputSchema.parse(
    await historySearchToolEntry.handler(
      { query: "root cause", sessionId: "sess_missing" },
      fakeContext(store),
    ),
  );
  assert.equal(missing.status, "not_found");
});

test("HistorySearch：达到 limit 标记 truncated", async () => {
  const now = Date.now();
  const messages = [
    assistantTurn("root cause 一", 1),
    assistantTurn("root cause 二", 2),
    assistantTurn("root cause 三", 3),
  ];
  const output = HistorySearchOutputSchema.parse(
    await historySearchToolEntry.handler(
      { query: "root cause", limit: 2 },
      fakeContext(stubStore([sessionInfo("sess_many", { time: { created: now, updated: now } })], { sess_many: messages })),
    ),
  );
  assert.equal(output.hits.length, 2);
  assert.equal(output.truncated, true);
});

test("HistorySearch：offset 分页不重叠、total/offset/truncated 正确", async () => {
  const now = Date.now();
  const messages = [
    assistantTurn("root cause 一", 1),
    assistantTurn("root cause 二", 2),
    assistantTurn("root cause 三", 3),
  ];
  const storeOf = () =>
    stubStore(
      [sessionInfo("sess_many", { time: { created: now, updated: now } })],
      { sess_many: messages },
    );
  const first = HistorySearchOutputSchema.parse(
    await historySearchToolEntry.handler({ query: "root cause", limit: 2 }, fakeContext(storeOf())),
  );
  assert.equal(first.hits.length, 2);
  assert.equal(first.total, 3);
  assert.equal(first.offset, 0);
  assert.equal(first.truncated, true);

  const second = HistorySearchOutputSchema.parse(
    await historySearchToolEntry.handler(
      { query: "root cause", limit: 2, offset: 2 },
      fakeContext(storeOf()),
    ),
  );
  assert.equal(second.hits.length, 1);
  assert.equal(second.total, 3);
  assert.equal(second.offset, 2);
  assert.equal(second.truncated, false);
  // 两页命中不重叠。
  assert.notDeepEqual(
    second.hits.map((h) => h.snippet),
    first.hits.map((h) => h.snippet),
  );

  const beyond = HistorySearchOutputSchema.parse(
    await historySearchToolEntry.handler(
      { query: "root cause", limit: 2, offset: 10 },
      fakeContext(storeOf()),
    ),
  );
  assert.equal(beyond.hits.length, 0);
  assert.equal(beyond.total, 3);
  assert.equal(beyond.truncated, false);
});

test("HistorySearch：limit 无上限，想搜多少搜多少", async () => {
  const now = Date.now();
  const messages = [
    assistantTurn("root cause 一", 1),
    assistantTurn("root cause 二", 2),
    assistantTurn("root cause 三", 3),
  ];
  const output = HistorySearchOutputSchema.parse(
    await historySearchToolEntry.handler(
      { query: "root cause", limit: 1000 },
      fakeContext(stubStore([sessionInfo("sess_many", { time: { created: now, updated: now } })], { sess_many: messages })),
    ),
  );
  assert.equal(output.hits.length, 3);
  assert.equal(output.total, 3);
  assert.equal(output.truncated, false);
});

test("HistorySearch：默认排除已归档，includeArchived=true 才纳入并回告", async () => {
  const now = Date.now();
  let seenIncludeArchived: boolean | undefined;
  const sessions = [
    sessionInfo("sess_active", { time: { created: now, updated: now } }),
    sessionInfo("sess_archived", { time: { created: now, updated: now, archived: now } }),
  ];
  const messagesBySession = {
    sess_active: [assistantTurn("讨论 root cause 与修复方案")],
    sess_archived: [assistantTurn("归档里的 root cause 记录")],
  };
  const store = {
    listSessions: async (input: { includeArchived?: boolean }) => {
      seenIncludeArchived = input.includeArchived;
      if (!input.includeArchived) {
        return sessions.filter((s) => s.time.archived === undefined);
      }
      return sessions;
    },
    getSession: async (sessionID: SessionId) => sessions.find((s) => s.id === sessionID) ?? null,
    messages: async ({ sessionID }: { sessionID: SessionId }) => messagesBySession[sessionID] ?? [],
    historyTextMessages: async ({ sessionIDs }: { sessionIDs: SessionId[] }) =>
      Object.fromEntries(
        sessionIDs
          .filter((id) => id in messagesBySession)
          .map((id) => [id, projectTextOnly(messagesBySession[id])]),
      ),
  } as unknown as SessionStorePort;

  const hidden = HistorySearchOutputSchema.parse(
    await historySearchToolEntry.handler({ query: "root cause" }, fakeContext(store)),
  );
  assert.equal(seenIncludeArchived, false);
  assert.deepEqual(hidden.hits.map((h) => h.sessionId), ["sess_active"]);
  assert.ok(hidden.scopeNote.includes("已排除已归档会话（如需包含请传 includeArchived=true）"));

  const shown = HistorySearchOutputSchema.parse(
    await historySearchToolEntry.handler(
      { query: "root cause", includeArchived: true },
      fakeContext(store),
    ),
  );
  assert.equal(seenIncludeArchived, true);
  assert.deepEqual(shown.hits.map((h) => h.sessionId), ["sess_active", "sess_archived"]);
  assert.ok(shown.scopeNote.includes("含已归档会话"));
});

test("HistorySearch：scopeNote 报告实际扫描会话数与更新时间跨度，而非时间窗", async () => {
  const now = Date.now();
  const newer = now - 1 * DAY_MS;
  const older = now - 5 * DAY_MS;
  // 与 formatDaySpan 同口径的本地 MM-DD（跨年补年份），保证断言不随运行日期漂移。
  const fmt = (ms: number) => {
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, "0");
    const monthDay = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    return d.getFullYear() === new Date().getFullYear() ? monthDay : `${d.getFullYear()}-${monthDay}`;
  };
  const store = stubStore(
    [
      sessionInfo("sess_new", { time: { created: now, updated: newer } }),
      sessionInfo("sess_old", { time: { created: older, updated: older } }),
    ],
    {
      sess_new: [assistantTurn("root cause 记录")],
      sess_old: [assistantTurn("root cause 记录")],
    },
  );

  const output = HistorySearchOutputSchema.parse(
    await historySearchToolEntry.handler({ query: "root cause" }, fakeContext(store)),
  );
  assert.equal(output.hits.length, 2);
  assert.equal(output.scopeNote, `2 个会话 · 更新于 ${fmt(older)} ~ ${fmt(newer)} · 已排除已归档会话（如需包含请传 includeArchived=true）`);
});

test("HistorySearch：offset 分页不影响扫描，scopeNote 仍覆盖全部已扫会话", async () => {
  const now = Date.now();
  const store = stubStore(
    [
      sessionInfo("sess_new", { time: { created: now, updated: now - 1 * DAY_MS } }),
      sessionInfo("sess_old", { time: { created: now, updated: now - 2 * DAY_MS } }),
    ],
    {
      sess_new: [assistantTurn("root cause 一"), assistantTurn("root cause 二")],
      sess_old: [assistantTurn("root cause 三")],
    },
  );

  const output = HistorySearchOutputSchema.parse(
    await historySearchToolEntry.handler({ query: "root cause", limit: 2 }, fakeContext(store)),
  );
  assert.equal(output.truncated, true);
  assert.equal(output.total, 3);
  // offset 分页只切页不裁扫描：scopeNote 覆盖全部 2 个已扫会话。
  assert.match(output.scopeNote, /^2 个会话 · 更新于 /);
});

test("HistorySearch：候选为空时 scopeNote 回退报告时间窗", async () => {
  const output = HistorySearchOutputSchema.parse(
    await historySearchToolEntry.handler({ query: "root cause" }, fakeContext(stubStore([], {}))),
  );
  assert.equal(output.hits.length, 0);
  assert.equal(
    output.scopeNote,
    "最近 90 天 · 0 个会话 · 已排除已归档会话（如需包含请传 includeArchived=true）",
  );
});

test("HistorySearch：modelInstructions 教 Markdown 链接引用，不教指令块", () => {
  const instructions = (historySearchToolEntry.metadata.modelInstructions ?? []).join("\n");
  assert.ok(instructions.includes("[source excerpt](ycode://session/open?sessionId=<sessionId>&search=<encoded-excerpt>)"));
  assert.ok(!instructions.includes("zcode-session-citation"));
});

test("HistorySearch：modelInstructions 要求 search 整值 URL 查询编码，示例空格用 %20", () => {
  // 回归：旧说明教“空格无需编码”，模型直出的裸空格不是合法 CommonMark 行内链接，
  // 正文退化成 [文字](ycode://…) 原文。这里锁住提示词必须给出 %20 示例与 + 的编码规则。
  const instructions = (historySearchToolEntry.metadata.modelInstructions ?? []).join("\n");
  assert.match(instructions, /search=auth%20conclusion%20landed/);
  assert.match(instructions, /%2B/);
  assert.doesNotMatch(instructions, /spaces need no encoding|spaces in search do not need percent-encoding/);
  assert.doesNotMatch(instructions, /search=auth conclusion landed/);
});

test("HistorySearch display：结构化引用按命中顺序取前 N 条并独立限长", async () => {
  const { createHistoryDisplay } = await import("../src/tool/executor/history-display.js");
  const output = HistorySearchOutputSchema.parse(
    await historySearchToolEntry.handler({ query: "root cause" }, fakeContext(stubStore(
      [sessionInfo("sess_main", { title: "主会话", time: { created: Date.now(), updated: Date.now() } })],
      { sess_main: [assistantTurn("讨论 root cause 与修复方案")] },
    ))),
  );
  const display = createHistoryDisplay("HistorySearch", output);
  assert.ok(display && display.kind === "history_search");
  assert.equal(display.hitCount, 1);
  assert.ok(Array.isArray(display.citations) && display.citations.length === 1);
  assert.equal(display.citations[0]?.sessionId, "sess_main");
  assert.equal(display.citations[0]?.segment, 1);
  // 摘录带【】关键词高亮（makeSnippet 版式），含 root 与 cause 即正确。
  assert.ok(display.citations[0]?.snippet.includes("root"));
  assert.ok(display.citations[0]?.snippet.includes("cause"));
  // at 透传命中消息时间（assistantTurn 默认时间戳）。
  assert.equal(display.citations[0]?.at, 1700000000000);
});

test("HistorySearch display：无命中时 citations 字段缺席", async () => {
  const { createHistoryDisplay } = await import("../src/tool/executor/history-display.js");
  const display = createHistoryDisplay("HistorySearch", {
    status: "success",
    query: "nothing",
    scopeNote: "",
    hits: [],
    total: 0,
    offset: 0,
    truncated: false,
  });
  assert.ok(display && display.kind === "history_search");
  assert.equal(display.citations, undefined);
});

// -----------------------------------------------
// 隔离作业：有旁路方法时整次作业交出去
// -----------------------------------------------

function stubStoreWithIsolatedJob(
  run: (job: IsolatedHistoryJob) => IsolatedHistoryJobResult | Promise<IsolatedHistoryJobResult>,
): SessionStorePort {
  return {
    listSessions: async () => {
      throw new Error("listSessions should not run when isolated job is present");
    },
    getSession: async () => {
      throw new Error("getSession should not run when isolated job is present");
    },
    messages: async () => {
      throw new Error("messages should not run when isolated job is present");
    },
    runIsolatedHistoryJob: async (job) => run(job),
  } as unknown as SessionStorePort;
}

test("History 三件套：有 runIsolatedHistoryJob 时把整次作业交出去，不走内存循环", async () => {
  const listOutput: IsolatedHistoryJobResult = {
    kind: "list",
    output: {
      status: "success",
      scopeNote: "旁路清单",
      sessions: [],
      total: 0,
      offset: 0,
      truncated: false,
    },
  };
  const readOutput: IsolatedHistoryJobResult = {
    kind: "read",
    output: {
      status: "success",
      sessionId: "sess_current",
      role: "both",
      title: null,
      totalSegments: 0,
      totalChars: 0,
      toolCallCount: 0,
      page: { start: 0, end: 0, nextOffset: null, viaSegment: null },
      content: "",
    },
  };
  const searchOutput: IsolatedHistoryJobResult = {
    kind: "search",
    output: {
      status: "success",
      query: "alpha",
      scopeNote: "旁路检索",
      hits: [],
      total: 0,
      offset: 0,
      truncated: false,
    },
  };

  const seen: IsolatedHistoryJob["kind"][] = [];
  const store = stubStoreWithIsolatedJob((job) => {
    seen.push(job.kind);
    if (job.kind === "list") return listOutput;
    if (job.kind === "read") return readOutput;
    return searchOutput;
  });
  const context = fakeContext(store);

  const list = HistoryListOutputSchema.parse(await historyListToolEntry.handler({}, context));
  assert.equal(list.scopeNote, "旁路清单");

  const read = HistoryReadOutputSchema.parse(await historyReadToolEntry.handler({}, context));
  assert.equal(read.sessionId, "sess_current");

  const search = HistorySearchOutputSchema.parse(
    await historySearchToolEntry.handler({ query: "alpha" }, context),
  );
  assert.equal(search.scopeNote, "旁路检索");
  assert.deepEqual(seen, ["list", "read", "search"]);
});


// -----------------------------------------------
// HistorySearch SQL 下推（historyTextMessages + updatedSince）
// -----------------------------------------------

/** 带工具片段的消息：非文本片段不应影响命中与段号。 */
function assistantTurnWithToolPart(text: string, at = 1_700_000_000_000): MessageWithParts {
  const turn = assistantTurn(text, at);
  turn.parts.unshift({
    id: `part_tool_${++seq}`,
    sessionID: turn.info.sessionID,
    messageID: turn.info.id,
    type: "tool",
    state: { status: "completed", output: "root cause 工具输出", time: { start: at, end: at } },
  } as MessageWithParts["parts"][number]);
  return turn;
}

/** stubStore + 按 historyTextMessages 契约投影的假下推读（片段只剩 text、无文本的消息缺席）。 */
function stubStoreWithTextPushdown(
  sessions: SessionInfo[],
  messagesBySession: Record<string, MessageWithParts[]>,
): SessionStorePort {
  const base = stubStore(sessions, messagesBySession);
  return {
    ...base,
    historyTextMessages: async ({ sessionIDs }: { sessionIDs: SessionId[] }) =>
      Object.fromEntries(
        sessionIDs
          .filter((id) => id in messagesBySession)
          .map((id) => [
            id,
            messagesBySession[id]
              .map((row) => ({
                info: row.info,
                parts: row.parts.filter((part) => part.type === "text"),
              }))
              .filter((row) => row.parts.length > 0),
          ]),
      ),
  } as unknown as SessionStorePort;
}

test("HistorySearch：窄读路径输出与段号坐标一致，缺失窄读返回明确局部错误", async () => {
  const now = Date.now();
  const sessions = [
    sessionInfo("sess_main", { time: { created: now, updated: now } }),
    sessionInfo("sess_tools", { title: "工具会话", time: { created: now, updated: now } }),
  ];
  const messagesBySession: Record<string, MessageWithParts[]> = {
    sess_main: [assistantTurn("讨论 root cause 与修复方案")],
    // 工具片段在前、文本在后：下推路径剥掉工具片段后，段号必须与全文路径一致
    sess_tools: [assistantTurnWithToolPart("工具会话的 root cause 分析")],
  };
  const pushed = HistorySearchOutputSchema.parse(
    await historySearchToolEntry.handler(
      { query: "root cause" },
      fakeContext(stubStoreWithTextPushdown(sessions, messagesBySession)),
    ),
  );
  assert.equal(pushed.status, "success");
  assert.deepEqual(
    pushed.hits.map((h) => [h.sessionId, h.segment]),
    [["sess_main", 1], ["sess_tools", 1]],
  );

  // 缺失 historyTextMessages 的宿主不得回退逐会话全量读取，必须返回明确局部错误。
  const bare = {
    listSessions: async () => sessions,
    getSession: async (sessionID: SessionId) => sessions.find((s) => s.id === sessionID) ?? null,
    messages: async ({ sessionID }: { sessionID: SessionId }) => messagesBySession[sessionID] ?? [],
  } as unknown as SessionStorePort;
  const missing = HistorySearchOutputSchema.parse(
    await historySearchToolEntry.handler({ query: "root cause" }, fakeContext(bare)),
  );
  assert.equal(missing.status, "failed");
  assert.equal(missing.hits.length, 0);
  assert.ok(missing.error?.includes("historyTextMessages"), `错误文案应说明缺失能力：${missing.error}`);
});

test("HistorySearch：时间窗经 updatedSince 下推给 listSessions", async () => {
  const now = Date.now();
  const captured: Array<{ updatedSince?: number } | undefined> = [];
  const sessions = [sessionInfo("sess_new", { time: { created: now, updated: now } })];
  const base = stubStore(sessions, { sess_new: [assistantTurn("root cause")] });
  const store = {
    ...base,
    listSessions: async (input?: { updatedSince?: number }) => {
      captured.push(input);
      return sessions;
    },
  } as unknown as SessionStorePort;

  HistorySearchOutputSchema.parse(
    await historySearchToolEntry.handler({ query: "root cause", days: 7 }, fakeContext(store)),
  );
  const before = captured[0]?.updatedSince;
  assert.ok(before, "search 应传 updatedSince");
  assert.ok(
    Math.abs(before - (now - 7 * DAY_MS)) < 5_000,
    `updatedSince 应约等于 now-7d：${before}`,
  );

  HistorySearchOutputSchema.parse(
    await historySearchToolEntry.handler({ query: "root cause" }, fakeContext(store)),
  );
  assert.ok(
    Math.abs(captured[1]?.updatedSince! - (now - 90 * DAY_MS)) < 5_000,
    `缺省 days=90 也应下推：${captured[1]?.updatedSince}`,
  );
});

test("HistorySearch：批间取消，第二批不再读取", async () => {
  const now = Date.now();
  const sessionCount = 501; // 501 个候选 → 至少两批（500 + 1）
  const sessions = Array.from({ length: sessionCount }, (_, i) =>
    sessionInfo(`sess_bulk_${i}`, { time: { created: now, updated: now } }),
  );
  const controller = new AbortController();
  let readCalls = 0;
  const base = stubStore(sessions, {});
  const store = {
    ...base,
    historyTextMessages: async ({ sessionIDs }: { sessionIDs: SessionId[] }) => {
      readCalls += 1;
      if (readCalls === 1) controller.abort();
      return Object.fromEntries(sessionIDs.map((id) => [id, []]));
    },
  } as unknown as SessionStorePort;
  const context = {
    sessionStore: store,
    toolCallId: "call_cancel",
    abortSignal: controller.signal,
    sessionId: "sess_current",
  } as unknown as ToolExecutionContext;

  await assert.rejects(
    historySearchToolEntry.handler({ query: "root cause" }, context),
    (error: unknown) => error instanceof DOMException && error.name === "AbortError",
  );
  assert.equal(readCalls, 1, "中止后第二批不得开读");
});
