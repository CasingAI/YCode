/**
 * 小米手机互联（phone-connect）runtime —— 桌面 Host 进程内的窗口级服务。
 *
 * 唯一状态所有者是本实例，且它只拥有 **daemon 进程轴**（spawn/退出监听/清理）：
 * 投屏会话与流事实（streaming、codec、分辨率）一律透传 `mcl mirror-serve` 的
 * `status` 回复与 stream meta，不在 daemon 之外保存第二份（见
 * docs/specs/phone-connect-mirror-plugin.md「状态所有者与事件序」）。
 *
 * daemon 是外部进程：端点文件 ping 通时复用现有实例（包括用户手工启动的），
 * stopDaemon 对复用实例拒绝——YCode 只管理自己 spawn 的进程。
 */
import { Emitter } from "@zcode/rpc";
import {
  IPhoneConnectService,
  type PhoneConnectErrorCode,
  type PhoneConnectInputAction,
  type PhoneConnectStatus,
  type PhoneConnectStreamInfo,
  type PhoneConnectVideoChunk,
} from "@zcode/services";
import {
  AU_KIND_META,
  AU_KIND_VIDEO,
  AuStreamAssembler,
  PHONE_CONNECT_HOST_CLIENT,
  decodeDevicesReply,
  encodeInputCommand,
  type AuStreamFrame,
  type ControlReply,
  type MirrorServeDaemon,
} from "@zcode/services/node";
import { createServiceLogger } from "@zcode/services/node";
import { sortDevicesBySameAccount, toContractDevice } from "./phoneConnectDevices.js";
import { createPhoneConnectLoginController } from "./phoneConnectLogin.js";
import {
  createNodeDaemonPorts,
  type PhoneConnectDaemonPorts,
  type PhoneConnectStreamSocket,
} from "./phoneConnectPorts.js";
import { projectDaemonReply, sessionStopFailure } from "./phoneConnectProjection.js";

export {
  createNodeDaemonPorts,
  type PhoneConnectDaemonPorts,
  type PhoneConnectStreamSocket,
};

const logger = createServiceLogger("phone-connect");

/** daemon 就绪等待：stream.json 出现且 status ping 通的上限。 */
const DAEMON_READY_TIMEOUT_MS = 15_000;
/** 轮询间隔。 */
const DAEMON_READY_POLL_MS = 100;
/** control 命令超时（daemon 侧同款上限）。 */
const COMMAND_TIMEOUT_MS = 15_000;

/** 所有发往 daemon 的控制命令都带固定客户端 id（控制权租约归属桌面 Host）。 */
function hostCommand(command: string, fields: Record<string, unknown> = {}): string {
  return JSON.stringify({ command, client: PHONE_CONNECT_HOST_CLIENT, ...fields });
}

/** daemon 拒绝命令时的错误码投影：租约被占（busy）独立成码，其余为命令失败。 */
function replyErrorCode(reply: ControlReply): PhoneConnectErrorCode {
  return reply.error === "busy" ? "busy" : "command-failed";
}

export interface PhoneConnectRuntimeOptions {
  /** 解析到的 `mcl` 二进制路径（main 经 ZCODE_PHONE_CONNECT_BINARY 下发）；undefined 表示未内置。 */
  resolveBinaryPath: () => string | undefined;
  /** daemonClient 端口；默认 Node 实现，测试注入替身。 */
  ports?: PhoneConnectDaemonPorts;
}

export interface PhoneConnectRuntime {
  service: IPhoneConnectService;
  /** 窗口销毁：断流、停自己 spawn 的 daemon；复用的外部实例不动。 */
  dispose(): Promise<void>;
}

