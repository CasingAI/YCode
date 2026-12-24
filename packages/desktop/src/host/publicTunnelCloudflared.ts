/**
 * Cloudflare 隧道进程管理（Quick Tunnel 与用户自建的 named tunnel）—— 桌面 Host 侧。
 *
 * 职责很窄：把远控服务端口通过隧道暴露到公网，并把「隧道起来了 / 起不来 / 中途死了」
 * 这三件事如实报告给调用方。它**不持有任何业务状态**——token、鉴权、会话全部还是
 * 远控服务自己的，隧道只是转发。
 *
 * 两种模式的差别只在「怎么起」与「怎么判断就绪」：
 * - Quick：免账号免配置，`tunnel --url <target>`，公网地址从进程输出里解析，
 *   域名随机、每次重建都变；
 * - Named：用户自己的 Cloudflare 账号（Dashboard connector token），`tunnel run --token`，
 *   公网地址由用户在面板 Public Hostname 配置，输出里没有地址可解析。
 * 起来之后的生命周期（意外退出、终止、取消）两者完全一致，收敛在同一个骨架里。
 */
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import {
  buildNamedTunnelArgs,
  buildTunnelArgs,
  describeQuickTunnelFailure,
  parseQuickTunnelUrl,
} from "@zcode/services";
import type { PublicTunnelHandle, PublicTunnelLogger } from "./publicTunnelTypes.js";

/** 启动超时：超过这个时间还没就绪就判定失败并回收进程。 */
const DEFAULT_START_TIMEOUT_MS = 30_000;
/** 主动终止时的宽限：先 SIGTERM，宽限期内没退出再 SIGKILL。 */
const STOP_GRACE_MS = 3_000;
/** 启动阶段输出缓冲的上限：留最近 8 行、每行截到 300 字符，足够定位又不会撑爆错误提示。 */
const STARTUP_OUTPUT_MAX_LINES = 8;
const STARTUP_OUTPUT_MAX_LINE_LENGTH = 300;
/** 拼进错误信息的输出行数：界面错误框与日志里带最后 3 行即可。 */
const FAILURE_DETAIL_MAX_LINES = 3;

/**
 * named 模式连接建立的标志。
 *
 * cloudflared 把每条 edge 连接注册完都打一行 `Registered tunnel connection`；
 * 内置二进制版本由 prepare-cloudflared.mjs 固定，输出格式风险可控。Quick 靠解析
 * URL 判就绪，named 没有地址可解析，只能靠这个标志。
 */
const NAMED_TUNNEL_READY_PATTERN = /Registered tunnel connection/i;

/**
 * 隧道子进程类型。
 *
 * stdin 明确是 `ignore`（cloudflared 不需要交互输入），因此它的类型是
 * `ChildProcessByStdio<null, Readable, Readable>` 而不是 ChildProcessWithoutNullStreams。
 */
type TunnelChild = ChildProcessByStdio<null, Readable, Readable>;

export interface CloudflaredTunnelOptions {
  /** cloudflared 可执行文件的绝对路径。 */
  binaryPath: string;
  /** 本地转发目标，如 `http://127.0.0.1:53211`。 */
  target: string;
  logger: PublicTunnelLogger;
  timeoutMs?: number;
  /** 隧道进程意外退出（非主动 stop）时回调，调用方据此回落状态。 */
  onUnexpectedExit?: (exitCode: number | null) => void;
  /**
   * 取消信号：abort 后立刻终止子进程并让启动失败。
   *
   * 关闭公网链接时用：用户已经不要这条隧道了，不能让他再等一次启动超时。
   */
  signal?: AbortSignal;
}

export interface CloudflaredNamedTunnelOptions {
  /** cloudflared 可执行文件的绝对路径。 */
  binaryPath: string;
  /** Dashboard connector token；凭据，只进命令行参数，不进日志与错误信息。 */
  token: string;
  /** 用户在 Cloudflare 面板配置的公网地址；就绪后原样作为句柄的公网地址返回。 */
  publicUrl: string;
  logger: PublicTunnelLogger;
  timeoutMs?: number;
  /** 隧道进程意外退出（非主动 stop）时回调，调用方据此回落状态。 */
  onUnexpectedExit?: (exitCode: number | null) => void;
  /** 取消信号：语义与 Quick 相同。 */
  signal?: AbortSignal;
}

