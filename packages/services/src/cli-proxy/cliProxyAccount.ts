/**
 * CLI Proxy 账号面：OAuth 登录单步、管理面 credentials、数据面 /v1/models。
 *
 * 状态所有者仍是 CliProxyService（端口/key 同源）；本模块只放与运行态无关的
 * 纯 HTTP 封装：调用方先保证代理 running（stopped 时直接返回 proxy-stopped，
 * 不拉起——按需启动的判定只走 provider 配置）。
 * OAuth 落盘即被代理热加载（file watcher + CONFIG RELOAD 实测），我方不写 config。
 */
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  parseCliProxyQuotaSignals,
  type CliProxyLoginChannel,
  type CliProxyModelCapabilities,
  type CliProxyModelsSnapshot,
  type CliProxyQuotaSnapshot,
  type CliProxyQuotaWindow,
} from "@zcode/shared";
import { createServiceLogger } from "../logger/serviceLogger.js";
import {
  readKeyFileIfExists,
  resolveCliProxyLayout,
  type CliProxyLayout,
} from "./cliProxyVersions.js";

const logger = createServiceLogger("cliProxyAccount");

const REQUEST_TIMEOUT_MS = 20_000;

export interface CliProxyAccountContext {
  layout?: CliProxyLayout;
  /** 当前运行端口（CliProxyService 快照）；null 表示未启动。 */
  port: number | null;
  fetchImpl?: typeof fetch;
}

interface ManagementCredentialsFile {
  id?: unknown;
  /** 凭据文件名（buildAuthFileEntry 的 name 字段）。 */
  name?: unknown;
  account?: unknown;
  email?: unknown;
  label?: unknown;
  provider?: unknown;
  quota?: { observed_at?: unknown; signals?: unknown };
  model_quotas?: unknown;
}

function toNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function managementHeaders(layout: CliProxyLayout): Promise<Record<string, string> | null> {
  const key = await readKeyFileIfExists(layout.managementKeyFile);
  if (!key) return null;
  return { Authorization: `Bearer ${key}` };
}

async function dataHeaders(layout: CliProxyLayout): Promise<Record<string, string> | null> {
  const key = await readKeyFileIfExists(layout.dataKeyFile);
  if (!key) return null;
  return { Authorization: `Bearer ${key}` };
}

/**
 * 取授权 URL 与 state（浏览器授权第一步）。
 * 必须带 is_webui=true：代理只在此时才为本次登录起该渠道专属端口的回调转发器
 *（源码 internal/api/handlers/management/auth_files_provider_oauth.go 的 isWebUIRequest →
 * startCallbackForwarder(channelCallbackPort)；codex=1455、claude=54545）。
 * 不带该参数时没有进程监听回调端口，浏览器回跳必然 ERR_CONNECTION_REFUSED
 *（codex 真机复现 2026-10-14，OpenAI 侧表现为 invalid_auth_step）。
 */
export async function getCliProxyAuthUrl(
  context: CliProxyAccountContext,
  channel: CliProxyLoginChannel,
): Promise<{
  url: string;
  state: string;
  fallbackHint: string | null;
}> {
  const layout = context.layout ?? resolveCliProxyLayout();
  if (context.port === null) throw new Error("proxy-stopped");
  const headers = await managementHeaders(layout);
  if (!headers) throw new Error("management-key-missing");
  // 必须带 is_webui=true：代理只在此时才为本次登录起 1455 回调转发器
  //（源码 internal/api/handlers/management/auth_files_provider_oauth.go 的 isWebUIRequest →
  // startCallbackForwarder(codexCallbackPort)）。redirect_uri 在二进制里写死
  // http://localhost:1455/auth/callback，而不带该参数时没有进程监听 1455，浏览器回跳
  // 必然 ERR_CONNECTION_REFUSED，OpenAI 侧表现为 invalid_auth_step（真机复现 2026-10-14）。
  const response = await fetchWithTimeout(
    `http://127.0.0.1:${context.port}/v8/management/oauth/auth-url?provider=${channel}&is_webui=true`,
    { headers },
    context.fetchImpl,
  );
  if (!response.ok) throw new Error(`auth-url 失败：HTTP ${response.status}`);
  const body = (await response.json()) as { url?: unknown; state?: unknown };
  const url = typeof body.url === "string" ? body.url : "";
  const state = typeof body.state === "string" ? body.state : "";
  if (!url || !state) throw new Error("auth-url 返回缺 url/state");
  // 回调端口 1455 被占时转发器未必报错（实测仍返回 200），降级提示留在轮询超时后给出。
  return { url, state, fallbackHint: null };
}

