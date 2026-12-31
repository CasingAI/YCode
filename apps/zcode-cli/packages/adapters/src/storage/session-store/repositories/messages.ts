import type { DatabaseSync } from "node:sqlite";
import type {
  CompactionPart,
  HistoryTextPageFacts,
  MessageId,
  MessageInfo,
  MessagePart,
  MessageWithParts,
  PartId,
  SessionId,
  SessionIndexFacts,
  SessionSnapshotDerivedFacts,
  SessionStorePort,
  TokenUsageInfo,
  ToolState,
} from "@zcode/contracts";
import { HISTORY_DEFAULT_MAX_CHARS } from "@zcode/contracts";
import { parseModelSelectionValue } from "@zcode/contracts/model";
import { decodeMessageRow, decodePartRow, partCreatedAt } from "../codecs.js";
import { encodeJson } from "../json.js";
import type { MessageRow, PartRow } from "../rows.js";
import { touchSession } from "./sessions.js";

// 只补回旧版快照字段，不合并整个 JSON：递归 merge 会让已清空的 metadata/options 残留。
function preserveLegacyMembers(table: "message" | "part", keys: readonly string[]): string {
  return keys.reduce(
    (sql, key) =>
      `(select case when json_type(${table}.data, '$.${key}') is not null
      then json_set(previous.data, '$.${key}', json_extract(${table}.data, '$.${key}')) else previous.data end
      from (select ${sql} as data) as previous)`,
    "excluded.data",
  );
}

const MESSAGE_DATA_UPDATE = preserveLegacyMembers("message", [
  "model",
  "providerID",
  "modelID",
  "variant",
]);
const PART_DATA_UPDATE = preserveLegacyMembers("part", ["fromModel", "toModel", "model"]);

// on-conflict 的 sequence 规则：
// 同 scope 再保存必须原样保留现有 sequence——包括 NULL。coalesce(existing, excluded)
// 会把 NULL 历史行（迁移遗漏/旧版本二进制写入）在任何一次再保存时重排到队尾（excluded=max+1），
// assistant 完成后的二次 save 就足以触发，造成时间线漂移；NULL 由 0015 backfill 统一修复。
// 跨 scope 改绑（id 冲突但 session/message 不同，仅导入 upsert 场景）才取 excluded 的新 scope 队尾。
export function saveMessage(
  db: DatabaseSync,
  input: MessageInfo,
  copyFrom?: Parameters<SessionStorePort["saveMessage"]>[1],
): void {
  const { id, sessionID, ...data } = input;
  // 冻结旧版协议 mapper 无条件读取 user.model；缺少整个对象会让正文也无法打开。
  // 只补必需对象；旧行的原 model 仍由冲突更新/复制逻辑保留，新版 Reader 不使用它。
  const storedData =
    input.role === "user"
      ? {
          ...data,
          model: input.modelSelection
            ? {
                providerID: input.modelSelection.providerId,
                modelID: input.modelSelection.modelId,
                ...(input.modelSelection.options?.reasoningLevel
                  ? { variant: input.modelSelection.options.reasoningLevel }
                  : {}),
              }
            : {},
        }
      : data;
  const timeCreated = input.time.created;
  const timeUpdated =
    input.role === "assistant" ? (input.time.completed ?? Date.now()) : timeCreated;

  db.prepare(
    `
      insert into message (id, session_id, time_created, time_updated, data, sequence)
      values (
        ?,
        ?,
        ?,
        ?,
        ?,
        (
          select coalesce(max(sequence), -1) + 1
          from message
          where session_id = ?
        )
      )
      on conflict(id) do update set
        session_id = excluded.session_id,
        time_updated = excluded.time_updated,
        -- 旧字段是回滚快照，不能因新版 Reader 隐藏了它们而在普通更新时丢掉。
        data = case when message.session_id = excluded.session_id then ${MESSAGE_DATA_UPDATE} else excluded.data end,
        sequence = case
          when message.session_id = excluded.session_id then message.sequence
          else excluded.sequence
        end
      `,
  ).run(
    id,
    sessionID,
    timeCreated,
    timeUpdated,
    encodeJson(copyLegacyMembers(db, "message", storedData, copyFrom)),
    sessionID,
  );
  touchSession(db, sessionID, timeUpdated);
}

export async function removeMessage(
  db: DatabaseSync,
  input: { sessionID: SessionId; messageID: MessageId },
): Promise<void> {
  db.prepare("delete from message where id = ? and session_id = ?").run(
    input.messageID,
    input.sessionID,
  );
}

export function savePart(
  db: DatabaseSync,
  input: MessagePart,
  copyFrom?: Parameters<SessionStorePort["savePart"]>[1],
): void {
  const { id, sessionID, messageID, ...data } = input;
  let storedData: Record<string, unknown> = data;
  if (input.type === "timeline" && input.timelineType === "model_change") {
    const { fromModel, toModel, ...part } = data as typeof input;
    // 冻结旧版 Reader 直接访问 toModel.providerID；只为这一个必需对象做最小兼容写入。
    // 当前 Reader 不读它，更新同一旧行时 SQL 保留原快照，不持续反向同步。
    const oldToModel = toModel
      ? {
          providerID: toModel.providerId,
          modelID: toModel.modelId,
          ...(toModel.options?.reasoningLevel ? { variant: toModel.options.reasoningLevel } : {}),
          label: toModel.label,
        }
      : {};
    storedData = {
      ...part,
      toModel: oldToModel,
      fromModelSelection: fromModel,
      toModelSelection: toModel,
    };
  } else if (input.type === "subtask") {
    const { model, ...part } = data as typeof input;
    storedData = { ...part, modelSelection: model };
  }
  const now = Date.now();

  db.prepare(
    `
      insert into part (id, message_id, session_id, time_created, time_updated, data, sequence)
      values (
        ?,
        ?,
        ?,
        ?,
        ?,
        ?,
        (
          select coalesce(max(sequence), -1) + 1
          from part
          where message_id = ?
        )
      )
      on conflict(id) do update set
        message_id = excluded.message_id,
        session_id = excluded.session_id,
        time_updated = excluded.time_updated,
        data = case when part.message_id = excluded.message_id and part.session_id = excluded.session_id
          then ${PART_DATA_UPDATE} else excluded.data end,
        sequence = case
          when part.message_id = excluded.message_id and part.session_id = excluded.session_id
            then part.sequence
          else excluded.sequence
        end
      `,
  ).run(
    id,
    messageID,
    sessionID,
    partCreatedAt(input, now),
    now,
    encodeJson(copyLegacyMembers(db, "part", storedData, copyFrom)),
    messageID,
  );
  touchSession(db, sessionID, now);
}

function copyLegacyMembers(
  db: DatabaseSync,
  table: "message" | "part",
  data: Record<string, unknown>,
  source: Parameters<SessionStorePort["saveMessage"]>[1],
): Record<string, unknown> {
  if (!source) return data;
  // 复制只搬运存储快照；运行层不读取旧字段，也不能凭当前选择重建旧值。
  const row = db
    .prepare(`SELECT data FROM ${table} WHERE id=? AND session_id=?`)
    .get(source.id, source.sessionID);
  if (!row) throw new Error(`Storage copy source missing: ${table}/${source.id}`);
  const original = JSON.parse(String(row.data)) as Record<string, unknown>;
  const result = { ...data };
  const keys =
    table === "message"
      ? ["model", "providerID", "modelID", "variant"]
      : ["fromModel", "toModel", "model"];
  for (const key of keys) if (Object.hasOwn(original, key)) result[key] = original[key];
  return result;
}

export async function removePart(
  db: DatabaseSync,
  input: {
    sessionID: SessionId;
    messageID: MessageId;
    partID: PartId;
  },
): Promise<void> {
  db.prepare("delete from part where id = ? and message_id = ? and session_id = ?").run(
    input.partID,
    input.messageID,
    input.sessionID,
  );
}

