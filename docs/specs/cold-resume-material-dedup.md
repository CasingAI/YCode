# Spec: 冷恢复有界代次读取与产物定位索引

## 目标

超长会话冷恢复（activation/resume → 首次 READY hydrate → 投影种子）曾对同一份持久材料多次全量读取：父 transcript 在 resume、首次 hydrate、subagent seeds 三处可各自执行一次完整 `store.messages`（单次 660–730ms、part JSON 约 104MB）；artifact 摘要为每条 checkpoint 重新 `readdir` 会话目录（约 900 条时 0.78–0.82s，目录单次索引 0.25–0.26s 且结果等价）。2026-12-11 修订：恢复权威材料不再是「每代次一次完整 `store.messages`」，改为代次绑定、单飞的有界读取器（按用途取尾窗、范围页、ID 集合与窄字段），并给产物定位建作用域内目录索引。全量遍历只允许入口清单（`unbounded-history-read-inventory.md`）登记的显式批处理。

## 产品规则

### 代次有界读取（取代「父 transcript 只读一次」）

- **同一恢复代次一份有界读取器**：`activateSessionForResume` 建立代次绑定的有界读取器并显式传递，不再把完整消息数组当权威材料。首次 READY hydrate（`cold-event-merge` 的分支合成）、usage 统计与 subagent seeds（`v4-bridge` 构造的 subagent 目录种子）按各自用途向读取器取尾窗、范围页、ID 集合或窄字段（`messagesPage` / `orderedMessageIds` / `sessionIndexFacts` 等，能力形状见入口清单），不得各自再整包读 store。确实需要遍历全部历史的步骤按显式批处理登记分批执行，单批字节与内存峰值不随历史增长。
- **冷观察与激活分离**：普通打开、切换会话与定位只构建当前可见尾窗或锚点窗，不触发 `ensureResumed` 完整恢复；明确需要续聊或命令时才激活 runtime。冷观察不创建第二个 runtime、队列或已接受命令事实。
- **覆盖 live-未-READY 路径**：前一请求已完成 resume、下一请求看到会话已 live 但 READY 协调未收口时，同样消费该代次读取器；协调入口（`ColdSessionResumeCoordinator`）的既有单飞语义不变。
- **有效分支材料共享**：分支合成（裁剪、raw seq 对齐）每代次只做一次，基于稳定序键与有序 ID 集合，产物（合成后的分支视图）同时供 hydrate 与 seeds 使用；不得出现「hydrate 用裁剪后分支、seeds 用全量原始消息」的口径分裂。分页跨批不得拼接两个分支版本：同一代次材料绑定可验证代次，遇到相关变更按操作契约重取或返回 stale，并限制重试次数。
- **材料失效条件（全部失效，无 TTL、无永久缓存）**：成功 hydrate 消费后、分支更改（revert/rewind）、消息持久变更（补投 `collectRecoverableUserInputs` 升格、compact timeline 修复）、持久变更触发的范围刷新、会话关闭/deactivate、恢复失败、Host dispose。失效即丢弃引用，不保留第二份百 MB 历史。
- **允许的刷新**：真实持久变更（补投升格、`persistedMessagesReloadRequired` 同类触发）、恢复失败重试、compact 修复后的再对齐——按受影响范围刷新代次材料并记录日志事件（原因，非性能数字）。无持久变更时不重复扫描同一历史；除此之外的重复整包读取都是缺陷。
- **断言口径**：无持久变更的冷恢复全链路对无界 `store.messages` 的调用次数必须为 0（测试用可计数 store 夹具证明，不仅比较展示内容）；有界读取由协调器单飞，同代次同一范围只取一次。

### raw seq 回填轻量通道

- raw seq 缺口回填（`backfillEvents`）只读**持久 raw events**（保留原始 seq/id），不得为补 seq 走完整激活入口（transcript 读取、artifact 摘要、usage 统计、subagent seeds 全量合并）。
- 回填不得把冷合成 1..N 的序号当 raw seq 使用；raw seq 水位与缺口判定的既有所有者不变。
- 完整激活与 raw 回填是两个显式不同的入口；后者消费前者已物化的结果时必须显式传递，不得隐式回退到重新物化。

### 产物定位目录索引