/** spawn 骨架的两种模式差异：参数怎么拼、就绪怎么判、失败怎么归因。 */
interface CloudflaredSpawnSpec {
  binaryPath: string;
  args: string[];
  logger: PublicTunnelLogger;
  timeoutMs: number;
  onUnexpectedExit?: (exitCode: number | null) => void;
  signal?: AbortSignal;
  /** 每行输出喂进来；返回非 undefined 表示就绪，返回值就是句柄的公网地址。 */
  resolveReadyUrl: (line: string) => string | undefined;
  /** 退出时对启动输出做归因（可选）；undefined 表示只原样展示输出，不硬套解释。 */
  attributeFailure?: (lines: string[]) => string | undefined;
  /** 就绪日志里的模式名（cloudflare quick / cloudflare named），不进用户可见文案。 */
  providerLabel: string;
}

/**
 * 组装启动失败文案：首行是可读摘要，后续行是原始输出。
 *
 * UI 按首个换行拆「摘要 + 原始日志」，所以真实原因/处置建议必须留在首行，
 * 不能以冒号结尾把原因丢进折叠区。没有识别出归因时用最后一行输出作摘要原因。
 */
export function formatStartupFailureMessage(
  base: string,
  attribution: string | undefined,
  recentLines: string[],
): string {
  const hint = attribution ?? recentLines.at(-1);
  const summary = hint ? `${base}：${hint}` : base;
  return recentLines.length > 0 ? `${summary}\n${recentLines.join("\n")}` : summary;
}

/**
 * spawn cloudflared 并等待就绪；两种隧道模式共用的生命周期骨架。
 *
 * 失败一律抛可读错误：二进制缺失、启动超时、子进程立刻退出，
 * 都要让用户看到"为什么没成"，而不是一个空状态。
 */
async function spawnCloudflaredAndWait(spec: CloudflaredSpawnSpec): Promise<PublicTunnelHandle> {
  // 取消先于启动：已经作废的请求不该再拉起一个子进程。
  if (spec.signal?.aborted) {
    throw new Error("隧道启动已取消");
  }

  let child: TunnelChild;
  try {
    child = spawn(spec.binaryPath, spec.args, { stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    throw new Error(`启动隧道进程失败：${error instanceof Error ? error.message : String(error)}`);
  }

  // 主动 stop 之后进程退出是预期行为，不能报成"意外退出"。
  let stopping = false;
  let settled = false;
  // 只有就绪之后的意外退出才算"隧道掉了"；启动阶段的退出会走下面的 reject 分支。
  let ready = false;

  // 启动阶段的输出行缓冲：失败时只有退出码没有原因，等于让用户猜。
  // cloudflared 把真正的失败原因打进 stdout/stderr，这里原样留下最近几行，
  // 退出时拼进错误信息与日志。
  const startupOutput: string[] = [];
  const rememberStartupLine = (line: string): void => {
    const trimmed = line.trim().slice(0, STARTUP_OUTPUT_MAX_LINE_LENGTH);
    if (!trimmed) return;
    startupOutput.push(trimmed);
    if (startupOutput.length > STARTUP_OUTPUT_MAX_LINES) startupOutput.shift();
  };

  const stop = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    await terminate(child);
  };

  child.once("error", (error: Error) => {
    spec.logger.error("public tunnel process error", { message: error.message });
    if (!stopping) {
      spec.onUnexpectedExit?.(null);
    }
  });

  child.once("exit", (code: number | null) => {
    if (!stopping && ready) {
      spec.logger.warn("public tunnel process exited unexpectedly", { code });
      spec.onUnexpectedExit?.(code);
    }
  });

  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      // 超时同样带上最后的输出：迟迟不就绪时，卡在哪一步就写在这些行里。
      const recentLines = startupOutput.slice(-FAILURE_DETAIL_MAX_LINES);
      if (recentLines.length > 0) {
        spec.logger.warn("public tunnel startup output", { lines: recentLines });
      }
      const attribution = spec.attributeFailure?.(startupOutput);
      reject(
        new Error(
          formatStartupFailureMessage(
            `隧道启动超时（${spec.timeoutMs / 1000} 秒）`,
            attribution,
            recentLines,
          ),
        ),
      );
    }, spec.timeoutMs);

    /** 取消处理器；注册后再赋值，cleanup 需要能把它摘掉。 */
    let abortHandler: (() => void) | undefined;

    const cleanup = (): void => {
      clearTimeout(timer);
      if (abortHandler) spec.signal?.removeEventListener("abort", abortHandler);
    };

    const finish = (value: string): void => {
      if (settled) return;
      settled = true;
      ready = true;
      cleanup();
      resolve(value);
    };

    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    // 取消：让这次启动失败，catch 分支负责终止子进程。
    abortHandler = (): void => {
      fail(new Error("隧道启动已取消"));
    };
    spec.signal?.addEventListener("abort", abortHandler, { once: true });

    // cloudflared 把关键信息打到 stdout 还是 stderr 并不固定，两路都要读。
    // 就绪前的每一行都进缓冲：拿到地址前的输出，失败时就是唯一的现场证据。
    readLines(child.stdout, (line) => {
      if (!settled) rememberStartupLine(line);
      const parsed = spec.resolveReadyUrl(line);
      if (parsed !== undefined) finish(parsed);
    });
    readLines(child.stderr, (line) => {
      if (!settled) rememberStartupLine(line);
      const parsed = spec.resolveReadyUrl(line);
      if (parsed !== undefined) finish(parsed);
    });

    // 用 close 而不是 exit：exit 可能在 stdout/stderr 缓冲排空之前触发，
    // 那时 startupOutput 还是空的，错误摘要就只剩退出码。close 保证两路输出都已读完。
    child.once("close", (code: number | null) => {
      // 修复依据 2026-11-30 真机复现：Cloudflare 对 Quick Tunnel 申请按来源地址限流，
      // cloudflared 打出「provisioning failed with status 429」后自行退出（code=1），
      // 用户此前只能看到裸退出码，无从判断是限流还是环境坏了。
      // 这里把最后的输出与可识别的归因一起拼进错误信息，并把输出记入日志。
      const recentLines = startupOutput.slice(-FAILURE_DETAIL_MAX_LINES);
      if (recentLines.length > 0) {
        spec.logger.warn("public tunnel startup output", { lines: recentLines });
      }
      const attribution = spec.attributeFailure?.(startupOutput);
      fail(
        new Error(
          formatStartupFailureMessage(
            `隧道进程已退出（code=${String(code)}）`,
            attribution,
            recentLines,
          ),
        ),
      );
    });
    child.once("error", (error: Error) => {
      fail(new Error(`隧道进程启动失败：${error.message}`));
    });
  }).catch(async (error: unknown) => {
    stopping = true;
    await terminate(child);
    throw error instanceof Error ? error : new Error(String(error));
  });

  spec.logger.info(`${spec.providerLabel} tunnel started`, { url });
  return { url, stop };
}

