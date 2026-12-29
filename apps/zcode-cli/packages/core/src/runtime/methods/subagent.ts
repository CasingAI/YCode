/* eslint-disable max-lines -- subagent runtime wiring 集中衔接 child runtime、tool pool、权限、MCP 与 activity watchdog，拆分需单独迁移。 */
import { RESPOND_TO_COORDINATOR_TOOL_NAME } from "@zcode/contracts";
import type { SubagentExecutionFence, SubagentRunOptions } from "@zcode/contracts";
import {
  defaultScheduler,
  PermissionService,
  defaultPermissionConfig,
  buildExploreAllowedTools,
  buildExploreAgentPrompt,
  createExploreSubagentPort,
  createCoreError,
  CoreErrorType,
  SessionEventType,
} from "../deps.js";
import type {
  ExploreSubagentRuntimeRequest,
  McpConnectionSnapshot,
  McpPort,
  Model,
  ModelSelection,
  SkillContent,
  SkillLoadOutcome,
  SkillOperationOptions,
  SkillPort,
  SubagentPort,
} from "../deps.js";
import { AgentRuntime } from "../agent-runtime.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { cloneModelSelection } from "../model-selection.js";
import { resolveSubagentSessionModel } from "../helpers/subagent-session-model.js";
import { persistRuntimeModelSelection } from "./turn-model.js";
import { persistSessionModelGroupState } from "./session-model-group.js";
import type { AgentRuntimeConfig, AgentRuntimeDeps } from "../types.js";
import { toMcpToolName } from "../../mcp/index.js";
import { createBorrowedSubagentMcpAccess } from "../../subagent/borrowed-mcp-port.js";
import { createSubagentMessageSink } from "../../subagent/message-steering.js";
import {
  extractRequiredMcpServerNames,
  matchesRequiredMcpServer,
} from "../../subagent/mcp-config.js";
import { mirrorSubagentToolEvent } from "../../subagent/tool-event-mirror.js";
import { isBuiltInExploreAgentProfile } from "../../subagent/profile.js";
import {
  canDelegateSubagentBrowserUse,
  issueSubagentBrowserGrant,
} from "../../subagent/browser-delegation.js";
import {
  buildSubagentChildDisallowRules,
  filterSubagentChildToolNames,
} from "../../subagent/tool-policy.js";
import { isSubagentDispatchToolName } from "../../tool/compat.js";
import { resolveEmbeddedSearchBranchCapability } from "../../embedded-search/capability.js";
import { getSessionShellEnvironment } from "./session-shell-environment.js";
import { deriveChildClientPorts } from "../helpers/child-client-ports.js";
import { createCoordinatorResponsePort } from "../../subagent/coordinator-response.js";
import { isStaleBranchRuntimeTaskEvent } from "./runtime-command-generation.js";
import { loadPersistentAgentMemory } from "../../subagent/persistent-memory.js";
import {
  createOfficialCuaPolicy,
  SUBAGENT_COMPUTER_USE_UNAVAILABLE_CODE,
  SUBAGENT_COMPUTER_USE_UNAVAILABLE_MESSAGE,
  type OfficialCuaPolicy,
} from "../../subagent/computer-use-policy.js";
import { computeOfficialCuaServerNames } from "./mcp.js";

