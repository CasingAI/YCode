import { restorePermissionGrantMarker } from "../helpers/permission-grant-resume.js";
import { normalizeLegacyExecutionState, type ExecutionState } from "@zcode/shared";
import { SESSION_ENTRY_EXECUTION_STATE, SESSION_ENTRY_SESSION_LANGUAGE } from "@zcode/contracts";
import { parseSessionLanguageEntry } from "../session-language.js";
import { restoreUnattendedExecutionLockFromStore } from "../unattended-execution-lock.js";
import {
  CoreErrorType,
  HookEventName,
  SessionEventType,
  createCoreError,
  traceContextToLogContext,
  formatGoalStateForModel,
  hydrateReadFileStateMessages,
  hydrateSessionHistoryMessages,
  invalidateRuntimeTokenUsage,
  isCompactPreservableSessionMessage,
  MessageHistoryImpl,
  selectActiveConversationBranch,
} from "../deps.js";
import type {
  ActiveConversationBranchOptions,
  CompactionPart,
  EnvInfo,
  MessageId,
  MessageWithParts,
  SessionEvent,
  SessionGoal,
  SessionInfo,
  SessionSnapshotDerivedFacts,
  SessionTitleSource,
  TodoItem,
  TraceContext,
  TurnId,
  TurnState,
  ToolSchedule,
} from "../deps.js";
import type { RecoveredUserInput, ResumeSessionOptions, ResumeSessionResult } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  announceSessionShellEnvironmentNoticeAfterResume,
  getSessionShellSelection,
  restoreSessionShellEnvironmentSelectionForResume,
} from "./session-shell-environment.js";
import { repairPersistedRemoteSessionPaths } from "../helpers/persisted-remote-session-path-repair.js";
import {
  restoreWorkspaceCheckpointEntries,
  restoreWorkspaceFileRewindEntries,
} from "./workspace-checkpoint-persistence.js";

const RESUME_PAGE_SIZE = 32;

/**
 * 冷恢复的执行状态优先级：显式 modeOverride（重新入场）> 会话 execution-state entry >
 * 权威 mode 事件 / session permission。entry 与事件都只做 additive 读取：
 * Plan 内缺目标按 yolo，非 Plan 丢目标，不从 previousMode 恢复任何历史档。
 */
export function resolveRestoredExecutionState(input: {
  savedExecutionData?: unknown;
  modeOverride?: string;
  restoredMode?: string;
  restoredPlanExecuteMode?: unknown;
}): ExecutionState | undefined {
  if (input.modeOverride !== undefined) {
    return normalizeLegacyExecutionState({ mode: input.modeOverride });
  }
  if (input.savedExecutionData !== undefined) {
    return normalizeLegacyExecutionState(input.savedExecutionData);
  }
  const mode = input.restoredMode;
  if (mode === undefined) return undefined;
  return normalizeLegacyExecutionState({
    planExecuteMode: input.restoredPlanExecuteMode,
    mode,
  });
}

export function toScheduleState(
  this: AgentRuntimeInternal,
  schedule: ToolSchedule,
): TurnState["scheduledTools"] {
  return {
    items: schedule.items.map((item) => ({
      toolCallId: item.toolCallId,
      dependencies: item.dependencies,
      canRunParallel: item.canRunParallel,
    })),
    parallelGroups: schedule.parallelGroups,
    executionOrder: schedule.executionOrder,
  };
}

