# Spec: Wire 帧编码预算与二进制热点

## 目标

`encodeTopicWireFrames`（`packages/shared/src/zcode-protocol-v4/wire-codec.ts`）把会话快照/增量切成满足各层物理上限的分片帧：CLI NDJSON、Channel socket 与 mobile relay 三层各有 `maxFrameBytes`，帧内含 CRC32 与 Base64 载荷。本 spec 约束分片预算的**计量成本**与二进制编解码的**实现热点**，不改变任何 wire 格式。

## 产品规则

- **wire 格式与安全上限不可协商**：`maxFrameBytes` 各层取值、分片顺序、`logicalFrameOrdinal`、CRC32 校验、Base64 编码、ACK/重传与 assembly 上限全部保持；最终每一片仍必须经实际编码后 fail-closed 实测（超限即抛错），预算公式只是**候选选择**的加速，不是安全边界的替代。
- **分片预算用闭式精确计量，不用占位字符串**：现实现按 `findFragmentByteBudget` 二分，每次迭代构造 `"A".repeat(n)` 级别的占位载荷并做完整 `JSON.stringify` + UTF-8 测量（单次首帧约 70 次序列化、累计约 3650 万字符）。改为闭式公式：固定 envelope 骨架长度 + 载荷经 Base64 后的 ASCII 长度（`ceil(len/3)*4`）+ VQL/索引/计数字段的十进制位数增量。公式必须计入：载荷 JSON 长度变化引起的 envelope 数值位数变化（1→2 位数）、Base64 三个余数形态（`len%3` 为 0/1/2 时的 `=` 填充）、`fragmentCount`/`logicalFrameOrdinal` 跨位数（9→10）时的 envelope 增长、安全整数边界。公式结果与实际测量不一致时以测量为准并按 fail-closed 处理——公式的义务是**选到能通过测量的最大候选**，不是替代测量。
- **黄金测试先行**：改动编码算法前必须先有 wire 黄金向量测试（`packages/shared/test` 沿现有 node:test 入口），固定：多字节 UTF-8（中文/emoji/组合字符）、转义字符、空串、Base64 `len%3` 三种余数、VQL 长度跨位、接近与超过各层上限、坏 CRC、缺片/重复片/乱序 assembly、`fragmentCount` 跨位。新旧实现输出逐字节一致是验收基准。
- **CRC32 与 Base64 用查表/块处理实现**：现实现为逐位 CRC 与逐字符 Base64（纯 JS、跨浏览器约束，shared 不依赖 Node Buffer）。改为查表 CRC32（256 项表、逐字节处理）与查表/三字节块 Base64 编解码；跨 Node 与浏览器可用，行为与既有输出一致（黄金向量钉住）。
- **避免同一载荷重复编码**：同一完整 JSON 载荷在计量与最终编码间不得重复 `JSON.stringify`（编码结果可复用）；`TextEncoder` 实例复用保持无状态语义。`measurePhysicalFrameBytes` 等公开计量入口保持兼容：任意外部载荷无法套用闭式公式时仍走通用精确路径。
- 三层预算（CLI NDJSON / Channel / mobile relay）分别有测试覆盖；mobile relay 的 Base64 膨胀因子计入预算。

## 状态所有者

- 预算公式、fail-closed 实测、分片顺序判定：shared `wire-codec.ts` 纯函数，无状态。
- CRC/Base64 实现：shared `wire-binary.ts` 纯函数，无状态。
- 调用方（CLI publisher、services transport）不感知公式，只消费 `encodeTopicWireFrames`。

## 验收场景

1. 黄金向量在改动前后逐字节一致（含 CRC 值与 Base64 输出）。
2. 同一快照三种 profile 的分片数、顺序、重组结果与基准一致。
3. 构造载荷长度恰好跨 Base64 余数与十进制位数边界：公式选择的候选不小于任何产生超限的载荷长度，且最终实测全部通过（无超限抛错、无过小浪费）。
4. 分片编码 wall time 中位数较基线改善 ≥ 40%（独立基准验收）；序列化调用次数在单测中以计数断言钉住（候选评估阶段零次全量 JSON 序列化）。
5. 浏览器环境（隔离 Chromium fixture）运行同一黄金向量通过。

## 负面边界

- 不改协议 schema、不改 topic 语义、不改 ACK/重传。
- 不引入 Node Buffer、zlib、TextEncoder 以外的平台依赖到 shared。
- 不删除 fail-closed 实测；不放宽任何 `maxFrameBytes`。
- 不为性能在编码路径引入缓存 keyed by 载荷内容（载荷大、命中率不可控；只允许 TextEncoder 等无状态复用）。

## 验证

- `packages/shared/test` 黄金向量 + 差分测试（`mise exec -- node --import tsx --test`）。
- 隔离 Chromium fixture 跑浏览器侧同一向量。
- `pnpm typecheck`、`pnpm lint`、`pnpm architecture:check --changed`。