export function createDefaultSubagentPort(
  this: AgentRuntimeInternal,
  deps: AgentRuntimeDeps,
): SubagentPort | undefined {
  if (this.config.subagents?.enabled === false) {
    return undefined;
  }

  return createExploreSubagentPort({
    logger: this.logger,
    inactivityTimeoutMs: this.config.subagents?.inactivityTimeoutMs,
    outputRootDir: this.config.subagents?.outputRootDir,
    profiles: this.config.subagents?.profiles,
    builtInModelSelectionOverrides: this.config.subagents?.builtInModelSelectionOverrides,
    builtInModelGroupIntentOverrides: this.config.subagents?.builtInModelGroupIntentOverrides,
    runtimeTaskRegistry: this.runtimeTaskRegistry,
    emitParentEvent: async (event, traceContext) => {
      if (isStaleBranchRuntimeTaskEvent(this, event)) return;
      await this.appendEvent(event, traceContext);
    },
    // 失败/取消终态没有 TurnResult，只能回读子会话已落库事件取回真实用量。
    // child runtime 与父共用同一个 eventStore，按 childSessionId 读取不会串到父会话。
    // 源端按类型窄查（清单 E5）：消费者只统计 TurnComplete（工具次数）、
    // ModelStreaming（推理时长）与 SubagentStopped（嵌套合计）三类事件；
    // 缺窄查能力时统计不可用，返回空数组走既有「无统计」降级，不回落整包。
    readChildSessionEvents: async (childSessionId) => {
      if (!this.eventStore.eventsByType) return [];
      return this.eventStore.eventsByType({
        sessionID: childSessionId,
        types: [
          SessionEventType.TurnComplete,
          SessionEventType.ModelStreaming,
          SessionEventType.SubagentStopped,
        ],
      });
    },
    // live registry 为空时（父进程重启、切换 Parent Runtime）唯一的身份找回入口。
    // 宿主没实现持久化身份时返回 null，退化成只认 live registry。
    resolveSubagentIdentity: this.sessionStore?.resolveSubagentIdentity
      ? (agentId) => this.sessionStore!.resolveSubagentIdentity!(agentId)
      : undefined,
    resolveSubagentForkAlias: this.sessionStore?.resolveSubagentForkAlias
      ? (parentSessionId, agentId) =>
          this.sessionStore!.resolveSubagentForkAlias!(parentSessionId, agentId)
      : undefined,
    acquireExecutionClaim: this.sessionStore?.acquireSubagentExecutionClaim
      ? (input) => this.sessionStore!.acquireSubagentExecutionClaim!(input)
      : undefined,
    initializeSubagentFirstExecution: this.sessionStore?.initializeSubagentFirstExecution
      ? (init) => this.sessionStore!.initializeSubagentFirstExecution!(init)
      : undefined,
    releaseExecutionClaim: this.sessionStore?.releaseSubagentExecutionClaim
      ? (input) => this.sessionStore!.releaseSubagentExecutionClaim!(input)
      : undefined,
    renewExecutionClaim: this.sessionStore?.renewSubagentExecutionClaim
      ? (input) => this.sessionStore!.renewSubagentExecutionClaim!(input)
      : undefined,
    validateExecutionClaim: this.sessionStore?.releaseSubagentExecutionClaim
      ? async (fence) => {
          const valid = await this.sessionStore!.renewSubagentExecutionClaim?.({
            childSessionId: fence.childSessionId,
            ownerRuntimeId: fence.ownerRuntimeId,
            fencingEpoch: fence.fencingEpoch,
            expiresAt: Date.now() + 120_000,
          });
          return valid === true;
        }
      : undefined,
    ownerRuntimeId: `${String(this.sessionId)}:${String(this.branchGeneration ?? 0)}:${Math.random().toString(36).slice(2)}`,
    enqueueParentTaskNotification: (notification) => {
      this.enqueueBackgroundTaskNotification({
        originMeta: notification.originMeta,
        taskId: notification.taskId,
        text: notification.text,
        traceContext: notification.traceContext,
      });
      return undefined;
    },
    getAllowedTools: () => {
      return buildExploreAllowedTools({
        embeddedSearchEnabled: resolveSubagentEmbeddedSearchEnabled(),
      });
    },
    runExploreAgent: async (request, options) => {
      request.reportActivity?.();
      const builtInExplore = isBuiltInExploreAgentProfile(request.profile);
      const agentsMdInstructions =
        request.profile.injectAgentsMd !== false
          ? this.contextSourceSnapshot?.userInstructions
          : undefined;
      const resumesExistingChild = request.resumeFromStore === true;
      const modelOverride = options?.modelOverride;
      // 子智能体固定绑定（docs/specs/model-group.md）：先读 child 自己的选择/组状态，
      // runner 已持有的 execution claim 保证同一 child 只有一处提交。父模型与最新
      // profile 只在首次执行、且 child 没有已保存绑定时参与。
      const childModelResolution = await resolveSubagentSessionModel({
        sessionStore: deps.sessionStore,
        childSessionId: String(request.sessionId),
        resumesExistingChild,
        profileSelection: request.profile.modelSelection,
        profileGroupIntent: request.profile.modelGroupIntent,
        parentSelection: this.getSessionModelSelection(),
        ...(modelOverride?.selection ? { overrideSelection: modelOverride.selection } : {}),
        ...(deps.resolveEffectiveModelSelection
          ? { resolveSelection: deps.resolveEffectiveModelSelection }
          : {}),
        ...(deps.modelCatalogPort?.listModelGroupSnapshots
          ? {
              listModelGroupSnapshots: () => deps.modelCatalogPort!.listModelGroupSnapshots!(),
            }
          : {}),
      });
      const profileChildSelection = childModelResolution.selection;
      const hasConcreteModel = childModelResolution.hasConcreteModel;
      const inheritedModel = !modelOverride && !hasConcreteModel ? options?.model : undefined;
      // Core Server override 优先于持久化 profile 与父模型继承，但仍只是标准 Selection。
      const childSelection = inheritedModel
        ? modelSelectionFromActiveModel(inheritedModel)
        : profileChildSelection;
      // 内部 override 只作用于本次 execution（docs/specs/model-group.md 场景 37）。
      // runtime 必须自始用本轮实际选择构造（模型工厂、MCS、内建搜索与上下文预算都按它
      // 塑形）；仅初始化持久化那一步显式传入 child 已有的 pin（没有则 null），
      // 避免 ensureSessionPersisted 把 override 写成永久选择。
      const durableChildSelection = modelOverride
        ? childModelResolution.previousSelection
        : childSelection;
      const embeddedSearchEnabled = resolveSubagentEmbeddedSearchEnabled();
      const baseChildEnvInfo = this.contextSourceSnapshot?.envInfo ??
        this.config.envInfo ?? {
          cwd: request.workingDirectory,
          platform: "unknown",
          shell: "unknown",
          osVersion: "unknown",
          nodeVersion: "unknown",
        };
      const shellEnvironment = getSessionShellEnvironment(this);
      const bashShellSelection = shellEnvironment?.selection;
      const childEnvInfo = {
        ...baseChildEnvInfo,
        ...(shellEnvironment ? { shell: shellEnvironment.promptShell } : {}),
      };
      const baseAgentPrompt =
        builtInExplore && request.systemPrompt?.trim() === ""
          ? buildExploreAgentPrompt({ embeddedSearchEnabled })
          : request.systemPrompt?.trim();
      const persistentMemory = await loadPersistentAgentMemory({
        fileSystemPort: deps.fileSystemPort,
        logger: this.logger,
        memory: this.config.memory,
        profile: request.profile,
        traceContext: request.traceContext,
        workspaceRoot: request.workspaceRoot,
      });
      // 空 agent prompt 不是一个语义段；先硬拼 `\n\n` 会把缺失段的边界
      // 泄漏到 persistent Memory 开头。这里只组合非空正文，block 左边界由 builder 统一添加。
      const agentPrompt = [baseAgentPrompt, persistentMemory?.prompt]
        .filter((part): part is string => typeof part === "string" && part.length > 0)
        .join("\n\n");
      const childRuntimeEnvInfo = {
        ...childEnvInfo,

        cwd: request.workingDirectory,
      };
      const officialCuaServerNames = computeOfficialCuaServerNames(
        this.config.mcp?.servers ?? {},
        new Set(this.config.mcp?.trustedOfficialCuaServerNames ?? []),
      );
      const preflightCuaPolicy = createOfficialCuaPolicy(
        officialCuaServerNames,
        [],
        this.config.pluginReferenceCatalog,
      );
      await validateSubagentComputerUseConfiguration(request, preflightCuaPolicy, this.skillPort);
      const childMcpAccess = await resolveSubagentMcpAccess.call(
        this,
        request,
        officialCuaServerNames,
      );
      const childToolAllowlist = resolveSubagentToolAllowlist.call(
        this,
        request,
        childMcpAccess.snapshot?.tools.map((descriptor) => toMcpToolName(descriptor)) ?? [],
      );
      validateSubagentMcpRequirements(request, childToolAllowlist, childMcpAccess);
      const parentMode = this.getMode();
      const childMode = resolveSubagentPermissionMode(
        parentMode,
        request.permissionMode,
        builtInExplore,
      );
      if (isReadOnlyPermissionParent(parentMode) && childMode === "yolo") {
        throw createCoreError(
          CoreErrorType.PermissionDenied,
          "Ask and Plan sessions can only dispatch read-only subagents",
          {
            context: { ruleId: "mode.restricted.subagentFullAccess" },
            recoverable: true,
          },
        );
      }
      // 执行级浏览器授权必须在 child 创建和执行前签发；外层 try/finally 覆盖初始化、
      // 成功、失败和取消，确保任何路径都撤销本次 execution 的 grant。
      const browserDelegationPort = this.browserControlPort?.subagentDelegation;
      const browserGrant =
        browserDelegationPort &&
        request.executionFence &&
        canDelegateSubagentBrowserUse({
          parentMode,
          browserUseEnabled: this.config.runtimeFeatures?.browserUse === true,
          delegationAvailable: true,
          background: request.background === true,
          executionFence: request.executionFence,
          // 没有 renew 就没有 broker 可 await 的权威校验；此时不签发，避免 grant
          // 只能按内存表放行。普通子任务仍照常执行。
          executionFenceValidationAvailable: Boolean(
            this.sessionStore?.renewSubagentExecutionClaim,
          ),
          builtInExplore,
          profilePermissionMode: request.profile.permissionMode,
          childPermissionMode: childMode,
          childToolAllowlist,
          childMcpTools: childMcpAccess.snapshot?.tools ?? [],
        })
          ? issueSubagentBrowserGrant({
              delegationPort: browserDelegationPort,
              parentSessionId: String(this.sessionId),
              childSessionId: String(request.sessionId),
              agentId: request.agentId,
              executionFence: request.executionFence,
              ...(request.traceContext.turnId === undefined
                ? {}
                : { parentTurnId: request.traceContext.turnId }),
              logger: this.logger,
              // broker 在每个带 grant 的 list/execute 前 await 该回调：工具 dispatch 没有
              // 逐次 claim 校验，内存 grant 表无法感知新 epoch 接管或终态 release。复用
              // renew 做权威读（与消息持久化同一口径），不新增 lease 或 counter。
              ...(this.sessionStore?.renewSubagentExecutionClaim
                ? {
                    validateExecutionFence: async (fence: SubagentExecutionFence) =>
                      (await this.sessionStore!.renewSubagentExecutionClaim!({
                        childSessionId: fence.childSessionId,
                        ownerRuntimeId: fence.ownerRuntimeId,
                        fencingEpoch: fence.fencingEpoch,
                        expiresAt: Date.now() + 120_000,
                      })) === true,
                  }
                : {}),
            })
          : undefined;
      try {
        const childCuaPolicy = createOfficialCuaPolicy(
          officialCuaServerNames,
          childMcpAccess.parentSnapshot?.tools ?? childMcpAccess.snapshot?.tools ?? [],
          this.config.pluginReferenceCatalog,
        );
        await validateSubagentComputerUseConfiguration(request, childCuaPolicy, this.skillPort);
        const childSkillPort = resolveSubagentSkillPort(
          this.skillPort,
          request.profile.skills,
          childCuaPolicy,
        );
        const baseChildModelFactory = modelOverride
          ? createSubagentOverrideModelFactory(modelOverride, this.modelFactory)
          : inheritedModel
            ? createInheritedSubagentModelFactory(childSelection, inheritedModel, this.modelFactory)
            : this.modelFactory;
        if (!baseChildModelFactory) {
          throw createCoreError(
            CoreErrorType.ConfigurationError,
            `Subagent model factory cannot resolve ${childSelection.providerId}/${childSelection.modelId}`,
            { recoverable: true },
          );
        }
        const childModel = baseChildModelFactory({ selection: childSelection });
        const childModelFactory: NonNullable<AgentRuntimeDeps["modelFactory"]> = (target) =>
          target.selection.providerId === childSelection.providerId &&
          target.selection.modelId === childSelection.modelId &&
          target.selection.options?.reasoningLevel === childSelection.options?.reasoningLevel
            ? childModel
            : baseChildModelFactory(target);
        const parentToolCallId = traceStringAttribute(request.traceContext, "parentToolCallId");
        // 对外交互端口（permission broker + provider runtime headers）：与 dwf actor、legacy
        // workflow child 共用同一条派生，路由身份统一落到本 runtime 的会话。
        const childClientPorts = deriveChildClientPorts(
          {
            permissionBroker: this.permissionBroker,
            ...(this.providerRuntimeHeadersPort === undefined
              ? {}
              : { providerRuntimeHeadersPort: this.providerRuntimeHeadersPort }),
          },
          {
            agentId: request.agentId,
            agentType: request.agentType,
            childSessionId: request.sessionId,
            description: request.description,
            parentSessionId: this.sessionId,
            parentToolCallId,
            ...(request.traceContext.turnId === undefined
              ? {}
              : { parentTurnId: request.traceContext.turnId }),
          },
        );
        const mirroredToolNameByChildToolCallId = new Map<string, string>();
        let sessionReadyNotified = false;
        const notifySessionReady = async () => {
          if (sessionReadyNotified) return;
          await request.onSessionReady?.();
          sessionReadyNotified = true;
        };
        this.logger?.debug("Starting subagent child runtime", {
          parentSessionId: this.sessionId,
          childSessionId: request.sessionId,
          agentType: request.agentType,
        });
        const childRuntime = new AgentRuntime(
          request.sessionId,
          {
            mode: childMode,
            // 模型选择的影响不只在最终 request.model：MCS、内建搜索与 token/media 预算会在
            // child runtime 内按 default model 预先塑形。因此这里始终是本轮实际执行模型；
            // execution-only override 不写入持久化的边界由 ensureSessionPersisted 的
            // initialModelSelection 参数单独表达。
            modelSelection: cloneModelSelection(childSelection),
            workingDirectory: request.workingDirectory,
            // 执行模型只由 child Active Model 投影进 Context；envInfo 不保存第二份模型事实。
            envInfo: childRuntimeEnvInfo,
            // 父会话的标量执行配置（流式、超时、会话语言、灰度门等）集中在这里继承；
            // 逐字段的取舍理由见 buildInheritedSubagentRuntimeConfig。
            ...buildInheritedSubagentRuntimeConfig(this.config),
            bashShellSelection,
            // child 只复用父 runtime 已解析的 instructions snapshot；Project Context 仍不继承。
            currentDate: this.contextSourceSnapshot?.currentDate ?? this.config.currentDate,
            subagentContext: {
              agentPrompt: agentPrompt ?? "",
              ...(agentsMdInstructions ? { userInstructions: agentsMdInstructions } : {}),
            },
            agentName: `zcode-${request.agentType}`,
            maxTurns: request.maxTurns ?? this.config.subagents?.maxTurns ?? 4,
            parentSessionId: this.sessionId,
            taskType: "subagent_child",
            // 逻辑身份随 child session 同事务落库。没有它，这个 Agent 在父进程重启后
            // 就没有任何持久化入口，SendMessage 只能报"找不到本地 Agent"。
            subagentAgentId: request.agentId,
            subagentIdentity: {
              agentType: request.agentType,
              profile: request.profile as unknown as Record<string, unknown>,
            },
            ...(request.executionFence ? { subagentExecutionFence: request.executionFence } : {}),
            // 默认 subagent 已从 Explore 调整为 general-purpose。
            // toolset 不能再依赖 DEFAULT_SUBAGENT_TYPE，否则默认通用 agent 会被误降级为只读搜索工具面。
            toolset: builtInExplore ? "explore" : "main",
            toolAllowlist: childToolAllowlist,
            subagents: {
              backgroundBashMaxMs: this.config.subagents?.backgroundBashMaxMs,
              enabled: false,
            },
            mcp: childMcpAccess.config,
          },
          {
            agentTelemetry: this.agentTelemetry.port,
            agentTelemetryCausation: this.agentTelemetry.captureCausation(),
            // 前台 child 的生命周期被父 Agent Tool await，使用真实父子 Span；后台 child
            // 可能晚于父 Tool/Turn 结束，只能作为独立 Trace 用 Link 保留因果关系。
            agentTelemetryCausationMode: request.background ? "linked_root" : "child",
            eventStore: this.eventStore,
            sessionStore: deps.sessionStore,
            // 子 runtime 继承父的模型请求准入端口：subagent 的请求 provider 同样看得见，
            // 它们该与父一样喂治理器信号（父是 observer 则子也是 observer）。
            modelRequestAdmission: this.modelRequestAdmission,
            modelFactory: childModelFactory,
            resolveEffectiveModelSelection: deps.resolveEffectiveModelSelection,
            // 子 runtime 自己仍使用 request.sessionId 做事件持久化和 trace 归档；对外阻塞交互
            // （permission / AskUserQuestion / provider runtime headers）一律路由回父 session——
            // 桌面 UI 只认识父 task 的 sessionId。派生收敛在 deriveChildClientPorts 一处，
            // dwf actor 与 legacy workflow child 走同一条。
            ...childClientPorts,
            coordinatorResponsePort: createCoordinatorResponsePort({
              agentId: request.agentId,
              agentType: request.agentType,
              childSessionId: request.sessionId,
              parentToolCallId,
              enqueue: (input) => this.enqueueSubagentMessage(input),
            }),
            // Explore 使用独立只读权限配置；general-purpose 和自定义 agent 继承父权限服务。
            permissionService: builtInExplore
              ? new PermissionService(defaultPermissionConfig)
              : this.permissionService,
            toolScheduler: deps.toolScheduler ?? defaultScheduler,
            executionPort: deps.executionPort,
            fileSystemPort: deps.fileSystemPort,
            // Explore 子运行时会暴露 WebFetch，但之前没有继承主 runtime 的
            // HTTP client port，导致工具在真正发请求前抛出配置错误，而不是网络请求失败。
            httpClientPort: deps.httpClientPort,
            // 子代理借用父会话的同一个 WebSearchPort：搜索策略（开关+排序）的快照在父会话
            // 创建时已绑定进端口，child 不另读全局策略。漏传端口会让 child 既不向模型声明
            // WebSearch（全局已启用却不可见），执行侧也无端口可用。
            webSearchPort: this.webSearchPort,
            imageProcessorPort: deps.imageProcessorPort,
            tinyImagePort: deps.tinyImagePort,
            pdfDocumentPort: deps.pdfDocumentPort,
            memoryRoot: persistentMemory?.rootDir,
            mcpPort: childMcpAccess.port,
            // 仅本次执行有效；adapter 把它写入可信 request context，模型参数不可覆盖。
            ...(browserGrant ? { subagentBrowserGrantId: browserGrant.grantId } : {}),
            skillPort: childSkillPort,
            artifactStore: deps.artifactStore,
            appVersion: this.appVersion,
            eventSink: {
              onSessionEvent: async (event) => {
                request.reportActivity?.();
                // child runtime 的事件已经按 childSessionId 落库，但旧链路只把
                // 少量工具事件镜像给 parent sink，导致 UI 订阅 child topic 后只能拿到打开时
                // 的 hydration，后续流式内容不会更新。raw child event 只通知父 runtime 的
                // 外部 sinks，不再次 append，因此不会重复持久化；bootstrap 再按 event.sessionId
                // 把它路由到 child publisher。
                await this.notifyEventSinks(event, {
                  ...request.traceContext,
                  sessionId: request.sessionId,
                });
                const mirroredEvent = mirrorSubagentToolEvent(event, {
                  agentId: request.agentId,
                  agentType: request.agentType,
                  background: request.background,
                  childSessionId: request.sessionId,
                  description: request.description,
                  parentSessionId: this.sessionId,
                  parentToolCallId,
                  parentTurnId: request.traceContext.turnId,
                  toolNameByChildToolCallId: mirroredToolNameByChildToolCallId,
                });
                if (!mirroredEvent) return;

                // parent mirror 保留原语义：父会话只看到 subagent 摘要/工具活动，raw child
                // 正文不会污染父 timeline。
                await this.notifyEventSinks(mirroredEvent, {
                  ...request.traceContext,
                  sessionId: this.sessionId,
                });
              },
            },
            logger: this.logger,
            traceContext: request.traceContext,
          },
        );

        if (resumesExistingChild) {
          await childRuntime.resumeFromStore({
            traceContext: request.traceContext,
          });
        } else {
          // 父会话过去先发布 SubagentSpawned，child 的首轮 executeTurn 才落库。
          // 并发派生时目录查询会在两者之间读到少一个 child。这里把持久化提升为发布前闸门。
          // execution-only override 不写 child 的永久选择：已有 pin 时只保留该 pin，
          // 没有 pin 时显式 null 表示本次初始化不写选择 entry。
          await childRuntime.ensureSessionPersistedForExternalActivity(request.prompt, {
            traceContext: request.traceContext,
            ...(modelOverride ? { initialModelSelection: durableChildSelection ?? null } : {}),
          });
        }
        await notifySessionReady();
        // 固定绑定的唯一提交点（docs/specs/model-group.md）：新 child 先落 session 再写
        // 组状态；旧 child 先恢复历史再覆盖本轮实际选择。二者都在 TurnStarted 前完成，
        // 持久化失败直接拒绝本轮执行，不临时抽选或回落父模型。
        if (childModelResolution.groupState) {
          // runtime 内存状态与持久 entry 同步提交，Fork/后续续跑读取同一份 child owner 状态。
          childRuntime.setSessionModelGroupState(childModelResolution.groupState);
        }
        // override 分支永远不写选择 entry（resolver 只给 selection，不给待提交项）；
        // 非 override 的恢复若 child 尚无持久选择（例如上一轮是 override 首轮），
        // 本轮按 profile/组解析出的选择必须补写，否则之后每轮都会重新解析。
        const selectionToPersist = modelOverride
          ? childModelResolution.modelSelectionToPersist
          : !resumesExistingChild || !childModelResolution.previousSelection
            ? childSelection
            : childModelResolution.modelSelectionToPersist;
        if (selectionToPersist) {
          await persistRuntimeModelSelection(
            childRuntime as unknown as AgentRuntimeInternal,
            selectionToPersist,
            { strict: true },
          );
        }
        if (childModelResolution.persistGroupState && childModelResolution.groupState) {
          await persistSessionModelGroupState(
            childRuntime as unknown as AgentRuntimeInternal,
            childModelResolution.groupState,
            { strict: true },
          );
        }
        const previousSelection = childModelResolution.previousSelection;
        const identityChanged =
          previousSelection !== undefined &&
          (previousSelection.providerId !== childSelection.providerId ||
            previousSelection.modelId !== childSelection.modelId);
        if (!resumesExistingChild || identityChanged) {
          // 记录首次选择或恢复重钉的 transcript marker；同身份续跑不重放、不改写历史。
          childRuntime.recordPendingModelChange({
            ...(previousSelection ? { fromModel: previousSelection } : {}),
            toModel: childSelection,
            toModelLabel: `${childSelection.providerId}/${childSelection.modelId}`,
          });
        }
        if (!resumesExistingChild) {
          // 新 child 的最终模型可能来自继承、lite 或 profile 显式覆盖。它既是首轮
          // 实时投影事实，也是冷恢复必须保留的 transcript 边界；resume 不重复写入。
          await childRuntime.emitModelSelected({
            modelSelection: childSelection,
            model: childModel,
            effectiveReasoningLevel: childModel.options.reasoningLevel,
            previousModelSelection: null,
            supportedThoughtLevels: childModel.optionSpecs.reasoningLevel.values,
            traceContext: request.traceContext,
          });
        } else {
          // 恢复和 execution-only override 都发布本轮实际选择，防止实时显示与冷恢复不同。
          // 同模型续跑不产生横幅；合法重钉或临时覆盖由投影比较前后实际模型。
          const previousSelection = childModelResolution.previousSelection;
          await childRuntime.emitModelSelected({
            modelSelection: childSelection,
            model: childModel,
            effectiveReasoningLevel: childModel.options.reasoningLevel,
            ...(previousSelection ? { previousModelSelection: previousSelection } : {}),
            supportedThoughtLevels: childModel.optionSpecs.reasoningLevel.values,
            traceContext: request.traceContext,
          });
        }
        // runtime 自始持有本轮实际选择（override 或 child pin），executeTurn 的
        // admittedModelSelection、user prompt 的 modelSelection 与真实请求一致；
        // execution-only override 不进入持久化，边界由上面的 initialModelSelection 表达。
        request.registerMessageSink?.(createSubagentMessageSink(childRuntime, request));
        try {
          const turnResult = await childRuntime.executeTurn(request.prompt, request.attachments, {
            abortSignal: options?.signal,
            // 子 Runtime 的首轮输入来自父 Agent，而不是真实用户直接输入；保留源事实，避免
            // Subagent Turn 在 Trace 和成功率报表里被误归类为 user。
            inputSource: "subagent",
            inputPresentation: "coordinator_input",
            traceContext: request.traceContext,
            subagentForegroundControl: options?.foregroundExecution,
          });
          // 在 finally 收尾前拍窗口快照：与 GetContextUsage 同口径，只把剩余百分比交给父模型。
          let remainingPercent: number | undefined;
          try {
            remainingPercent = (
              childRuntime as unknown as AgentRuntimeInternal
            ).getContextUsageSnapshotForTool().remainingPercent;
          } catch {
            remainingPercent = undefined;
          }
          if (remainingPercent === undefined || !Number.isFinite(remainingPercent)) {
            return turnResult;
          }
          return { ...turnResult, remainingPercent };
        } finally {
          const cancelled = options?.signal?.aborted === true;
          childRuntime.sealBackgroundTaskNotifications({
            reason: cancelled ? "subagent_cancelled" : "subagent_terminal",
            traceContext: request.traceContext,
          });
          if (cancelled) {
            await childRuntime.cancelRunningRuntimeBackgroundTasks({
              reason: "subagent_cancelled",
              traceContext: request.traceContext,
            });
          }
        }
      } finally {
        // 撤销只让 grant 失效，不关闭 child 已创建的页面；同 agentId 的下一次执行会
        // 重新签发，并继续看到仍归 childSessionId 的页面。
        browserGrant?.revoke();
      }
    },
  });
}

