import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import type {
  AssistantMessageInfo,
  MessageWithParts,
  PartId,
  SessionId,
  UserMessageInfo,
} from "@zcode/contracts";
import { buildTurns, countToolCalls, renderTurnsPage } from "@zcode/contracts";
import { runSqliteSessionMigrations } from "../src/storage/session-store/migration-runner.js";
import {
  findMessageIdByMetadataValue,
  findUserMessageIdBySourceCommandId,
  historyTextPage,
  hasVisibleRealUserMessageAmong,
  messages,
  messagesPage,
  orderedMessageIds,
  saveMessage,
  savePart,
  sessionIndexFacts,
  sessionSnapshotDerivedFacts,
} from "../src/storage/session-store/repositories/messages.js";
import { getConversationMessageProjectionPolicy } from "@zcode/shared";
import {
  getZCodeUserVisibleMessages,
  isZCodeCompactSummaryMessage,
  isZCodeGoalModelOnlyReminderMessage,
  isZCodeModelOnlySyntheticUserMessage,
  resolveZCodeVisibleSessionTitle,
  textFromZCodeMessageParts,
} from "@zcode/shared";

// 超大会话治理窄读等价性：同一 fixture 下与全量 messages() + 共享真源推导逐字段一致。
// 真源：可见性走 conversation-message-projection-policy + zcode-session-visible-content；
// 模型走 message-mapper 合成口径；标题走 resolveZCodeVisibleSessionTitle；
// 搜索正文走 buildSearchableTextFromMessages 同口径（可见过滤、assistant 只取最后一段、200k 上限）。

const BASE_TIME = 1_700_000_000_000;
const SEARCH_MAX = 200_000;

function createDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  runSqliteSessionMigrations(db, ":memory:");
  return db;
}

async function createSession(db: DatabaseSync, sessionID: string): Promise<void> {
  db.prepare(
    "insert into session (id, project_id, slug, directory, title, version, time_created, time_updated) values (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(sessionID, "project", sessionID, "/tmp/workspace", "会话", "1", BASE_TIME, BASE_TIME);
}

let seq = 0;

function nextId(prefix: string): string {
  seq += 1;
  return `${prefix}_${seq}`;
}

async function saveUser(
  db: DatabaseSync,
  sessionID: string,
  info: Partial<UserMessageInfo> & { texts?: string[] },
): Promise<string> {
  const messageID = nextId("msg_user");
  const { texts, ...rest } = info;
  await saveMessage(db, {
    id: messageID,
    sessionID: sessionID as SessionId,
    role: "user",
    time: { created: BASE_TIME + seq },
    ...rest,
  } as UserMessageInfo);
  for (const [index, text] of (texts ?? []).entries()) {
    await savePart(db, {
      id: `part_${messageID}_${index}` as PartId,
      sessionID: sessionID as SessionId,
      messageID,
      type: "text",
      text,
    });
  }
  return messageID;
}

async function saveAssistant(
  db: DatabaseSync,
  sessionID: string,
  info: Partial<AssistantMessageInfo> & { texts?: string[] },
): Promise<string> {
  const messageID = nextId("msg_asst");
  const { texts, ...rest } = info;
  await saveMessage(db, {
    id: messageID,
    sessionID: sessionID as SessionId,
    role: "assistant",
    time: { created: BASE_TIME + seq },
    parentID: "msg_parent" as never,
    mode: "build",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    path: { cwd: "/tmp/workspace", root: "/tmp/workspace" },
    ...rest,
  } as AssistantMessageInfo);
  for (const [index, text] of (texts ?? []).entries()) {
    await savePart(db, {
      id: `part_${messageID}_${index}` as PartId,
      sessionID: sessionID as SessionId,
      messageID,
      type: "text",
      text,
    });
  }
  return messageID;
}

function idsOf(rows: readonly MessageWithParts[]): string[] {
  return rows.map((row) => String(row.info.id));
}

function searchableFromFull(rows: readonly MessageWithParts[]): string {
  // 复刻 services buildSearchableTextFromMessages：映射后口径（text part 的 text 字段相同）。
  const parts: string[] = [];
  let total = 0;
  for (const message of rows) {
    const textParts = message.parts.filter(
      (part): part is Extract<MessageWithParts["parts"][number], { type: "text" }> =>
        part.type === "text",
    );
    if (textParts.length === 0) continue;
    const chosen = message.info.role === "assistant" ? textParts.slice(-1) : textParts;
    for (const part of chosen) {
      const content = part.text.trim();
      if (!content) continue;
      parts.push(content);
      total += content.length;
      if (total >= SEARCH_MAX) break;
    }
    if (total >= SEARCH_MAX) break;
  }
  return parts.join("\n").slice(0, SEARCH_MAX);
}

test("orderedMessageIds/messagesPage：与 messages() 顺序及切片逐项等价", async () => {
  const db = createDb();
  try {
    await createSession(db, "sess_page");
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      ids.push(await saveUser(db, "sess_page", { texts: [`文本${i}`] }));
    }
    const full = await messages(db, { sessionID: "sess_page" as SessionId });
    assert.deepEqual(idsOf(full), ids);

    assert.deepEqual(await orderedMessageIds(db, { sessionID: "sess_page" as SessionId }), ids);

    const page = async (input: Parameters<typeof messagesPage>[1]) =>
      idsOf(await messagesPage(db, { sessionID: "sess_page" as SessionId, ...input }));

    assert.deepEqual(await page({}), ids);
    assert.deepEqual(await page({ limit: 2 }), ids.slice(0, 2));
    assert.deepEqual(await page({ limit: 2, tail: true }), ids.slice(-2));
    assert.deepEqual(await page({ afterMessageId: ids[1] }), ids.slice(2));
    assert.deepEqual(await page({ afterMessageId: ids[1], limit: 2, tail: true }), ids.slice(4, 6));
    assert.deepEqual(await page({ beforeMessageId: ids[4] }), ids.slice(0, 4));
    assert.deepEqual(await page({ afterMessageId: ids[1], beforeMessageId: ids[4] }), ids.slice(2, 4));
    // 锚点缺席语义：after 从头、before 为空（与旧全量后切片对齐）。
    assert.deepEqual(await page({ afterMessageId: "missing" }), ids);
    assert.deepEqual(await page({ beforeMessageId: "missing" }), []);
    // messageIds 限定集合（未知静默缺席），顺序仍按稳定序。
    assert.deepEqual(await page({ messageIds: [ids[4], ids[1], "missing"] }), [ids[1], ids[4]]);
    assert.deepEqual(await page({ messageIds: [] }), []);
    assert.deepEqual(await page({ limit: 0 }), []);
    // 内容等价：分页取出的行与全量逐条一致。
    const tailRows = await messagesPage(db, {
      sessionID: "sess_page" as SessionId,
      limit: 2,
      tail: true,
    });
    assert.deepEqual(tailRows, full.slice(-2));
  } finally {
    db.close();
  }
});

