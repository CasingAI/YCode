export const COMPACTION_PART_INDEX_MIGRATION_SQL = `
  -- 冷恢复压缩片段窄读的部分索引：compactionParts 按 session 取 type='compaction'
  -- 片段，此前 json_extract 过滤要逐行解析整表 part 数据（120MB 级会话约百毫秒，
  -- 且多数会话压缩片段为零、扫描纯属浪费）。部分索引只收录压缩片段，查询走
  -- session_id + 稳定序直接取行。与 0026 的文本片段索引同形：索引由 SQLite 在
  -- 既有写路径上自动维护，不新增写入口，不改变查询语义与返回顺序。
  -- 见 docs/specs/cold-resume-material-dedup.md。
  create index if not exists part_compaction_idx
    on part(session_id, message_id, sequence is null, sequence, time_created, id)
    where json_extract(data, '$.type') = 'compaction';
`;
