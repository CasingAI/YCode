import type {
  DeepSeekBalanceErrorKind,
  DeepSeekBalanceInfo,
  DeepSeekBalanceSnapshot,
} from "@zcode/shared";
import { ServiceChannels } from "@zcode/shared";
import { createServiceDescriptor } from "../descriptors.js";
import { createServiceLogger } from "../logger/serviceLogger.js";
import {
  createCredentialIdentityState,
  resolveCredentialIdentity,
  type CredentialIdentityState,
} from "./credentialIdentity.js";

/**
 * DeepSeek 账户余额查询服务。
 *
 * 与 OpenCode 套餐用量不同：DeepSeek 没有独立凭据——查询用的就是 provider 自身
 * `config.access.apiKey`，由调用方通过 `resolveApiKey` 注入，本服务不持有、不落盘任何密钥。
 * 请求只在 host 进程发出，renderer 经 RPC 代理调用，不直连 api.deepseek.com。
 * 产品规则见 docs/specs/deepseek-balance.md。
 */
export interface IDeepSeekBalanceService {
  getSnapshot(input: { providerId: string; refresh?: boolean }): Promise<DeepSeekBalanceSnapshot>;
}

export const IDeepSeekBalanceService = createServiceDescriptor<IDeepSeekBalanceService>(
  ServiceChannels.DeepSeekBalance,
);

export const DEEPSEEK_BASE_URL = "https://api.deepseek.com";
export const DEEPSEEK_BALANCE_URL = `${DEEPSEEK_BASE_URL}/user/balance`;

/** 余额快照节流周期：余额只在用户手动刷新/页面级刷新时变化，60s 足够。 */
const SNAPSHOT_TTL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
/** 响应体上限：JSON 在 KiB 量级，限制上限即可。 */
const MAX_BODY_CHARS = 4 << 20;