test("messagesPage：NULL sequence 与乱序回填后仍与 messages() 一致", async () => {
  const db = createDb();
  try {
    await createSession(db, "sess_order");
    const a = await saveUser(db, "sess_order", { texts: ["甲"] });
    const b = await saveUser(db, "sess_order", { texts: ["乙"] });
    const c = await saveUser(db, "sess_order", { texts: ["丙"] });
    db.prepare("update message set sequence = 7 where id = ?").run(a);
    db.prepare("update message set sequence = 3 where id = ?").run(b);
    db.prepare("update message set sequence = null where id = ?").run(c);

    const full = await messages(db, { sessionID: "sess_order" as SessionId });
    assert.deepEqual(idsOf(full), [b, a, c]);
    assert.deepEqual(await orderedMessageIds(db, { sessionID: "sess_order" as SessionId }), [b, a, c]);
    assert.deepEqual(
      idsOf(await messagesPage(db, { sessionID: "sess_order" as SessionId, limit: 1, tail: true })),
      [c],
    );
  } finally {
    db.close();
  }
});

test("messagesPage：成员集键查询跨 IN 批次与全量键扫描逐项等价", async () => {
  const db = createDb();
  try {
    await createSession(db, "sess_member");
    const ids: string[] = [];
    for (let i = 0; i < 1200; i++) {
      ids.push(await saveUser(db, "sess_member", { texts: [`文本${i}`] }));
    }
    // 乱序 sequence + 个别 NULL，确保 IN 路径的比较器重排与 SQL 定序逐字一致。
    for (let i = 0; i < ids.length; i += 3) {
      db.prepare("update message set sequence = ? where id = ?").run(i === 0 ? null : ids.length - i, ids[i]);
    }
    const ordered = await orderedMessageIds(db, { sessionID: "sess_member" as SessionId });
    // 成员集打乱传入并跨三个 IN 批次（500+500+102），未知 id 静默缺席。
    const shuffled = [...ordered].reverse();
    const member = [shuffled[0], "missing", ...shuffled.slice(1, 1101)];
    const allowed = new Set(member);
    const expected = ordered.filter((id) => allowed.has(id));
    const page = async (input: Parameters<typeof messagesPage>[1]) =>
      idsOf(await messagesPage(db, { sessionID: "sess_member" as SessionId, messageIds: member, ...input }));

    assert.deepEqual(await page({}), expected);
    assert.deepEqual(await page({ limit: 2 }), expected.slice(0, 2));
    assert.deepEqual(await page({ limit: 2, tail: true }), expected.slice(-2));
    assert.deepEqual(await page({ afterMessageId: expected[5] }), expected.slice(6));
    assert.deepEqual(await page({ beforeMessageId: expected[5] }), expected.slice(0, 5));
    assert.deepEqual(
      await page({ afterMessageId: expected[5], beforeMessageId: expected[9] }),
      expected.slice(6, 9),
    );
    // 锚点缺席成员集时语义与旧算法一致：after 从头、before 为空。
    assert.deepEqual(await page({ afterMessageId: "totally_absent" }), expected);
    assert.deepEqual(await page({ beforeMessageId: "totally_absent" }), []);
    // 内容等价：成员集取出的行与全量逐条一致（含 parts）。
    const fullRows = await messages(db, { sessionID: "sess_member" as SessionId });
    const memberRows = await messagesPage(db, {
      sessionID: "sess_member" as SessionId,
      messageIds: member,
    });
    assert.deepEqual(memberRows, fullRows.filter((row) => allowed.has(String(row.info.id))));
    // 空成员集与 messageIds 未提供共存语义不变。
    assert.deepEqual(await messagesPage(db, { sessionID: "sess_member" as SessionId, messageIds: [] }), []);
    assert.deepEqual(idsOf(await messagesPage(db, { sessionID: "sess_member" as SessionId, limit: 1 })), [
      ordered[0],
    ]);
  } finally {
    db.close();
  }
});