/** 轮询授权状态：wait → 继续；ok/success → 完成；error → 失败。 */
/* eslint-disable max-lines -- OAuth、模型目录与额度共用 CLI Proxy 账号面的请求上下文和缓存。 */
export async function pollCliProxyAuthStatus(
  context: CliProxyAccountContext,
  state: string,
): Promise<"wait" | "ok"> {
  const layout = context.layout ?? resolveCliProxyLayout();
  if (context.port === null) throw new Error("proxy-stopped");
  const headers = await managementHeaders(layout);
  if (!headers) throw new Error("management-key-missing");
  const response = await fetchWithTimeout(
    `http://127.0.0.1:${context.port}/v8/management/oauth/status?state=${encodeURIComponent(state)}`,
    { headers },
    context.fetchImpl,
  );
  if (!response.ok) throw new Error(`status 失败：HTTP ${response.status}`);
  const body = (await response.json()) as { status?: unknown };
  const status = typeof body.status === "string" ? body.status.toLowerCase() : "";
  if (status === "ok" || status === "success" || status === "authorized" || status === "done")
    return "ok";
  if (status === "error" || status === "failed" || status === "expired")
    throw new Error(`授权失败：${status}`);
  return "wait";
}

/** 提交回调（浏览器回跳带回 code 时由 UI 转交；多数实现轮询即完成，此步可选）。 */
export async function submitCliProxyAuthCallback(
  context: CliProxyAccountContext,
  channel: CliProxyLoginChannel,
  payload: Record<string, string>,
): Promise<void> {
  const layout = context.layout ?? resolveCliProxyLayout();
  if (context.port === null) throw new Error("proxy-stopped");
  const headers = await managementHeaders(layout);
  if (!headers) throw new Error("management-key-missing");
  const response = await fetchWithTimeout(
    `http://127.0.0.1:${context.port}/v8/management/oauth/callback`,
    {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ ...payload, provider: channel }),
    },
    context.fetchImpl,
  );
  if (!response.ok) throw new Error(`callback 失败：HTTP ${response.status}`);
}

/**
 * 模型清单动态拉取：数据面 `GET /v1/models` + 缓存 + 失败回退。
 * 全仓无先例、属新写。lastGood 只在内存（进程重启即丢，按"重启即不可信"处理）。
 */
const CODEX_MODEL_CATALOG_CLIENT_VERSION = "0.153.0";
const modelsCache = new Map<
  string,
  { models: CliProxyModelsSnapshot["models"]; fetchedAt: number }
>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseModelIds(body: unknown): string[] {
  if (!isRecord(body) || !Array.isArray(body.data)) {
    throw new Error("/v1/models 返回格式无效");
  }
  const ids = body.data.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.id !== "string" || !entry.id.trim()) return [];
    return [entry.id.trim()];
  });
  if (ids.length === 0) throw new Error("/v1/models 未返回有效模型");
  return [...new Set(ids)];
}

