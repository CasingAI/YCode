import { z } from "zod";

/**
 * 会话运行中后台工作清单查询（archive-running-session-gate.md）。
 * 数据源是 CLI 会话投影的 backgroundWorks（同步快照读，无 hydrate / 冷恢复）；
 * 只回运行中的条目，供资源管理器清理动作逐项发 cancelBackgroundWork。
 * status 保留在输出里便于 Host 判断，旧 CLI 不支持该方法时按空清单处理。
 */
export const sessionBackgroundWorkSchema = z.strictObject({
  workId: z.string().min(1),
  kind: z.enum(["bash", "subagent", "workflow"]),
  status: z.enum(["running", "resultPending", "failed", "cancelled"]),
});

export const v4SessionBackgroundWorksResultSchema = z.union([
  z.strictObject({
    kind: z.literal("works"),
    works: z.array(sessionBackgroundWorkSchema),
  }),
  z.strictObject({
    kind: z.enum(["unavailable", "unsupported"]),
    code: z.string().optional(),
  }),
]);
export type SessionBackgroundWork = z.infer<typeof sessionBackgroundWorkSchema>;
export type V4SessionBackgroundWorksResult = z.infer<typeof v4SessionBackgroundWorksResultSchema>;
