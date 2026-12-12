import type { DatabaseSync } from "node:sqlite";

/**
 * fork_copy_job 账本读写（docs/specs/subagent-fork-isolation.md「大前缀复制与发布边界」）。
 *
 * 所有函数都要求调用方在自己的写事务内执行（打开作业、批间登记、中止清理、发布收尾
 * 分别属于 commitForkBundle 的不同短事务）；这里只提供单条 SQL 语义，不自行开关事务，
 * 避免出现嵌套 begin。
 */

type ForkCopyJobRow = {
  source_command_id: string;
  owner_token: string;
  parent_session_id: string;
  child_session_id: string;
  staged_session_ids_json: string;
  time_created: number;
  time_updated: number;
};

export type ForkCopyJobHandle = {
  sourceCommandId: string;
  ownerToken: string;
};

export type OpenForkCopyJobInput = ForkCopyJobHandle & {
  parentSessionId: string;
  childSessionId: string;
  now: number;
  /** 活跃作业宽限期：期内同命令后到方被拒绝，超期视为死作业可接管。 */
  ttlMs: number;
};

export type OpenForkCopyJobResult =
  | { kind: "opened" }
  /** 同命令已有未过期、令牌不同的在途作业：另一进程/调用正在复制，拒绝后到方。 */
  | { kind: "refused"; activeOwnerToken: string };

function readJob(db: DatabaseSync, sourceCommandId: string): ForkCopyJobRow | undefined {
  return db
    .prepare("select * from fork_copy_job where source_command_id = ?")
    .get(sourceCommandId) as unknown as ForkCopyJobRow | undefined;
}

function readStagedSessionIds(row: ForkCopyJobRow): string[] {
  try {
    const parsed: unknown = JSON.parse(row.staged_session_ids_json);
    return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
  } catch {
    return [];
  }
}

/**
 * 删除一条作业的暂存残留：会话清单里的消息/part 行 + 该命令前缀下的检查点行。
 * 只按清单与前缀删除，不按 session 全表扫；别名/身份/会话行只在发布事务写入，
 * 中止路径无需处理。
 */
export function deleteForkCopyJobResidue(db: DatabaseSync, row: ForkCopyJobRow): void {
  // 命令 ID 可能含 SQL 通配符，按未发布的物理会话精确回收，不做前缀匹配。
  for (const id of readStagedSessionIds(row)) {
    if (db.prepare("select 1 from session where id = ?").get(id)) continue;
    db.prepare("delete from subagent_fork_checkpoint where child_session_id = ?").run(id);
    db.prepare("delete from part where session_id = ?").run(id);
    db.prepare("delete from message where session_id = ?").run(id);
  }
}

function deleteJobRow(db: DatabaseSync, sourceCommandId: string): void {
  db.prepare("delete from fork_copy_job where source_command_id = ?").run(sourceCommandId);
}

/**
 * 打开（或接管）一条同命令的分叉复制作业。必须在调用方的写事务内执行：
 * - 同命令未过期且令牌不同 → 拒绝（并发同命令，后到方让获胜方继续）；
 * - 同命令过期作业或无作业 → 清理残留后写入新作业行（空清单）。
 */
export function openForkCopyJob(
  db: DatabaseSync,
  input: OpenForkCopyJobInput,
): OpenForkCopyJobResult {
  cleanupExpiredForkCopyJobs(db, input.now, input.ttlMs);
  const existing = readJob(db, input.sourceCommandId);
  if (existing && existing.owner_token !== input.ownerToken) {
    // 未过期的异令牌作业是其他进程的在途复制，拒绝后到方且不清理；
    // 已过期的视为死作业，落入下方接管分支清理残留。
    if (existing.time_updated + input.ttlMs > input.now) {
      return { kind: "refused", activeOwnerToken: existing.owner_token };
    }
  }
  if (existing) {
    deleteForkCopyJobResidue(db, existing);
    deleteJobRow(db, input.sourceCommandId);
  }
  db.prepare(
    `insert into fork_copy_job
    (source_command_id, owner_token, parent_session_id, child_session_id, staged_session_ids_json, time_created, time_updated)
    values (?,?,?,?,?,?,?)`,
  ).run(
    input.sourceCommandId,
    input.ownerToken,
    input.parentSessionId,
    input.childSessionId,
    "[]",
    input.now,
    input.now,
  );
  return { kind: "opened" };
}

/**
 * 清理所有过期作业的暂存残留（任意命令）。由打开新作业的一方顺带执行：
 * 「重试须能清理孤立作业」；未过期作业是其他进程的在途数据，不得触碰。
 */
export function cleanupExpiredForkCopyJobs(db: DatabaseSync, now: number, ttlMs: number): void {
  const rows = db
    .prepare("select * from fork_copy_job where time_updated + ? < ?")
    .all(ttlMs, now) as unknown as ForkCopyJobRow[];
  for (const row of rows) {
    deleteForkCopyJobResidue(db, row);
    deleteJobRow(db, row.source_command_id);
  }
}

/** 批间登记：把本批新暂存的会话 id 并入清单。必须在同一批的写事务内调用。 */
export function appendForkCopyStagedSessions(
  db: DatabaseSync,
  input: ForkCopyJobHandle & { sessionIds: readonly string[]; now: number },
): void {
  if (input.sessionIds.length === 0) return;
  const row = readJob(db, input.sourceCommandId);
  if (!row || row.owner_token !== input.ownerToken) {
    throw new Error(`Fork copy job is not owned by this attempt: ${input.sourceCommandId}`);
  }
  const merged = [...new Set([...readStagedSessionIds(row), ...input.sessionIds])];
  db.prepare(
    "update fork_copy_job set staged_session_ids_json = ?, time_updated = ? where source_command_id = ?",
  ).run(JSON.stringify(merged), input.now, input.sourceCommandId);
}

/**
 * 中止：删除本作业的暂存残留与作业行。用于失败回滚与取消路径；
 * 令牌不匹配说明作业已被接管，不得删除他人的在途数据，直接抛错。
 */
export function abortForkCopyJob(db: DatabaseSync, input: ForkCopyJobHandle): void {
  const row = readJob(db, input.sourceCommandId);
  if (!row) return;
  if (row.owner_token !== input.ownerToken) {
    throw new Error(`Fork copy job is owned by another attempt: ${input.sourceCommandId}`);
  }
  deleteForkCopyJobResidue(db, row);
  deleteJobRow(db, input.sourceCommandId);
}

/** 发布收尾：随发布事务删除作业行（副本已可见，账本使命结束）。 */
export function finishForkCopyJob(db: DatabaseSync, input: ForkCopyJobHandle): void {
  const row = readJob(db, input.sourceCommandId);
  if (!row) throw new Error("Fork copy job expired");
  if (row.owner_token !== input.ownerToken) {
    throw new Error(`Fork copy job is owned by another attempt: ${input.sourceCommandId}`);
  }
  deleteJobRow(db, input.sourceCommandId);
}