export async function messages(
  db: DatabaseSync,
  input: { sessionID: SessionId },
): Promise<MessageWithParts[]> {
  if (!sessionExists(db, input.sessionID)) return [];
  // 大 data JSON 列不进 sorter：先按小排序键定序（message 排序走覆盖索引、
  // part 排序只处理 id+message_id），再无序取全行按 id 组装。临时 fixture 库
  // 基准（3000 消息 / 12000 part / 4KB 行）：现状 268ms → 142ms，输出 JSON
  // 等价；排序语义由排序键查询唯一决定，tie-break 列与原单查询逐列一致。
  const orderedMessageIds = db
    .prepare(
      `
      select id from message
      where session_id = ?
      order by sequence is null, sequence, time_created, rowid
      `,
    )
    .all(input.sessionID) as unknown as Array<{ id: string }>;
  const orderedPartKeys = db
    .prepare(
      `
      select id, message_id from part
      where session_id = ?
      order by message_id, sequence is null, sequence, time_created, id
      `,
    )
    .all(input.sessionID) as unknown as Array<{ id: string; message_id: string }>;
  const messageById = new Map(
    (
      db
        .prepare(`select * from message where session_id = ?`)
        .all(input.sessionID) as unknown as MessageRow[]
    ).map((row) => [row.id, row]),
  );
  const partById = new Map(
    (
      db
        .prepare(`select * from part where session_id = ?`)
        .all(input.sessionID) as unknown as PartRow[]
    ).map((row) => [row.id, row]),
  );
  const partsByMessage = new Map<string, MessagePart[]>();
  for (const key of orderedPartKeys) {
    const row = partById.get(key.id);
    // 排序键与全行是两次独立查询（与原 message/part 两查询一致性窗口相同）；
    // 极端竞态下缺席的行静默跳过，与「排序查询里就没有」等价。
    if (!row) continue;
    const part = decodePartRow(row);
    const list = partsByMessage.get(key.message_id) ?? [];
    list.push(part);
    partsByMessage.set(key.message_id, list);
  }
  const result: MessageWithParts[] = [];
  for (const { id } of orderedMessageIds) {
    const row = messageById.get(id);
    if (!row) continue;
    result.push({
      info: decodeMessageRow(row),
      parts: partsByMessage.get(row.id) ?? [],
    });
  }
  return result;
}

// HistoryList 的展示列：一条 group-by 取回一批会话的消息总数。
// 输入里的未知 id 静默缺席（返回 record 无该键），不伪造 0。
export function sessionMessageCounts(
  db: DatabaseSync,
  input: { sessionIDs: SessionId[] },
): Record<string, number> {
  const uniqueIDs = [...new Set(input.sessionIDs)];
  if (uniqueIDs.length === 0) return {};
  const placeholders = uniqueIDs.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `select session_id, count(*) as count from message
        where session_id in (${placeholders}) group by session_id`,
    )
    .all(...uniqueIDs) as unknown as Array<{ session_id: string; count: number }>;
  const counts: Record<string, number> = {};
  for (const row of rows) {
    counts[row.session_id] = row.count;
  }
  return counts;
}

// HistorySearch 的 SQL 下推读路径：跨会话批量取「user/assistant 消息行 + 文本片段」。
// part 查询走 0026 的部分覆盖索引 part_history_text_idx（只收录 text 片段），工具输出、
// 推理等片段不出库——大会话库上它们占片段数据量 97%，是搜索耗时大头。
// 消息行不在 SQL 里按 role 过滤：json_extract 会把 data 全文再解析一遍，实测比整体
// 读出后由 buildTurns 在 JS 里一次判定更慢（90 天 71 万行：6.3s → 8.1s）。
// 消息与片段的排序规则与 messages() 相同（批次查询多加一列 session_id 分组），
// 段号坐标系不变；没有文本片段的消息不出现。未知 session id 静默缺席。
export async function historyTextMessages(
  db: DatabaseSync,
  input: { sessionIDs: SessionId[] },
): Promise<Record<string, MessageWithParts[]>> {
  const uniqueIDs = [...new Set(input.sessionIDs)];
  const result: Record<string, MessageWithParts[]> = {};
  // SQLite 默认变量数上限 999：500 会话一批留出余量，两条查询共用同一批占位符。
  for (let i = 0; i < uniqueIDs.length; i += 500) {
    const batch = uniqueIDs.slice(i, i + 500);
    const placeholders = batch.map(() => "?").join(", ");
    const messageRows = db
      .prepare(
        `select * from message
        where session_id in (${placeholders})
        order by session_id, sequence is null, sequence, time_created, rowid`,
      )
      .all(...batch) as unknown as MessageRow[];
    // 不 select time_updated：它不在索引列里，取它会让每行回主表，破坏覆盖扫描。
    // 解码只读 data/id/session_id/message_id，该列没有消费者。
    const partRows = db
      .prepare(
        `select session_id, message_id, sequence, time_created, id, data from part
        where json_extract(data, '$.type') = 'text' and session_id in (${placeholders})
        order by session_id, message_id, sequence is null, sequence, time_created, id`,
      )
      .all(...batch) as unknown as PartRow[];
    const partsByMessage = new Map<string, MessagePart[]>();
    for (const row of partRows) {
      const part = decodePartRow(row);
      const list = partsByMessage.get(row.message_id) ?? [];
      list.push(part);
      partsByMessage.set(row.message_id, list);
    }
    for (const row of messageRows) {
      const parts = partsByMessage.get(row.id);
      if (!parts || parts.length === 0) continue;
      (result[row.session_id] ??= []).push({
        info: decodeMessageRow(row),
        parts,
      });
    }
  }
  return result;
}

// ── 超大会话治理窄读（见 docs/specs/unbounded-history-read-inventory.md）──
// 排序键与 messages() 逐字一致：sequence is null, sequence, time_created, rowid。
// 定序只读 id 列；选中后只解码选中的行，禁止整包读出再切片。
const MESSAGE_ORDER = "sequence is null, sequence, time_created, rowid";
const PART_ORDER = "message_id, sequence is null, sequence, time_created, id";

type OrderedKeyRow = {
  id: string;
  sequence: number | null;
  time_created: number;
  rowid: number;
};

/**
 * 发布开关：会话行是分叉副本的原子发布点（docs/specs/subagent-fork-isolation.md
 * 「大前缀复制与发布边界」）。消息/part/检查点载荷先于会话行分批落库，会话行缺席
 * （未发布副本或崩溃残留）时一切按会话键的消息读取必须为空，不得暴露部分副本。
 */
function sessionExists(db: DatabaseSync, sessionID: SessionId): boolean {
  return db.prepare("select id from session where id = ?").get(sessionID) !== undefined;
}

function readOrderedKeys(db: DatabaseSync, sessionID: SessionId): OrderedKeyRow[] {
  return db
    .prepare(
      `select id, sequence, time_created, rowid from message
      where session_id = ?
      order by ${MESSAGE_ORDER}`,
    )
    .all(sessionID) as unknown as OrderedKeyRow[];
}

// 成员集键查询的 IN 批次：与 messagesForSessions 的 500 一致，远低于 SQLite 变量上限。
const MESSAGE_IDS_KEY_BATCH = 500;

/**
 * 只查成员集内的定序键：按 id 分批 IN 查询（PK 点查，不扫全会话键），
 * 再用与 `messages()` 逐字一致的比较器重排——IN 返回顺序不承诺稳定序。
 * 成员集很小（分叉分块读、单条编辑定位）时成本 O(成员数) 而非 O(全会话)。
 */
function readOrderedKeysForIds(
  db: DatabaseSync,
  sessionID: SessionId,
  messageIds: readonly string[],
): OrderedKeyRow[] {
  const unique = [...new Set(messageIds)];
  const rows: OrderedKeyRow[] = [];
  for (let i = 0; i < unique.length; i += MESSAGE_IDS_KEY_BATCH) {
    const batch = unique.slice(i, i + MESSAGE_IDS_KEY_BATCH);
    const placeholders = batch.map(() => "?").join(", ");
    rows.push(
      ...(db
        .prepare(
          `select id, sequence, time_created, rowid from message
          where session_id = ? and id in (${placeholders})`,
        )
        .all(sessionID, ...batch) as unknown as OrderedKeyRow[]),
    );
  }
  rows.sort(compareOrderedKey);
  return rows;
}

function compareOrderedKey(a: OrderedKeyRow, b: OrderedKeyRow): number {
  const aNull = a.sequence === null ? 1 : 0;
  const bNull = b.sequence === null ? 1 : 0;
  if (aNull !== bNull) return aNull - bNull;
  if (a.sequence !== null && b.sequence !== null && a.sequence !== b.sequence) {
    return a.sequence - b.sequence;
  }
  if (a.time_created !== b.time_created) return a.time_created - b.time_created;
  return a.rowid - b.rowid;
}

function orderIndexOf(keys: readonly OrderedKeyRow[], messageId: string): number {
  return keys.findIndex((key) => key.id === messageId);
}

