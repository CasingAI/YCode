/**
 * 大前缀分叉复制的暂存作业账本（docs/specs/subagent-fork-isolation.md「大前缀复制与发布边界」）。
 *
 * 分叉改写拆为多批短事务后，未发布的副本行以「会话行为发布开关」的方式保持不可见
 * （消息/part/检查点行先于会话行落库）。fork_copy_job 记录每条 sourceCommandId 的
 * 在途作业：所有者令牌、最后活跃时间与已暂存会话清单，用于
 * - 并发同命令竞争时拒绝后到方（活跃作业在 TTL 内且令牌不同）；
 * - 取消或进程中断后，重试方能清理孤立暂存行（按会话清单与 checkpoint 前缀），
 *   且不触碰其他进程仍在途（未过期）的作业。
 */
export const FORK_COPY_JOB_MIGRATION_SQL = `
  create table if not exists fork_copy_job (
    source_command_id text primary key,
    owner_token text not null,
    parent_session_id text not null,
    child_session_id text not null,
    staged_session_ids_json text not null,
    time_created integer not null,
    time_updated integer not null
  );
  create index if not exists fork_copy_job_owner_idx on fork_copy_job(owner_token);
`;
