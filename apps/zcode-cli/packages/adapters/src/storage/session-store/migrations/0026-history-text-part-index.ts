export const HISTORY_TEXT_PART_INDEX_MIGRATION_SQL = `
  -- HistorySearch 的 SQL 下推索引：只收录文本片段的部分覆盖索引。
  -- 跨会话搜索此前要把每个候选会话的全部 part 读出再在 JS 里丢掉非文本片段，
  -- 本机大会话库上工具/推理片段占片段数据量 97%，是搜索耗时的大头。这个部分索引
  -- 只含 text 片段（工具输出、推理、时间线等不进索引），查询计划走 COVERING INDEX，
  -- 不回主表。索引由 SQLite 在既有写路径上自动维护，不新增写入口，也不改变
  -- 检索语义（仍是顺序关键词 AND 匹配）。见 docs/specs/session-history-tools.md。
  create index if not exists part_history_text_idx
    on part(session_id, message_id, sequence, time_created, id, data)
    where json_extract(data, '$.type') = 'text';
`;