/** 审计用：返回与 SQL 排序逐字一致的键比较结果（单测差分留痕）。 */
export function compareOrderedKeysForTest(a: OrderedKeyRow, b: OrderedKeyRow): number {
  return compareOrderedKey(a, b);
}

/** 只查 id 列按稳定序返回（与 `messages()` 的消息顺序逐字一致）。 */
export async function orderedMessageIds(
  db: DatabaseSync,
  input: { sessionID: SessionId },
): Promise<string[]> {
  if (!sessionExists(db, input.sessionID)) return [];
  return readOrderedKeys(db, input.sessionID).map((key) => key.id);
}

/**
 * 有界分页读：定序、锚点范围与 limit 全部在存储层内完成，只解码选中消息。
 * `tail=true` 取过滤集最后 limit 条，否则取前 limit 条；`limit` 缺省返回过滤集全部。
 * 锚点语义与旧全量后切片对齐：`afterMessageId` 取序位之后（缺席等价从头），
 * `beforeMessageId` 取序位之前（缺席为空）。`messageIds` 先限定集合（未知 id 静默缺席），
 * 键查询按 id 分批点查成员集，不扫全会话键。
 */
export async function messagesPage(
  db: DatabaseSync,
  input: {
    sessionID: SessionId;
    messageIds?: readonly string[];
    afterMessageId?: string;
    beforeMessageId?: string;
    limit?: number;
    tail?: boolean;
  },
): Promise<MessageWithParts[]> {
  if (!sessionExists(db, input.sessionID)) return [];
  // 提供 messageIds 时键查询直接限定成员集（未知 id 经 SQL 静默缺席），
  // 不再先扫全会话键再内存过滤；锚点仍在成员集内定位，语义不变。
  let keys =
    input.messageIds !== undefined
      ? readOrderedKeysForIds(db, input.sessionID, input.messageIds)
      : readOrderedKeys(db, input.sessionID);
  let start = 0;
  let end = keys.length;
  if (input.afterMessageId !== undefined) {
    const index = orderIndexOf(keys, input.afterMessageId);
    start = index >= 0 ? index + 1 : 0;
  }
  if (input.beforeMessageId !== undefined) {
    const index = orderIndexOf(keys, input.beforeMessageId);
    end = index >= 0 ? index : 0;
  }
  let selected = keys.slice(start, Math.max(start, end));
  if (input.limit !== undefined) {
    const limit = Math.max(0, Math.floor(input.limit));
    selected =
      input.tail === true
        ? selected.slice(limit === 0 ? selected.length : -limit)
        : selected.slice(0, limit);
  }
  if (selected.length === 0) return [];
  const selectedIds = selected.map((key) => key.id);
  const placeholders = selectedIds.map(() => "?").join(", ");
  const messageRows = db
    .prepare(`select * from message where session_id = ? and id in (${placeholders})`)
    .all(input.sessionID, ...selectedIds) as unknown as MessageRow[];
  const messageById = new Map(messageRows.map((row) => [row.id, row] as const));
  const partRows = db
    .prepare(
      `select * from part
      where session_id = ? and message_id in (${placeholders})
      order by ${PART_ORDER}`,
    )
    .all(input.sessionID, ...selectedIds) as unknown as PartRow[];
  const partsByMessage = new Map<string, MessagePart[]>();
  for (const row of partRows) {
    const part = decodePartRow(row);
    const list = partsByMessage.get(row.message_id) ?? [];
    list.push(part);
    partsByMessage.set(row.message_id, list);
  }
  const result: MessageWithParts[] = [];
  for (const id of selectedIds) {
    const row = messageById.get(id);
    if (!row) continue;
    result.push({
      info: decodeMessageRow(row),
      parts: partsByMessage.get(row.id) ?? [],
    });
  }
  return result;
}

/**
 * compaction part 子集窄读（docs/specs/cold-resume-material-dedup.md）：只取
 * `type='compaction'` 的 part 行并解码，不解码整消息与其余 part 类型。
 * 过滤在 SQL 层以 json_extract 完成（与 sessionSnapshotDerivedFacts 同形），
 * 返回顺序与全量 part 稳定序一致。
 */
export async function compactionParts(
  db: DatabaseSync,
  input: { sessionID: SessionId },
): Promise<CompactionPart[]> {
  const rows = db
    .prepare(
      `select * from part
      where session_id = ? and json_extract(data, '$.type') = 'compaction'
      order by ${PART_ORDER}`,
    )
    .all(input.sessionID) as unknown as PartRow[];
  return rows.map((row) => decodePartRow(row) as CompactionPart);
}

const SEARCHABLE_TEXT_MAX_CHARS = 200_000;

type IndexFactMessageRow = {
  id: string;
  time_created: number;
  data: string;
};

