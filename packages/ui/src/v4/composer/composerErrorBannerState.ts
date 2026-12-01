/**
 * 输入区上方错误横幅的动作判定（docs/specs/composer-model-switch-continuity.md）。
 *
 * SessionPane 的 composerError 按「readiness 门禁 → 发送失败 → workspace 草稿
 * 目录水合失败 → 会话 lastError 投影」的优先级取第一个非空错误；横幅的动作必须
 * 跟当前展示的那一个错误走，不能把「重试」「继续」同时挂上去。
 */

type ComposerErrorBannerAction =
  | { kind: "none" }
  /** workspace 草稿目录水合失败：重新触发同一单飞水合；横幅用默认「重试」文案。 */
  | { kind: "retryDraftCatalogHydration" }
  /** 会话中断且可续跑：沿用既有「继续」动作。 */
  | { kind: "continueSuspendedTurn" };

interface ComposerErrorBannerInput {
  /** readiness 门禁错误（provider_not_ready 等），无重试动作。 */
  hasDraftModelReadinessError: boolean;
  /** 本次发送被拒的错误，无动作。 */
  hasSendSubmissionError: boolean;
  /** workspace store 的 draftError（调用方保证仅草稿态传入）。 */
  hasWorkspaceDraftError: boolean;
  /** 可续跑的失败轮 id（会话 lastError 投影，quota 接管时调用方已置空）。 */
  continuableFailedTurnId: string | null;
}

export function resolveComposerErrorBannerAction(
  input: ComposerErrorBannerInput,
): ComposerErrorBannerAction {
  if (input.hasDraftModelReadinessError || input.hasSendSubmissionError) {
    return { kind: "none" };
  }
  if (input.hasWorkspaceDraftError) {
    return { kind: "retryDraftCatalogHydration" };
  }
  if (input.continuableFailedTurnId) {
    return { kind: "continueSuspendedTurn" };
  }
  return { kind: "none" };
}
