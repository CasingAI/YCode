// 冻结本次加列 SQL：不能改旧 migration 或引用会随发布变化的实时目录。
// timeline_activity_at 是侧栏时间线专用活动时间的 Host 镜像（标量列为唯一权威），
// 只镜像 CLI 权威值；本次迁移一次性以存量 updated_at 回填基线，升级后不得再从
// 仍会变化的通用 updated_at 重新推导，以免流式中间活动重新污染排序。
export const TASK_TIMELINE_ACTIVITY_MIGRATION_SQL = `
ALTER TABLE tasks ADD COLUMN timeline_activity_at INTEGER;
UPDATE tasks SET timeline_activity_at = updated_at WHERE timeline_activity_at IS NULL;
`;