type IndexFactPartRow = {
  message_id: string;
  data: string;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function metadataRecord(value: unknown): Record<string, unknown> | undefined {
  return asRecord(value);
}

function partTextOf(part: Record<string, unknown>): string {
  return typeof part.text === "string" ? part.text : "";
}

type ProjectionPolicy =
  | "realUserInput"
  | "visibleAssistant"
  | "providerContextOnly"
  | "timelineOnly"
  | "hiddenSynthetic";

const PROVIDER_CONTEXT_SYNTHETIC_SOURCES = new Set([
  "agent_control_message",
  "background_task",
  "goal-continuation",
  "goal_completion_verification",
  "goal_state_change",
  "plugin_reference",
  "queued_system_notification",
  "resume_goal_state",
  "resume_referenced_session_context",
  "rewind",
  "selection_side_chat",
  "subagent",
  "subagent_message",
  "target_continuation",
  "task_notification",
  "task_status",
  "todo_reminder",
]);

/**
 * 投影策略真源的存储层镜像（packages/shared/src/conversation-message-projection-policy.ts）。
 * 判定顺序与共享实现逐分支一致；派生字段只能经此函数，禁止按 role/文本另写近似判定。
 */
function projectionPolicy(
  info: Record<string, unknown>,
  parts: readonly Record<string, unknown>[],
): ProjectionPolicy {
  const semantics = asRecord(info.semantics);
  if (semantics?.kind === "compact_summary" || info.summary !== undefined) {
    return "providerContextOnly";
  }
  if (semantics) {
    if (semantics.kind === "timeline_event") return "timelineOnly";
    if (
      semantics.origin === "real_user" &&
      info.synthetic !== true &&
      info.visibility !== "model-only"
    ) {
      return "realUserInput";
    }
    if (
      info.role === "assistant" &&
      semantics.kind === "assistant_response" &&
      semantics.uiVisibility === "visible" &&
      semantics.transcriptVisibility === "visible"
    ) {
      return "visibleAssistant";
    }
    if (semantics.providerVisibility === "visible") return "providerContextOnly";
    if (semantics.kind === "fork_notice") return "timelineOnly";
    if (
      semantics.origin === "agent_runtime" ||
      semantics.uiVisibility === "hidden" ||
      semantics.transcriptVisibility === "hidden"
    ) {
      return "hiddenSynthetic";
    }
  }
  const hasModelOnlyPart = parts.some((part) => {
    const meta = metadataRecord(part.metadata);
    return meta?.visibility === "model-only" || stringValue(meta?.source) === "goal-continuation";
  });
  if (info.visibility === "model-only" || hasModelOnlyPart) return "providerContextOnly";
  const infoMetadata = metadataRecord(info.metadata);
  const isTimelineOnly =
    semantics?.kind === "timeline_event" ||
    stringValue(info.source) === "fork" ||
    stringValue(infoMetadata?.source) === "fork" ||
    parts.some((part) => {
      const meta = metadataRecord(part.metadata);
      if (part.type === "timeline") return true;
      const forkContext = asRecord(meta?.forkContext);
      if (forkContext?.kind === "session_fork") return true;
      return (
        part.type === "compaction" &&
        (typeof meta?.timelineStatus === "string" || typeof part.summaryMessageId === "string")
      );
    });
  if (isTimelineOnly) return "timelineOnly";
  const source =
    stringValue(info.source) ??
    stringValue(infoMetadata?.source) ??
    stringValue(semantics?.source) ??
    parts
      .map((part) => stringValue(metadataRecord(part.metadata)?.source))
      .find((value): value is string => Boolean(value));
  if (source === "fork") return "timelineOnly";
  if (source !== undefined && PROVIDER_CONTEXT_SYNTHETIC_SOURCES.has(source)) {
    return "providerContextOnly";
  }
  const joined = parts
    .filter((part) => part.type === "text" && part.ignored !== true)
    .map((part) => partTextOf(part))
    .join("");
  const trimmedStart = joined.trimStart();
  const hasLegacySystemText =
    trimmedStart.startsWith('<system-reminder source="goal-continuation">') ||
    (trimmedStart.startsWith("<system-reminder>") &&
      (trimmedStart.includes("Continue working toward the active session goal.") ||
        trimmedStart.includes("Current session goal state"))) ||
    trimmedStart.includes("Conversation rewind applied.") ||
    trimmedStart.includes("Workspace rewind applied.");
  if (hasLegacySystemText) return "providerContextOnly";
  const hasSynthetic = info.synthetic === true || parts.some((part) => part.synthetic === true);
  const hasLegacyNotificationText =
    trimmedStart.startsWith("<task-notification>") ||
    trimmedStart.startsWith("<subagent-notification>");
  if (hasSynthetic && hasLegacyNotificationText) return "providerContextOnly";
  if (hasSynthetic) return "hiddenSynthetic";
  return info.role === "assistant" ? "visibleAssistant" : "realUserInput";
}

function textPartsOf(parts: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  return parts.filter((part) => part.type === "text");
}

function isModelOnlySyntheticUserMessage(
  info: Record<string, unknown>,
  parts: readonly Record<string, unknown>[],
): boolean {
  if (info.role !== "user") return false;
  const infoMetadata = metadataRecord(info.metadata);
  if (
    stringValue(info.source) === "subagent_message" ||
    stringValue(infoMetadata?.source) === "subagent_message" ||
    parts.some(
      (part) =>
        part.type === "text" &&
        stringValue(metadataRecord(part.metadata)?.source) === "subagent_message",
    )
  ) {
    return true;
  }
  const policy = projectionPolicy(info, parts);
  return policy === "providerContextOnly" || policy === "hiddenSynthetic";
}

function isCompactSummaryMessage(
  info: Record<string, unknown>,
  parts: readonly Record<string, unknown>[],
): boolean {
  if (info.role !== "user") return false;
  return parts.some((part) => {
    if (part.type !== "compaction") return false;
    const meta = metadataRecord(part.metadata);
    return typeof meta?.timelineStatus !== "string";
  });
}

function isGoalContinuationReminderText(text: string): boolean {
  const normalized = text.trimStart();
  return (
    normalized.startsWith('<system-reminder source="goal-continuation">') ||
    (normalized.startsWith("<system-reminder>") &&
      normalized.includes("Continue working toward the active session goal."))
  );
}

function isGoalStateReminderText(text: string): boolean {
  const normalized = text.trimStart();
  return (
    normalized.startsWith("<system-reminder>") && normalized.includes("Current session goal state")
  );
}

function isGoalContinuationReminderMessage(
  info: Record<string, unknown>,
  parts: readonly Record<string, unknown>[],
): boolean {
  if (info.role !== "user") return false;
  const joined = textPartsOf(parts)
    .map((part) => partTextOf(part))
    .join("");
  return (
    stringValue(info.source) === "goal-continuation" ||
    stringValue(metadataRecord(info.metadata)?.source) === "goal-continuation" ||
    isGoalContinuationReminderText(joined)
  );
}

function isGoalModelOnlyReminderMessage(
  info: Record<string, unknown>,
  parts: readonly Record<string, unknown>[],
): boolean {
  return (
    info.role === "user" &&
    (isGoalContinuationReminderMessage(info, parts) ||
      isGoalStateReminderText(
        textPartsOf(parts)
          .map((part) => partTextOf(part))
          .join(""),
      ))
  );
}

/** 与 resolveZCodeVisibleSessionTitle 的首条 user 选择一致：realUserInput 且非 goal model-only 提醒。 */
function isRealUserInputForTitle(
  info: Record<string, unknown>,
  parts: readonly Record<string, unknown>[],
): boolean {
  return (
    info.role === "user" &&
    projectionPolicy(info, parts) === "realUserInput" &&
    !isGoalModelOnlyReminderMessage(info, parts)
  );
}

function latestModelFromInfo(info: Record<string, unknown>) {
  if (info.role === "user") {
    return parseModelSelectionValue(info.modelSelection);
  }
  if (info.role === "assistant") {
    const providerId = info.providerId;
    const modelId = info.modelId;
    if (typeof providerId === "string" && providerId && typeof modelId === "string" && modelId) {
      const selection = parseModelSelectionValue({
        providerId,
        modelId,
        ...(typeof info.reasoningLevel === "string" && info.reasoningLevel
          ? { options: { reasoningLevel: info.reasoningLevel } }
          : {}),
      });
      return selection;
    }
  }
  return undefined;
}

/**
 * 索引事实窄读：只在 `activeMessageIds`（缺省全会话）上计算，不得全量解码 parts。
 * 只取派生所需列（message: data/time_created；text/compaction 片段 data），
 * 可见性/标题/搜索口径与 services 全量推导逐字一致（见实现注释指向的共享真源）。
 * `hasUserVisibleContent` 只算消息侧存在性（标题/target 短路由 Host 侧负责）。
 */
export async function sessionIndexFacts(
  db: DatabaseSync,
  input: { sessionID: SessionId; activeMessageIds?: readonly string[] },
): Promise<SessionIndexFacts> {
  const keys = readOrderedKeys(db, input.sessionID);
  let orderedKeys = keys;
  if (input.activeMessageIds !== undefined) {
    const allowed = new Set(input.activeMessageIds);
    orderedKeys = keys.filter((key) => allowed.has(key.id));
  }
  if (orderedKeys.length === 0) {
    return {
      hasUserVisibleContent: false,
      hasCompletedVisibleAssistantTurn: false,
      searchableText: "",
    };
  }
  const ids = orderedKeys.map((key) => key.id);
  const placeholders = ids.map(() => "?").join(", ");
  const messageRows = db
    .prepare(
      `select id, time_created, data from message
      where session_id = ? and id in (${placeholders})`,
    )
    .all(input.sessionID, ...ids) as unknown as IndexFactMessageRow[];
  const messageInfoById = new Map<string, Record<string, unknown>>();
  const createdAtById = new Map<string, number>();
  for (const row of messageRows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.data) as unknown;
    } catch {
      parsed = undefined;
    }
    const info = asRecord(parsed) ?? {};
    messageInfoById.set(row.id, info);
    createdAtById.set(row.id, row.time_created);
  }
  const partRows = db
    .prepare(
      `select message_id, data from part
      where session_id = ? and message_id in (${placeholders})
        and (json_extract(data, '$.type') = 'text' or json_extract(data, '$.type') = 'compaction')
      order by ${PART_ORDER}`,
    )
    .all(input.sessionID, ...ids) as unknown as IndexFactPartRow[];
  const partsByMessage = new Map<string, Record<string, unknown>[]>();
  for (const row of partRows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.data) as unknown;
    } catch {
      continue;
    }
    const part = asRecord(parsed);
    if (!part) continue;
    const list = partsByMessage.get(row.message_id) ?? [];
    list.push(part);
    partsByMessage.set(row.message_id, list);
  }

  let latestModel: SessionIndexFacts["latestModel"] = undefined;
  for (let index = orderedKeys.length - 1; index >= 0; index -= 1) {
    const info = messageInfoById.get(orderedKeys[index]!.id);
    if (!info) continue;
    const model = latestModelFromInfo(info);
    if (model) {
      latestModel = model;
      break;
    }
  }

  let hasUserVisibleContent = false;
  let derivedTitleText: string | undefined = undefined;
  let firstUserMessage: SessionIndexFacts["firstUserMessage"] = undefined;
  const searchableParts: string[] = [];
  let searchableTotal = 0;

  for (const key of orderedKeys) {
    const info = messageInfoById.get(key.id) ?? {};
    const parts = partsByMessage.get(key.id) ?? [];
    const role = typeof info.role === "string" ? info.role : "";

    if (
      role === "user" &&
      !hasUserVisibleContent &&
      !isModelOnlySyntheticUserMessage(info, parts) &&
      textPartsOf(parts).some((part) => partTextOf(part).trim().length > 0)
    ) {
      hasUserVisibleContent = true;
    }

    if (derivedTitleText === undefined && isRealUserInputForTitle(info, parts)) {
      const text = textPartsOf(parts)
        .map((part) => partTextOf(part))
        .join("")
        .trim();
      if (text) {
        derivedTitleText = text.slice(0, 80);
      }
    }

    const isVisible =
      !isModelOnlySyntheticUserMessage(info, parts) && !isCompactSummaryMessage(info, parts);
    if (isVisible && searchableTotal < SEARCHABLE_TEXT_MAX_CHARS) {
      const texts = textPartsOf(parts);
      if (texts.length > 0) {
        const chosen = role === "assistant" ? texts.slice(-1) : texts;
        for (const part of chosen) {
          const content = partTextOf(part).trim();
          if (!content) continue;
          searchableParts.push(content);
          searchableTotal += content.length;
          if (searchableTotal >= SEARCHABLE_TEXT_MAX_CHARS) break;
        }
      }
    }
  }

  const firstUserKeys = orderedKeys
    .filter((key) => {
      const info = messageInfoById.get(key.id);
      return info?.role === "user";
    })
    .sort((a, b) => {
      const aInfo = messageInfoById.get(a.id) ?? {};
      const bInfo = messageInfoById.get(b.id) ?? {};
      const aCreated = createdAtById.get(a.id) ?? a.time_created;
      const bCreated = createdAtById.get(b.id) ?? b.time_created;
      if (aCreated !== bCreated) return aCreated - bCreated;
      return String(a.id).localeCompare(String(b.id));
    });
  const firstKey = firstUserKeys[0];
  if (firstKey) {
    const parts = partsByMessage.get(firstKey.id) ?? [];
    const text = parts.map((part) => (part.type === "text" ? partTextOf(part) : "")).join("\n");
    firstUserMessage = {
      createdAt: createdAtById.get(firstKey.id) ?? firstKey.time_created,
      text,
    };
  }

  // 最近可见消息是否为已完成 assistant（供任务状态派生，与 Host 全量口径一致）：
  // 从尾向前找第一条可见消息，role=assistant、finish 非 tool-calls 续调、time.completed 为数字。
  let hasCompletedVisibleAssistantTurn = false;
  for (let index = orderedKeys.length - 1; index >= 0; index -= 1) {
    const info = messageInfoById.get(orderedKeys[index]!.id) ?? {};
    const parts = partsByMessage.get(orderedKeys[index]!.id) ?? [];
    if (isModelOnlySyntheticUserMessage(info, parts) || isCompactSummaryMessage(info, parts)) {
      continue;
    }
    const finish =
      typeof info.finish === "string" ? info.finish.trim().toLowerCase().replace(/_/g, "-") : "";
    const time = (info.time ?? {}) as Record<string, unknown>;
    hasCompletedVisibleAssistantTurn =
      info.role === "assistant" && finish !== "tool-calls" && typeof time.completed === "number";
    break;
  }

  return {
    ...(latestModel ? { latestModel } : {}),
    hasUserVisibleContent,
    hasCompletedVisibleAssistantTurn,
    ...(derivedTitleText !== undefined ? { derivedTitleText } : {}),
    ...(firstUserMessage ? { firstUserMessage } : {}),
    searchableText: searchableParts.join("\n").slice(0, SEARCHABLE_TEXT_MAX_CHARS),
  };
}

