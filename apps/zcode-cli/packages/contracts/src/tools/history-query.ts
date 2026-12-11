// ============================================================
// History 查询装配 — List/Read/Search 的唯一扫描/过滤/分页实现
// ============================================================
// handler 内存回退与 SQLite 只读旁路工作线程共用。只依赖 HistoryStoreReads
//（SessionStorePort 的读子集），不认识 SQLite。坐标纯函数见 history-projection.ts。
// 详见 docs/specs/session-history-tools.md。

import type { SessionId } from "../interfaces/shared.js";
import type {
  HistoryTextPageFacts,
  ListSessionsInput,
  MessageWithParts,
  SessionInfo,
} from "../interfaces/session-store.port.js";
import {
  HISTORY_DEFAULT_LIST_DAYS,
  HISTORY_DEFAULT_MAX_CHARS,
  HISTORY_DEFAULT_SEARCH_DAYS,
  HISTORY_LIST_SESSION_SCAN_CAP,
  type HistoryListInput,
  type HistoryListOutput,
  type HistoryListScopeFacts,
  type HistoryReadInput,
  type HistoryReadOutput,
  type HistorySearchHit,
  type HistorySearchInput,
  type HistorySearchOutput,
  type HistorySessionSummary,
} from "./history.js";
import type { IsolatedHistoryJob, IsolatedHistoryJobResult } from "./history-isolated-job.js";
import {
  buildTurns,
  isHiddenHistorySession,
  makeSnippet,
  parseHistoryKeywords,
} from "./history-projection.js";

const DEFAULT_LIST_LIMIT = 20;
const DEFAULT_SEARCH_LIMIT = 20;
/** 跨会话搜索的正文批量读分组；与 adapters 的 historyTextMessages 分批上限一致。 */
const HISTORY_SEARCH_SESSION_BATCH = 500;

/** SessionStorePort 上 History 三件套真正用到的读方法。 */
export interface HistoryStoreReads {
  listSessions(input?: ListSessionsInput): Promise<SessionInfo[]>;
  getSession(sessionID: SessionId): Promise<SessionInfo | null>;
  messages(input: { sessionID: SessionId }): Promise<MessageWithParts[]>;
  sessionMessageCounts?(input: { sessionIDs: SessionId[] }): Promise<Record<string, number>>;
  /**
   * HistorySearch 的 SQL 下推读路径；缺席时返回明确局部错误，不回退逐会话
   * messages() 全量读取（超大会话治理，见 docs/specs/unbounded-history-read-inventory.md #2）。
   */
  historyTextMessages?(
    input: { sessionIDs: SessionId[] },
  ): Promise<Record<string, MessageWithParts[]>>;
  /**
   * HistoryRead 有界文本页读：按段游标只读 text 片段形成有界页，同时给出
   * 全文段数/字符数与会话工具调用总数；缺席时返回明确局部错误，不回退
   * messages() 全量读取（入口清单 #1）。
   */
  historyTextPage?(input: {
    sessionID: SessionId;
    role: "assistant" | "user" | "both";
    fromSegment?: number | null;
    offset?: number;
    maxChars?: number;
  }): Promise<HistoryTextPageFacts>;
}

export function throwIfHistoryQueryAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw new DOMException("History query aborted", "AbortError");
}

