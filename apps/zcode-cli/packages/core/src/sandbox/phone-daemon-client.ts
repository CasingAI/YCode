// ============================================================
// JSVM 手机宿主 → mcl mirror-serve daemon control 客户端
// ============================================================
// 端点规则与桌面 PhoneConnectService 一致：Windows 读
// %APPDATA%\mcl\mirror-serve\control.json（loopback TCP，先发 token 行）；
// Unix 连 ~/.config/mcl/mirror-serve/control.sock。一行 JSON 命令进，
// 一行 JSON 回复出。连接短命，不持有流；daemon 未启动时给明确中文提示。

import { spawn } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { connect } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export interface PhoneControlReply {
  ok: boolean;
  [key: string]: unknown;
}

export type PhoneControlEndpoint =
  | { tcp: { port: number; token: string } }
  | { socketPath: string };

export interface SendPhoneCommandOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export class PhoneDaemonClientError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PhoneDaemonClientError";
    this.code = code;
  }
}

const CONTROL_TIMEOUT_MS = 15_000;
const MAX_REPLY_CHARS = 64 * 1024 * 1024;
const DAEMON_UNAVAILABLE_MESSAGE =
  "手机互联服务未运行：请先在桌面端打开手机互联面板并连接手机，再重试。";

/** 端点目录解析，对齐 daemon 的 `config_dir().join("mirror-serve")`。 */
export function resolvePhoneMirrorServeDir(env: NodeJS.ProcessEnv = process.env): string {
  const absolute = (name: string): string | undefined => {
    const value = env[name]?.trim();
    return value ? value : undefined;
  };
  if (process.platform === "win32") {
    const appData = absolute("APPDATA");
    if (appData) return join(appData, "mcl", "mirror-serve");
    const profile = absolute("USERPROFILE");
    if (profile) return join(profile, "AppData", "Roaming", "mcl", "mirror-serve");
    return join(tmpdir(), "mcl", "mirror-serve");
  }
  const home = absolute("HOME") ?? homedir();
  return join(home, ".config", "mcl", "mirror-serve");
}

export function resolvePhoneControlEndpointPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(
    resolvePhoneMirrorServeDir(env),
    process.platform === "win32" ? "control.json" : "control.sock",
  );
}

/** 读取 control 端点；Windows 文件缺失/损坏返回 null，Unix 直接给 socket 路径。 */
export async function readPhoneControlEndpoint(
  env: NodeJS.ProcessEnv = process.env,
): Promise<PhoneControlEndpoint | null> {
  const path = resolvePhoneControlEndpointPath(env);
  if (process.platform !== "win32") return { socketPath: path };
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as { port?: unknown; token?: unknown };
  if (typeof record.port !== "number" || typeof record.token !== "string") return null;
  return { tcp: { port: record.port, token: record.token } };
}

