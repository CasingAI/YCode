// sessions-index topic：列表活性数据源；conflated 最新态，永不溢出。
import { z } from "zod";
import { timestampSchema } from "./core.js";
import { sessionWorkflowActivitySchema } from "./sessions-index-workflow-activity.js";
import {
  goalStateSchema,
  interactionAutoResolutionSchema,
  sessionMetaStateSchema,
  sessionPhaseSchema,
} from "./snapshot.js";

export const sessionPendingInteractionSummarySchema = z.object({
  interactionId: z.string(),
  kind: z.enum(["permission", "userInput"]),
  // 只下发轻量工具身份，侧栏据此区分 AskUserQuestion 与其他阻塞确认；不携带问题或答案。
  toolName: z.string().optional(),
  autoResolution: interactionAutoResolutionSchema.optional(),
});
export type SessionPendingInteractionSummary = z.infer<
  typeof sessionPendingInteractionSummarySchema
>;

export const pendingInteractionSummarySchema = z.object({
  permissionCount: z.number().int().nonnegative(),
  userInputCount: z.number().int().nonnegative(),
});
export type PendingInteractionSummary = z.infer<typeof pendingInteractionSummarySchema>;

export const sessionSummarySchema = z.object({
  sessionId: z.string(),
  workspaceId: z.string(),
  // fork 树。
  parentSessionId: z.string().optional(),
  title: z.string(),
  // custom = 用户显式重命名；default/generated 都不是产品语义上的手动标题。
  // optional 是为了兼容旧 sessions-index frame / 旧持久化摘要。
  titleSource: sessionMetaStateSchema.shape.titleSource.optional(),
  phase: sessionPhaseSchema,
  sessionEnded: z.boolean(),
  // 列表小圆点用（此处保留布尔，避免为侧栏订阅整个 backgroundWorks）。
  hasBackgroundWork: z.boolean(),
  // 侧栏工作流运行行：有界的 run 摘要，
  // 只装画迷你轨道要的字段；会话没有任何 run 时缺席。optional 兼容旧 frame / 旧 CLI。
  workflowActivity: sessionWorkflowActivitySchema.optional(),
  pendingInteraction: sessionPendingInteractionSummarySchema.optional(),
  // 侧栏只需要 kind/count，不下发问题、命令或答案等敏感 payload。
  // optional 兼容旧 sessions-index frame / stored summary。
  pendingInteractionSummary: pendingInteractionSummarySchema.optional(),
  goalStatus: goalStateSchema.shape.status.optional(),
  // 列表要区分「这一轮真的失败了」和「投影失同步」：两者 phase 都是 error，
  // 但后者不是用户操作造成的失败，且能自愈。只带 code 不带 message——
  // 侧栏不需要失败细节，也不该把内部诊断文案下发到列表。
  // optional 兼容旧 sessions-index frame / 旧 CLI。
  lastErrorCode: z.string().optional(),
  // 列表据此给行首圆点加一圈描边：该会话最后一个 product turn 的**最后一次
  // assistant response** 默认展示一张有效计划卡，点进去直接落在卡上。不是「整轮
  // 出现过计划工具」——后续 text/reasoning/tool 响应一开始就要清除。与 phase 正交：
  // 空闲、失败、未读三种圆点都要加。事实源是 snapshot 的行窗口，由 shared
  // `hasPlanCardInLastAssistantResponse` 从最后一次响应的 assistantResponseId 派生；
  // 侧栏拿不到消息内容，UI 不得自行解析消息或按历史计划文件/Plan 模式推断。
  // optional 兼容旧 sessions-index frame / 旧 CLI。
  lastTurnHasPlanCard: z.boolean().optional(),
  // 完成已读版本：与正文 snapshot 同源，由 Host tasks-index 保存 lastSeenActivityAt
  // 统一裁决跨端迟到提醒；不用客户端接收时间或会随 epoch 重置的 seq。
  lastActivityAt: timestampSchema,
  // 侧栏时间线专用活动时间；只由确认接收的用户消息或用户可见整轮成功完成推进。
  // optional 兼容旧 frame / 旧 CLI，缺失时 UI 回退到 lastActivityAt。
  timelineActivityAt: timestampSchema.optional(),
  // ≤120 字符。
  lastAssistantPreview: z.string().optional(),
  createdAt: timestampSchema,
});
export type SessionSummary = z.infer<typeof sessionSummarySchema>;

export const sessionsIndexSnapshotSchema = z.object({
  protocolVersion: z.literal(1),
  workspaceId: z.string(),
  // host 级列表日志代际（与各 session 的 logEpoch 无关）。
  logEpoch: z.string(),
  // 无序；排序是客户端展示逻辑。
  sessions: z.array(sessionSummarySchema),
});
export type SessionsIndexSnapshot = z.infer<typeof sessionsIndexSnapshotSchema>;

export const sessionsIndexDeltaSchema = z.discriminatedUnion("op", [
  // conflation key = sessionId。
  z.object({ op: z.literal("session.upserted"), session: sessionSummarySchema }),
  z.object({ op: z.literal("session.removed"), sessionId: z.string() }),
]);
export type SessionsIndexDelta = z.infer<typeof sessionsIndexDeltaSchema>;

/** sessions-index topic key 构造（与 parseSessionsIndexTopic 对偶）。 */
export function sessionsIndexTopic(workspaceId: string): string {
  return `sessions-index/${workspaceId}`;
}

/** sessions-index topic key 解析（"sessions-index/<workspaceId>"）。 */
export function parseSessionsIndexTopic(topic: string): string | null {
  if (!topic.startsWith("sessions-index/")) return null;
  const workspaceId = topic.slice("sessions-index/".length);
  return workspaceId.length > 0 ? workspaceId : null;
}
