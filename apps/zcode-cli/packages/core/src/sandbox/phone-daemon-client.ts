// ============================================================
// JSVM 手机宿主 → mcl mirror-serve daemon control 客户端
// ============================================================
// 端点规则与桌面 PhoneConnectService 一致：Windows 读
// %APPDATA%\mcl\mirror-serve\control.json（loopback TCP，先发 token 行）；
// Unix 连 ~/.config/mcl/mirror-serve/control.sock。一行 JSON 命令进，
// 一行 JSON 回复出。连接短命，不持有流；daemon 未启动时给明确中文提示。

import { readFile } from "node:fs/promises";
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
