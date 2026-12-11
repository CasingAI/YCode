# Spec: task index 运行期对账自愈与 Fork 显式补行

## 目标与范围

侧边栏任务列表的唯一权威源是 Host 侧 `tasks-index.sqlite`。它的行由 `zcodeTaskIndexSyncer` 观察 CLI sessions-index 帧后写入。这条观察管线存在两类已被生产证据确认的静默失败：

- 订阅/帧链路静默失活（runtime 换代事件丢失、publish 闸门静默 early-return），之后没有任何机制再补行——Fork 落库成功、子会话可聊天，但列表永远不出现（2026-11-30 R6 工作区 `sess_5f38c1e8` / `sess_d431095f`，重启桌面端前列表无行）。
- 首帧种子（`seedMissingRowsFromInitialSnapshot`）只在订阅生命周期的第一次 snapshot 执行；此后 sessions-index 基线里已存在的会话若 sqlite 行缺失，diff 路径（`processSummary`）视为「已知会话」不再回源补行。

本 spec 规定两层运行期自愈，都不依赖重启：

1. **周期对账**：syncer 对 live（runtimeGeneration 非 null）workspace 周期性重订 sessions-index，fresh snapshot 后对 sqlite 缺行做 insert-if-missing 补行并广播。
2. **Fork 显式补行**：`forkAssistant` 命令 ACK 成功后，Host 立即回源写行，不再把「列表出现子会话」押在 sessions-index 观察通道上。

覆盖：`packages/services/src/zcode-agent/zcodeTaskIndexSyncer.ts`、`packages/services/src/session/taskIndexRepo.ts`（种子返回值）、`packages/services/src/zcode-agent/zcodeAgentService.ts`（fork ACK 回调）、`packages/services/src/node.ts`（装配）。

不覆盖：CLI 侧 sessions-index 投影与 publish 闸门语义、UI 侧列表渲染（`sidebar-task-list-transport-recovery.md`）、fork 落库事务本身（`subagent-fork-isolation.md`）。

## 产品规则

### 周期对账

- 对账定时器是 syncer 级单例（unref），`disposeAll` 清理；间隔常量 `TASK_INDEX_RECONCILE_INTERVAL_MS`。
- tick 只处理 `runtimeGeneration !== null` 的 ingest state；dormant 占位不参与（被动 observer 不得启动 CLI）。runtime-unavailable 失败沿用既有语义：置 `runtimeGeneration = null`，后续 tick 自然跳过。
- 对账动作 = `subscribeIndexTopic(state, "reconcile", unsubscribeActive: true)`：退订旧订阅、发起新订阅、取 fresh initial snapshot。只重订 sessions-index；workspace-config 无行存在性问题，不参与。
- fresh snapshot 到达后：
  - 未 seeded（理论上对账时不出现）走既有首帧静默种子；
  - 已 seeded 走既有「断档降级 snapshot」diff（`processSummary`）之后，追加一轮 insert-if-missing 补行。
- 补行只写基线 meta（`buildBaselineMetaFromSummary`），不覆盖 pin/archive/unread/手动标题（`seedTaskMetaIfMissing` 既有语义）；已删除行原样保留，不得复活。
- **本轮实际新插入的行**必须逐条广播 `task_created`，让运行中的 UI 列表立即重拉；首帧种子保持静默（冷启动 UI 自己拉列表），对账补行必须广播（管线死过一次，UI 不知道有新行）。
- 对账补行与 diff 路径可能对同一会话先后写行/广播（resync 全量覆盖种子基线），幂等无害，不做去重协调。

### Fork 显式补行

- `sendConversationCommandV4` 收到 `forkAssistant` ACK（status = accepted/duplicate 且 `result.type === "forkAssistant"`）后，通过构造选项 `onForkAssistantCommitted` 通知装配层；回调缺省（纯 CLI / 旧装配）时零行为变化。
- 装配层（`node.ts`）把回调接到 syncer 新公开入口 `resyncSessionRow`：经任务索引轻量回源（`existing-only` 纯观察）写行 + 广播（复用 `session.became-visible` 同一条 resync 链路，`moveGroupedTaskToTop: true`）。子会话刚 Fork 完必然 live，轻量回源不会拉起新 runtime。
- 该补行与后续 sessions-index `became-visible` 的 resync 幂等重叠：syncTaskMeta 全量覆盖，最后到达者胜，无双重广播语义问题。

## 状态所有者与事件顺序