/** 按 user 消息的 `anchor.sourceCommandId` 定序取第一条匹配的 id，无则 null。 */
export async function findUserMessageIdBySourceCommandId(
  db: DatabaseSync,
  input: { sessionID: SessionId; sourceCommandId: string },
): Promise<string | null> {
  const rows = db
    .prepare(
      `select id from message
      where session_id = ? and json_extract(data, '$.role') = 'user'
        and json_extract(data, '$.anchor.sourceCommandId') = ?
      order by ${MESSAGE_ORDER}
      limit 1`,
    )
    .all(input.sessionID, input.sourceCommandId) as unknown as Array<{ id: string }>;
  return rows[0]?.id ?? null;
}

const METADATA_KEY_PATTERN = /^[A-Za-z0-9_-]+$/;

/** 按 `info.metadata[key] === value` 定序取第一条匹配的 id，无则 null。key 非法抛错。 */
export async function findMessageIdByMetadataValue(
  db: DatabaseSync,
  input: { sessionID: SessionId; key: string; value: string },
): Promise<string | null> {
  if (!METADATA_KEY_PATTERN.test(input.key)) {
    throw new Error(`Invalid metadata key: ${input.key}`);
  }
  const rows = db
    .prepare(
      `select id from message
      where session_id = ? and json_extract(data, '$.metadata.${input.key}') = ?
      order by ${MESSAGE_ORDER}
      limit 1`,
    )
    .all(input.sessionID, input.value) as unknown as Array<{ id: string }>;
  return rows[0]?.id ?? null;
}

/**
 * 命令事实双口径窄查（入口清单 #26）：timeline 侧取 part 表 timeline 片段的
 * sourceCommandId，anchor 侧取 message 表 anchor.sourceCommandId，两列均按
 * 稳定序首次出现去重。与全量迭代逐字等价：全量 timeline 以 Map 尾覆盖写入
 * （值恒为 accepted/0），首次出现序枚举的成员集与键序一致；anchor 全量首命中
 * 即止（后续重复跳过），首次出现去重一致。非字符串/空串在 SQL 侧 is not null
 * 之外于 JS 再过滤，与全量对空 sourceCommandId 的跳过一致。
 */
export async function sourceCommandIdFacts(
  db: DatabaseSync,
  input: { sessionID: SessionId },
): Promise<{ timelineSourceCommandIds: string[]; anchorSourceCommandIds: string[] }> {
  const timelineRows = db
    .prepare(
      `select json_extract(data, '$.sourceCommandId') as cid from part
      where session_id = ?
        and json_extract(data, '$.type') = 'timeline'
        and json_extract(data, '$.sourceCommandId') is not null
      order by ${PART_ORDER}`,
    )
    .all(input.sessionID) as unknown as Array<{ cid: unknown }>;
  const anchorRows = db
    .prepare(
      `select json_extract(data, '$.anchor.sourceCommandId') as cid from message
      where session_id = ?
        and json_extract(data, '$.anchor.sourceCommandId') is not null
      order by ${MESSAGE_ORDER}`,
    )
    .all(input.sessionID) as unknown as Array<{ cid: unknown }>;
  const dedupe = (rows: Array<{ cid: unknown }>): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const row of rows) {
      if (typeof row.cid !== "string" || row.cid.length === 0) continue;
      if (seen.has(row.cid)) continue;
      seen.add(row.cid);
      out.push(row.cid);
    }
    return out;
  };
  return {
    timelineSourceCommandIds: dedupe(timelineRows),
    anchorSourceCommandIds: dedupe(anchorRows),
  };
}

// ── legacy 快照派生窄读（入口清单 #10/#29；见 long-conversation-performance.md
// "旧协议快照有界口径"）──
// 派生面与 wire 面分离时，mapper 的标题回退、context usage/cache、goal stats 与
// todo groups 不再需要全量消息数组：本函数只透传原始值归约行，取整/合法性二次判定
// 仍由 mapper 纯函数完成，与全量路径逐字段一致。只取 message(data + time_created)
// 与 text/tool/compaction 片段 data（json_extract 过滤），不全量解码 parts；
// token/boundary/state 原样透传，禁止在此处取整或改写透传值（全量路径会把非整数
// token 喂给 positiveInteger/nonNegativeInteger 判缺失，窄查必须保留原值；
// 仅尾部候选的停止扫描须镜像 mapper 可用性：boundary 正整数、assistant tokens
// 按 contextUsedFromTokens 可用才命中，否则继续向尾扫描，cache 累计同镜像
// nonNegativeInteger，否则窄查会把不可用候选当作水位终点）。
// ack 排除在此精确判定：parentID 命中 createdMessageId、text 片段实际 join 后
// trim 等于或以换行结尾 ack 文案——与 bootstrap isRewindCommandAckMessage 逐分支一致。

type SnapshotDerivedMessageRow = {
  id: string;
  time_created: number;
  data: string;
};

type SnapshotDerivedPartRow = {
  message_id: string;
  data: string;
};

function parseLightRecord(data: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(data) as unknown);
  } catch {
    return undefined;
  }
}

function snapshotPositiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function snapshotNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

// 镜像 mapper contextUsedFromTokens 的可用性（决定尾扫是否停在此条）：
// total 正整数可用，否则 input 正整数可用（output 只影响 used 数值，不影响可用性）。
function snapshotTokenUsageAvailable(tokens: TokenUsageInfo): boolean {
  if (snapshotPositiveInteger(tokens.total) !== undefined) return true;
  return snapshotPositiveInteger(tokens.input) !== undefined;
}