function parseModelCapabilities(value: unknown): CliProxyModelCapabilities | null {
  if (!isRecord(value)) return null;
  const capabilities: {
    contextWindow?: number;
    maxContextWindow?: number;
    inputModalities?: readonly string[];
    supportsImageDetailOriginal?: boolean;
    reasoningLevels?: readonly string[];
  } = {};
  if (Number.isSafeInteger(value.context_window) && (value.context_window as number) > 0) {
    capabilities.contextWindow = value.context_window as number;
  }
  if (Number.isSafeInteger(value.max_context_window) && (value.max_context_window as number) > 0) {
    capabilities.maxContextWindow = value.max_context_window as number;
  }
  if (
    Array.isArray(value.input_modalities) &&
    value.input_modalities.every((item) => typeof item === "string")
  ) {
    capabilities.inputModalities = [...new Set(value.input_modalities as string[])];
  }
  if (typeof value.supports_image_detail_original === "boolean") {
    capabilities.supportsImageDetailOriginal = value.supports_image_detail_original;
  }
  if (
    Array.isArray(value.supported_reasoning_levels) &&
    value.supported_reasoning_levels.every((item) => typeof item === "string")
  ) {
    capabilities.reasoningLevels = [...new Set(value.supported_reasoning_levels as string[])];
  }
  return Object.keys(capabilities).length > 0 ? capabilities : null;
}

