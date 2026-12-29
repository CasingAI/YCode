# Spec: JSVM 图片返回通道（emitImage）

## 目标

`JSVM` 调用除了返回文本（`return`）与控制台输出外，可以把图片交给模型“看一眼”：guest 在 eval 内调用 `emitImage(image)`，主线程规范化后按本次 eval 归属收集，随工具结果的模型内容以图片内容块交付。

第一阶段只服务 `JSVM` 自己的返回内容，不开放给聊天卡缩略图、不落盘。

## 产品规则

### Guest API

- eval 作用域内提供 `emitImage(image): void`（不是全局持久 API；跨调用的全局不会被保留）。可随时调用，无需 `await`；调用顺序即交付顺序。
- 只有显式调用 `emitImage` 才交付图片；构造/操作 `TinyImage`、`return` 返回值中的图片对象以及手机动作结果里的 `image` 都不会自动进入图片交付。长列表 OCR 循环只返回文字与坐标，不在循环里调用 `emitImage`。
- 接受的入参形态：
  - `TinyImage` 实例（直接读取其当前压缩字节与真实 `mimeType`，不重新编码；见 [`sandbox-tiny-image.md`](./sandbox-tiny-image.md)）；
  - `Uint8Array`（默认 `image/png`）；
  - `{ bytes: Uint8Array, mimeType?: string }`；
  - `{ base64: string, mimeType?: string }`；
  - `data:image/<type>;base64,...` 字符串（mimeType 取 URL 内声明）。
- 允许的 mimeType 仅 `image/png`、`image/jpeg`、`image/webp`；默认 `image/png`。不接受文件路径或 URL 抓取。
- 同步校验（可在调用点 `try/catch`）：
  - 形态/类型或 mimeType 非法 → `TypeError`；
  - 单张原始输入字节超过 8 MB → `Error`；
  - 每次 eval 最多交付前 4 张；第 5 张起不抛错、不传给宿主，只累加丢图计数，脚本继续执行，最终结果仍正常返回前 4 张并随结果提示未交付张数。
- 传入 `TinyImage` 时沿用其格式（PNG / JPEG / WebP）与字节；主线程仍按原规则做模型规范化，不因对象类型跳过检查。
- 归属：每次 eval 在执行入口绑定到自己的 eval 请求；异步续体（`await`、定时器等）发出的图片仍归属发起该次 eval 的调用。并发交错的其它 eval 不会串图。
- eval 已结算后迟到的 `emitImage` 调用被丢弃（主线程记一行 console error），不交付给任何调用。

### 主线程规范化与收集

- 主线程用现有 `ImageProcessorPort.prepareForModel` 规范化（复用 Read 图片的边长/目标字节/ token 常量：`READ_IMAGE_MAX_BASE64_BYTES`、`READ_IMAGE_MAX_DIMENSION`、`READ_IMAGE_TARGET_BYTES`、`READ_MAX_OUTPUT_TOKENS`、`READ_IMAGE_TOKEN_TO_BASE64_CHAR_RATIO`），不新造缩放/压缩逻辑。
- 单张规范化失败（解码失败、超限等）只丢弃该张图：记 `imagesDropped` 计数并写一行 console error，不毁掉整次 eval。
- `ImageProcessorPort` 缺席或图片宿主缺失同样走丢弃路径并写 console error。
- Worker 在 eval 结束结算时把该次超限丢弃张数随结果交给主线程；主线程将它与规范化失败/宿主缺失丢图数合并为 `imagesDropped`，模型文本提示总丢图张数。
- 归属收集与结算：主线程按 eval 请求暂存图片；`eval-result` 到达时若该 eval 仍有在飞规范化请求，等待完成后再结算。只有成功结算的 eval 交付图片；失败/销毁/重置丢弃未交付图片。
- 文本预算不变：图片不占 `resultBudget` 的 30_000 字节文本预算；`returnedBytes` 仍只统计序列化文本（与 Read 图片的模型文本投影口径一致）。
- 已知限制：当模型文本投影超过 `maxModelBytes` 触发截断时，结构化内容被截断文本替换，图片随文本一起丢失（写进规格，不在本期解决）。

### 契约与模型内容

