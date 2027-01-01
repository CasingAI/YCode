# Spec: JSVM 图片对象与离线文字识别（TinyImage）

## 目标

`JSVM` 活实例内提供 `TinyImage` 对象，把“图片字节”收成一个带尺寸、格式与常用处理能力的值对象，供手机截图、`emitImage`、离线文字识别（OCR）与离线图形识别（X/关闭叉形图标）共用。guest 不接触像素数组、不解码成 canvas，也不做逐像素处理；解码、裁剪、缩放、编码与文字识别都在主线程的独立图片工作线程中完成，guest 只持有压缩后的字节与元数据。

`TinyImage` 不是浏览器 `Image`，不从 URL、文件路径或网络加载图片，因此没有加载中或加载失败状态：所有实例都由已有字节构造，字节不合法或超限在构造时直接拒绝。

## 产品规则

### 构造与实例属性

- `await TinyImage.fromBytes(bytes)`：接受 `Uint8Array`（或 `ArrayBuffer` / `ArrayBufferView`，读取其字节副本）。仅支持 `image/png`、`image/jpeg`、`image/webp`，按文件头识别真实格式，不信任调用方声明。
- 成功后实例不可变、已冻结；原 `Uint8Array` 后续修改不影响实例。
- 只读属性：
  - `width`、`height`：当前图片像素尺寸（正整数）。
  - `mimeType`：`"image/png" | "image/jpeg" | "image/webp"`。
  - `byteLength`：当前压缩字节数。
  - `bytes`：返回当前压缩字节的**副本** `Uint8Array`；每次读取都是新数组，修改副本不影响实例。
- 限制（构造与所有产出图片的操作共用）：
  - 单张输入压缩字节不超过 8 MiB；
  - 宽、高均为 `1..8192` 的整数；
  - 像素总数 `width * height <= 16_000_000`。
- 构造时至少校验容器签名与尺寸头；截断或解码失败可在后续 `crop`/`resize`/`ocr` 时报 `TINY_IMAGE_INVALID_DATA` 或 `TINY_IMAGE_PROCESSING_FAILED`。
- 错误都带 `.code`；入参类型/范围错误使用 `TypeError` 或 `RangeError` 且 `code = "TINY_IMAGE_INVALID_ARGUMENT"`，可用 `try/catch` 捕获。

### 操作

所有操作返回 `Promise`，不修改原实例，成功时返回新对象或结果。

- `image.crop({ x, y, width, height })` → `Promise<TinyImage>`。像素坐标，`x`/`y` 为非负整数，`width`/`height` 为正整数，且区域必须完全落在原图内；越界报 `TINY_IMAGE_INVALID_ARGUMENT`。输出保留原图片格式（JPEG/WebP 有损质量 90；PNG 无损）。
- `image.resize({ width } | { height } | { scale })` → `Promise<TinyImage>`。三选一，必须且只能提供一个：
  - `width` / `height` 为正整数目标尺寸；`scale` 为有限正数；其余一边按比例缩放，四舍五入到最近整数且至少为 1。
  - 输出尺寸同样必须满足上面的上限；超限报 `TINY_IMAGE_TOO_LARGE`。
  - 输出保留原图片格式；JPEG/WebP 质量 90，PNG 无损。
- `image.ocr(options?)` → `Promise<{ text, lines, width, height }>`：
  - `options.region?: { x, y, width, height }` 只识别该矩形区域（约束同 `crop`，相对原图）；
  - `options.scale?: number` 识别前对选中区域按比例放大（`0 < scale <= 4`，默认 1），用于小字；
  - 返回 `width`/`height` 始终是**原图**尺寸；`lines` 中每行 `{ text, box: { x, y, width, height }, confidence }`：
    - `box` 是相对**原图**的轴对齐包围盒，整数像素，已裁剪到原图范围；
    - `confidence` 为 `0..1` 的识别置信度；
    - `lines` 按从上到下、同高从左到右排序；
    - `text` 为所有行按顺序用 `\n` 连接（无识别结果时为空字符串，`lines` 为空数组）。
  - 识别在本机离线完成，不调用云服务、模型接口或系统识别组件；中英文混排。
  - 离线识别使用 PP-OCRv6 完整版（不做 Int8 量化），随客户端内置两档：`tiny` 与 `small`；默认 `small`。两档均包含检测模型、识别模型与字典，差异只体现为速度与准确率，不改变调用方式或返回结构。
  - 用户可在系统设置的「通用」分区选择识别档位；该偏好属于 `AppSettings.ocrModelTier`（缺省 `small`），由 Host 作为唯一所有者持久化并同步到 CLI。档位只影响设置生效后新发起的 `ocr()`，已经开始的识别保持原档位完成；同一进程图片工作线程同一时间只保留当前档位的一份检测/识别会话，切换档位后的下一次识别释放旧会话并加载新档位，不把两档权重同时常驻内存。
  - 结果上限：最多 2000 行，`text` 最长 200_000 个 UTF-16 码元；超出报 `TINY_IMAGE_TOO_LARGE`，不截断。