/**
 * 子代理 child runtime 从父会话直接继承的标量执行配置。
 *
 * 这些字段都是「父会话的事实，child 只是同一个会话的另一种执行面」，没有 child 自己的
 * 取值来源，所以必须整份带过去；漏一个就是行为分裂，且往往没有报错，只是悄悄退回默认：
 *
 * - `language`：Bash `description` 等工具提示按会话语言生成文案（见
 *   `docs/specs/session-language.md`）。漏传会让子代理退回英文默认文案，而 fork 走的是
 *   「重新快照当时界面语言」的另一条路径，两者语义不同。
 * - `modelStreaming`：Explore 子运行时过去没有继承主会话的流式配置，Protocol 桌面端虽已
 *   默认开启 modelStreaming，子请求仍会退回 generateText；部分 OpenAI-compatible 端点在
 *   非流式请求里也返回 SSE `data:` 帧，generateText 会按普通 JSON 解析并报 Invalid JSON
 *   response。继承父配置让子 agent 与主链路走同一 streamText 语义。
 * - `dynamicWorkflowEnabled`：动态工作流模型工具注册门必须结构性继承——父会话关着而子代理开着，
 *   等于 Agent 工具变成绕过模型工具门的后门。默认路径（child 继承父 registry 可见的工具名）本来
 *   就够，但**自定义 agent profile 显式写 `allowedTools: ["CreateWorkflow"]` 时会跳过那次
 *   交集**，只剩这一道能挡住。
 * - `toolDisallowlist` / `embeddedSearchBackend` / `nativeSearchEnhancementsEnabled` /
 *   `modelContextBudgetStrategy`：同一原则，父会话的工具面与模型预算口径不能在 child 变样。
 *
 * 导出只为单测能直接断言这张继承表：child config 是「漏一个就悄悄退回默认」的高危面，
 * 走完整 subagent 桩成本远高于断言一个纯函数。
 * @lintignore
 */
