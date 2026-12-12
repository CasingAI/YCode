import * as permissionFullAccessRepository from "./repositories/permission-full-access.js";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type {
  CollaborationMode,
  CompactionPart,
  ClaimLegacySessionWorkspaceInput,
  RepairLegacyRemoteSessionWorkspaceInput,
  RepairRemoteSessionPathsInput,
  CreateScriptWorkflowActivityInput,
  CreateScriptWorkflowRunInput,
  CreateSessionTaskLinkInput,
  CreateSessionInput,
  FileDiff,
  HistoryTextPageFacts,
  SessionIndexFacts,
  SessionSnapshotDerivedFacts,
  ForkCommitBundle,
  ForkChildSessionMetadata,
  GoalStatus,
  InputHistoryAttachment,
  InputHistoryEntry,
  InputHistoryKind,
  InputHistoryStorePort,
  ListSessionsInput,
  AppUsageQueryInput,
  AppUsageQueryResult,
  LocalSettingStorePort,
  MessageId,
  MessageInfo,
  MessagePart,
  MessageWithParts,
  ModelUsageRecord,
  PartId,
  PermissionRuleset,
  ProjectId,
  SessionEntryInfo,
  SessionEntryType,
  ScriptWorkflowActivityRecord,
  ScriptWorkflowDefinitionRecord,
  ScriptWorkflowEventRecord,
  ScriptWorkflowRunRecord,
  ScriptWorkflowRunStatus,
  ScriptWorkflowStorePort,
  SessionGoal,
  SessionId,
  SessionInfo,
  SessionInputDelivery,
  SessionInputRecord,
  SessionInputStatus,
  SessionTaskLinkRecord,
  SessionRevert,
  SessionStorePort,
  SubagentIdentityBinding,
  SubagentIdentityResolution,
  SharedContextImportCommitBundle,
  SharedContextImportTransition,
  TaskUsageQueryInput,
  TaskUsageQueryResult,
  TodoItem,
  ToolUsageRecord,
  TurnUsageRecord,
  UpsertScriptWorkflowDefinitionInput,
  UpdateScriptWorkflowActivityInput,
  UpdateSessionInput,
  UpdateScriptWorkflowRunInput,
  UsageStorePort,
} from "@zcode/contracts";
// 端口留在领域包 @zcode/dynamic-workflow，这里只做类型引用：adapters 运行时不依赖它。
import type { JournalStorePort } from "@zcode/dynamic-workflow";
import {
  accountSessionTargetUsage,
  clearSessionTarget,
  cloneSessionTargetForFork,
  createSessionTarget,
  finishSessionTargetRun,
  heartbeatSessionTargetRun,
  readSessionTarget,
  recoverInterruptedSessionTargetRun,
  recoverOrphanedActiveSessionTarget,
  setSessionTarget,
  startSessionTargetRun,
  updateSessionTargetSummaryTitle,
  updateSessionTargetStatus,
} from "../session-target.js";
import {
  canOpenHistoryReadLane,
  createHistoryReadLane,
  HistoryReadLane,
} from "./history-read-lane.js";
import {
  runIsolatedHistoryQuery,
  type IsolatedHistoryJob,
  type IsolatedHistoryJobOptions,
  type IsolatedHistoryJobResult,
} from "@zcode/contracts";
import { SqliteSessionMigrationError } from "./errors.js";
import {
  DEFAULT_SQLITE_STARTUP_LOCK_TIMEOUT_MS,
  runSqliteSessionMigrations,
  runSqliteSessionMigrationsAsync,
  type AsyncSqliteMigrationOptions,
} from "./migration-runner.js";
import type {
  ForkCommitFaultStage,
  ForkCopyBatchEvent,
  SessionStoreDebugCounts,
  SqliteSessionStoreOptions,
} from "./options.js";
import { ensureParentDir, getDefaultSessionDbPath } from "./paths.js";
import { maybeThrowStorageFsFault } from "../fs-fault-injection.js";
import * as debugRepository from "./repositories/debug.js";
import { createDwfJournalStore } from "./repositories/dwf-journal.js";
import * as forkCopyJobRepository from "./repositories/fork-copy-jobs.js";
import * as inputHistoryRepository from "./repositories/input-history.js";
import * as localSettingsRepository from "./repositories/local-settings.js";
import * as messageRepository from "./repositories/messages.js";
import * as scriptWorkflowActivityRepository from "./repositories/script-workflow-activities.js";
import * as scriptWorkflowRunRepository from "./repositories/script-workflow-runs.js";
import * as sessionEntryRepository from "./repositories/session-entries.js";
import * as sessionInputRepository from "./repositories/session-inputs.js";
import * as sessionRepository from "./repositories/sessions.js";
import * as subagentIdentityRepository from "./repositories/subagent-identity.js";
import * as subagentForkIsolationRepository from "./repositories/subagent-fork-isolation.js";
import * as todoRepository from "./repositories/todos.js";
import * as usageRepository from "./repositories/usage.js";

function forkChildSessionId(entry: SessionEntryInfo): SessionId | null {
  if (!entry.data || typeof entry.data !== "object" || Array.isArray(entry.data)) return null;
  const ack = (entry.data as Record<string, unknown>).ack;
  if (!ack || typeof ack !== "object" || Array.isArray(ack)) return null;
  const result = (ack as Record<string, unknown>).result;
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  const sessionId = (result as Record<string, unknown>).sessionId;
  return typeof sessionId === "string" && sessionId.length > 0 ? (sessionId as SessionId) : null;
}

function assertForkBundleCommandResultChildLocal(bundle: ForkCommitBundle): void {
  const childId = String(bundle.child.id);
  const commandResult = bundle.commandFact.ack.result as unknown;
  const result =
    commandResult && typeof commandResult === "object" && !Array.isArray(commandResult)
      ? (commandResult as Record<string, unknown>)
      : null;
  const sessionId = typeof result?.sessionId === "string" ? result.sessionId.trim() : "";
  const isForkResult =
    result?.type === "forkAssistant" ||
    result?.type === "createSelectionSideSession" ||
    (result?.type === "editUserQuery" && result.disposition === "fork");
  if (!isForkResult || !sessionId || sessionId !== childId) {
    // 缺失或非 fork 的 command result 会留下无法重放到 child 的幂等事实。
    throw new Error("Fork bundle command result is missing, invalid, or not child-local");
  }
}

/**
 * 流式子本地校验：拉取每条消息时只校验行级本地性并登记跨消息引用，拉取结束后
 * 用 ID 集复核引用闭合与条目引用。只保留 ID 与引用字符串，不保留消息正文；
 * 任一不闭合都在发布前失败，失败路径走既有复制作业清理（清单 #18）。
 */
interface ForkBundleStreamCheck {
  childId: string;
  messageIds: Set<string>;
  targetIds: Set<string>;
  pendingRefs: Array<{ value: unknown; field: string }>;
  assistantParents: Array<{ parentId: string; messageId: string }>;
}

function createForkBundleStreamCheck(bundle: ForkCommitBundle): ForkBundleStreamCheck {
  const targetIds = new Set<string>();
  if (bundle.goal) targetIds.add(bundle.goal.source.targetID);
  return {
    childId: String(bundle.child.id),
    messageIds: new Set<string>(),
    targetIds,
    pendingRefs: [],
    assistantParents: [],
  };
}

function collectForkBundleStreamCheck(
  check: ForkBundleStreamCheck,
  message: MessageWithParts,
): void {
  const { childId } = check;
  if (String(message.info.sessionID) !== childId) {
    throw new Error("Fork bundle message session is not child-local");
  }
  check.messageIds.add(String(message.info.id));
  if (message.info.role === "assistant") {
    check.assistantParents.push({
      parentId: String(message.info.parentID),
      messageId: String(message.info.id),
    });
  }
  const anchor = message.info.anchor;
  for (const id of anchor?.orderedMessageIds ?? []) {
    check.pendingRefs.push({ value: id, field: "anchor orderedMessageId" });
  }
  check.pendingRefs.push({ value: anchor?.boundaryMessageId, field: "anchor boundaryMessageId" });
  if (anchor?.goalBoundary?.kind === "snapshot") {
    if (String(anchor.goalBoundary.target.sessionID) !== childId) {
      throw new Error("Fork bundle anchor goal session is not child-local");
    }
    check.targetIds.add(anchor.goalBoundary.target.targetID);
  }
  for (const part of message.parts) {
    if (String(part.sessionID) !== childId || String(part.messageID) !== String(message.info.id)) {
      throw new Error("Fork bundle part owner is not child-local");
    }
    if (part.type === "timeline") {
      check.pendingRefs.push({ value: part.anchorMessageId, field: "timeline anchorMessageId" });
      if (part.timelineType === "context_compaction") {
        check.pendingRefs.push({
          value: part.summaryMessageId,
          field: "timeline summaryMessageId",
        });
      }
      if (part.timelineType === "goal_verification") check.targetIds.add(part.targetId);
    }
    if (part.type === "compaction") {
      check.pendingRefs.push({ value: part.tail_start_id, field: "compaction tail_start_id" });
      check.pendingRefs.push({
        value: part.summaryMessageId,
        field: "compaction summaryMessageId",
      });
      const boundary = part.compactBoundary;
      check.pendingRefs.push({
        value: boundary?.lastSummarizedMessageId,
        field: "compact lastSummarizedMessageId",
      });
      for (const id of boundary?.summaryMessageIds ?? []) {
        check.pendingRefs.push({ value: id, field: "compact summaryMessageId" });
      }
      for (const id of boundary?.attachmentMessageIds ?? []) {
        check.pendingRefs.push({ value: id, field: "compact attachmentMessageId" });
      }
      for (const id of boundary?.hookResultMessageIds ?? []) {
        check.pendingRefs.push({ value: id, field: "compact hookResultMessageId" });
      }
      check.pendingRefs.push({
        value: boundary?.preservedSegment?.headMessageId,
        field: "compact preserved head",
      });
      check.pendingRefs.push({
        value: boundary?.preservedSegment?.anchorMessageId,
        field: "compact preserved anchor",
      });
      check.pendingRefs.push({
        value: boundary?.preservedSegment?.tailMessageId,
        field: "compact preserved tail",
      });
    }
    if (part.type === "tool" && part.state.status === "completed") {
      for (const attachment of part.state.attachments ?? []) {
        if (
          String(attachment.sessionID) !== childId ||
          String(attachment.messageID) !== String(message.info.id)
        ) {
          throw new Error("Fork bundle tool attachment owner is not child-local");
        }
      }
    }
  }
}

