/**
 * `mcl mirror-serve` daemon 的 Node 客户端：端点发现、control 命令、AU 帧装配、daemon spawn。
 *
 * 协议全部来自 fork（mi-connect-lite `crates/mc-daemon/src/mirror_serve.rs`）：
 * - 端点目录对齐 `mc_core::paths::config_dir().join("mirror-serve")`：Windows
 *   `%APPDATA%\mcl\mirror-serve\`，Unix `~/.config/mcl/mirror-serve/`；
 * - control：Windows loopback TCP（先发一行裸 token 再发命令行），Unix 直接 Unix socket；
 *   一行 JSON 命令进，一行 JSON 回复出；
 * - stream：`stream.json` 只有 `{"port"}`，watcher 连上后 daemon 先推 meta（kind 2）
 *   再推 AU（kind 1），帧格式 `[kind u8][flags u8][seq u64 LE][len u32 BE][payload]`。
 *
 * node-only，只从 `@zcode/services/node` 导出，不进 browser-safe 根入口。
 */
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { connect, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { readFile, rm } from "node:fs/promises";
import type { Readable } from "node:stream";
import type { PhoneConnectInputAction } from "./phoneConnect.js";

/** control 命令的一问一答超时：daemon 侧也有对应上限，两边取同一量级。 */
const CONTROL_TIMEOUT_MS = 15_000;
/** AU 帧头字节数：kind(1) + flags(1) + seq(8) + len(4)。 */
export const AU_HEADER_SIZE = 14;
/** AU 帧类型：1 = 视频 access unit（flags bit0 = keyframe），2 = meta JSON。 */
export const AU_KIND_VIDEO = 1;
export const AU_KIND_META = 2;

/** control 端点：Windows 是 loopback TCP + token 行，Unix 是 socket 文件。 */
export interface ControlEndpoint {
  /** Windows：端点文件里的 loopback 端口与 token。 */
  tcp?: { port: number; token: string };
  /** Unix：socket 文件路径（无 token）。 */
  socketPath?: string;
}

/** 端点目录解析，逐分支对齐 `mc_core::paths::resolve_config_dir`。 */
export function resolveMirrorServeDir(env: NodeJS.ProcessEnv = process.env): string {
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

/** control 端点文件路径（Windows control.json / Unix control.sock）。 */
export function resolveControlEndpointPath(env?: NodeJS.ProcessEnv): string {
  return join(
    resolveMirrorServeDir(env),
    process.platform === "win32" ? "control.json" : "control.sock",
  );
}

/** stream 端点文件路径（两个平台都是 stream.json）。 */
export function resolveStreamEndpointPath(env?: NodeJS.ProcessEnv): string {
  return join(resolveMirrorServeDir(env), "stream.json");
}

/** 读取并解析 control 端点；文件缺失或 JSON 损坏返回 null（由调用方决定 spawn 或报错）。 */
export async function readControlEndpoint(
  env?: NodeJS.ProcessEnv,
): Promise<ControlEndpoint | null> {
  const path = resolveControlEndpointPath(env);
  if (process.platform !== "win32") {
    return { socketPath: path };
  }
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

/** 读取并解析 stream 端点；文件缺失或损坏返回 null。 */
export async function readStreamPort(env?: NodeJS.ProcessEnv): Promise<number | null> {
  let raw: string;
  try {
    raw = await readFile(resolveStreamEndpointPath(env), "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as { port?: unknown };
    return typeof parsed.port === "number" ? parsed.port : null;
  } catch {
    return null;
  }
}

/** 删除陈旧的端点文件（daemon 挂掉后留下的 control/stream 描述）。 */
export async function removeStaleEndpoints(env?: NodeJS.ProcessEnv): Promise<void> {
  const dir = resolveMirrorServeDir(env);
  const names =
    process.platform === "win32"
      ? ["control.json", "stream.json"]
      : ["control.sock", "stream.json"];
  await Promise.all(
    names.map(async (name) => {
      try {
        await rm(join(dir, name), { force: true });
      } catch {
        // 删不掉（权限等）留给后续 spawn 失败暴露真实原因。
      }
    }),
  );
}

/** 桌面 Host 固定使用的客户端 id（daemon 控制权租约归属标识）。 */
export const PHONE_CONNECT_HOST_CLIENT = "desktop-host";
/** `input` 手势时长（ms）上限，与 daemon `INPUT_MAX_DURATION_MS` 保持一致。 */
export const PHONE_CONNECT_INPUT_MAX_DURATION_MS = 2_000;

/** 把一条注入动作编码为 daemon `input` 命令行；缺字段的组合当场抛错。 */
export function encodeInputCommand(action: PhoneConnectInputAction, client?: string): string {
  const requireInt = (key: string, value: number | undefined): number => {
    if (!Number.isInteger(value)) {
      throw new Error(`input ${action.kind} 缺少整数参数 ${key}`);
    }
    return value as number;
  };
  const requireDuration = (): number | undefined => {
    if (action.ms === undefined) return undefined;
    if (
      !Number.isInteger(action.ms) ||
      action.ms < 0 ||
      action.ms > PHONE_CONNECT_INPUT_MAX_DURATION_MS
    ) {
      throw new Error(
        `input ${action.kind} ms 必须是 0..=${PHONE_CONNECT_INPUT_MAX_DURATION_MS} 的整数`,
      );
    }
    return action.ms;
  };
  const body: Record<string, unknown> = { command: "input", kind: action.kind };
  if (client) body.client = client;
  switch (action.kind) {
    case "tap": {
      body.x = requireInt("x", action.x);
      body.y = requireInt("y", action.y);
      break;
    }
    case "swipe": {
      body.x1 = requireInt("x1", action.x1);
      body.y1 = requireInt("y1", action.y1);
      body.x2 = requireInt("x2", action.x2);
      body.y2 = requireInt("y2", action.y2);
      const ms = requireDuration();
      if (ms !== undefined) body.ms = ms;
      break;
    }
    case "long-press": {
      body.x = requireInt("x", action.x);
      body.y = requireInt("y", action.y);
      const ms = requireDuration();
      if (ms !== undefined) body.ms = ms;
      break;
    }
    case "text": {
      if (typeof action.text !== "string" || action.text.length === 0) {
        throw new Error("input text 缺少 text");
      }
      body.text = action.text;
      break;
    }
    case "key": {
      body.code = requireInt("key", action.key);
      break;
    }
    case "nav": {
      if (!action.nav) throw new Error("input nav 缺少 nav");
      body.which = action.nav;
      break;
    }
  }
  return JSON.stringify(body);
}

/** daemon control 回复的最小形状。 */
export interface ControlReply {
  ok: boolean;
  [key: string]: unknown;
}

/**
 * 发送一条 control 命令并等待回复（一连接一命令，daemon 侧每连接只处理一条）。
 *
 * 连接/写/读任何一步失败都会 reject，错误文案带阶段前缀便于定位。
 */
export function sendControlCommand(
  commandLine: string,
  endpoint: ControlEndpoint,
  timeoutMs = CONTROL_TIMEOUT_MS,
): Promise<ControlReply> {
  return new Promise<ControlReply>((resolve, reject) => {
    const socket: Socket =
      endpoint.tcp !== undefined
        ? connect({ host: "127.0.0.1", port: endpoint.tcp.port })
        : connect({ path: endpoint.socketPath ?? "" });
    let buffer = "";
    let settled = false;
    const finish = (error: Error | null, reply?: ControlReply): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(reply as ControlReply);
    };
    const timer = setTimeout(() => {
      finish(new Error("daemon control 回复超时"));
    }, timeoutMs);
    socket.once("error", (cause: Error) => {
      finish(new Error(`daemon control 连接失败: ${cause.message}`));
    });
    socket.once("connect", () => {
      // Windows 的 token 行与命令行一次写完；Unix 侧 daemon 不期待 token 行。
      const tokenLine = endpoint.tcp ? `${endpoint.tcp.token}\n` : "";
      socket.write(`${tokenLine}${commandLine}\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      const line = buffer.slice(0, newline).trim();
      try {
        const reply = JSON.parse(line) as ControlReply;
        if (typeof reply.ok !== "boolean") {
          finish(new Error(`daemon control 回复缺少 ok 字段: ${line.slice(0, 200)}`));
          return;
        }
        finish(null, reply);
      } catch {
        finish(new Error(`daemon control 回复不是 JSON: ${line.slice(0, 200)}`));
      }
    });
    socket.once("close", () => {
      finish(new Error("daemon control 连接在回复前关闭"));
    });
  });
}

/** 读取 control 端点并发送命令；端点缺失直接报"daemon 未运行"。 */
export async function commandDaemon(
  commandLine: string,
  timeoutMs?: number,
): Promise<ControlReply> {
  const endpoint = await readControlEndpoint();
  if (!endpoint || (endpoint.tcp === undefined && endpoint.socketPath === undefined)) {
    throw new Error("mirror-serve daemon 未运行（端点文件不存在）");
  }
  return sendControlCommand(commandLine, endpoint, timeoutMs);
}

/**
 * daemon `devices` 回复条目的原始形状。
 *
 * `accountHash` 是手机广播的透传（4 位大写 hex）；与本地账号的比对归 Host，
 * 所以这一层不做 sameAccount 判定，契约类型（PhoneConnectDevice）由 Host 构造。
 */
export interface DaemonDiscoveredDevice {
  did: string;
  name: string;
  ip: string;
  port: number;
  /** 广播的账号哈希；advert 缺失时 undefined。 */
  accountHash?: string;
  /** 设备指纹：daemon 对 did 的 SHA-256 裁剪（16 位小写 hex）；缺失时 undefined。 */
  hash?: string;
  /** 是否可达；旧版 daemon 缺省按 true 兼容。 */
  online?: boolean;
  /** 是否正在 mDNS 广播；旧版 daemon 缺省按 true 兼容。 */
  discovered?: boolean;
}

/** 解析 daemon `devices` 命令回复；类型不完整的条目逐条丢弃而不是整表拒绝。 */
export function decodeDevicesReply(reply: ControlReply): DaemonDiscoveredDevice[] {
  const raw = reply.devices;
  if (!Array.isArray(raw)) return [];
  const devices: DaemonDiscoveredDevice[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as {
      did?: unknown;
      name?: unknown;
      ip?: unknown;
      port?: unknown;
      account_hash?: unknown;
      hash?: unknown;
      online?: unknown;
      discovered?: unknown;
    };
    if (
      typeof record.did !== "string" ||
      typeof record.name !== "string" ||
      typeof record.ip !== "string" ||
      typeof record.port !== "number"
    ) {
      continue;
    }
    // 广播缺失时 daemon 回 null；只有 4 位大写 hex 视作有效账号哈希。
    const accountHash =
      typeof record.account_hash === "string" && /^[0-9A-F]{4}$/.test(record.account_hash)
        ? record.account_hash
        : undefined;
    const hash =
      typeof record.hash === "string" && /^[0-9a-f]{16}$/.test(record.hash)
        ? record.hash
        : undefined;
    const device: DaemonDiscoveredDevice = {
      did: record.did,
      name: record.name,
      ip: record.ip,
      port: record.port,
    };
    // 可选字段只在有效时挂上，避免 undefined 自有属性污染调用方 deepEqual。
    if (accountHash !== undefined) device.accountHash = accountHash;
    if (hash !== undefined) device.hash = hash;
    if (typeof record.online === "boolean") device.online = record.online;
    if (typeof record.discovered === "boolean") device.discovered = record.discovered;
    devices.push(device);
  }
  return devices;
}

/** 列出局域网自动发现的手机；daemon 未运行时抛错（调用方先 ensureDaemon）。 */
export async function listDaemonDevices(timeoutMs?: number): Promise<DaemonDiscoveredDevice[]> {
  const reply = await commandDaemon(JSON.stringify({ command: "devices" }), timeoutMs);
  return decodeDevicesReply(reply);
}

/** 组装好的一帧 AU / meta。 */
export interface AuStreamFrame {
  kind: number;
  flags: number;
  seq: number;
  payload: Uint8Array;
}

/**
 * stream 端点的 TCP 分帧装配器。
 *
 * daemon 的 write_message 用 `[len u32 BE]` 定长帧，TCP 流任意切片都必须
 * 先攒够头部再攒够 payload；解析出完整帧后清掉已消费字节。
 */
export class AuStreamAssembler {
  private buffer = new Uint8Array(0);

  /** 喂入一段 TCP 数据，把装配完成的帧逐个交给 `onFrame`。 */
  push(chunk: Uint8Array, onFrame: (frame: AuStreamFrame) => void): void {
    const merged = new Uint8Array(this.buffer.length + chunk.length);
    merged.set(this.buffer);
    merged.set(chunk, this.buffer.length);
    let offset = 0;
    while (merged.length - offset >= AU_HEADER_SIZE) {
      const view = new DataView(merged.buffer, merged.byteOffset + offset, AU_HEADER_SIZE);
      const kind = view.getUint8(0);
      const flags = view.getUint8(1);
      // seq 是 u64：Number 精度到 2^53，daemon 的 seq 是单调 u64 计数，实际不会到达。
      const seq = view.getBigUint64(2, true);
      const length = view.getUint32(10, false);
      if (merged.length - offset - AU_HEADER_SIZE < length) break;
      const payload = merged.slice(offset + AU_HEADER_SIZE, offset + AU_HEADER_SIZE + length);
      offset += AU_HEADER_SIZE + length;
      onFrame({ kind, flags, seq: Number(seq), payload });
    }
    this.buffer = merged.slice(offset);
  }

  /** 丢弃已装配的半帧（重连时清状态）。 */
  reset(): void {
    this.buffer = new Uint8Array(0);
  }
}

/** spawn 出来的 daemon 进程句柄；Host 据此监听意外退出与清理。 */
export interface MirrorServeDaemon {
  readonly pid: number;
  /** daemon 进程退出（任何原因）时触发一次。 */
  onExit: (listener: (code: number | null) => void) => void;
  /** 强制终止（SIGKILL 兜底，正常路径先发 shutdown 命令）。 */
  kill(): void;
}

/** spawn `mcl mirror-serve`（不带 --to：起一个等 control 命令的常驻服务）。 */
export function spawnMirrorServeDaemon(binaryPath: string): MirrorServeDaemon {
  // stdio 明确：stdin 关闭（daemon 不读交互输入），stdout/stderr 管道给 Host 日志。
  const child: ChildProcessByStdio<null, Readable, Readable> = spawn(
    binaryPath,
    ["mirror-serve", "--width", "1080", "--height", "2400"],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  const exitListeners = new Set<(code: number | null) => void>();
  child.once("exit", (code) => {
    for (const listener of exitListeners) listener(code);
  });
  child.stdout?.on("data", (chunk: Buffer) => {
    // daemon 的就绪日志走 stdout；单行限长防止异常输出撑爆 Host 日志。
    const line = chunk.toString("utf8").trimEnd().slice(0, 300);
    if (line) console.log(`[mcl mirror-serve] ${line}`);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    const line = chunk.toString("utf8").trimEnd().slice(0, 300);
    if (line) console.warn(`[mcl mirror-serve] ${line}`);
  });
  return {
    pid: child.pid ?? -1,
    onExit(listener) {
      exitListeners.add(listener);
    },
    kill() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
      }
    },
  };
}