function rawTokensOf(info: Record<string, unknown>): TokenUsageInfo {
  const tokens = asRecord(info.tokens) ?? {};
  const cache = asRecord(tokens.cache) ?? {};
  return {
    ...(typeof tokens.total === "number" ? { total: tokens.total } : {}),
    input: (tokens.input ?? 0) as number,
    output: (tokens.output ?? 0) as number,
    reasoning: (tokens.reasoning ?? 0) as number,
    cache: {
      read: (cache.read ?? 0) as number,
      write: (cache.write ?? 0) as number,
    },
  } as TokenUsageInfo;
}

export async function sessionSnapshotDerivedFacts(
  db: DatabaseSync,
  input: {
    sessionID: SessionId;
    activeMessageIds?: readonly string[];
    rewindAckTargets?: ReadonlyArray<{ createdMessageId: string; targetMessageId: string }>;
  },
): Promise<SessionSnapshotDerivedFacts> {
  const keys = readOrderedKeys(db, input.sessionID);
  let orderedKeys = keys;
  if (input.activeMessageIds !== undefined) {
    const allowed = new Set(input.activeMessageIds);
    orderedKeys = keys.filter((key) => allowed.has(key.id));
  }
  const empty: SessionSnapshotDerivedFacts = {
    goalAssistantRows: [],
    todoWriteRows: [],
    rewindAckMessageIds: [],
  };
  if (orderedKeys.length === 0) {
    return empty;
  }
  const ids = orderedKeys.map((key) => key.id);
  const messageRows = db
    .prepare(
      `select id, time_created, data from message
      where session_id = ? and id in (${ids.map(() => "?").join(", ")})
      order by ${MESSAGE_ORDER}`,
    )
    .all(input.sessionID, ...ids) as unknown as SnapshotDerivedMessageRow[];
  const orderedMessageRows: Array<{
    id: string;
    time_created: number;
    info: Record<string, unknown>;
  }> = [];
  const rowById = new Map(messageRows.map((row) => [row.id, row] as const));
  for (const key of orderedKeys) {
    const row = rowById.get(key.id);
    if (!row) continue;
    const info = parseLightRecord(row.data) ?? {};
    orderedMessageRows.push({ id: row.id, time_created: row.time_created, info });
  }
  // 片段只取 text/tool/compaction 三类（派生实际消费面），按 part 稳定序归约；
  // 不按活动集拼 SQL 占位符（active 集可能数万，超 SQLite 变量上限）——以 session
  // 为界全量取三类片段后在 JS 侧按活动集过滤，片段总量远小于消息+全片段。
  const partRows = db
    .prepare(
      `select message_id, data from part
      where session_id = ? and json_extract(data, '$.type') in ('text', 'tool', 'compaction')
      order by ${PART_ORDER}`,
    )
    .all(input.sessionID) as unknown as SnapshotDerivedPartRow[];
  const activeSet = input.activeMessageIds !== undefined ? new Set(input.activeMessageIds) : null;
  const textByMessage = new Map<string, Record<string, unknown>[]>();
  const compactionByMessage = new Map<string, Record<string, unknown>[]>();
  const toolByMessage = new Map<string, Record<string, unknown>[]>();
  for (const row of partRows) {
    if (activeSet && !activeSet.has(row.message_id)) continue;
    const part = parseLightRecord(row.data);
    if (!part) continue;
    const bucket =
      part.type === "text"
        ? textByMessage
        : part.type === "tool"
          ? toolByMessage
          : compactionByMessage;
    const list = bucket.get(row.message_id) ?? [];
    list.push(part);
    bucket.set(row.message_id, list);
  }

  // ① 首条 user：按 info.time.created + id 排序（与 mapper compareMessagesByCreatedTime
  // 一致），全部片段以 "\n" join、非 text 为空串（与 readMessageText 一致）。
  // 三类片段已按稳定序收齐；其余类型片段在 join 中为空串，形态等价。
  let firstUserMessage: SessionSnapshotDerivedFacts["firstUserMessage"];
  const sortedByCreated = [...orderedMessageRows].sort((a, b) => {
    const aCreated = lightCreatedAt(a.info) ?? a.time_created;
    const bCreated = lightCreatedAt(b.info) ?? b.time_created;
    if (aCreated !== bCreated) return aCreated - bCreated;
    return String(a.id).localeCompare(String(b.id));
  });
  for (const row of sortedByCreated) {
    if (row.info.role !== "user") continue;
    // 全片段 "\n" join 的非 text 占位不可由三类子集重建长度：必须回读该消息全片段。
    const fullParts = db
      .prepare(
        `select data from part where session_id = ? and message_id = ?
        order by ${PART_ORDER}`,
      )
      .all(input.sessionID, row.id) as unknown as Array<{ data: string }>;
    const text = fullParts
      .map((partRow) => {
        const part = parseLightRecord(partRow.data);
        return part?.type === "text" && typeof part.text === "string" ? part.text : "";
      })
      .join("\n");
    firstUserMessage = {
      createdAt: lightCreatedAt(row.info) ?? row.time_created,
      text,
    };
    break;
  }

  // ② context usage 尾部候选 + ③ cache 累计：与 contextUsageFromPersistedMessages /
  // contextCacheUsageFromMessages 同迭代序（稳定序正序累计、尾部候选从尾向前）。
  let contextUsageCandidate: SessionSnapshotDerivedFacts["contextUsageCandidate"];
  let cacheUsage: SessionSnapshotDerivedFacts["cacheUsage"];
  let cumulativeUsage: SessionSnapshotDerivedFacts["cumulativeUsage"];
  {
    let inputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let cumulativeInputTokens = 0;
    let cumulativeOutputTokens = 0;
    let cumulativeCacheReadTokens = 0;
    let cumulativeCacheWriteTokens = 0;
    let requestCount = 0;
    let latestInputTokens = 0;
    let latestCacheReadTokens = 0;
    let latestCacheWriteTokens = 0;
    for (const row of orderedMessageRows) {
      if (row.info.role !== "assistant" || row.info.summary) continue;
      const tokens = asRecord(row.info.tokens) ?? {};
      const cache = asRecord(tokens.cache) ?? {};
      // 与 contextCacheUsageFromMessages 同口径：非负整数才计入，非整数/负数记 0。
      const input = snapshotNonNegativeInteger(tokens.input) ?? 0;
      const output = snapshotNonNegativeInteger(tokens.output) ?? 0;
      const read = snapshotNonNegativeInteger(cache.read) ?? 0;
      const write = snapshotNonNegativeInteger(cache.write) ?? 0;
      cumulativeInputTokens += input;
      cumulativeOutputTokens += output;
      cumulativeCacheReadTokens += read;
      cumulativeCacheWriteTokens += write;
      if (input <= 0 && read <= 0 && write <= 0) continue;
      requestCount += 1;
      inputTokens += input;
      cacheReadTokens += read;
      cacheWriteTokens += write;
      latestInputTokens = input;
      latestCacheReadTokens = read;
      latestCacheWriteTokens = write;
    }
    if (requestCount > 0) {
      cacheUsage = {
        totalInputTokens: inputTokens,
        totalCacheReadTokens: cacheReadTokens,
        totalCacheWriteTokens: cacheWriteTokens,
        hitRateRequestCount: requestCount,
        latestInputTokens,
        latestCacheReadTokens,
        latestCacheWriteTokens,
      };
    }
    if (
      cumulativeInputTokens > 0 ||
      cumulativeOutputTokens > 0 ||
      cumulativeCacheReadTokens > 0 ||
      cumulativeCacheWriteTokens > 0
    ) {
      cumulativeUsage = {
        inputTokens: cumulativeInputTokens,
        outputTokens: cumulativeOutputTokens,
        cacheReadTokens: cumulativeCacheReadTokens,
        cacheWriteTokens: cumulativeCacheWriteTokens,
      };
    }
    for (let index = orderedMessageRows.length - 1; index >= 0; index -= 1) {
      const row = orderedMessageRows[index]!;
      if (row.info.role === "user" && row.info.summary) {
        const compactPart = (compactionByMessage.get(row.id) ?? []).find(
          (part) => part.compactBoundary,
        );
        if (compactPart) {
          const boundary = asRecord(compactPart.compactBoundary) ?? {};
          // 与全量路径同口径：true ?? post 先按空值合并选值（0/非整数present 时
          // 不回落 post），再经 positiveInteger 判定；不可用时继续向尾扫描，
          // 不能在此停住，否则会把压缩前水位误当终点并越过其后的可用候选。
          const rawTokens = boundary.truePostCompactTokenCount ?? boundary.postCompactTokenCount;
          const tokens = typeof rawTokens === "number" ? rawTokens : null;
          if (tokens !== null && snapshotPositiveInteger(tokens) !== undefined) {
            contextUsageCandidate = { kind: "compactionBoundary", tokens };
            break;
          }
          continue;
        }
      }
      if (row.info.role !== "assistant" || row.info.summary) continue;
      const assistantTokens = rawTokensOf(row.info);
      // 与 contextUsedFromTokens 同口径：tokens 不可用时继续向尾扫描找前一条可用
      // assistant（旧实现无条件 break，会在尾部零-token assistant 处误停）。
      if (!snapshotTokenUsageAvailable(assistantTokens)) continue;
      contextUsageCandidate = {
        kind: "assistantTokens",
        tokens: assistantTokens,
      };
      break;
    }
  }

  // ④ goal 轮次原始行：每条 assistant 一行，tokens/toolCallCount 原样透传，
  // 分桶与 tokenTotal 仍在 mapper 复用原纯函数（timeline 在 projection 侧）。
  const goalAssistantRows: SessionSnapshotDerivedFacts["goalAssistantRows"] = [];
  for (const row of orderedMessageRows) {
    if (row.info.role !== "assistant") continue;
    const time = asRecord(row.info.time) ?? {};
    goalAssistantRows.push({
      messageId: row.id as MessageId,
      createdAt: (typeof time.created === "number" ? time.created : row.time_created) as number,
      ...(typeof time.completed === "number" ? { completedAt: time.completed } : {}),
      tokens: rawTokensOf(row.info),
      toolCallCount: (toolByMessage.get(row.id) ?? []).length,
    });
  }

  // ⑤ TodoWrite 候选行：tool 名归一化命中才进表（与 mapper isTodoWriteToolName 一致），
  // 主代理来源与 input 校验仍在 mapper 复用 isMainAgentToolProjectionSource/readTodosFromToolInput。
  const todoWriteRows: SessionSnapshotDerivedFacts["todoWriteRows"] = [];
  for (const row of orderedMessageRows) {
    if (row.info.role !== "assistant") continue;
    const time = asRecord(row.info.time) ?? {};
    const createdAt = (
      typeof time.created === "number" ? time.created : row.time_created
    ) as number;
    for (const part of toolByMessage.get(row.id) ?? []) {
      const tool = typeof part.tool === "string" ? part.tool : "";
      if (tool.toLowerCase().replace(/[_\s-]/g, "") !== "todowrite") continue;
      const partMetadata = asRecord(part.metadata);
      todoWriteRows.push({
        messageId: row.id as MessageId,
        createdAt,
        ...(typeof time.completed === "number" ? { completedAt: time.completed } : {}),
        tool,
        ...(partMetadata ? { partMetadata } : {}),
        state: part.state as ToolState,
      });
    }
  }

  // ⑥ rewind ack 精确判定（仅 rewindAckTargets 非空时计算 text 侧）。
  const rewindAckMessageIds: MessageId[] = [];
  const targetByCreated = new Map<string, string>();
  for (const target of input.rewindAckTargets ?? []) {
    targetByCreated.set(target.createdMessageId, target.targetMessageId);
  }
  if (targetByCreated.size > 0) {
    for (const row of orderedMessageRows) {
      if (row.info.role !== "assistant") continue;
      const parentID = typeof row.info.parentID === "string" ? row.info.parentID : "";
      const targetMessageId = targetByCreated.get(parentID);
      if (!targetMessageId) continue;
      const text = (textByMessage.get(row.id) ?? [])
        .map((part) => (typeof part.text === "string" ? part.text : ""))
        .join("")
        .trim();
      const ackText = `Rewound conversation to before message ${targetMessageId}.`;
      if (text === ackText || text.endsWith(`\n${ackText}`)) {
        rewindAckMessageIds.push(row.id as MessageId);
      }
    }
  }

  return {
    ...(firstUserMessage ? { firstUserMessage } : {}),
    ...(contextUsageCandidate ? { contextUsageCandidate } : {}),
    ...(cacheUsage ? { cacheUsage } : {}),
    ...(cumulativeUsage ? { cumulativeUsage } : {}),
    goalAssistantRows,
    todoWriteRows,
    rewindAckMessageIds,
  };
}