export async function resumeFromStore(
  this: AgentRuntimeInternal,
  options?: ResumeSessionOptions,
): Promise<ResumeSessionResult> {
  if (!this.sessionStore) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "Cannot resume session without a session store",
      { recoverable: false },
    );
  }

  const traceContext = options?.traceContext ?? this.rootTraceContext;
  const persistedSession = await this.sessionStore.getSession(this.sessionId);
  if (!persistedSession || persistedSession.time.archived !== undefined) {
    throw createCoreError(CoreErrorType.SessionNotFound, `Session not found: ${this.sessionId}`, {
      context: { sessionId: this.sessionId },
      recoverable: true,
    });
  }
  const session = await repairPersistedRemoteSessionPaths(this.sessionStore, persistedSession, {
    onPersistenceFailure: (error) => {
      this.logger?.warn("Session path repair persistence failed; using in-memory repair", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session.path_repair.persist_failed",
        module: "core.runtime",
        sessionId: this.sessionId,
      });
    },
  });

  // 冷恢复按活动分支 id 集分块窄读（docs/specs/cold-resume-material-dedup.md）：
  // 先以 orderedMessageIds 定全序、在 core 内按 session.revert 字段合成活动分支
  // id 集，再定位最后一个有效 compact boundary，从 boundary 起用 messagesPage
  // 按序分块读入模型上下文（preserved segment 保留段为唯一例外回读段），不得
  // 先整包解码全部历史再在内存裁剪。缺窄查能力 fail-closed，禁止回落整包读。
  const store = this.sessionStore;
  if (
    !store.orderedMessageIds ||
    !store.messagesPage ||
    !store.compactionParts ||
    !store.sessionSnapshotDerivedFacts
  ) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "Cannot resume session: store does not implement bounded resume reads (orderedMessageIds/messagesPage/compactionParts/sessionSnapshotDerivedFacts); refusing unbounded messages() read",
      { recoverable: false },
    );
  }
  // 守卫之后把四项窄查能力捕获为非空的绑定方法：闭包内直接调用 store.messagesPage
  // 会被 TS 判为可能未定义（属性窄化不跨函数边界）；且测试夹具的 port 是以 store
  // 为 this 的代理/类（如 InMemoryPinningSessionStore 的 Proxy），解构裸调用会丢失
  // this，故一次性 bind 到 store 本体。
  const messagesPage = store.messagesPage.bind(store);
  const orderedMessageIds = store.orderedMessageIds.bind(store);
  const compactionPartsRead = store.compactionParts.bind(store);
  const rewindTargetMessageId = session.revert?.targetMessageID;
  const rewindCreatedMessageId = session.revert?.createdMessageID;
  const rewindKeptMessageIds = session.revert?.keptMessageIDs;
  const branchCutAfterMessageId = session.revert?.branchCutAfterMessageID;
  this.branchGeneration = session.revert?.branchGeneration ?? 0;
  this.runtimeTaskRegistry.setActiveBranchGeneration?.(this.branchGeneration);
  const branchOptions: ActiveConversationBranchOptions = {
    branchCutAfterMessageId,
    rewindCreatedMessageId,
    rewindKeptMessageIds,
    rewindTargetMessageId,
  };
  const orderedIds = (await orderedMessageIds({ sessionID: this.sessionId })) as MessageId[];
  if (orderedIds.length === 0) {
    this.logger?.warn("Session resume loaded zero persisted messages", {
      ...traceContextToLogContext(traceContext),
      directory: session.directory,
      event: "session.resume.persisted_messages_zero",
      module: "core.runtime",
      rewindCreatedMessageId,
      rewindKeptMessageCount: rewindKeptMessageIds?.length ?? 0,
      rewindTargetMessageId,
      sessionId: this.sessionId,
    });
  }
  // 活动分支 id 集：与 activeSessionMessages 的 selectActiveConversationBranch
  // 同口径在 id 上合成（单次 session.revert，与 bootstrap 事件序多次合成区分）。
  const branchIds = selectActiveConversationBranch(
    orderedIds.map((id) => ({ info: { id } })),
    branchOptions,
  ).map((entry) => entry.info.id);
  // compaction part 子集窄读定位最后一个有效 boundary：与 isActiveCompactionBoundaryPart
  // 同口径（compactBoundary 存在，或无 timelineStatus）。在分支 id 集内按序取最后者。
  const compactionParts = await compactionPartsRead({ sessionID: this.sessionId });
  const branchIdSet = new Set<string>(branchIds);
  let lastBoundaryPart: CompactionPart | undefined;
  for (const part of compactionParts) {
    if (!branchIdSet.has(part.messageID)) continue;
    if (part.compactBoundary || !part.timelineStatus) {
      lastBoundaryPart = part;
    }
  }
  const boundaryMessageId = lastBoundaryPart?.messageID as MessageId | undefined;
  // legacy 无 branchCut 时 activeSessionMessages 先以 compact-first 裁剪再走分支
  // 合成，且 kept 与 compact 后前缀无交集时直接返回 compact 结果；id 集口径须
  // 复刻该判定：存在有效 boundary 且 rewindKeptMessageIds 全部落在 boundary 之前时，
  // 活动集 = boundary 起尾部（kept 前缀不复活）。有 branchCut 时先 branch 合成再找
  // boundary，同口径复刻。
  const boundaryIndexInBranch = boundaryMessageId
    ? branchIds.indexOf(boundaryMessageId)
    : -1;
  let providerIds: MessageId[];
  if (!branchCutAfterMessageId) {
    if (
      boundaryMessageId &&
      boundaryIndexInBranch >= 0 &&
      rewindKeptMessageIds &&
      !rewindKeptMessageIds.some((id) => branchIds.slice(boundaryIndexInBranch).includes(id))
    ) {
      providerIds = branchIds.slice(boundaryIndexInBranch);
    } else if (boundaryMessageId && boundaryIndexInBranch >= 0) {
      providerIds = branchIds.slice(boundaryIndexInBranch);
      // compact 后 selectActiveConversationBranch 仍可能按 kept/created 拼接：
      // kept 中 boundary 之前且被选中的 id 已由 branchIds 表达；此处只需在
      // compactActiveSessionMessages 的 slice 基础上复刻分支合成的 id 序。
      providerIds = selectActiveConversationBranch(
        branchIds.slice(boundaryIndexInBranch).map((id) => ({ info: { id } })),
        { rewindCreatedMessageId, rewindKeptMessageIds, rewindTargetMessageId },
      ).map((entry) => entry.info.id);
    } else {
      providerIds = branchIds;
    }
  } else {
    providerIds =
      boundaryIndexInBranch >= 0 ? branchIds.slice(boundaryIndexInBranch) : branchIds;
  }
  const persistedMessageCount = orderedIds.length;
  const shellRestore = await restoreSessionShellEnvironmentSelectionForResume(this, {
    currentSelection: getSessionShellSelection(this),
    traceContext,
  });

  this.workingDirectory = session.directory;
  this.config.taskType = session.taskType;
  if (this.config.memory) {
    // Memory root 必须使用会话落盘时的 workspace identity，不能沿用进程启动 workspace。
    this.config.memory.workspaceIdentity = session.workspaceID
      ? String(session.workspaceID)
      : undefined;
  }
  this.messageHistory = new MessageHistoryImpl();
  this.contextBuilder = null;
  this.contextInitialized = false;
  this.lastEmittedLocalDate = undefined;
  // 补投必须在水合之前：先升格孤儿输入，随后的轮次计数、latest 锚点与投影首帧
  // 才自然包含补投消息。列表为空时完全不动转录。升格只补新消息 id：升格后按
  // orderedMessageIds 重定全序并重算活动 id 集（新消息按 createdAt 落历史位置）。
  const promotion = await promoteRecoveredUserInputsBeforeHydration.call(this, {
    recoveredUserInputs: options?.recoveredUserInputs,
    traceContext,
  });
  const recoveredUserInputCount = promotion.recoveredCount;
  const computeProviderIds = (
    currentOrderedIds: MessageId[],
    currentBranchIds: MessageId[],
  ): { provider: MessageId[]; boundary: CompactionPart | undefined } => {
    const currentBranchSet = new Set<string>(currentBranchIds);
    let currentBoundary: CompactionPart | undefined;
    for (const part of compactionParts) {
      if (!currentBranchSet.has(part.messageID)) continue;
      if (part.compactBoundary || !part.timelineStatus) {
        currentBoundary = part;
      }
    }
    void currentOrderedIds;
    const currentBoundaryIndex = currentBoundary
      ? currentBranchIds.indexOf(currentBoundary.messageID as MessageId)
      : -1;
    if (!branchCutAfterMessageId) {
      if (
        currentBoundary &&
        currentBoundaryIndex >= 0 &&
        rewindKeptMessageIds &&
        !rewindKeptMessageIds.some((id) =>
          currentBranchIds.slice(currentBoundaryIndex).includes(id),
        )
      ) {
        return {
          provider: currentBranchIds.slice(currentBoundaryIndex),
          boundary: currentBoundary,
        };
      }
      if (currentBoundary && currentBoundaryIndex >= 0) {
        return {
          provider: selectActiveConversationBranch(
            currentBranchIds.slice(currentBoundaryIndex).map((id) => ({ info: { id } })),
            { rewindCreatedMessageId, rewindKeptMessageIds, rewindTargetMessageId },
          ).map((entry) => entry.info.id),
          boundary: currentBoundary,
        };
      }
      return { provider: currentBranchIds, boundary: currentBoundary };
    }
    return {
      provider:
        currentBoundaryIndex >= 0
          ? currentBranchIds.slice(currentBoundaryIndex)
          : currentBranchIds,
      boundary: currentBoundary,
    };
  };
  let activeIds = providerIds;
  let boundaryPart = lastBoundaryPart;
  let branchIdsForPreserved = branchIds;
  let orderedIdsForEnv = orderedIds;
  if (promotion.newMessageIds.length > 0) {
    orderedIdsForEnv = (await orderedMessageIds({
      sessionID: this.sessionId,
    })) as MessageId[];
    branchIdsForPreserved = selectActiveConversationBranch(
      orderedIdsForEnv.map((id) => ({ info: { id } })),
      branchOptions,
    ).map((entry) => entry.info.id);
    const refreshed = computeProviderIds(orderedIdsForEnv, branchIdsForPreserved);
    activeIds = refreshed.provider;
    boundaryPart = refreshed.boundary;
  }
  // 中断 compact timeline 修复在水合分块读之前执行：修复写回后分块读即落库新行，
  // 无需点读刷新（旧整包形态依赖共享引用就地改写，新形态顺序保证水合同口径）。
  const recoveredCompactTimelineCount = await this.recoverInterruptedCompactTimelines(
    compactionParts,
    traceContext,
  );
  // 分块读入：preserved segment 保留段为唯一例外回读段，按 payload head/tail 顺序位
  // 在分支内取全序 id 并点读该段，克隆语义与 compactActiveSessionMessages 一致
  // （assistant 清零运行时 tokens）。其余消息自最后一个有效 boundary 起用
  // messagesPage 按序分块逐页喂入；无有效压缩时读活动分支全集（只约束解码峰值）。
  const pageSize = RESUME_PAGE_SIZE;
  let persistedEnvInfo: EnvInfo | undefined;
  let turnNumber = 0;
  let latestAssistant: MessageWithParts | undefined;
  let latestTimeline: MessageWithParts | undefined;
  const readFileStateHydration: Awaited<ReturnType<typeof hydrateReadFileStateMessages>> = {
    restoredCount: 0,
    skippedRangeReadCount: 0,
    skippedUnreadableEditCount: 0,
  };
  const sumReadFileState = (part: typeof readFileStateHydration) => {
    readFileStateHydration.restoredCount += part.restoredCount;
    readFileStateHydration.skippedRangeReadCount += part.skippedRangeReadCount;
    readFileStateHydration.skippedUnreadableEditCount += part.skippedUnreadableEditCount;
  };
  let hydration: Awaited<ReturnType<typeof hydrateSessionHistoryMessages>> = {
    appliedMessageCount: 0,
    interruptedToolCount: 0,
    messageCount: 0,
    partCount: 0,
  };
  const accrueHydration = (part: typeof hydration) => {
    hydration = {
      appliedMessageCount: hydration.appliedMessageCount + part.appliedMessageCount,
      interruptedToolCount: hydration.interruptedToolCount + part.interruptedToolCount,
      messageCount: hydration.messageCount + part.messageCount,
      partCount: hydration.partCount + part.partCount,
    };
  };
  // 同一恢复代次只解码一遍（docs/specs/cold-resume-material-dedup.md）：readFileState
  // 旧口径为 timeline 活动集（不含保留段）且必须在 ensureContextInitialized 之前完成，
  // provider 历史水合必须在初始化之后——顺序 constraint 只约束「何时喂入」，不要求
  // 重复解码：同一页正序解码后同时喂读文件状态（仅 main 部分）、provider 顺序归约
  // （turnNumber/latest 锚点）与历史水合的页序登记；初始化后按登记顺序回放水合。
  // 历史水合的逐条处理除计数器外无跨消息状态，按页回放与整包喂入结果逐条等价；
  // 页序登记只保留页数组引用，初始化完成后立即释放，不形成第二份对象图。
  const preservedSegment = boundaryPart?.compactBoundary?.preservedSegment;
  let preservedIds: MessageId[] = [];
  if (preservedSegment && boundaryPart) {
    const headIndex = branchIdsForPreserved.indexOf(preservedSegment.headMessageId);
    const tailIndex = branchIdsForPreserved.indexOf(preservedSegment.tailMessageId);
    if (headIndex >= 0 && tailIndex >= headIndex) {
      const boundaryIdx = branchIdsForPreserved.indexOf(boundaryPart.messageID as MessageId);
      if (boundaryIdx < 0 || tailIndex < boundaryIdx) {
        preservedIds = branchIdsForPreserved.slice(headIndex, tailIndex + 1);
      }
    }
  }
  const preservedIdSet = new Set<string>(preservedIds);
  const mainIds = activeIds.filter((id) => !preservedIdSet.has(id));
  // 保留段在 provider 顺序中的插入位置：anchor 之后（缺 anchor 时 index 1），
  // 与 compactActiveSessionMessages 同口径。anchor 缺席时仍按 index 1 插入。
  const anchorId = preservedSegment?.anchorMessageId;
  const anchorIndexInMain = anchorId ? mainIds.indexOf(anchorId) : -1;
  const insertAfterIndex = anchorIndexInMain >= 0 ? anchorIndexInMain : 0;
  // provider 全序（已解码材料口径）：headIds（含 anchor）→ 保留段（克隆过滤后）
  // → tailIds。本轮只按此序登记页序与归约计数器，真正的水合在初始化后回放。
  const hydrationPages: MessageWithParts[][] = [];
  const decodedActiveBranch: MessageWithParts[] = [];
  let preservedClonedPage: MessageWithParts[] | undefined;
  // preserved 原始页（克隆清零 tokens 之前）：cache 聚合与 usage 尾候选按持久原始
  // tokens 计（与仓储 sessionSnapshotDerivedFacts 成员口径一致），内存计算时用本页
  // 补回 preserved 段的原始 tokens，克隆数组只作 provider 投影材料。
  let preservedRawPage: MessageWithParts[] | undefined;
  const accrueProviderMessage = (message: MessageWithParts) => {
    if (!persistedEnvInfo && message.info.role === "user") {
      const envInfo = message.info.contextSnapshot?.envInfo;
      if (envInfo) persistedEnvInfo = envInfo;
    }
    if (message.info.role === "user" && !message.info.summary) {
      turnNumber += 1;
    }
    if (message.info.role === "assistant") {
      latestAssistant = message;
    }
    if (message.info.role === "user" || message.info.role === "assistant") {
      latestTimeline = message;
    }
  };
  // 主段正序一遍解码：同一页同时满足读文件状态（timeline 口径，不含保留段）、
  // provider 归约与首帧投影材料；保留段单独读后按插入点合入 provider 全集。
  this.readFileState.clear();
  {
    let preservedHydrated = false;
    const feedPreservedPage = () => {
      if (!preservedSegment || preservedIds.length === 0 || preservedHydrated) return;
      preservedHydrated = true;
      if (preservedClonedPage && preservedClonedPage.length > 0) {
        hydrationPages.push(preservedClonedPage);
        decodedActiveBranch.push(...preservedClonedPage);
      }
    };
    for (let offset = 0; offset < mainIds.length; offset += pageSize) {
      const slice = mainIds.slice(offset, offset + pageSize);
      const page = await messagesPage({
        sessionID: this.sessionId,
        messageIds: slice,
        limit: slice.length,
      });
      if (page.length === 0) break;
      sumReadFileState(
        await hydrateReadFileStateMessages({
          messages: page,
          readFileState: this.readFileState,
        }),
      );
      if (!persistedEnvInfo) {
        persistedEnvInfo = extractPersistedEnvInfo(page);
      }
      for (const message of page) {
        accrueProviderMessage(message);
      }
      hydrationPages.push(page);
      decodedActiveBranch.push(...page);
      // provider 全序在 anchor 之后插入保留段：anchor 落在本页后立即登记保留段页，
      // 使后续回放顺序与 compactActiveSessionMessages 一致。
      if (
        !preservedHydrated &&
        insertAfterIndex >= offset &&
        insertAfterIndex < offset + page.length &&
        preservedIds.length > 0
      ) {
        const preservedPage = await messagesPage({
          sessionID: this.sessionId,
          messageIds: preservedIds,
          limit: preservedIds.length,
        });
        preservedRawPage = preservedPage;
        preservedClonedPage = preservedPage
          .filter(isCompactPreservableSessionMessage)
          .map((message) =>
            message.info.role === "assistant"
              ? {
                  ...message,
                  info: {
                    ...message.info,
                    tokens: invalidateRuntimeTokenUsage(message.info.tokens),
                  },
                }
              : message,
          );
        for (const message of preservedClonedPage) {
          if (message.info.role === "user" && !message.info.summary) {
            turnNumber += 1;
          }
        }
        feedPreservedPage();
      }
      if (page.length < slice.length) break;
    }
    // anchor 不在主段（缺席）时保留段按 index 1 插入：解码后补登记在主段页序中，
    // 位置与旧口径一致（主段第一页之后）。主段为空时保留段页序即全部 provider 材料。
    if (preservedIds.length > 0 && !preservedHydrated) {
      const preservedPage = await messagesPage({
        sessionID: this.sessionId,
        messageIds: preservedIds,
        limit: preservedIds.length,
      });
      preservedRawPage = preservedPage;
      preservedClonedPage = preservedPage
        .filter(isCompactPreservableSessionMessage)
        .map((message) =>
          message.info.role === "assistant"
            ? {
                ...message,
                info: {
                  ...message.info,
                  tokens: invalidateRuntimeTokenUsage(message.info.tokens),
                },
              }
            : message,
        );
      for (const message of preservedClonedPage) {
        if (message.info.role === "user" && !message.info.summary) {
          turnNumber += 1;
        }
      }
      if (hydrationPages.length > 0) {
        hydrationPages.splice(1, 0, preservedClonedPage);
        decodedActiveBranch.splice(
          Math.min(pageSize, decodedActiveBranch.length),
          0,
          ...preservedClonedPage,
        );
      } else {
        hydrationPages.push(preservedClonedPage);
        decodedActiveBranch.push(...preservedClonedPage);
      }
      preservedHydrated = true;
    }
    if (mainIds.length === 0 && !persistedEnvInfo) {
      for (
        let offset = 0;
        offset < orderedIdsForEnv.length && !persistedEnvInfo;
        offset += pageSize
      ) {
        const slice = orderedIdsForEnv.slice(offset, offset + pageSize);
        const page = await messagesPage({
          sessionID: this.sessionId,
          messageIds: slice,
          limit: slice.length,
        });
        persistedEnvInfo = extractPersistedEnvInfo(page);
      }
    }
  }
  // 同代次后续消费者（订阅首帧投影、子代理种子）复用本轮已解码活动分支，
  // 不得再启动第二遍整包解码；回调抛错隔离，恢复本身不因此中断。
  if (options?.onDecodedActiveBranch) {
    try {
      options.onDecodedActiveBranch(decodedActiveBranch);
    } catch (error) {
      this.logger?.warn("Cold resume decoded-branch callback failed; continuing resume", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session.resume.decoded_branch_callback_failed",
        module: "core.runtime",
        sessionId: this.sessionId,
      });
    }
  }
  if (persistedEnvInfo) {
    this.config.envInfo = persistedEnvInfo;
  }
  await this.ensureContextInitialized(traceContext);
  // 初始化完成后再按 provider 页序回放历史水合；回放结束立即释放页序登记
  // 与已解码活动分支引用（同代次消费者已各自登记自身需要的归约结果）。
  for (const page of hydrationPages) {
    accrueHydration(
      await hydrateSessionHistoryMessages({
        artifactStore: this.artifactStore,
        history: this.messageHistory,
        messages: page,
      }),
    );
  }
  hydrationPages.length = 0;
  // decodedActiveBranch 已经回调移交同代次消费者所有权：此处只丢弃本地引用，
  // 不得回写清空已交付数组，否则订阅首帧投影会拿到被清零的空材料。
  announceSessionShellEnvironmentNoticeAfterResume(this, {
    persistedEnvInfo,
    restore: shellRestore,
  });
  const activeMessageCount = hydration.messageCount;
  this.latestConversationMessageId = latestTimeline?.info.id;
  this.latestAssistantMessageId = latestAssistant?.info.id;
  this.latestAssistantTurnId = latestAssistant?.info.anchor?.turnId as TurnId | undefined;
  this.lastAssistantCompletedAtMs =
    latestAssistant && "completed" in latestAssistant.info.time
      ? latestAssistant.info.time.completed
      : undefined;
  this.turnNumber = turnNumber;

  await restoreWorkspaceCheckpointEntries(this, traceContext);
  await restoreWorkspaceFileRewindEntries(this, traceContext);
  // 模式恢复窄查（清单 E2）：只需 SessionCreated/SessionModeChanged 两类事件
  // 归约 mode；缺窄查能力按无模式事件处理（既有降级：落 session.permission），
  // 禁止回落全量整包。
  const restoredModeEvents = this.eventStore.eventsByType
    ? await this.eventStore.eventsByType({
        sessionID: this.sessionId,
        types: [SessionEventType.SessionCreated, SessionEventType.SessionModeChanged],
      })
    : [];
  const restoredProjection =
    restoredModeEvents.length > 0 ? this.eventReducer.reduce(restoredModeEvents) : undefined;
  const restoredMode = restoredProjection?.mode;
  const restoredPlanExecuteMode = restoredProjection?.planExecuteMode;
  const resolvedMode = options?.modeOverride ?? restoredMode ?? session.permission?.mode;
  // 会话自己的新记录优先于项目偏好；旧记录仅兼容读取，不批量回填。
  const executionEntries = await this.sessionStore.sessionEntries?.({
    sessionID: this.sessionId,
    type: SESSION_ENTRY_EXECUTION_STATE,
  });
  const savedExecutionData = executionEntries?.at(-1)?.data;
  // mode 与 planExecuteMode 一起恢复：entry 优先于事件，显式 modeOverride 视为重新入场。
  // cold resume 会先把 checkpoint/rewind 等局部事件恢复到新的内存 eventStore。
  // 这些事件不携带 mode，若仅按“存在任意事件”reduce，会用默认档覆盖 headless yolo。
  // 只有权威 mode 事件能恢复历史值；本次 invocation 的显式/default mode 仍保持最高优先级。
  // 升级前的事件日志里 mode 可能是 build / edit / auto，必须走迁移函数，否则旧计划会话会提权。
  const restoredExecutionState = resolveRestoredExecutionState({
    modeOverride: options?.modeOverride,
    restoredMode: resolvedMode,
    restoredPlanExecuteMode,
    savedExecutionData,
  });
  if (restoredExecutionState) {
    this.config.mode = restoredExecutionState.mode;
    if (restoredExecutionState.planExecuteMode) {
      this.config.planExecuteMode = restoredExecutionState.planExecuteMode;
    } else {
      delete this.config.planExecuteMode;
    }
  }
  // 无人值守锁按最后一条 entry 还原；冷恢复本身不是人工消息，绝不自动解锁。
  await restoreUnattendedExecutionLockFromStore(this);
  // 会话语言是创建时快照、之后不变，冷恢复时必须从 session entry 还原，否则恢复后的
  // 会话会退回「未知」，Bash 字段提示又变回通用英文文案。这里直接写 config 而不走
  // setSessionLanguage：resume 阶段 context 尚未构建，无需在此重建，与上面 mode 同一处理。
  const languageEntries = await this.sessionStore.sessionEntries?.({
    sessionID: this.sessionId,
    type: SESSION_ENTRY_SESSION_LANGUAGE,
  });
  const restoredLanguage = parseSessionLanguageEntry(languageEntries?.at(-1)?.data);
  if (restoredLanguage) {
    this.config.language = restoredLanguage;
  }

  await restorePermissionGrantMarker(this, traceContext);

  // cache 聚合与 usage 尾候选在已解码内存材料上计算（cold-resume-material-dedup.md
  // 「派生事实只算一遍」）：成员集为 provider 活动视图 id 集（activeIds，与仓储
  // sessionSnapshotDerivedFacts 入参口径一致），tokens 取持久原始值——preserved
  // 段在 decodedActiveBranch 中是清零克隆，须用 preservedRawPage 补回原始 tokens；
  // 其余消息行在两份材料中同源同值。内存材料不可用（无已解码活动分支）时回落仓储
  // 窄链自算，口径不变。本轮算出的 derivedFacts 经恢复结果交付桥接层组装 usage
  // 种子，桥接层不得再算第二遍。
  let restoredDerivedFacts: SessionSnapshotDerivedFacts | undefined;
  {
    const nonNegativeInt = (value: number | undefined): number => {
      if (value === undefined || !Number.isFinite(value)) return 0;
      const integer = Math.floor(value);
      return integer >= 0 ? integer : 0;
    };
    const positiveInt = (value: number | undefined): number | undefined => {
      if (value === undefined || !Number.isFinite(value)) return undefined;
      const integer = Math.floor(value);
      return integer > 0 ? integer : undefined;
    };
    // 消息索引：主段取 decodedActiveBranch，preserved 段用原始页覆盖同 id
    // （原始 tokens 与未被克隆改写的 parts 均以原始页为准）。
    const messageById = new Map<string, MessageWithParts>();
    for (const message of decodedActiveBranch) {
      messageById.set(String(message.info.id), message);
    }
    if (preservedRawPage) {
      for (const message of preservedRawPage) {
        messageById.set(String(message.info.id), message);
      }
    }
    // 迭代序与仓储窄链一致：稳定序（activeIds 即有序 id 集序）正序累计 cache，
    // 尾候选从尾向前扫描首个可用 assistant / boundary。
    let cacheUsage: SessionSnapshotDerivedFacts["cacheUsage"];
    {
      let inputTokens = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      let requestCount = 0;
      let latestInputTokens = 0;
      let latestCacheReadTokens = 0;
      let latestCacheWriteTokens = 0;
      for (const id of activeIds) {
        const message = messageById.get(String(id));
        if (!message || message.info.role !== "assistant" || message.info.summary) continue;
        const tokens = message.info.tokens;
        const input = nonNegativeInt(tokens.input);
        const read = nonNegativeInt(tokens.cache.read);
        const write = nonNegativeInt(tokens.cache.write);
        if (input <= 0 && read <= 0 && write <= 0) continue;
        requestCount += 1;
        inputTokens += input;
        cacheReadTokens += read;
        cacheWriteTokens += write;
        latestInputTokens = input;
        latestCacheReadTokens = read;
        latestCacheWriteTokens = write;
      }
      if (requestCount > 0) {
        cacheUsage = {
          totalInputTokens: inputTokens,
          totalCacheReadTokens: cacheReadTokens,
          totalCacheWriteTokens: cacheWriteTokens,
          hitRateRequestCount: requestCount,
          latestInputTokens,
          latestCacheReadTokens,
          latestCacheWriteTokens,
        };
      }
    }
    // 尾候选：从尾向前找首个带可用 tokens 的非 summary assistant；命中
    // compactionBoundary 的 user summary 行按 boundary 原始 token 回填（与仓储
    // 口径一致：载荷存原始数值/null，正整数判定留给 mapper；assistantTokens
    // 载荷为该行原始整份 tokens）。
    let contextUsageCandidate: SessionSnapshotDerivedFacts["contextUsageCandidate"];
    {
      for (let index = activeIds.length - 1; index >= 0; index -= 1) {
        const id = activeIds[index]!;
        const message = messageById.get(String(id));
        if (!message) continue;
        if (message.info.role === "user" && message.info.summary) {
          const compactPart = message.parts.find(
            (part) => part.type === "compaction" && part.compactBoundary,
          );
          if (compactPart?.type === "compaction" && compactPart.compactBoundary) {
            const rawTokens =
              compactPart.compactBoundary.truePostCompactTokenCount ??
              compactPart.compactBoundary.postCompactTokenCount;
            const tokens = typeof rawTokens === "number" ? rawTokens : null;
            if (tokens !== null && positiveInt(tokens) !== undefined) {
              contextUsageCandidate = { kind: "compactionBoundary", tokens };
              break;
            }
            continue;
          }
        }
        if (message.info.role !== "assistant" || message.info.summary) continue;
        const tokens = message.info.tokens;
        const total = positiveInt(tokens.total);
        const used =
          total !== undefined
            ? total
            : (() => {
                const input = positiveInt(tokens.input);
                return input !== undefined ? input + nonNegativeInt(tokens.output) : undefined;
              })();
        if (used === undefined) continue;
        contextUsageCandidate = { kind: "assistantTokens", tokens };
        break;
      }
    }
    restoredDerivedFacts = {
      goalAssistantRows: [],
      todoWriteRows: [],
      rewindAckMessageIds: [],
      ...(contextUsageCandidate ? { contextUsageCandidate } : {}),
      ...(cacheUsage ? { cacheUsage } : {}),
    };
    // 内存材料不可用（活动分支为空）时回落仓储窄链自算：成员集仍为 activeIds，
    // 与内存口径逐字段等价，避免空材料时派生事实缺席与旧口径漂移。
    if (decodedActiveBranch.length === 0 && activeIds.length > 0) {
      restoredDerivedFacts = await store.sessionSnapshotDerivedFacts({
        sessionID: this.sessionId,
        activeMessageIds: activeIds,
      });
    }
    const effectiveCacheUsage = restoredDerivedFacts.cacheUsage;
    this.sessionCacheHitAggregate = effectiveCacheUsage
      ? {
          requestCount: effectiveCacheUsage.hitRateRequestCount,
          totalInputTokens: effectiveCacheUsage.totalInputTokens,
          totalCacheReadTokens: effectiveCacheUsage.totalCacheReadTokens,
          totalCacheWriteTokens: effectiveCacheUsage.totalCacheWriteTokens,
        }
      : {
          requestCount: 0,
          totalInputTokens: 0,
          totalCacheReadTokens: 0,
          totalCacheWriteTokens: 0,
        };
  }
  this.sessionPersisted = true;
  // 标题同步只消费 SessionTitleUpdated（hasRestoredTitleEvent 内部只匹配该类型），
  // 故在调用点按类型窄查喂入，禁止恢复全量整包读取（清单 E2）。
  const restoredTitleEvents = this.eventStore.eventsByType
    ? await this.eventStore.eventsByType({
        sessionID: this.sessionId,
        types: [SessionEventType.SessionTitleUpdated],
      })
    : [];
  await syncPersistedSessionTitleForResume.call(this, {
    restoredEvents: restoredTitleEvents,
    session,
    traceContext,
  });
  await this.discardPersistedPendingSteerInputs(traceContext);
  // 真实补投条数（升格或去重收口）：含历史幽灵行捞取与可补投已受理，供投影与诊断对账。
  const recoveredSteerInputCount = recoveredUserInputCount;
  const resumedTodos = await this.readSessionTodosForContext(traceContext);
  const resumedTarget = await recoverStaleSessionTargetOnResume.call(this, traceContext);
  this.injectTargetStateIntoMessageHistory(resumedTarget);

  const resumedEvent = this.createEvent(
    SessionEventType.SessionResumed,
    {
      directory: session.directory,
      interruptedToolCount: hydration.interruptedToolCount,
      messageCount: hydration.messageCount,
      partCount: hydration.partCount,
      recoveredCompactTimelineCount,
      recoveredSteerInputCount,
      resumedTodoCount: resumedTodos.length,
      resumedTarget: resumedTarget?.status,
    },
    traceContext,
  );
  await this.appendEvent(resumedEvent, traceContext);
  const sessionStartHookResult = await this.runSessionStartHooks(
    "resume",
    traceContext,
    options?.abortSignal,
  );
  this.injectHookAdditionalContextIntoMessageHistory(
    HookEventName.SessionStart,
    sessionStartHookResult.additionalContexts,
  );

  if (persistedMessageCount > 0 && activeMessageCount === 0) {
    this.logger?.warn("Session resume produced zero active messages", {
      ...traceContextToLogContext(traceContext),
      activeMessageCount,
      appliedMessageCount: hydration.appliedMessageCount,
      directory: session.directory,
      event: "session.resume.active_messages_zero",
      hydrationMessageCount: hydration.messageCount,
      module: "core.runtime",
      persistedMessageCount,
      recoveredCompactTimelineCount,
      rewindCreatedMessageId,
      rewindKeptMessageCount: rewindKeptMessageIds?.length ?? 0,
      sessionId: this.sessionId,
      rewindTargetMessageId,
    });
  }
  if (activeMessageCount > 0 && hydration.appliedMessageCount === 0) {
    this.logger?.warn("Session resume applied zero history messages", {
      ...traceContextToLogContext(traceContext),
      activeMessageCount,
      directory: session.directory,
      event: "session.resume.applied_messages_zero",
      hydrationMessageCount: hydration.messageCount,
      module: "core.runtime",
      persistedMessageCount,
      recoveredCompactTimelineCount,
      rewindCreatedMessageId,
      rewindKeptMessageCount: rewindKeptMessageIds?.length ?? 0,
      rewindTargetMessageId,
      sessionId: this.sessionId,
    });
  }

  this.logger?.info("Session resumed", {
    ...traceContextToLogContext(traceContext),
    appliedMessageCount: hydration.appliedMessageCount,
    directory: session.directory,
    event: "session.resumed",
    interruptedToolCount: hydration.interruptedToolCount,
    messageCount: hydration.messageCount,
    module: "core.runtime",
    partCount: hydration.partCount,
    readFileStateRestoredCount: readFileStateHydration.restoredCount,
    readFileStateSkippedRangeReadCount: readFileStateHydration.skippedRangeReadCount,
    readFileStateSkippedUnreadableEditCount: readFileStateHydration.skippedUnreadableEditCount,
    recoveredCompactTimelineCount,
    resumedTodoCount: resumedTodos.length,
    resumedTargetStatus: resumedTarget?.status,
    sessionId: this.sessionId,
    status: "completed",
  });

  return {
    ...hydration,
    directory: session.directory,
    ...(restoredDerivedFacts ? { derivedFacts: restoredDerivedFacts } : {}),
    readFileStateRestoredCount: readFileStateHydration.restoredCount,
    readFileStateSkippedRangeReadCount: readFileStateHydration.skippedRangeReadCount,
    readFileStateSkippedUnreadableEditCount: readFileStateHydration.skippedUnreadableEditCount,
    traceId: traceContext.traceId,
  };
}