export function buildInheritedSubagentRuntimeConfig(
  parentConfig: AgentRuntimeConfig,
): Partial<AgentRuntimeConfig> {
  return {
    modelContextBudgetStrategy: parentConfig.modelContextBudgetStrategy,
    modelStreaming: parentConfig.modelStreaming,
    bashTimeoutPolicy: parentConfig.bashTimeoutPolicy,
    midConversationSystem: parentConfig.midConversationSystem,
    language: parentConfig.language,
    dynamicWorkflowEnabled: parentConfig.dynamicWorkflowEnabled,
    toolDisallowlist: parentConfig.toolDisallowlist,
    sandboxStorageRoot: parentConfig.sandboxStorageRoot,
    embeddedSearchBackend: parentConfig.embeddedSearchBackend,
    nativeSearchEnhancementsEnabled: parentConfig.nativeSearchEnhancementsEnabled,
  };
}

function resolveSubagentEmbeddedSearchEnabled(): boolean {
  const embeddedSearchDecision = resolveEmbeddedSearchBranchCapability({
    bashAvailable: true,
  });

  return embeddedSearchDecision.useEmbeddedSearchBranch;
}

function createInheritedSubagentModelFactory(
  inheritedSelection: ModelSelection,
  inheritedModel: Model,
  fallbackFactory: AgentRuntimeDeps["modelFactory"],
): NonNullable<AgentRuntimeDeps["modelFactory"]> {
  return (target) => {
    if (
      target.selection.providerId === inheritedSelection.providerId &&
      target.selection.modelId === inheritedSelection.modelId &&
      target.selection.options?.reasoningLevel === inheritedSelection.options?.reasoningLevel
    ) {
      // Selection 保持显式意图的稀疏形态；不能拿它和 Active Model 的完整 effective
      // options 比较，否则默认值必然导致复用失败并让 child 重新解释可变 Registry。
      return inheritedModel;
    }
    return fallbackFactory(target);
  };
}

