# 会话消息 source 对未知值的前向兼容

## 背景

CLI 会话库与任务索引库由所有渠道共享（`desktop-database-channel-sharing.md`），因此同一份
会话历史可能由不同版本的 CLI 写入。host 读取会话时用 `zcodeUserMessageInfoSchema` 校验
`info.source`，该字段此前是封闭枚举。写入方一旦新增来源值，读到的整个 `session/read`
响应会被拒绝。

已观测后果：Fork 出的会话首次建列表行时回源读会话，因历史消息里存在读方不认识的来源值
而校验失败，行未写入 tasks-index，会话在侧边栏消失。消息本体完整保存在会话库中。

## 产品规则

- 未知来源值的会话必须能被读取，且在列表中正常出现。
- 未知来源值不得改变任何现有分支行为：读方只对已知值做特殊处理。

## 规则

- `info.source` 是分类标签，不是结构约束。校验只要求其为非空字符串。
- 已知来源值保留精确字面量类型，供既有字面量比较与 `Record<已知值, …>` 继续通过类型检查。
- 未知值原样通过，不做归一化、不丢弃、不改写。
- 其余字段的结构校验不变。`semantics.origin`、`semantics.kind` 等仍为封闭枚举：
  它们决定投影分支，放宽会改变可见性行为，不在本次范围内。

## 所有者

- 词表所有者：`packages/shared/src/zcode-protocol-legacy-types.ts` 的
  `zcodeSyntheticUserMessageSourceSchema`。`zcode-protocol-v4/telemetry.ts` 与
  `zcode-protocol/index.ts` 的 `inputSource` 复用同一 schema，不各自维护。

## 验收

1. `info.source` 为未知非空字符串的消息通过 `zcodeSessionStateSnapshotSchema` 校验，值原样保留。
2. 已知来源值解析后类型仍为原字面量联合。
3. `source` 缺省、为空串、为非字符串时行为与此前一致：缺省通过，空串与非字符串拒绝。

## 非目标

- 不全局放开其它枚举。
- 不修改 CLI 写入侧词表。
