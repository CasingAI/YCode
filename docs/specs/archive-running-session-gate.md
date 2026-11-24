# Spec: 归档运行中会话的知情闸门与后台残留通知

## 背景与问题

`archiveTask` 是列表簿记（overlay + tasks-index + `task_archived` 事件），不停止会话、不回收进程——这是既有语义。2026-11-24 的现场取证（135 个进程的快照分析）表明：用户归档会话后，其后台工作（`run_in_background` 的 dev server、子代理等）与空闲宿主继续在后台运行，用户无从知晓也无法定位。长跑数日后残留积累。

本规范分两个阶段消除这个盲区：

1. **归档闸门（本阶段实现）**：归档仍在运行的会话时，明确告知"归档不会停止后台工作"，并给用户选择；选择保留后台工作时发一次性系统通知，点击直达资源管理器。
2. **资源管理器会话清理（后续阶段）**：资源管理器新增按会话聚合视图与清理动作。见末节。

## 产品规则

### 归档闸门

- 归档动作的行为语义不变：`archiveTask` 仍只做簿记，不停止任何进程。
- 闸门只对**活跃会话**触发，判定复用列表运行层的现成事实（`isTaskListRowActive`，sessions-index sidecar）：
  - `phase` 为 `prewarming`/`running`（回合在跑）
  - 或 `hasBackgroundWork === true`（挂着后台工作）
- 不活跃会话的归档路径完全不变（各入口原有确认或直接归档）。
- 回合在跑时，确认框提供三个出口：
  - **停止并归档**：先 `stopGeneration` 停止当前生成，再归档。它不停止后台工作——若该会话同时挂有后台工作，归档后仍发残留通知。
  - **归档并保留运行**：直接归档，回合与后台工作都继续；仍挂有后台工作时发残留通知。
  - 取消（取消按钮 / Esc / 遮罩点击）：不归档。
- 仅有后台工作（回合不在跑）时，确认框只告知事实：「归档不会停止后台工作，可稍后在资源管理器中清理」，用户确认后归档并发残留通知；取消则不动。
- 闸门是展示层拦截，落在各归档入口的共享 helper 中；`IZCodeTaskService` 不感知闸门。入口共用同一决策函数，不允许各入口自判活跃状态。
- 后台工作的枚举与逐项停止（`cancelBackgroundWork { workId }`）不在闸门范围：任务列表场景拿不到未打开会话的 workId，停止能力由后续阶段的资源管理器承接。

### 残留通知

- 触发条件唯一：**归档完成后该会话仍挂有后台工作**（`hasBackgroundWork === true`）。回合在跑但无后台工作的会话归档后不发通知（回合随归档由用户自行决定去留，不属于进程残留）。
- 通知走既有桌面通知链路：renderer 生成 i18n 文案 → `platform.showTaskNotification` → main 弹 Electron `Notification`。新增 status 值 `background_retained`。
- `background_retained` **不受窗口聚焦抑制**：用户刚点击归档必然聚焦应用，沿用 `isAnyAppWindowFocused` 抑制会让通知永远无法出现。其余 status 的抑制与 3 秒去重语义不变。
- 通知**不响铃**：`toPlayableStatus` 不映射 `background_retained`，前台后台都无声。
- 点击行为：打开（或聚焦）资源管理器窗口，并把发送方主窗口带到前台；**不**回传 `TaskNotificationClick`——任务已归档，renderer 的按 taskId 回跳查不到目标。
- Web 端 `IPlatformService` 无 `showTaskNotification` 实现时静默跳过；闸门与归档本身不受影响。

## 状态所有者与事件顺序

| 状态 | 所有者 | 说明 |
| --- | --- | --- |
| 会话活跃判定（phase / hasBackgroundWork） | sessions-index sidecar（现有） | 闸门只读，不新增事实源 |
| 归档簿记 | `IZCodeTaskService.archiveTask`（现有） | 行为不变 |
| 闸门 UI 与选项结算 | renderer `confirmDialogStore.requestChoice` | 现有三态（confirm/cancel/dismiss），不扩展协议 |
| 通知展示与点击路由 | desktop main `desktopNotifications.ts` | 新增 `background_retained` 分支 |

```text
用户在任务列表点「归档」
  → 共享 helper 读列表行 activity sidecar
      ├─ 不活跃 → 走入口原有归档路径（不变）
      ├─ 仅后台工作 → 确认框（归档 / 取消）
      └─ 回合在跑 → 三出口确认框
            ├─ 停止并归档 → stopGeneration → archiveTask
            │       └─ 仍有后台工作 → 发残留通知
            ├─ 归档并保留运行 → archiveTask → 发残留通知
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
- `stopGeneration` 失败不阻断归档：归档继续，后台状态以 sessions-index 为准。
- 通知 payload 校验失败、平台不支持通知：只丢失通知，不影响归档结果。

## 资源管理器会话清理（后续阶段，未实现）

- 进程行已带 `sessionId`/`sessionTitle`（`resource-manager-process-session-attribution.md`）；Host 采样时并行查询归档会话集合，给带会话的进程行补可选 `sessionArchived` 标注（`hostResourceUsageProcessSchema` / `ResourceUsageProcess` 扩展可选字段）。
- UI 分组（`groupResourceUsage`）在现有三分类之上新增会话聚合视图：带 `sessionId` 的行按会话聚组，组头显示标题、进程数、CPU/内存合计与归档徽标。
- 会话组操作「停止后台工作」：经新 IPC（资源管理器窗口 preload 当前只有 4 个采样方法，无任何任务服务通道）→ main → Host 既有任务路由，逐项 `cancelBackgroundWork`。停止必须走任务结算路径，不按 PID 直杀。
- 「一键清理」：清单确认后批量结算所有已归档会话的后台工作。
- 修订 `resource-manager-process-sampling.md` 的只读边界：采样仍只读；清理是用户显式触发的独立动作，经任务路由结算，不由采样器执行。
- 闲置宿主关闭（Host 级 `taskkill /T` 或正常退出路径）需要 owner/lease 与 attachment 语义对齐，单独设计后再实现。

## 验证

1. `resolveArchiveGatePlan` 单测：无 sidecar、回合在跑、仅后台工作、两者皆有、全部不活跃 → 五种计划正确。
2. 闸门编排单测：三出口结算（停止并归档调用 stopGeneration 与 archiveTask；保留运行调用 archiveTask 与通知；取消两者都不调）；后台工作缺席时不发通知。
3. `taskNotificationPayloadSchema` 接受 `background_retained`；旧 status 行为不变。
4. `desktopNotifications` 单测：`background_retained` 在窗口聚焦时仍展示；点击调用 `openResourceManager` 且不发送 `TaskNotificationClick`；其余 status 聚焦抑制与点击回传不变。
5. `pnpm typecheck`、`pnpm lint` 与相关包测试。
