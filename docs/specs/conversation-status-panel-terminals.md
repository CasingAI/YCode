# Spec: 状态面板「终端」分区显示所有运行中的终端任务

## 背景

会话状态面板的「终端」分区过去只渲染 `backgroundWorks` 投影里的后台 bash 任务（`run_in_background` 的调用）。前台 Bash 工具调用——正在执行、输出流进时间线工具卡的那种——从不进入该分区：用户看到会话里有一条「正在执行 …」的工具卡，终端分区却只有几条旧的后台预览服务，分区名与其内容对不上。本改动把分区语义收窄为它的字面含义：**所有正在运行的终端任务，不限后台**。

## 产品规则

- 终端分区 = **后台运行中的 bash 任务 + 前台运行中的 Bash 工具调用**，统一按 `startedAt` 升序混排。
- 前台行的题名优先取非空 `description`，与聊天工具摘要一致；缺失时依次取 `command` / `cmd` / `script`、`inputText` 原文和工具名。兼容仅有序列化 `inputText` 的旧快照。模型层不做截断，行长由渲染层 `line-clamp-2` 收口。
- 前台行**不可单独停止**（`cancellable: false`，无停止按钮）：前台调用没有独立的 cancel 入口，随回合停止；停止按钮只有后台任务行保留。
- 前台行可通过鼠标、触摸和键盘激活：点击后展开所属过程组与工具卡，并定位聊天中的该工具行；重复激活只展开，不切换为收起。前台行不打开后台 bash 输出侧栏（没有 taskId，侧栏读的是后台任务输出）。后台行继续打开后台输出侧栏。缺少对应打开回调时，不渲染可点击入口或悬停反馈。
- 计数文案：终端分区（展开态 trailing 与收起态 trailing）用「{count} 个运行中」；**工作流分区保持「{count} 个后台运行」**——workflow run 确实全部是后台任务，语义没变不用改。
- 卸载闸门与收起胶囊随模型走：前台运行中的 Bash 计入 `runningBashWorks`，`hasContent`、胶囊运行计数、`data-running-terminal-count` 自动生效。收起胶囊的兜底计数措辞同步改为「运行中」口径。

## 数据与所有权

- **唯一所有者：`buildConversationStatusPanelModel`。** 后台部分来自 `backgroundWorks` 投影（既有路径不变）；前台部分从会话行窗口（`snapshot.rows.window`）就地派生。不新建状态、不发新协议字段——**行本身是前台运行态的唯一事实**，与时间线工具卡同源同真值，UI 不维护第二份运行态。
- 前台行判定：`kind === "toolCall"`、`status === "running"`、`normalizeZCodeToolName(toolName) === "Bash"`、**未转后台**（无 `backgrounded` 且无 `workId`）。
- 转后台不重复：Bash 转 `run_in_background` 的同一时刻，投影给行打 `backgrounded + workId` 标记、`BackgroundTaskStarted` 诞生后台条目；前台派生行因 `backgrounded` 排除条件立即退出，同一命令在分区里始终只有一行。
- 前台行身份：`workId = toolCallId`（工具行必有），`anchorRowId = row.rowId`（number 行号，用于定位）。`cancellable: false`、扩展字段 `foreground: true`。
- 展开态仍由 `ToolLayout` 的既有展开态表唯一持有，通过按 key 订阅的接口发出一次性展开命令；不新增持久化字段或强制展开锁。SessionPane 从当前 lease 的行重新核对 rowId、toolCallId 与前台运行状态，Timeline 使用实际 flow item 的同一份过程折叠投影寻找所属过程组，展开后复用行定位入口。会话已切换、条目结束或已转后台时忽略过期点击，不向 runtime 发命令。

```mermaid
sequenceDiagram
    participant Panel as 状态面板
    participant Pane as SessionPane（当前 lease）
    participant Timeline as Timeline（滚动所有者）
    participant Layout as ToolLayout（展开态所有者）
    Panel->>Pane: 点击前台终端（rowId、toolCallId）
    Pane->>Pane: 核对当前行身份及前台运行状态
    Pane->>Timeline: 定位该行并请求展开
    Timeline->>Layout: 按实际 flow 投影展开过程组与工具卡
    Layout-->>Timeline: 提交展开后的行 DOM
    Timeline->>Timeline: 复用行锚点定位，停止自动跟随
```

该交互仅消费当前 UI 投影；Desktop continuous 与手机 Web replayable 使用相同本地展开、滚动路径，不改变 owner/lease、协议、恢复或转后台事件顺序。
- 缺 `startedAt` 的旧行（旧快照兼容缺口）：`startedAt` 取哨兵大值沉到排序末尾，时长读数经 `Math.max(0, …)` 自然为 0。

## 失败与偏斜

- 行窗口裁剪不影响本分区：运行中的命令必在窗口尾部（它就是最近发生的事）。
- 后台事件与行状态短暂不一致时**各按各的事实显示，不跨源去重合并**：两源身份不同（后台 `workId = taskId`，前台 `workId = toolCallId`），合并不可能正确，只会把两份真相搅成一份猜测。

## 范围外

- Composer 的 `ConversationBackgroundWorkTrigger` 徽标只服务后台任务的打开入口（点开后台输出侧栏），前台命令没有可打开的后台输出面，本轮不改。
- 工作流分区、智能体分区的数据与文案均不变。

## 验收场景

1. 前台 Bash 运行中、无后台任务 → 终端分区显示与聊天一致的描述与递增时长，无停止按钮；点击展开并定位聊天工具卡，不打开后台输出侧栏；分区计数「1 个运行中」。
2. 后台 + 前台并存 → 同一分区按启动时间混排；后台行保留「停止」与输出打开入口，前台行只有聊天定位入口。
3. Bash 转 `run_in_background` → 前台派生行消失，后台任务行出现，同一命令不重复出现。
4. 命令结束 → 前台行立即消失（行 status 离开 running）；后台任务行按原有生命周期（running → resultPending → 消失）。
5. 只有前台 Bash 运行、工作区干净、无 Goal/Todo → 面板仍保留（`hasContent` 为真），收起胶囊兜底显示「1 个运行中」。
6. 描述为空或历史输入只有 `inputText` → 按标题回退顺序显示；反序列化描述不丢失。
7. 手动收起运行中的过程组与工具卡、滚动离开 → 激活终端条目后两层均展开且工具行可见；再次激活不会收起，用户仍可手动收起。
8. 桌面宽屏与手机窄屏均可激活；后台入口不被前台回调劫持；点击已结束或已转后台的旧条目不误开其他调用。