test("find*：按锚点/元数据定序取第一条，无匹配为 null，非法 key 抛错", async () => {
  const db = createDb();
  try {
    await createSession(db, "sess_find");
    const first = await saveUser(db, "sess_find", {
      texts: ["一"],
      anchor: { sourceCommandId: "cmd-1" },
      metadata: { contextId: "ctx-9" },
    });
    await saveUser(db, "sess_find", {
      texts: ["二"],
      anchor: { sourceCommandId: "cmd-1" },
      metadata: { contextId: "ctx-9" },
    });
    const asst = await saveAssistant(db, "sess_find", {
      texts: ["答"],
      metadata: { contextId: "ctx-9" },
    });

    assert.equal(
      await findUserMessageIdBySourceCommandId(db, {
        sessionID: "sess_find" as SessionId,
        sourceCommandId: "cmd-1",
      }),
      first,
    );
    assert.equal(
      await findUserMessageIdBySourceCommandId(db, {
        sessionID: "sess_find" as SessionId,
        sourceCommandId: "不存在",
      }),
      null,
    );
    assert.equal(
      await findMessageIdByMetadataValue(db, {
        sessionID: "sess_find" as SessionId,
        key: "contextId",
        value: "ctx-9",
      }),
      first,
    );
    assert.equal(
      await findMessageIdByMetadataValue(db, {
        sessionID: "sess_find" as SessionId,
        key: "contextId",
        value: "ctx-other",
      }),
      null,
    );
    assert.ok(asst.length > 0);
    await assert.rejects(
      findMessageIdByMetadataValue(db, {
        sessionID: "sess_find" as SessionId,
        key: "a.b",
        value: "x",
      }),
    );
  } finally {
    db.close();
  }
});

test("hasVisibleRealUserMessageAmong：info 层口径与 isVisibleRealUserMessage 一致", async () => {
  const db = createDb();
  try {
    await createSession(db, "sess_vis");
    const visible = await saveUser(db, "sess_vis", { texts: ["可见"] });
    const synthetic = await saveUser(db, "sess_vis", { texts: ["合成"], synthetic: true });
    const modelOnly = await saveUser(db, "sess_vis", {
      texts: ["仅模型"],
      visibility: "model-only",
    });
    const asst = await saveAssistant(db, "sess_vis", { texts: ["答"] });
    const check = (messageIds: string[]) =>
      hasVisibleRealUserMessageAmong(db, {
        sessionID: "sess_vis" as SessionId,
        messageIds,
      });

    assert.equal(await check([visible]), true);
    assert.equal(await check([synthetic]), false);
    assert.equal(await check([modelOnly]), false);
    assert.equal(await check([asst]), false);
    assert.equal(await check([synthetic, modelOnly, asst]), false);
    assert.equal(await check([synthetic, visible]), true);
    assert.equal(await check([]), false);
    assert.equal(await check(["missing"]), false);
  } finally {
    db.close();
  }
});

test("sessionIndexFacts：与全量推导逐字段等价（模型/标题/可见/搜索/首条）", async () => {
  const db = createDb();
  try {
    await createSession(db, "sess_facts");
    // 首条真实 user（标题回退源）。
    await saveUser(db, "sess_facts", { texts: ["请修复登录失败", "补充信息"] });
    // model-only 合成 user：不可见，不进标题/搜索。
    await saveUser(db, "sess_facts", {
      texts: ["<system-reminder>内部状态</system-reminder>"],
      visibility: "model-only",
    });
    // assistant：两个 text 片段，搜索只取最后一段；模型合成取 providerId/modelId。
    await saveAssistant(db, "sess_facts", {
      texts: ["旧正文", "已修复，原因是配置缺失。"],
      providerId: "prov-a" as never,
      modelId: "model-x" as never,
      reasoningLevel: "high",
    });
    // 更晚的 user 带 modelSelection（最近模型应优先命中它）。
    await saveUser(db, "sess_facts", {
      texts: ["谢谢"],
      modelSelection: { providerId: "prov-b", modelId: "model-y" },
    });

    const facts = await sessionIndexFacts(db, { sessionID: "sess_facts" as SessionId });
    const full = await messages(db, { sessionID: "sess_facts" as SessionId });

    // 最近模型：从尾向前首个可合成者 = 最后一条 user 的 modelSelection。
    assert.deepEqual(facts.latestModel, { providerId: "prov-b", modelId: "model-y" });

    // 标题回退：首条 realUserInput 的 joined 文本 trim 前 80 字（空串 join）。
    assert.equal(facts.derivedTitleText, "请修复登录失败补充信息");

    // 可见存在性（消息侧）：有非 model-only user 文本。
    assert.equal(facts.hasUserVisibleContent, true);

    // 搜索正文：与全量同口径复刻一致。
    const visibleFull = full.filter(
      (row) =>
        !isZCodeModelOnlySyntheticUserMessage(row as never) &&
        !isZCodeCompactSummaryMessage(row as never),
    );
    assert.deepEqual(facts.searchableText, searchableFromFull(visibleFull));
    assert.ok(!facts.searchableText.includes("内部状态"));
    assert.ok(!facts.searchableText.includes("旧正文"));

    // 首条 user（goal 回退源）：时间序第一条 user，换行 join 的原始文本。
    assert.ok(facts.firstUserMessage);
    assert.equal(facts.firstUserMessage?.text, "请修复登录失败\n补充信息");
    assert.equal(typeof facts.firstUserMessage?.createdAt, "number");

    // activeMessageIds 子集：只在子集上计算。
    const firstTwo = full.slice(0, 2).map((row) => String(row.info.id));
    const subset = await sessionIndexFacts(db, {
      sessionID: "sess_facts" as SessionId,
      activeMessageIds: firstTwo,
    });
    assert.equal(subset.latestModel, undefined);
    assert.equal(subset.derivedTitleText, "请修复登录失败补充信息");
    assert.equal(subset.searchableText, "请修复登录失败\n补充信息");

    // 空会话。
    await createSession(db, "sess_empty");
    assert.deepEqual(await sessionIndexFacts(db, { sessionID: "sess_empty" as SessionId }), {
      hasUserVisibleContent: false,
      hasCompletedVisibleAssistantTurn: false,
      searchableText: "",
    });
  } finally {
    db.close();
  }
});