export async function sendPhoneCommand(
  command: Record<string, unknown>,
  options: SendPhoneCommandOptions = {},
): Promise<PhoneControlReply> {
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? CONTROL_TIMEOUT_MS;
  const endpoint = await readPhoneControlEndpoint(env);
  if (!endpoint) {
    throw new PhoneDaemonClientError("PHONE_DAEMON_UNAVAILABLE", DAEMON_UNAVAILABLE_MESSAGE);
  }
  return new Promise<PhoneControlReply>((resolve, reject) => {
    let settled = false;
    let buffer = "";
    const socket = "tcp" in endpoint
      ? connect({ host: "127.0.0.1", port: endpoint.tcp.port })
      : connect(endpoint.socketPath);
    const finish = (error: Error | undefined, reply?: PhoneControlReply): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(reply as PhoneControlReply);
    };
    const timer = setTimeout(() => {
      finish(
        new PhoneDaemonClientError(
          "PHONE_DAEMON_UNAVAILABLE",
          "手机互联服务响应超时：请确认桌面端手机互联面板处于打开状态后重试。",
        ),
      );
    }, timeoutMs);
    timer.unref?.();
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      const payload = "tcp" in endpoint
        ? `${endpoint.tcp.token}\n${JSON.stringify(command)}\n`
        : `${JSON.stringify(command)}\n`;
      socket.write(payload);
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) {
        if (buffer.length > MAX_REPLY_CHARS) {
          finish(
            new PhoneDaemonClientError(
              "PHONE_DAEMON_PROTOCOL",
              "手机互联服务回复过长，无法解析。",
            ),
          );
        }
        return;
      }
      const line = buffer.slice(0, newline).trim();
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        finish(
          new PhoneDaemonClientError("PHONE_DAEMON_PROTOCOL", "手机互联服务回复无法解析。"),
        );
        return;
      }
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed) ||
        typeof (parsed as { ok?: unknown }).ok !== "boolean"
      ) {
        finish(
          new PhoneDaemonClientError("PHONE_DAEMON_PROTOCOL", "手机互联服务回复格式不正确。"),
        );
        return;
      }
      finish(undefined, parsed as PhoneControlReply);
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (
        error.code === "ENOENT" ||
        error.code === "ECONNREFUSED" ||
        error.code === "ECONNRESET" ||
        error.code === "EPIPE" ||
        error.code === "ETIMEDOUT"
      ) {
        finish(new PhoneDaemonClientError("PHONE_DAEMON_UNAVAILABLE", DAEMON_UNAVAILABLE_MESSAGE));
        return;
      }
      finish(
        new PhoneDaemonClientError(
          "PHONE_DAEMON_UNAVAILABLE",
          `${DAEMON_UNAVAILABLE_MESSAGE}（${error.message}）`,
        ),
      );
    });
    socket.on("close", () => {
      if (!settled) {
        finish(
          new PhoneDaemonClientError(
            "PHONE_DAEMON_UNAVAILABLE",
            DAEMON_UNAVAILABLE_MESSAGE,
          ),
        );
      }
    });
  });
}

// ============================================================
// daemon 自动拉起（ensure）
// ============================================================
// 规格见 docs/specs/sandbox-phone-control.md「daemon 自动拉起」：服务未运行
// 时不甩锅给用户，用随包 mcl 自行拉起。顺序为串行锁内先 ping（可达即复用，
// 含桌面面板/用户手工启动的实例），不可达再清陈旧端点 → detached spawn →
// 轮询等待端点就绪；失败进 30 秒冷却，避免坏二进制被反复拉起成崩溃循环。
// daemon 一经拉起即脱离本进程常驻（用户级服务），CLI 不持有句柄、会话结束
// 不停止；对桌面端而言与"用户手工启动的外部实例"同语义。

/** 桌面 main → host → agent 逐层下发的随包 mcl 二进制路径环境变量。 */
export const PHONE_CONNECT_BINARY_ENV = "ZCODE_PHONE_CONNECT_BINARY";

const ENSURE_READY_TIMEOUT_MS = 10_000;
const ENSURE_READY_POLL_MS = 200;
const ENSURE_PING_TIMEOUT_MS = 1_500;
const ENSURE_FAILURE_COOLDOWN_MS = 30_000;

/** 模块级串行锁与失败冷却：每 CLI 进程一份（规格「状态所有者」表）。 */
let ensureInFlight: Promise<"spawned" | "reused"> | null = null;
let lastEnsureFailureAt = Number.NEGATIVE_INFINITY;

/**
 * daemon 自动拉起的可注入形态：串行锁与失败冷却由默认实现内部处理，
 * 注入方（测试/装配）只需提供同样语义的无参动作。
 */
export type PhoneDaemonEnsurer = () => Promise<"spawned" | "reused">;

export interface EnsurePhoneDaemonOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  readyTimeoutMs?: number;
  readyPollMs?: number;
  cooldownMs?: number;
  /** 测试注入：daemon 可达性探测（默认短超时 status 命令）。 */
  ping?: (env: NodeJS.ProcessEnv) => Promise<boolean>;
  /** 测试注入：拉起 daemon（默认 detached spawn mcl mirror-serve）。 */
  spawnDaemon?: (binaryPath: string) => Promise<void>;
}

/** 清掉 daemon 挂掉后残留的端点描述，给新 daemon 一个干净的 bind 环境。 */
async function removeStaleEndpointFiles(env: NodeJS.ProcessEnv): Promise<void> {
  const dir = resolvePhoneMirrorServeDir(env);
  const names =
    process.platform === "win32"
      ? ["control.json", "stream.json"]
      : ["control.sock", "stream.json"];
  await Promise.all(
    names.map(async (name) => {
      try {
        await rm(join(dir, name), { force: true });
      } catch {
        // 删不掉（权限等）留给后续 ping 超时暴露真实原因。
      }
    }),
  );
}