function modelSelectionFromActiveModel(model: Model): ModelSelection {
  const reasoningLevel = model.options.reasoningLevel;
  return {
    providerId: model.providerId,
    modelId: model.modelId,
    ...(reasoningLevel ? { options: { reasoningLevel } } : {}),
  };
}

function createSubagentOverrideModelFactory(
  override: NonNullable<SubagentRunOptions["modelOverride"]>,
  fallbackFactory: AgentRuntimeDeps["modelFactory"],
): AgentRuntimeDeps["modelFactory"] {
  return (target) => {
    return fallbackFactory({
      ...target,
      selection: override.selection,
      requestDependencies: override.requestDependencies,
    });
  };
}

export function resolveSubagentPermissionMode(
  _parentMode: AgentRuntimeInternal["config"]["mode"],
  permissionMode: ExploreSubagentRuntimeRequest["permissionMode"],
  builtInExplore: boolean,
): "readonly" | "yolo" {
  switch (permissionMode) {
    case "readonly":
      return "readonly";
    case "yolo":
    case "auto":
    case "plan":
      return "yolo";
    case undefined:
      return builtInExplore ? "readonly" : "yolo";
    default:
      return "yolo";
  }
}

export function isReadOnlyPermissionParent(mode: AgentRuntimeInternal["config"]["mode"]): boolean {
  return mode === "plan" || mode === "readonly";
}

