# Spec: 资源管理器进程行标注来源会话

## 目标

资源管理器的「基础服务」分组里会列出大量 `node` 进程。这些进程多数是 Agent 在某次会话里通过 Bash 拉起的项目进程（dev server、测试进程、构建 worker），但列表里只有进程名和 PID，看不出**是哪一次会话把它拉起来的**。多会话并行时，定位"是谁把内存吃掉了"只能靠猜。

本改动让进程行在名称之后追加会话标注：

```
node · 修复弹窗
```

空间不够时按 CSS 截断，进程名本身始终可见。

## 产品规则

- **只标注独占进程**：进程行带会话，前提是这个进程（及其子树）由**唯一一个**会话发起。共享进程不标。
  - Agent runtime 本身（`ycode-agent-*`）服务同一工作区的多个会话，任何时刻都不能被标成某个会话独占。
  - workspace 隔离的 MCP 连接可能被多个会话共享，共享期间不标。
  - 工具（Bash 等）派生的进程天然独占：它记录的是发起那次执行的会话。
- **会话沿进程树继承**：标注落在"进程根"上，整棵子树继承同一个会话。`zsh -c "pnpm dev"` 拉起的 `node` 子孙与根同属一次会话。
- **展示形态**：宽屏下会话标题追加在进程名之后，用 `·` 分隔，字号比进程名小一号、颜色更淡；标题过长按容器宽度截断，进程名不截断，保证能看清进程类型。窄屏下进程名单独成行，PID 和来源会话移到次行并允许换行，避免挤压指标列或依赖悬停。悬停提示为 `会话：<标题>`。
- **无标题时降级**：会话有 id 但拿不到标题（会话未持久化、标题为空）时，只标 id 意义不大，直接不显示会话标注；归属信息仍保留在数据里。
- **插件分组沿用原样**：内置插件 / 社区插件分组第二行仍是插件名，不改成会话；会话标注只追加在进程名后，两行信息互不覆盖。
- **不新增交互**：标注是纯展示，不提供点击跳转、不改变分组与排序（排序仍按 CPU → 内存 → PID）。
- **会话标注不等于终止授权**：标注只说明「这一行由哪个会话发起」，不说明该行可以被单独终止。终止能力只由执行器核验的受管执行另发字段表达，见「终止目标标注」。

## 数据链路

```
CLI 工具执行适配器 spawn
  → 登记 pid → sessionId（进程退出时注销）
CLI MCP 连接池 lease
  → 连接 → owner sessionId 集合
CLI `process/childProcesses`
  → MCP 子进程（带独占 sessionId/sessionTitle）+ toolProcesses（pid → sessionId/sessionTitle）
Host 进程树归属
  → 沿进程树继承会话，产出带 sessionId/sessionTitle 的进程行
桌面 main 合并快照 → 资源管理器窗口
UI 进程行
  → 名称后追加「· 会话标题」
```

## 状态所有者

| 状态                        | 所有者                              | 生命周期                      | 说明                                                      |
| --------------------------- | ----------------------------------- | ----------------------------- | --------------------------------------------------------- |
| pid → sessionId（工具派生） | CLI 进程内 `sessionProcessRegistry` | 进程内存活期，随 CLI 退出消失 | 唯一写入点：执行适配器 spawn 成功后登记、子进程退出时注销 |
| MCP 连接 → owner sessionId  | CLI 进程内 MCP 遥测 tracker         | 连接存活期                    | 复用既有 lease owner 机制，不新增第二份记录               |
| 会话标题                    | CLI 持久化 session store            | 会话存续期                    | CLI 是会话标题的唯一权威；Host 不自己解析标题             |
| 进程 → 会话归属             | 桌面 Host 的进程树归属计算          | 单次采样                      | 按进程树现算，不缓存                                      |

**唯一写入路径**：只有 CLI 侧能写"哪个进程属于哪个会话"。桌面与 UI 只读不改。

