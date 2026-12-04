/* oxlint-disable eslint(max-lines) -- Settings/Selection Facade 共享同一套 Registry 投影与写入边界。 */
import type { ConfigValidationIssue } from "./config-overlay.js";
import type { ProviderModelMembership } from "./config-service.js";
import type {
  ModelConfig,
  ModelConfigObject,
  ModelId,
  ProviderConfig,
  ProviderConfigObject,
  ProviderId,
  ProviderTemplateId,
} from "./config/index.js";
import {
  ModelConfigRules,
  ProviderTemplateMap,
  type ProviderConfigRule,
  type ProviderTemplateNameMap,
  type ProviderTemplateLocale,
  parseModelConfig,
  parseProviderConfig,
  resolveProviderDisplayMode,
} from "./config/index.js";
import type { ProviderRegistryView } from "./registry.js";
import {
  serializeRegistryModelConfig,
  serializeRegistryProviderConfig,
  type ProviderConfigResolution,
  type RegistryModelConfigObject,
} from "./resolver.js";
import {
  resolveDefaultReasoningLevel,
  resolveInitialModelSelection,
} from "./model-selection-config.js";
import { excludeDeletedModelIds } from "./model-membership.js";
import type { ModelGroupConfig, ModelGroupMemberRef } from "./model-group.js";
import { isModelGroupEnabled } from "./model-group.js";
import {
  resolveEffectiveModelSelection,
  type EffectiveModelSelectionResult,
  type ModelSelectionProviderClassifier,
} from "./effective-model-selection.js";
import type { ModelSelection } from "./registry.js";
import type {
  ProviderRegistryServiceChangedEvent,
  ProviderRegistryServiceSnapshot,
} from "./registry-service.js";

export interface ProviderRegistryFacadeSource {
  getSnapshot(): ProviderRegistryServiceSnapshot | null;
  getView(): ProviderRegistryView;
  refresh(reason: string): Promise<ProviderRegistryServiceSnapshot>;
  onDidChange(listener: (event: ProviderRegistryServiceChangedEvent) => void): () => void;
}

export interface ProviderSettingsMutationTarget {
  createPersonalProvider(input?: {
    readonly templateId?: ProviderTemplateId;
    readonly providerName?: string;
    readonly locale?: ProviderTemplateLocale;
    readonly initialConfig?: ProviderConfig;
  }): Promise<{ readonly providerId: ProviderId }>;
  savePersonalProviderOverlay(
    providerId: ProviderId,
    config: ProviderConfig,
    membership?: ProviderModelMembership,
    metadata?: Pick<
      ProviderConfigRule,
      "providerName" | "templateId" | "enabled" | "isPrimary" | "displayMode" | "proxyMode"
    >,
  ): Promise<unknown>;
  deletePersonalProvider(providerId: ProviderId): Promise<unknown>;
  syncDiscoveredProviderModels(
    providerId: ProviderId,
    models: readonly { readonly modelId: ModelId; readonly config: ModelConfig }[],
    membership?: ProviderModelMembership,
  ): Promise<{ readonly added: number; readonly updated: number }>;
  reorderPersonalProviders(
    providerIds: readonly ProviderId[],
    providerGroupOrder?: readonly string[],
  ): Promise<unknown>;
  reorderPersonalModels(
    providerId: ProviderId,
    modelIds: readonly ModelId[],
    membership?: ProviderModelMembership,
  ): Promise<unknown>;
  addPersonalModel(
    providerId: ProviderId,
    modelId: ModelId,
    config: ModelConfig,
    membership?: ProviderModelMembership,
    useRecommendedConfig?: boolean,
  ): Promise<unknown>;
  renamePersonalModel(
    providerId: ProviderId,
    currentModelId: ModelId,
    nextModelId: ModelId,
    membership?: ProviderModelMembership,
  ): Promise<unknown>;
  /** 删除不区分来源：写入当前 Provider 的墓碑，Personal 模型额外清理成员与排序。 */
  deletePersonalModel(
    providerId: ProviderId,
    modelId: ModelId,
    membership?: ProviderModelMembership,
  ): Promise<unknown>;
  savePersonalModelDraft(
    providerId: ProviderId,
    originalModelId: ModelId,
    nextModelId: ModelId,
    config: ModelConfig,
    expectedPersonalRevision: string,
    useRecommendedConfig?: boolean,
    membership?: ProviderModelMembership,
  ): Promise<unknown>;
  setPersonalModelEnabled(
    providerId: ProviderId,
    modelId: ModelId,
    enabled: boolean,
    membership?: ProviderModelMembership,
  ): Promise<unknown>;
  /** 模型组事务（docs/specs/model-group.md）：与 Provider/Model 共用同一 repository 文件锁。 */
  createPersonalModelGroup(input: {
    readonly name: string;
    readonly memberOrder?: readonly ModelGroupMemberRef[];
  }): Promise<ModelGroupConfig>;
  renamePersonalModelGroup(groupId: string, name: string): Promise<unknown>;
  deletePersonalModelGroup(groupId: string): Promise<unknown>;
  reorderPersonalModelGroups(groupIds: readonly string[]): Promise<unknown>;
  setPersonalModelGroupMembers(
    groupId: string,
    memberOrder: readonly ModelGroupMemberRef[],
  ): Promise<unknown>;
  setPersonalModelGroupEnabled(groupId: string, enabled: boolean): Promise<unknown>;
  /** 模型组整体 Primary（docs/specs/model-group.md）：只改顶层标记。 */
  setPersonalModelGroupsPrimary(isPrimary: boolean): Promise<unknown>;
  refresh(reason: string): Promise<ProviderRegistryServiceSnapshot>;
  /** 主动重读上游事实后再刷新 Registry。 */
  refreshSources?(reason: string): Promise<ProviderRegistryServiceSnapshot>;
}