test("sessionIndexFacts：goal 提醒与合成消息不进标题/搜索，assistant 模型合成带 reasoningLevel", async () => {
  const db = createDb();
  try {
    await createSession(db, "sess_goal");
    // goal continuation 提醒（model-only）：不应成为标题源。
    await saveUser(db, "sess_goal", {
      texts: ['<system-reminder source="goal-continuation">Continue working toward the active session goal.</system-reminder>'],
      source: "goal-continuation" as never,
    });
    // 第一条真实 user。
    await saveUser(db, "sess_goal", { texts: ["真实标题来源"] });
    await saveAssistant(db, "sess_goal", {
      texts: ["回答正文"],
      providerId: "prov-c" as never,
      modelId: "model-z" as never,
      reasoningLevel: "low",
    });

    const facts = await sessionIndexFacts(db, { sessionID: "sess_goal" as SessionId });
    assert.equal(facts.derivedTitleText, "真实标题来源");
    assert.deepEqual(facts.latestModel, {
      providerId: "prov-c",
      modelId: "model-z",
      options: { reasoningLevel: "low" },
    });
    assert.equal(facts.hasUserVisibleContent, true);
    assert.ok(!facts.searchableText.includes("Continue working"));

    // 与共享策略真源对账：被过滤消息的策略确为非 realUserInput。
    const full = await messages(db, { sessionID: "sess_goal" as SessionId });
    const first = full[0]!;
    assert.notEqual(getConversationMessageProjectionPolicy(first as never), "realUserInput");
    assert.ok(isZCodeGoalModelOnlyReminderMessage(first as never));
    assert.ok(isZCodeModelOnlySyntheticUserMessage(first as never));
  } finally {
    db.close();
  }
});

test("sessionIndexFacts：标题与共享 resolveZCodeVisibleSessionTitle 差分一致", async () => {
  const db = createDb();
  try {
    await createSession(db, "sess_title");
    await saveUser(db, "sess_title", { texts: ["  第一段标题文本  ", "第二段"] });
    await saveAssistant(db, "sess_title", { texts: ["回答"] });

    const facts = await sessionIndexFacts(db, { sessionID: "sess_title" as SessionId });
    const full = await messages(db, { sessionID: "sess_title" as SessionId });
    // 共享标题：无会话标题时取首条 realUserInput 的 joined trim 前 80。
    const sharedTitle = resolveZCodeVisibleSessionTitle({
      title: "",
      messages: full as never,
      target: null,
    });
    assert.equal(facts.derivedTitleText, sharedTitle.slice(0, 80));
    // joined 口径对账（空串 join）：首条 user 文本。
    const firstUser = full.find((row) => row.info.role === "user");
    assert.equal(
      textFromZCodeMessageParts(firstUser?.parts as never[]),
      "  第一段标题文本  第二段",
    );
    void getZCodeUserVisibleMessages;
  } finally {
    db.close();
  }
});

// ── historyTextPage 差分：仓储有界页读与 contracts 纯函数真源逐字一致 ──
// 真源口径：buildTurns（wantMessage + text 片段过滤 join）+ renderTurnsPage
// （段头 [序号] 时间 role、段间 "\n\n"、maxChars=0 仍按默认预算有界）。
// 覆盖：role 过滤、origin 非 real_user 剔除、timeline/hidden 剔除、空文本段缺席、
// 多 text 片段 join、tool 计数、offset/fromSegment 分页、maxChars=0 有界、
// 以及 segment 产生序与消息稳定序不一致（sequence 乱序）时的段号头正确性。

function realUserSemantics(): never {
  return {
    origin: "real_user",
    kind: "user_prompt",
    uiVisibility: "visible",
    providerVisibility: "visible",
    transcriptVisibility: "visible",
  } as never;
}