export function buildHistoryListScopeNote(input: HistoryListInput): string {
  const days = input.days ?? HISTORY_DEFAULT_LIST_DAYS;
  const withSubagents = input.withSubagents === true;
  const includeArchived = input.includeArchived === true;
  const workspace = input.workspace?.toLowerCase();
  return [
    `最近 ${days} 天`,
    workspace ? `标题/目录含「${input.workspace}」` : undefined,
    withSubagents ? "含子代理会话" : "已隐藏子代理会话",
    includeArchived
      ? "含已归档会话"
      : "已排除已归档会话（如需包含请传 includeArchived=true）",
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * HistoryList 的结构化范围事实（用户口径）。
 *
 * 与 buildHistoryListScopeNote 同源同参，但只给事实、不带句子——UI 用 i18n 词条把
 * 这些事实拼成用户能读懂的范围说明，不把「如需包含请传 includeArchived=true」这类
 * 写给模型的行动指引暴露到界面上。
 */
export function buildHistoryListScopeFacts(input: HistoryListInput): HistoryListScopeFacts {
  return {
    days: input.days ?? HISTORY_DEFAULT_LIST_DAYS,
    withSubagents: input.withSubagents === true,
    includeArchived: input.includeArchived === true,
    ...(input.workspace ? { workspace: input.workspace } : {}),
  };
}

export async function runHistoryListQuery(
  store: HistoryStoreReads,
  input: HistoryListInput,
  options: { signal?: AbortSignal } = {},
): Promise<HistoryListOutput> {
  const days = input.days ?? HISTORY_DEFAULT_LIST_DAYS;
  const limit = input.limit ?? DEFAULT_LIST_LIMIT;
  const offset = input.offset ?? 0;
  const withSubagents = input.withSubagents === true;
  const includeArchived = input.includeArchived === true;
  const workspace = input.workspace?.toLowerCase() ?? undefined;
  const cutoff = Date.now() - days * 86_400_000;
  const scopeNote = buildHistoryListScopeNote(input);

  throwIfHistoryQueryAborted(options.signal);
  const sessions = await store.listSessions({
    includeArchived,
    limit: HISTORY_LIST_SESSION_SCAN_CAP,
    updatedSince: cutoff,
  });
  throwIfHistoryQueryAborted(options.signal);
  const filtered = sessions.filter((session) =>
    matchesListScope(session, { cutoff, workspace, withSubagents, includeArchived }),
  );
  const total = filtered.length;
  const page = filtered.slice(offset, offset + limit);
  const summaries = await attachMessageCounts(store, page, options.signal);
  const truncated = offset + page.length < total || total >= HISTORY_LIST_SESSION_SCAN_CAP;
  return {
    status: "success",
    scopeNote,
    sessions: summaries,
    total,
    offset,
    truncated,
  };
}

export async function runHistoryReadQuery(
  store: HistoryStoreReads,
  input: HistoryReadInput,
  options: { currentSessionId: SessionId; signal?: AbortSignal },
): Promise<HistoryReadOutput> {
  const sessionId = (input.sessionId ?? options.currentSessionId) as SessionId;
  const role = input.role ?? "both";
  const fromSegment = input.fromSegment ?? null;
  const pageRequest = {
    offset: input.offset ?? 0,
    maxChars: input.maxChars ?? HISTORY_DEFAULT_MAX_CHARS,
    fromSegment,
  };

  throwIfHistoryQueryAborted(options.signal);
  const session = await store.getSession(sessionId);
  throwIfHistoryQueryAborted(options.signal);
  if (!session) {
    return buildReadFailure({
      status: "not_found",
      sessionId,
      role,
      error: `会话不存在：${sessionId}。先用 HistoryList 查到正确的 session id。`,
    });
  }
  // 有界文本页读：按段游标只读 text 片段，禁止 messages() 全量回退（入口清单 #1）。
  // 工具调用次数是会话级事实，与 role 过滤无关：role=user 时正文为空，
  // 但会话做过多少次工具调用仍然要报出来（由窄读计数查询给出）。
  if (!store.historyTextPage) {
    return buildReadFailure({
      status: "failed",
      sessionId,
      role,
      error: "当前存储未实现 HistoryRead 有界文本页读能力（historyTextPage），已拒绝无界全量读取。",
    });
  }
  const facts = await store.historyTextPage({
    sessionID: sessionId,
    role,
    fromSegment,
    offset: pageRequest.offset,
    maxChars: pageRequest.maxChars,
  });
  throwIfHistoryQueryAborted(options.signal);
  if (fromSegment !== null && (fromSegment < 1 || fromSegment > facts.totalSegments)) {
    return buildReadFailure({
      status: "failed",
      sessionId,
      role,
      toolCallCount: facts.toolCallCount,
      error: `from_segment=${fromSegment} 超出范围：全文共 ${facts.totalSegments} 段`,
    });
  }
  return {
    status: "success",
    sessionId,
    role,
    title: session.title !== "" ? session.title : null,
    totalSegments: facts.totalSegments,
    totalChars: facts.totalChars,
    toolCallCount: facts.toolCallCount,
    page: {
      start: facts.startOffset,
      end: facts.endOffset,
      nextOffset: facts.nextOffset,
      viaSegment: facts.viaSegment,
    },
    content: facts.content,
  };
}

export async function runHistorySearchQuery(
  store: HistoryStoreReads,
  input: HistorySearchInput,
  options: { signal?: AbortSignal } = {},
): Promise<HistorySearchOutput> {
  const keywords = parseHistoryKeywords(input.query);
  const limit = input.limit ?? DEFAULT_SEARCH_LIMIT;
  const offset = input.offset ?? 0;
  const withSubagents = input.withSubagents === true;

  const candidates = await resolveSearchCandidates(store, input, {
    withSubagents,
    includeArchived: input.includeArchived === true,
    signal: options.signal,
  });
  if (candidates === undefined) {
    return {
      status: "not_found",
      query: input.query,
      scopeNote: "",
      hits: [],
      total: 0,
      offset: 0,
      truncated: false,
      error: `会话不存在：${input.sessionId}（先用 HistoryList 查到正确的 session id）`,
    };
  }
  const days = input.days ?? HISTORY_DEFAULT_SEARCH_DAYS;

  const allHits: HistorySearchHit[] = [];
  let scanned = 0;
  let spanMin = Number.POSITIVE_INFINITY;
  let spanMax = Number.NEGATIVE_INFINITY;
  const collectSessionHits = (session: SessionInfo, messages: readonly MessageWithParts[]): void => {
    const turns = buildTurns(messages, "both");
    for (const [index, turn] of turns.entries()) {
      if (input.role && turn.role !== input.role) continue;
      const lower = turn.text.toLowerCase();
      if (!keywords.every((keyword) => lower.includes(keyword))) continue;
      allHits.push({
        sessionId: session.id,
        title: session.title !== "" ? session.title : null,
        segment: index + 1,
        role: turn.role,
        at: turn.at,
        snippet: makeSnippet(turn.text, keywords),
      });
    }
  };
  const noteScanned = (session: SessionInfo): void => {
    scanned += 1;
    if (session.time.updated < spanMin) spanMin = session.time.updated;
    if (session.time.updated > spanMax) spanMax = session.time.updated;
  };

  if (!store.historyTextMessages) {
    // 无下推读能力时返回明确局部错误，不回退逐会话 messages() 全量读取，
    // 也不假报无命中（入口清单 #2，见 session-history-tools.md）。
    return {
      status: "failed",
      query: input.query,
      scopeNote: "",
      hits: [],
      total: 0,
      offset: 0,
      truncated: false,
      error: "当前存储未实现 HistorySearch 文本搜索读能力（historyTextMessages），已拒绝无界全量读取。",
    };
  }
  // SQL 下推路径：批量只读文本片段（工具/推理片段不出库），批间检查取消信号。
  const readTextMessages = store.historyTextMessages.bind(store);
  for (let start = 0; start < candidates.length; start += HISTORY_SEARCH_SESSION_BATCH) {
    throwIfHistoryQueryAborted(options.signal);
    const batch = candidates.slice(start, start + HISTORY_SEARCH_SESSION_BATCH);
    const grouped = await readTextMessages({
      sessionIDs: batch.map((session) => session.id as SessionId),
    });
    for (const session of batch) {
      noteScanned(session);
      const messages = grouped[session.id];
      if (!messages) continue;
      collectSessionHits(session, messages);
    }
  }

  const scopeNote = input.sessionId
    ? `限定会话 ${input.sessionId}`
    : describeScanScope({
        candidates: candidates.length,
        span: scanned > 0 ? { min: spanMin, max: spanMax } : undefined,
        days,
        withSubagents,
        includeArchived: input.includeArchived === true,
      });

  const total = allHits.length;
  const page = allHits.slice(offset, offset + limit);
  return {
    status: "success",
    query: input.query,
    scopeNote,
    hits: page,
    total,
    offset,
    truncated: offset + page.length < total,
  };
}

export async function runIsolatedHistoryQuery(
  store: HistoryStoreReads,
  job: IsolatedHistoryJob,
  options: { signal?: AbortSignal } = {},
): Promise<IsolatedHistoryJobResult> {
  throwIfHistoryQueryAborted(options.signal);
  if (job.kind === "list") {
    return {
      kind: "list",
      output: await runHistoryListQuery(store, job.input, options),
    };
  }
  if (job.kind === "read") {
    return {
      kind: "read",
      output: await runHistoryReadQuery(store, job.input, {
        currentSessionId: job.currentSessionId,
        signal: options.signal,
      }),
    };
  }
  if (job.kind === "listSessions") {
    throwIfHistoryQueryAborted(options.signal);
    return { kind: "listSessions", output: await store.listSessions(job.input) };
  }
  if (job.kind === "historyTextMessages") {
    if (!store.historyTextMessages) {
      throw new Error("historyTextMessages is not available on this store");
    }
    throwIfHistoryQueryAborted(options.signal);
    return {
      kind: "historyTextMessages",
      output: await store.historyTextMessages(job.input),
    };
  }
  if (job.kind === "historyTextPage") {
    if (!store.historyTextPage) {
      throw new Error("historyTextPage is not available on this store");
    }
    throwIfHistoryQueryAborted(options.signal);
    return {
      kind: "historyTextPage",
      output: await store.historyTextPage(job.input),
    };
  }
  return {
    kind: "search",
    output: await runHistorySearchQuery(store, job.input, options),
  };
}

function matchesListScope(
  session: SessionInfo,
  scope: { cutoff: number; workspace: string | undefined; withSubagents: boolean; includeArchived: boolean },
): boolean {
  if (session.time.updated < scope.cutoff) return false;
  if (!scope.includeArchived && session.time.archived !== undefined) return false;
  if (isHiddenHistorySession(session, scope.withSubagents)) return false;
  if (scope.workspace) {
    const haystack = `${session.title ?? ""} ${session.directory}`.toLowerCase();
    if (!haystack.includes(scope.workspace)) return false;
  }
  return true;
}

async function attachMessageCounts(
  store: HistoryStoreReads,
  page: SessionInfo[],
  signal?: AbortSignal,
): Promise<HistorySessionSummary[]> {
  let counts: Record<string, number> | undefined;
  if (store.sessionMessageCounts && page.length > 0) {
    throwIfHistoryQueryAborted(signal);
    try {
      counts = await store.sessionMessageCounts({ sessionIDs: page.map((session) => session.id) });
    } catch {
      counts = undefined;
    }
  }
  return page.map((session) => {
    const summary: HistorySessionSummary = {
      sessionId: session.id,
      title: session.title !== "" ? session.title : null,
      directory: session.directory,
      timeCreated: session.time.created,
      timeUpdated: session.time.updated,
    };
    if (counts) summary.messageCount = counts[session.id] ?? 0;
    return summary;
  });
}

/** undefined = 指定的 session 不存在（调用方据此返回 not_found）。 */
async function resolveSearchCandidates(
  store: HistoryStoreReads,
  parsed: HistorySearchInput,
  scope: { withSubagents: boolean; includeArchived: boolean; signal?: AbortSignal },
): Promise<SessionInfo[] | undefined> {
  throwIfHistoryQueryAborted(scope.signal);
  if (parsed.sessionId) {
    const one = await store.getSession(parsed.sessionId as SessionId);
    if (!one) return undefined;
    return [one];
  }
  const days = parsed.days ?? HISTORY_DEFAULT_SEARCH_DAYS;
  const cutoff = Date.now() - days * 86_400_000;
  // 时间窗 SQL 下推：候选集在 SQL 里先按 time_updated 筛，JS 侧保留等值断言。
  const sessions = await store.listSessions({
    includeArchived: scope.includeArchived,
    updatedSince: cutoff,
  });
  throwIfHistoryQueryAborted(scope.signal);
  return sessions.filter((session) => {
    if (session.time.updated < cutoff) return false;
    if (!scope.includeArchived && session.time.archived !== undefined) return false;
    if (isHiddenHistorySession(session, scope.withSubagents)) return false;
    return true;
  });
}

function describeScanScope(input: {
  candidates: number;
  span: { min: number; max: number } | undefined;
  days: number;
  withSubagents: boolean;
  includeArchived: boolean;
}): string {
  const suffix = input.withSubagents ? "（含子代理）" : "";
  const archivedSuffix = input.includeArchived
    ? " · 含已归档会话"
    : " · 已排除已归档会话（如需包含请传 includeArchived=true）";
  if (!input.span) {
    return `最近 ${input.days} 天 · ${input.candidates} 个会话${suffix}${archivedSuffix}`;
  }
  return `${input.candidates} 个会话 · 更新于 ${formatDaySpan(input.span.min, input.span.max)}${suffix}${archivedSuffix}`;
}

function formatDaySpan(min: number, max: number): string {
  const nowYear = new Date().getFullYear();
  const withYear =
    new Date(min).getFullYear() !== nowYear || new Date(max).getFullYear() !== nowYear;
  const format = (ms: number) => {
    const date = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, "0");
    const monthDay = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    return withYear ? `${date.getFullYear()}-${monthDay}` : monthDay;
  };
  const from = format(min);
  const to = format(max);
  return from === to ? from : `${from} ~ ${to}`;
}

function buildReadFailure(input: {
  status: HistoryReadOutput["status"];
  sessionId: string;
  role: HistoryReadOutput["role"];
  error: string;
  /** 会话已读取时的工具调用总次数；未读取到消息时为 0。 */
  toolCallCount?: number;
}): HistoryReadOutput {
  return {
    status: input.status,
    sessionId: input.sessionId,
    role: input.role,
    title: null,
    totalSegments: 0,
    totalChars: 0,
    toolCallCount: input.toolCallCount ?? 0,
    page: { start: 0, end: 0, nextOffset: null, viaSegment: null },
    content: "",
    error: input.error,
  };
}
