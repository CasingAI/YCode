/**
 * Cloudflare 临时隧道（Quick Tunnel）进程管理 —— 桌面 Host 侧。
 *
 * 职责很窄：把远控服务端口通过隧道暴露到公网，并把「隧道起来了 / 起不来 / 中途死了」
 * 这三件事如实报告给调用方。它**不持有任何业务状态**——token、鉴权、会话全部还是
 * 远控服务自己的，隧道只是转发。
 *
 * 只支持 Quick Tunnel：它免账号、免配置，公网地址从进程输出里解析，
 * 域名随机、每次重建都变。
 */
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { buildTunnelArgs, describeQuickTunnelFailure, parseQuickTunnelUrl } from "@zcode/services";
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

/**
 * 启动隧道并等待就绪。
 *
 * 失败一律抛可读错误：二进制缺失、启动超时、子进程立刻退出，
 * 都要让用户看到"为什么没成"，而不是一个空状态。
 */
export async function startCloudflaredTunnel(
  options: CloudflaredTunnelOptions,
): Promise<PublicTunnelHandle> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const args = buildTunnelArgs(options.target);

  // 取消先于启动：已经作废的请求不该再拉起一个子进程。
  if (options.signal?.aborted) {
    throw new Error("隧道启动已取消");
  }

  let child: TunnelChild;
  try {
    child = spawn(options.binaryPath, args, { stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    throw new Error(`启动隧道进程失败：${error instanceof Error ? error.message : String(error)}`);
  }

  // 主动 stop 之后进程退出是预期行为，不能报成"意外退出"。
  let stopping = false;
  let settled = false;
  // 只有就绪之后的意外退出才算"隧道掉了"；启动阶段的退出会走下面的 reject 分支。
  let ready = false;

  // 启动阶段的输出行缓冲：失败时只有退出码没有原因，等于让用户猜。
  // cloudflared 把真正的失败原因（比如 Cloudflare 限流 429）打进 stdout/stderr，
  // 这里原样留下最近几行，退出时拼进错误信息与日志。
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
    options.logger.error("public tunnel process error", { message: error.message });
    if (!stopping) {
      options.onUnexpectedExit?.(null);
    }
  });

  child.once("exit", (code: number | null) => {
    if (!stopping && ready) {
      options.logger.warn("public tunnel process exited unexpectedly", { code });
      options.onUnexpectedExit?.(code);
    }
  });

  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      // 超时同样带上最后的输出：迟迟不就绪时，卡在哪一步就写在这些行里。
      const recentLines = startupOutput.slice(-FAILURE_DETAIL_MAX_LINES);
      if (recentLines.length > 0) {
        options.logger.warn("public tunnel startup output", { lines: recentLines });
      }
      const detail = recentLines.length > 0 ? `：\n${recentLines.join("\n")}` : "";
      reject(new Error(`隧道启动超时（${timeoutMs / 1000} 秒）${detail}`));
    }, timeoutMs);

    /** 取消处理器；注册后再赋值，cleanup 需要能把它摘掉。 */
    let abortHandler: (() => void) | undefined;

    const cleanup = (): void => {
      clearTimeout(timer);
      if (abortHandler) options.signal?.removeEventListener("abort", abortHandler);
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
    options.signal?.addEventListener("abort", abortHandler, { once: true });

    // cloudflared 把关键信息打到 stdout 还是 stderr 并不固定，两路都要读。
    // 就绪前的每一行都进缓冲：拿到地址前的输出，失败时就是唯一的现场证据。
    readLines(child.stdout, (line) => {
      if (!settled) rememberStartupLine(line);
      const parsed = parseQuickTunnelUrl(line);
      if (parsed) finish(parsed);
    });
    readLines(child.stderr, (line) => {
      if (!settled) rememberStartupLine(line);
      const parsed = parseQuickTunnelUrl(line);
      if (parsed) finish(parsed);
    });

    child.once("exit", (code: number | null) => {
      // 修复依据 2026-11-30 真机复现：Cloudflare 对 Quick Tunnel 申请按来源地址限流，
      // cloudflared 打出「provisioning failed with status 429」后自行退出（code=1），
      // 用户此前只能看到裸退出码，无从判断是限流还是环境坏了。
      // 这里把最后的输出与可识别的归因一起拼进错误信息，并把输出记入日志。
      const recentLines = startupOutput.slice(-FAILURE_DETAIL_MAX_LINES);
      if (recentLines.length > 0) {
        options.logger.warn("public tunnel startup output", { lines: recentLines });
      }
      const attribution = describeQuickTunnelFailure(startupOutput);
      const detail = [attribution, ...recentLines].filter(Boolean).join("\n");
      fail(
        new Error(
          detail
            ? `隧道进程已退出（code=${String(code)}）：\n${detail}`
            : `隧道进程已退出（code=${String(code)}）`,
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

  options.logger.info("cloudflare quick tunnel started", { url });
  return { url, stop };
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