/**
 * `messageIds` 中是否存在可见真实用户消息；判定与 session-title.ts 的
 * `isVisibleRealUserMessage` 在 info 层等价（user 且非 synthetic 且非 model-only）。
 */
export async function hasVisibleRealUserMessageAmong(
  db: DatabaseSync,
  input: { sessionID: SessionId; messageIds: readonly string[] },
): Promise<boolean> {
  if (input.messageIds.length === 0) return false;
  const ids = [...new Set(input.messageIds)];
  const placeholders = ids.map(() => "?").join(", ");
  const count = db
    .prepare(
      `select count(*) as n from message
      where session_id = ? and id in (${placeholders})
        and json_extract(data, '$.role') = 'user'
        and json_extract(data, '$.synthetic') is not 1
        and json_extract(data, '$.visibility') is not 'model-only'`,
    )
    .get(input.sessionID, ...ids) as unknown as { n: number } | undefined;
  return (count?.n ?? 0) > 0;
}

export async function messageWithParts(
  db: DatabaseSync,
  input: { sessionID: SessionId; messageID: MessageId },
): Promise<MessageWithParts | null> {
  const messageRow = db
    .prepare("select * from message where id = ? and session_id = ?")
    .get(input.messageID, input.sessionID) as unknown as MessageRow | undefined;
  if (!messageRow) return null;

  const partRows = db
    .prepare(
      `
      select * from part
      where message_id = ? and session_id = ?
      order by sequence is null, sequence, time_created, id
      `,
    )
    .all(input.messageID, input.sessionID) as unknown as PartRow[];
  return {
    info: decodeMessageRow(messageRow),
    parts: partRows.map(decodePartRow),
  };
}

// ── HistoryRead 有界文本页（入口清单 #1，见 docs/specs/session-history-tools.md）──
// 与旧 buildTurns + renderTurnsPage 全量路径逐字等价：段头 `[序号] 时间 role`、
// 段间 "\n\n"、文本片段过滤（trim 为空丢弃、原样 join("\n")、空串再滤）、
// wantMessage 的 role/semantics 判定。但实现上按消息逐条流式迭代 text 片段
// （走 part_history_text_idx 覆盖索引），只保留页窗口内的段块，全文总量只累加
// 长度，禁止把整个会话拼成 full 字符串或解码全部行。
// 段判定必须与 contracts 的 wantMessage 逐分支一致，改一处必须同步另一处并
// 重跑 boundedMessageReads 与 historyTextPage 差分测试。

type HistorySegmentMeta = {
  messageId: string;
  role: "user" | "assistant";
  at: number | null;
  length: number;
};

function historyTextWant(info: MessageInfo, roleWanted: "assistant" | "user" | "both"): boolean {
  if (info.role !== "user" && info.role !== "assistant") return false;
  const sem = info.semantics;
  if (sem?.kind === "timeline_event") return false;
  if (sem?.transcriptVisibility === "hidden") return false;
  const wantUser = roleWanted === "user" || (roleWanted === "both" && info.role === "user");
  if (wantUser && sem?.origin !== "real_user") return false;
  return roleWanted === "both" || info.role === roleWanted;
}

