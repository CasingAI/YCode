export const SESSION_TIMELINE_ACTIVITY_MIGRATION_SQL = `
  -- 侧栏时间线专用活动时间：NULL 只允许出现在迁移执行瞬间，upgrade 后立即用当时的
  -- time_updated 固定基线。通用 time_updated 继续增长时不得重新推导基线。
  alter table session add column timeline_activity_at integer;
  update session set timeline_activity_at = time_updated where timeline_activity_at is null;
`;