async function buildHistoryFixture(db: DatabaseSync, sessionID: string): Promise<string[]> {
  await createSession(db, sessionID);
  const ids: string[] = [];
  // 12 条交替消息，确保段号进入两位数（覆盖 [10] 头长度差异）。
  for (let i = 0; i < 12; i++) {
    if (i % 2 === 0) {
      ids.push(
        await saveUser(db, sessionID, {
          semantics: realUserSemantics(),
          texts: [`用户段 ${i} 第一段`, `用户段 ${i} 第二段`],
        }),
      );
    } else {
      ids.push(await saveAssistant(db, sessionID, { texts: [`助手段 ${i} 正文`] }));
    }
  }
  // origin=system 的 user（hook 注入上下文）：role=both/user 时必须剔除。
  const sysUser = await saveUser(db, sessionID, {
    semantics: {
      origin: "system",
      kind: "user_prompt",
      uiVisibility: "visible",
      providerVisibility: "visible",
      transcriptVisibility: "visible",
    } as never,
    texts: ["系统注入不应出现"],
  });
  ids.push(sysUser);
  // timeline_event：剔除。
  ids.push(
    await saveUser(db, sessionID, {
      semantics: {
        origin: "real_user",
        kind: "timeline_event",
        uiVisibility: "visible",
        providerVisibility: "visible",
        transcriptVisibility: "visible",
      } as never,
      texts: ["时间线事件不应出现"],
    }),
  );
  // transcriptVisibility=hidden：剔除（系统提醒类）。
  ids.push(
    await saveUser(db, sessionID, {
      semantics: {
        origin: "real_user",
        kind: "user_prompt",
        uiVisibility: "visible",
        providerVisibility: "visible",
        transcriptVisibility: "hidden",
      } as never,
      texts: ["隐藏转录不应出现"],
    }),
  );
  // 无文本的 assistant（只有 tool 片段）：段缺席，但 tool 计数 +1。
  const toolOnly = await saveAssistant(db, sessionID, { texts: [] });
  ids.push(toolOnly);
  await savePart(db, {
    id: `part_tool_${toolOnly}` as PartId,
    sessionID: sessionID as SessionId,
    messageID: toolOnly,
    type: "tool",
    tool: "bash",
    callID: "call_tool_only",
    state: {
      status: "completed",
      input: {},
      output: "ok",
      time: { start: BASE_TIME + seq, end: BASE_TIME + seq },
    },
  } as never);
  // 纯空白 text 片段：段缺席。
  ids.push(await saveAssistant(db, sessionID, { texts: ["   ", ""] }));
  return ids;
}

test("historyTextPage：与 buildTurns/renderTurnsPage 真源逐字一致（both/user/assistant、分页、tool 计数）", async () => {
  const db = createDb();
  try {
    await buildHistoryFixture(db, "sess_hist");
    const full = await messages(db, { sessionID: "sess_hist" as SessionId });
    const toolCount = countToolCalls(full as never);
    assert.equal(toolCount, 1);

    for (const role of ["both", "user", "assistant"] as const) {
      const turns = buildTurns(full as never, role);
      const expectedFull = renderTurnsPage(turns, { offset: 0, maxChars: 0, fromSegment: null }, toolCount);
      const actualFull = await historyTextPage(db, {
        sessionID: "sess_hist" as SessionId,
        role,
        maxChars: 0,
      });
      // maxChars=0 逻辑读全文、单次仍有界：该夹具全文不足默认预算时整页返回。
      assert.deepEqual(actualFull, expectedFull, `role=${role} 全文页不一致`);

      // 小预算分页：逐页拼接应覆盖全文，且 nextOffset 链可续读到末尾。
      const pageBudget = 40;
      let offset = 0;
      const joined: string[] = [];
      let last: Awaited<ReturnType<typeof historyTextPage>> | null = null;
      for (let guard = 0; guard < 100; guard++) {
        const page = await historyTextPage(db, {
          sessionID: "sess_hist" as SessionId,
          role,
          offset,
          maxChars: pageBudget,
        });
        const expected = renderTurnsPage(
          turns,
          { offset, maxChars: pageBudget, fromSegment: null },
          toolCount,
        );
        assert.deepEqual(page, expected, `role=${role} offset=${offset} 页不一致`);
        joined.push(page.content);
        last = page;
        if (page.nextOffset === null) break;
        offset = page.nextOffset;
      }
      assert.equal(joined.join(""), expectedFull.content, `role=${role} 分页拼接应等于全文`);

      // fromSegment 跳段：与真源一致，且 viaSegment 回填。
      if (turns.length >= 3) {
        const via = await historyTextPage(db, {
          sessionID: "sess_hist" as SessionId,
          role,
          fromSegment: 3,
          maxChars: pageBudget,
        });
        const expectedVia = renderTurnsPage(
          turns,
          { offset: 0, maxChars: pageBudget, fromSegment: 3 },
          toolCount,
        );
        assert.deepEqual(via, expectedVia, `role=${role} fromSegment=3 不一致`);
      }
    }

    // offset 越界：两边同为明确文案页（仓储直接返回该文案，段数/计数真实）。
    const full2 = await messages(db, { sessionID: "sess_hist" as SessionId });
    const beyond = await historyTextPage(db, {
      sessionID: "sess_hist" as SessionId,
      role: "both",
      offset: 999_999,
      maxChars: 40,
    });
    const expectedBeyond = renderTurnsPage(
      buildTurns(full2 as never, "both"),
      { offset: 999_999, maxChars: 40, fromSegment: null },
      toolCount,
    );
    assert.deepEqual(beyond, expectedBeyond);
  } finally {
    db.close();
  }
});