export interface ProviderSettingsModelCandidateView {
  readonly kind: "candidate";
  readonly modelId: ModelId;
  readonly builtin: boolean;
  /** 发现层提供的标签，与个人配置覆盖后的展示名分开。 */
  readonly discoveredDisplayName?: string;
  readonly effectiveBuiltinConfig: ModelConfigObject;
  readonly personalExactConfig?: ModelConfigObject;
  readonly useRecommendedConfig?: boolean;
  readonly effectiveConfig: RegistryModelConfigObject | ModelConfigObject;
  readonly enabled: boolean;
  readonly executable: boolean;
  readonly selectable: boolean;
  readonly issues: readonly ConfigValidationIssue[];
}

export type ProviderSettingsModelView = ProviderSettingsModelCandidateView;

export interface ModelConfigResolution {
  readonly inheritedConfig: ModelConfigObject;
  readonly effectiveConfig: ModelConfigObject;
  readonly issues: readonly ConfigValidationIssue[];
}

export type ResolveModelConfigInput =
  | {
      readonly providerId: ProviderId;
      readonly modelId: ModelId;
    }
  | {
      readonly providerId: ProviderId;
      readonly originalModelId: ModelId;
      readonly modelId: ModelId;
      readonly personalConfig: ModelConfigObject;
    };

export interface SavePersonalModelDraftInput {
  readonly providerId: ProviderId;
  readonly originalModelId: ModelId;
  readonly nextModelId: ModelId;
  readonly personalConfig: ModelConfigObject;
  readonly useRecommendedConfig?: boolean;
  readonly basedOnRevision: number;
}

export interface ProviderSettingsProviderView extends Pick<
  ProviderConfigRule,
  "providerName" | "templateId" | "isPrimary" | "displayMode" | "proxyMode"
> {
  readonly enabled: boolean;
  readonly accountState?: import("./account-provider-state.js").AccountProviderState;
  readonly providerId: ProviderId;
  /** 当前 Effective Config 是否已经进入 Registry，可用于模型选择和创建。 */
  readonly executable: boolean;
  readonly effectiveBuiltinConfig?: ProviderConfigObject;
  readonly personalConfig?: ProviderConfigObject;
  readonly effectiveConfig: ProviderConfigObject;
  readonly issues: readonly ConfigValidationIssue[];
  readonly models: readonly ProviderSettingsModelView[];
}

export interface ProviderSettingsTemplateView {
  readonly templateId: ProviderTemplateId;
  readonly templateNameMap: ProviderTemplateNameMap;
  readonly config: ProviderConfigObject;
}

export interface ProviderSettingsView {
  readonly revision: number;
  readonly providerTemplates: readonly ProviderSettingsTemplateView[];
  readonly providerOrder: readonly ProviderId[];
  /**
   * 侧栏导航分组顺序（显式用户偏好）。空数组表示从未拖动过分组，
   * UI 按各自 canonical 顺序兜底；组 id 词表由 UI 定义与钳制。
   */
  readonly providerGroupOrder: readonly string[];
  readonly providers: readonly ProviderSettingsProviderView[];
  readonly modelGroups: readonly ModelGroupConfig[];
  /** 模型组整体 Primary（缺省 false）：只决定选择器一二级（docs/specs/model-group.md）。 */
  readonly modelGroupsPrimary: boolean;
}

export interface ProviderSettingsCreationResult {
  readonly providerId: ProviderId;
  readonly view: ProviderSettingsView;
}

