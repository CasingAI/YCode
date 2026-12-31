# 输入框下方会话 Token 消耗展示

## 背景

输入框卡片下方、底部 dock 边缘之间有一条现有的留白（桌面会话态约 16px）。用户需要在
**不增加底部高度、不新增下方空当**的前提下，用灰色小字看到当前会话累计消耗的三个数值：
输入 Token、输出 Token、平均缓存率。

## 产品规则

- 位置：放在输入框卡片下方、底部 dock 现有留白的同一水平带内，在卡片宽度范围内水平居中、
  垂直居中单行展示；以不参与文档流的方式贴合在卡片下方，不增加输入框、dock 或下方留白的高度。
- 内容（三个数值都展示）：
  - 输入 Token = `snapshot.usage.cumulative.inputTokens`。
  - 输出 Token = `snapshot.usage.cumulative.outputTokens`。
  - 平均缓存率 = `snapshot.usage.contextWindow.cache.hitRate`，与上下文用量浮层同一口径
    （`cacheRead / input` 加权总体值，不重复计入分母）。
  - 格式：`输入 {input} · 输出 {output} · 平均缓存率 {rate}`（英文：`Input {input} · Output {output} · Avg cache hit rate {rate}`）。
  - 输入与输出都为 0 或缺失时不展示，避免出现误导性的全零状态；其中一项为 0 时照常显示 0。
  - 缓存率缺失或非法时保留该位置展示 `--`，不伪造未知值；0% 是有效值，照常显示。
- 数据唯一来源仍是 `ConversationSnapshot.usage`；输入框只读派生，不新增缓存、store、
  RPC 或协议字段。
- 格式口径：消耗量 Token 走 `formatCompactTokenNumber(locale, value)`（中文万/亿，英文
  K/M/B，千位以下原样）；百分比使用 locale `Intl.NumberFormat`，最多一位小数，口径与
  `docs/specs/token-number-units.md` 一致。
- 视觉：`text-ui-sm`、`text-foreground-subtle`、`tabular-nums`、单行不换行、超出省略，
  高度贴合现有留白（`leading-4` / `h-4`）；水平居中，并针对字体字形视觉中心做像素级垂直补偿，
  让文字在现有留白内视觉居中。完整文案通过 `title` 提供。
- 文字可选中复制：恢复文本选择并显示文本指针，支持拖选与系统复制；不增加额外按钮或高度。
- 窄容器（手机 Web、窄侧栏）保持单行，必要时省略文本，不换行、不撑高底部留白。
- 居中草稿态（没有底部留白）不显示；下方附件不支持提示与展示互不遮挡。

## 冷恢复口径

- `snapshot.usage.cumulative` 在实时 `ModelComplete` 事件中累加；冷恢复时由活动分支
  非摘要 assistant 消息的持久化 `tokens.input/output/cache.read/cache.write` 求和，作为
  usage 种子写入投影，保证重启后输入/输出 Token 不归零。
- 冷恢复种子只补充累计值，不覆盖实时事件已写入的更大累计（`seedUsage` 对累计四元组取
  已有值与种子值逐字段最大值）；不新增表、字段、迁移或协议字段。
- 缓存率继续复用既有的 `contextWindow.cache` 冷恢复种子；压缩边界继续沿用既有规则，
  累计消耗仍包含压缩前的历史请求。

## 状态与边界

- 输入框是纯展示层，无独立状态所有者；`ConversationSnapshot.usage` 由会话投影唯一持有。
- 主输入框在输入卡片下方自行挂载展示组件；`ChatPromptEditor` 不提供该摘要插槽，行内编辑卡
  与设置页不显示，也不改变底栏布局。
- 展示组件只消费 `SessionUsageState`，不读取子会话快照或修改模型/上下文状态。

## 验收场景

- AC-01：运行中的会话完成模型请求后，输入框卡片下方现有留白内出现灰色小字，分别展示
  输入 Token、输出 Token 与平均缓存率三个数值；文字在卡片下方水平居中、垂直居中；
  输入框与底部 dock 高度、下方留白不变。
- AC-01a：该行文字可被鼠标选中并复制完整文案，选中高亮正常，不遮挡输入框与其他底部控件。
- AC-02：中文界面 Token 以万/亿显示，英文界面以 K/M/B 显示；百分比最多一位小数，0%
  照常显示。
- AC-03：新会话尚无累计消耗时不显示；单项为 0 时显示 0；缓存率缺失或非法时对应位置显示
  `--`。
- AC-04：冷恢复已有会话后，输入/输出累计 Token 与平均缓存率均能恢复，不因重启归零。
- AC-05：居中草稿态不显示；手机 Web/窄容器下保持单行截断，不撑高留白、不改变底栏控件
  排布；行内编辑卡不显示该信息。
- AC-07：`pnpm typecheck`、`pnpm lint`、`pnpm architecture:check --changed` 通过，
  相关单测通过。