- `image.icons()` → `Promise<{ icons, width, height }>`：
  - 在本机离线识别画面中的 X/✕/× 形图标：由两条近似等长对角线交叉构成的图案；不限前景深浅（深色图案配浅底、浅色图案配深底均可），不限尺寸与线宽（按图像宽度比例判定）；不识别 +、✓、方框、单斜线、箭头、圆点等其他图形，也不识别被圆框/方框包围的复合图标。
  - 返回 `width`/`height` 始终是**原图**尺寸；`icons` 中每项 `{ label, box: { x, y, width, height } }`：
    - `label` 为图形标签，当前固定为 `"✕"`；
    - `box` 是相对**原图**的轴对齐包围盒，整数像素，已裁剪到原图范围；
    - `icons` 按从上到下、同高从左到右排序；同一图形只返回一次（无识别结果时 `icons` 为空数组）。
  - 结果上限：最多 200 个；超出报 `TINY_IMAGE_TOO_LARGE`，不截断。
  - 与 `image.ocr()` 完全独立：`ocr()` 的结果、参数与排序规则不变，不包含图形识别结果；需要同时取得文字与图形时由调用方分别调用并合并（如 `phone.snapshot()`）。
  - 识别在本机离线完成，不调用云服务、模型接口或系统识别组件。
- 没有逐像素读写、绘图、滤镜、旋转、取色、URL/文件加载等能力。

### 错误码

| code                            | 含义                                                                                   |
| ------------------------------- | -------------------------------------------------------------------------------------- |
| `TINY_IMAGE_INVALID_ARGUMENT`   | 参数形态、类型、范围或区域越界；同步或异步入口抛出 `TypeError`/`RangeError`（带 code） |
| `TINY_IMAGE_INVALID_DATA`       | 字节为空、截断、损坏或无法解码                                                         |
| `TINY_IMAGE_UNSUPPORTED_FORMAT` | 不是 PNG、JPEG、WebP                                                                   |
| `TINY_IMAGE_TOO_LARGE`          | 输入/输出字节、尺寸、像素、识别行数、文本、图标数超过上限                              |
| `TINY_IMAGE_PROCESSING_FAILED`  | 解码、裁剪、缩放、编码或图形识别失败                                                   |
| `TINY_IMAGE_OCR_FAILED`         | 文字识别运行失败（模型加载或推理异常）                                                 |
| `TINY_IMAGE_NO_HOST`            | 当前环境没有配置图片处理宿主（装配错误，运行时显式失败）                               |

### 与手机、emitImage 的衔接

- 手机动作返回的 `image` 直接是 `TinyImage`（投屏流 GOP 解码的 PNG），构造失败时该动作失败并带明确错误，不返回半成品。
- `TinyImage` 构造、`crop`/`resize`/`ocr`/`icons` 以及手机动作的 `image` 都只停留在 guest 内，**不会自动交付给模型**；只有脚本显式调用 `emitImage` 才进入本次 eval 的图片交付。OCR 批量翻页/长列表搜索应只累积识别文字与坐标，不保存图片、不在循环里调用 `emitImage`，最后只返回文字或命中结果；需要视觉确认时最多发一张最终图片。
- `emitImage(image)` 额外接受 `TinyImage` 实例；原有 `Uint8Array`、`{ bytes }`、`{ base64 }`、data URL 入参保持兼容。`emitImage` 仍按原规则做 mime、8 MiB、单次 eval 前 4 张交付限制（超出的图片丢弃计数、不中断脚本）和主线程规范化。
- 对 `TinyImage` 调 `emitImage` 不重新编码，直接使用其当前字节与格式。

### 宿主接口与运行位置

- 新增独立契约端口 `SandboxTinyImagePort`（不扩展现有 `ImageProcessorPort`，避免只实现模型图片规范化的既有适配器被迫补方法）：
  - `inspect({ data, signal? }) → { mimeType, width, height, byteLength }`：校验容器与尺寸；
  - `crop({ data, mimeType, x, y, width, height, signal? }) → { data, mimeType, width, height }`；
  - `resize({ data, mimeType, width? , height?, scale?, signal? }) → { data, mimeType, width, height }`；
  - `ocr({ data, mimeType, region?, scale?, signal? }) → OcrResult`（box 映射已还原到传入原图坐标）；
  - `icons({ data, mimeType, signal? }) → { icons, width, height }`（box 为传入原图坐标，按原图尺寸还原并裁剪）。