export interface ModelGroupMemberCandidateView {
  readonly providerId: ProviderId;
  readonly providerLabel: string;
  readonly modelId: ModelId;
  readonly modelDisplayName?: string;
  readonly providerEnabled: boolean;
  readonly providerExecutable: boolean;
  readonly providerHidden: boolean;
  readonly modelEnabled: boolean;
  readonly modelExecutable: boolean;
  readonly reasoningLevels: readonly string[];
  readonly defaultReasoningLevel?: string;
}

export interface ModelSelectionModelView {
  readonly modelId: ModelId;
  readonly config: RegistryModelConfigObject;
}

export interface ModelSelectionProviderView extends Pick<
  ProviderConfigRule,
  "providerName" | "templateId" | "isPrimary" | "displayMode"
> {
  readonly providerId: ProviderId;
  readonly config: ProviderConfigObject;
  readonly models: readonly ModelSelectionModelView[];
}

/** 模型组候选成员；available = 该成员此刻能被 Registry 解析（在目录、未禁用、权益可对应）。 */
export interface ModelSelectionGroupMemberView extends ModelGroupMemberRef {
  readonly available: boolean;
}

export interface ModelSelectionGroupView {
  readonly groupId: string;
  readonly name: string;
  readonly members: readonly ModelSelectionGroupMemberView[];
  /** 组启用（缺省 true）：关闭后调用方过滤掉该组；旧盘缺字段按启用处理。 */
  readonly enabled: boolean;
}

export interface ModelSelectionViewInput {
  readonly selection: ModelSelection | null;
}

export interface ModelSelectionView extends Partial<EffectiveModelSelectionResult> {
  readonly revision: number;
  readonly providers: readonly ModelSelectionProviderView[];
  readonly preferredSelection?: ModelSelection;
  readonly modelGroups?: readonly ModelSelectionGroupView[];
  /** 模型组整体 Primary（缺省 false）：整节一级展开还是收进二级（docs/specs/model-group.md）。 */
  readonly modelGroupsPrimary?: boolean;
}

export class ProviderSettingsFacade {
  readonly #source: ProviderRegistryFacadeSource;
  readonly #mutations?: ProviderSettingsMutationTarget;
  readonly #providerMutationTails = new Map<ProviderId, Promise<unknown>>();

  constructor(source: ProviderRegistryFacadeSource, mutations?: ProviderSettingsMutationTarget) {
    this.#source = source;
    this.#mutations = mutations;
  }