export interface DeepSeekBalanceServiceDependencies {
  /**
   * 按 providerId 读该 provider 已配置的 API Key；未配置或非 api-key 接入返回 null
   * （调用方按 `not-configured` 处理，不发请求）。实现方在装配层从 provider 配置读，
   * 本服务不依赖 provider Registry。
   */
  resolveApiKey: (providerId: string) => Promise<string | null>;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

interface SnapshotCacheEntry {
  snapshot: DeepSeekBalanceSnapshot;
  fetchedAt: number;
  /** 是否带可展示金额（错误快照也可能带上一次成功的值，见 lastGood）。 */
  hasValues: boolean;
}

/** 远端 balance_infos 条目：三个金额都是字符串。 */
interface RawBalanceInfo {
  currency?: unknown;
  total_balance?: unknown;
  granted_balance?: unknown;
  topped_up_balance?: unknown;
}

interface RawBalanceResponse {
  is_available?: unknown;
  balance_infos?: unknown;
}

/** 取数结果：成功快照，或按类别收敛的失败（含状态码与面向日志的原因，不含密钥）。 */
type FetchOutcome =
  | { kind: "snapshot"; snapshot: DeepSeekBalanceSnapshot }
  | {
      kind: "error";
      error: DeepSeekBalanceErrorKind;
      status: number | null;
      message: string;
    };

/** 金额是十进制字符串；解析不出有限数值时返回 null，绝不当作 0 展示。 */
function parseAmount(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function readCurrency(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * 远端响应 → 余额条目。`balance_infos` 缺失/非数组，或所有条目都解析不出金额时返回空数组，
 * 由调用方按 unavailable 上报（不得当作 0 元展示）。币种保留远端原文。
 */
export function parseDeepSeekBalanceInfos(body: unknown): DeepSeekBalanceInfo[] {
  const raw = (body as RawBalanceResponse | null)?.balance_infos;
  if (!Array.isArray(raw)) return [];
  const balances: DeepSeekBalanceInfo[] = [];
  for (const entry of raw as RawBalanceInfo[]) {
    const currency = readCurrency(entry?.currency);
    if (currency === null) continue;
    const totalBalance = parseAmount(entry?.total_balance);
    const grantedBalance = parseAmount(entry?.granted_balance);
    const toppedUpBalance = parseAmount(entry?.topped_up_balance);
    if (totalBalance === null && grantedBalance === null && toppedUpBalance === null) continue;
    balances.push({ currency, totalBalance, grantedBalance, toppedUpBalance });
  }
  return balances;
}

export function createDeepSeekBalanceService(
  dependencies: DeepSeekBalanceServiceDependencies,
): IDeepSeekBalanceService {
  // logger 必须在工厂内创建：本模块经 @zcode/services barrel 进入 renderer bundle，
  // 顶层调用 createServiceLogger 会碰 process.pid，在浏览器环境直接 ReferenceError。
  const logger = createServiceLogger("deepseek-balance");
  const now = dependencies.now ?? Date.now;
  const fetchImpl = dependencies.fetchImpl ?? fetch;

  const snapshotCache = new Map<string, SnapshotCacheEntry>();
  /** 最近一次成功快照：失败时补进错误快照，保证界面不退回空白。 */
  const lastGood = new Map<string, DeepSeekBalanceSnapshot>();
  const inflightRefresh = new Map<string, Promise<DeepSeekBalanceSnapshot>>();
  /** 凭据身份（摘要 + revision）：换非空 Key 时清缓存与 last-good（docs/specs/deepseek-balance.md）。 */
  const identityState: CredentialIdentityState = createCredentialIdentityState();

  function cacheSnapshot(providerId: string, snapshot: DeepSeekBalanceSnapshot): void {
    snapshotCache.set(providerId, {
      snapshot,
      fetchedAt: now(),
      hasValues: snapshot.balances.length > 0,
    });
  }

  /** 失败快照补上最近一次成功余额：错误提示与旧值并存，UI 不会退回空白。 */
  function attachLastGood(
    providerId: string,
    snapshot: DeepSeekBalanceSnapshot,
  ): DeepSeekBalanceSnapshot {
    if (snapshot.error === null) return snapshot;
    const good = lastGood.get(providerId);
    if (!good) return snapshot;
    return { ...snapshot, balances: good.balances, fetchedAt: good.fetchedAt };
  }

  /** 余额已不可信（provider 删了 / key 清了）：连同 last-good 一起清掉。 */
  function forget(providerId: string): void {
    snapshotCache.delete(providerId);
    lastGood.delete(providerId);
  }

  async function fetchBalance(providerId: string, apiKey: string): Promise<FetchOutcome> {
    let status: number;
    let body: string;
    try {
      const response = await fetchImpl(DEEPSEEK_BALANCE_URL, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      status = response.status;
      body = (await response.text()).slice(0, MAX_BODY_CHARS);
    } catch {
      return {
        kind: "error",
        error: "unavailable",
        status: null,
        message: "balance request failed",
      };
    }

    if (status === 401 || status === 403) {
      return {
        kind: "error",
        error: "credential-stale",
        status,
        message: `balance request was rejected (HTTP ${status})`,
      };
    }
    if (status < 200 || status >= 300) {
      return {
        kind: "error",
        error: "unavailable",
        status,
        message: `balance responded with HTTP ${status}`,
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return {
        kind: "error",
        error: "unavailable",
        status,
        message: "balance response is not valid JSON",
      };
    }

    const balances = parseDeepSeekBalanceInfos(parsed);
    if (balances.length === 0) {
      return {
        kind: "error",
        error: "unavailable",
        status,
        message: "balance response has no currency entry",
      };
    }
    const rawAvailable = (parsed as RawBalanceResponse).is_available;
    return {
      kind: "snapshot",
      snapshot: {
        providerId,
        fetchedAt: now(),
        isAvailable: typeof rawAvailable === "boolean" ? rawAvailable : null,
        balances,
        error: null,
        errorMessage: null,
      },
    };
  }

  /**
   * 落地一次取数结果：成功快照记入 last-good，失败快照补上最近一次余额后写入节流缓存。
   * 失败必须保留旧金额，否则界面会在「有数/没数」之间来回跳。
   */
  function finishWithSnapshot(
    providerId: string,
    snapshot: DeepSeekBalanceSnapshot,
  ): DeepSeekBalanceSnapshot {
    if (snapshot.error !== null) {
      const result = attachLastGood(providerId, snapshot);
      cacheSnapshot(providerId, result);
      return result;
    }
    lastGood.set(providerId, snapshot);
    logger.info(undefined, "余额已更新", {
      providerId,
      currencies: snapshot.balances.map((entry) => entry.currency),
      isAvailable: snapshot.isAvailable,
    });
    cacheSnapshot(providerId, snapshot);
    return snapshot;
  }

  /** 拉取并解析余额，写入节流缓存；失败不覆盖 last-good，错误由返回值承载。 */
  async function fetchSnapshot(
    providerId: string,
    apiKey: string,
    revision: number,
  ): Promise<DeepSeekBalanceSnapshot> {
    // 取数期间凭据已换人：晚到结果不得回写缓存或附旧 last-good，按 unavailable 空快照返回。
    const finish = (snapshot: DeepSeekBalanceSnapshot): DeepSeekBalanceSnapshot =>
      identityState.revisions.get(providerId) !== revision
        ? {
            providerId,
            fetchedAt: now(),
            isAvailable: null,
            balances: [],
            error: "unavailable",
            errorMessage: "balance request was superseded by a credential change",
          }
        : finishWithSnapshot(providerId, snapshot);
    if (!apiKey) {
      // 没有可用 API Key：展示值不再可信，连同 last-good 一起清掉。
      forget(providerId);
      const snapshot: DeepSeekBalanceSnapshot = {
        providerId,
        fetchedAt: now(),
        isAvailable: null,
        balances: [],
        error: "not-configured",
        errorMessage: null,
      };
      cacheSnapshot(providerId, snapshot);
      return snapshot;
    }

    const outcome = await fetchBalance(providerId, apiKey);
    if (outcome.kind === "snapshot") return finish(outcome.snapshot);

    logger.warn(undefined, "余额查询失败", {
      providerId,
      error: outcome.error,
      status: outcome.status,
      message: outcome.message,
    });
    return finish({
      providerId,
      fetchedAt: now(),
      isAvailable: null,
      balances: [],
      error: outcome.error,
      // 只带状态码与失败原因，绝不带 API Key。
      errorMessage: outcome.message,
    });
  }

  function inflightKey(providerId: string, revision: number): string {
    return `${providerId}#${revision}`;
  }

  /**
   * 同身份在途合并：前台首次/手动刷新与后台刷新共用同一上游请求。
   * 任务结束即从在途表删除（unavailable 结果不长期合并，下次调用可重试；
   * 成功快照靠 TTL 缓存去重）。意外异常收敛为 unavailable 空快照，
   * 保证共用任务的调用方拿到快照而非 rejection，后台刷新保持静默。
   */
  function startOrJoinRefresh(
    providerId: string,
    apiKey: string,
    revision: number,
  ): Promise<DeepSeekBalanceSnapshot> {
    const key = inflightKey(providerId, revision);
    const existing = inflightRefresh.get(key);
    if (existing) return existing;
    let task!: Promise<DeepSeekBalanceSnapshot>;
    task = (async (): Promise<DeepSeekBalanceSnapshot> => {
      try {
        return await fetchSnapshot(providerId, apiKey, revision);
      } catch {
        return {
          providerId,
          fetchedAt: now(),
          isAvailable: null,
          balances: [],
          error: "unavailable",
          errorMessage: "balance request failed",
        };
      } finally {
        if (inflightRefresh.get(key) === task) inflightRefresh.delete(key);
      }
    })();
    inflightRefresh.set(key, task);
    return task;
  }

  /**
   * 后台刷新（stale-while-revalidate 的 refresh 半边）：去重防并发重复请求，
   * 完成后更新节流缓存，下一次 getSnapshot 即可拿到新值。
   */
  function triggerBackgroundRefresh(providerId: string, apiKey: string, revision: number): void {
    void startOrJoinRefresh(providerId, apiKey, revision);
  }

  return {
    async getSnapshot({ providerId, refresh }): Promise<DeepSeekBalanceSnapshot> {
      // 先解析凭据身份：换非空 Key 时清缓存与 last-good，TTL 内的旧账号缓存不得直接返回。
      const identity = await resolveCredentialIdentity(
        providerId,
        dependencies.resolveApiKey,
        identityState,
        () => forget(providerId),
      );
      if (!identity) {
        // 并发读取中被更新读取取代：本次作废，不回写缓存、不附旧 last-good。
        return {
          providerId,
          fetchedAt: now(),
          isAvailable: null,
          balances: [],
          error: "unavailable",
          errorMessage: "balance request was superseded by a credential change",
        };
      }
      const cached = snapshotCache.get(providerId);
      if (!refresh && cached) {
        if (now() - cached.fetchedAt < SNAPSHOT_TTL_MS) {
          return cached.snapshot;
        }
        if (cached.hasValues) {
          // 过期但有展示值（含「失败 + 旧值」形态）立即返回，刷新转后台：
          // 界面永远先出数字，不给用户看空白。
          triggerBackgroundRefresh(providerId, identity.apiKey, identity.revision);
          return cached.snapshot;
        }
      }
      return startOrJoinRefresh(providerId, identity.apiKey, identity.revision);
    },
  };
}