test("historyTextPage：段序服从消息稳定序（sequence 乱序时段号头不按 id 字典序）", async () => {
  const db = createDb();
  try {
    await createSession(db, "sess_hist_order");
    const first = await saveUser(db, "sess_hist_order", {
      semantics: realUserSemantics(),
      texts: ["创建时间在先但序位在后"],
    });
    const second = await saveUser(db, "sess_hist_order", {
      semantics: realUserSemantics(),
      texts: ["创建时间在后但序位在先"],
    });
    // 稳定序由 sequence 决定：second(seq=1) 应排在 first(seq=2) 前面，
    // 与 message id 字典序（first 的 id 更小）相反。
    db.prepare("update message set sequence = 2 where id = ?").run(first);
    db.prepare("update message set sequence = 1 where id = ?").run(second);

    const full = await messages(db, { sessionID: "sess_hist_order" as SessionId });
    assert.deepEqual(idsOf(full), [second, first]);
    const turns = buildTurns(full as never, "both");
    const expected = renderTurnsPage(turns, { offset: 0, maxChars: 0, fromSegment: null }, 0);
    const actual = await historyTextPage(db, {
      sessionID: "sess_hist_order" as SessionId,
      role: "both",
      maxChars: 0,
    });
    assert.deepEqual(actual, expected);
    assert.ok(actual.content.indexOf("创建时间在后但序位在先") < actual.content.indexOf("创建时间在先但序位在后"));
    assert.ok(actual.content.startsWith("[1] "));
  } finally {
    db.close();
  }
});

// ── sessionSnapshotDerivedFacts 差分：仓储窄查与全量 messages() 手工推导逐字段一致 ──
// 真源口径（bootstrap mapper 全量路径）：首条 user 按 created+id 排序、全部 parts
// "\n" join（非 text 为空串）；context candidate 尾扫（user+summary 的首个带 boundary
// 片段取 true??post，缺失继续扫；否则最近非 summary assistant tokens）；cache 正序
// 累计三项非全零者并保留最近三值；goal 行每条 assistant 一行（tool 数 = 全部 tool 片段）；
// TodoWrite 行只收 tool 名归一化命中者（来源/input 过滤在 mapper）；ack 判定 parentID
// 命中且 text join("") trim 等于或以换行结尾 ack 文案。

function todoToolState(todos: unknown, end: number): never {
  return {
    status: "completed",
    input: { todos },
    output: "",
    time: { start: end - 10, end },
  } as never;
}