- 端口错误带 `.code`（上表对应的 `TINY_IMAGE_*` 或 `ImageProcessorPortError` 映射），主线程 dispatcher 保留 code/name。
- 默认适配器在主线程只做轻量参数与文件头检查，重活交给**每进程懒启动、单实例**的独立 Node 工作线程（不占用 QuickJS Worker，也不阻塞主线程）：
  - 工作线程内加载本地 WASM 识别与图片编解码资产（模型、字典、运行时与 Jimp 所需编解码均随 CLI 分发，不读用户目录、不联网）；
  - 任务串行队列，一次只跑一个重任务；排队任务可通过 `AbortSignal` 取消并立即从队列移除；
  - 已开始的本地识别/解码不强行中断，但其结果不再交付已取消的调用；空闲时工作线程 `unref` 不阻止进程退出；
  - 首次识别才加载模型，模型与运行时在同一工作线程内复用；按请求携带的档位加载对应检测/识别模型与字典，切换档位时释放旧档位会话；工作线程异常退出后下一次调用可重新创建一次，连续失败报 `TINY_IMAGE_OCR_FAILED`/`TINY_IMAGE_PROCESSING_FAILED`。
  - PP-OCRv6 推理契约：解码后的 RGB/RGBA 像素转 BGR；检测输入按短边 736 等比缩放（上限 4000，再向上取整到 32 倍数），ImageNet mean/std 归一化并按通道优先输入；检测概率图以 `0.2` 二值化后做轮廓、最小外接矩形、`tiny`/`small` 分别 `0.4`/`0.45` 的框均分阈值、`unclip_ratio=1.4` 扩展，再映射回原图并做四点透视裁剪（高宽比 ≥ 1.5 时逆时针旋转 90°）；识别输入高 48、宽按比例计算且至少 320、最多 3200，右侧零填充，`(v/255-0.5)/0.5` 归一化；CTC 解码跳过 blank 与连续重复，置信度为输出字符最大概率均值，空白文本行不计入结果。
- 协议新增 `tinyImage.inspect`、`tinyImage.crop`、`tinyImage.resize`、`tinyImage.ocr`、`tinyImage.icons` 五个宿主操作；guest 参数在 guest 与宿主两侧校验。
- 图形识别复用图片工作线程内已随包分发的 OpenCV（本地 OpenCV.js）：先按局部背景差异提取前景并按连通域取候选，再按几何比例筛出两条对角线交叉的 X 形（四象限、四角均有前景，对角线覆盖高、边中点覆盖低），深浅两种极性各检一次并按重叠去重；不新增模型资产、不联网。
- 发行资产：新增 `tiny-image-worker.cjs`（单文件 CJS，内嵌 PP-OCRv6 Tiny/Small 六份模型与字典资产、OpenCV、ONNX Runtime 胶水与 WASM、WebP 编解码 WASM），必须与 `zcode.cjs` / `sandbox-worker.cjs` 同目录分发；SEA 首次使用时从本进程内嵌资产物化到每进程独享临时目录。桌面 dev / 安装包、旧远端预构建资源、server CLI 发行包、远端生产 / 开发部署、独立 CLI 包都必须携带；缺资产时显式报错，不静默降级。相对原 PP-OCRv4 单一模型资产，内置两档完整版权重带来的体积增量不超过 50 MB（不含原资产本身）。

## 状态所有者与事件顺序

```mermaid
sequenceDiagram
  participant G as guest JS (TinyImage)
  participant W as QuickJS Worker
  participant I as 主线程 SandboxInstance
  participant P as SandboxTinyImagePort
  participant T as 图片工作线程

  G->>G: TinyImage.fromBytes(bytes) 取字节副本
  G->>W: __sandboxTinyImageInspect(bytes)
  W->>I: host-call { op: "tinyImage.inspect" }
  I->>P: inspect(data, signal)
  P-->>I: { mimeType, width, height, byteLength }
  I-->>G: 元数据 → 冻结实例（字节只存 guest 侧）
  G->>W: image.ocr({ region })
  W->>I: host-call { op: "tinyImage.ocr", args }
  I->>P: ocr(payload, signal)
  P->>T: 入队（串行）；首次加载资产/模型
  T-->>P: 原始识别行 + 尺寸
  P->>P: 坐标映射回原图、排序、裁剪到边界
  P-->>I: { text, lines, width, height }
  I-->>G: 结果对象
```

