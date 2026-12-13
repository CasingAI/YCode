import { createRequire } from "node:module";
import {
  ZCODE_AGENT_PROVIDER,
  generateTraceId,
  resolveWorkspaceKey,
  type ZCodeTaskMeta,
} from "@zcode/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { TaskIndexRepo } from "#src/session/taskIndexRepo.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");

// 任务索引库已与官方隔离（docs/specs/desktop-database-channel-sharing.md）：官方在
// 共享聊天库里的置顶、分组、归档不再可见，侧边栏历史改为启动后从共享聊天库的
// sessions 表枚举补行。枚举是只读旁路，写入复用 TaskIndexRepo 的 insert-if-missing，
// 不读消息正文，不在启动关键路径上执行，失败只记日志。
const logger = createServiceLogger("chat-db-task-backfill");

/** 与 zcodeTaskIndexSyncer 首帧种子相同的批次上限：历史会话可能很多，避免一次创建等量 Promise。 */
const BACKFILL_BATCH_SIZE = 64;

export interface ChatDbTaskBackfillResult {
  /** 过滤后进入补行流程的候选行数（不含子代理、已归档、远端与无效行）。 */
  scanned: number;
  /** 实际新插入私有任务索引的行数；已存在的行不计数、不覆盖。 */
  created: number;
}

export type ChatDbTaskBackfillRun = (
  sessionDatabasePath: string,
) => Promise<ChatDbTaskBackfillResult>;

interface ChatDbSessionRow {
  id: unknown;
  trace_id: unknown;
  parent_id: unknown;
  directory: unknown;
  title: unknown;
  title_source: unknown;
  time_created: unknown;
  time_updated: unknown;
  timeline_activity_at: unknown;
}

/**
 * 把共享聊天库 sessions 表的历史会话补进私有任务索引。
 *
 * 与已打开工作区的 v4 sessions-index 实时摄入共用 insert-if-missing 语义：
 * 私有索引里已有的行（含置顶、分组、归档、手动标题）一律跳过，绝不覆盖；
 * 本地删除的 tombstone 行也因此不会被聊天库复活。远端会话（workspace_id 非空）
 * 不走本地枚举，仍由远端 workspace 连接后的订阅摄入负责。
 */
export function createChatDbTaskBackfill(options: {
  taskIndexRepo: TaskIndexRepo;
  /** 对出现新行的工作区发一次 workspace_task_list_changed（spec 时序图的最后一步）。 */
  emitTaskListChanged: (meta: ZCodeTaskMeta) => void;
}): { run: ChatDbTaskBackfillRun } {
  const runsInFlight = new Map<string, Promise<ChatDbTaskBackfillResult>>();

  // 多个工作目录依次准备存储时会上报同一条聊天库路径；并发调用合并为一次枚举。
  async function run(sessionDatabasePath: string): Promise<ChatDbTaskBackfillResult> {
    const existing = runsInFlight.get(sessionDatabasePath);
    if (existing) return existing;
    const promise = executeBackfill({
      sessionDatabasePath,
      taskIndexRepo: options.taskIndexRepo,
      emitTaskListChanged: options.emitTaskListChanged,
    }).finally(() => {
      runsInFlight.delete(sessionDatabasePath);
    });
    runsInFlight.set(sessionDatabasePath, promise);
    return promise;
  }

  return { run };
}