  getView(): ProviderSettingsView {
    const snapshot = requireSnapshot(this.#source);
    return createProviderSettingsView({
      revision: snapshot.registry.revision,
      zcodeBuiltinProviders: snapshot.config.zcodeBuiltinProviders,
      zcodeBuiltinProviderTemplates: snapshot.config.zcodeBuiltinProviderTemplates,
      personalProviders: snapshot.config.personalProviders,
      personalModels: snapshot.config.personalModels,
      discoveredModelRules: snapshot.config.discoveredModelRules,
      personalProviderGroupOrder: snapshot.config.personalProviderGroupOrder,
      modelGroups: snapshot.config.personalModelGroups ?? [],
      modelGroupsPrimary: snapshot.config.personalModelGroupsPrimary ?? false,
      resolution: snapshot.resolution,
      accountStates: snapshot.account.states,
    });
  }

  getModelGroupMemberCandidates(): readonly ModelGroupMemberCandidateView[] {
    const snapshot = requireSnapshot(this.#source);
    const executableProviderIds = new Set(
      snapshot.resolution.registryProviders.map((provider) => provider.providerId),
    );
    return Object.freeze(
      snapshot.resolution.resolvedProviders.flatMap((provider) =>
        provider.models.map((model) => {
          const reasoningLevels = model.config.optionSpecs?.reasoningLevel?.values ?? [];
          return Object.freeze({
            providerId: provider.providerId,
            providerLabel: provider.providerName?.trim() || provider.providerId,
            modelId: model.modelId,
            ...(model.config.displayName == null
              ? {}
              : { modelDisplayName: model.config.displayName }),
            providerEnabled: provider.enabled,
            providerExecutable: executableProviderIds.has(provider.providerId),
            providerHidden: provider.config.visibility === "hidden",
            modelEnabled: model.enabled,
            modelExecutable: model.executable,
            reasoningLevels: Object.freeze([...reasoningLevels]),
            ...(reasoningLevels.length > 0
              ? { defaultReasoningLevel: resolveDefaultReasoningLevel(reasoningLevels) }
              : {}),
          });
        }),
      ),
    );
  }

  async refresh(reason: string): Promise<ProviderSettingsView> {
    if (this.#mutations?.refreshSources) {
      await this.#mutations.refreshSources(`settings:${reason}`);
    } else {
      await this.#source.refresh(reason);
    }
    return this.getView();
  }

  resolveModelConfig(input: ResolveModelConfigInput): ModelConfigResolution {
    const snapshot = requireSnapshot(this.#source);
    const provider = requireEffectiveProvider(snapshot, input.providerId);
    if (!("personalConfig" in input)) {
      const modelRules = ModelConfigRules.composeEffective(
        snapshot.config.zcodeBuiltinModelRules,
        snapshot.config.personalModels,
        snapshot.config.discoveredModelRules,
      );
      const config = modelRules.resolve({
        providerId: input.providerId,
        templateId: provider.templateId,
        modelId: input.modelId,
        apiType: provider.config.api?.type,
        baseUrl: provider.config.api?.baseUrl,
      });
      return Object.freeze({
        inheritedConfig: config.toJSON(),
        effectiveConfig: config.toJSON(),
        issues: Object.freeze([
          ...config.validateComplete(["providers", input.providerId, "models", input.modelId]),
        ]),
      });
    }

    const personalConfig = parseModelConfig(input.personalConfig);
    const inheritedConfig = snapshot.config.zcodeBuiltinModelRules.resolve({
      providerId: input.providerId,
      templateId: provider.templateId,
      modelId: input.modelId,
      apiType: provider.config.api?.type,
      baseUrl: provider.config.api?.baseUrl,
    });
    let personalRules = snapshot.config.personalModels;
    if (input.originalModelId !== input.modelId) {
      personalRules = personalRules.renameExactModel(
        input.providerId,
        input.originalModelId,
        input.modelId,
      );
    }
    // 此入口预览智能配置草稿；固定模式不请求推荐，重新开启时不能沿用旧固定标记。
    personalRules = personalRules.setExact(input.providerId, input.modelId, personalConfig, true);
    const config = ModelConfigRules.composeEffective(
      snapshot.config.zcodeBuiltinModelRules,
      personalRules,
      snapshot.config.discoveredModelRules,
    ).resolve({
      providerId: input.providerId,
      templateId: provider.templateId,
      modelId: input.modelId,
      apiType: provider.config.api?.type,
      baseUrl: provider.config.api?.baseUrl,
    });
    return Object.freeze({
      inheritedConfig: inheritedConfig.toJSON(),
      effectiveConfig: config.toJSON(),
      issues: Object.freeze([
        ...config.validateComplete(["providers", input.providerId, "models", input.modelId]),
      ]),
    });
  }

  onDidChange(listener: (view: ProviderSettingsView) => void): () => void {
    return this.#source.onDidChange(() => listener(this.getView()));
  }

  createPersonalProvider(input?: {
    readonly templateId?: ProviderTemplateId;
    readonly providerName?: string;
    readonly locale?: ProviderTemplateLocale;
    readonly initialConfig?: ProviderConfigObject;
  }): Promise<ProviderSettingsCreationResult> {
    return this.#mutateWithResult("create-provider", (target) =>
      target.createPersonalProvider({
        ...(input?.templateId ? { templateId: input.templateId } : {}),
        ...(input?.providerName ? { providerName: input.providerName } : {}),
        ...(input?.locale ? { locale: input.locale } : {}),
        ...(input?.initialConfig
          ? { initialConfig: parseProviderConfig(input.initialConfig) }
          : {}),
      }),
    ).then(({ result, view }) => ({ providerId: result.providerId, view }));
  }

  savePersonalProviderOverlay(
    providerId: ProviderId,
    config: ProviderConfigObject,
    metadata?: Pick<
      ProviderConfigRule,
      "providerName" | "templateId" | "enabled" | "isPrimary" | "displayMode" | "proxyMode"
    >,
  ): Promise<ProviderSettingsView> {
    return this.#mutateProvider(providerId, "save-provider", (target) =>
      target.savePersonalProviderOverlay(
        providerId,
        parseProviderConfig(config),
        this.#modelMembership(providerId),
        metadata,
      ),
    );
  }

  deletePersonalProvider(providerId: ProviderId): Promise<ProviderSettingsView> {
    return this.#mutateProvider(providerId, "delete-provider", (target) =>
      target.deletePersonalProvider(providerId),
    );
  }

