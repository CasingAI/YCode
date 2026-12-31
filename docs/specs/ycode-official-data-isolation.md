# Spec: YCode 与官方 ZCode 用户数据隔离（仅共享聊天记录库）

## 目标

Y Code 与官方 ZCode 安装在同一台机器上时，双方互不读写对方的私有数据。唯一共享的
文件是聊天记录数据库 `~/.zcode/cli/db/db.sqlite` 及 SQLite 为其管理的伴随文件
（`-wal`、`-shm`、`-journal`）。除此之外的所有配置、凭据、扩展、缓存、日志、索引与
运行数据都在 Y Code 私有根 `<dataBaseDir>/.ycode` 下独立存放（默认 dataBaseDir 为
真实主目录，即 `~/.ycode`；开发隔离根下为 `<隔离根>/.ycode`）。

官方 ZCode 更新缓存、刷新配置、安装技能或崩溃，都不得影响 Y Code 的行为；反向亦然。

## 产品规则

1. **唯一共享例外是聊天记录库。** 共享路径固定为
   `os.homedir()/.zcode/cli/db/db.sqlite`（`~` 展开与 CLI 同源，Windows 必须用
   `os.homedir()`，不能用可能是 MSYS 格式的 `HOME`）。只有该库文件与其 SQLite 伴随
   文件允许落盘在 `~/.zcode` 下；备份、导出、诊断副本等派生文件必须写在私有根。
   `useIndependentDatabase` 开启时聊天库也切到 `<home>/.ycode/cli/db/db.sqlite`，
   该开关只决定聊天库，不影响其他数据的私有性。
2. **私有根统一为 `.ycode`。** 应用配置根（凭据、证书、遥测、设备标识、会话快照、
   崩溃与日志）从旧 `<dataBaseDir>/.zcode/v2` 并入 `<dataBaseDir>/.ycode/v2`；
   两个根的文件名集合不相交，合并不产生冲突。`<dataBaseDir>/.zcode` 下不再有任何
   Y Code 私有写入；该目录对 Y Code 只读且仅限聊天库文件。
3. **CLI 存储根默认私有。** CLI `storage.dir` 默认从 `~/.zcode` 改为 `~/.ycode`；
   CLI 配置 `config.json`、技能、命令、MCP、hooks、插件存储、工作流、日志、调试、
   执行输出、邮箱、hook 信任、agent 记忆、worktree 全部随存储根落在 `.ycode`。
   用户级命令根只扫描 `<home>/.ycode/commands`，不再扫描 `~/.zcode` 与 `~/.agents`。
   技能发现是唯一只读兼容例外：用户级与工作区级都按 `.ycode` > `.zcode` > `.agents`
   扫描，同名技能取发现顺序最靠前的一份，自动写入、同步导入与复制只落
   `.ycode/skills`（详见 [skill-directory-priority.md](skill-directory-priority.md)）。
   全局工作流根固定 `<home>/.ycode/workflows`，保存与按名解析同根；`~/.zcode/workflows`
   不再作为查找候选。
4. **任务索引库与默认工作区私有。** 任务索引库固定在
   `<dataBaseDir>/.ycode/v2/tasks-index.sqlite`，不再区分共享/独立两种模式；
   非项目会话默认工作目录改为 `<dataBaseDir>/.ycode/workspace/default`。
   侧边栏历史经启动枚举从共享聊天库回填（见
   `docs/specs/desktop-database-channel-sharing.md`）。
5. **运行时数据跟随私有根。** 内置模型配置缓存、server 运行时目录、CUA helper、
   SEA/TUI 资产缓存、遥测状态等使用 `.ycode`（或系统目录下的 `ycode` 命名），
   不与官方共用系统缓存目录。远端主机的 prompt 附件暂存目录为
   `<remoteHome>/.ycode/tmp/prompt-attachments`，与官方 `~/.zcode/tmp` 分离；
   旧根中的遗留附件归属不明，不读取、不清理。
