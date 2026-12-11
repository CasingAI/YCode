// sessions-index topic 的 CLI 侧归约：把一个 workspace 名下各会话的
// ConversationSnapshot 派生为 SessionSummary，并维护 conflated 最新态 + 产出 upsert/remove delta。
// 纯归约、无 IO；publisher（sessions-index-publisher）负责 seq 记账与帧构造，
// 事件订阅与 flush 调度归 gateway（v4-gateway）。
import {
  deriveSessionWorkflowActivity,
  hasPlanCardInLastAssistantResponse,
  type ConversationSnapshot,
  type SessionSummary,
  type SessionsIndexDelta,
  type SessionsIndexSnapshot,
} from "@zcode/shared/zcode-protocol-v4";

/** 派生一条 summary 需要的、快照之外的会话级元信息（来自 session-store record / 事件时刻）。 */
export interface SessionSummaryDeriveExtra {
  workspaceId: string;
  createdAt: number;
  lastActivityAt: number;
  timelineActivityAt?: number;
  parentSessionId?: string;
}

const MAX_PREVIEW_CHARS = 120;

/** 从 ConversationSnapshot + 会话元信息派生 SessionSummary（纯函数，golden 可测）。 */
function deriveSessionSummary(
  snapshot: ConversationSnapshot,
  extra: SessionSummaryDeriveExtra,
): SessionSummary {
  // 最后一条 assistantText row 的文本作预览（≤120 字符）。
  let lastAssistantPreview: string | undefined;
  const rows = snapshot.rows.window;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (
      !lastAssistantPreview &&
      row &&
      row.kind === "assistantText" &&
      row.text.trim().length > 0
    ) {
      lastAssistantPreview = row.text.slice(0, MAX_PREVIEW_CHARS);
    }
    if (lastAssistantPreview) break;
  }
  const hasBackgroundWork = snapshot.backgroundWorks.some((work) => work.status === "running");
  // 字段名沿用 lastTurnHasPlanCard 以兼容既有帧，但语义已收窄为「最后一个 product turn
  // 的最后一次 assistant response 里有一张默认展示的有效计划卡」：与正文脱流共用
  // shared 纯判据，早期响应的计划卡、失败/空内容工具都不再触发描边。
  const lastTurnHasPlanCard = hasPlanCardInLastAssistantResponse(rows);
  // 侧栏工作流运行行的数据：
  // 同一 snapshot 的 workflowRuns + backgroundWorks 派生，侧栏不必订阅 run 进度。
  const workflowActivity = deriveSessionWorkflowActivity({
    workflowRuns: snapshot.workflowRuns,
    backgroundWorks: snapshot.backgroundWorks,
  });
  // workspaceHookReview 由 Hooks Settings 呈现，不降级成 permission/userInput 侧栏徽标。
  const answerableInteractions = snapshot.pendingInteractions.filter(
    (interaction) => interaction.kind === "permission" || interaction.kind === "userInput",
  );
  const pending = answerableInteractions[0];
  const permissionCount = snapshot.pendingInteractions.filter(
    (interaction) => interaction.kind === "permission",
  ).length;
  const userInputCount = snapshot.pendingInteractions.filter(
    (interaction) => interaction.kind === "userInput",
  ).length;
  // 兼容恢复迁移或归约测试构造的裁剪快照：不能因新增轻量 toolName 投影，
  // 在旧 pending interaction 暂缺 payload 时阻断整个任务列表。
  const pendingPayload = pending?.payload;
  const pendingToolName =
    pendingPayload && "toolName" in pendingPayload ? pendingPayload.toolName : undefined;
  const pendingInteraction =
    pending &&
    pendingPayload &&
    (pendingPayload.kind === "permission" || pendingPayload.kind === "userInput")
      ? {
          interactionId: pending.interactionId,
          kind: pendingPayload.kind,
          ...(pendingToolName ? { toolName: pendingToolName } : {}),
          ...(pending.autoResolution ? { autoResolution: pending.autoResolution } : {}),
        }
      : undefined;
  return {
    sessionId: snapshot.sessionId,
    workspaceId: extra.workspaceId,
    ...(extra.parentSessionId ? { parentSessionId: extra.parentSessionId } : {}),
    title: snapshot.meta.title,
    titleSource: snapshot.meta.titleSource,
    phase: snapshot.control.phase,
    // 忠实透传 control.sessionEnded（语义：成功轮收口后即 true，不代表已删除）。
    sessionEnded: snapshot.control.sessionEnded,
    hasBackgroundWork,
    ...(workflowActivity === undefined ? {} : { workflowActivity }),
    ...(pendingInteraction ? { pendingInteraction } : {}),
    ...(permissionCount > 0 || userInputCount > 0
      ? {
          pendingInteractionSummary: {
            permissionCount,
            userInputCount,
          },
        }
      : {}),
    ...(snapshot.goal ? { goalStatus: snapshot.goal.status } : {}),
    // 列表据此把「投影失同步」与「这一轮真失败」分开呈现：phase 都是 error，
    // 但前者可自愈、不是用户操作造成的。只透传 code，不下发 message。
    ...(snapshot.control.lastError?.code ? { lastErrorCode: snapshot.control.lastError.code } : {}),
    // 列表行据此给圆点加 1px 描边：点进这条会话直接落在计划卡上。
    ...(lastTurnHasPlanCard ? { lastTurnHasPlanCard: true } : {}),
    // 快照已携带活动版本时必须同源透传：列表摘要不能领先正文快照，
    // 否则客户端会拿一个尚未显示在正文里的水位确认已读。旧快照没有该字段时
    // 回退 record.updatedAt，保持既有行为。
    lastActivityAt: snapshot.lastActivityAt ?? extra.lastActivityAt,
    // 时间线时间只透传宿主已确认值；缺失时不带键，绝不用当前时钟或通用活动时间补值。
    ...(extra.timelineActivityAt !== undefined && extra.timelineActivityAt > 0
      ? { timelineActivityAt: extra.timelineActivityAt }
      : {}),
    ...(lastAssistantPreview ? { lastAssistantPreview } : {}),
    createdAt: extra.createdAt,
  };
}