```mermaid
sequenceDiagram
    participant T as reconcileTimer (syncer)
    participant S as subscribeIndexTopic
    participant CLI as Agent sessions-index
    participant R as taskIndexRepo (tasks-index.sqlite 唯一所有者)
    participant UI as Renderer 列表

    T->>S: 每 TASK_INDEX_RECONCILE_INTERVAL_MS，仅 live state
    S->>S: 退订旧 subscriptionId，发起新订阅
    S->>CLI: subscribeSessionsIndexV4(existing-only)
    CLI-->>S: fresh initial snapshot（同时重建 CLI 侧 publisher 种子）
    S->>S: diff 收敛（processSummary，既有语义）
    S->>R: seedTaskMetaIfMissing × N（insert-if-missing，幂等）
    R--x R: 已存在/已删除行原样保留，created=false
    S->>UI: 对 created=true 的行逐条 workspace_task_list_changed(task_created)

    Note over UI,CLI: Fork 路径（不依赖上面任何一环活着）
    participant H as sendConversationCommandV4
    H->>CLI: forkAssistant 命令
    CLI-->>H: ACK accepted（fork 落库已完成）
    H->>H: onForkAssistantCommitted（装配层注入）
    H->>R: resyncSessionRow → 任务索引轻量回源(existing-only) → syncTaskMetaAtGroupedTop
    H->>UI: task_created（grouped 顶层）
```

- 行存在性事实的唯一所有者仍是 `tasks-index.sqlite`（`taskIndexRepo`）；对账与 Fork 补行都只通过 repo 公开方法写入，不绕过写队列。
- 订阅代际、重订退避的所有权不变（`subscribeIndexTopic` 既有路径）；周期对账只是新增一个触发源，不新增平行的订阅状态。
- Fork ACK 是 fork 落库的下游事件：ACK 返回时子会话已可 resume，`resyncSessionRow` 是纯读回源，不参与 fork 事务，失败仅 warn 不影响 ACK。

## 验收与证据

自动化测试位于 `packages/services/test/taskIndexRuntimeReconcile.test.ts`（及 repo 既有测试扩展）：

1. `seedTaskMetaIfMissing`：首插返回 `created: true`，重复调用返回 `created: false` 且基线字段不覆盖已有人工状态；已删除行 `created: false` 且不复活。
2. 周期对账：live workspace 收到 fresh snapshot 后，sqlite 缺行被补齐并广播 `task_created`；已有行不重复广播；dormant state 不发起订阅。
3. Fork 显式补行：`forkAssistant` ACK 成功触发 `onForkAssistantCommitted`；`resyncSessionRow` 经任务索引轻量回源（`existing-only`）写行并广播；ACK 失败/其他命令不触发。
4. 既有语义回归：首帧种子仍静默；runtime-unavailable 后对账 tick 跳过。
5. 轻量回源计数与等价：图片 artifact 读取次数、slash 目录扫描次数、完整展示快照构建次数均为 0，且回源响应不含原始 `messages` 数组；同一 fixture 下派生索引事实（最近模型、标题、可见性、搜索正文、错误）与旧完整快照路径逐字段等价；多触发只形成一次在途读取，期间新触发完成补读，runtime 换代/dispose 后旧结果不落库。

## 任务索引回源轻量化（2026-12-10 增补）

- Host 观察者不得再为补行或正文索引读取完整展示快照。任务索引回源走专用只读契约，只取索引语义所需的会话身份与时间、状态、标题回退材料、模型选择、思考档位、目标、完整错误归因和有界可见正文材料；不内联图片 artifact，不生成展示用 data URL，不发现 slash commands，不枚举模型候选目录。
- 正文与标题裁决复用现有可见消息、标题与状态推导规则；搜索文本保持现有可见性过滤、assistant 最后一段正文选择、顺序及 200,000 字符上限。`target` 缺席与显式 `null` 的覆盖语义、错误 `detail` / `attribution`、模型覆盖口径保持不变。专用契约不得改变 legacy `session/read` 的对外返回形状。
- 回源仍是纯观察：保留 `runtimePolicy: "existing-only"`，不得 resume、materialize 或制造第二个生命周期 writer；请求仍经既有 Host 路由、CLI 授权与 residency lease，不新增绕过准入的并行通道。
- syncer 按 workspace identity + session + runtime 代际合并同会话在途回源：在途期间的新触发只标记 dirty，当前读取完成且代际未变时补读一次；不使用去抖延时或结果 TTL。syncer dispose 或 runtime 换代时丢弃未落库的旧代际结果，不让旧结果覆盖新结果。Fork 补行、分组置顶、未读提示与终态提醒的既有语义保持不变。
- 专用读取不得把原始消息数组跨进程发送（2026-12-11 修订）：`session/indexSnapshot` 结果删除 `messages` 字段，改为 Agent 侧派生的有界索引事实（最近模型、标题回退文本、首条 user 消息、可见用户内容存在性、200,000 字符上限的搜索正文）。派生在有持久事实的 Agent 内完成，Host 只做落库格式化；可见性、assistant 最后一段文本、排序与上限口径与既有完整快照路径逐字段一致（等价由同一 fixture 的新旧路径差分测试钉住）。搜索正文在存储层按上限流式累积、最坏转义下不得形成超过 NDJSON 物理帧上限的单帧；逻辑上限与原文保持不变。索引失败不得拖住编辑/列表，也不得覆盖已有正确索引。

## 非目标

不修复 CLI publish 闸门的静默 early-return 本身（观测性另行处理）；不改变 sessions-index 帧协议、订阅语义与退避策略；不改变列表 UI 的排序与归属语义；不引入对账结果的批量去重广播。