async function fetchCliProxyModelCapabilities(
  context: CliProxyAccountContext,
  headers: Record<string, string>,
): Promise<{ capabilities: Map<string, CliProxyModelCapabilities>; error: string | null }> {
  try {
    const response = await fetchWithTimeout(
      `http://127.0.0.1:${context.port}/v1/models?client_version=${CODEX_MODEL_CATALOG_CLIENT_VERSION}`,
      { headers },
      context.fetchImpl,
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body: unknown = await response.json();
    if (!isRecord(body) || !Array.isArray(body.data)) {
      throw new Error("Codex 能力目录返回格式无效");
    }
    const capabilities = new Map<string, CliProxyModelCapabilities>();
    for (const entry of body.data) {
      if (!isRecord(entry) || typeof entry.slug !== "string" || !entry.slug.trim()) continue;
      const normalized = parseModelCapabilities(entry);
      if (normalized) capabilities.set(entry.slug.trim(), normalized);
    }
    if (capabilities.size === 0) throw new Error("Codex 能力目录没有有效模型信息");
    return { capabilities, error: null };
  } catch (error) {
    return {
      capabilities: new Map(),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function fetchCliProxyModels(
  context: CliProxyAccountContext,
  cacheKey = "default",
  channel: CliProxyLoginChannel = "codex",
): Promise<CliProxyModelsSnapshot> {
  const layout = context.layout ?? resolveCliProxyLayout();
  const scopedCacheKey = `${layout.root}:${context.port ?? "stopped"}:${channel}:${cacheKey}`;
  const previous = modelsCache.get(scopedCacheKey);
  const cachedModels = previous?.models ?? [];
  if (context.port === null) {
    return {
      models: cachedModels,
      fetchedAt: previous?.fetchedAt ?? Date.now(),
      stale: true,
      capabilitiesStale: true,
      capabilitiesError: "proxy-stopped",
      error: "proxy-stopped",
    };
  }
  const headers = await dataHeaders(layout);
  if (!headers) {
    return {
      models: cachedModels,
      fetchedAt: previous?.fetchedAt ?? Date.now(),
      stale: true,
      capabilitiesStale: true,
      capabilitiesError: "data-key-missing",
      error: "data-key-missing",
    };
  }
  try {
    const response = await fetchWithTimeout(
      `http://127.0.0.1:${context.port}/v1/models`,
      { headers },
      context.fetchImpl,
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body: unknown = await response.json();
    const ids = parseModelIds(body);
    const capabilitiesResult =
      channel === "codex"
        ? await fetchCliProxyModelCapabilities(context, headers)
        : { capabilities: new Map<string, CliProxyModelCapabilities>(), error: null };
    const models = ids.map((id) => {
      const discovered = capabilitiesResult.capabilities.get(id);
      const cached = previous?.models.find((model) => model.id === id)?.capabilities;
      const capabilities = discovered ?? (capabilitiesResult.error ? cached : undefined);
      return { id, ...(capabilities ? { capabilities } : {}) };
    });
    const fetchedAt = Date.now();
    modelsCache.set(scopedCacheKey, { models, fetchedAt });
    return {
      models,
      fetchedAt,
      stale: false,
      capabilitiesStale: capabilitiesResult.error !== null,
      capabilitiesError: capabilitiesResult.error,
      error: null,
    };
  } catch (error) {
    logger.warn("cli-proxy models fetch failed, falling back to cache", {
      message: error instanceof Error ? error.message : String(error),
    });
    return {
      models: cachedModels,
      fetchedAt: previous?.fetchedAt ?? Date.now(),
      stale: true,
      capabilitiesStale: true,
      capabilitiesError: error instanceof Error ? error.message : String(error),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * 账号模型清单：管理面 `GET /v8/management/credentials/models?name=<凭据文件名>`。
 *
 * 只保留该账号命名空间下的带前缀 id（`<prefix>/<model>`）：账号 provider 的模型
 * 必须是能唯一点名该凭据的 id，否则会和其它账号的裸模型名冲突（spec「账号前缀与模型路由」）。
 * 能力目录仍是实例级 `/v1/models?client_version=`，按带前缀的精确 id 匹配 slug。
 */
export async function fetchCliProxyCredentialModels(
  context: CliProxyAccountContext,
  credentialName: string,
  prefix: string,
  cacheKey = credentialName,
): Promise<CliProxyModelsSnapshot> {
  const layout = context.layout ?? resolveCliProxyLayout();
  const scopedCacheKey = `${layout.root}:${context.port ?? "stopped"}:credential:${prefix}:${cacheKey}`;
  const previous = modelsCache.get(scopedCacheKey);
  const cachedModels = previous?.models ?? [];
  if (context.port === null) {
    return {
      models: cachedModels,
      fetchedAt: previous?.fetchedAt ?? Date.now(),
      stale: true,
      capabilitiesStale: true,
      capabilitiesError: "proxy-stopped",
      error: "proxy-stopped",
    };
  }
  const headers = await managementHeaders(layout);
  if (!headers) {
    return {
      models: cachedModels,
      fetchedAt: previous?.fetchedAt ?? Date.now(),
      stale: true,
      capabilitiesStale: true,
      capabilitiesError: "management-key-missing",
      error: "management-key-missing",
    };
  }
  try {
    const response = await fetchWithTimeout(
      `http://127.0.0.1:${context.port}/v8/management/credentials/models?name=${encodeURIComponent(credentialName)}`,
      { headers },
      context.fetchImpl,
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body: unknown = await response.json();
    if (!isRecord(body) || !Array.isArray(body.models)) {
      throw new Error("账号模型清单返回格式无效");
    }
    const prefixRoot = `${prefix}/`;
    const ids = [
      ...new Set(
        body.models.flatMap((entry) => {
          if (!isRecord(entry) || typeof entry.id !== "string") return [];
          const id = entry.id.trim();
          return id.startsWith(prefixRoot) && id.length > prefixRoot.length ? [id] : [];
        }),
      ),
    ];
    if (ids.length === 0) throw new Error("账号模型清单为空（前缀尚未生效）");
    const catalogHeaders = await dataHeaders(layout);
    const capabilitiesResult =
      catalogHeaders === null
        ? { capabilities: new Map<string, CliProxyModelCapabilities>(), error: "data-key-missing" }
        : await fetchCliProxyModelCapabilities(context, catalogHeaders);
    const models = ids.map((id) => {
      const discovered = capabilitiesResult.capabilities.get(id);
      const cached = previous?.models.find((model) => model.id === id)?.capabilities;
      const capabilities = discovered ?? (capabilitiesResult.error ? cached : undefined);
      return {
        id,
        displayName: id.slice(prefixRoot.length),
        ...(capabilities ? { capabilities } : {}),
      };
    });
    const fetchedAt = Date.now();
    modelsCache.set(scopedCacheKey, { models, fetchedAt });
    return {
      models,
      fetchedAt,
      stale: false,
      capabilitiesStale: capabilitiesResult.error !== null,
      capabilitiesError: capabilitiesResult.error,
      error: null,
    };
  } catch (error) {
    logger.warn("cli-proxy credential models fetch failed, falling back to cache", {
      message: error instanceof Error ? error.message : String(error),
    });
    return {
      models: cachedModels,
      fetchedAt: previous?.fetchedAt ?? Date.now(),
      stale: true,
      capabilitiesStale: true,
      capabilitiesError: error instanceof Error ? error.message : String(error),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** 读凭据文件里已落盘的账号前缀（管理面列表不返回该字段，文件是事实源）。 */
export async function readCliProxyCredentialPrefix(
  layout: CliProxyLayout,
  credentialName: string,
): Promise<string | null> {
  try {
    const raw: unknown = JSON.parse(await readFile(join(layout.authDir, credentialName), "utf8"));
    if (!isRecord(raw) || typeof raw.prefix !== "string") return null;
    const trimmed = raw.prefix.trim();
    return trimmed ? trimmed : null;
  } catch {
    return null;
  }
}

/**
 * 写入账号前缀：管理面 `PATCH /v8/management/credentials/fields`
 * （体 `{name, prefix}`，代理负责落盘 + 触发模型重新注册）。
 * 调用方先用 readCliProxyCredentialPrefix 判等实现幂等。
 */
export async function setCliProxyCredentialPrefix(
  context: CliProxyAccountContext,
  credentialName: string,
  prefix: string,
): Promise<void> {
  const layout = context.layout ?? resolveCliProxyLayout();
  if (context.port === null) throw new Error("proxy-stopped");
  const headers = await managementHeaders(layout);
  if (!headers) throw new Error("management-key-missing");
  const response = await fetchWithTimeout(
    `http://127.0.0.1:${context.port}/v8/management/credentials/fields`,
    {
      method: "PATCH",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ name: credentialName, prefix }),
    },
    context.fetchImpl,
  );
  if (!response.ok) throw new Error(`prefix 写入失败：HTTP ${response.status}`);
}

/**
 * 额度"最后一次观测"的本地缓存（docs/specs/plugin-cli-proxy-binary.md「额度」）。
 *
 * 上游观测只存在代理进程内存里，代理重启即清空——而 UI 承诺的是"最后一次观测值"，
 * 打开软件就要能看到，不能要求用户先发一次请求。因此 Host 在每次成功读取到窗口时
 * 把合并后的快照落盘（0600），之后的读取在 live 无窗口（代理未启动/重启后无观测/失败）
 * 时回落到这份缓存：observedAt 是旧值，界面按"N 小时前观测"如实呈现。
 */
export interface CliProxyQuotaCacheEntry {
  windows: CliProxyQuotaWindow[];
  accounts: string[];
  planType: string | null;
  observedAt: string | null;
  savedAt: number;
}

function quotaCacheFile(layout: CliProxyLayout): string {
  return join(layout.root, "quota-snapshot.json");
}

async function writeCliProxyQuotaCache(
  layout: CliProxyLayout,
  cacheKey: string,
  entry: CliProxyQuotaCacheEntry,
): Promise<void> {
  try {
    const file = quotaCacheFile(layout);
    let body: { version: number; channels: Record<string, CliProxyQuotaCacheEntry> } = {
      version: 1,
      channels: {},
    };
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as typeof body;
      if (
        parsed &&
        typeof parsed === "object" &&
        parsed.channels &&
        typeof parsed.channels === "object"
      ) {
        body = parsed;
      }
    } catch {
      // 缺文件/损坏：整份重建。
    }
    // 键为 accountKey（账号）或 channel（手动卡片）：同一份快照文件，语义按前缀自然区分。
    body.channels[cacheKey] = entry;
    await writeFile(file, JSON.stringify(body), { encoding: "utf8", mode: 0o600 });
    await chmod(file, 0o600);
  } catch (error) {
    // 缓存写失败不影响本次额度返回，只记日志。
    logger.warn("cli-proxy quota cache write failed", {
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

async function readCliProxyQuotaCache(
  layout: CliProxyLayout,
  cacheKey: string,
): Promise<CliProxyQuotaCacheEntry | null> {
  try {
    const parsed = JSON.parse(await readFile(quotaCacheFile(layout), "utf8")) as {
      channels?: Record<string, CliProxyQuotaCacheEntry | undefined>;
    };
    const entry = parsed.channels?.[cacheKey];
    if (!entry || !Array.isArray(entry.windows)) return null;
    return entry;
  } catch {
    return null;
  }
}

/** 账号卡片到凭据的绑定（来自镜像账本）；缺省时按渠道合并（手动卡片）。 */
export interface CliProxyQuotaAccountBinding {
  accountKey: string;
  credentialName: string;
}

/**
 * 额度读取的同身份在途合并（docs/specs/plugin-cli-proxy-binary.md「刷新协调」）：
 * 同账号绑定或同渠道的并发调用只打一次管理面 credentials；不同账号、不同渠道
 * 互不合并。合并键含布局根目录、端口、缓存键与绑定凭据名，避免不同布局/端口串话；
 * 渠道聚合与单账号是两套语义，不跨合并也不互相回填缓存。
 */
const cliProxyQuotaInflight = new Map<string, Promise<CliProxyQuotaSnapshot>>();

function cliProxyQuotaInflightKey(
  layout: CliProxyLayout,
  context: CliProxyAccountContext,
  cacheKey: string,
  account: CliProxyQuotaAccountBinding | undefined,
): string {
  return [
    layout.root,
    String(context.port),
    cacheKey,
    account ? `account:${account.credentialName}` : "channel",
  ].join("\u0000");
}

/** 额度读取：credentials 全量条目里找该账号（或渠道）的凭据，解析 quota.signals。 */
export function fetchCliProxyQuota(
  context: CliProxyAccountContext,
  providerId: string,
  channel: CliProxyLoginChannel,
  account?: CliProxyQuotaAccountBinding,
): Promise<CliProxyQuotaSnapshot> {
  const layout = context.layout ?? resolveCliProxyLayout();
  const key = cliProxyQuotaInflightKey(layout, context, account?.accountKey ?? channel, account);
  const existing = cliProxyQuotaInflight.get(key);
  if (existing) return existing;
  let task!: Promise<CliProxyQuotaSnapshot>;
  task = (async () => {
    try {
      return await fetchCliProxyQuotaOnce(context, providerId, channel, account);
    } catch (error) {
      // fetchCliProxyQuotaOnce 内部已把管理面失败收敛为回落缓存；走到这里只剩
      // 缓存读写等意外异常，收敛为 unavailable 空快照保证合并调用方拿到快照。
      logger.warn("cli-proxy quota fetch failed", {
        message: error instanceof Error ? error.message : String(error),
      });
      return {
        providerId,
        fetchedAt: Date.now(),
        observedAt: null,
        accounts: [],
        windows: [],
        planType: null,
        error: "unavailable" as const,
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (cliProxyQuotaInflight.get(key) === task) cliProxyQuotaInflight.delete(key);
    }
  })();
  cliProxyQuotaInflight.set(key, task);
  return task;
}

async function fetchCliProxyQuotaOnce(
  context: CliProxyAccountContext,
  providerId: string,
  channel: CliProxyLoginChannel,
  account?: CliProxyQuotaAccountBinding,
): Promise<CliProxyQuotaSnapshot> {
  const layout = context.layout ?? resolveCliProxyLayout();
  const cacheKey = account?.accountKey ?? channel;
  const base = {
    providerId,
    fetchedAt: Date.now(),
    observedAt: null as string | null,
    accounts: [] as string[],
  };
  // live 无窗口时回落"最后一次观测"缓存（打开软件立刻可见，无需先发请求）。
  const fallbackToCache = async (
    error: CliProxyQuotaSnapshot["error"],
    errorMessage: string | null,
  ): Promise<CliProxyQuotaSnapshot> => {
    const cached = await readCliProxyQuotaCache(layout, cacheKey);
    if (cached && cached.windows.length > 0) {
      return {
        providerId,
        fetchedAt: Date.now(),
        observedAt: cached.observedAt,
        windows: cached.windows,
        accounts: cached.accounts,
        planType: cached.planType,
        error: null,
        errorMessage: null,
      };
    }
    return { ...base, windows: [], accounts: [], planType: null, error, errorMessage };
  };
  if (context.port === null) return fallbackToCache("proxy-stopped", null);
  const headers = await managementHeaders(layout);
  if (!headers) return fallbackToCache("unavailable", "管理面 key 缺失");
  try {
    const response = await fetchWithTimeout(
      `http://127.0.0.1:${context.port}/v8/management/credentials`,
      { headers },
      context.fetchImpl,
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = (await response.json()) as { files?: unknown };
    const files: ManagementCredentialsFile[] = Array.isArray(body.files)
      ? (body.files as ManagementCredentialsFile[])
      : [];
    // 账号卡片只取绑定凭据；手动卡片（无绑定）沿用按渠道取全部并合并展示。
    const channelFiles = account
      ? files.filter((file) => {
          const name = toNonEmptyString(file.name);
          const id = toNonEmptyString(file.id);
          return name === account.credentialName || id === account.credentialName;
        })
      : files.filter((file) => String(file.provider ?? "") === channel);
    if (channelFiles.length === 0) return fallbackToCache("not-logged-in", null);
    const windows = [];
    const accounts: string[] = [];
    let planType: string | null = null;
    let observedAt: string | null = null;
    for (const file of channelFiles) {
      const accountName =
        toNonEmptyString(file.email) ??
        toNonEmptyString(file.account) ??
        toNonEmptyString(file.label);
      if (accountName && !accounts.includes(accountName)) accounts.push(accountName);
      const quota = file.quota;
      const rawObserved = quota && typeof quota.observed_at === "string" ? quota.observed_at : null;
      // model_quotas 可能整个字段缺席：按可选处理，只读顶层 quota.signals。
      const signals =
        quota && quota.signals && typeof quota.signals === "object"
          ? (quota.signals as Record<string, unknown>)
          : null;
      const parsed = parseCliProxyQuotaSignals(signals, rawObserved);
      if (parsed.planType && !planType) planType = parsed.planType;
      if (rawObserved && (!observedAt || rawObserved > observedAt)) observedAt = rawObserved;
      windows.push(...parsed.windows);
    }
    if (windows.length === 0) return fallbackToCache("no-observation", null);
    // 成功观测即落盘为"最后一次观测"：代理重启清内存后，这里就是打开软件时的初始展示值。
    await writeCliProxyQuotaCache(layout, cacheKey, {
      windows,
      accounts,
      planType,
      observedAt,
      savedAt: Date.now(),
    });
    return { ...base, observedAt, windows, accounts, planType, error: null, errorMessage: null };
  } catch (error) {
    logger.warn("cli-proxy quota fetch failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    return fallbackToCache("unavailable", error instanceof Error ? error.message : String(error));
  }
}

/** 读代理 auth 目录确认账号是否已登录（凭据文件名含账号标识）。 */
export async function listCliProxyAuthFiles(authDir?: string): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  const dir = authDir ?? resolveCliProxyLayout().authDir;
  try {
    const entries = await readdir(dir);
    return entries.filter((name) => name.endsWith(".json") && !name.endsWith(".lock"));
  } catch {
    return [];
  }
}

export async function readCliProxyConfigPort(layout?: CliProxyLayout): Promise<number | null> {
  const resolved = layout ?? resolveCliProxyLayout();
  try {
    const raw = await readFile(resolved.configFile, "utf8");
    const match = raw.match(/port:\s*(\d{2,5})/);
    return match?.[1] ? Number(match[1]) : null;
  } catch {
    return null;
  }
}
