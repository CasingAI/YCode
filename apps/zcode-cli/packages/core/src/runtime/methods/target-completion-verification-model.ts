import {
  formatGoalCompletionVerificationPrompt,
  runWithModelInvocationContext,
  traceContextToLogContext,
} from "../deps.js";
import type { Model, SessionEvent, SessionGoal, TraceContext } from "../deps.js";
import { buildRuntimeProviderRequestMessages, throwIfTurnAborted } from "../helpers/index.js";
import { projectMessagesForModelMediaPolicy } from "../helpers/media-budget.js";
import { isRuntimeAttachmentEntry, type RuntimeMessageEntry } from "../../agent/message-history.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { formatGoalBackgroundTaskEvidence } from "./goal-background-task-evidence.js";
import { createRefreshRuntimeHeadersBeforeModelAttempt } from "./model-runtime-headers.js";
import { resolveModelRequestSessionTypeFromTaskType } from "./model-request-session-type.js";
import { isStartPlanBusyStreamRecoveryFailure } from "./streaming-recovery.js";

const TARGET_VERIFIER_START_PLAN_BUSY_RETRY_DELAYS_MS = [1_000, 2_000] as const;
const START_PLAN_TARGET_VERIFIER_RETRY_PROVIDER_IDS = new Set([
  "account:bigmodel-start-plan",
  "account:zai-start-plan",
]);

export function buildTargetCompletionVerificationMessages(
  runtime: AgentRuntimeInternal,
  target: SessionGoal,
  model: Model,
) {
  const history = runtime.messageHistory.borrowReadOnlyRuntimeEntries();
  const taskEvidence = formatGoalBackgroundTaskEvidence(
    runtime.runtimeTaskRegistry,
    runtime.branchGeneration,
  );
  const providerMessages = buildRuntimeProviderRequestMessages(runtime, {
    entries: [
      ...withoutTrailingPendingAssistantToolCallEntries(history),
      {
        message: {
          role: "user" as const,
          content: formatGoalCompletionVerificationPrompt(target, taskEvidence),
        },
      },
    ],
    applyCacheControl: true,
    model,
  }).messages;
  // 校验直接消费完整历史，也必须按目标模型的能力和预算裁剪聚合媒体。
  return projectMessagesForModelMediaPolicy(providerMessages, model.properties.inputFormat).messages;
}

function withoutTrailingPendingAssistantToolCallEntries(
  entries: readonly RuntimeMessageEntry[],
): readonly RuntimeMessageEntry[] {
  const last = entries.at(-1);
  if (
    !last ||
    isRuntimeAttachmentEntry(last) ||
    last.message.role !== "assistant" ||
    !last.message.toolCalls?.length
  ) {
    return entries;
  }
  return entries.slice(0, -1);
}

export async function generateTargetCompletionVerificationText(
  this: AgentRuntimeInternal,
  input: {
    abortSignal?: AbortSignal;
    events: SessionEvent[];
    messages: ReturnType<typeof buildRuntimeProviderRequestMessages>["messages"];
    model: Model;
    traceContext: TraceContext;
  },
) {
  const maxAttempts = TARGET_VERIFIER_START_PLAN_BUSY_RETRY_DELAYS_MS.length + 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const invocationContext = {
        metadata: traceContextToLogContext(input.traceContext),
        modelRequestSessionType: resolveModelRequestSessionTypeFromTaskType(this.config.taskType),
        modelCall: {
          operation: "goal_completion_verification" as const,
        },
        statusSink: this.createModelStatusSink(input.traceContext, input.events),
        traceContext: input.traceContext,
        refreshRuntimeHeadersBeforeAttempt: createRefreshRuntimeHeadersBeforeModelAttempt(this, {
          abortSignal: input.abortSignal,
          model: input.model,
          traceContext: input.traceContext,
        }),
      };
      return await runWithModelInvocationContext(invocationContext, () =>
        input.model.generateText({
          abortSignal: input.abortSignal,
          messages: input.messages,
          // Verifier 继承已绑定的思考配置，不能套用低成本辅助调用的降档和封顶策略。
          options: { maxOutputTokens: input.model.optionSpecs.maxOutputTokens.max },
          tools: [],
        }),
      );
    } catch (error) {
      const retryDelayMs = TARGET_VERIFIER_START_PLAN_BUSY_RETRY_DELAYS_MS[attempt - 1];
      if (
        input.abortSignal?.aborted ||
        retryDelayMs === undefined ||
        !isTargetVerifierStartPlanBusyFailure(error, input.model.providerId)
      ) {
        throw error;
      }

      // 上一轮刚结束时 Start Plan 可能尚未释放准入位；短暂重试可避免误报校验失败。
      this.logger?.warn("Goal completion verification retrying after Start Plan busy", {
        ...traceContextToLogContext(input.traceContext),
        attempt,
        event: "target.completion_verification.retry_start_plan_busy",
        maxAttempts,
        module: "core.runtime",
        retryDelayMs,
        status: "waiting",
      });
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      throwIfTurnAborted(input.abortSignal);
    }
  }

  throw new Error("Goal completion verification retry loop exhausted unexpectedly.");
}

function isTargetVerifierStartPlanBusyFailure(error: unknown, providerId: string): boolean {
  return (
    START_PLAN_TARGET_VERIFIER_RETRY_PROVIDER_IDS.has(providerId) &&
    isStartPlanBusyStreamRecoveryFailure(error)
  );
}
