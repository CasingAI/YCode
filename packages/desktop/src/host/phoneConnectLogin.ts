/**
 * 小米手机互联的扫码登录流程轴 —— 与 daemon 进程轴独立的状态机。
 *
 * 职责只有一个：spawn `mcl login` 子进程并解析其 stdout
 * （`Login URL:` 行 → waiting，账号落盘锚点 → enrolling，退出码 → success/failed），
 * 以 onDidChangeLogin 事件驱动 UI。不触碰 daemon 与 control 端点；
 * 登录成功后的 daemon 重启由 Host 通过 onLoginSuccess 回调自行决定。
 *
 * 下发的是登录链接（二维码内容本体），UI 在面板内自绘二维码，全程不跳
 * 外部浏览器；mcl 的 `--open` 参数不用（它调 macOS 的 `open` 命令，
 * Windows 上静默失败，而且跳浏览器本来就是多余的环节）。
 */
import { Emitter, type Event } from "@zcode/rpc";
import type { PhoneConnectAccount, PhoneConnectLoginState } from "@zcode/services";
import type { MclCommandResult, MclLoginProcess } from "@zcode/services/node";
import { createServiceLogger } from "@zcode/services/node";

const logger = createServiceLogger("phone-connect");

/** 账号探测（mcl account）上限：快速本地查询，不该悬挂。 */
const ACCOUNT_PROBE_TIMEOUT_MS = 10_000;
/**
 * 扫码登录的兜底上限：正常路径由 mcl 自己的二维码过期逻辑退出
 * （数分钟量级），这里只防进程因未知原因永久悬挂。
 */
const LOGIN_TIMEOUT_MS = 10 * 60_000;

/** 登录控制器需要的最小端口面（生产实现走 daemonClient，测试注入替身）。 */
export interface PhoneConnectLoginPorts {
  runMclCommand(binaryPath: string, args: string[], timeoutMs?: number): Promise<MclCommandResult>;
  spawnLogin(binaryPath: string): MclLoginProcess;
}

export interface PhoneConnectLoginControllerOptions {
  /** 解析到的 `mcl` 二进制路径；undefined 表示未内置。 */
  resolveBinaryPath: () => string | undefined;
  ports: PhoneConnectLoginPorts;
  /** 登录成功后的回调：Host 借此停掉自己 spawn 且未在投屏的 daemon（换新身份）。 */
  onLoginSuccess?: () => void;
}

export interface PhoneConnectLoginController {
  /** 查询本地小米账号状态（`mcl account` 退出码语义）；二进制缺失返回未登录。 */
  getAccount(): Promise<PhoneConnectAccount>;
  /** 开始扫码登录；前置条件不满足（二进制缺失/已有流程）时抛错。 */
  startLogin(): Promise<void>;
  /** 取消进行中的扫码登录（杀子进程，流程以 failed 收尾）。 */
  cancelLogin(): Promise<void>;
  /** 窗口销毁：杀掉进行中的登录进程并释放事件。 */
  dispose(): void;
  /** 登录流程快照事件（UI 只渲染事件，不缓存第二份状态）。 */
  readonly onDidChangeLogin: Event<PhoneConnectLoginState>;
}

export function createPhoneConnectLoginController(
  options: PhoneConnectLoginControllerOptions,
): PhoneConnectLoginController {
  const onDidChangeLogin = new Emitter<PhoneConnectLoginState>();
  // loginProcess 非空 = 流程进行中；cancelRequested 决定退出语义（用户取消 vs 真失败）。
  let loginProcess: MclLoginProcess | null = null;
  let loginCancelRequested = false;
  let loginTimer: ReturnType<typeof setTimeout> | undefined;

  const publish = (next: PhoneConnectLoginState): PhoneConnectLoginState => {
    onDidChangeLogin.fire(next);
    return next;
  };

  const finishLoginProcess = (): void => {
    if (loginTimer !== undefined) {
      clearTimeout(loginTimer);
      loginTimer = undefined;
    }
    loginProcess = null;
    loginCancelRequested = false;
  };

  return {
    async getAccount(): Promise<PhoneConnectAccount> {
      const binaryPath = options.resolveBinaryPath();
      if (!binaryPath) {
        // 二进制缺失时按未登录返回：真实根因由连接路径的错误卡片呈现。
        return { loggedIn: false };
      }
      const result = await options.ports.runMclCommand(
        binaryPath,
        ["account"],
        ACCOUNT_PROBE_TIMEOUT_MS,
      );
      return { loggedIn: result.exitCode === 0 };
    },

    startLogin(): Promise<void> {
      const binaryPath = options.resolveBinaryPath();
      if (!binaryPath) {
        return Promise.reject(new Error("未找到 mcl 二进制（ZCODE_PHONE_CONNECT_BINARY）"));
      }
      if (loginProcess) {
        return Promise.reject(new Error("已有扫码登录流程进行中"));
      }
      loginCancelRequested = false;
      const child = options.ports.spawnLogin(binaryPath);
      loginProcess = child;
      logger.info("mcl login 已 spawn", { pid: child.pid });
      // 端口实现用 close（stdio 排空后才触发），保证最后一行失败原因先于退出被解析。
      let lastOutputLine = "";
      child.onLine((line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        lastOutputLine = trimmed;
        if (trimmed.startsWith("Login URL:")) {
          // 二维码内容本体是登录链接：UI 在面板内自绘，不需要 mcl stdout 里的
          // `QR image :` 图片外链（那才是之前跳浏览器的多余环节）。
          const qrUrl = trimmed.slice("Login URL:".length).trim();
          try {
            new URL(qrUrl);
            publish({ phase: "waiting", qrUrl });
          } catch {
            logger.warn("mcl login 输出的登录链接无法解析", { line: trimmed.slice(0, 200) });
          }
          return;
        }
        // 扫码确认后 mcl 落盘账号并转入就地 cert-enroll（输出锚点）。
        if (trimmed.includes("saved standalone Xiaomi account")) {
          publish({ phase: "enrolling" });
        }
      });
      child.onExit((code) => {
        if (loginProcess !== child) return;
        // 取消标记必须在重置前捕获：finishLoginProcess 会把它清回 false。
        const cancelled = loginCancelRequested;
        finishLoginProcess();
        if (code === 0) {
          options.onLoginSuccess?.();
          publish({ phase: "success" });
        } else if (cancelled) {
          publish({ phase: "failed", error: "已取消登录" });
        } else {
          publish({
            phase: "failed",
            error: lastOutputLine || `登录未完成（code=${code ?? "unknown"}）`,
          });
        }
      });
      loginTimer = setTimeout(() => {
        logger.warn("mcl login 超时，强制结束");
        child.kill();
      }, LOGIN_TIMEOUT_MS);
      publish({ phase: "waiting" });
      return Promise.resolve();
    },

    cancelLogin(): Promise<void> {
      if (!loginProcess) return Promise.resolve();
      loginCancelRequested = true;
      loginProcess.kill();
      return Promise.resolve();
    },

    dispose(): void {
      if (loginProcess) {
        loginCancelRequested = true;
        loginProcess.kill();
        finishLoginProcess();
      }
      onDidChangeLogin.dispose();
    },

    onDidChangeLogin: onDidChangeLogin.event,
  };
}
