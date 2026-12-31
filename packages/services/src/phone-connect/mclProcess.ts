/**
 * `mcl` 非交互子命令与 `mcl login` 扫码登录进程的 spawn 封装。
 *
 * 与 daemon control（daemonClient）无关的快速查询与登录流程都走这里：
 * 一次性子进程、整体有时限、超时杀进程，不会悬挂调用方。
 *
 * node-only，只从 `@zcode/services/node` 导出，不进 browser-safe 根入口。
 */
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";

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
 * `mcl login` 的固定参数。
 *
 * **`--force` 是硬要求**：mcl 换账号扫码时会覆盖账号材料，但检测到证书包已
 * 存在就跳过重办——不带 `--force` 的重扫会留下旧账号的设备证书，UI 误报
 * 「已登录」而 mirror 握手必失败。首次登录（无证书包）`--force` 无行为差异；
 * 同账号重扫 = 重办证书，与证书缺失修复语义一致。
 *
 * **不带 `--open`**：mcl 的 `--open` 调 macOS 的 `open` 命令，Windows 上静默
 * 失败；登录链接由 Host 从 stdout 的 `Login URL:` 行解析后交给 UI 在设置页
 * 账号管理卡内自绘二维码。
 */
export const MCL_LOGIN_ARGS = ["login", "--force"] as const;

/**
 * spawn `mcl login`。登录是长流程（等手机扫码 + 就地 cert-enroll），进程
 * 生命周期归调用方管理。
 */
export function spawnLoginProcess(binaryPath: string): MclLoginProcess {
  const child: ChildProcessByStdio<null, Readable, Readable> = spawn(
    binaryPath,
    [...MCL_LOGIN_ARGS],
    {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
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