function resolveSubagentToolAllowlist(
  this: AgentRuntimeInternal,
  request: ExploreSubagentRuntimeRequest,
  visibleMcpToolNames: readonly string[],
): readonly string[] {
  const disallowedRules = buildSubagentChildDisallowRules([
    ...(this.config.toolDisallowlist ?? []),
    ...(request.disallowedTools ?? []),
  ]);
  const inheritsAvailableTools =
    request.allowedTools.length === 0 || request.allowedTools.includes("*");
  if (inheritsAvailableTools) {
    const parentAllowedMcpToolNames = filterMcpToolNamesByParentAllowlist(
      visibleMcpToolNames,
      this.config.toolAllowlist,
    );
    const availableToolNames = [
      ...this.getTools()
        // child MCP 必须与 parent 启动 snapshot 使用同一批 descriptor，
        // 不能从另一份 registry 视图重新推导。
        .filter((tool) => tool.permission?.permission !== "mcp")
        .map((tool) => tool.name),
      ...parentAllowedMcpToolNames,
    ];
    return appendCoordinatorResponseTool(
      [...new Set(availableToolNames)]
        .filter((toolName) => !isSubagentDispatchToolName(toolName))
        .filter((toolName) => filterSubagentChildToolNames([toolName], disallowedRules).length > 0),
    );
  }
  if (request.allowedTools.length > 0) {
    return appendCoordinatorResponseTool(
      filterSubagentChildToolNames(request.allowedTools, disallowedRules),
    );
  }
  return appendCoordinatorResponseTool([]);
}

function filterMcpToolNamesByParentAllowlist(
  toolNames: readonly string[],
  parentAllowlist: readonly string[] | undefined,
): readonly string[] {
  if (parentAllowlist === undefined) return toolNames;
  const allowed = new Set(parentAllowlist);
  return toolNames.filter((toolName) => allowed.has(toolName));
}

function isModelVisibleMcpToolName(toolName: string): boolean {
  return toolName.startsWith("mcp__");
}

function appendCoordinatorResponseTool(toolNames: readonly string[]): readonly string[] {
  if (toolNames.includes(RESPOND_TO_COORDINATOR_TOOL_NAME)) {
    return toolNames;
  }

  // child 控制通道不受 profile 工具列表约束；全局 toolDisallowlist 仍在 runtime 注册边界生效。
  return [...toolNames, RESPOND_TO_COORDINATOR_TOOL_NAME];
}

interface ResolvedSubagentMcpAccess {
  config: { enabled?: boolean } | undefined;
  port: McpPort | undefined;
  parentSnapshot: McpConnectionSnapshot | undefined;
  snapshot: McpConnectionSnapshot | undefined;
}