  reorderPersonalProviders(
    providerIds: readonly ProviderId[],
    providerGroupOrder?: readonly string[],
  ): Promise<ProviderSettingsView> {
    return this.#mutate("reorder-providers", (target) =>
      target.reorderPersonalProviders(providerIds, providerGroupOrder),
    );
  }

  reorderPersonalModels(
    providerId: ProviderId,
    modelIds: readonly ModelId[],
  ): Promise<ProviderSettingsView> {
    return this.#mutateProvider(providerId, "reorder-models", (target) =>
      target.reorderPersonalModels(providerId, modelIds, this.#modelMembership(providerId)),
    );
  }

  syncDiscoveredProviderModels(
    providerId: ProviderId,
    models: readonly { readonly modelId: ModelId; readonly config: ModelConfigObject }[],
  ): Promise<{ readonly added: number; readonly updated: number }> {
    return this.#mutateProviderWithResult(providerId, "sync-discovered-models", (target) =>
      target.syncDiscoveredProviderModels(
        providerId,
        models.map((model) => ({ modelId: model.modelId, config: parseModelConfig(model.config) })),
        this.#modelMembership(providerId),
      ),
    ).then(({ result }) => result);
  }

  addPersonalModel(
    providerId: ProviderId,
    modelId: ModelId,
    config: ModelConfigObject,
    useRecommendedConfig?: boolean,
  ): Promise<ProviderSettingsView> {
    return this.#mutateProvider(providerId, "add-model", (target) =>
      target.addPersonalModel(
        providerId,
        modelId,
        parseModelConfig(config),
        this.#modelMembership(providerId),
        useRecommendedConfig,
      ),
    );
  }

  renamePersonalModel(
    providerId: ProviderId,
    currentModelId: ModelId,
    nextModelId: ModelId,
  ): Promise<ProviderSettingsView> {
    return this.#mutateProvider(providerId, "rename-model", (target) =>
      target.renamePersonalModel(
        providerId,
        currentModelId,
        nextModelId,
        this.#modelMembership(providerId),
      ),
    );
  }

  deletePersonalModel(providerId: ProviderId, modelId: ModelId): Promise<ProviderSettingsView> {
    return this.#mutateProvider(providerId, "delete-model", (target) =>
      target.deletePersonalModel(providerId, modelId, this.#modelMembership(providerId)),
    );
  }

  savePersonalModelDraft(input: SavePersonalModelDraftInput): Promise<ProviderSettingsView> {
    return this.#mutateProvider(input.providerId, "save-model-draft", async (target) => {
      const snapshot = requireSnapshot(this.#source);
      if (snapshot.registry.revision !== input.basedOnRevision) {
        throw new Error(
          `Provider Settings revision conflict: expected ${input.basedOnRevision}, current ${snapshot.registry.revision}`,
        );
      }
      const parsedConfig = parseModelConfig(input.personalConfig);
      await target.savePersonalModelDraft(
        input.providerId,
        input.originalModelId,
        input.nextModelId,
        parsedConfig,
        snapshot.config.personalRevision,
        input.useRecommendedConfig,
        this.#modelMembership(input.providerId, snapshot),
      );
    });
  }

  setPersonalModelEnabled(
    providerId: ProviderId,
    modelId: ModelId,
    enabled: boolean,
  ): Promise<ProviderSettingsView> {
    return this.#mutateProvider(providerId, "set-model-enabled", (target) =>
      target.setPersonalModelEnabled(
        providerId,
        modelId,
        enabled,
        this.#modelMembership(providerId),
      ),
    );
  }

  // ── 模型组设置（docs/specs/model-group.md）──

  createModelGroup(input: {
    readonly name: string;
    readonly memberOrder?: readonly ModelGroupMemberRef[];
  }): Promise<ProviderSettingsView> {
    return this.#mutate("create-model-group", (target) => target.createPersonalModelGroup(input));
  }

  renameModelGroup(groupId: string, name: string): Promise<ProviderSettingsView> {
    return this.#mutate("rename-model-group", (target) =>
      target.renamePersonalModelGroup(groupId, name),
    );
  }

  deleteModelGroup(groupId: string): Promise<ProviderSettingsView> {
    return this.#mutate("delete-model-group", (target) => target.deletePersonalModelGroup(groupId));
  }

  reorderModelGroups(groupIds: readonly string[]): Promise<ProviderSettingsView> {
    return this.#mutate("reorder-model-groups", (target) =>
      target.reorderPersonalModelGroups(groupIds),
    );
  }

  setModelGroupMembers(
    groupId: string,
    memberOrder: readonly ModelGroupMemberRef[],
  ): Promise<ProviderSettingsView> {
    return this.#mutate("set-model-group-members", (target) =>
      target.setPersonalModelGroupMembers(groupId, memberOrder),
    );
  }

  setModelGroupEnabled(groupId: string, enabled: boolean): Promise<ProviderSettingsView> {
    return this.#mutate("set-model-group-enabled", (target) =>
      target.setPersonalModelGroupEnabled(groupId, enabled),
    );
  }

  setModelGroupsPrimary(isPrimary: boolean): Promise<ProviderSettingsView> {
    return this.#mutate("set-model-groups-primary", (target) =>
      target.setPersonalModelGroupsPrimary(isPrimary),
    );
  }

  #modelMembership(
    providerId: ProviderId,
    snapshot = requireSnapshot(this.#source),
  ): ProviderModelMembership {
    const provider = snapshot.resolution.resolvedProviders.find(
      (item) => item.providerId === providerId,
    );
    if (!provider) throw new Error(`Provider 不存在: ${providerId}`);
    // 配置成员与可执行模型不是同一名单：禁用、无权益和不完整模型仍可编辑。
    // Account 的空/替换名单也必须原样使用，不能再与静态 Built-in 取并集。
    return Object.freeze({
      providerId,
      inheritedModelIds: Object.freeze([
        ...excludeDeletedModelIds(
          provider.config.builtinModelIds,
          provider.config.excludedModelIds,
        ),
      ]),
      personalRevision: snapshot.config.personalRevision,
      assertCurrent: () => {
        if (this.#source.getSnapshot() !== snapshot)
          throw new Error("Provider Settings snapshot revision conflict");
      },
    });
  }

  async #mutate(
    reason: string,
    operation: (target: ProviderSettingsMutationTarget) => Promise<unknown>,
  ): Promise<ProviderSettingsView> {
    if (!this.#mutations) throw new Error("ProviderSettingsFacade 未配置写入目标");
    await operation(this.#mutations);
    await this.#mutations.refresh(`settings:${reason}`);
    return this.getView();
  }

  #mutateProviderWithResult<TResult>(
    providerId: ProviderId,
    reason: string,
    operation: (target: ProviderSettingsMutationTarget) => Promise<TResult>,
  ): Promise<{ readonly result: TResult; readonly view: ProviderSettingsView }> {
    const previous = this.#providerMutationTails.get(providerId) ?? Promise.resolve();
    const result = previous
      .catch(() => undefined)
      .then(() => this.#mutateWithResult(reason, operation));
    this.#providerMutationTails.set(providerId, result);
    const cleanup = () => {
      if (this.#providerMutationTails.get(providerId) === result) {
        this.#providerMutationTails.delete(providerId);
      }
    };
    void result.then(cleanup, cleanup);
    return result;
  }

  #mutateProvider(
    providerId: ProviderId,
    reason: string,
    operation: (target: ProviderSettingsMutationTarget) => Promise<unknown>,
  ): Promise<ProviderSettingsView> {
    const previous = this.#providerMutationTails.get(providerId) ?? Promise.resolve();
    const waitForPrevious = previous.catch(() => undefined);
    const result = waitForPrevious.then(() => this.#mutate(reason, operation));
    this.#providerMutationTails.set(providerId, result);
    const cleanup = () => {
      if (this.#providerMutationTails.get(providerId) === result) {
        this.#providerMutationTails.delete(providerId);
      }
    };
    void result.then(cleanup, cleanup);
    return result;
  }

  async waitForProviderOperations(providerId: ProviderId): Promise<void> {
    await this.#providerMutationTails.get(providerId);
  }

  async #mutateWithResult<TResult>(
    reason: string,
    operation: (target: ProviderSettingsMutationTarget) => Promise<TResult>,
  ): Promise<{ readonly result: TResult; readonly view: ProviderSettingsView }> {
    if (!this.#mutations) throw new Error("ProviderSettingsFacade 未配置写入目标");
    const result = await operation(this.#mutations);
    await this.#mutations.refresh(`settings:${reason}`);
    return { result, view: this.getView() };
  }
}

export class ModelSelectionFacade {
  readonly #source: ProviderRegistryFacadeSource;
  readonly #classifyProvider: ModelSelectionProviderClassifier;
  readonly #resolveLegacyReasoningLevel?: (
    snapshot: ProviderRegistryServiceSnapshot,
    selection: ModelSelection,
  ) => string | undefined;

  constructor(
    source: ProviderRegistryFacadeSource,
    classifyProvider: ModelSelectionProviderClassifier = () => "ordinary",
    resolveLegacyReasoningLevel?: (
      snapshot: ProviderRegistryServiceSnapshot,
      selection: ModelSelection,
    ) => string | undefined,
  ) {
    this.#source = source;
    this.#classifyProvider = classifyProvider;
    this.#resolveLegacyReasoningLevel = resolveLegacyReasoningLevel;
  }

  getView(
    configuredDefault?: ModelSelection,
    revision?: number,
    input?: ModelSelectionViewInput,
  ): ModelSelectionView {
    // 账号事实与候选从同一已应用快照读取；不把最新 Settings 配给旧 Registry。
    const snapshot = input ? requireSnapshot(this.#source) : this.#source.getSnapshot();
    const registry = snapshot?.registry ?? this.#source.getView();
    const resolveLegacyReasoningLevel =
      snapshot && this.#resolveLegacyReasoningLevel
        ? (selection: ModelSelection) => this.#resolveLegacyReasoningLevel!(snapshot, selection)
        : undefined;
    // 默认偏好只归一化档位，不借此改写账号身份或保存配置。
    const normalizedDefault =
      configuredDefault && resolveLegacyReasoningLevel
        ? (resolveEffectiveModelSelection({
            selection: configuredDefault,
            registry,
            classifyProvider: () => "ordinary",
            resolveLegacyReasoningLevel,
          }).effectiveSelection ?? undefined)
        : configuredDefault;
    const initial = resolveInitialModelSelection({
      registry,
      configuredDefault: normalizedDefault,
    });
    return Object.freeze({
      revision: revision ?? registry.revision,
      providers: Object.freeze(
        registry.providers
          .filter((provider) => provider.config.visibility !== "hidden")
          .map(projectModelSelectionProviderView),
      ),
      ...(initial.source === "none" ? {} : { preferredSelection: initial.selection }),
      // 组候选来自个人配置 + Registry 可解析性投影；组不进 providers（不是假供应商）。
      // 整体 Primary 同步透传：选择器按整节决定一二级，不再看逐组标记。
      ...(snapshot?.config.personalModelGroups?.length
        ? {
            modelGroups: Object.freeze(
              projectModelSelectionGroups(snapshot.config.personalModelGroups, registry),
            ),
            modelGroupsPrimary: snapshot.config.personalModelGroupsPrimary ?? false,
          }
        : {}),
      ...(input
        ? resolveEffectiveModelSelection({
            selection: input.selection,
            registry,
            accountStates: snapshot?.account.states,
            classifyProvider: this.#classifyProvider,
            resolveLegacyReasoningLevel,
          })
        : {}),
    });
  }

  onDidChange(listener: (view: ModelSelectionView) => void): () => void {
    return this.#source.onDidChange(() => listener(this.getView()));
  }
}

/** 把一个已进入 Registry 的 Provider 投影为标准模型选择候选。调用方负责产品作用域。 */
export function projectModelSelectionProviderView(
  provider: ProviderRegistryView["providers"][number],
): ModelSelectionProviderView {
  return Object.freeze({
    providerId: provider.providerId,
    providerName: provider.providerName,
    templateId: provider.templateId,
    // 无快照或旧数据缺字段时按 isPrimary 旧规则派生：isPrimary true → expanded，否则 submenu。
    isPrimary: provider.isPrimary ?? false,
    displayMode: resolveProviderDisplayMode(provider),
    config: serializeRegistryProviderConfig(provider.config),
    models: Object.freeze(
      provider.models.map((model) =>
        Object.freeze({
          modelId: model.modelId,
          config: serializeRegistryModelConfig(model.config),
        }),
      ),
    ),
  });
}

/** 模型组候选投影：停用组直接过滤；成员可用性按 Registry 当前视图逐个判定，组本身不进 providers。 */
export function projectModelSelectionGroups(
  modelGroups: readonly ModelGroupConfig[],
  registry: ProviderRegistryView,
): readonly ModelSelectionGroupView[] {
  return modelGroups
    .filter((group) => isModelGroupEnabled(group))
    .map((group) =>
      Object.freeze({
        groupId: group.groupId,
        name: group.name,
        enabled: true,
        members: Object.freeze(
          group.memberOrder.map(
            (member): ModelSelectionGroupMemberView =>
              Object.freeze({
                ...member,
                available: isModelGroupMemberAvailable(member, registry),
              }),
          ),
        ),
      }),
    );
}

export function isModelGroupMemberAvailable(
  member: ModelGroupMemberRef,
  registry: ProviderRegistryView,
): boolean {
  const provider = registry.providers.find(
    (candidate) => candidate.providerId === member.providerId,
  );
  return provider?.models.some((model) => model.modelId === member.modelId) === true;
}

function requireSnapshot(source: ProviderRegistryFacadeSource): ProviderRegistryServiceSnapshot {
  const snapshot = source.getSnapshot();
  if (!snapshot) throw new Error("ProviderRegistryService 尚未 start()");
  return snapshot;
}

function requireEffectiveProvider(
  snapshot: ProviderRegistryServiceSnapshot,
  providerId: ProviderId,
): ProviderConfigRule {
  const provider = snapshot.resolution.effectiveProviders.getRule(providerId);
  if (!provider) throw new Error(`Provider 不存在: ${providerId}`);
  return provider;
}

function createProviderSettingsView(input: {
  revision: number;
  zcodeBuiltinProviders: ProviderRegistryServiceSnapshot["config"]["zcodeBuiltinProviders"];
  zcodeBuiltinProviderTemplates: ProviderRegistryServiceSnapshot["config"]["zcodeBuiltinProviderTemplates"];
  personalProviders: ProviderRegistryServiceSnapshot["config"]["personalProviders"];
  personalModels: ProviderRegistryServiceSnapshot["config"]["personalModels"];
  discoveredModelRules: ProviderRegistryServiceSnapshot["config"]["discoveredModelRules"];
  personalProviderGroupOrder?: readonly string[];
  modelGroups: readonly ModelGroupConfig[];
  modelGroupsPrimary: boolean;
  resolution: ProviderConfigResolution;
  accountStates?: import("./account-provider-state.js").AccountProviderStates;
}): ProviderSettingsView {
  const executableProviderIds = new Set(
    input.resolution.registryProviders.map((provider) => provider.providerId),
  );
  const projectProvider = (provider: (typeof input.resolution.resolvedProviders)[number]) => {
    const personalConfig = input.personalProviders.get(provider.providerId);
    return Object.freeze({
      providerId: provider.providerId,
      providerName: provider.providerName,
      templateId: provider.templateId,
      enabled: provider.enabled,
      isPrimary: provider.isPrimary ?? false,
      displayMode: resolveProviderDisplayMode(provider),
      proxyMode: provider.proxyMode,
      ...(input.accountStates?.[provider.providerId]
        ? { accountState: input.accountStates[provider.providerId] }
        : {}),
      executable: executableProviderIds.has(provider.providerId),
      ...(provider.templateConfig ? { templateConfig: provider.templateConfig.toJSON() } : {}),
      ...(provider.effectiveBuiltinConfig
        ? { effectiveBuiltinConfig: provider.effectiveBuiltinConfig.toJSON() }
        : {}),
      // personalConfig 与 effectiveConfig 是配置回显，不是模型名单：它们仍带完整的
      // builtinModelIds/personalModelIds/modelOrder，也带 excludedModelIds 本身。
      // 用户删除过的模型只从下方 models 里消失，不在这两个对象里被抹掉。
      // 任何要判断"这个 Provider 有哪些模型"的地方都必须读 provider.models，
      // 不要直接遍历 effectiveConfig.builtinModelIds。
      ...(personalConfig ? { personalConfig: personalConfig.toJSON() } : {}),
      effectiveConfig: provider.config.toJSON(),
      issues: provider.providerIssues,
      models: Object.freeze(
        provider.models.map((model) => {
          const personalModelConfig = input.personalModels.getExact(
            provider.providerId,
            model.modelId,
          );
          const personalModelRule = input.personalModels.getExactRule(
            provider.providerId,
            model.modelId,
          );
          const discoveredDisplayName = input.discoveredModelRules?.getExact(
            provider.providerId,
            model.modelId,
          )?.displayName;
          return Object.freeze({
            kind: model.kind,
            modelId: model.modelId,
            builtin: model.source === "builtin",
            ...(discoveredDisplayName ? { discoveredDisplayName } : {}),
            effectiveBuiltinConfig: model.effectiveBuiltinConfig.toJSON(),
            ...(personalModelConfig ? { personalExactConfig: personalModelConfig.toJSON() } : {}),
            ...(personalModelRule
              ? { useRecommendedConfig: personalModelRule.type !== "manual-provider-model" }
              : {}),
            effectiveConfig: model.config.toJSON(),
            enabled: model.enabled,
            executable: model.executable,
            selectable: model.selectable,
            issues: model.issues,
          });
        }),
      ),
    });
  };
  const configuredProviders = input.resolution.resolvedProviders.filter(
    (provider) => provider.config.visibility !== "hidden",
  );
  return Object.freeze({
    revision: input.revision,
    providerTemplates: Object.freeze(
      (input.zcodeBuiltinProviderTemplates ?? ProviderTemplateMap.empty())
        .entries()
        .map(([templateId, template]) =>
          Object.freeze({
            templateId,
            templateNameMap: template.templateNameMap,
            config: template.config.toJSON(),
          }),
        ),
    ),
    providerOrder: Object.freeze(
      configuredProviders
        .filter((provider) => provider.config.group === "standard-personal")
        .map((provider) => provider.providerId),
    ),
    providerGroupOrder: Object.freeze([...(input.personalProviderGroupOrder ?? [])]),
    providers: Object.freeze(configuredProviders.map(projectProvider)),
    modelGroups: Object.freeze(input.modelGroups),
    modelGroupsPrimary: input.modelGroupsPrimary,
  });
}