| 状态                                                           | 所有者                                             |
| -------------------------------------------------------------- | -------------------------------------------------- |
| `TinyImage` 实例、压缩字节副本、不可变元数据                   | 常驻 QuickJS Worker 内的 guest 运行时              |
| 图片解码/编码/OCR 任务队列、模型与 WASM 缓存、工作线程生命周期 | 主线程默认适配器 + 独立图片工作线程（每进程一份）  |
| 离线识别档位偏好（`ocrModelTier`）                             | Host `AppSettings` → 协议同步 → CLI 协议上下文     |
| 当前档位检测/识别会话                                          | 独立图片工作线程（仅当前档位一份）                 |
| 宿主协议参数校验与错误归一                                     | 主线程 `SandboxHostDispatcher`                     |
| 手机动作返回的图片字节                                         | 主线程 `SandboxPhoneHost` → guest 构造 `TinyImage` |
| 模型交付图片                                                   | 现有 `emitImage` 通道                              |

## 验收场景

1. **构造与属性**：有效 PNG/JPEG/WebP 字节构造成功，`width`/`height`/`mimeType`/`byteLength` 正确；修改原字节或修改 `image.bytes` 副本不影响实例；`Object.isFrozen(image)` 为真。
2. **构造拒绝**：空字节、随机字节、GIF 报 `TINY_IMAGE_INVALID_DATA` / `TINY_IMAGE_UNSUPPORTED_FORMAT`；传入非字节类型报 `TINY_IMAGE_INVALID_ARGUMENT`；超过 8 MiB 或尺寸/像素超限报 `TINY_IMAGE_TOO_LARGE`；错误均可 `try/catch` 且带 `.code`。
3. **裁剪**：`crop` 输出尺寸正确、格式不变、原实例不变；负坐标、零/负宽高、越界区域均报 `TINY_IMAGE_INVALID_ARGUMENT` 且不调用底层处理。
4. **缩放**：按宽度、按高度、按比例三种调用均保持宽高比并按四舍五入取整（最小 1）；同时传多项或非正数被拒；结果超上限报 `TINY_IMAGE_TOO_LARGE`；格式不变。
5. **离线识别**：真实手机截图 `ocr()` 返回非空中英文 `text` 与带坐标/置信度的 `lines`；`lines` 顺序稳定、box 在原图范围内；`text` 等于各行以 `\n` 连接；无文字纯色图返回 `text: ""`、`lines: []`。
   5a. **图形识别**：含深色 X 的浅底图与含浅色 X 的深底卡片，`icons()` 均返回 `label: "✕"` 且 box 覆盖 X 位置；同一图里的 +、✓、方框、单斜线、箭头、圆点不被识别为 ✕；细线 X 与粗线 X 都能识别；`ocr()` 结果不受影响；无 X 纯色图返回 `icons: []`；同一实例重复调用结果一致且不改变图片。
6. **区域与放大**：只识别 `region` 时 box 仍在原图坐标系（含区域偏移）；`scale` 在 `(0,4]` 内生效、越界被拒；同一实例重复调用结果一致且不改变图片。
7. **错误与上限**：损坏图片的 `crop`/`resize`/`ocr`/`icons` 分别给出明确错误码；结果超出 2000 行、文本 200_000 码元或 200 个图标报 `TINY_IMAGE_TOO_LARGE`；未配置端口时所有宿主操作报 `TINY_IMAGE_NO_HOST`。
8. **队列与取消**：并发多个 `ocr`/`icons`/`crop` 请求不交错执行，按入队顺序完成；已排队请求被取消后立即拒绝且不执行；工作线程空闲 `unref` 不阻止进程退出。
9. **手机与 emitImage**：`phone.screenshot()` / `clickPointer()` 的 `image` 是 `TinyImage`，尺寸为手机原生像素；`emitImage(image)` 与 `image.ocr()` 可直接使用；旧 `emitImage` 入参形态回归通过。
10. **发行与静态检查**：`tiny-image-worker.cjs` 出现在应分发资产列表并通过缺资产/打包测试；`pnpm typecheck`、`pnpm lint`、`pnpm fmt:check`、`pnpm architecture:check --changed`、相关单测与真实 worker 构建产物验证通过。
11. **不显式发图不交付**：eval 构造/裁剪/缩放/识别 `TinyImage`，或连续执行多次手机动作并逐次 `ocr()`，只要未调用 `emitImage`，结果就不含 `images`、主线程不收到图片规范化请求；OCR 循环只返回文字/命中结果，不会因图片对象存在或操作次数增加而向模型附带任何图片。
12. **模型档位与体积**：设置缺省 `small`，`tiny`/`small` 均能离线识别同一测试图并各自只使用对应档位权重；系统设置可切换档位并同步到新会话与已连接 CLI，下一次识别按新档位生效且旧档位会话被释放；打包后的 `tiny-image-worker.cjs` 内含两档完整模型且相对原 v4 资产增量不超过 50 MB；非法档位被设置协议和 CLI 协议拒绝。
