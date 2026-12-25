// ============================================================
// Sandbox 工具：会话级 QuickJS 隔离计算面（History 同级 always-on 系统工具）
// ============================================================
// JSVM 统一通过必填源码执行；可选后台/重置参数由后续阶段提供。
// 超时对齐 Bash（默认 120s、最大 600s）。规则见 docs/specs/sandbox-system-tool.md。

import { z } from "zod";
import { toToolJsonSchema } from "./json-schema.js";

export const SANDBOX_TOOL_NAME = "JSVM";

export const SANDBOX_DEFAULT_TIMEOUT_MS = 120_000;
export const SANDBOX_MAX_TIMEOUT_MS = 600_000;

const SandboxDescriptionSchema = z
  .string()
  .trim()
  .min(1)
  .describe(
    "Required. Clear, concise description of what this computation does in active voice, written in the user's language. The chat card shows only this sentence when folded; source and output appear when expanded.",
  );

const SandboxSourceSchema = z.string().describe("Required JavaScript source code to evaluate.");

const SandboxTimeoutSchema = z
  .number()
  .int()
  .positive()
  .max(SANDBOX_MAX_TIMEOUT_MS)
  .optional()
  .describe(`Optional timeout in milliseconds (max ${SANDBOX_MAX_TIMEOUT_MS}). Defaults to ${SANDBOX_DEFAULT_TIMEOUT_MS}.`);

/** 交付给模型的单张沙盒图片（与 SandboxImage 端口类型逐字段一致）。 */
export const SandboxImageSchema = z.object({
  base64: z.string(),
  mimeType: z.string(),
});

export const SandboxInputSchema = z
  .object({
    description: SandboxDescriptionSchema,
    code: SandboxSourceSchema,
    timeout: SandboxTimeoutSchema,
    reset: z
      .boolean()
      .optional()
      .describe(
        "Set to true to destroy the current instance first, then run this call in a fresh instance. LocalStorage is preserved.",
      ),
    runInBackground: z
      .boolean()
      .optional()
      .describe(
        "Set to true to run this evaluation in the background. Returns a background task ID; read windowed console output plus return value with TaskOutput.",
      ),
  })
  .strict();


export type SandboxInput = z.infer<typeof SandboxInputSchema>;

export const SandboxOutputSchema = z
  .object({
    status: z.enum(["success", "failed", "backgrounded"]),
    /** `return` 交回值的文本投影（转不了标类型，仍算成功；无 return 时缺席）。 */
    returnText: z.string().optional(),
    /** 该次调用开始 → 交回时刻之间新产生的 console 文本（多行按换行拼接）。 */
    console: z.string(),
    /** console 是否因环上限被截断。 */
    consoleTruncated: z.boolean().optional(),
    /** 失败时的错误信息（含读文件失败、语法错、未接住抛错）。 */
    error: z.string().optional(),
    /** 后台任务 ID（阶段4前不出现；预留字段）。 */
    backgroundTaskId: z.string().optional(),
    /** 新实例提示（新建实例后的第一次调用为 true，工具返回里包一段提示，只写一次）。 */
    isNewInstance: z.boolean().optional(),
    /** 本次调用经 emitImage 交付的图片（按调用顺序；仅成功结果携带）。 */
    images: z.array(SandboxImageSchema).optional(),
    /** 规范化失败/宿主缺席被丢弃的图片张数。 */
    imagesDropped: z.number().int().min(1).optional(),
  })
  .strict();

export type SandboxOutput = z.infer<typeof SandboxOutputSchema>;

export const SandboxInputJsonSchema = toToolJsonSchema(SandboxInputSchema);
export const SandboxOutputJsonSchema = toToolJsonSchema(SandboxOutputSchema);

// 聊天工具卡 display 载荷（阶段5）：只带状态与后台 ID。折叠行的说明文本渲染器
// 从 toolCall.input.description 读（Bash 卡同款惯例），不进载荷——模型通道零改动。
// 规则见 docs/specs/sandbox-system-tool.md「聊天工具卡」；与 shared/sandbox-display.ts
// 严格同步（zod v3 / v4 两侧各一份，逐字段对齐）。
export const sandboxToolResultDisplayPayloadSchema = z
  .object({
    kind: z.literal("sandbox"),
    status: z.enum(["success", "failed", "backgrounded"]),
    backgroundTaskId: z.string().min(1).optional(),
  })
  .strict();

export type SandboxToolResultDisplayPayload = z.infer<
  typeof sandboxToolResultDisplayPayloadSchema
>;