- artifact 读取在同一次恢复作用域内按（存储根、scheme、会话目录）建一次目录索引（artifactId→文件名映射），后续 `read`/`stat` 共用该索引定位，不再逐条 `readdir`。
- 索引由当前恢复作用域持有，作用域结束即释放；不跨会话、不跨恢复代次留存。
- 目录内容变化（恢复期间新写入、删除的产物）按 **exact miss** 处理：索引未命中时刷新一次目录枚举再查找；不用定时刷新。
- URI、磁盘文件名与历史持久格式全部不变；旧两种 URI scheme 可读；不扩大目录根、不跟随不受控 symlink、路径分段净化与大小写语义按平台保持。
- 摘要聚合继续使用现有最多 8 worker 的分组；结果按排序归一后与逐条读取逐字节等价（含错误语义）。

## 状态所有者与事件顺序

```text
activateSessionForResume
  └─ 建立代次有界读取器（单飞、代次绑定）
       └─ 恢复材料作用域（代次绑定）
            ├─ record.app.resume({ boundedReader })
            ├─ 首次 READY hydrate ← 读取器（尾窗/范围页/窄字段，不再整包重读）
            ├─ usage 统计 / artifact 摘要 ← 同一读取器 + 目录索引作用域
            └─ subagent seeds ← 同一读取器（同一分支代次）
普通打开/定位：只取尾窗或锚点窗，不触发 ensureResumed 完整激活
无效化：hydrate 消费 / 分支更改 / 持久变更 / close / 失败 / dispose
```

- 材料作用域由 resume 协调边界持有（与 `ColdSessionResumeCoordinator` 同层），不是全局缓存；调用方显式传递有界读取器。旧 `?? store.messages` 兜底删除：显式传递链外的调用点必须补传读取器，缺失时显式报错，不再静默整包兜底；材料代次不一致时返回 stale 结果由上层按契约重取，不拼接混合分支。
- raw 回填通道由 v4 gateway/backfill 路径持有；事件顺序：水位缺口判定 → raw events 读取 → 原始 seq 保留合并，不进入投影 revision 发布以外的路径。

## 验收场景

1. 冷恢复（无持久变更）：可计数 store 夹具证明无界 `store.messages` 调用次数为 0，有界读取单飞；hydrate 与 seeds 的分支内容一致（同一裁剪口径、同一分支代次）。
2. 普通打开/切换/定位：只取尾窗或锚点窗，不触发 `ensureResumed` 完整激活，不创建第二个 runtime；冷观察期间明确续聊时才激活。
3. live-未-READY：resume 后紧接 subscribe，无第二次整包读取；并发首订阅共享同一单飞。
4. 持久变更范围刷新（补投升格 / compact 修复）：允许按受影响范围刷新一次并记录原因；其余路径不重读。
5. 分支 revert/rewind 后再次恢复：旧材料已失效，按新分支重建，无 stale 引用；分页跨批遇代次变更返回 stale 或按契约重取，不出现混合分支拼接。
6. missing raw event / undelivered 回填：只读 raw events，日志与计数证明未触发 transcript/artifact/usage/subagent 物化；回填行的 raw seq 与持久值一致。
7. 约 900 条 checkpoint 的恢复：目录枚举次数 = 目录数（含 exact miss 刷新），摘要输出与逐条 readdir 基线排序归一后逐字节一致；恢复期间新写入的产物可被 exact miss 找到。
8. 旧 URI scheme、缺失文件、并发写入、Windows 大小写：行为与基线一致，缺失不被伪装成成功。
9. 材料作用域在 close/dispose 后释放：再次订阅走全新恢复，不消费旧引用。

## 负面边界

- 不改 wire snapshot 语义、不改分支裁剪规则、不改 raw seq 水位协议。
- 不为已驻留会话建常驻消息缓存；材料只在恢复代次内存在。
- 不新建磁盘索引数据库或持久 artifact 索引文件。
- 窄字段按用途登记：不得为省字节遗漏必需字段（如命令对账、投影合成需要的工具数据），也不得以完整性为由整包读取；每种字段的使用点登记在入口清单。
- 不操作真实会话数据库；测试夹具内存/临时目录。

## 验证

- bootstrap：恢复读取次数测试（可计数 store 夹具，断言无界调用为 0）、`commandColdSessionResume.test.ts`、`forkInheritedColdFileChanges.test.ts`、raw gap 回填测试扩展。
- adapters：artifact 索引作用域测试（`toolArtifactStore.test.ts` 扩展）。
- `mise exec -- node --import tsx --test <上述文件>` + `pnpm typecheck` + `pnpm --dir apps/zcode-cli typecheck` + `pnpm lint` + `pnpm architecture:check --changed`。
