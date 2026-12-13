# Spec: 归档运行中会话的知情闸门与后台残留通知

## 背景与问题

`archiveTask` 是列表簿记（overlay + tasks-index + `task_archived` 事件），不停止会话、不回收进程——这是既有语义。2026-11-24 的现场取证（135 个进程的快照分析）表明：用户归档会话后，其后台工作（`run_in_background` 的 dev server、子代理等）与空闲宿主继续在后台运行，用户无从知晓也无法定位。长跑数日后残留积累。

本规范分两个阶段消除这个盲区：

1. **归档闸门（已实现）**：归档仍在运行的会话时，明确告知"归档不会停止后台工作"，并给用户选择；选择保留后台工作时发一次性系统通知，点击直达资源管理器。
2. **资源管理器会话清理（已实现）**：资源管理器新增按会话聚合视图与清理动作。见末节。

## 产品规则

### 归档闸门

- 归档动作的行为语义不变：`archiveTask` 仍只做簿记，不停止任何进程。
- 闸门只对**活跃会话**触发，判定复用列表运行层的现成事实（`isTaskListRowActive`，sessions-index sidecar）：
  - `phase` 为 `prewarming`/`running`（回合在跑）
  - 或 `hasBackgroundWork === true`（挂着后台工作）
- 不活跃会话的归档路径完全不变（各入口原有确认或直接归档）。
- 所有活跃会话（包括仅后台工作）统一提供三个出口：停止并归档、归档并保留运行、关闭确认框取消。保留运行不发停止命令；关闭后不归档。
- 停止并归档：有回合时先等待 `stopGeneration`，再通过同一工作区绑定的 `sessionBackgroundWorksV4` 获取该会话此刻的运行清单。即使原先没有后台标记也查询，避免遗漏弹窗期间启动的工作。按 `workId` 去重后调用 `cancelSessionBackgroundWorksV4`，仅全部回执为 `cancelled` 或清单确实为空才归档。CLI 持有运行事实和 CommandInbox，UI 不枚举进程、不保存队列、不等待操作系统退出，不追杀快照后新启动的工作。
- 各入口统一使用共享闸门，包括置顶和时间线右键菜单。头部菜单用当前工作区 sessions-index 行优先于可能缺少活动字段的标题元数据。绑定原工作区服务、workspacePath、workspaceIdentity、remoteSessionId 与会话 ID，异步完成不改投新选中会话。桌面 continuous 和手机 replayable 复用原命令路由与回放边界，不改协议或持久化。

### 残留通知

- 触发条件唯一：**选择保留运行且列表行标有后台工作**（`hasBackgroundWork === true`）。回合在跑但无后台工作的会话归档后不发通知（回合随归档由用户自行决定去留，不属于进程残留）。
- 通知走既有桌面通知链路：renderer 生成 i18n 文案 → `platform.showTaskNotification` → main 弹 Electron `Notification`。新增 status 值 `background_retained`。
- `background_retained` **不受窗口聚焦抑制**：用户刚点击归档必然聚焦应用，沿用 `isAnyAppWindowFocused` 抑制会让通知永远无法出现。其余 status 的抑制与 3 秒去重语义不变。
- 通知**不响铃**：`toPlayableStatus` 不映射 `background_retained`，前台后台都无声。
- 点击行为：打开（或聚焦）资源管理器窗口，并把发送方主窗口带到前台；**不**回传 `TaskNotificationClick`——任务已归档，renderer 的按 taskId 回跳查不到目标。
- Web 端 `IPlatformService` 无 `showTaskNotification` 实现时静默跳过；闸门与归档本身不受影响。

## 状态所有者与事件顺序

| 状态                                      | 所有者                                      | 说明                                           |
| ----------------------------------------- | ------------------------------------------- | ---------------------------------------------- |
| 会话活跃判定（phase / hasBackgroundWork） | sessions-index sidecar（现有）              | 闸门只读，不新增事实源                         |
| 归档簿记                                  | `IZCodeTaskService.archiveTask`（现有）     | 行为不变                                       |
| 闸门 UI 与选项结算                        | renderer `confirmDialogStore.requestChoice` | 现有三态（confirm/cancel/dismiss），不扩展协议 |
| 通知展示与点击路由                        | desktop main `desktopNotifications.ts`      | 新增 `background_retained` 分支                |

```text
用户在任务列表点「归档」
  → 共享 helper 读列表行 activity sidecar
      ├─ 不活跃 → 走入口原有归档路径（不变）
      └─ 活跃 → 三出口确认框
            ├─ 停止并归档 → 若在跑先 stopGeneration → CLI 清单 → 去重取消
            │       ├─ 全部确认 → archiveTask，不发残留通知
            │       └─ 失败或不确定 → 提示未归档，不清理列表
            ├─ 归档并保留运行 → archiveTask → 有后台工作才发残留通知
            └─ 取消 → 无操作

残留通知（background_retained）
  → renderer 生成 i18n 文案 → IPC ShowTaskNotification
  → main 校验 payload（background_retained 绕过聚焦抑制，沿用 3s 去重）
  → 弹系统通知
      → 用户点击 → focus 主窗口 + openResourceManager()（不回传 TaskNotificationClick）
```