/**
 * 水合前逐条补投孤儿输入；返回成功收口（升格或去重补账本）的条数与新升格消息 id 集。
 * 单条失败只记 warn 不中断：剩余条目与正常恢复流程都不被一条坏数据拖死，
 * 失败行保持原状态，下次冷恢复再试。
 */
export async function promoteRecoveredUserInputsBeforeHydration(
  this: AgentRuntimeInternal,
  input: {
    recoveredUserInputs: RecoveredUserInput[] | undefined;
    traceContext: TraceContext;
  },
): Promise<{ recoveredCount: number; newMessageIds: MessageId[] }> {
  if (!input.recoveredUserInputs || input.recoveredUserInputs.length === 0) {
    return { recoveredCount: 0, newMessageIds: [] };
  }
  let recoveredCount = 0;
  const newMessageIds: MessageId[] = [];
  for (const recovered of input.recoveredUserInputs) {
    try {
      const result = await this.promoteOrphanedUserInput({
        sessionInputId: recovered.sessionInputId,
        text: recovered.text,
        createdAt: recovered.createdAt,
        ...(recovered.intent ? { intent: recovered.intent } : {}),
        ...(recovered.attachments ? { attachments: recovered.attachments } : {}),
        traceContext: input.traceContext,
      });
      if (result.status === "promoted" || result.status === "duplicate") {
        recoveredCount += 1;
        if (result.status === "promoted") {
          newMessageIds.push(result.messageId);
        }
      } else {
        this.logger?.warn("Recovered user input promotion skipped", {
          ...traceContextToLogContext(input.traceContext),
          event: "session_input.orphan_promote_skipped",
          module: "core.runtime",
          outcome: result.status,
          sessionInputId: recovered.sessionInputId,
        });
      }
    } catch (error) {
      this.logger?.warn("Recovered user input promotion failed", {
        ...traceContextToLogContext(input.traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session_input.orphan_promote_failed",
        module: "core.runtime",
        sessionInputId: recovered.sessionInputId,
        status: "failed",
      });
    }
  }
  if (recoveredCount > 0) {
    this.logger?.info("Recovered user inputs promoted before hydration", {
      ...traceContextToLogContext(input.traceContext),
      event: "session_input.orphan_promote_batch",
      module: "core.runtime",
      recoveredCount,
      status: "completed",
    });
  }
  return { recoveredCount, newMessageIds };
}

async function syncPersistedSessionTitleForResume(
  this: AgentRuntimeInternal,
  input: {
    restoredEvents: SessionEvent[];
    session: SessionInfo;
    traceContext: TraceContext;
  },
): Promise<void> {
  const title = input.session.title.trim();
  if (!title) return;
  const source = input.session.titleSource ?? "generated";
  if (hasRestoredTitleEvent(input.restoredEvents, title, source)) return;

  // fork child 创建时 title 已写进 sessionStore，但复制历史不会复制父会话的
  // SessionTitleUpdated 事件。v4 live 投影只消费事件流，缺这条事件就会把列表标题降级成"新任务"。
  await this.appendEvent(
    this.createEvent(
      SessionEventType.SessionTitleUpdated,
      {
        previousTitle: "",
        source,
        title,
      },
      input.traceContext,
    ),
    input.traceContext,
  );
}

function hasRestoredTitleEvent(
  events: readonly SessionEvent[],
  title: string,
  source: SessionTitleSource,
): boolean {
  return events.some((event) => {
    if (event.type !== SessionEventType.SessionTitleUpdated) return false;
    const payload = event.payload as { source?: unknown; title?: unknown };
    return payload.title === title && payload.source === source;
  });
}

function extractPersistedEnvInfo(messages: MessageWithParts[]): EnvInfo | undefined {
  for (const message of messages) {
    if (message.info.role !== "user") {
      continue;
    }

    const envInfo = message.info.contextSnapshot?.envInfo;
    if (envInfo) {
      return envInfo;
    }
  }

  return undefined;
}

export async function readSessionTodosForContext(
  this: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<TodoItem[]> {
  if (!this.sessionStore) {
    return [];
  }

  try {
    return await this.sessionStore.readTodos({ sessionID: this.sessionId });
  } catch (error) {
    // Todo state is continuity context. If the store cannot read it, resume/compact can still
    // proceed from transcript history while surfacing the degradation in structured logs.
    this.logger?.warn("Failed to read session todos for context", {
      ...traceContextToLogContext(traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "todo.context.read.failed",
      module: "core.runtime",
      status: "failed",
    });
    return [];
  }
}

export async function readSessionTargetForContext(
  this: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<SessionGoal | null> {
  if (!this.sessionStore) {
    return null;
  }

  try {
    return await this.sessionStore.readTarget({ sessionID: this.sessionId });
  } catch (error) {
    // Goal state is continuity context. Resume should still work from transcript history
    // if goal storage is temporarily unavailable.
    this.logger?.warn("Failed to read session goal for context", {
      ...traceContextToLogContext(traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "target.context.read.failed",
      module: "core.runtime",
      status: "failed",
    });
    return null;
  }
}

/**
 * 会话恢复时才收口崩溃残留的 Goal。刚提交、续跑还没登记 turn 的 Goal
 * 也是 active 且没有 run 租约，活会话读取不得走这条路径。
 */
export function resolveResumeTargetRecoveryKind(
  target: Pick<SessionGoal, "status" | "activeInputId" | "activeRunStartedAtMs">,
): "interrupted" | "orphaned" | undefined {
  if (target.status !== "active") return undefined;
  if (target.activeInputId && target.activeRunStartedAtMs != null) return "interrupted";
  if (!target.activeInputId && target.activeRunStartedAtMs == null) return "orphaned";
  return undefined;
}

async function recoverStaleSessionTargetOnResume(
  this: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<SessionGoal | null> {
  const current = await this.readSessionTargetForContext(traceContext);
  if (!current || !this.sessionStore) return current;
  const recoveryKind = resolveResumeTargetRecoveryKind(current);
  if (!recoveryKind) return current;
  const previousTarget = current;
  const recovered =
    recoveryKind === "interrupted"
      ? await this.sessionStore.recoverInterruptedTargetRun?.({
          sessionID: this.sessionId,
        })
      : await this.sessionStore.recoverOrphanedActiveTarget?.({
          sessionID: this.sessionId,
        });
  const next = recovered ?? current;
  if (next.status !== previousTarget.status) {
    await this.recordTargetChanged({
      action: "status_updated",
      previousTarget,
      source: "runtime",
      target: next,
      traceContext,
    });
  }
  return next;
}

export function injectTargetStateIntoMessageHistory(
  this: AgentRuntimeInternal,
  target: SessionGoal | null,
): void {
  const targetState = formatGoalStateForModel(target);
  if (!targetState) {
    return;
  }

  this.messageHistory.addAttachment(
    "resume_goal_state",
    [
      "The current session goal state was restored from session storage.",
      targetState,
      "Use it as the authoritative long-running objective unless a later GoalRead result or runtime goal event updates it.",
      "Do not mark the goal complete unless real evidence shows the objective has been achieved.",
      "A completed plan, todo list, checklist, or planning phase is not completion evidence unless the objective was only to produce that artifact.",
    ].join("\n"),
  );
}
