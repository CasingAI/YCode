import type { DatabaseSync } from "node:sqlite";
import type {
  MessageId,
  MessageInfo,
  MessagePart,
  MessageWithParts,
  PartId,
  SessionId,
  SessionStorePort,
} from "@zcode/contracts";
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
export async function saveMessage(
  db: DatabaseSync,
  input: MessageInfo,
  copyFrom?: Parameters<SessionStorePort["saveMessage"]>[1],
): Promise<void> {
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

export async function savePart(
  db: DatabaseSync,
  input: MessagePart,
  copyFrom?: Parameters<SessionStorePort["savePart"]>[1],
): Promise<void> {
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