// 与 contracts formatHistoryTime 逐字一致：有效时间才格式化，否则 "-"。
function formatHistoryTextTime(ms: number | null): string {
  const date = ms ? new Date(ms) : undefined;
  if (!date || Number.isNaN(date.getTime())) return "-";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function parseLightMessage(data: string): Record<string, unknown> {
  const value = JSON.parse(data) as unknown;
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function lightCreatedAt(light: Record<string, unknown> | undefined): number | null {
  const time = light?.time as { created?: unknown } | undefined;
  return typeof time?.created === "number" ? time.created : null;
}

export async function historyTextPage(
  db: DatabaseSync,
  input: {
    sessionID: SessionId;
    role: "assistant" | "user" | "both";
    fromSegment?: number | null;
    offset?: number;
    maxChars?: number;
  },
): Promise<HistoryTextPageFacts> {
  // 发布开关：未发布副本（会话行缺席）不得经文本页暴露暂存行。
  const keys = sessionExists(db, input.sessionID) ? readOrderedKeys(db, input.sessionID) : [];
  const toolRow = db
    .prepare(
      "select count(*) as n from part where session_id = ? and json_extract(data, '$.type') = 'tool'",
    )
    .get(input.sessionID) as unknown as { n: number } | undefined;
  const toolCallCount = toolRow?.n ?? 0;

  const budget =
    input.maxChars === undefined || input.maxChars === 0
      ? HISTORY_DEFAULT_MAX_CHARS
      : input.maxChars;

  // 窗口定位须先知道各段块长：流式扫一遍只建段界（消息 id + 块长），不保留正文。
  // 消息行判定走轻量列（role + semantics 子字段 + time.created），避免全量解码；
  // 页窗口确定后只对窗口内段点读正文。此为两遍有界读，两遍都只碰 text 片段。
  const segments: HistorySegmentMeta[] = [];
  let totalChars = 0;
  if (keys.length > 0) {
    const placeholders = keys.map(() => "?").join(", ");
    const messageRows = db
      .prepare(`select id, data from message where session_id = ? and id in (${placeholders})`)
      .all(input.sessionID, ...keys.map((key) => key.id)) as unknown as Array<{
      id: string;
      data: string;
    }>;
    const lightById = new Map<string, Record<string, unknown>>();
    for (const row of messageRows) lightById.set(row.id, parseLightMessage(row.data));
    const textPartStatement = db.prepare(
      `select message_id, data from part
      where json_extract(data, '$.type') = 'text' and session_id = ?
      order by message_id, sequence is null, sequence, time_created, id`,
    );
    // 片段按 message_id 字典序流式迭代（走覆盖索引），但段序必须服从消息稳定序
    // （keys 的 sequence/time_created/rowid）：先按 id 字典序收齐各段长度，
    // 再按 keys 下标重排后统一计算段号头与 totalChars，避免 id 命名与
    // 稳定序不一致时段号头错位（boundedMessageReads 差分测试覆盖）。
    const keyIndexById = new Map<string, number>();
    keys.forEach((key, index) => keyIndexById.set(key.id, index));
    const rawSegments: Array<Omit<HistorySegmentMeta, "length"> & { textLength: number }> = [];
    let currentId: string | null = null;
    let currentWanted = false;
    let currentTextLength = 0;
    let currentPieceCount = 0;
    const finishSegment = (): void => {
      if (currentId === null || currentPieceCount === 0) return;
      const light = lightById.get(currentId);
      const at = lightCreatedAt(light);
      const role = light?.role === "assistant" ? "assistant" : "user";
      rawSegments.push({ messageId: currentId, role, at, textLength: currentTextLength });
    };
    for (const record of textPartStatement.iterate(input.sessionID) as Iterable<{
      message_id: string;
      data: string;
    }>) {
      if (currentId !== null && record.message_id !== currentId) {
        finishSegment();
        currentId = null;
        currentWanted = false;
        currentTextLength = 0;
        currentPieceCount = 0;
      }
      if (currentId === null) {
        currentId = record.message_id;
        const light = lightById.get(record.message_id);
        const info = light
          ? (decodeMessageRow({
              id: record.message_id,
              session_id: input.sessionID,
              sequence: null,
              time_created: 0,
              time_updated: 0,
              data: JSON.stringify(light),
            } as MessageRow) as MessageInfo)
          : null;
        currentWanted = info ? historyTextWant(info, input.role) : false;
      }
      if (!currentWanted) continue;
      const part = decodePartRow({
        id: "",
        message_id: record.message_id,
        session_id: input.sessionID,
        sequence: null,
        time_created: 0,
        time_updated: 0,
        data: record.data,
      } as PartRow);
      if (part.type !== "text") continue;
      if (part.text.trim() === "") continue;
      if (part.text === "") continue;
      currentTextLength += part.text.length + (currentPieceCount > 0 ? 1 : 0);
      currentPieceCount += 1;
    }
    finishSegment();
    // 按消息稳定序（keys 下标）重排后统一计算段号头长与全文总量。
    rawSegments.sort(
      (a, b) =>
        (keyIndexById.get(a.messageId) ?? Number.MAX_SAFE_INTEGER) -
        (keyIndexById.get(b.messageId) ?? Number.MAX_SAFE_INTEGER),
    );
    for (const seg of rawSegments) {
      const head = `[${segments.length + 1}] ${formatHistoryTextTime(seg.at)} ${seg.role}\n`;
      const length = head.length + seg.textLength;
      segments.push({ messageId: seg.messageId, role: seg.role, at: seg.at, length });
      totalChars += length + (segments.length > 1 ? 2 : 0);
    }
  }

  const totalSegments = segments.length;
  const startOffset = resolvePageStart(segments, input);
  const outOfRange = startOffset >= totalChars;
  const endOffset = Math.min(totalChars, startOffset + budget);
  const nextOffset = endOffset >= totalChars ? null : endOffset;

  let content = "";
  if (outOfRange) {
    content = "（offset 已超出全文长度，没有更多内容）";
  } else {
    const pieces: string[] = [];
    let remaining = endOffset - startOffset;
    for (let i = 0; i < segments.length && remaining > 0; i++) {
      // 全文坐标：段 i 块区间 [blockStart, blockEnd)，段间分隔符占 2 字符，
      // 分页必须按全文逐字切片（含跨段分隔符），与真源 full.slice 逐字一致。
      const blockStart = pageStartOf(segments, i);
      const blockEnd = blockStart + segments[i].length;
      const segNumber = i + 1;
      const block = readSegmentBlockText(db, input.sessionID, segments[i], segNumber);
      if (i > 0 && remaining > 0) {
        const sepStart = blockStart - 2;
        const sepEnd = Math.min(blockStart, endOffset);
        if (sepEnd > startOffset && sepStart < endOffset) {
          const take = Math.min(sepEnd - Math.max(sepStart, startOffset), remaining);
          pieces.push(
            "\n\n".slice(
              Math.max(sepStart, startOffset) - sepStart,
              Math.max(sepStart, startOffset) - sepStart + take,
            ),
          );
          remaining -= take;
        }
        if (remaining <= 0) break;
      }
      if (blockEnd <= startOffset || blockStart >= endOffset) continue;
      const skip = Math.max(0, startOffset - blockStart);
      const slice = block.slice(skip, skip + remaining);
      pieces.push(slice);
      remaining -= slice.length;
    }
    content = pieces.join("");
  }
  return {
    content,
    totalSegments,
    totalChars,
    toolCallCount,
    startOffset,
    endOffset,
    nextOffset,
    viaSegment:
      input.fromSegment !== undefined && input.fromSegment !== null ? input.fromSegment : null,
  };
}

function pageStartOf(segments: readonly HistorySegmentMeta[], index: number): number {
  let acc = 0;
  for (let i = 0; i < index; i++) acc += segments[i].length + 2;
  return acc;
}

function resolvePageStart(
  segments: readonly HistorySegmentMeta[],
  input: { fromSegment?: number | null; offset?: number },
): number {
  if (input.fromSegment !== undefined && input.fromSegment !== null) {
    let acc = 0;
    for (let i = 0; i < input.fromSegment - 1 && i < segments.length; i++) {
      acc += segments[i].length + 2;
    }
    return acc;
  }
  return input.offset ?? 0;
}

function locateSegmentIndex(segments: readonly HistorySegmentMeta[], startOffset: number): number {
  for (let i = 0; i < segments.length; i++) {
    const start = pageStartOf(segments, i);
    if (startOffset < start + segments[i].length) return i;
  }
  return segments.length;
}

function readSegmentBlockText(
  db: DatabaseSync,
  sessionID: SessionId,
  segment: HistorySegmentMeta,
  segmentNumber: number,
): string {
  const partRows = db
    .prepare(
      `select session_id, message_id, sequence, time_created, id, data from part
      where json_extract(data, '$.type') = 'text' and session_id = ? and message_id = ?
      order by sequence is null, sequence, time_created, id`,
    )
    .all(sessionID, segment.messageId) as unknown as PartRow[];
  const texts: string[] = [];
  for (const row of partRows) {
    const part = decodePartRow(row);
    if (part.type !== "text") continue;
    if (part.text.trim() === "") continue;
    if (part.text === "") continue;
    texts.push(part.text);
  }
  const head = `[${segmentNumber}] ${formatHistoryTextTime(segment.at)} ${segment.role}\n`;
  return head + texts.join("\n");
}