export function createPhoneConnectRuntime(
  options: PhoneConnectRuntimeOptions,
): PhoneConnectRuntime {
  const ports = options.ports ?? createNodeDaemonPorts();
  // daemon 进程轴是本实例唯一的可变状态；会话事实每次从 daemon status 重新投影。
  let daemon: MirrorServeDaemon | null = null;
  let ownsDaemon = false;
  let exitListener: ((code: number | null) => void) | undefined;
  let ensureInFlight: Promise<PhoneConnectStatus> | null = null;
  let status: PhoneConnectStatus = { state: "stopped", streaming: false };
  // 本地账号哈希（getAccount 时缓存）：listDevices 用它把设备的广播哈希
  // 比对成 sameAccount。未查询过账号时为 undefined（全部 unknown）。
  let cachedUidHash: string | undefined;
  // 登录成功时 daemon 在投屏，无法立即重启：置位，stopMirror 完成后补做。
  let pendingDaemonRestart = false;
  // 已上报过的会话异常结束事件序号（daemon status 的 state_seq）：同一条
  // Stopped 只报一次错，重开面板/状态刷新不重复翻旧账。
  let lastHandledStopSeq: number | null = null;
  // stream watcher：openStream 计数驱动；计数归零断开 TCP，daemon 侧不感知差异。
  let streamRefCount = 0;
  let streamSocket: PhoneConnectStreamSocket | null = null;
  let streamAssembler = new AuStreamAssembler();
  // openStreamSocket 建立中的标志：状态刷新补连与 openStream 并发时防重复连接。
  let openingStream = false;
  const onDidChangeStatus = new Emitter<PhoneConnectStatus>();
  const onVideo = new Emitter<PhoneConnectVideoChunk>();

  const publish = (next: PhoneConnectStatus): PhoneConnectStatus => {
    status = next;
    onDidChangeStatus.fire(next);
    return next;
  };

  const fail = (code: PhoneConnectErrorCode, error: string): PhoneConnectStatus =>
    // daemon 不可达/已退出时会话事实随之归零：保留 streaming=true 会让面板把
    // 冻结画面当活流渲染（错误卡片只出现在非投屏视图，用户看不到任何提示）。
    code === "daemon-failed"
      ? publish({ state: "error", streaming: false, errorCode: code, error })
      : publish({ ...projectBase(), state: "error", errorCode: code, error });

  /** 保持 streaming 投影不变、只改 daemon 进程轴的基础状态。 */
  function projectBase(): Pick<PhoneConnectStatus, "streaming" | "stream"> {
    return status.streaming && status.stream
      ? { streaming: true, stream: status.stream }
      : { streaming: false };
  }

  /** 用 daemon `status` 回复刷新会话事实；daemon 不可达时保留原投影（进程轴由调用方负责）。 */
  async function refreshFromDaemon(): Promise<PhoneConnectStatus> {
    try {
      const reply = await ports.sendCommand(hostCommand("status"));
      if (reply.ok !== true) {
        return status;
      }
      // 状态刷新是 watcher socket 的自愈时机：面板先开、daemon 后起（连接优先
      // 面板的标准时序），或 daemon 重启换端口后，订阅意愿仍在时在这里补连。
      void tryOpenStreamSocket();
      const projection = projectDaemonReply(reply, status.stream);
      const stopFailure = projection.streaming ? undefined : sessionStopFailure(reply);
      if (stopFailure) {
        if (
          stopFailure.seq !== null &&
          lastHandledStopSeq !== null &&
          stopFailure.seq < lastHandledStopSeq
        ) {
          // state_seq 回退 = 换了新 daemon（计数从 0 重来）：旧去重记录作废，
          // 否则新实例的 Stopped 可能恰好撞上旧序号被当成「已报过」。
          lastHandledStopSeq = null;
        }
        const alreadyReported = stopFailure.seq !== null && stopFailure.seq === lastHandledStopSeq;
        if (!alreadyReported) {
          if (stopFailure.seq !== null) lastHandledStopSeq = stopFailure.seq;
          return publish({
            state: "error",
            streaming: false,
            errorCode: "command-failed",
            error: stopFailure.reason,
          });
        }
      }
      // 不 spread 旧 status：错误态里的 errorCode/error 不能被带进 running
      // 投影（错误只在 state==="error" 时有效）。
      return publish({ state: "running", ...projection });
    } catch (cause: unknown) {
      logger.warn("status 查询失败", {
        message: cause instanceof Error ? cause.message : String(cause),
      });
      return status;
    }
  }

  /** 等待 daemon 就绪：stream 端点文件出现且 status ping 通。 */
  async function waitDaemonReady(): Promise<boolean> {
    const deadline = Date.now() + DAEMON_READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      try {
        const reply = await ports.sendCommand(hostCommand("status"), 2_000);
        if (reply.ok === true) return true;
      } catch {
        // 端点文件可能还没写出来；按轮询间隔继续等。
      }
      await new Promise((resolve) => setTimeout(resolve, DAEMON_READY_POLL_MS));
    }
    return false;
  }

  const pingControl = async (): Promise<boolean> => {
    try {
      const reply = await ports.sendCommand(hostCommand("status"), 2_000);
      return reply.ok === true;
    } catch {
      return false;
    }
  };

  const spawnDaemon = async (): Promise<PhoneConnectStatus> => {
    const binaryPath = options.resolveBinaryPath();
    if (!binaryPath) {
      return fail("binary-missing", "未找到 mcl 二进制（ZCODE_PHONE_CONNECT_BINARY）");
    }
    // 陈旧端点文件会让新 daemon bind 失败或客户端连到死端口：spawn 前清一次。
    await ports.removeStaleEndpoints();
    // 新 daemon 实例的 state_seq 从 0 重新计数：旧实例的去重记录作废。
    lastHandledStopSeq = null;
    const handle = ports.spawnDaemon(binaryPath);
    daemon = handle;
    ownsDaemon = true;
    exitListener = (code) => {
      // 意外退出只影响进程轴；这是 daemon 事件回调，不是 stopDaemon 的正常路径。
      if (daemon === handle) {
        daemon = null;
        ownsDaemon = false;
        void closeStreamSocket();
        fail("daemon-failed", `mirror-serve daemon 意外退出（code=${code ?? "unknown"}）`);
      }
    };
    handle.onExit(exitListener);
    logger.info("mirror-serve daemon 已 spawn", { pid: handle.pid });
    if (await waitDaemonReady()) {
      return publish({ ...projectBase(), state: "running" });
    }
    return fail("daemon-failed", "mirror-serve daemon 启动超时（端点未就绪）");
  };

  const ensureDaemon = async (): Promise<PhoneConnectStatus> => {
    // 幂等：并发调用共用同一次握手，不产生两个 daemon。
    if (ensureInFlight) return ensureInFlight;
    ensureInFlight = (async () => {
      if (status.state === "running" && (await pingControl())) {
        // 已就绪且事实未变：不重复 publish（设备列表轮询每 2 秒会走到这里，
        // 无谓广播只会让 UI 反复重渲染）。
        return status;
      }
      if (await pingControl()) {
        // 复用现有实例（含用户手工启动的 daemon）：不接管，只标记 running。
        logger.info("复用已运行的 mirror-serve daemon");
        return publish({ ...projectBase(), state: "running" });
      }
      await closeStreamSocket();
      return spawnDaemon();
    })();
    try {
      return await ensureInFlight;
    } finally {
      ensureInFlight = null;
    }
  };

  /** 发一条 control 命令并把失败转成异常（fail 同时 publish 错误状态）。 */
  const sendCommandOrFail = async (commandLine: string): Promise<void> => {
    let reply: ControlReply;
    try {
      reply = await ports.sendCommand(commandLine, COMMAND_TIMEOUT_MS);
    } catch (cause: unknown) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      fail("daemon-failed", detail);
      throw new Error(detail);
    }
    if (reply.ok !== true) {
      const detail = typeof reply.error === "string" ? reply.error : "daemon 拒绝了命令";
      fail(replyErrorCode(reply), detail);
      throw new Error(detail);
    }
  };

  /** ensureDaemon + 发命令 + 刷新会话投影；失败一律抛带可读文案的 Error。 */
  const runCommand = async (commandLine: string): Promise<void> => {
    const ensured = await ensureDaemon();
    // ensureDaemon 失败只 publish 状态不抛错（其返回值是给 UI 的状态快照）。
    // 命令路径必须在这里把失败转为异常：否则继续 sendCommand 会撞上
    // "端点文件不存在"，让 binary-missing / 启动超时等真实根因被第二个错误掩盖。
    if (ensured.state !== "running") {
      throw new Error(ensured.error ?? "mirror-serve daemon 未运行");
    }
    await sendCommandOrFail(commandLine);
    await refreshFromDaemon();
  };

  function closeStreamSocket(): Promise<void> {
    streamSocket?.destroy();
    streamSocket = null;
    streamAssembler.reset();
    return Promise.resolve();
  }

  /**
   * 登录成功后停掉自己 spawn 的 daemon：daemon 启动时读取小米账号/证书材料，
   * 登录前 spawn 的实例持有的是旧（空）身份。投屏中的会话不打断——置
   * pendingDaemonRestart，由 stopMirror 在会话关闭后补做重启。
   */
  const restartOwnDaemonAfterLogin = async (): Promise<void> => {
    if (!ownsDaemon || !daemon) return;
    if (status.streaming) {
      pendingDaemonRestart = true;
      return;
    }
    pendingDaemonRestart = false;
    try {
      await ports.sendCommand(hostCommand("shutdown"));
    } catch {
      // daemon 可能已死：进程清理在下面兜底。
    }
    daemon?.kill();
    daemon = null;
    ownsDaemon = false;
    await closeStreamSocket();
    publish({ state: "stopped", streaming: false });
  };

  // 登录流程轴是独立状态机（spawn/解析/事件），daemon 轴只在成功后重启自己的实例。
  const loginController = createPhoneConnectLoginController({
    resolveBinaryPath: options.resolveBinaryPath,
    ports: { runMclCommand: ports.runMclCommand, spawnLogin: ports.spawnLogin },
    onLoginSuccess: () => {
      void restartOwnDaemonAfterLogin();
    },
  });

  const openStreamSocket = async (): Promise<void> => {
    const port = await ports.readStreamPort();
    if (port === null) {
      throw new Error("stream 端点不存在（daemon 未就绪）");
    }
    const socket = await ports.openStreamSocket(port);
    const assembler = new AuStreamAssembler();
    streamAssembler = assembler;
    socket.on("data", (chunk) => {
      assembler.push(chunk, (frame: AuStreamFrame) => {
        if (frame.kind === AU_KIND_META) {
          // meta 变化（分辨率/编码）经状态事件下发给前端，前端据此 reconfigure 解码器。
          try {
            const meta = JSON.parse(
              new TextDecoder().decode(frame.payload),
            ) as PhoneConnectStreamInfo;
            void refreshFromDaemon();
            logger.info("stream meta 更新", { ...meta });
          } catch {
            // meta 损坏不致命：下次 meta 或 status 查询会覆盖。
          }
          return;
        }
        if (frame.kind === AU_KIND_VIDEO) {
          // tuple payload：Uint8Array 必须是数组元素才走零拷贝序列化（见契约注释）。
          onVideo.fire([frame.seq, (frame.flags & 0b1) !== 0, frame.payload]);
        }
      });
    });
    socket.on("close", () => {
      if (streamSocket === socket) {
        streamSocket = null;
      }
    });
    socket.on("error", (cause) => {
      logger.warn("stream watcher 连接错误", { message: cause.message });
    });
    streamSocket = socket;
  };

  /**
   * 订阅意愿驱动的 socket 建立：幂等、防并发，失败不抛——面板先开、daemon 后起
   * 是连接优先面板的标准时序，此时 stream 端点还不存在；订阅计数保留，
   * daemon 就绪后的每次状态刷新（refreshFromDaemon）都会重试补连。
   */
  const tryOpenStreamSocket = (): Promise<void> => {
    if (streamRefCount === 0 || streamSocket !== null || openingStream) {
      return Promise.resolve();
    }
    openingStream = true;
    return openStreamSocket()
      .catch((cause: unknown) => {
        logger.warn("stream watcher 暂不可连（待 daemon 就绪后补连）", {
          message: cause instanceof Error ? cause.message : String(cause),
        });
      })
      .finally(() => {
        openingStream = false;
      });
  };

  const service: IPhoneConnectService = {
    getStatus: () => Promise.resolve(status),
    ensureDaemon,
    async listDevices() {
      const ensured = await ensureDaemon();
      // 同 runCommand：daemon 未就绪时抛真实根因，不让 sendCommand 的
      // "端点文件不存在"掩盖 binary-missing / 启动超时。
      if (ensured.state !== "running") {
        throw new Error(ensured.error ?? "mirror-serve daemon 未运行");
      }
      const reply = await ports.sendCommand(hostCommand("devices"), COMMAND_TIMEOUT_MS);
      if (reply.ok !== true) {
        const detail = typeof reply.error === "string" ? reply.error : "daemon 拒绝了命令";
        fail(replyErrorCode(reply), detail);
        throw new Error(detail);
      }
      // sameAccount 比对 + 同账号优先排序（稳定：同组内保持发现顺序）。
      return sortDevicesBySameAccount(
        decodeDevicesReply(reply).map((device) => toContractDevice(device, cachedUidHash)),
      );
    },
    async startMirror(target: string) {
      // target 透传给 daemon：did:/name: 由 daemon 在发现快照里解析，ip:port 直连。
      await runCommand(hostCommand("mirror-start", { peer: target }));
      // 会话协商需要几百毫秒到数秒；立即刷新一次，后续 meta 事件继续推进 streaming。
      return status;
    },
    async stopMirror() {
      await runCommand(hostCommand("mirror-stop"));
      // 会话已关：补做登录成功时被投屏保护推迟的 daemon 重启（旧身份不可复用）。
      if (pendingDaemonRestart) {
        pendingDaemonRestart = false;
        await restartOwnDaemonAfterLogin();
      }
      return status;
    },
    async stopDaemon() {
      if (status.state === "running" && !ownsDaemon) {
        const detail = "daemon 由外部启动，请由启动方管理其生命周期";
        fail("command-failed", detail);
        throw new Error(detail);
      }
      if (status.state === "running") {
        try {
          await ports.sendCommand(hostCommand("shutdown"));
        } catch {
          // shutdown 可能因 daemon 已死而失败：进程清理在下面兜底。
        }
      }
      daemon?.kill();
      daemon = null;
      ownsDaemon = false;
      await closeStreamSocket();
      return publish({ state: "stopped", streaming: false });
    },
    async input(action: PhoneConnectInputAction) {
      // 注入是高频操作（每次 tap/swipe 一条命令）：不 ensureDaemon（投屏中
      // daemon 必然在跑；未起时 sendCommand 自报「daemon 未运行」），也不
      // 刷新 status——注入不改变会话/流事实，而每次刷新 publish 都会推动
      // UI 解码器 reconfigure（丢 delta 帧直到下一个 IDR），表现为每点一下
      // 画面冻结/跳变。失败同样不改写状态投影：单次注入被拒不是会话事实
      // （改了 status 会把徽章翻成「异常」，而投屏视图里看不到原因），只抛给
      // 调用方记日志；进程/会话真的没了由 daemon 退出回调与 Stopped 事件归零流投影。
      let reply: ControlReply;
      try {
        reply = await ports.sendCommand(
          encodeInputCommand(action, PHONE_CONNECT_HOST_CLIENT),
          COMMAND_TIMEOUT_MS,
        );
      } catch (cause: unknown) {
        throw new Error(cause instanceof Error ? cause.message : String(cause));
      }
      if (reply.ok !== true) {
        throw new Error(typeof reply.error === "string" ? reply.error : "daemon 拒绝了命令");
      }
    },
    getAccount: async () => {
      const account = await loginController.getAccount();
      // 缓存本地账号哈希：listDevices 的 sameAccount 比对要用（面板打开时查询）。
      cachedUidHash = account.uidHash;
      return account;
    },
    startLogin: () => loginController.startLogin(),
    cancelLogin: () => loginController.cancelLogin(),
    async openStream() {
      streamRefCount += 1;
      // 失败不抛也不回滚计数：订阅意愿已表达，daemon 就绪后由状态刷新补连
      // （原先失败即抛会让「面板先开、daemon 后起」的时序永久黑屏且无提示）。
      await tryOpenStreamSocket();
    },
    async closeStream() {
      streamRefCount = Math.max(0, streamRefCount - 1);
      if (streamRefCount === 0) {
        await closeStreamSocket();
      }
    },
    onVideo: onVideo.event,
    onDidChangeStatus: onDidChangeStatus.event,
    onDidChangeLogin: loginController.onDidChangeLogin,
  };

  return {
    service,
    async dispose() {
      await closeStreamSocket();
      onVideo.dispose();
      onDidChangeStatus.dispose();
      loginController.dispose();
      if (ownsDaemon && daemon) {
        try {
          await ports.sendCommand(hostCommand("shutdown"));
        } catch {
          daemon.kill();
        }
        daemon = null;
        ownsDaemon = false;
      }
    },
  };
}
