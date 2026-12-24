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
import type { PhoneConnectDevice, PhoneConnectInputAction } from "./phoneConnect.js";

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

/** 把一条注入动作编码为 daemon `input` 命令行；缺字段的组合当场抛错。 */
export function encodeInputCommand(action: PhoneConnectInputAction): string {
  const requireInt = (key: string, value: number | undefined): number => {
    if (!Number.isInteger(value)) {
      throw new Error(`input ${action.kind} 缺少整数参数 ${key}`);
    }
    return value as number;
  };
  const body: Record<string, unknown> = { command: "input", kind: action.kind };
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
      if (action.ms !== undefined) body.ms = action.ms;
      break;
    }
    case "long-press": {
      body.x = requireInt("x", action.x);
      body.y = requireInt("y", action.y);
      if (action.ms !== undefined) body.ms = action.ms;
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

/** 解析 daemon `devices` 命令回复；类型不完整的条目逐条丢弃而不是整表拒绝。 */
export function decodeDevicesReply(reply: ControlReply): PhoneConnectDevice[] {
  const raw = reply.devices;
  if (!Array.isArray(raw)) return [];
  const devices: PhoneConnectDevice[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as { did?: unknown; name?: unknown; ip?: unknown; port?: unknown };
    if (
      typeof record.did !== "string" ||
      typeof record.name !== "string" ||
      typeof record.ip !== "string" ||
      typeof record.port !== "number"
    ) {
      continue;
    }
    devices.push({ did: record.did, name: record.name, ip: record.ip, port: record.port });
  }
  return devices;
}

/** 列出局域网自动发现的手机；daemon 未运行时抛错（调用方先 ensureDaemon）。 */
export async function listDaemonDevices(timeoutMs?: number): Promise<PhoneConnectDevice[]> {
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

/** 一次非交互 mcl 子命令的结果：退出码 + 截断后的输出文本。 */
export interface MclCommandResult {
  /** null = 超时被杀（调用方按失败处理）。 */
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/**
 * 运行一次非交互的 mcl 子命令（如 `account` 状态探测），收集输出。
 *
 * 与 daemon control 无关的快速查询都走这里：整体有时限，超时杀进程并以
 * null 退出码结算，不会悬挂调用方。
 */
export function runMclCommand(
  binaryPath: string,
  args: string[],
  timeoutMs = 10_000,
): Promise<MclCommandResult> {
  return new Promise((resolve) => {
    const child: ChildProcessByStdio<null, Readable, Readable> = spawn(binaryPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString("utf8").slice(0, 8_000),
        stderr: Buffer.concat(stderrChunks).toString("utf8").slice(0, 2_000),
      });
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(null);
    }, timeoutMs);
    child.once("exit", (code) => {
      clearTimeout(timer);
      finish(code);
    });
    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
  });
}

/** spawn 出来的 `mcl login` 进程句柄：Host 据此解析 QR 行、监听结束与取消。 */
export interface MclLoginProcess {
  readonly pid: number;
  /** 逐行回调（stdout 与 stderr 都拆行后进入，已去尾部换行）。 */
  onLine: (listener: (line: string) => void) => void;
  /** 进程退出（任何原因）时触发一次。 */
  onExit: (listener: (code: number | null) => void) => void;
  kill(): void;
}

/** 登录输出是少量文本行；行缓冲超限直接丢弃，防止异常输出撑爆内存。 */
const LOGIN_LINE_LIMIT = 4_000;

function makeLoginLineSplitter(dispatch: (line: string) => void) {
  let buffer = "";
  return (chunkText: string) => {
    buffer += chunkText;
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      dispatch(buffer.slice(0, index).replace(/\r$/, ""));
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
    }
    if (buffer.length > LOGIN_LINE_LIMIT) buffer = "";
  };
}

/**
 * spawn `mcl login`。
 *
 * **不带 `--open`**：mcl 的 `--open` 调 macOS 的 `open` 命令，Windows 上静默
 * 失败；二维码图片 URL 由 Host 从 stdout 解析（`QR image : <url>` 行）后交给
 * UI 用系统浏览器打开。登录是长流程（等手机扫码 + 就地 cert-enroll），进程
 * 生命周期归调用方管理。
 */
export function spawnLoginProcess(binaryPath: string): MclLoginProcess {
  const child: ChildProcessByStdio<null, Readable, Readable> = spawn(binaryPath, ["login"], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const lineListeners = new Set<(line: string) => void>();
  const exitListeners = new Set<(code: number | null) => void>();
  const dispatch = makeLoginLineSplitter((line) => {
    for (const listener of lineListeners) listener(line);
  });
  child.stdout?.on("data", (chunk: Buffer) => dispatch(chunk.toString("utf8")));
  child.stderr?.on("data", (chunk: Buffer) => dispatch(chunk.toString("utf8")));
  // 用 close 而不是 exit：close 在 stdio 流排空后才触发，保证最后几行输出
  // （如失败原因）先于退出回调被解析；login 不派生子进程，不会因此悬挂。
  child.once("close", (code) => {
    for (const listener of exitListeners) listener(code);
  });
  return {
    pid: child.pid ?? -1,
    onLine(listener) {
      lineListeners.add(listener);
    },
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
