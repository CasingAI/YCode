import * as permissionFullAccessRepository from "./repositories/permission-full-access.js";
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
  SessionStoreDebugCounts,
  SqliteSessionStoreOptions,
} from "./options.js";
import { ensureParentDir, getDefaultSessionDbPath } from "./paths.js";
import { maybeThrowStorageFsFault } from "../fs-fault-injection.js";
import * as debugRepository from "./repositories/debug.js";
import { createDwfJournalStore } from "./repositories/dwf-journal.js";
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

function assertForkBundleChildLocal(bundle: ForkCommitBundle): void {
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
  const messageIds = new Set(bundle.messages.map((message) => String(message.info.id)));
  const assertMessage = (value: unknown, field: string) => {
    if (typeof value === "string" && !messageIds.has(value)) {
      throw new Error(`Fork bundle ${field} is not child-local: ${value}`);
    }
  };
  const targetIds = new Set<string>();
  if (bundle.goal) targetIds.add(bundle.goal.source.targetID);
  for (const message of bundle.messages) {
    if (String(message.info.sessionID) !== childId) {
      throw new Error("Fork bundle message session is not child-local");
    }
    if (message.info.role === "assistant" && !messageIds.has(String(message.info.parentID))) {
      throw new Error("Fork bundle assistant parent is not child-local");
    }
    const anchor = message.info.anchor;
    for (const id of anchor?.orderedMessageIds ?? []) {
      assertMessage(id, "anchor orderedMessageId");
    }
    assertMessage(anchor?.boundaryMessageId, "anchor boundaryMessageId");
    if (anchor?.goalBoundary?.kind === "snapshot") {
      if (String(anchor.goalBoundary.target.sessionID) !== childId) {
        throw new Error("Fork bundle anchor goal session is not child-local");
      }
      targetIds.add(anchor.goalBoundary.target.targetID);
    }
    for (const part of message.parts) {
      if (
        String(part.sessionID) !== childId ||
        String(part.messageID) !== String(message.info.id)
      ) {
        throw new Error("Fork bundle part owner is not child-local");
      }
      if (part.type === "timeline") {
        assertMessage(part.anchorMessageId, "timeline anchorMessageId");
        if (part.timelineType === "context_compaction") {
          assertMessage(part.summaryMessageId, "timeline summaryMessageId");
        }
        if (part.timelineType === "goal_verification") targetIds.add(part.targetId);
      }
      if (part.type === "compaction") {
        assertMessage(part.tail_start_id, "compaction tail_start_id");
        assertMessage(part.summaryMessageId, "compaction summaryMessageId");
        const boundary = part.compactBoundary;
        assertMessage(boundary?.lastSummarizedMessageId, "compact lastSummarizedMessageId");
        for (const id of boundary?.summaryMessageIds ?? []) {
          assertMessage(id, "compact summaryMessageId");
        }
        for (const id of boundary?.attachmentMessageIds ?? []) {
          assertMessage(id, "compact attachmentMessageId");
        }
        for (const id of boundary?.hookResultMessageIds ?? []) {
          assertMessage(id, "compact hookResultMessageId");
        }
        assertMessage(boundary?.preservedSegment?.headMessageId, "compact preserved head");
        assertMessage(boundary?.preservedSegment?.anchorMessageId, "compact preserved anchor");
        assertMessage(boundary?.preservedSegment?.tailMessageId, "compact preserved tail");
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
  if (bundle.goal && String(bundle.goal.source.sessionID) !== childId) {
    throw new Error("Fork bundle goal session is not child-local");
  }
  for (const entry of bundle.entries) {
    if (String(entry.sessionID) !== childId) {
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
    assertMessage(payload.anchorAssistantMessageId, "verifier assistant anchor");
    if (typeof payload.targetId === "string" && !targetIds.has(payload.targetId)) {
      throw new Error("Fork bundle verifier target is not child-local");
    }
  }
}

const deferredStartup = Symbol("deferredSqliteStartup");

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
  private readonly historyReadLane: HistoryReadLane;
  private dwfJournalStore?: JournalStorePort;

  constructor(options: SqliteSessionStoreOptions = {}, startupToken?: symbol) {
    this.dbPath = options.dbPath ?? getDefaultSessionDbPath();
    this.forkCommitFaultAt = options.forkCommitFaultAt;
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
    this.db.exec("begin immediate");
    try {
      const existing = sessionEntryRepository
        .sessionEntries(this.db, {
          sessionID: child.parentID,
          type: "v4/command_fact",
        })
        .find((entry) => entry.id === entryId);
      if (existing) {
        const existingChildId = forkChildSessionId(existing);
        if (!existingChildId) throw new Error(`Fork bundle command fact is corrupt: ${entryId}`);
        const existingChild = sessionRepository.getSession(this.db, existingChildId);
        if (!existingChild) throw new Error(`Fork bundle command fact is corrupt: ${entryId}`);
        const existingForks = Array.isArray(bundle.subagentForks) ? bundle.subagentForks : [];
        for (const fork of existingForks) {
          const persisted = this.db
            .prepare(
              "select child_session_id, agent_id from subagent_fork_checkpoint where checkpoint_id = ?",
            )
            .get(`fork:${commandFact.sourceCommandId}:${fork.checkpointId}`) as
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
        this.db.exec("commit");
        return existingChild;
      }

      assertForkBundleChildLocal(bundle);
      const persistedChild = sessionRepository.createSession(this.db, child);
      this.maybeThrowForkCommitFault("afterChild");
      for (const message of bundle.messages) {
        const messageSource = bundle.copySources?.messages[message.info.id];
        await messageRepository.saveMessage(
          this.db,
          message.info,
          messageSource ? { sessionID: child.parentID, id: messageSource } : undefined,
        );
        for (const part of message.parts) {
          const partSource = bundle.copySources?.parts[part.id];
          await messageRepository.savePart(
            this.db,
            part,
            partSource ? { sessionID: child.parentID, id: partSource } : undefined,
          );
        }
      }
      this.maybeThrowForkCommitFault("afterMessages");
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
      const copiedChildren = new Set<string>();
      const persistSubagentFork = async (
        copy: NonNullable<ForkCommitBundle["subagentForks"]>[number],
        parentSessionId: string,
      ): Promise<void> => {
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
        const persisted = sessionRepository.createSession(this.db, copy.child);
        for (const item of copy.history) {
          if (String(item.info.sessionID) !== physicalChildId) {
            throw new Error(`Fork subagent snapshot is not child-local: ${copy.sourceAgentId}`);
          }
          await messageRepository.saveMessage(this.db, item.info);
          for (const part of item.parts) await messageRepository.savePart(this.db, part);
        }
        for (const entry of copy.entries) {
          if (String(entry.sessionID) !== physicalChildId) {
            throw new Error(`Fork subagent entry is not child-local: ${copy.sourceAgentId}`);
          }
          sessionEntryRepository.saveSessionEntry(this.db, entry);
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
        const childTime = copy.child.time?.created ?? Date.now();
        const identity: SubagentIdentityBinding = {
          agentId: copy.agentId,
          childSessionId: physicalChildId,
          agentType: copy.agentType,
          profile: copy.profile,
          workspaceIdentity: copy.child.workspaceID ? String(copy.child.workspaceID) : undefined,
          workspaceRoot: copy.child.directory,
          contextResetGeneration: 0,
        };
        subagentIdentityRepository.saveSubagentIdentity(this.db, identity);
        const checkpointPayload = JSON.stringify({
          agentType: copy.agentType,
          profile: copy.profile,
          entries: copy.entries,
          aliases: copy.aliases ?? [],
          history: copy.history,
        });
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
            childTime,
          );
        for (const alias of new Set([copy.sourceAgentId, ...(copy.aliases ?? [])])) {
          subagentForkIsolationRepository.saveAlias(
            this.db,
            parentSessionId,
            alias,
            copy.agentId,
            physicalChildId,
            copy.checkpointId,
          );
        }
        for (const nested of copy.children ?? [])
          await persistSubagentFork(nested, physicalChildId);
        void persisted;
      };
      for (const copy of bundle.subagentForks ?? []) {
        await persistSubagentFork(copy, String(child.id));
      }
      this.maybeThrowForkCommitFault("afterEntries");
      if (initialInput) {
        await sessionInputRepository.saveSessionInput(this.db, initialInput);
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
      this.db.exec("commit");
      return persistedChild;
    } catch (error) {
      this.db.exec("rollback");
      throw error;
    }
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

  async historyTextMessages(
    input: { sessionIDs: SessionId[] },
  ): Promise<Record<string, MessageWithParts[]>> {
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