## 终止目标标注

会话标注回答「谁发起的」，不回答「能不能停」。可终止性由执行器单独核验并以不透明目标标识表达，两者不互相推导。

- **一次执行只有一个终止目标**：CLI 仅发布仍可取消、持有专属 Windows Job 和根进程实例标识的后台 Bash。Host 必须同时命中本轮采样中的根、同一 Agent 的工具根登记及一致的会话。根与连续归属该树的子孙行共用同一个 `managedExecution`；从任一行停止的都是整个任务树，不是单杀该行。归档或工具根脱离 Host 的 PPID 链不影响独立核验。
- **归属边界**：遇到另一工具根（即使同会话）、Agent、MCP、插件、目标冲突或缺失根登记时截断继承；下一棵执行树须独立核验。仅凭 PID、名称、会话、统计 Job 成员或断链孤儿不能生成目标。Host 不把 CIM 时间与原生创建刻度作等值比较；停止前 CLI 同步复核根实例和执行状态。
- **批量与失效**：Main 按 Host 将已交付的 complete 目标整体替换；同会话同 workId 的相同目标合并一次，多 Host 或实例冲突一律 stale。降级回退缓存不得带目标，也不得保留旧转发授权。迟到完整结果在下一次按 complete 交付时才能恢复授权。

```text
CLI 发布执行根 → Host 本轮归属投影 → Main 完整快照登记
任一行回传原目标 → Main 去重、核对并转发原 Host → CLI 复核 → 取消本次执行 Job
```

- **采样状态决定可操作性**：本轮采样为 `pending` / `stale` / `failed`，或多处归属冲突时，相关行一律只读，不沿用上一轮的目标标识。目标标识是采样事实的投影，不是常驻能力。
- **平台与宿主边界**：首版只在本机 Windows 发布。POSIX 的清理路径含按进程组与进程表发信号的兜底，缺少「只属于本次执行」的等价边界，因此不上报目标；旧 CLI 不上报，旧 Host 与 Web、手机远控不展示终止入口。
- **不引入第二份状态**：目标标识随快照整体替换，Host 与 UI 都不缓存「曾经可终止」的行；行消失即目标消失。

## 接口

- 协议（`packages/shared/src/zcode-protocol/index.ts`）
  - `zcodeProcessChildProcessSchema` 新增可选 `sessionId` / `sessionTitle`。
  - 新增 `zcodeProcessToolProcessSchema`（`pid` + `sessionId` + 可选 `sessionTitle`）。
  - `zcodeProcessChildProcessesResultSchema` 新增可选 `toolProcesses`；旧 CLI 不带该字段时按空数组处理。
  - 新增可选 `managedExecutions`：每项携带 `sessionId`、`workId`、根 `pid` 与不透明 `instance`（根进程系统创建标识）；旧 CLI 不带时按空数组处理，不改变原字段形状。
  - `zcodeRuntimeCapabilitiesSchema` 新增可选 `managedExecutionStop`：声明「本 CLI 支持终止受管执行」。缺省视为不支持，不按版本号推断。
- 协议（`packages/shared/src/protocol.ts`）
  - `ResourceUsageProcess` 新增可选 `sessionId` / `sessionTitle`。
  - 新增可选 `managedExecution`（`workId` + 不透明 `target`）：受管执行根与已归属子孙共用，不新增字段。
- CLI（`apps/zcode-cli/packages/adapters/src/exec/session-process-registry.ts`，新增）
  - `registerSessionProcess(pid, sessionId)` / `unregisterSessionProcess(pid)` / `listSessionProcesses()`。
  - 登记簿容量上限 512，超出时淘汰最早一条：归属信息只是展示线索，残留条目不影响正确性。
- CLI（`apps/zcode-cli/packages/adapters/src/mcp/telemetry.ts`）
  - `McpTrackedProcess` 新增可选 `sessionIds`（持有该连接的会话集合）。
