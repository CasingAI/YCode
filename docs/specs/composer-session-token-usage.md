# 输入框底栏会话 Token 消耗展示

## 背景

V4 输入框底栏左侧（动作菜单、模式切换）与右侧（上下文圆环、模型、思考档位、发送/停止）
之间有一段现有空白。用户需要在**不增加底栏高度、不新增下方空当**的前提下，用灰色小字看到
当前会话累计消耗的 Token 总数（输入 + 输出）与平均缓存命中率。

## 产品规则

- 位置：放在底栏左侧弹性区域中、紧邻右侧控件组的现有空白里，右对齐并随剩余空间截断；
  不新起一行，不改变输入框、附件区、下方留白与工具栏高度。
- 内容：
  - 总消耗 Token = `snapshot.usage.cumulative.inputTokens + cumulative.outputTokens`。
  - 平均缓存命中率 = `snapshot.usage.contextWindow.cache.hitRate`，与上下文用量浮层
    「平均缓存命中率」同一口径（`cacheRead / input` 加权总体值，不重复计入分母）。
  - 格式：`总消耗 {tokens} Token · 平均缓存命中率 {rate}`（英文：`Total {tokens} tokens · Average cache hit rate {rate}`）。
  - 总消耗为 0 或缺失时不展示，避免出现误导性的「总消耗 0」。
  - 缓存命中率缺失/非法时只展示总消耗，不伪造未知值；0% 是有效值，照常展示。
- 数据唯一来源仍是 `ConversationSnapshot.usage`；输入框只读派生，不新增缓存、store、
  RPC 或协议字段。
- 格式口径：消耗量 Token 走 `formatCompactTokenNumber(locale, value)`（中文万/亿，英文
  K/M/B，千位以下原样）；百分比使用 locale `Intl.NumberFormat`，最多一位小数，口径与
  `docs/specs/token-number-units.md` 一致。
- 视觉：`text-ui-sm`、`text-foreground-subtle`、`tabular-nums`、单行不换行、超出省略；
  极窄容器（手机 Web、窄侧栏）通过容器查询隐藏，避免挤压右侧上下文圆环/模型/思考/停止
  按钮，也不在行内编辑卡复用场景显示。

## 冷恢复口径

- `snapshot.usage.cumulative` 在实时 `ModelComplete` 事件中累加；冷恢复时由活动分支
  非摘要 assistant 消息的持久化 `tokens.input/output/cache.read/cache.write` 求和，作为
  usage 种子写入投影，保证重启后总消耗不归零。
- 冷恢复种子只补充累计值，不覆盖实时事件已写入的更大累计（`seedUsage` 对累计四元组取
  已有值与种子值逐字段最大值）；不新增表、字段、迁移或协议字段。
- 缓存命中率继续复用既有的 `contextWindow.cache` 冷恢复种子；压缩边界继续沿用既有规则，
  累计消耗仍包含压缩前的历史请求。

## 状态与边界

- 输入框是纯展示层，无独立状态所有者；`ConversationSnapshot.usage` 由会话投影唯一持有。
- 主输入框通过 `ChatPromptEditor` 的 `toolbarSummary` 插槽挂载展示组件；行内编辑卡与设置页
  不传该插槽，行为与布局不变。
- 展示组件只消费 `SessionUsageState`，不读取子会话快照或修改模型/上下文状态。

## 验收场景

- AC-01：运行中的会话完成模型请求后，底栏空白处出现灰色小字，展示输入+输出累计 Token
  总数与平均缓存命中率；底栏高度、下方留白不变。
- AC-02：中文界面 Token 以万/亿显示，英文界面以 K/M/B 显示；百分比最多一位小数，0%
  照常显示。
- AC-03：新会话尚无累计消耗时不显示；缓存命中率缺失时只显示 Token 总数。
- AC-04：冷恢复已有会话后，累计 Token 与平均缓存命中率均能恢复，不因重启归零。
- AC-05：手机 Web/窄容器下隐藏，不挤压或换行右侧控件；行内编辑卡不显示该信息。
- AC-06：`pnpm typecheck`、`pnpm lint`、`pnpm architecture:check --changed` 通过，
  相关单测通过。