6. **隔离不得以替换 `HOME` 实现。** 开发隔离通过 `ZCODE_DATA_BASE_DIR` 重定向私有根，
   不修改 `HOME`/`USERPROFILE`，不影响 Git、SSH 与用户项目。显式 `ZCODE_DATA_BASE_DIR`
   优先于 `setting.json` 里的 `dataBaseDir` 偏好，避免启动设置反向击穿隔离。
7. **冲突显式报错。** 自定义 `storage.dir`/`dataBaseDir`、环境变量或符号链接若把
   私有写入指回真实 `~/.zcode`（聊天库路径除外），必须给出明确错误，不得静默回退。
   守卫落在三处入口：CLI 启动解析 `storage.dir`、Host 服务读取 CLI 存储根（技能/命令
   插件目录解析）、设置更新 `dataBaseDir`；三者解析出等于或位于真实 `~/.zcode`
   内部的目标时抛出明确错误。`~/.zcode-beta` 等兄弟目录不属于官方数据目录，不拦截。

## 不读取、不迁移官方数据

- 不自动读取、复制、删除真实 `~/.zcode` 下除聊天库外的任何文件；`~/.agents`、
  `~/.claude` 同样不作为 Y Code 用户级配置的默认来源。例外是技能发现：可只读扫描
  `~/.ycode/skills`、`~/.zcode/skills`、`~/.agents/skills`，按
  [skill-directory-priority.md](skill-directory-priority.md) 的优先级遮蔽，且不在
  `.ycode` 以外新增或修改文件。用户明确发起的导入功能
  （Claude 会话导入、外部 agent 设置同步、MCP legacy 导入）保持原有行为。
- 升级后首次启动可能需要重新登录（凭据）、重新安装扩展（插件）、重建遥测设备标识，
  属预期行为，在发布说明中列明。
- 既有 `.ycode` 私有数据（AGENTS.md、setting.json、provider_config.json、
  automations.sqlite、agents-state.json、官方插件池、cli-proxy）路径不变，直接沿用。
- 旧开发隔离根 `<devRoot>/.zcode/v2` 属于 Y Code 可确认的私有目录，其中的可确认
  配置（provider/自动化/子代理状态）允许一次性迁移到 `<devRoot>/.ycode/v2`；
  迁移可重试、不覆盖目标、不删除源。真实主目录的 `~/.zcode/v2` 归属不明，不迁移。
  迁移目标一律是 `<newBaseDir>/.ycode/v2`，任何情况下不在 `.zcode` 下写入；
  两个源根同名冲突时保留目标文件并跳过源文件。
- 「清除所有数据」只删除 `<dataBaseDir>/.ycode/v2`（含任务索引与自动化数据库）
  与浏览器存储；确认弹窗与日志必须写实际路径，不得引用 `~/.zcode`。
- 共享聊天库不可用（损坏、锁死、权限缺失）时明确报错，不静默另建空库冒充历史。

## 所有者

- 私有根解析唯一入口：`packages/services/src/paths.ts`（`getYCodeDataRootDir`、
  `getYCodeAppConfigDir`、`getAppConfigDir`）与
  `packages/shared/src/node/ycodeConfigPaths.ts`（用户主目录固定文件、聊天库选择器）。
- CLI 存储根唯一入口：CLI config `storage.dir`（默认 `~/.ycode`）；
  硬编码路径一律走共享解析器，不新增平行常量。
- 聊天库路径唯一入口：CLI `storage.sessionDbPath` 默认值与
  `resolveYCodeSessionDatabasePath`。

## 验收

1. 临时目录模拟双产品：官方侧预置 config.json、凭据、插件、任务索引等可识别数据，
   Y Code 启动与运行对官方目录的访问仅限聊天库文件与只读技能发现；官方文件零修改。
   技能方面按 `skill-directory-priority.md` 验收：同名时只激活 `.ycode` 私有侧，
   无同名时兼容目录技能可被发现，但不得写入兼容目录。
2. 反向：Y Code 修改设置、安装/卸载扩展、登出、清理缓存后官方目录文件不变。
3. 官方目录损坏或被清空（聊天库除外）不影响 Y Code 启动与功能；共享聊天库损坏时
   显式报错。
4. 开发隔离根运行时同样满足上述边界；`ZCODE_DATA_BASE_DIR` 优先于 setting 偏好。