function finishForkBundleStreamCheck(check: ForkBundleStreamCheck, bundle: ForkCommitBundle): void {
  const { childId, messageIds, targetIds } = check;
  for (const { parentId } of check.assistantParents) {
    if (!messageIds.has(parentId)) {
      throw new Error("Fork bundle assistant parent is not child-local");
    }
  }
  for (const { value, field } of check.pendingRefs) {
    if (typeof value === "string" && !messageIds.has(value)) {
      throw new Error(`Fork bundle ${field} is not child-local: ${value}`);
    }
  }
  if (bundle.goal && String(bundle.goal.source.sessionID) !== childId) {
    throw new Error("Fork bundle goal session is not child-local");
  }
  for (const entry of bundle.entries) {
    if (String(entry.sessionID) !== childId) {
      // 选型/执行状态等条目同样必须落在 child（旧整包口径逐条校验）。
      throw new Error("Fork bundle verifier entry session is not child-local");
    }
    const data =
      entry.data && typeof entry.data === "object" && !Array.isArray(entry.data)
        ? (entry.data as Record<string, unknown>)
        : {};
    const payload =
      data.payload && typeof data.payload === "object" && !Array.isArray(data.payload)
        ? (data.payload as Record<string, unknown>)
        : {};
    const anchorAssistantMessageId = payload.anchorAssistantMessageId;
    if (typeof anchorAssistantMessageId === "string" && !messageIds.has(anchorAssistantMessageId)) {
      throw new Error(
        `Fork bundle verifier assistant anchor is not child-local: ${anchorAssistantMessageId}`,
      );
    }
    if (typeof payload.targetId === "string" && !targetIds.has(payload.targetId)) {
      throw new Error("Fork bundle verifier target is not child-local");
    }
  }
}

const deferredStartup = Symbol("deferredSqliteStartup");

/** 活跃分叉复制作业的宽限期：期内同命令后到方被拒绝，超期视为死作业可接管。 */
const FORK_COPY_JOB_DEFAULT_TTL_MS = 10 * 60_000;
/** 暂存批预算：超过任一阈值即切批；超预算单行独占一批，不截断。 */
const FORK_COPY_BATCH_MAX_BYTES = 4 * 1024 * 1024;
const FORK_COPY_BATCH_MAX_ROWS = 500;