/**
 * 两条 summary 是否等价（conflation：等价则不产 delta）。
 *
 * `ignoreLastActivityAt` 供网关做帧分类：活动事件（turn/tool）只推进
 * lastActivityAt 时摘要仍「内容等价」，这类帧走合并窗口而不是逐事件直发
 * （见 docs/specs/sessions-index-activity-flush-coalescing.md）。字段清单只有
 * 这一份，分类与 conflation 不得各自维护比较表。
 */
function summariesEqual(
  a: SessionSummary,
  b: SessionSummary,
  options?: { ignoreLastActivityAt?: boolean },
): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.workspaceId === b.workspaceId &&
    a.parentSessionId === b.parentSessionId &&
    a.title === b.title &&
    a.titleSource === b.titleSource &&
    a.phase === b.phase &&
    a.sessionEnded === b.sessionEnded &&
    a.hasBackgroundWork === b.hasBackgroundWork &&
    // phase 翻转 / 结算 / 在跑子代理数变化永不被 conflation 吃掉；反之只改 node 的事件在这里判等
    // （真实系统里它仍会因 lastActivityAt 推进而产帧——那是活动事实，语义不变）。
    JSON.stringify(a.workflowActivity ?? null) === JSON.stringify(b.workflowActivity ?? null) &&
    JSON.stringify(a.pendingInteraction ?? null) === JSON.stringify(b.pendingInteraction ?? null) &&
    a.pendingInteractionSummary?.permissionCount === b.pendingInteractionSummary?.permissionCount &&
    a.pendingInteractionSummary?.userInputCount === b.pendingInteractionSummary?.userInputCount &&
    a.goalStatus === b.goalStatus &&
    // 失同步标记的落地与清除都必须产帧，否则列表会一直停在旧的那个 error 上。
    a.lastErrorCode === b.lastErrorCode &&
    // plan 卡描边的落地与清除都必须产帧：plan_created 停轮时 phase 可能与上一轮同值，
    // 漏判等会让列表的描边永远停在旧值。
    a.lastTurnHasPlanCard === b.lastTurnHasPlanCard &&
    (options?.ignoreLastActivityAt === true || a.lastActivityAt === b.lastActivityAt) &&
    // timelineActivityAt 直接决定侧栏排序/分组/相对时间：它的变化既不能被
    // conflation 吞掉，也不能被 ignoreLastActivityAt 一并忽略；仅它变化时
    // 必须像可见变化一样产帧并立即发布（见合并窗口规格）。
    a.timelineActivityAt === b.timelineActivityAt &&
    a.lastAssistantPreview === b.lastAssistantPreview &&
    a.createdAt === b.createdAt
  );
}

/** upsertFromConversation 的产物：delta 及其帧分类（见 docs/specs/sessions-index-activity-flush-coalescing.md）。 */
export interface SessionsIndexUpsertResult {
  /** 空 = conflation 判等，无帧。 */
  deltas: SessionsIndexDelta[];
  /** true = 只有 lastActivityAt 变化；网关对这类帧走合并窗口，其余立即直发。 */
  activityOnly: boolean;
}

/**
 * 一个 workspace 的 sessions-index 归约态：Map<sessionId, SessionSummary> +
 * upsert/remove delta 生成（conflation key = sessionId）。
 */
export class SessionsIndexProjection {
  private readonly summaries = new Map<string, SessionSummary>();

  constructor(
    readonly workspaceId: string,
    readonly logEpoch: string,
  ) {}

