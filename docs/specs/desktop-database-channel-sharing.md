# Spec: 任务索引库私有，侧边栏历史从共享聊天库回填

## 目标

Y Code 的任务索引库（侧边栏历史、置顶、分组、归档、搜索投影的唯一存放地）固定在
Y Code 私有根 `<dataBaseDir>/.ycode/v2/tasks-index.sqlite`，不与官方 ZCode 共享，
也不区分共享/独立两种数据库模式。聊天记录库仍按
[ycode-official-data-isolation.md](ycode-official-data-isolation.md) 共享
`~/.zcode/cli/db/db.sqlite`。侧边栏必须能在首次启动后看到共享聊天库里的全部历史
会话——包括从未在 Y Code 中打开过的工作区。

## 背景

此前任务索引库在默认模式下固定于 `os.homedir()/.zcode/v2/`，与官方 ZCode 共用同一
份索引来共享侧边栏历史。该设计与"Y Code 与官方仅共享聊天记录库"的隔离要求冲突：
官方在索引里写入的置顶、分组、归档属于官方私有状态，Y Code 不得读取或写入。

## 产品规则

1. **任务索引库始终私有。** 库及 WAL、SHM、journal、锁文件位于
   `<dataBaseDir>/.ycode/v2/tasks-index.sqlite`，跟随数据根，不再读取
   `~/.zcode/v2/tasks-index.sqlite`。旧共享库留在原地，不读取、不复制、不删除；
   Y Code 用户此前在共享库里整理的置顶/分组/归档不迁移（归属不明）。
2. **独立会话数据库开关只影响聊天库。** `useIndependentDatabase` 开启时聊天库切换
   到 `<home>/.ycode/cli/db/db.sqlite`，任务索引库路径不变。
3. **自动化数据库始终独立。** 调度库位于 `<dataBaseDir>/.ycode/v2/`，行为不变。
4. **默认工作区目录私有。** 非项目会话默认工作目录为
   `<dataBaseDir>/.ycode/workspace/default`。共享聊天库中旧行的 `directory` 键仍是
   旧共享路径 `<home>/.zcode/workspace/default`：该旧值仅作为历史归属匹配依据，
   Y Code 不在其中执行命令或创建文件，也不批量改写共享库中的原始路径。
5. **启动枚举回填，不读消息正文。** Host 启动后用只读连接枚举共享聊天库的
   `sessions` 表（`directory`、`workspace_id`、`title`、时间戳、归档与子代理标记），
   按 `insert-if-missing` 写入私有任务索引；不读取消息与工具结果正文，不在启动
   关键路径上阻塞（后台执行，失败只记日志）。
6. **回填不覆盖本地整理。** 枚举回填只补缺失行；置顶、分组、归档、已读、手动标题
   一经写入私有索引，后续枚举不得覆盖。已在 Y Code 中打开的工作区继续由 v4
   sessions-index 订阅负责实时摄入，枚举不再重复处理。
7. **会话删除语义不变。** 在 Y Code 中删除会话仍走既有 task 删除操作（对共享聊天库
   执行会话删除，对双方可见）；枚举回填不把"本地移出列表"解释为删除，也不把
   读取失败或部分返回当作删除依据。
8. **Windows 用 `os.homedir()`。** `HOME` 可能是 MSYS 格式，共享聊天库路径必须用
   `os.homedir()` 解析。

## 所有者与时序

```text
Host 启动
  ├─ prepareTasksIndexStorage(<dataBaseDir>/.ycode/v2/tasks-index.sqlite)   （关键路径）
  ├─ prepareSessionStorage（共享聊天库准备，既有逻辑不变）                  （关键路径）
  └─ 后台：枚举聊天库 sessions 表 → TaskIndexRepo.insertIfMissing 批量补行
        → 对出现新行的工作区发一次 workspace_task_list_changed
已打开工作区：v4 sessions-index 订阅 → 实时摄入（既有链路不变）
```

- 任务索引库唯一所有者仍是 `TaskIndexRepo`；枚举是只读旁路，不新增第二条写路径，
  枚举种子与订阅摄入共用 `insert-if-missing` 语义。
- 枚举对聊天库只读打开（`node:sqlite` readOnly），与官方 CLI 的 WAL 并发共存。

## 验收场景

1. 私有索引路径不随 `useIndependentDatabase` 变化，恒为
   `<dataBaseDir>/.ycode/v2/tasks-index.sqlite`；`~/.zcode/v2/tasks-index.sqlite`
   不被创建、不被读取、不被删除。
2. 临时目录构造含两个工作区、多会话（含子代理与已归档会话）的聊天库，Y Code 首次
   启动后台回填后，侧边栏能看到未打开工作区的非子代理、未归档会话；消息正文未被
   读取；再次回填不产生重复行、不覆盖已置顶/归档/改名的行。
3. 官方在 Y Code 关闭期间向聊天库新增会话后，Y Code 下次启动可见；Y Code 在共享库
   里的整理操作不会出现在官方索引中。
4. 默认工作区目录为 `<dataBaseDir>/.ycode/workspace/default`；旧默认工作区谱系的
   历史行仍能按旧路径归属匹配显示。
5. `HOME` 为 MSYS 格式时聊天库路径不落到 `C:\c\Users\<name>`。