async function executeBackfill(options: {
  sessionDatabasePath: string;
  taskIndexRepo: TaskIndexRepo;
  emitTaskListChanged: (meta: ZCodeTaskMeta) => void;
}): Promise<ChatDbTaskBackfillResult> {
  let database: InstanceType<typeof DatabaseSync>;
  try {
    // 只读打开：与官方 CLI 的 WAL 写入并发共存，绝不触发 journal 回写或建库。
    database = new DatabaseSync(options.sessionDatabasePath, { readOnly: true });
  } catch (error) {
    // 聊天库尚不存在（全新环境）或暂时打不开都不算启动失败，下次启动会重试。
    logger.warn("聊天库任务索引回填跳过：只读打开失败", {
      path: options.sessionDatabasePath,
      error,
    });
    return { scanned: 0, created: 0 };
  }
  try {
    const hasSessionTable = database
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session'")
      .get();
    if (!hasSessionTable) {
      logger.warn("聊天库任务索引回填跳过：sessions 表不存在", {
        path: options.sessionDatabasePath,
      });
      return { scanned: 0, created: 0 };
    }
    const rows = database
      .prepare(
        `SELECT id, trace_id, parent_id, directory, title, title_source,
                time_created, time_updated, timeline_activity_at
         FROM session
         WHERE task_type <> 'subagent_child'
           AND time_archived IS NULL
           AND workspace_id IS NULL`,
      )
      .all() as unknown as ChatDbSessionRow[];

    const metas: ZCodeTaskMeta[] = [];
    for (const row of rows) {
      const meta = toBackfillMeta(row);
      if (meta) metas.push(meta);
    }

    let created = 0;
    let failedCount = 0;
    let firstError: unknown;
    // 每个工作区挑一条最新新行作代表，收口后只发一次列表刷新广播。
    const representatives = new Map<string, ZCodeTaskMeta>();
    for (let offset = 0; offset < metas.length; offset += BACKFILL_BATCH_SIZE) {
      const batch = metas.slice(offset, offset + BACKFILL_BATCH_SIZE);
      const results = await Promise.allSettled(
        batch.map(async (meta) => {
          const seeded = await options.taskIndexRepo.seedTaskMetaIfMissing(meta);
          if (!seeded.created) return;
          created += 1;
          const key = resolveWorkspaceKey({
            workspacePath: meta.workspacePath,
            workspaceIdentity: meta.workspaceIdentity,
          });
          const current = representatives.get(key);
          if (!current || current.updatedAt < meta.updatedAt) representatives.set(key, meta);
        }),
      );
      for (const result of results) {
        if (result.status === "rejected") {
          failedCount += 1;
          firstError ??= result.reason;
        }
      }
    }
    if (failedCount > 0) {
      logger.warn("聊天库任务索引回填部分失败", { failedCount, total: metas.length, firstError });
    }
    for (const meta of representatives.values()) options.emitTaskListChanged(meta);
    logger.info("聊天库任务索引回填完成", {
      scanned: metas.length,
      created,
      workspaces: representatives.size,
    });
    return { scanned: metas.length, created };
  } finally {
    database.close();
  }
}

/** 单行 → 最小 ZCodeTaskMeta；目录缺失或时间非法的行直接丢弃，不做近似猜测。 */
function toBackfillMeta(row: ChatDbSessionRow): ZCodeTaskMeta | null {
  const taskId = typeof row.id === "string" ? row.id.trim() : "";
  const workspacePath = typeof row.directory === "string" ? row.directory.trim() : "";
  const createdAt = row.time_created;
  const updatedAt = row.time_updated;
  if (!taskId || !workspacePath) return null;
  if (
    typeof createdAt !== "number" ||
    typeof updatedAt !== "number" ||
    !Number.isFinite(createdAt) ||
    !Number.isFinite(updatedAt) ||
    createdAt <= 0 ||
    updatedAt <= 0
  ) {
    return null;
  }
  const title = typeof row.title === "string" ? row.title.trim() : "";
  const traceId =
    typeof row.trace_id === "string" && row.trace_id.trim()
      ? row.trace_id.trim()
      : generateTraceId(taskId);
  return {
    taskId,
    traceId,
    title: title || "New session",
    workspacePath,
    createdAt,
    updatedAt,
    ...(typeof row.timeline_activity_at === "number" && row.timeline_activity_at > 0
      ? { timelineActivityAt: row.timeline_activity_at }
      : {}),
    ...(typeof row.parent_id === "string" && row.parent_id.trim()
      ? { forkedFromTaskId: row.parent_id.trim() }
      : {}),
    // 官方侧用户手动改过的标题继承为“手动标题”，避免 YCode 收口时用自动标题覆盖。
    ...(row.title_source === "custom" ? { titleOverridden: true } : {}),
    // 与 sessions-index 首帧种子同一口径：mode 由后续真实快照修正，这里只补列表行。
    mode: "build",
    provider: ZCODE_AGENT_PROVIDER,
  };
}