function defaultPing(env: NodeJS.ProcessEnv): Promise<boolean> {
  return sendPhoneCommand({ command: "status" }, { env, timeoutMs: ENSURE_PING_TIMEOUT_MS }).then(
    () => true,
    () => false,
  );
}

/** detached 启动常驻 daemon：不随 CLI 进程退出而停止；spawn 失败立即拒绝。 */
function defaultSpawnDaemon(binaryPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(binaryPath, ["mirror-serve", "--width", "1080", "--height", "2400"], {
      stdio: "ignore",
      detached: true,
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

async function runEnsurePhoneDaemon(
  options: EnsurePhoneDaemonOptions,
): Promise<"spawned" | "reused"> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const readyTimeoutMs = options.readyTimeoutMs ?? ENSURE_READY_TIMEOUT_MS;
  const readyPollMs = options.readyPollMs ?? ENSURE_READY_POLL_MS;
  const ping = options.ping ?? defaultPing;
  const spawnDaemon = options.spawnDaemon ?? defaultSpawnDaemon;
  // 锁内先 ping：并发调用、桌面面板或用户手工启动的实例直接复用。
  if (await ping(env)) return "reused";
  const binaryPath = env[PHONE_CONNECT_BINARY_ENV]?.trim();
  if (!binaryPath) {
    // 没有随包二进制（如未装桌面端的独立 CLI）：保持旧提示，不盲目 spawn。
    throw new PhoneDaemonClientError("PHONE_DAEMON_UNAVAILABLE", DAEMON_UNAVAILABLE_MESSAGE);
  }
  try {
    await removeStaleEndpointFiles(env);
    try {
      await spawnDaemon(binaryPath);
    } catch (cause) {
      throw new PhoneDaemonClientError(
        "PHONE_DAEMON_UNAVAILABLE",
        `手机互联服务自动启动失败（${cause instanceof Error ? cause.message : String(cause)}）；请在桌面端手机互联面板手动连接后重试。`,
      );
    }
    const deadline = now() + readyTimeoutMs;
    for (;;) {
      if (await ping(env)) return "spawned";
      const remaining = deadline - now();
      if (remaining <= 0) {
        throw new PhoneDaemonClientError(
          "PHONE_DAEMON_UNAVAILABLE",
          `手机互联服务自动启动超时（${Math.round(readyTimeoutMs / 1000)} 秒内端点未就绪）；请在桌面端手机互联面板手动连接后重试。`,
        );
      }
      await delay(Math.min(readyPollMs, remaining));
    }
  } catch (error) {
    lastEnsureFailureAt = now();
    throw error;
  }
}

/**
 * 确保 daemon 可达：可达即复用（`"reused"`），否则拉起并等待就绪（`"spawned"`）。
 * 返回 `"spawned"` 时旧控制租约必然失效，调用方应清本地租约状态。
 */
export async function ensurePhoneDaemonRunning(
  options: EnsurePhoneDaemonOptions = {},
): Promise<"spawned" | "reused"> {
  const now = options.now ?? Date.now;
  const cooldownMs = options.cooldownMs ?? ENSURE_FAILURE_COOLDOWN_MS;
  if (now() - lastEnsureFailureAt < cooldownMs) {
    throw new PhoneDaemonClientError(
      "PHONE_DAEMON_UNAVAILABLE",
      "手机互联服务自动启动刚刚失败，请稍等约半分钟再试，或在桌面端手机互联面板手动连接。",
    );
  }
  if (ensureInFlight) return ensureInFlight;
  ensureInFlight = runEnsurePhoneDaemon(options).finally(() => {
    ensureInFlight = null;
  });
  return ensureInFlight;
}

/** 仅供测试：清空模块级串行锁与冷却状态，避免用例间互相污染。 */
export function resetPhoneDaemonEnsureState(): void {
  ensureInFlight = null;
  lastEnsureFailureAt = Number.NEGATIVE_INFINITY;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms));
  });
}