## 接口

- `packages/shared/src/platform.ts`：`TaskNotificationPayload.status` 联合类型新增 `"background_retained"`。
- `packages/shared/src/validation.ts`：`taskNotificationPayloadSchema` 的 status 枚举同步新增；严格校验下旧 payload 不受影响。
- `packages/desktop/src/main/desktopNotifications.ts`：
  - `background_retained` 跳过聚焦抑制；
  - click 分支：`background_retained` → `openResourceManager()` + 聚焦发送方窗口，不发送 `TaskNotificationClick`。
- `packages/ui/src/lib/archiveRunningGate.ts`（新增）：
  - `resolveArchiveGatePlan(task)`：纯函数，按 activity sidecar 输出 `archive-direct` / `confirm-running` / `confirm-background-only`；
  - `sendBackgroundRetainedNotification(platform, formatMessage, { taskId, taskTitle })`：直接调 `platform.showTaskNotification`（不经 `useTaskNotifications` 的可播放状态过滤——该通知不该响铃，也不该被前台抑制逻辑拦下）。
- 归档入口（`WorkspaceSidebarItem` / `WorkspaceHeaderSections` / `WorkspaceGroupedTasksSection` / `WorkspaceTimelineTasksSection` / `WorkspacePinnedTasksSection`）的归档处理函数改经共享 helper；入口各自已有的非活跃确认（如 Header 的通用归档确认）在活跃分支被闸门取代。
- i18n：`confirmDialog.archiveRunning*`、`notification.backgroundRetained*`（zh-CN / en-US 各一份）。

## 失败语义

- 列表行没有 activity sidecar（索引尚未同步）时按不活跃处理，走原有路径——闸门是知情增强，不能因数据缺席阻塞归档。
- 停止生成失败、查询不可用或不支持、取消抛错、拒绝、失败或回执不完整时，提示停止未完成且未归档；不自动重试或回滚已完成的停止。用户可重新选择保留运行。
- 通知 payload 校验失败、平台不支持通知：只丢失通知，不影响归档结果。

## 资源管理器会话页签与受限终止（已实现）

### 产品规则

- 归档仍是纯簿记：资源管理器只提供「按会话查看进程」与「终止已核验的单次后台执行」两个能力，不改归档语义、不改归档弹窗、不改残留通知。
- 终止单位是一次可取消的后台 Bash 执行，不是会话、不是进程、不是执行树里的任意子进程。只有 CLI 执行器能同时证明「该会话的这条后台任务仍在运行、仍可取消、执行器仍持有该次执行自己的 Windows Job、根进程实例身份与采样一致」时，该行才带可操作目标标识。
- 会话页支持单项终止与会话级批量终止；CPU、内存页复用同一个单项入口。批量只提交点击时刻该组已核验目标的去重列表，不停止整个会话，也不包含随后新启动的工作。
- 终止不走通用后台工作清理链路：通用 `cancelBackgroundWork` 会触发冷会话恢复、语义是「结算该会话的后台工作」、调用方需显式提供 `workIds`，无法表达「只停这一次执行」。资源管理器使用独立的 `stopManagedExecution` 命令，逐项送 `CommandInbox`，跳过冷会话恢复。
- 旧 CLI / 旧 Host 不支持新命令时明确回报不支持，不退回 `cancelBackgroundWork`，也不按 PID 兜底。
- 首版只在本机 Windows 开放：POSIX 清理包含按进程组与进程表发信号的兜底，缺少与 Windows 执行 Job 等价的「只属于本次执行」的边界，因此不开放给资源管理器。其他平台、旧宿主、Web 与手机远控只有只读会话视图。
- 磁盘 I/O 页是模块与角色汇总，没有单进程目标，保持只读。
- 只有资源管理器窗口能发起终止 invoke（main 校验 sender 窗口身份，同 `GetDiskIoSnapshot` 样板）；请求体是有界、非空的目标标识列表，不收裸 PID、不收任意 `workId`、不收调用方提供的路由。

### 状态所有者

| 事实                                                    | 所有者                                                                                                                        |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| 会话-后台任务-执行实例-根进程实例的绑定，以及可终止能力 | CLI 执行器（`backgroundTasks` + `activeExecutions` + 本执行自己的 Windows Job）；仅本机 Windows 且身份齐全时发布              |
| 根进程系统创建标识                                      | CLI 执行器在作业分配时确认，与 Windows 采样同源；PID、名称、父子关系只用于展示                                                |
| 采样行上的可操作目标标识                                | Host 采样 responder（`hostResourceUsage.ts`）：只写本轮 complete 采样中已核验的根行，不继承给子进程                           |
| 进程行归属与归档标注                                    | Host 采样 responder（`processResourceSampler` + `attributeHostProcessTree` + 归档缓存）；`sessionArchived` 旧字段缺省按 false |
| 会话分组                                                | 资源管理器 renderer（`ResourceManagerApp`）：按采样来源 + 身份 key + `sessionId` 从同一快照派生，不缓存第二份                 |
| 终止请求到原 Host 的转发与逐项汇总                      | main `resourceManagerWindow.ts`（requestId、超时按已收回帖交付）                                                              |
| 单个目标的在途状态与逐项结果                            | 资源管理器 renderer 本地 state，以目标标识为键                                                                                |