- `SandboxOutput`（strict）增加可选 `images: Array<{ base64: string; mimeType: string }>` 与 `imagesDropped: number`；`SandboxEvalResult` 的 `completed` 分支同形。
- 模型内容：`formatSandboxModelContent` 返回 `ModelMessageContent`——有图时先放每张图片内容块（`{ type: "image", mediaType, dataUrl: "data:<mime>;base64,<base64>" }`），最后放原文本块（新实例提示 / `<return>` / `<console>` / 丢图说明）；无图时保持现有字符串不变。
- 后台执行：后台快照（`SandboxBackgroundEvalSnapshot`）保留 `images` 与 `imagesDropped`；`TaskOutput` 的沙盒任务投影把图片放进 `task.images`（可选），`formatTaskOutputModelContent` 有图时返回图片块在前、文本块在后的 `ModelMessageContent`。持久化产物/会话存储不保留图片（`formatPersistedTaskOutputModelContent` 仍为文本）。
- `backgrounded` 的返回（启动即返回 ID）不带图片；图片随 `TaskOutput` 读取交付。

### UI 边界（第一期）

- 聊天工具卡与历史记录不展示图片缩略图；图片只走模型内容通道。

## 状态所有者与事件顺序

```mermaid
sequenceDiagram
  participant G as guest eval
  participant W as 常驻 Worker
  participant M as 主线程实例
  participant P as ImageProcessorPort
  G->>W: emitImage(image)（绑定本 eval）
  W->>W: 同步校验（形态 / mime / 8MB / 4 张）
  W->>M: host-call { op: image.emit, evalRequestId, args }
  M->>P: prepareForModel
  P-->>M: 规范化结果或失败
  M->>M: 按 evalRequestId 收集 / 计 imagesDropped
  W->>M: eval-result（可能早于规范化完成）
  M->>M: 等在飞图片完成后结算 → completed{ images, imagesDropped }
  M->>M: formatSandboxModelContent → [image blocks..., text block]
```

| 状态 | 所有者 |
| --- | --- |
| 每次 eval 已用张数、超限丢弃张数、绑定 token | Worker 内的运行时（eval 结束即释放） |
| 图片规范化（解码/缩放/压缩） | 主线程 `ImageProcessorPort` |
| 按 eval 收集的图片、合并后的丢图计数与等待中的 eval-result | 主线程 `SandboxInstance` |
| 后台快照中的图片 | 主线程后台任务管理器（`SandboxBackgroundEvalSnapshot`） |
| 模型内容块 | 工具 handler 的 `formatModelContent` |

## 验收场景

1. **基础交付**：eval 内 `emitImage(pngBytes)` + `return "ok"`，结果 `images` 含一张图，模型内容先图片块后 `<return>ok</return>`。
2. **调用顺序**：连续 `emitImage(a); emitImage(b)`，`images` 顺序为 a、b。
3. **同步校验与超限丢图**：`emitImage(123)` 抛 `TypeError` 可被 `try/catch` 捕获；超过 8 MB 抛错；一个循环调用 `emitImage` 100 次不抛错，仍正常跑完，只交付前 4 张、`imagesDropped` 为 96，模型内容提示 96 张未交付，不因第 5 张中断或丢掉前 4 张。
4. **单张坏图不毁调用**：一张合法 PNG + 一张伪造 bytes，结果为成功、只交付合法图，`imagesDropped` 为 1 且有 console error 行。
   4a. **TinyImage 入参**：`const img = await TinyImage.fromBytes(pngBytes); emitImage(img)` 按 `img.mimeType` 与 `img.bytes` 交付，且不修改 `img`；`emitImage(img.bytes)` 与原行为一致。
5. **交错归属**：eval A 先 `await` 再 emit，eval B 同步 emit；两张图分别进入各自结果，不串图。
6. **失败丢弃**：eval 抛未接住错误或实例被 reset/dispose，图片不交付。
7. **无图回退**：未调用 `emitImage` 时输出与现有行为一致，`formatSandboxModelContent` 仍为字符串。
8. **后台与 TaskOutput**：后台 eval 完成后 `TaskOutput` 的沙盒任务带 `images`，模型内容图片块在前；`backgrounded` 初始返回不带图。
9. **装配缺席**：`ImageProcessorPort` 未配置时 `emitImage` 不毁调用，图被丢弃计 dropped 并写 console error。
10. **静态检查**：`pnpm typecheck`、`pnpm lint`、相关单测与 `pnpm architecture:check --changed` 通过。
11. **不显式发图不交付**：eval 构造/操作 `TinyImage`、返回图片对象、或多次手机动作与 OCR 都不产生图片交付；只有显式 `emitImage` 才交付图片。