export class SqliteSessionStore
  implements
    SessionStorePort,
    InputHistoryStorePort,
    LocalSettingStorePort,
    ScriptWorkflowStorePort,
    UsageStorePort
{
  private readonly db: DatabaseSync;
  private readonly dbPath: string;
  private readonly forkCommitFaultAt?: ForkCommitFaultStage;
  private readonly forkCopyJobTtlMs: number;
  private readonly onForkCopyBatch?: (event: ForkCopyBatchEvent) => void | Promise<void>;
  private readonly historyReadLane: HistoryReadLane;
  private dwfJournalStore?: JournalStorePort;

  constructor(options: SqliteSessionStoreOptions = {}, startupToken?: symbol) {
    this.dbPath = options.dbPath ?? getDefaultSessionDbPath();
    this.forkCommitFaultAt = options.forkCommitFaultAt;
    this.forkCopyJobTtlMs = options.forkCopyJobTtlMs ?? FORK_COPY_JOB_DEFAULT_TTL_MS;
    this.onForkCopyBatch = options.onForkCopyBatch;
    const startupLockTimeoutMs =
      options.startupLockTimeoutMs ?? DEFAULT_SQLITE_STARTUP_LOCK_TIMEOUT_MS;
    this.historyReadLane = createHistoryReadLane({
      dbPath: this.dbPath,
      timeoutMs: startupLockTimeoutMs,
    });
    try {
      ensureParentDir(this.dbPath);
      maybeThrowStorageFsFault({ operation: "sqliteOpen", path: this.dbPath });
      // 多个本地或远程 Agent 会共享同一个 session DB；timeout 必须在执行首条
      // PRAGMA 前生效，否则并发启动会在 migration prelude 直接抛 database is locked。
      this.db = new DatabaseSync(this.dbPath, { timeout: startupLockTimeoutMs });
    } catch (error) {
      throw new SqliteSessionMigrationError(
        `Failed to open SQLite session database at ${this.dbPath}`,
        {
          cause: error,
          dbPath: this.dbPath,
          kind: "open_failed",
        },
      );
    }
    try {
      if (startupToken !== deferredStartup)
        runSqliteSessionMigrations(this.db, this.dbPath, startupLockTimeoutMs);
    } catch (error) {
      try {
        this.db.close();
      } catch {
        /* 保留原始迁移失败。 */
      }
      throw error;
    }
  }

  static async openStartup(
    options: SqliteSessionStoreOptions = {},
    migrationOptions: AsyncSqliteMigrationOptions = {},
  ): Promise<SqliteSessionStore> {
    // 未迁移的实例只保留在这个工厂内部；所有 Repo/业务只可能拿到 COMMIT 后的连接。
    const store = new SqliteSessionStore(options, deferredStartup);
    try {
      await runSqliteSessionMigrationsAsync(store.db, store.dbPath, migrationOptions);
      return store;
    } catch (error) {
      // close 也可能因 IO 失败；迁移的原始 cause 才是用户应处理的原因。
      try {
        store.close();
      } catch {
        /* 保留原始迁移失败。 */
      }
      throw error;
    }
  }

  getDatabasePath(): string {
    return this.dbPath;
  }

  close(): void {
    this.historyReadLane.dispose();
    this.db.close();
  }

  private throwBeforeWrite(): void {
    maybeThrowStorageFsFault({ operation: "sqliteRun", path: this.dbPath });
  }

  private maybeThrowForkCommitFault(stage: ForkCommitFaultStage): void {
    if (this.forkCommitFaultAt === stage) {
      throw new Error(`injected fork commit fault: ${stage}`);
    }
  }

  async createSession(input: CreateSessionInput): Promise<SessionInfo> {
    this.throwBeforeWrite();
    return sessionRepository.createSession(this.db, input);
  }

  /**
   * child session 与 `agentId → childSessionId` 绑定必须同时落库。
   *
   * 裸 createSession 之后补写身份行会留下"有 child 无身份"的窗口：那个 Agent 从此
   * 永远无法被 SendMessage 找到，且没有任何痕迹能解释。所以这里显式开事务，
   * 任一步失败整体回滚。
   */
  async createSubagentChildSession(
    input: CreateSessionInput,
    identity: SubagentIdentityBinding,
  ): Promise<SessionInfo> {
    this.throwBeforeWrite();
    if (input.parentID) {
      const parentIdentity = this.db
        .prepare("select child_session_id from subagent_identity where agent_id = ?")
        .get(identity.agentId) as { child_session_id: string } | undefined;
      if (parentIdentity && parentIdentity.child_session_id === String(input.id)) {
        throw new Error("Subagent identity cannot bind a child session to itself");
      }
    }
    if (input.taskType !== "subagent_child") {
      throw new Error(
        `Subagent child session must declare taskType subagent_child, got ${String(input.taskType)}`,
      );
    }
    if (String(input.id) !== identity.childSessionId) {
      throw new Error("Subagent identity childSessionId does not match the created session id");
    }
    this.db.exec("begin immediate");
    try {
      const child = sessionRepository.createSession(this.db, input);
      subagentIdentityRepository.saveSubagentIdentity(this.db, {
        ...identity,
        childSessionId: String(child.id),
      });
      this.db.exec("commit");
      return child;
    } catch (error) {
      this.db.exec("rollback");
      throw error;
    }
  }

  async initializeSubagentFirstExecution(
    init: import("@zcode/contracts").SubagentFirstExecutionInit,
  ): Promise<import("@zcode/contracts").SubagentFirstExecutionInitResult> {
    this.throwBeforeWrite();
    const { input, identity, ownerRuntimeId, now, leaseMs } = init;
    if (input.taskType !== "subagent_child") {
      throw new Error(
        `Subagent child session must declare taskType subagent_child, got ${String(input.taskType)}`,
      );
    }
    if (String(input.id) !== identity.childSessionId) {
      throw new Error("Subagent identity childSessionId does not match the created session id");
    }
    if (
      !ownerRuntimeId.trim() ||
      !Number.isFinite(now) ||
      !Number.isFinite(leaseMs) ||
      leaseMs <= 0
    ) {
      throw new Error("Subagent first execution init request is invalid");
    }
    this.db.exec("begin immediate");
    try {
      const existingIdentity = this.db
        .prepare("select child_session_id from subagent_identity where agent_id = ?")
        .get(identity.agentId) as { child_session_id: string } | undefined;
      const existingChild = sessionRepository.getSession(this.db, input.id);
      if (existingIdentity && existingChild) {
        if (existingIdentity.child_session_id !== String(input.id)) {
          throw new Error(`Subagent identity conflict: ${identity.agentId} is already bound`);
        }
        // 重放/重试幂等：child 与身份都已落库，直接在同一事务内续拿 Claim。
        const claimed = subagentForkIsolationRepository.acquireClaim(this.db, {
          childSessionId: String(input.id),
          ownerRuntimeId,
          now,
          leaseMs,
        });
        if (!claimed.acquired || !claimed.claim) {
          throw new Error(
            `Subagent child session ${String(input.id)} is executing in another runtime`,
          );
        }
        this.db.exec("commit");
        return { child: existingChild, claim: claimed.claim };
      }
      if (existingIdentity || existingChild) {
        throw new Error(`Subagent first execution init is half-present for ${identity.agentId}`);
      }
      const child = sessionRepository.createSession(this.db, input);
      subagentIdentityRepository.saveSubagentIdentity(this.db, {
        ...identity,
        childSessionId: String(child.id),
      });
      const claimed = subagentForkIsolationRepository.acquireClaim(this.db, {
        childSessionId: String(child.id),
        ownerRuntimeId,
        now,
        leaseMs,
      });
      if (!claimed.acquired || !claimed.claim) {
        throw new Error(
          `Subagent child session ${String(child.id)} is executing in another runtime`,
        );
      }
      this.db.exec("commit");
      return { child, claim: claimed.claim };
    } catch (error) {
      this.db.exec("rollback");
      throw error;
    }
  }

  async saveSubagentForkCheckpoint(
    checkpoint: import("@zcode/contracts").SubagentForkCheckpoint,
  ): Promise<import("@zcode/contracts").SubagentForkCheckpointSaveResult> {
    this.throwBeforeWrite();
    this.db.exec("begin immediate");
    try {
      const result = subagentForkIsolationRepository.saveCheckpoint(this.db, checkpoint);
      this.db.exec("commit");
      return result;
    } catch (error) {
      this.db.exec("rollback");
      throw error;
    }
  }

  async resolveSubagentForkCheckpointGraph(
    input: import("@zcode/contracts").SubagentForkCheckpointRequest,
  ): Promise<import("@zcode/contracts").SubagentForkCheckpointGraph> {
    // 解析时可能回填缺失的历史检查点，按写入口处理存储故障注入。
    this.throwBeforeWrite();
    return subagentForkIsolationRepository.resolveCheckpointGraph(this.db, input);
  }

  async resolveSubagentForkAlias(
    parentSessionId: string,
    agentId: string,
  ): Promise<import("@zcode/contracts").SubagentForkAliasResolution | null> {
    return subagentForkIsolationRepository.resolveAlias(this.db, parentSessionId, agentId);
  }

  async acquireSubagentExecutionClaim(
    input: import("@zcode/contracts").SubagentExecutionClaimRequest,
  ): Promise<import("@zcode/contracts").SubagentExecutionClaimResult> {
    this.throwBeforeWrite();
    this.db.exec("begin immediate");
    try {
      const result = subagentForkIsolationRepository.acquireClaim(this.db, input);
      this.db.exec("commit");
      return result;
    } catch (error) {
      this.db.exec("rollback");
      throw error;
    }
  }

  async renewSubagentExecutionClaim(
    claim: import("@zcode/contracts").SubagentExecutionClaim,
  ): Promise<boolean> {
    this.throwBeforeWrite();
    return subagentForkIsolationRepository.renewClaim(this.db, claim);
  }

  async releaseSubagentExecutionClaim(
    fence: import("@zcode/contracts").SubagentExecutionFence,
  ): Promise<boolean> {
    this.throwBeforeWrite();
    return subagentForkIsolationRepository.releaseClaim(this.db, fence);
  }

  async resolveSubagentIdentity(agentId: string): Promise<SubagentIdentityResolution | null> {
    this.throwBeforeWrite();
    // lazy backfill 会写库，所以走会抛存储故障的读路径。
    return subagentIdentityRepository.resolveSubagentIdentity(this.db, agentId, (sessionID) =>
      sessionRepository.getSession(this.db, sessionID),
    );
  }

  async createForkedSessionWithMetadata(
    input: CreateSessionInput,
    metadata: ForkChildSessionMetadata,
  ): Promise<SessionInfo> {
    this.throwBeforeWrite();
    if (!input.parentID || String(input.parentID) !== metadata.parentSessionId) {
      throw new Error("Fork child metadata parent does not match session parentID");
    }
    const orderedMessageIds = metadata.forkTarget.orderedMessageIds;
    // compact 覆盖首轮 query 时，input 前稳定前缀合法为空；boundaryMessageId 仍记录
    // 被编辑 input，供幂等事实定位，但不会被复制进 child。
    const validBoundary =
      metadata.forkTarget.boundaryMessageId.trim().length > 0 &&
      (orderedMessageIds.length === 0 ||
        orderedMessageIds.at(-1) === metadata.forkTarget.boundaryMessageId);
    if (!metadata.sourceCommandId.trim() || !validBoundary) {
      throw new Error("Fork child metadata is invalid");
    }

    // command key 是 (parentSessionId, sourceCommandId)；session_entry.id 是全库主键，
    // 必须把 parent 纳入 id，避免两个 session 恰好复用 commandId 时互相覆盖事实。
    const entryId = `v4_command_fact:child:${metadata.parentSessionId}:${metadata.sourceCommandId}`;
    this.db.exec("begin immediate");
    try {
      const existing = sessionEntryRepository
        .sessionEntries(this.db, {
          sessionID: input.parentID,
          type: "v4/command_fact",
        })
        .find((entry) => entry.id === entryId);
      if (existing) {
        const childSessionId = forkChildSessionId(existing);
        if (!childSessionId) {
          throw new Error(`Fork child command fact is corrupt: ${entryId}`);
        }
        const child = sessionRepository.getSession(this.db, childSessionId);
        if (!child) {
          throw new Error(`Fork child session is missing: ${childSessionId}`);
        }
        this.db.exec("commit");
        return child;
      }

      const child = sessionRepository.createSession(this.db, input);
      const now = Date.now();
      sessionEntryRepository.saveSessionEntry(this.db, {
        id: entryId,
        sessionID: input.parentID,
        type: "v4/command_fact",
        time: { created: now, updated: now },
        data: {
          source: "child",
          ack: {
            commandId: metadata.sourceCommandId,
            status: "accepted",
            revisionAtDecision: 0,
            result: { type: "forkAssistant", sessionId: String(child.id) },
          },
          metadata,
        },
      });
      this.db.exec("commit");
      return child;
    } catch (error) {
      this.db.exec("rollback");
      throw error;
    }
  }

  async commitForkBundle(bundle: ForkCommitBundle): Promise<SessionInfo> {
    this.throwBeforeWrite();
    const { child, commandFact, initialInput } = bundle;
    if (
      !child.parentID ||
      String(child.parentID) !== commandFact.parentSessionId ||
      (initialInput && String(initialInput.sessionID) !== String(child.id)) ||
      commandFact.ack.commandId !== commandFact.sourceCommandId
    ) {
      throw new Error("Fork commit bundle identity is invalid");
    }
    const entryId = `v4_command_fact:child:${commandFact.parentSessionId}:${commandFact.sourceCommandId}`;
    // 守卫已证明 parentID 存在；闭包捕获用窄化后的局部量（TS 属性收窄不进闭包）。
    const parentID = child.parentID;
    const jobHandle = {
      sourceCommandId: commandFact.sourceCommandId,
      ownerToken: randomUUID(),
    };

    // ── 阶段 A（短写事务）：按命令事实判重并打开复制作业 ──
    // 已发布的事实直接走幂等重放；同命令未过期的异令牌作业说明另一进程正在复制，
    // 后到方拒绝。竞争在发布事务还会复验一次。
    let replayFact:
      | Awaited<ReturnType<typeof sessionEntryRepository.sessionEntries>>[number]
      | undefined;
    this.db.exec("begin immediate");
    try {
      const existing = sessionEntryRepository
        .sessionEntries(this.db, {
          sessionID: child.parentID,
          type: "v4/command_fact",
        })
        .find((entry) => entry.id === entryId);
      if (existing) {
        replayFact = existing;
      } else {
        const opened = forkCopyJobRepository.openForkCopyJob(this.db, {
          sourceCommandId: jobHandle.sourceCommandId,
          ownerToken: jobHandle.ownerToken,
          parentSessionId: String(child.parentID),
          childSessionId: String(child.id),
          now: Date.now(),
          ttlMs: this.forkCopyJobTtlMs,
        });
        if (opened.kind === "refused") {
          throw new Error(
            `Another fork copy job is active for command ${commandFact.sourceCommandId}`,
          );
        }
      }
      this.db.exec("commit");
    } catch (error) {
      this.db.exec("rollback");
      throw error;
    }
    if (replayFact) {
      return this.verifyPublishedForkBundle(
        bundle,
        entryId,
        commandFact.sourceCommandId,
        replayFact,
      );
    }

    // ── 阶段 B：按行数与字节预算分批暂存（每批一个短写事务，批间释放同库写锁）──
    // 暂存落点就是最终 message/part/checkpoint 行：身份映射归 Core，键即最终身份；
    // 会话行尚未发布，列表、按 ID、搜索与命令对账都以会话集或事实条目为入口，
    // 暂存期间副本不可见，也不覆盖任何源行（身份重映射保证写入均为新行）。
    type ForkCopyBatchPlan = {
      sessionIds: string[];
      ops: (() => void)[];
      hasMessages: boolean;
      hasCheckpoints: boolean;
    };
    const plans: ForkCopyBatchPlan[] = [];
    let current: ForkCopyBatchPlan = {
      sessionIds: [],
      ops: [],
      hasMessages: false,
      hasCheckpoints: false,
    };
    let currentRows = 0;
    let currentBytes = 0;
    const pushItem = (item: {
      sessionId: string;
      bytes: number;
      rows: number;
      isCheckpoint: boolean;
      op: () => void;
    }): void => {
      if (
        current.ops.length > 0 &&
        (currentRows + item.rows > FORK_COPY_BATCH_MAX_ROWS ||
          currentBytes + item.bytes > FORK_COPY_BATCH_MAX_BYTES)
      ) {
        plans.push(current);
        current = { sessionIds: [], ops: [], hasMessages: false, hasCheckpoints: false };
        currentRows = 0;
        currentBytes = 0;
      }
      if (item.isCheckpoint) current.hasCheckpoints = true;
      else current.hasMessages = true;
      current.sessionIds.push(item.sessionId);
      currentRows += item.rows;
      currentBytes += item.bytes;
      current.ops.push(item.op);
    };

    const estimateItemBytes = (item: MessageWithParts): number =>
      Buffer.byteLength(JSON.stringify(item.info)) +
      item.parts.reduce((sum, part) => sum + Buffer.byteLength(JSON.stringify(part)), 0);
    // 旧单事务里 saveMessage 写入会 touchSession 推进会话 time_updated；暂存时
    // 会话行未发布，发布事务按这里的最大值补一次 touch，保持对外时间戳一致。
    const lastTouched = new Map<string, number>();
    const enqueueMessageItem = (
      item: MessageWithParts,
      copySources?: { messages?: Record<string, string>; parts?: Record<string, string> },
    ): void => {
      const sessionId = String(item.info.sessionID);
      pushItem({
        sessionId,
        bytes: estimateItemBytes(item),
        rows: 1 + item.parts.length,
        isCheckpoint: false,
        op: () => {
          const messageSource = copySources?.messages?.[String(item.info.id)];
          // 常规保存允许跨会话更新同名行，分叉只能插入新身份，否则会移走源消息。
          if (this.db.prepare("select 1 from message where id = ?").get(item.info.id))
            throw new Error("Fork message identity collision");
          messageRepository.saveMessage(
            this.db,
            item.info,
            messageSource ? { sessionID: parentID, id: messageSource } : undefined,
          );
          for (const part of item.parts) {
            const partSource = copySources?.parts?.[String(part.id)];
            if (
              part.sessionID !== item.info.sessionID ||
              part.messageID !== item.info.id ||
              this.db.prepare("select 1 from part where id = ?").get(part.id)
            )
              throw new Error("Fork part identity collision");
            messageRepository.savePart(
              this.db,
              part,
              partSource ? { sessionID: parentID, id: partSource } : undefined,
            );
          }
          const touched =
            item.info.role === "assistant"
              ? (item.info.time.completed ?? Date.now())
              : item.info.time.created;
          lastTouched.set(sessionId, Math.max(lastTouched.get(sessionId) ?? 0, touched));
        },
      });
    };
    const plannedCopies: {
      copy: NonNullable<ForkCommitBundle["subagentForks"]>[number];
      parentSessionId: string;
      checkpointPayload: string;
      childTime: number;
    }[] = [];
    const copiedChildren = new Set<string>();

    try {
      assertForkBundleCommandResultChildLocal(bundle);
      const streamCheck = createForkBundleStreamCheck(bundle);
      this.maybeThrowForkCommitFault("afterChild");
      // 主分支消息分批暂存（与旧写入顺序一致，逐会话 sequence 因此不变）。
      // 数组与异步源二选一：异步源由 Core 边读边克隆逐条产出，存储层只持有
      // 当前批计划，不把完整前缀重新攒进内存（清单 #18）；数组分支保持旧语义。
      const hasMessagesArray = Array.isArray(bundle.messages);
      if (!hasMessagesArray && !bundle.messagesSource) {
        throw new Error("Fork bundle requires messages or messagesSource");
      }
      if (hasMessagesArray && bundle.messagesSource) {
        throw new Error("Fork bundle must provide only one of messages or messagesSource");
      }
      const primaryMessages: AsyncIterable<MessageWithParts> = hasMessagesArray
        ? (async function* () {
            yield* bundle.messages as MessageWithParts[];
          })()
        : (bundle.messagesSource as AsyncIterable<MessageWithParts>);
      let batchIndex = 0;
      const writeStagingPlans = async (): Promise<void> => {
        // 主消息和子代理分两轮提交；移交尾批时必须同时清空游标，避免重写上一轮。
        if (current.ops.length > 0) plans.push(current);
        current = { sessionIds: [], ops: [], hasMessages: false, hasCheckpoints: false };
        currentBytes = currentRows = 0;
        for (const plan of plans) {
          // 子行先于会话行暂存，仅同步事务内豁免外键，交还连接前恢复。
          this.db.exec("pragma foreign_keys = off");
          try {
            this.db.exec("begin immediate");
            for (const id of new Set(plan.sessionIds)) {
              if (this.db.prepare("select 1 from session where id = ?").get(id))
                throw new Error("Fork session identity collision");
            }
            for (const op of plan.ops) op();
            forkCopyJobRepository.appendForkCopyStagedSessions(this.db, {
              sourceCommandId: jobHandle.sourceCommandId,
              ownerToken: jobHandle.ownerToken,
              sessionIds: plan.sessionIds,
              now: Date.now(),
            });
            this.db.exec("commit");
          } catch (error) {
            if (this.db.isTransaction) this.db.exec("rollback");
            throw error;
          } finally {
            this.db.exec("pragma foreign_keys = on");
          }
          // 每批提交后立即释放同库写锁；测试观察点在锁外暂停复制，
          // 此时其他会话可正常读写，副本因会话行未发布而不可见。
          if (this.onForkCopyBatch) {
            await this.onForkCopyBatch({
              index: batchIndex,
              kind: plan.hasCheckpoints && !plan.hasMessages ? "checkpoint" : "messages",
              sessionIds: plan.sessionIds,
            });
          }
          batchIndex += 1;
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        plans.length = 0;
      };
      // 主消息边拉边暂存：每形成一批完整计划即落盘并清空，避免计划闭包随历史增长；
      // 尾批在循环结束后统一 flush，故障注入点保持在主消息轮完成之后。
      for await (const message of primaryMessages) {
        if (message.info.sessionID !== child.id) throw new Error("Invalid fork message owner");
        collectForkBundleStreamCheck(streamCheck, message);
        enqueueMessageItem(message, bundle.copySources);
        if (plans.length > 0) {
          await writeStagingPlans();
        }
      }
      await writeStagingPlans();
      // 引用闭合复核在尾批落盘后、子代理与发布前执行；不闭合时整图不发布，
      // 已暂存行由下方失败收尾统一清理（清单 #18）。
      finishForkBundleStreamCheck(streamCheck, bundle);
      this.maybeThrowForkCommitFault("afterMessages");

      // 子代理副本：结构与来源证明校验（只读）在前，历史与检查点载荷随后暂存。
      const planSubagentFork = (
        copy: NonNullable<ForkCommitBundle["subagentForks"]>[number],
        parentSessionId: string,
      ): void => {
        const physicalChildId = String(copy.child.id);
        if (physicalChildId === copy.sourceChildSessionId || copiedChildren.has(physicalChildId)) {
          throw new Error(
            `Fork subagent must have an independent child identity: ${copy.sourceAgentId}`,
          );
        }
        copiedChildren.add(physicalChildId);
        if (
          copy.child.taskType !== "subagent_child" ||
          String(copy.child.parentID) !== parentSessionId
        ) {
          throw new Error(`Fork subagent ownership is invalid: ${copy.sourceAgentId}`);
        }
        // 占用校验只读预检；发布事务内复验，防止阶段间隙被并发绑定。
        const existingAgent = this.db
          .prepare("select child_session_id from subagent_identity where agent_id = ?")
          .get(copy.agentId) as { child_session_id: string } | undefined;
        if (existingAgent && existingAgent.child_session_id !== physicalChildId) {
          throw new Error(`Fork subagent identity is already bound: ${copy.agentId}`);
        }
        const sourceIdentity = this.db
          .prepare("select child_session_id from subagent_identity where agent_id = ?")
          .get(copy.sourceAgentId) as { child_session_id: string } | undefined;
        if (!sourceIdentity || sourceIdentity.child_session_id !== copy.sourceChildSessionId) {
          throw new Error(`Fork source agent ownership cannot be proven: ${copy.sourceAgentId}`);
        }
        for (const item of copy.history) {
          if (String(item.info.sessionID) !== physicalChildId) {
            throw new Error(`Fork subagent snapshot is not child-local: ${copy.sourceAgentId}`);
          }
          enqueueMessageItem(item);
        }
        const sourceCheckpointRow = this.db
          .prepare(
            "select * from subagent_fork_checkpoint where checkpoint_id = ? and child_session_id = ?",
          )
          .get(
            copy.sourceCheckpointId ?? copy.checkpointId,
            copy.sourceChildSessionId,
          ) as unknown as
          | Parameters<typeof subagentForkIsolationRepository.saveCheckpoint>[1]
          | undefined;
        if (!sourceCheckpointRow) {
          throw new Error(
            `Fork lacks a proven immutable subagent checkpoint: ${copy.sourceAgentId}`,
          );
        }
        const sourceGraph = subagentForkIsolationRepository.resolveCheckpointGraph(this.db, {
          parentSessionId: copy.sourceParentSessionId,
          boundaryMessageId: copy.boundaryMessageId,
        });
        if (
          !sourceGraph.children.some(
            (item) =>
              item.checkpoint.checkpointId === (copy.sourceCheckpointId ?? copy.checkpointId),
          )
        ) {
          throw new Error(
            `Fork source checkpoint is outside the historical boundary: ${copy.sourceAgentId}`,
          );
        }
        const checkpointPayload = JSON.stringify({
          agentType: copy.agentType,
          profile: copy.profile,
          entries: copy.entries,
          aliases: copy.aliases ?? [],
          history: copy.history,
        });
        pushItem({
          sessionId: physicalChildId,
          bytes: Buffer.byteLength(checkpointPayload),
          rows: 1,
          isCheckpoint: true,
          op: () => {
            this.db
              .prepare(
                `insert into subagent_fork_checkpoint
                (checkpoint_id,parent_session_id,agent_id,child_session_id,parent_tool_call_id,boundary_message_id,payload_json,message_ids_json,time_created)
                values (?,?,?,?,?,?,?,?,?)`,
              )
              .run(
                `fork:${commandFact.sourceCommandId}:${copy.checkpointId}`,
                parentSessionId,
                copy.agentId,
                physicalChildId,
                copy.parentToolCallId,
                copy.boundaryMessageId,
                checkpointPayload,
                JSON.stringify(copy.history.map((item) => String(item.info.id))),
                copy.child.time?.created ?? Date.now(),
              );
          },
        });
        plannedCopies.push({
          copy,
          parentSessionId,
          checkpointPayload,
          childTime: copy.child.time?.created ?? Date.now(),
        });
        for (const nested of copy.children ?? []) planSubagentFork(nested, physicalChildId);
      };
      for (const copy of bundle.subagentForks ?? []) {
        planSubagentFork(copy, String(child.id));
      }
      await writeStagingPlans();
      this.maybeThrowForkCommitFault("afterEntries");

      // ── 阶段 C（最终短写事务）：复验命令事实并原子发布整图 ──
      // 发布只写会话行、条目、身份/别名、目标克隆、输入与命令事实这些小行；
      // 载荷已在阶段 B 落库，本事务不得重新搬运整份正文。
      let loserFact: Awaited<ReturnType<typeof sessionEntryRepository.sessionEntries>>[number];
      this.db.exec("begin immediate");
      try {
        const publishedFact = sessionEntryRepository
          .sessionEntries(this.db, {
            sessionID: child.parentID,
            type: "v4/command_fact",
          })
          .find((entry) => entry.id === entryId);
        if (publishedFact) {
          // 竞争失败方：获胜副本已发布，自身暂存行在事务外清理后返回获胜副本。
          loserFact = publishedFact;
          this.db.exec("commit");
        } else {
          const persistedChild = sessionRepository.createSession(this.db, child);
          if (bundle.goal) {
            cloneSessionTargetForFork(this.db, {
              source: bundle.goal.source,
              sessionID: child.id,
              status: bundle.goal.status,
            });
          }
          this.maybeThrowForkCommitFault("afterGoal");
          for (const entry of bundle.entries) {
            sessionEntryRepository.saveSessionEntry(this.db, entry);
          }
          for (const planned of plannedCopies) {
            const copy = planned.copy;
            const physicalChildId = String(copy.child.id);
            const existingAgent = this.db
              .prepare("select child_session_id from subagent_identity where agent_id = ?")
              .get(copy.agentId) as { child_session_id: string } | undefined;
            if (existingAgent && existingAgent.child_session_id !== physicalChildId) {
              throw new Error(`Fork subagent identity is already bound: ${copy.agentId}`);
            }
            sessionRepository.createSession(this.db, copy.child);
            const identity: SubagentIdentityBinding = {
              agentId: copy.agentId,
              childSessionId: physicalChildId,
              agentType: copy.agentType,
              profile: copy.profile,
              workspaceIdentity: copy.child.workspaceID
                ? String(copy.child.workspaceID)
                : undefined,
              workspaceRoot: copy.child.directory,
              contextResetGeneration: 0,
            };
            subagentIdentityRepository.saveSubagentIdentity(this.db, identity);
            for (const alias of new Set([copy.sourceAgentId, ...(copy.aliases ?? [])])) {
              subagentForkIsolationRepository.saveAlias(
                this.db,
                planned.parentSessionId,
                alias,
                copy.agentId,
                physicalChildId,
                copy.checkpointId,
              );
            }
          }
          for (const [sessionId, touched] of lastTouched) {
            sessionRepository.touchSession(this.db, sessionId as SessionId, touched);
          }
          if (initialInput) {
            sessionInputRepository.saveSessionInput(this.db, initialInput);
          }
          this.maybeThrowForkCommitFault("afterInput");
          const now = Date.now();
          sessionEntryRepository.saveSessionEntry(this.db, {
            id: entryId,
            sessionID: child.parentID,
            type: "v4/command_fact",
            time: { created: now, updated: now },
            data: {
              source: "child",
              ack: commandFact.ack,
              metadata: commandFact.metadata,
            },
          });
          this.maybeThrowForkCommitFault("afterCommandFact");
          this.maybeThrowForkCommitFault("beforeCommit");
          forkCopyJobRepository.finishForkCopyJob(this.db, jobHandle);
          this.db.exec("commit");
          return persistedChild;
        }
      } catch (error) {
        this.db.exec("rollback");
        throw error;
      }
      try {
        this.abortForkCopyJobOrThrow(jobHandle);
      } catch {
        // 竞争失败方的作业可能已被 TTL 接管方清走；残留由接管方按清单负责。
      }
      return this.verifyPublishedForkBundle(
        bundle,
        entryId,
        commandFact.sourceCommandId,
        loserFact,
      );
    } catch (error) {
      // 任何阶段失败都不留下可访问半成品：清空本作业全部暂存行与账本行。
      // 作业已被接管（TTL 过期）时容忍清理失败——接管方已按清单清走本方暂存行，
      // 保留原始错误向上传递。
      try {
        this.abortForkCopyJobOrThrow(jobHandle);
      } catch {
        /* 作业已归接管方所有，残留由接管方清理。 */
      }
      throw error;
    }
  }

  /** 在独立短事务里清理本作业的暂存残留；这是失败路径的唯一收尾出口。 */
  private abortForkCopyJobOrThrow(jobHandle: {
    sourceCommandId: string;
    ownerToken: string;
  }): void {
    this.db.exec("begin immediate");
    try {
      forkCopyJobRepository.abortForkCopyJob(this.db, jobHandle);
      this.db.exec("commit");
    } catch (error) {
      this.db.exec("rollback");
      throw error;
    }
  }

  /** 幂等重放/竞争失败共用：校验已发布事实的子代理树与请求一致，返回获胜副本。 */
  private verifyPublishedForkBundle(
    bundle: ForkCommitBundle,
    entryId: string,
    sourceCommandId: string,
    fact: Awaited<ReturnType<typeof sessionEntryRepository.sessionEntries>>[number],
  ): SessionInfo {
    const existingChildId = forkChildSessionId(fact);
    if (!existingChildId) throw new Error(`Fork bundle command fact is corrupt: ${entryId}`);
    const existingChild = sessionRepository.getSession(this.db, existingChildId);
    if (!existingChild) throw new Error(`Fork bundle command fact is corrupt: ${entryId}`);
    const existingForks = Array.isArray(bundle.subagentForks) ? bundle.subagentForks : [];
    for (const fork of existingForks) {
      const persisted = this.db
        .prepare(
          "select child_session_id, agent_id from subagent_fork_checkpoint where checkpoint_id = ?",
        )
        .get(`fork:${sourceCommandId}:${fork.checkpointId}`) as
        | { child_session_id: string; agent_id: string }
        | undefined;
      const persistedAliases = persisted
        ? (this.db
            .prepare(
              "select historical_agent_id, child_session_id from subagent_fork_alias where parent_session_id = ? and physical_agent_id = ?",
            )
            .all(String(existingChildId), fork.agentId) as unknown as {
            historical_agent_id: string;
            child_session_id: string;
          }[])
        : [];
      const expectedAliases = new Set([fork.sourceAgentId, ...(fork.aliases ?? [])]);
      if (
        !persisted ||
        persisted.child_session_id !== String(fork.child.id) ||
        persisted.agent_id !== fork.agentId ||
        [...expectedAliases].some(
          (alias) =>
            !persistedAliases.some(
              (row) =>
                row.historical_agent_id === alias &&
                row.child_session_id === persisted.child_session_id,
            ),
        )
      ) {
        throw new Error(
          `Fork bundle idempotent replay has a conflicting subagent tree: ${fork.sourceAgentId}`,
        );
      }
    }
    return existingChild;
  }

  async commitSharedContextImportBundle(
    bundle: SharedContextImportCommitBundle,
  ): Promise<SessionInfo> {
    this.throwBeforeWrite();
    const { session, contextMessage, provenance } = bundle;
    if (
      String(contextMessage.info.sessionID) !== String(session.id) ||
      String(provenance.sessionID) !== String(session.id) ||
      // session_entry.id 是全库主键，saveSessionEntry 的 on conflict(id)
      // 会把 session_id 改绑到后写入者。provenance id 若不含 session 命名空间，同一个
      // share 导入到第二个会话时会夺走第一个会话的条目（旧会话 transcript 静默丢失）。
      // 这里在唯一写入口做守卫，覆盖所有调用方，而不是只修某一个构造点。
      !provenance.id.includes(String(session.id)) ||
      contextMessage.info.role !== "user" ||
      contextMessage.info.visibility !== "model-only" ||
      contextMessage.info.source !== "shared_context"
    ) {
      throw new Error("Shared context import bundle identity is invalid");
    }
    this.db.exec("begin immediate");
    try {
      const existing = sessionRepository.getSession(this.db, session.id);
      if (existing) {
        const entry = sessionEntryRepository
          .sessionEntries(this.db, { sessionID: session.id, type: provenance.type })
          .find((candidate) => candidate.id === provenance.id);
        if (!entry) throw new Error("Shared context import session is incomplete");
        this.db.exec("commit");
        return existing;
      }
      const persisted = sessionRepository.createSession(this.db, session);
      await messageRepository.saveMessage(this.db, contextMessage.info);
      for (const part of contextMessage.parts) {
        await messageRepository.savePart(this.db, part);
      }
      sessionEntryRepository.saveSessionEntry(this.db, provenance);
      this.db.exec("commit");
      return persisted;
    } catch (error) {
      this.db.exec("rollback");
      throw error;
    }
  }

  async transitionSharedContextImport(input: SharedContextImportTransition): Promise<boolean> {
    this.throwBeforeWrite();
    this.db.exec("begin immediate");
    try {
      const entry = sessionEntryRepository
        .sessionEntries(this.db, { sessionID: input.sessionID, type: "v4/shared_context_import" })
        .find((candidate) => {
          const data = candidate.data;
          return Boolean(
            data &&
            typeof data === "object" &&
            !Array.isArray(data) &&
            (data as Record<string, unknown>).contextId === input.contextId,
          );
        });
      if (!entry) {
        this.db.exec("rollback");
        return false;
      }
      const data = entry.data as Record<string, unknown>;
      const expected = Array.isArray(input.expectedStatus)
        ? input.expectedStatus
        : [input.expectedStatus];
      if (!expected.includes(data.status as SharedContextImportTransition["status"])) {
        this.db.exec("rollback");
        return false;
      }
      sessionEntryRepository.saveSessionEntry(this.db, {
        ...entry,
        time: { ...entry.time, updated: Date.now() },
        data: {
          ...data,
          status: input.status,
          ...(input.sourceId ? { sourceId: input.sourceId } : {}),
        },
      });
      // 点查 metadata.contextId 对应消息再改状态，不再全量 messages() 后 find
      // （入口清单 #6，超大会话治理）；仍在同一 immediate 事务内，语义不变。
      const contextMessageId = await messageRepository.findMessageIdByMetadataValue(this.db, {
        sessionID: input.sessionID,
        key: "contextId",
        value: input.contextId,
      });
      if (contextMessageId) {
        const contextMessage = await messageRepository.messageWithParts(this.db, {
          sessionID: input.sessionID,
          messageID: contextMessageId as MessageId,
        });
        if (contextMessage) {
          await messageRepository.saveMessage(this.db, {
            ...contextMessage.info,
            metadata: {
              ...(contextMessage.info.metadata ?? {}),
              sharedContextStatus: input.status,
            },
          });
        }
      }
      this.db.exec("commit");
      return true;
    } catch (error) {
      this.db.exec("rollback");
      throw error;
    }
  }

  async updateSession(input: UpdateSessionInput): Promise<SessionInfo> {
    this.throwBeforeWrite();
    return sessionRepository.updateSession(this.db, input);
  }

  async getSession(sessionID: SessionId): Promise<SessionInfo | null> {
    return sessionRepository.getSession(this.db, sessionID);
  }

  async listSessions(input: ListSessionsInput = {}): Promise<SessionInfo[]> {
    // 会话列表枚举（含全量扫描）登记经只读旁路执行，避免同步查询占住主连接
    // 事件循环；内存库没有旁路时回落主连接。getSession 点读不迁移：它在
    // 快照装配热路径上，逐次起工作线程的成本大于同步点查收益。
    // 见 docs/specs/database-execution-governance.md（首批独立读）。
    if (!canOpenHistoryReadLane(this.dbPath)) {
      return sessionRepository.listSessions(this.db, input);
    }
    const result = await this.runIsolatedHistoryJob({ kind: "listSessions", input });
    return result.kind === "listSessions" ? result.output : [];
  }

  async setSessionLastTurnPlanCard(input: {
    sessionID: SessionId;
    lastTurnHasPlanCard: boolean;
  }): Promise<void> {
    this.throwBeforeWrite();
    sessionRepository.setSessionLastTurnPlanCard(this.db, input);
  }

  async setSessionTimelineActivityAt(input: {
    sessionID: SessionId;
    timelineActivityAt: number;
  }): Promise<void> {
    this.throwBeforeWrite();
    sessionRepository.setSessionTimelineActivityAt(this.db, input);
  }

  async claimLegacySessionWorkspace(input: ClaimLegacySessionWorkspaceInput): Promise<number> {
    this.throwBeforeWrite();
    return sessionRepository.claimLegacySessionWorkspace(this.db, input);
  }

  async repairLegacyRemoteSessionWorkspace(
    input: RepairLegacyRemoteSessionWorkspaceInput,
  ): Promise<boolean> {
    this.throwBeforeWrite();
    return sessionRepository.repairLegacyRemoteSessionWorkspace(this.db, input);
  }

  async repairRemoteSessionPaths(input: RepairRemoteSessionPathsInput): Promise<boolean> {
    this.throwBeforeWrite();
    return sessionRepository.repairRemoteSessionPaths(this.db, input);
  }

  async saveMessage(
    input: MessageInfo,
    copyFrom?: Parameters<SessionStorePort["saveMessage"]>[1],
  ): Promise<void> {
    this.throwBeforeWrite();
    return messageRepository.saveMessage(this.db, input, copyFrom);
  }

  async removeMessage(input: { sessionID: SessionId; messageID: MessageId }): Promise<void> {
    this.throwBeforeWrite();
    return messageRepository.removeMessage(this.db, input);
  }

  async savePart(
    input: MessagePart,
    copyFrom?: Parameters<SessionStorePort["savePart"]>[1],
  ): Promise<void> {
    this.throwBeforeWrite();
    return messageRepository.savePart(this.db, input, copyFrom);
  }

  async removePart(input: {
    sessionID: SessionId;
    messageID: MessageId;
    partID: PartId;
  }): Promise<void> {
    this.throwBeforeWrite();
    return messageRepository.removePart(this.db, input);
  }

  async messageWithParts(input: {
    sessionID: SessionId;
    messageID: MessageId;
  }): Promise<MessageWithParts | null> {
    return messageRepository.messageWithParts(this.db, input);
  }

  async messages(input: { sessionID: SessionId }): Promise<MessageWithParts[]> {
    return messageRepository.messages(this.db, input);
  }

  // 超大会话治理窄读委托（入口清单 #3/#6/#7/#8/#10/#11）：同步直连仓储，
  // 与 messages() 同形态；调用方禁止再用 messages() 全量后筛选。
  async messagesPage(
    input: Parameters<NonNullable<SessionStorePort["messagesPage"]>>[0],
  ): Promise<MessageWithParts[]> {
    return messageRepository.messagesPage(this.db, input);
  }

  async orderedMessageIds(
    input: Parameters<NonNullable<SessionStorePort["orderedMessageIds"]>>[0],
  ): Promise<string[]> {
    return messageRepository.orderedMessageIds(this.db, input);
  }

  async sessionIndexFacts(
    input: Parameters<NonNullable<SessionStorePort["sessionIndexFacts"]>>[0],
  ): Promise<SessionIndexFacts> {
    return messageRepository.sessionIndexFacts(this.db, input);
  }

  async sessionSnapshotDerivedFacts(
    input: Parameters<NonNullable<SessionStorePort["sessionSnapshotDerivedFacts"]>>[0],
  ): Promise<SessionSnapshotDerivedFacts> {
    return messageRepository.sessionSnapshotDerivedFacts(this.db, input);
  }

  async compactionParts(
    input: Parameters<NonNullable<SessionStorePort["compactionParts"]>>[0],
  ): Promise<CompactionPart[]> {
    return messageRepository.compactionParts(this.db, input);
  }

  async findUserMessageIdBySourceCommandId(
    input: Parameters<NonNullable<SessionStorePort["findUserMessageIdBySourceCommandId"]>>[0],
  ): Promise<string | null> {
    return messageRepository.findUserMessageIdBySourceCommandId(this.db, input);
  }

  async findMessageIdByMetadataValue(
    input: Parameters<NonNullable<SessionStorePort["findMessageIdByMetadataValue"]>>[0],
  ): Promise<string | null> {
    return messageRepository.findMessageIdByMetadataValue(this.db, input);
  }

  async hasVisibleRealUserMessageAmong(
    input: Parameters<NonNullable<SessionStorePort["hasVisibleRealUserMessageAmong"]>>[0],
  ): Promise<boolean> {
    return messageRepository.hasVisibleRealUserMessageAmong(this.db, input);
  }

  async sessionMessageCounts(input: { sessionIDs: SessionId[] }): Promise<Record<string, number>> {
    return messageRepository.sessionMessageCounts(this.db, input);
  }

  async sourceCommandIdFacts(input: { sessionID: SessionId }) {
    return messageRepository.sourceCommandIdFacts(this.db, input);
  }

  async historyTextMessages(input: {
    sessionIDs: SessionId[];
  }): Promise<Record<string, MessageWithParts[]>> {
    // 跨会话正文批量读登记经只读旁路：全量取文本片段的同步扫描此前直接
    // 压在主连接上；内存库回落主连接。见 docs/specs/database-execution-governance.md（首批独立读）。
    if (!canOpenHistoryReadLane(this.dbPath)) {
      return messageRepository.historyTextMessages(this.db, input);
    }
    const result = await this.runIsolatedHistoryJob({ kind: "historyTextMessages", input });
    return result.kind === "historyTextMessages" ? result.output : {};
  }

  async historyTextPage(
    input: Parameters<NonNullable<SessionStorePort["historyTextPage"]>>[0],
  ): Promise<HistoryTextPageFacts> {
    // 与 historyTextMessages 同登记：文件库走只读旁路，内存库回落主连接。
    if (!canOpenHistoryReadLane(this.dbPath)) {
      return messageRepository.historyTextPage(this.db, input);
    }
    const result = await this.runIsolatedHistoryJob({ kind: "historyTextPage", input });
    if (result.kind !== "historyTextPage") {
      throw new Error("HistoryTextPage isolated job returned a mismatched result");
    }
    return result.output;
  }

  async runIsolatedHistoryJob(
    job: IsolatedHistoryJob,
    options?: IsolatedHistoryJobOptions,
  ): Promise<IsolatedHistoryJobResult> {
    // :memory: 第二条连接读不到同一份库，旁路只服务文件库。
    if (!canOpenHistoryReadLane(this.dbPath)) {
      return runIsolatedHistoryQuery(this, job, { signal: options?.signal });
    }
    return this.historyReadLane.enqueue(job, options?.signal);
  }

  async saveSessionEntry(input: SessionEntryInfo): Promise<void> {
    this.throwBeforeWrite();
    return sessionEntryRepository.saveSessionEntry(this.db, input);
  }

  async sessionEntries(input: {
    sessionID: SessionId;
    type?: SessionEntryType | string;
  }): Promise<SessionEntryInfo[]> {
    return sessionEntryRepository.sessionEntries(this.db, input);
  }

  // ── session_input 账本──

  async saveSessionInput(input: {
    id: string;
    sessionID: SessionId;
    kind: string;
    delivery: SessionInputDelivery;
    payload: { text: string; [key: string]: unknown };
  }): Promise<void> {
    this.throwBeforeWrite();
    return sessionInputRepository.saveSessionInput(this.db, input);
  }

  async commitPermissionFullAccess(
    input: Parameters<NonNullable<SessionStorePort["commitPermissionFullAccess"]>>[0],
  ): Promise<void> {
    this.throwBeforeWrite();
    return permissionFullAccessRepository.commitPermissionFullAccess(this.db, input);
  }

  async updateSessionInputs(
    input: Parameters<NonNullable<SessionStorePort["updateSessionInputs"]>>[0],
  ): Promise<void> {
    this.throwBeforeWrite();
    return sessionInputRepository.updateSessionInputs(this.db, input);
  }

  async promoteSessionInput(input: {
    id: string;
    sessionID: SessionId;
    message: MessageInfo;
    parts: MessagePart[];
    timelineActivityAt?: number;
  }): Promise<{ skippedSharedContextIds: string[] }> {
    this.throwBeforeWrite();
    return sessionInputRepository.promoteSessionInput(this.db, input);
  }

  async markSessionInputPromoted(input: {
    id: string;
    sessionID: SessionId;
    promotedMessageID: MessageId;
  }): Promise<void> {
    this.throwBeforeWrite();
    return sessionInputRepository.markSessionInputPromoted(this.db, input);
  }

  async settleSessionInput(input: {
    id: string;
    sessionID: SessionId;
    status: "cancelled" | "discarded" | "failed";
    reason?: string;
  }): Promise<void> {
    this.throwBeforeWrite();
    return sessionInputRepository.settleSessionInput(this.db, input);
  }

  async listSessionInputs(input: {
    sessionID: SessionId;
    status?: SessionInputStatus;
  }): Promise<SessionInputRecord[]> {
    return sessionInputRepository.listSessionInputs(this.db, input);
  }

  async getSessionInputById(id: string): Promise<SessionInputRecord | null> {
    return sessionInputRepository.getSessionInputById(this.db, id);
  }

  async readTodos(input: { sessionID: SessionId }): Promise<TodoItem[]> {
    return todoRepository.readTodos(this.db, input);
  }

  async updateTodos(input: { sessionID: SessionId; todos: TodoItem[] }): Promise<void> {
    this.throwBeforeWrite();
    return todoRepository.updateTodos(this.db, input);
  }

  async readTarget(input: { sessionID: SessionId }): Promise<SessionGoal | null> {
    return readSessionTarget(this.db, input);
  }

  async setTarget(input: {
    objective: string;
    sessionID: SessionId;
    status?: GoalStatus;
    tokenBudget?: number | null;
  }): Promise<SessionGoal> {
    return setSessionTarget(this.db, {
      objective: input.objective,
      sessionID: input.sessionID,
      status: input.status ?? "active",
      tokenBudget: input.tokenBudget,
    });
  }

  async cloneTargetForFork(input: {
    source: SessionGoal;
    sessionID: SessionId;
    status?: GoalStatus;
  }): Promise<SessionGoal> {
    this.throwBeforeWrite();
    return cloneSessionTargetForFork(this.db, {
      source: input.source,
      sessionID: input.sessionID,
      status: input.status ?? input.source.status,
    });
  }

  async createTarget(input: {
    objective: string;
    sessionID: SessionId;
    tokenBudget?: number | null;
  }): Promise<SessionGoal | null> {
    return createSessionTarget(this.db, input);
  }

  async updateTargetStatus(input: {
    sessionID: SessionId;
    status: GoalStatus;
  }): Promise<SessionGoal | null> {
    return updateSessionTargetStatus(this.db, input);
  }

  async startTargetRun(input: {
    sessionID: SessionId;
    targetID: string;
    inputID: string;
    startedAtMs: number;
  }): Promise<SessionGoal | null> {
    return startSessionTargetRun(this.db, input);
  }

  async heartbeatTargetRun(input: {
    sessionID: SessionId;
    targetID: string;
    inputID: string;
    seenAtMs: number;
  }): Promise<SessionGoal | null> {
    return heartbeatSessionTargetRun(this.db, input);
  }

  async finishTargetRun(input: {
    sessionID: SessionId;
    targetID: string;
    inputID: string;
    endedAtMs: number;
    status?: GoalStatus;
    tokensUsedDelta?: number;
  }): Promise<SessionGoal | null> {
    return finishSessionTargetRun(this.db, input);
  }

  async recoverInterruptedTargetRun(input: { sessionID: SessionId }): Promise<SessionGoal | null> {
    return recoverInterruptedSessionTargetRun(this.db, input);
  }

  async recoverOrphanedActiveTarget(input: { sessionID: SessionId }): Promise<SessionGoal | null> {
    return recoverOrphanedActiveSessionTarget(this.db, input);
  }

  async accountTargetUsage(input: {
    sessionID: SessionId;
    targetID: string;
    tokensUsedDelta?: number;
    timeUsedSecondsDelta?: number;
  }): Promise<SessionGoal | null> {
    return accountSessionTargetUsage(this.db, input);
  }

  async updateTargetSummaryTitle(input: {
    sessionID: SessionId;
    targetID: string;
    summaryTitle: string;
  }): Promise<SessionGoal | null> {
    return updateSessionTargetSummaryTitle(this.db, input);
  }

  async clearTarget(input: { sessionID: SessionId }): Promise<boolean> {
    return clearSessionTarget(this.db, input);
  }

  async recordModelUsage(input: ModelUsageRecord): Promise<void> {
    return usageRepository.recordModelUsage(this.db, input);
  }

  async upsertTurnUsage(input: TurnUsageRecord): Promise<void> {
    return usageRepository.upsertTurnUsage(this.db, input);
  }

  async upsertToolUsage(input: ToolUsageRecord): Promise<void> {
    return usageRepository.upsertToolUsage(this.db, input);
  }

  async pruneUsage(input?: { beforeTime?: number }): Promise<void> {
    return usageRepository.pruneUsage(this.db, input);
  }

  async queryAppUsage(input: AppUsageQueryInput): Promise<AppUsageQueryResult> {
    return usageRepository.queryAppUsage(this.db, input);
  }

  async queryTaskUsage(input: TaskUsageQueryInput): Promise<TaskUsageQueryResult> {
    return usageRepository.queryTaskUsage(this.db, input);
  }

  async recordInputHistory(input: {
    projectID: ProjectId;
    sessionID?: SessionId;
    text: string;
    attachments?: InputHistoryAttachment[];
    kind: InputHistoryKind;
    time?: { created?: number };
  }): Promise<InputHistoryEntry | null> {
    return inputHistoryRepository.recordInputHistory(this.db, input);
  }

  async recallPreviousInputHistory(input: {
    projectID: ProjectId;
    skip?: number;
  }): Promise<InputHistoryEntry | null> {
    return inputHistoryRepository.recallPreviousInputHistory(this.db, input);
  }

  async getProjectPermission(projectID: ProjectId): Promise<PermissionRuleset | null> {
    return localSettingsRepository.getProjectPermission(this.db, projectID);
  }

  async saveProjectPermission(input: {
    projectID: ProjectId;
    permission: PermissionRuleset;
  }): Promise<PermissionRuleset> {
    return localSettingsRepository.saveProjectPermission(this.db, input);
  }

  getProjectPermissionMode(projectID: ProjectId): CollaborationMode | null {
    return localSettingsRepository.getProjectPermissionMode(this.db, projectID);
  }

  saveProjectPermissionMode(input: {
    mode: CollaborationMode;
    projectID: ProjectId;
  }): CollaborationMode {
    return localSettingsRepository.saveProjectPermissionMode(this.db, input);
  }

  async setRevert(input: {
    sessionID: SessionId;
    revert: SessionRevert;
    summary?: { additions: number; deletions: number; files: number; diffs?: FileDiff[] };
  }): Promise<void> {
    return sessionRepository.setRevert(this.db, input);
  }

  async clearRevert(sessionID: SessionId): Promise<void> {
    return sessionRepository.clearRevert(this.db, sessionID);
  }

  async upsertScriptWorkflowDefinition(
    input: UpsertScriptWorkflowDefinitionInput,
  ): Promise<ScriptWorkflowDefinitionRecord> {
    return scriptWorkflowRunRepository.upsertScriptWorkflowDefinition(this.db, input);
  }

  async createScriptWorkflowRun(
    input: CreateScriptWorkflowRunInput,
  ): Promise<ScriptWorkflowRunRecord> {
    return scriptWorkflowRunRepository.createScriptWorkflowRun(this.db, input);
  }

  async updateScriptWorkflowRun(
    input: UpdateScriptWorkflowRunInput,
  ): Promise<ScriptWorkflowRunRecord> {
    return scriptWorkflowRunRepository.updateScriptWorkflowRun(this.db, input);
  }

  async getScriptWorkflowRun(runId: string): Promise<ScriptWorkflowRunRecord | null> {
    return scriptWorkflowRunRepository.getScriptWorkflowRun(this.db, runId);
  }

  async listScriptWorkflowRuns(input?: {
    cwd?: string;
    limit?: number;
    statuses?: readonly ScriptWorkflowRunStatus[];
  }): Promise<ScriptWorkflowRunRecord[]> {
    return scriptWorkflowRunRepository.listScriptWorkflowRuns(this.db, input);
  }

  async createScriptWorkflowActivity(
    input: CreateScriptWorkflowActivityInput,
  ): Promise<ScriptWorkflowActivityRecord> {
    return scriptWorkflowActivityRepository.createScriptWorkflowActivity(this.db, input);
  }

  async updateScriptWorkflowActivity(
    input: UpdateScriptWorkflowActivityInput,
  ): Promise<ScriptWorkflowActivityRecord> {
    return scriptWorkflowActivityRepository.updateScriptWorkflowActivity(this.db, input);
  }

  async findCachedScriptWorkflowActivity(input: {
    callPath: string;
    inputHash: string;
    runId: string;
  }): Promise<ScriptWorkflowActivityRecord | null> {
    return scriptWorkflowActivityRepository.findCachedScriptWorkflowActivity(this.db, input);
  }

  async listScriptWorkflowActivities(input: {
    runId: string;
  }): Promise<ScriptWorkflowActivityRecord[]> {
    return scriptWorkflowActivityRepository.listScriptWorkflowActivities(this.db, input);
  }

  async appendScriptWorkflowEvent(input: {
    activityId?: string;
    id: string;
    payload?: unknown;
    phase?: string;
    runId: string;
    type: string;
  }): Promise<ScriptWorkflowEventRecord> {
    return scriptWorkflowActivityRepository.appendScriptWorkflowEvent(this.db, input);
  }

  async listScriptWorkflowEvents(input: {
    limit?: number;
    runId: string;
  }): Promise<ScriptWorkflowEventRecord[]> {
    return scriptWorkflowActivityRepository.listScriptWorkflowEvents(this.db, input);
  }

  async createSessionTaskLink(input: CreateSessionTaskLinkInput): Promise<SessionTaskLinkRecord> {
    return scriptWorkflowActivityRepository.createSessionTaskLink(this.db, input);
  }

  /**
   * dynamic-workflow 执行引擎的 durable journal（dwf_* 表）。端口是同步的，所以这里返回
   * 端口对象本身而不是逐方法转发——引擎持有它、按自己的节奏读写。
   */
  workflowJournalStore(): JournalStorePort {
    this.dwfJournalStore ??= createDwfJournalStore(this.db);
    return this.dwfJournalStore;
  }

  debugMigrationIds(): string[] {
    return debugRepository.debugMigrationIds(this.db);
  }

  debugCounts(sessionID?: SessionId): SessionStoreDebugCounts {
    return debugRepository.debugCounts(this.db, sessionID);
  }
}

export function createSqliteSessionStore(
  options: SqliteSessionStoreOptions = {},
): SqliteSessionStore {
  return new SqliteSessionStore(options);
}

export function openStartupSqliteSessionStore(
  options: SqliteSessionStoreOptions = {},
): SqliteSessionStore {
  return new SqliteSessionStore(options);
}

export { getDefaultSessionDbPath };