### 事件顺序

```text
CLI 执行器（后台 Bash 已启动、任务 running、持本执行 Job）
  → process/childProcesses 扩展：携带该执行的会话、后台任务、执行实例与根进程实例标识，以及「可终止」
  → runtime/capabilities 协商：旧调用不请求新字段时保持原响应形状
Host 采样（本轮 complete）
  → 命中执行器上报的根 pid 且实例标识一致 → 该行附不透明目标标识
  → 等待 / 过期 / 失败采样，或归属冲突 → 该行只读
Main 合并快照 → 资源管理器窗口
  → 展示会话页与可终止行

renderer 点「终止」或「终止全部可终止进程」
  → invoke StopManagedExecutions { hostKey, targets: [{ sessionId, target }] }
  → main 校验资源管理器窗口身份 + schema（有界、非空、去重）
  → 只转发给目标行的原 Host 实例（不广播）
  → Host 用原 workspace 与运行实例解析（不冷恢复、不 spawn）
      → 逐项 sendConversationCommandV4(stopManagedExecution { sessionId, workId, target })
          → CLI：校验与请求停止之间不 await；再核对会话、任务、执行实例、根进程身份
              ├─ 一致 → 只 terminate 该执行自己的 Job → 复用既有后台任务结算与事件
              └─ 已退出 / 身份不符 / 不支持 → 明确回 rejected + 原因
  → main 逐项回帖 → renderer 按目标标识结算：已接受 / 已退出或不再可用 / 失败 / 超时未确认
  → 下一轮采样反映实际退出
```

### 协议落点

- CLI 协议（`packages/shared/src/zcode-protocol/index.ts`）：`process/childProcesses` 结果的新字段为可选，旧 CLI 不带时按无目标处理；能力经 `zcodeRuntimeCapabilitiesSchema` 协商，旧版本不声明即视为不支持。
- 快照（`packages/shared/src/protocol.ts`）：`ResourceUsageProcess` 新增可选的不透明目标标识与会话/执行字段，只有已核验根行出现。
- 命令（`packages/shared/src/zcode-protocol-v4/command.ts`）：新增 `stopManagedExecution`，payload 严格校验 `sessionId`、`workId` 与不透明目标；与 `cancelBackgroundWork` 一样不需要 base revision。
- Host 通道（`channels.ts` + `validation.ts`）：新增终止请求/结果消息与严格 schema，入 `hostIncomingMessageSchema` / `hostResponseMessageSchema` / `PlatformChannelMap`。
- 服务（`packages/services/src/zcode-agent/zcodeAgentService.ts`）：新增按原运行实例解析目标并逐项提交的入口，复用 `getReadOnlyClient`（existing-only，绝不 spawn）。
- 桌面：Host responder（`hostSessionManagedExecution.ts`）、main 转发（`resourceManagerWindow.ts`）、`desktopMainIpcPlatform.ts` 窗口身份校验、`preload/resourceManager.ts` 与 renderer 全局类型。
- UI：`ResourceManagerApp` 派生会话分组并渲染会话页；三个有进程行的页签复用 `ProcessRow` 的终止入口与在途状态。
- 旧的资源管理器专用清理接线（`CleanupSessionBackgroundWorks`、`groupArchivedSessionUsage`、`ArchivedSessionCleanupList`）确认无其他调用方后移除；通用后台工作协议本身保留。

### 验证

1. `resolveArchiveGatePlan` 单测：无 sidecar、回合在跑、仅后台工作、两者皆有、全部不活跃 → 五种计划正确。
2. 闸门编排单测覆盖三出口、仅后台、混合工作、空清单、远程身份及失败路径。E2E 场景：在侧栏、头部、分组、置顶与时间线（含右键）分别归档有后台工作的会话，检查停止成功才移除、失败提示且保留行、保留运行发通知、Esc 无操作。
3. `taskNotificationPayloadSchema` 接受 `background_retained`；旧 status 行为不变。
4. `desktopNotifications` 单测：`background_retained` 在窗口聚焦时仍展示；点击调用 `openResourceManager` 且不发送 `TaskNotificationClick`；其余 status 聚焦抑制与点击回传不变。
5. CLI 执行器单测：只有 running + 可取消 + 持本执行 Job + 实例标识一致时发布可终止；子进程、只读进程、前台执行、非 Windows、作业缺失、身份不符都不发布。
6. `stopManagedExecution` 单测：身份再核验失败回 rejected 且不终止；通过时只 terminate 该执行 Job，邻近执行与 Host 生命周期 Job 不受影响；重复请求幂等；不支持时不给假的成功。
7. 快照与会话分组单测：只有已核验根行带目标；pending/stale/failed 与归属冲突行只读；同 sessionId 不同工作区或 Host 不合并。
8. `pnpm typecheck`、`pnpm lint`、`pnpm architecture:check --changed` 与相关包测试。