/**
 * 启动 Quick Tunnel 并等待就绪。
 *
 * 失败一律抛可读错误：二进制缺失、启动超时、子进程立刻退出，
 * 都要让用户看到"为什么没成"，而不是一个空状态。
 */
export async function startCloudflaredTunnel(
  options: CloudflaredTunnelOptions,
): Promise<PublicTunnelHandle> {
  return spawnCloudflaredAndWait({
    binaryPath: options.binaryPath,
    args: buildTunnelArgs(options.target),
    logger: options.logger,
    timeoutMs: options.timeoutMs ?? DEFAULT_START_TIMEOUT_MS,
    ...(options.onUnexpectedExit ? { onUnexpectedExit: options.onUnexpectedExit } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    resolveReadyUrl: (line) => parseQuickTunnelUrl(line),
    attributeFailure: (lines) => describeQuickTunnelFailure(lines),
    providerLabel: "cloudflare quick",
  });
}

/**
 * 启动用户自建的 named tunnel（dashboard token 模式）并等待连接建立。
 *
 * 与 Quick 的差别只在就绪判定：named 模式的输出里没有公网地址可解析，
 * 就绪标志是 `Registered tunnel connection`；句柄地址来自用户配置
 * （options.publicUrl），原样返回。token 只进命令行参数，不进日志。
 */
export async function startCloudflaredNamedTunnel(
  options: CloudflaredNamedTunnelOptions,
): Promise<PublicTunnelHandle> {
  return spawnCloudflaredAndWait({
    binaryPath: options.binaryPath,
    args: buildNamedTunnelArgs(options.token),
    logger: options.logger,
    timeoutMs: options.timeoutMs ?? DEFAULT_START_TIMEOUT_MS,
    ...(options.onUnexpectedExit ? { onUnexpectedExit: options.onUnexpectedExit } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    resolveReadyUrl: (line) =>
      NAMED_TUNNEL_READY_PATTERN.test(line) ? options.publicUrl : undefined,
    providerLabel: "cloudflare named",
  });
}

/** 把流按行切开喂给回调（stdout/stderr 的分块不一定落在行边界）。 */
function readLines(stream: NodeJS.ReadableStream, onLine: (line: string) => void): void {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) onLine(line);
      index = buffer.indexOf("\n");
    }
  });
  stream.on("end", () => {
    if (buffer.trim()) onLine(buffer);
    buffer = "";
  });
}

/** SIGTERM → 宽限 → SIGKILL。cloudflared 不派生子进程，杀它自己就够了。 */
async function terminate(child: TunnelChild): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
  try {
    child.kill("SIGTERM");
  } catch {
    // 进程可能刚好已经退出，忽略。
  }
  const timer = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // 已经退出。
    }
  }, STOP_GRACE_MS);
  // unref：不要因为这个定时器把进程吊住。
  timer.unref?.();
  await exited;
  clearTimeout(timer);
}