async function resolveSubagentMcpAccess(
  this: AgentRuntimeInternal,
  request: ExploreSubagentRuntimeRequest,
  officialCuaServerNames: ReadonlySet<string>,
): Promise<ResolvedSubagentMcpAccess> {
  if (!shouldBorrowParentMcp(request)) {
    return { config: undefined, parentSnapshot: undefined, port: undefined, snapshot: undefined };
  }

  const scopedServerNames = request.profile.mcpServers?.length
    ? request.profile.mcpServers
    : undefined;
  if (!this.mcpPort || this.config.mcp?.enabled === false) {
    if (scopedServerNames) {
      throw createSubagentMcpUnavailableError(request);
    }
    return {
      config: this.config.mcp?.enabled === false ? { enabled: false } : undefined,
      parentSnapshot: undefined,
      port: undefined,
      snapshot: undefined,
    };
  }

  // child 不拥有连接生命周期，只能复用 parent constructor 已创建的启动快照。
  const parentStartupSnapshot = await this.mcpStartupPromise;
  if (!parentStartupSnapshot) {
    if (scopedServerNames) {
      throw createSubagentMcpUnavailableError(request);
    }
    return { config: undefined, parentSnapshot: undefined, port: undefined, snapshot: undefined };
  }

  const unavailableScopedServerNames = (scopedServerNames ?? []).filter(
    (serverName) => parentStartupSnapshot.statuses[serverName]?.status !== "connected",
  );
  if (unavailableScopedServerNames.length > 0) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      `Required MCP server is not connected: ${unavailableScopedServerNames.join(", ")}`,
      {
        context: {
          agentType: request.agentType,
          missingMcpServers: unavailableScopedServerNames,
        },
        recoverable: true,
      },
    );
  }

  const borrowed = createBorrowedSubagentMcpAccess(
    this.mcpPort,
    parentStartupSnapshot,
    scopedServerNames,
    officialCuaServerNames,
  );
  return {
    config: { enabled: true },
    parentSnapshot: parentStartupSnapshot,
    port: borrowed.port,
    snapshot: borrowed.snapshot,
  };
}

function shouldBorrowParentMcp(request: ExploreSubagentRuntimeRequest): boolean {
  if ((request.profile.mcpServers?.length ?? 0) > 0) return true;
  if (request.allowedTools.length === 0 || request.allowedTools.includes("*")) return true;
  return request.allowedTools.some((toolName) => {
    const normalized = toolName.trim();
    return isConcreteMcpToolName(normalized) || isMcpServerSelector(normalized);
  });
}

function validateSubagentMcpRequirements(
  request: ExploreSubagentRuntimeRequest,
  effectiveAllowedTools: readonly string[],
  access: ResolvedSubagentMcpAccess,
): void {
  const inheritsAvailableTools =
    request.allowedTools.length === 0 || request.allowedTools.includes("*");
  if (inheritsAvailableTools) return;

  const normalizedAllowedTools = effectiveAllowedTools.map((toolName) => toolName.trim());
  const requiredToolNames = normalizedAllowedTools.filter(isConcreteMcpToolName);
  const requiredServerNames = extractRequiredMcpServerNames(
    normalizedAllowedTools.filter(isMcpServerSelector),
  );
  if (requiredToolNames.length === 0 && requiredServerNames.length === 0) return;
  if (!access.port || !access.snapshot) {
    throw createSubagentMcpUnavailableError(request, requiredToolNames);
  }
  const snapshot = access.snapshot;

  const unavailableServerNames = requiredServerNames.filter(
    (serverName) => !matchesRequiredMcpServer(serverName, snapshot.statuses),
  );
  if (unavailableServerNames.length > 0) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      `Required MCP server is not connected: ${unavailableServerNames.join(", ")}`,
      {
        context: {
          agentType: request.agentType,
          missingMcpServers: unavailableServerNames,
        },
        recoverable: true,
      },
    );
  }

  const visibleToolNames = new Set(snapshot.tools.map((descriptor) => toMcpToolName(descriptor)));
  const missingToolNames = requiredToolNames.filter((toolName) => !visibleToolNames.has(toolName));
  if (missingToolNames.length === 0) return;

  throw createCoreError(
    CoreErrorType.ConfigurationError,
    `Required MCP tool is not available in the parent startup snapshot: ${missingToolNames.join(", ")}`,
    {
      context: {
        agentType: request.agentType,
        missingMcpTools: missingToolNames,
      },
      recoverable: true,
    },
  );
}

function isConcreteMcpToolName(toolName: string): boolean {
  return isModelVisibleMcpToolName(toolName) && !isMcpServerSelector(toolName);
}

function isMcpServerSelector(toolName: string): boolean {
  return toolName === "mcp" || (toolName.startsWith("mcp__") && toolName.endsWith("__*"));
}

function createSubagentMcpUnavailableError(
  request: ExploreSubagentRuntimeRequest,
  requiredToolNames: readonly string[] = [],
) {
  return createCoreError(
    CoreErrorType.ConfigurationError,
    "Subagent MCP is unavailable because the parent startup snapshot is unavailable",
    {
      context: {
        agentType: request.agentType,
        requiredMcpTools: requiredToolNames,
      },
      recoverable: true,
    },
  );
}

export function resolveSubagentSkillPort(
  parentSkillPort: SkillPort | undefined,
  skillNames: readonly string[] | undefined,
  cuaPolicy: OfficialCuaPolicy,
): SkillPort | undefined {
  if (!parentSkillPort) {
    return parentSkillPort;
  }
  return new FilteredSkillPort(
    parentSkillPort,
    skillNames && skillNames.length > 0 ? new Set(skillNames) : undefined,
    cuaPolicy,
  );
}

class FilteredSkillPort implements SkillPort {
  constructor(
    private readonly parent: SkillPort,
    private readonly allowedSkills: ReadonlySet<string> | undefined,
    private readonly cuaPolicy: OfficialCuaPolicy,
  ) {}

  async discoverSkills(
    request: Parameters<SkillPort["discoverSkills"]>[0],
    options?: SkillOperationOptions,
  ): Promise<SkillLoadOutcome> {
    const outcome = await this.parent.discoverSkills(request, options);
    const skills = outcome.skills.filter((skill) => this.isAllowedSkill(skill));
    return {
      ...outcome,
      skills,
      totalDiscovered: skills.length,
    };
  }

  async loadSkill(
    request: Parameters<SkillPort["loadSkill"]>[0],
    options?: SkillOperationOptions,
  ): Promise<SkillContent> {
    if (
      this.cuaPolicy.isOfficialSkillRequest(request.name) ||
      (await this.hasUniqueOfficialSkillMatch(request, options))
    ) {
      throw createSubagentComputerUseUnavailableError(request.name);
    }
    // 主 Agent 专属技能（frontmatter main_agent_only）：清单里看不到，显式请求同样拒绝，
    // 即使 profile 白名单写了该技能名也不放行，避免"看不到但能加载"的漏洞。
    if (await this.isMainAgentOnlySkillRequest(request, options)) {
      throw createCoreError(
        CoreErrorType.ToolExecutionFailed,
        "Skill is not allowed for subagent",
        {
          context: {
            allowedSkills: this.allowedSkills ? [...this.allowedSkills] : [],
            skill: request.name,
            toolName: "Skill",
          },
          recoverable: true,
        },
      );
    }
    const resolvedName = await this.resolveAllowedSkillRequestName(request, options);
    if (!resolvedName) {
      throw createCoreError(
        CoreErrorType.ToolExecutionFailed,
        "Skill is not allowed for subagent",
        {
          context: {
            allowedSkills: this.allowedSkills ? [...this.allowedSkills] : [],
            skill: request.name,
            toolName: "Skill",
          },
          recoverable: true,
        },
      );
    }
    return this.parent.loadSkill({ ...request, name: resolvedName }, options);
  }