  /** 用某会话的最新 snapshot 更新其 summary；返回 delta 与帧分类，无变化则 deltas 为空。 */
  upsertFromConversation(
    snapshot: ConversationSnapshot,
    extra: Omit<SessionSummaryDeriveExtra, "workspaceId">,
  ): SessionsIndexUpsertResult {
    const summary = deriveSessionSummary(snapshot, {
      workspaceId: this.workspaceId,
      ...extra,
    });
    const prev = this.summaries.get(summary.sessionId);
    // 降级防御（stored→live 切换窗口）：冷恢复的 live 投影在 hydration 补齐
    // meta 之前 title 为空、record 时间可能被 resume 重置——store 种子里的
    // 稳定字段不得被降级值覆盖（否则侧栏表现为"原会话消失、冒出新任务"）。
    if (prev) {
      // sessions-index 读侧要区分“存储/协议物理标题”和“用户显式重命名”。
      // 冷恢复 live 投影在 hydration 补齐前可能只有 default/generated 标题；旧 seed 若已是
      // custom，不得被这类自动标题降级，否则侧边栏会把用户手动标题闪回生成标题。
      if (prev.titleSource === "custom" && summary.titleSource !== "custom") {
        summary.title = prev.title;
        summary.titleSource = prev.titleSource;
      } else if (!summary.title && prev.title) {
        summary.title = prev.title;
        // 旧 store seed 的 titleSource 可缺省；冷投影的
        // default 只是暂态值。保住标题时也要保住“字段缺省”，否则
        // summariesEqual 会产生一帧无产品变化的 upsert。
        if (prev.titleSource === undefined) {
          delete summary.titleSource;
        } else {
          summary.titleSource = prev.titleSource;
        }
      }
      if (prev.createdAt > 0 && summary.createdAt > prev.createdAt) {
        summary.createdAt = prev.createdAt;
      }
      // 时间线时间只增不减：冷恢复窗口里缺失或更小的降级值不得覆盖种子/上一帧的
      // 已确认值，否则刚确认接收或刚完成整轮的会话会立刻被压回旧位置。
      if (prev.timelineActivityAt !== undefined && prev.timelineActivityAt > 0) {
        if (
          summary.timelineActivityAt === undefined ||
          summary.timelineActivityAt < prev.timelineActivityAt
        ) {
          summary.timelineActivityAt = prev.timelineActivityAt;
        }
      }
      if (!summary.lastAssistantPreview && prev.lastAssistantPreview) {
        summary.lastAssistantPreview = prev.lastAssistantPreview;
      }
      // 冷恢复的 live 投影在 hydration 完成前 phase 是初始 draft。
      // 会话一旦有过真实内容就不可能退回 draft；若用它覆盖非 draft 基线，
      // 打开一个历史任务就会广播一帧「completedSuccess→draft」纯降级 delta，
      // UI 列表行状态被清空、对应 workspace 列表整体重查（表现为"点开任务列表重新加载"）。
      // phase/sessionEnded/goalStatus 同窗口同源，一并保基线。
      if (summary.phase === "draft" && prev.phase !== "draft") {
        summary.phase = prev.phase;
        summary.sessionEnded = prev.sessionEnded;
        if (summary.goalStatus === undefined && prev.goalStatus !== undefined) {
          summary.goalStatus = prev.goalStatus;
        }
      }
    }
    if (prev && summariesEqual(prev, summary)) {
      return { deltas: [], activityOnly: false };
    }
    // 帧分类必须与 conflation 用同一份字段表：仅 lastActivityAt 推进 → activity-only。
    const activityOnly =
      prev !== undefined && summariesEqual(prev, summary, { ignoreLastActivityAt: true });
    this.summaries.set(summary.sessionId, summary);
    return { deltas: [{ op: "session.upserted", session: summary }], activityOnly };
  }

  /** 直接放入一条 summary（冷启动/无 live projection 的 store 会话）。 */
  seed(summary: SessionSummary): void {
    this.summaries.set(summary.sessionId, summary);
  }

  /**
   * 兼容迁移后的 store 重读只补齐缺失摘要；已有 live/seed 状态不能被冷存储默认态覆盖。
   * 返回 delta 供 publisher 推进 seq，并通知已经在线的列表订阅者。
   */
  insertSeedIfMissing(summary: SessionSummary): SessionsIndexDelta[] {
    if (this.summaries.has(summary.sessionId)) return [];
    this.summaries.set(summary.sessionId, summary);
    return [{ op: "session.upserted", session: summary }];
  }

  /** 移除某会话；命中则返回 remove delta。 */
  remove(sessionId: string): SessionsIndexDelta[] {
    if (!this.summaries.has(sessionId)) return [];
    this.summaries.delete(sessionId);
    return [{ op: "session.removed", sessionId }];
  }

  has(sessionId: string): boolean {
    return this.summaries.has(sessionId);
  }

  /** 当前全量快照（sessions 无序，排序是客户端逻辑）。 */
  getSnapshot(): SessionsIndexSnapshot {
    return {
      protocolVersion: 1,
      workspaceId: this.workspaceId,
      logEpoch: this.logEpoch,
      sessions: [...this.summaries.values()],
    };
  }
}
