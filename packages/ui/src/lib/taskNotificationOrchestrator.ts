import type { TaskNotificationPayload } from "@zcode/shared";
import type {
  ConversationSnapshot,
  PendingInteraction,
  SessionPhase,
  SessionSummary,
  SessionsIndexDelta,
} from "@zcode/shared/zcode-protocol-v4";
import type { IntlInstance } from "@/i18n/index.js";

type FormatMessage = IntlInstance["formatMessage"];

function terminalStatusForPhase(
  phase: SessionPhase,
): Extract<TaskNotificationPayload["status"], "completed" | "failed"> | null {
  // completedInterrupted 只来自取消收口（用户主动 stop），保持静默：
  // 不产出完成通知、不播完成音。自然完成只看 completedSuccess。
  if (phase === "completedSuccess") {
    return "completed";
  }
  if (phase === "error") {
    return "failed";
  }
  return null;
}

function taskTitleBody(
  title: string,
  fallbackMessageId: string,
  formatMessage: FormatMessage,
): string {
  const trimmedTitle = title.trim();
  if (trimmedTitle) {
    return formatMessage({ id: "notification.taskWithTitle" }, { title: trimmedTitle });
  }
  return formatMessage({ id: fallbackMessageId });
}

function terminalPayloadForSession(
  session: SessionSummary,
  status: Extract<TaskNotificationPayload["status"], "completed" | "failed">,
  formatMessage: FormatMessage,
): TaskNotificationPayload {
  if (status === "completed") {
    return {
      taskId: session.sessionId,
      status,
      title: formatMessage({ id: "notification.completed" }),
      body: taskTitleBody(session.title, "notification.completedBody", formatMessage),
    };
  }

  return {
    taskId: session.sessionId,
    status,
    title: formatMessage({ id: "notification.error" }),
    body: taskTitleBody(session.title, "notification.error", formatMessage),
  };
}

// goal 自主循环的一轮迭代里，摘要会两次短暂落进 completedSuccess：迭代 turn 收口
// （goalStatus=active）与 verifier 判定"目标未完成"的校验轮收口（goalStatus=notSatisfied），
// 随后下一轮迭代把 phase 拉回 running。这些中间终态不代表任务完成，若按 phase 边沿
// 弹完成通知会变成"目标未完成，任务继续"却响完成音（见 docs/specs/task-notification-goal-iteration.md）。
const GOAL_STILL_ITERATING_STATUSES = new Set<NonNullable<SessionSummary["goalStatus"]>>([
  "active",
  "verifying",
  "notSatisfied",
]);

function isGoalStillIterating(goalStatus: SessionSummary["goalStatus"]): boolean {
  return goalStatus !== undefined && GOAL_STILL_ITERATING_STATUSES.has(goalStatus);
}

// 该帧是否已经向用户发出过"完成"通知：终态 completed 且 goalStatus 不在迭代中间态集合。
// 被静默的迭代中间帧（active/verifying/notSatisfied）视为未通知，这样 verifier 通过的
// (completedSuccess, verified) 帧——其 phase 与上一帧同为 completedSuccess——仍能补发
// 真完成通知。用户主动 stop 落到 completedInterrupted 直接静默，不参与完成去重。
function impliesCompletedNotification(session: SessionSummary): boolean {
  return !isGoalStillIterating(session.goalStatus);
}

// 上一帧 phase 已是 completedSuccess、本帧仍为 completedSuccess，仅 goal 从迭代态
// （active/verifying/notSatisfied）转入 paused：完成相位没有新的边沿，只是目标状态变化，
// 不补发完成通知。真正的取消由 Core 收口为 completedInterrupted，这里不推断停止意图。
// 上一帧 phase 为 running 时，本帧 running -> completedSuccess 是新的成功边沿；即使 goal
// 同时变为 paused（运行中切 plan/readonly 只暂停 goal、不打断本轮），也必须正常通知。
function goalPausedOnCompletedContinuation(
  previous: SessionSummary,
  session: SessionSummary,
): boolean {
  return (
    previous.phase === "completedSuccess" &&
    session.phase === "completedSuccess" &&
    isGoalStillIterating(previous.goalStatus) &&
    session.goalStatus === "paused"
  );
}

