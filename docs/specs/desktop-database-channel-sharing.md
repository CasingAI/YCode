# Spec: 默认共享会话索引，自动化调度独立

## 目标

Windows 与 macOS 行为一致：默认模式下 ZCode、Y Code Preview、Y Code Dev 共用同一份任务索引库，
共享侧边栏历史、置顶、归档、分组与搜索。凭据、证书、日志、Provider 配置和插件缓存等仍使用各自的数据根。
Y Code 的定时、延时和闲时任务使用 [专用调度库](automation-storage-isolation.md)，不与 ZCode 共享。

## 背景

此前 `tasks-index.sqlite` 跟随 `ZCODE_DATA_BASE_DIR`。开发版用独立数据根运行时，侧边栏会缺少正式版的会话，
即使两边共享 CLI 会话库也一样：侧边栏只读任务索引，CLI 会话通过每个工作区的 `sessions-index` 按需回填。

## 产品规则

1. **默认共享会话索引。** 任务索引库及 WAL、SHM、journal 固定在 `os.homedir()/.zcode/v2/`，不跟随渠道隔离根或 `dataBaseDir`。默认 CLI 会话库仍在 `<home>/.zcode/cli/db/db.sqlite`。
2. **独立会话数据库模式。** `useIndependentDatabase` / `YCODE_INDEPENDENT_DATABASE` 开启时，任务索引库位于 `<dataBaseDir>/.ycode/v2/tasks-index.sqlite`，默认 CLI 会话库位于 `<home>/.ycode/cli/db/db.sqlite`。两种模式互不导入会话。
3. **自动化数据库始终独立。** 调度库及 SQLite 伴随文件位于 `<dataBaseDir>/.ycode/v2/`；切换会话数据库模式不改变调度库。任务索引库只保留会话投影与历史兼容，不作为 Y Code 的调度队列。
4. **默认工作区目录共享。** 共享模式下，非项目会话以 `<home>/.zcode/workspace/default` 为寻址键。若跟随隔离根，同一份共享库会有两条默认工作区谱系。该目录是会话工作目录，不存放凭据。
5. **Windows 用 `os.homedir()` 确定共享数据库的真实主目录。** `HOME` 可能是 MSYS 格式（例如 `/c/Users/<name>`），直接拼接会得到错误的 Windows 路径。

## 所有者与时序

```text
启动读取有效 dataBaseDir 与会话数据库模式
  ├─ 任务索引：paths.ts 选择共享或独立路径 → TaskIndexRepo 写入会话 → 侧边栏读取
  ├─ CLI 会话：CLI 解析会话库路径 → sessions-index 按需回填任务索引
  └─ 自动化：paths.ts 解析专用路径 → 自动化仓库写入 → Y Code 调度器认领
```

- 不新增跨渠道列举协议、会话回填链路，不改侧边栏作用域、投影和分片逻辑。
- 多渠道同时打开共享会话索引时沿用 SQLite WAL 和已有锁策略。
- 更换 `dataBaseDir` 不复制任务索引库、自动化库及其 SQLite 伴随文件，不删除原有数据。

## 验收场景

1. `ZCODE_DATA_BASE_DIR` 指向隔离根时，默认任务索引路径仍等于 `os.homedir()/.zcode/v2/tasks-index.sqlite`，专用调度库和应用配置跟随隔离根。
2. 隔离根下的默认工作区目录仍等于 `os.homedir()/.zcode/workspace/default`（共享模式）。
3. 独立会话数据库模式下，任务索引仍为 `<dataBaseDir>/.ycode/v2/tasks-index.sqlite`，专用调度库路径不变。
4. `HOME` 为 MSYS 格式时，共享路径不会落到 `C:\c\Users\<name>`。
