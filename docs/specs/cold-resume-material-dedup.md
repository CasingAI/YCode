# Spec: 冷恢复材料读取去重与产物定位索引

## 目标

超长会话冷恢复（activation/resume → 首次 READY hydrate → 投影种子）对同一份持久材料多次全量读取：父 transcript 在 resume、首次 hydrate、subagent seeds 三处可各自执行一次完整 `store.messages`（单次 660–730ms、part JSON 约 104MB）；artifact 摘要为每条 checkpoint 重新 `readdir` 会话目录（约 900 条时 0.78–0.82s，目录单次索引 0.25–0.26s 且结果等价）。本 spec 把恢复期的持久材料读取收敛为每代次一次，并给产物定位建作用域内目录索引。

## 产品规则

### 父 transcript 只读一次

- **同一恢复代次一份权威材料**：`activateSessionForResume` 读到的 `persistedMessages` 是本次恢复的权威 transcript 材料。首次 READY hydrate（`cold-event-merge` 的分支合成）与 subagent seeds（`v4-bridge` 构造的 subagent 目录种子）必须消费这份材料，不得各自再读一次 store。
- **覆盖 live-未-READY 路径**：前一请求已完成 resume、下一请求看到会话已 live 但 READY 协调未收口时，同样消费该代次材料；协调入口（`ColdSessionResumeCoordinator`）的既有单飞语义不变。
- **有效分支材料共享**：分支合成（裁剪、raw seq 对齐）只做一次，产物（合成后的消息数组）同时供 hydrate 与 seeds 使用；不得出现「hydrate 用裁剪后分支、seeds 用全量原始消息」的口径分裂。
- **材料失效条件（全部失效，无 TTL、无永久缓存）**：成功 hydrate 消费后、分支更改（revert/rewind）、消息持久变更（补投 `collectRecoverableUserInputs` 升格、compact timeline 修复）、`persistedMessagesReloadRequired` 触发重读、会话关闭/deactivate、恢复失败、Host dispose。失效即丢弃引用，不保留第二份百 MB 历史。
- **允许的重读**：`persistedMessagesReloadRequired`（真实持久变更）、恢复失败重试、compact 修复后的再对齐——各允许一次必要重读并记录日志事件（原因，非性能数字）。除此之外的重复读取都是缺陷。
- **断言口径**：无持久变更的冷恢复全链路对 `store.messages` 的调用次数必须为 1（测试用可计数 store 夹具证明，不仅比较展示内容）。

### raw seq 回填轻量通道

- raw seq 缺口回填（`backfillEvents`）只读**持久 raw events**（保留原始 seq/id），不得为补 seq 走完整冷物化入口（transcript 读取、artifact 摘要、usage 统计、subagent seeds 全量合并）。
- 回填不得把冷合成 1..N 的序号当 raw seq 使用；raw seq 水位与缺口判定的既有所有者不变。
- 完整冷物化与 raw 回填是两个显式不同的入口；后者消费前者已物化的结果时必须显式传递，不得隐式回退到重新物化。

### 产物定位目录索引

- artifact 读取在同一次恢复作用域内按（存储根、scheme、会话目录）建一次目录索引（artifactId→文件名映射），后续 `read`/`stat` 共用该索引定位，不再逐条 `readdir`。
- 索引由当前恢复作用域持有，作用域结束即释放；不跨会话、不跨恢复代次留存。
- 目录内容变化（恢复期间新写入、删除的产物）按 **exact miss** 处理：索引未命中时刷新一次目录枚举再查找；不用定时刷新。
- URI、磁盘文件名与历史持久格式全部不变；旧两种 URI scheme 可读；不扩大目录根、不跟随不受控 symlink、路径分段净化与大小写语义按平台保持。
- 摘要聚合继续使用现有最多 8 worker 的分组；结果按排序归一后与逐条读取逐字节等价（含错误语义）。

## 状态所有者与事件顺序

```text
activateSessionForResume
  └─ 读取 persistedMessages（本代次唯一一次 store.messages）
       └─ 恢复材料作用域（代次绑定）
            ├─ record.app.resume({ persistedMessages })
            ├─ 首次 READY hydrate ← source.messages（不再重读）
            ├─ usage 统计 / artifact 摘要 ← 同一材料 + 目录索引作用域
            └─ subagent seeds ← source.messages（不再重读）
无效化：hydrate 消费 / 分支更改 / 持久变更 / close / 失败 / dispose
```

- 材料作用域由 resume 协调边界持有（与 `ColdSessionResumeCoordinator` 同层），不是全局缓存；调用方显式传递 `source.messages`，缺失时的 `?? store.messages` 兜底保留（防御显式传递链外的调用点），但兜底触发必须在日志中可见。
- raw 回填通道由 v4 gateway/backfill 路径持有；事件顺序：水位缺口判定 → raw events 读取 → 原始 seq 保留合并，不进入投影 revision 发布以外的路径。

## 验收场景

1. 冷恢复（无持久变更）：可计数 store 夹具证明 `store.messages` 恰好调用 1 次；hydrate 与 seeds 的分支内容一致（同一裁剪口径）。
2. live-未-READY：resume 后紧接 subscribe，无第二次读取；并发首订阅共享同一单飞。
3. `persistedMessagesReloadRequired` / 补投升格 / compact 修复：允许一次重读且记录原因；其余路径不重读。
4. 分支 revert/rewind 后再次恢复：旧材料已失效，按新分支重建，无 stale 引用。
5. missing raw event / undelivered 回填：只读 raw events，日志与计数证明未触发 transcript/artifact/usage/subagent 物化；回填行的 raw seq 与持久值一致。
6. 约 900 条 checkpoint 的恢复：目录枚举次数 = 目录数（含 exact miss 刷新），摘要输出与逐条 readdir 基线排序归一后逐字节一致；恢复期间新写入的产物可被 exact miss 找到。
7. 旧 URI scheme、缺失文件、并发写入、Windows 大小写：行为与基线一致，缺失不被伪装成成功。
8. 材料作用域在 close/dispose 后释放：再次订阅走全新恢复，不消费旧引用。

## 负面边界

- 不改 wire snapshot 语义、不改分支裁剪规则、不改 raw seq 水位协议。
- 不为已驻留会话建常驻消息缓存；材料只在恢复代次内存在。
- 不新建磁盘索引数据库或持久 artifact 索引文件。
- 不把 `store.messages` 改成仅取文本的快路径遗漏工具数据。
- 不操作真实会话数据库；测试夹具内存/临时目录。

## 验证

- bootstrap：恢复读取次数测试（可计数 store 夹具）、`commandColdSessionResume.test.ts`、`forkInheritedColdFileChanges.test.ts`、raw gap 回填测试扩展。
- adapters：artifact 索引作用域测试（`toolArtifactStore.test.ts` 扩展）。
- `mise exec -- node --import tsx --test <上述文件>` + `pnpm typecheck` + `pnpm --dir apps/zcode-cli typecheck` + `pnpm lint` + `pnpm architecture:check --changed`。