- CLI（`apps/zcode-cli/packages/bootstrap/src/zcode-protocol/process-child-processes.ts`）
  - `listChildProcesses(tracked, toolProcesses, resolveSessionTitle)` 改为异步；MCP 连接只有在 `sessionIds.length === 1` 时才带会话。
  - `resolveSessionTitle(store, sessionId)` 只读持久化会话行，读不到或标题为空返回 `undefined`。
- 服务（`packages/services/src/process/hostProcessAttribution.ts`，由 `processResourceSampler.ts` 拆出）
  - `HostResourceUsageAgent` 新增 `toolProcesses`。
  - `attributeHostProcessTree()` 维护 `pid → 会话` 映射，沿进程树向下继承；MCP owner 自带会话，工具派生进程根按 pid 命中会话。
- 服务（`packages/services/src/zcode-agent/zcodeAgent.ts`）
  - `ZCodeAgentLocalRuntimeChildProcesses` 新增 `toolProcesses`。
- UI（`packages/ui/src/resource-manager/resourceUsageParts.tsx`）
  - 进程行在名称后追加 `· {sessionTitle}`；i18n 新增 `resourceManager.processSession`（悬停提示）。

## 失败语义

- CLI 侧读不到会话标题、登记簿里没有条目、旧 CLI 不支持新字段：都只表现为"这一行没有会话标注"，不影响进程行的其余信息与指标采样。
- 会话标题读取失败不能影响 `process/childProcesses` 的进程上报——归属信息是展示线索，不是必要字段。
- pid 复用：登记簿按 pid 去重，进程退出即注销；Host 侧按进程树现算归属，进程消失后该行整体消失。

## 不做的事

- 不按会话过滤或分组进程列表（CPU、内存页分组仍只有基础服务 / 内置插件 / 社区插件三类）；会话页的分组是独立页签的视图，不改变原有分组。
- 不追踪任意孙进程的发起者，只登记工具派生的根 pid，其余靠进程树继承。
- 不在桌面侧维护第二份"进程 → 会话"缓存。
- 不给会话标注加点击跳转。
- 不提供按子进程 PID 终止，不把终止能力扩展到前台工具、共享进程、MCP 与插件进程。
- 不在 POSIX 上伪造与 Windows 执行 Job 等价的终止边界。

## 验证

- `packages/services/test/resourceUsageProcessSessionAttribution.test.ts`：工具派生进程根与后代继承会话；MCP 独占连接带会话、共享连接不带；无会话信息时不产生会话字段。
- `apps/zcode-cli/packages/adapters/test/sessionProcessRegistry.test.ts`：登记 / 注销 / 非法入参 / 同 pid 覆盖。
- `apps/zcode-cli/packages/bootstrap/test/processChildProcessesSessionAttribution.test.ts`：独占与共享 MCP 的会话上报、工具进程上报、空列表省略字段。
- `packages/ui/test/resourceManagerProcessSession.test.ts`：进程行渲染出会话标题与悬停提示；无会话时不渲染会话标记。
- `packages/services/test/resourceUsageManagedExecution.test.ts`：根与子孙共用目标，验证断链补入、嵌套工具、插件、会话与实例冲突。
- `packages/desktop/test/resourceManager{HostSampling,ManagedExecution}.test.ts`：回退缓存撤销授权；重复目标只转发一次，失效及冲突不转发。

## 桌面停止交互与 E2E 验收

桌面会话、CPU、内存页 → 点击停止任务树 → Main 校验本轮目标 → Host / CLI 复核并取消 → 各页显示回执，进程消失以新快照为准。

- 在已归档会话展开同一后台任务的根和子进程，从子行停止时两行同时禁用。批量按钮显示去重后的任务树数，不承诺停止会话本身或共享进程。
- 切到 CPU 或内存页检查相同操作与失败回执。无核验目标时桌面显示不可停止及原因，Web 和手机不展示操作。刷新期间失效的目标不得执行。