test("sessionSnapshotDerivedFacts：与全量推导逐字段一致（首条/cache/尾候选/goal 行/TodoWrite/ack）", async () => {
  const db = createDb();
  try {
    await createSession(db, "sess_derived");
    // 首条 user：text + file + text 三段，join 应为 "第一段\n\n第二段"。
    const firstUser = await saveUser(db, "sess_derived", { texts: ["第一段"] });
    const firstUserCreated = BASE_TIME + seq;
    await savePart(db, {
      id: "part_first_user_file",
      sessionID: "sess_derived" as SessionId,
      messageID: firstUser,
      type: "file",
      mime: "image/png",
      url: "ycode-artifact://images/x.png",
    } as never);
    await savePart(db, {
      id: "part_first_user_text2",
      sessionID: "sess_derived" as SessionId,
      messageID: firstUser,
      type: "text",
      text: "第二段",
    });
    // 首轮 assistant：cache 命中请求，带 TodoWrite（主代理 + 子代理来源）与 bash。
    const asst1Created = BASE_TIME + seq;
    const asst1 = await saveAssistant(db, "sess_derived", {
      texts: ["回答一"],
      tokens: {
        total: 150,
        input: 100,
        output: 50,
        reasoning: 0,
        cache: { read: 40, write: 10 },
      },
      time: { created: asst1Created, completed: asst1Created + 500 },
    });
    await savePart(db, {
      id: "part_todo_main",
      sessionID: "sess_derived" as SessionId,
      messageID: asst1,
      type: "tool",
      tool: "TodoWrite",
      callID: "call_todo_1",
      state: todoToolState(
        [
          { content: "步骤一", status: "completed", priority: "high" },
          { content: "步骤二", status: "in_progress", priority: "medium" },
        ],
        asst1Created + 100,
      ),
    } as never);
    await savePart(db, {
      id: "part_todo_sub",
      sessionID: "sess_derived" as SessionId,
      messageID: asst1,
      type: "tool",
      tool: "TodoWrite",
      callID: "call_todo_sub",
      metadata: { source: "subagent" },
      state: todoToolState(
        [{ content: "子代理步骤", status: "pending", priority: "low" }],
        asst1Created + 200,
      ),
    } as never);
    await savePart(db, {
      id: "part_bash_1",
      sessionID: "sess_derived" as SessionId,
      messageID: asst1,
      type: "tool",
      tool: "bash",
      callID: "call_bash_1",
      state: {
        status: "completed",
        input: {},
        output: "ok",
        time: { start: asst1Created, end: asst1Created },
      },
    } as never);
    // 第二轮 assistant：三项全零（cache 跳过），无 total。
    const asst2 = await saveAssistant(db, "sess_derived", {
      texts: ["回答二"],
      tokens: { input: 0, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    assert.ok(asst2.length > 0);
    // user+summary 压缩消息：boundary 两项齐备，true 优先（900），尾候选应命中它。
    const summaryUser = await saveUser(db, "sess_derived", {
      summary: { diffs: [] },
      texts: ["摘要正文"],
    });
    await savePart(db, {
      id: "part_compact_1",
      sessionID: "sess_derived" as SessionId,
      messageID: summaryUser,
      type: "compaction",
      auto: false,
      compactBoundary: {
        boundaryId: "boundary-1",
        trigger: "manual",
        preCompactTokenCount: 5000,
        postCompactTokenCount: 800,
        truePostCompactTokenCount: 900,
        summarizedMessageCount: 2,
        summaryMessageIds: [],
        traceId: "trace-derived",
      },
    } as never);
    // rewind ack：parentID 命中 created，text 精确等于 ack 文案；干扰项正文不命中。
    const ackCreated = "msg_rewind_created";
    const ackId = await saveAssistant(db, "sess_derived", {
      parentID: ackCreated as never,
      texts: ["Rewound conversation to before message " + firstUser + "."],
    });
    const noiseId = await saveAssistant(db, "sess_derived", {
      parentID: ackCreated as never,
      texts: ["普通回答，不是回执"],
    });

    const full = await messages(db, { sessionID: "sess_derived" as SessionId });
    const facts = await sessionSnapshotDerivedFacts(db, {
      sessionID: "sess_derived" as SessionId,
      rewindAckTargets: [{ createdMessageId: ackCreated, targetMessageId: firstUser }],
    });

    // 首条 user 全文（file 片段占空串位 → 双换行）。
    const firstFull = full.find((row) => String(row.info.id) === firstUser)!;
    const expectedFirstText = firstFull.parts
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n");
    assert.equal(expectedFirstText, "第一段\n\n第二段");
    assert.deepEqual(facts.firstUserMessage, {
      createdAt: firstUserCreated,
      text: expectedFirstText,
    });

    // 尾候选命中 compaction boundary（true 优先于 post），且位于第二轮之后。
    assert.deepEqual(facts.contextUsageCandidate, { kind: "compactionBoundary", tokens: 900 });

    // cache 累计：仅首轮命中（第二轮三项全零跳过，ack/noise 默认全零跳过）。
    assert.deepEqual(facts.cacheUsage, {
      totalInputTokens: 100,
      totalCacheReadTokens: 40,
      totalCacheWriteTokens: 10,
      hitRateRequestCount: 1,
      latestInputTokens: 100,
      latestCacheReadTokens: 40,
      latestCacheWriteTokens: 10,
    });
    // 累计消耗：包含第二轮仅输出 20 的 assistant（不因 cache 三项全零跳过），
    // ack/noise 无 tokens 记零；压缩前历史同样累计（见 composer-session-token-usage.md）。
    assert.deepEqual(facts.cumulativeUsage, {
      inputTokens: 100,
      outputTokens: 70,
      cacheReadTokens: 40,
      cacheWriteTokens: 10,
    });

    // goal 行：四条 assistant（含 ack/noise），稳定序，tokens/tool 数与全量一致。
    const fullAssistants = full.filter((row) => row.info.role === "assistant");
    assert.equal(fullAssistants.length, 4);
    assert.deepEqual(
      facts.goalAssistantRows.map((row) => String(row.messageId)),
      fullAssistants.map((row) => String(row.info.id)),
    );
    const row1 = facts.goalAssistantRows.find((row) => String(row.messageId) === asst1)!;
    assert.deepEqual(row1.tokens, {
      total: 150,
      input: 100,
      output: 50,
      reasoning: 0,
      cache: { read: 40, write: 10 },
    });
    assert.equal(row1.toolCallCount, 3, "TodoWrite×2 + bash 共 3 个 tool 片段");
    assert.equal(row1.createdAt, asst1Created);
    assert.equal(row1.completedAt, asst1Created + 500);

    // TodoWrite 行：两行（主代理 + 子代理来源），metadata 透传，state 原样。
    assert.equal(facts.todoWriteRows.length, 2);
    assert.equal(String(facts.todoWriteRows[0]!.messageId), asst1);
    assert.equal(facts.todoWriteRows[0]!.tool, "TodoWrite");
    assert.equal(facts.todoWriteRows[0]!.partMetadata, undefined);
    assert.deepEqual(facts.todoWriteRows[1]!.partMetadata, { source: "subagent" });
    const state0 = facts.todoWriteRows[0]!.state as { input: { todos: unknown[] } };
    assert.equal(state0.input.todos.length, 2);

    // ack 精确排除：仅 ackId 命中，noiseId 不命中。
    assert.deepEqual(
      facts.rewindAckMessageIds.map(String),
      [ackId],
    );
    assert.ok(!facts.rewindAckMessageIds.map(String).includes(noiseId));

    // activeMessageIds 子集：只在子集上归约（首条 user + 首轮 assistant）。
    const subset = await sessionSnapshotDerivedFacts(db, {
      sessionID: "sess_derived" as SessionId,
      activeMessageIds: [firstUser, asst1],
    });
    assert.equal(subset.firstUserMessage?.text, expectedFirstText);
    assert.deepEqual(subset.contextUsageCandidate, {
      kind: "assistantTokens",
      tokens: { total: 150, input: 100, output: 50, reasoning: 0, cache: { read: 40, write: 10 } },
    });
    assert.equal(subset.goalAssistantRows.length, 1);
    assert.equal(subset.todoWriteRows.length, 2);
    assert.deepEqual(subset.rewindAckMessageIds, []);
    assert.deepEqual(subset.cumulativeUsage, {
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 40,
      cacheWriteTokens: 10,
    });

    // 空集：activeMessageIds 限定到不存在 id → 空形状。
    assert.deepEqual(
      await sessionSnapshotDerivedFacts(db, {
        sessionID: "sess_derived" as SessionId,
        activeMessageIds: ["missing"],
      }),
      { goalAssistantRows: [], todoWriteRows: [], rewindAckMessageIds: [] },
    );
  } finally {
    db.close();
  }
});

test("sessionSnapshotDerivedFacts：尾候选回落（boundary 两项缺失继续扫、非整数 total 原值透传）", async () => {
  const db = createDb();
  try {
    await createSession(db, "sess_derived_tail");
    await saveUser(db, "sess_derived_tail", { texts: ["开始"] });
    const asst = await saveAssistant(db, "sess_derived_tail", {
      texts: ["回答"],
      tokens: {
        total: 123.5,
        input: 100,
        output: 23,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
    });
    // 尾部 user+summary 的 boundary 两项计数皆缺失：全量路径继续向尾扫描，
    // 应落到其前一条 assistant（非整数 total 原值 123.5 透传，不在此取整）。
    const summaryUser = await saveUser(db, "sess_derived_tail", {
      summary: { diffs: [] },
      texts: ["摘要"],
    });
    await savePart(db, {
      id: "part_compact_tail",
      sessionID: "sess_derived_tail" as SessionId,
      messageID: summaryUser,
      type: "compaction",
      auto: false,
      compactBoundary: {
        boundaryId: "boundary-tail",
        trigger: "auto",
        preCompactTokenCount: 3000,
        summarizedMessageCount: 1,
        summaryMessageIds: [],
        traceId: "trace-derived-tail",
      },
    } as never);

    const facts = await sessionSnapshotDerivedFacts(db, {
      sessionID: "sess_derived_tail" as SessionId,
    });
    assert.deepEqual(facts.contextUsageCandidate, {
      kind: "assistantTokens",
      tokens: { total: 123.5, input: 100, output: 23, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    assert.ok(facts.goalAssistantRows.some((row) => String(row.messageId) === asst));
    // input=100 非全零 → cache 命中一条（latest 三值中 read/write 为 0）。
    assert.equal(facts.cacheUsage?.hitRateRequestCount, 1);
    assert.equal(facts.cacheUsage?.latestInputTokens, 100);
  } finally {
    db.close();
  }
});

test("sessionSnapshotDerivedFacts：跳过不可用尾候选（非整数 boundary 不回落 post、不可用 assistant 继续扫、cache 非整数记零）", async () => {
  const db = createDb();
  try {
    await createSession(db, "sess_derived_skip");
    await saveUser(db, "sess_derived_skip", { texts: ["开始"] });
    // 前一条可用 assistant：尾扫最终应命中它，cache 也只计它。
    await saveAssistant(db, "sess_derived_skip", {
      texts: ["可用回答"],
      tokens: {
        total: 200,
        input: 100,
        output: 50,
        reasoning: 0,
        cache: { read: 10, write: 5 },
      },
    });
    // 中间不可用 assistant：total/input 均非正整数（小数），tokens 不可用；
    // cache 三项均为小数，按 nonNegativeInteger 口径记 0 后整条跳过。
    await saveAssistant(db, "sess_derived_skip", {
      texts: ["不可用回答"],
      tokens: {
        total: 123.5,
        input: 100.5,
        output: 23,
        reasoning: 0,
        cache: { read: 40.5, write: 10.5 },
      } as never,
    });
    // 尾部边界不可用：true=800.5 非整数，按 true ?? post 选值后判缺失直接继续扫，
    // 不回落 post=700（全量路径 positiveInteger(true ?? post) 同口径）。
    const summaryUser = await saveUser(db, "sess_derived_skip", {
      summary: { diffs: [] },
      texts: ["摘要"],
    });
    await savePart(db, {
      id: "part_compact_skip",
      sessionID: "sess_derived_skip" as SessionId,
      messageID: summaryUser,
      type: "compaction",
      auto: false,
      compactBoundary: {
        boundaryId: "boundary-skip",
        trigger: "auto",
        preCompactTokenCount: 3000,
        postCompactTokenCount: 700,
        truePostCompactTokenCount: 800.5,
        summarizedMessageCount: 1,
        summaryMessageIds: [],
        traceId: "trace-derived-skip",
      },
    } as never);

    const facts = await sessionSnapshotDerivedFacts(db, {
      sessionID: "sess_derived_skip" as SessionId,
    });
    assert.deepEqual(facts.contextUsageCandidate, {
      kind: "assistantTokens",
      tokens: {
        total: 200,
        input: 100,
        output: 50,
        reasoning: 0,
        cache: { read: 10, write: 5 },
      },
    });
    // cache 只计首条可用 assistant；中间小数行按 0 跳过，不更新 latest。
    assert.deepEqual(facts.cacheUsage, {
      totalInputTokens: 100,
      totalCacheReadTokens: 10,
      totalCacheWriteTokens: 5,
      hitRateRequestCount: 1,
      latestInputTokens: 100,
      latestCacheReadTokens: 10,
      latestCacheWriteTokens: 5,
    });

    // 全部候选不可用时缺席（不返回零水位候选），cache 同样缺席。
    await createSession(db, "sess_derived_none");
    await saveUser(db, "sess_derived_none", { texts: ["开始"] });
    await saveAssistant(db, "sess_derived_none", {
      texts: ["零回答"],
      tokens: { input: 0, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    const noneFacts = await sessionSnapshotDerivedFacts(db, {
      sessionID: "sess_derived_none" as SessionId,
    });
    assert.equal(noneFacts.contextUsageCandidate, undefined);
    assert.equal(noneFacts.cacheUsage, undefined);
  } finally {
    db.close();
  }
});