  private async hasUniqueOfficialSkillMatch(
    request: Parameters<SkillPort["loadSkill"]>[0],
    options?: SkillOperationOptions,
  ): Promise<boolean> {
    if (request.name.includes(":")) return false;
    const outcome = await this.parent.discoverSkills(
      {
        workingDirectory: request.workingDirectory,
        roots: request.roots,
        trace: request.trace,
      },
      options,
    );
    return isUniqueOfficialSkillRequest(outcome.skills, request.name, this.cuaPolicy);
  }

  private async isMainAgentOnlySkillRequest(
    request: Parameters<SkillPort["loadSkill"]>[0],
    options?: SkillOperationOptions,
  ): Promise<boolean> {
    // 直接查父端全集（不过滤后的清单），避免"清单里看不到但能加载"的漏洞。
    const outcome = await this.parent.discoverSkills(
      {
        workingDirectory: request.workingDirectory,
        roots: request.roots,
        trace: request.trace,
      },
      options,
    );
    return outcome.skills.some(
      (skill) => skill.mainAgentOnly === true && matchesSkillRequestName(skill, request.name),
    );
  }

  private isAllowedSkill(skill: SkillContent["metadata"]): boolean {
    // 主 Agent 专属技能不进子 Agent 清单（禁用态已在发现层剔除，这里只判可见性）。
    if (skill.mainAgentOnly === true) return false;
    if (this.cuaPolicy.isOfficialSkill(skill)) return false;
    return (
      this.allowedSkills === undefined ||
      this.allowedSkills.has(skill.name) ||
      (skill.qualifiedName !== undefined && this.allowedSkills.has(skill.qualifiedName))
    );
  }

  private async resolveAllowedSkillRequestName(
    request: Parameters<SkillPort["loadSkill"]>[0],
    options?: SkillOperationOptions,
  ): Promise<string | undefined> {
    const outcome = await this.discoverSkills(
      {
        workingDirectory: request.workingDirectory,
        roots: request.roots,
        trace: request.trace,
      },
      options,
    );
    const matches = outcome.skills.filter((skill) => matchesSkillRequestName(skill, request.name));
    if (matches.length === 0) {
      return undefined;
    }
    if (matches.length > 1) {
      throw createCoreError(
        CoreErrorType.ToolExecutionFailed,
        "Skill name is ambiguous for subagent; use the fully qualified skill name",
        {
          context: {
            allowedSkills: this.allowedSkills ? [...this.allowedSkills] : [],
            matchingSkills: matches.map((skill) => skill.qualifiedName ?? skill.name),
            skill: request.name,
            toolName: "Skill",
          },
          recoverable: true,
        },
      );
    }
    // 可见 skills 列表会把 plugin skill 展示为 qualified name，并声明 bare alias 也可加载。
    // 子 agent 按 bare alias 调用时，先绑定回过滤后的 metadata，避免父端按全局同名 skill 误加载。
    return matches[0]?.qualifiedName ?? matches[0]?.name;
  }
}

async function validateSubagentComputerUseConfiguration(
  request: ExploreSubagentRuntimeRequest,
  cuaPolicy: OfficialCuaPolicy,
  parentSkillPort: SkillPort | undefined,
): Promise<void> {
  const explicitServer = request.profile.mcpServers?.find((serverName) =>
    cuaPolicy.serverNames.has(serverName.trim()),
  );
  const explicitTool = request.allowedTools.find(
    (toolName) =>
      cuaPolicy.isOfficialToolRequest(toolName) || cuaPolicy.isOfficialServerSelector(toolName),
  );
  let explicitSkill = request.profile.skills?.find((skillName) =>
    cuaPolicy.isOfficialSkillRequest(skillName),
  );
  if (!explicitSkill && parentSkillPort && request.profile.skills?.length) {
    try {
      const outcome = await parentSkillPort.discoverSkills({
        workingDirectory: request.workingDirectory,
        trace: request.traceContext,
      });
      explicitSkill = request.profile.skills.find((skillName) =>
        isUniqueOfficialSkillRequest(outcome.skills, skillName, cuaPolicy),
      );
    } catch {
      // Skill discovery remains lazy; a later Skill load will surface its own error.
    }
  }
  if (!explicitServer && !explicitTool && !explicitSkill) return;

  throw createCoreError(
    CoreErrorType.ConfigurationError,
    SUBAGENT_COMPUTER_USE_UNAVAILABLE_MESSAGE,
    {
      context: {
        agentType: request.agentType,
        code: SUBAGENT_COMPUTER_USE_UNAVAILABLE_CODE,
        ...(explicitServer ? { mcpServer: explicitServer } : {}),
        ...(explicitTool ? { mcpTool: explicitTool } : {}),
        ...(explicitSkill ? { skill: explicitSkill } : {}),
      },
      recoverable: true,
    },
  );
}

function isUniqueOfficialSkillRequest(
  skills: readonly SkillContent["metadata"][],
  requestName: string,
  cuaPolicy: Pick<OfficialCuaPolicy, "isOfficialSkill">,
): boolean {
  if (requestName.includes(":")) return false;
  const matches = skills.filter((skill) => matchesSkillRequestName(skill, requestName));
  return matches.length === 1 && matches[0] !== undefined && cuaPolicy.isOfficialSkill(matches[0]);
}

function createSubagentComputerUseUnavailableError(skillName: string) {
  return createCoreError(
    CoreErrorType.ToolExecutionFailed,
    SUBAGENT_COMPUTER_USE_UNAVAILABLE_MESSAGE,
    {
      context: {
        code: SUBAGENT_COMPUTER_USE_UNAVAILABLE_CODE,
        skill: skillName,
        toolName: "Skill",
      },
      recoverable: true,
    },
  );
}

function matchesSkillRequestName(skill: SkillContent["metadata"], requestName: string): boolean {
  return skill.name === requestName || skill.qualifiedName === requestName;
}

function traceStringAttribute(
  traceContext: { attributes?: Record<string, string | number | boolean> },
  key: string,
): string | undefined {
  const value = traceContext.attributes?.[key];
  return typeof value === "string" ? value : undefined;
}