function notificationStatus(session: SessionSummary) {
  const status = terminalStatusForPhase(session.phase);
  if (status === "completed" && !impliesCompletedNotification(session)) return null;
  return status;
}

export function collectTerminalTaskNotificationPayloads(params: {
  previousBySessionId: ReadonlyMap<string, SessionSummary>;
  sessions: Iterable<SessionSummary>;
  deltas?: readonly SessionsIndexDelta[];
  formatMessage: FormatMessage;
}): TaskNotificationPayload[] {
  // 同一实时帧可能包含 completed → running → completed；只比较首尾会漏掉后一轮。
  // 帧内按更新顺序找出最后一个仍有效的边沿，不为随后被撤销或移除的中间态提醒。
  const pending = new Map<string, SessionSummary>();
  const consider = (previous: SessionSummary | undefined, session: SessionSummary) => {
    const status = notificationStatus(session);
    if (!previous || !status || goalPausedOnCompletedContinuation(previous, session)) {
      pending.delete(session.sessionId);
    } else if (notificationStatus(previous) !== status) {
      pending.set(session.sessionId, session);
    }
  };
  if (params.deltas) {
    const latest = new Map<string, SessionSummary | undefined>();
    for (const delta of params.deltas) {
      if (delta.op === "session.removed") {
        latest.set(delta.sessionId, undefined);
        pending.delete(delta.sessionId);
        continue;
      }
      const { session } = delta;
      const id = session.sessionId;
      consider(latest.has(id) ? latest.get(id) : params.previousBySessionId.get(id), session);
      latest.set(id, session);
    }
  } else {
    for (const session of params.sessions) {
      consider(params.previousBySessionId.get(session.sessionId), session);
    }
  }
  const payloads: TaskNotificationPayload[] = [];
  for (const session of pending.values()) {
    const status = notificationStatus(session);
    if (status) payloads.push(terminalPayloadForSession(session, status, params.formatMessage));
  }
  return payloads;
}

function pendingInteractionPayload(params: {
  snapshot: ConversationSnapshot;
  interaction: PendingInteraction;
  formatMessage: FormatMessage;
}): TaskNotificationPayload | null {
  const { snapshot, interaction, formatMessage } = params;
  const requestId = interaction.interactionId;
  const taskId = snapshot.sessionId;
  const taskTitle = snapshot.meta.title;

  // workspace Hook review 的唯一入口是 Settings；不得把它伪装成
  // permission/elicitation 系统通知。
  if (interaction.payload.kind === "workspaceHookReview") {
    return null;
  }

  if (interaction.payload.kind === "permission") {
    return {
      taskId,
      status: "permission_request",
      requestId,
      title: formatMessage({ id: "notification.permissionRequired" }),
      body:
        interaction.payload.summary.trim() ||
        taskTitleBody(taskTitle, "notification.permissionRequired", formatMessage),
    };
  }

  return {
    taskId,
    status: "elicitation_request",
    requestId,
    title: formatMessage({ id: "notification.inputRequired" }),
    body:
      interaction.payload.prompt.trim() ||
      taskTitleBody(taskTitle, "notification.inputRequired", formatMessage),
  };
}

export function collectPendingInteractionNotificationPayloads(params: {
  snapshot: ConversationSnapshot;
  seenRequestIds: ReadonlySet<string>;
  formatMessage: FormatMessage;
}): TaskNotificationPayload[] {
  return params.snapshot.pendingInteractions
    .filter((interaction) => !params.seenRequestIds.has(interaction.interactionId))
    .flatMap((interaction) => {
      const payload = pendingInteractionPayload({
        snapshot: params.snapshot,
        interaction,
        formatMessage: params.formatMessage,
      });
      return payload ? [payload] : [];
    });
}
