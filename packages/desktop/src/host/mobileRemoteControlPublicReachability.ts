/**
 * named 隧道公网地址的可达性校验 —— 桌面 Host 侧。
 *
 * 自建隧道的公网域名由用户在 Cloudflare 面板自己配置，YCode 无法从 cloudflared
 * 输出里验证它到底转到了哪里。只按格式校验会把一个已被其他网站占用的域名当成
 * 自己的公网入口展示，用户打开看到的是别的站点。
 *
 * 因此隧道就绪后再从公网地址访问一次 `/api/server-info`：本机远控服务在无 token
 * 时固定返回 401 JSON `{"error":"Unauthorized"}`，用这个指纹确认请求确实回到了本机。
 * 不发 token，避免配置错域名时把远控凭据交给第三方站点。
 */

/** 单次探测超时：Cloudflare 边缘异常时不能无限等。 */
const PROBE_TIMEOUT_MS = 4_000;
/** 最多探测次数：隧道刚注册后边缘路由可能短暂未生效，允许重试。 */
const PROBE_MAX_ATTEMPTS = 3;
/** 重试间隔。 */
const PROBE_RETRY_DELAY_MS = 800;

export interface NamedPublicUrlReachabilityInput {
  /** 用户配置的公网 origin，如 `https://rme.example.com`。 */
  publicUrl: string;
  /** 本机远控固定端口，用于在错误文案里给出正确目标。 */
  localPort: number;
  /** 关闭/取消信号：用户关闭创建时立即停止探测。 */
  signal?: AbortSignal;
  timeoutMs?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
}

/** 本机远控服务对无 token 的 `/api/server-info` 固定返回的 401 JSON 指纹。 */
async function isYCodeServerFingerprint(response: Response): Promise<boolean> {
  if (response.status !== 401) return false;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) return false;
  try {
    const body = (await response.json()) as { error?: unknown };
    return body.error === "Unauthorized";
  } catch {
    return false;
  }
}

/** 带超时与外部取消的 fetch。 */
async function fetchWithTimeout(
  url: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<Response> {
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    return await fetch(url, { redirect: "manual", signal: controller.signal });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

function abortableDelay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (): void => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    if (signal?.aborted) {
      resolve();
      return;
    }
    timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

type ProbeOutcome = "ycode" | "mismatch" | "retryable" | "network";

/**
 * 探测公网地址是否回到本机 YCode；返回可读错误，undefined 表示校验通过。
 *
 * 外部取消（用户关闭创建）时返回 undefined，由调用方按生命周期代次丢弃结果。
 */
export async function verifyNamedPublicUrlReachability(
  input: NamedPublicUrlReachabilityInput,
): Promise<string | undefined> {
  const { signal } = input;
  const host = (() => {
    try {
      return new URL(input.publicUrl).host;
    } catch {
      return input.publicUrl;
    }
  })();
  const target = `http://127.0.0.1:${input.localPort}`;
  const probeUrl = `${input.publicUrl.replace(/\/+$/, "")}/api/server-info?__ycode_probe=1`;
  const timeoutMs = input.timeoutMs ?? PROBE_TIMEOUT_MS;
  const maxAttempts = input.maxAttempts ?? PROBE_MAX_ATTEMPTS;
  const retryDelayMs = input.retryDelayMs ?? PROBE_RETRY_DELAY_MS;

  let lastOutcome: ProbeOutcome = "network";
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (signal?.aborted) return undefined;
    let outcome: ProbeOutcome;
    try {
      const response = await fetchWithTimeout(probeUrl, timeoutMs, signal);
      if (await isYCodeServerFingerprint(response)) {
        return undefined;
      }
      // 5xx 在隧道刚注册、边缘路由尚未生效时很常见，给后续重试留机会。
      outcome = response.status >= 500 ? "retryable" : "mismatch";
    } catch {
      outcome = "network";
    }
    if (signal?.aborted) return undefined;
    lastOutcome = outcome;
    if (outcome === "mismatch") break;
    if (attempt < maxAttempts) {
      await abortableDelay(retryDelayMs, signal);
      if (signal?.aborted) return undefined;
    }
  }

  if (lastOutcome === "mismatch") {
    return `公网地址 ${host} 返回的不是本机 YCode（可能该域名已被其他网站占用，或 Cloudflare 面板的 Public Hostname 未指向本隧道）。请在 Cloudflare 面板该 Tunnel 的 Public Hostname 中把 ${host} 绑定到本隧道，服务指向 ${target}`;
  }
  return `无法通过公网地址 ${host} 访问到本机 YCode，请检查 Cloudflare 面板该 Tunnel 的 Public Hostname 是否绑定了 ${host} 且服务指向 ${target}`;
}
