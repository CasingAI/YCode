/* eslint-disable max-lines -- 窗口级 daemon 进程轴、状态投影发布与 Web 压缩协调共用一份可变状态，拆文件会引入双写。 */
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
  type PhoneConnectStatus,
  type PhoneConnectStreamEvent,
  type PhoneConnectVideoChunk,
} from "@zcode/services";
import {
  createServiceLogger,
  type ControlReply,
  type MirrorServeDaemon,
} from "@zcode/services/node";
import { createPhoneConnectLoginController } from "./phoneConnectLogin.js";
import {
  createNodeDaemonPorts,
  type PhoneConnectDaemonPorts,
  type PhoneConnectStreamSocket,
} from "./phoneConnectPorts.js";
import { projectStatusBase, projectStreamMetaStatus } from "./phoneConnectProjection.js";
import {
  createPhoneConnectStream,
  type PhoneConnectStreamController,
} from "./phoneConnectStream.js";
import {
  createPhoneConnectServiceMethods,
  hostCommand,
  replyErrorCode,
} from "./phoneConnectServiceMethods.js";
import { refreshPhoneConnectStatus } from "./phoneConnectStatusRefresh.js";
import { pingPhoneConnectDaemon, waitForPhoneConnectDaemon } from "./phoneConnectDaemonProbe.js";
import {
  createPhoneConnectLiveness,
  DEFAULT_DAEMON_WATCH_INTERVAL_MS,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
} from "./phoneConnectLiveness.js";
import { runWithSpawnLock } from "./phoneConnectSpawnLock.js";
import { disposePhoneConnectRuntime } from "./phoneConnectDispose.js";
import {
  createPhoneConnectWebVideo,
  type PhoneConnectWebVideo,
} from "./phoneConnectWebVideo.js";
import type { PhoneConnectVideoService } from "./phoneConnectVideoSession.js";

export { createNodeDaemonPorts, type PhoneConnectDaemonPorts, type PhoneConnectStreamSocket };

const logger = createServiceLogger("phone-connect");

/** control 命令超时（daemon 侧同款上限）。 */
const COMMAND_TIMEOUT_MS = 15_000;
/** watcher 意外断开后的重连退避：初始值与上限。 */
const DEFAULT_STREAM_RECONNECT_INITIAL_MS = 500;
const DEFAULT_STREAM_RECONNECT_MAX_MS = 5_000;

export interface PhoneConnectRuntimeOptions {
  /** 解析到的 `mcl` 二进制路径（main 经 ZCODE_PHONE_CONNECT_BINARY 下发）；undefined 表示未内置。 */
  resolveBinaryPath: () => string | undefined;
  /** daemonClient 端口；默认 Node 实现，测试注入替身。 */
  ports?: PhoneConnectDaemonPorts;
  /** 租约心跳间隔；默认 10s，测试可注入更短值。 */
  heartbeatIntervalMs?: number;
  /** 外部 daemon 守望间隔；默认 3s，测试可注入更短值。 */
  daemonWatchIntervalMs?: number;
  /** watcher 断线重连初始退避；默认 500ms，测试可注入更短值。 */
  streamReconnectInitialMs?: number;
  /** watcher 断线重连退避上限；默认 5s。 */
  streamReconnectMaxMs?: number;
}

export interface PhoneConnectRuntime {
  service: IPhoneConnectService;
  /** 远端视频会话消费的 Web 压缩视频源（Host 分发，WFD 原始流不经过它）。 */
  webVideo: PhoneConnectVideoService;
  /** 窗口销毁：断流、停自己 spawn 的 daemon；复用的外部实例不动。 */
  dispose(): Promise<void>;
}

export function createPhoneConnectRuntime(
  options: PhoneConnectRuntimeOptions,
): PhoneConnectRuntime {
  const ports = options.ports ?? createNodeDaemonPorts();
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const daemonWatchIntervalMs = options.daemonWatchIntervalMs ?? DEFAULT_DAEMON_WATCH_INTERVAL_MS;
  const streamReconnectInitialMs =
    options.streamReconnectInitialMs ?? DEFAULT_STREAM_RECONNECT_INITIAL_MS;
  const streamReconnectMaxMs = options.streamReconnectMaxMs ?? DEFAULT_STREAM_RECONNECT_MAX_MS;
  // daemon 进程轴是本实例唯一的可变状态；会话事实每次从 daemon status 重新投影。
  let daemon: MirrorServeDaemon | null = null;
  let ownsDaemon = false;
  let exitListener: ((code: number | null) => void) | undefined;
  let ensureInFlight: Promise<PhoneConnectStatus> | null = null;
  let status: PhoneConnectStatus = { state: "stopped", streaming: false };
  let disposed = false;
  // daemon 是否可达（自己 spawn 或复用的外部实例）：心跳/重连的启用条件。
  let daemonRunning = false;
  // 当前已发布投影里的控制权归属（undefined 与 null 都归一成 null 比较）：
  // 心跳用它发现归属变化（AI 拿/放控制权），变化才触发刷新发布。
  let lastPublishedControlOwner: string | null = null;
  // 状态刷新 epoch：命令/停止/daemon 退出/meta 同步都会推进，旧 status 回复不得覆盖。
  let stateEpoch = 0;
  let refreshIssued = 0;
  let refreshApplied = 0;
  // 本地账号哈希（getAccount 时缓存）：listDevices 用它把设备的广播哈希
  // 比对成 sameAccount。未查询过账号时为 undefined（全部 unknown）。
  let cachedUidHash: string | undefined;
  // 登录成功时 daemon 在投屏，无法立即重启：置位，stopMirror 完成后补做。
  let pendingDaemonRestart = false;
  // 已上报过的会话异常结束事件序号（daemon status 的 state_seq）：同一条
  // Stopped 只报一次错，重开面板/状态刷新不重复翻旧账。
  let lastHandledStopSeq: number | null = null;
  // stream watcher：由独立控制器管理订阅计数、重连、meta 闸门与 socket 生命周期。
  let stream!: PhoneConnectStreamController;
  const onDidChangeStatus = new Emitter<PhoneConnectStatus>();
  const onVideo = new Emitter<PhoneConnectVideoChunk>();
  // daemon watcher 的 kind=4 事件帧：AI 指针与注入动作的实时透传，Host 不缓存。
  const onPointerEvent = new Emitter<PhoneConnectStreamEvent>();
  // 发布重入防护：Web 压缩状态变化（编码器回传/目标修改）可能在状态事件
  // 分发期间请求重新发布，必须合并到下一轮而不是递归覆盖当前快照。
  let publishing = false;
  let republishRequested = false;
  let webVideo!: PhoneConnectWebVideo;

  const bumpStateEpoch = (): void => {
    stateEpoch += 1;
  };

  const publishNow = (next: PhoneConnectStatus): PhoneConnectStatus => {
    let current = next;
    publishing = true;
    try {
      do {
        republishRequested = false;
        status = current;
        // 先按新状态同步 WFD 原始流来源（可能触发编码器启停），再一次性
        // 合成 Web 压缩状态，避免把旧源的 effective/actual 发出去。
        webVideo.syncSource();
        republishRequested = false;
        current = { ...current, streamConfig: webVideo.getConfigStatus() };
        status = current;
        // 记录已发布归属：心跳据此判断「归属变化」，只有变化才触发刷新发布。
        lastPublishedControlOwner = current.controlOwner ?? null;
        onDidChangeStatus.fire(current);
      } while (republishRequested);
    } finally {
      publishing = false;
    }
    return status;
  };

  const publish = (next: PhoneConnectStatus): PhoneConnectStatus => publishNow(next);

  const republishStatus = (): void => {
    if (disposed) return;
    if (publishing) {
      republishRequested = true;
      return;
    }
    publishNow(status);
  };

  webVideo = createPhoneConnectWebVideo({
    getSource: () => {
      const current = status;
      return current.streaming && current.stream ? current.stream : null;
    },
    onStatusChange: republishStatus,
  });
  // 初始快照也带 Host 合成的 Web 压缩状态，保证 getStatus 契约完整（未运行时 effective=true）。
  status = { ...status, streamConfig: webVideo.getConfigStatus() };

  // 存活感知（心跳 + 外部守望）定时器：细节在 phoneConnectLiveness，
  // 这里只接线——心跳发现归属变化、守望发现外部 daemon 都走同一条
  // refreshFromDaemon（epoch 防串台）发布完整投影。
  const liveness = createPhoneConnectLiveness({
    ports,
    commandTimeoutMs: COMMAND_TIMEOUT_MS,
    heartbeatIntervalMs,
    daemonWatchIntervalMs,
    isDisposed: () => disposed,
    isDaemonReachable: () => daemonRunning,
    getPublishedControlOwner: () => lastPublishedControlOwner,
    onControlOwnerChanged: () => {
      void refreshFromDaemon();
    },
    mayWatchTick: () => !disposed && !daemonRunning && ensureInFlight === null,
    watchStillValid: () => !disposed && !daemonRunning,
    onExternalDaemonDiscovered: () => {
      void refreshFromDaemon();
    },
  });

  function setDaemonRunning(available: boolean): void {
    daemonRunning = available;
    if (available) {
      liveness.startHeartbeat();
    } else {
      liveness.stopHeartbeat();
      stream?.clearReconnect();
    }
  }

  const fail = (code: PhoneConnectErrorCode, error: string): PhoneConnectStatus => {
    bumpStateEpoch();
    // daemon 不可达/已退出时会话事实随之归零：保留 streaming=true 会让面板把
    // 冻结画面当活流渲染（错误卡片只出现在非投屏视图，用户看不到任何提示）。
    if (code === "daemon-failed") {
      setDaemonRunning(false);
      void stream?.closeSocket();
      return publish({ state: "error", streaming: false, errorCode: code, error });
    }
    return publish({ ...projectStatusBase(status), state: "error", errorCode: code, error });
  };

  /** 用 daemon `status` 回复刷新会话事实；daemon 不可达时保留原投影（进程轴由调用方负责）。 */
  const refreshFromDaemon = (): Promise<PhoneConnectStatus> =>
    refreshPhoneConnectStatus({
      ports,
      isDisposed: () => disposed,
      getEpoch: () => stateEpoch,
      nextRequestSeq: () => ++refreshIssued,
      shouldDiscard: (requestSeq) => requestSeq < refreshApplied,
      markApplied: (requestSeq) => {
        refreshApplied = requestSeq;
      },
      isDaemonRunning: () => daemonRunning,
      setDaemonRunning,
      retryStream: () => stream.retry(),
      getStatus: () => status,
      getLastStopSeq: () => lastHandledStopSeq,
      setLastStopSeq: (seq) => {
        lastHandledStopSeq = seq;
      },
      publish,
    });

  // 会话事实（stream meta）与 watcher 控制器：meta 同步投影并推进 epoch，
  // 再异步 refresh 校准 controlOwner/locked 等字段。
  stream = createPhoneConnectStream({
    ports,
    isDaemonRunning: () => daemonRunning,
    isDisposed: () => disposed,
    onMeta(meta, flushQueued) {
      bumpStateEpoch();
      if (meta === null) {
        // 保留 controlOwner/locked/streamConfig：短暂无 meta 不代表会话字段清零。
        publish({ ...projectStatusBase({ ...status, streaming: false }), state: "running" });
        void refreshFromDaemon();
        return;
      }
      const previous = status.stream;
      const streamInfo =
        previous !== undefined &&
        previous.codec === meta.codec &&
        previous.width === meta.width &&
        previous.height === meta.height
          ? previous
          : meta;
      publish(projectStreamMetaStatus(status, streamInfo));
      flushQueued();
      logger.info("stream meta 更新", { ...meta });
      void refreshFromDaemon();
    },
    onVideo: (chunk) => {
      // WFD 原始 AU 直通本地 PC 预览与渲染进程 Web 编码器订阅；Web 压缩实测
      // 由 submitWebVideoChunk 统计，原始帧不再触发 daemon 状态刷新。
      onVideo.fire(chunk);
    },
    onStreamEvent: (event) => {
      // AI 指针/注入动作事件只透传渲染进程（预览覆盖层），不触发状态刷新。
      onPointerEvent.fire(event);
    },
    reconnectInitialMs: streamReconnectInitialMs,
    reconnectMaxMs: streamReconnectMaxMs,
  });

  // 外部 daemon 守望的语义（何时看、看到后怎么复用）由 phoneConnectLiveness
  // 的常驻定时器执行：可达即走 refreshFromDaemon——它会把 daemonRunning 置真、
  // 按订阅计数补连 stream watcher 并发布完整投影（含 controlOwner），与
  // ensureDaemon 复用外部实例是同一条规则，只是触发从「打开面板」扩展为「常驻守望」。

  const spawnDaemon = (): Promise<PhoneConnectStatus> =>
    runWithSpawnLock(async () => {
      if (disposed) return status;
      // 等锁期间其他窗口可能已经起好 daemon：锁内二次 ping，复用而不是再 spawn 一个。
      if (await pingPhoneConnectDaemon(ports)) {
        if (disposed) return status;
        logger.info("复用已运行的 mirror-serve daemon（spawn 串行锁内探测）");
        setDaemonRunning(true);
        bumpStateEpoch();
        return publish({ ...projectStatusBase(status), state: "running" });
      }
      if (disposed) return status;
      const binaryPath = options.resolveBinaryPath();
      if (!binaryPath) {
        return fail("binary-missing", "未找到 mcl 二进制（ZCODE_PHONE_CONNECT_BINARY）");
      }
      bumpStateEpoch();
      // 陈旧端点文件会让新 daemon bind 失败或客户端连到死端口：spawn 前清一次。
      await ports.removeStaleEndpoints();
      if (disposed) return status;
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
          fail("daemon-failed", `mirror-serve daemon 意外退出（code=${code ?? "unknown"}）`);
        }
      };
      handle.onExit(exitListener);
      logger.info("mirror-serve daemon 已 spawn", { pid: handle.pid });
      const ready = await waitForPhoneConnectDaemon(ports, () => disposed);
      if (disposed) return status;
      if (ready) {
        setDaemonRunning(true);
        bumpStateEpoch();
        return publish({ ...projectStatusBase(status), state: "running" });
      }
      return fail("daemon-failed", "mirror-serve daemon 启动超时（端点未就绪）");
    });

  const ensureDaemon = async (): Promise<PhoneConnectStatus> => {
    // 幂等：并发调用共用同一次握手，不产生两个 daemon。
    if (ensureInFlight) return ensureInFlight;
    ensureInFlight = (async () => {
      if (disposed) return status;
      if (status.state === "running" && (await pingPhoneConnectDaemon(ports))) {
        if (disposed) return status;
        // 已就绪且事实未变：不重复 publish（设备列表轮询每 2 秒会走到这里，
        // 无谓广播只会让 UI 反复重渲染）。
        setDaemonRunning(true);
        return status;
      }
      if (disposed) return status;
      if (await pingPhoneConnectDaemon(ports)) {
        if (disposed) return status;
        // 复用现有实例（含用户手工启动的 daemon）：不接管，只标记 running。
        logger.info("复用已运行的 mirror-serve daemon");
        setDaemonRunning(true);
        bumpStateEpoch();
        return publish({ ...projectStatusBase(status), state: "running" });
      }
      if (disposed) return status;
      await stream.closeSocket();
      if (disposed) return status;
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
    // 命令会改变 daemon 状态：先推进 epoch，让此前的 status 刷新回复失效。
    bumpStateEpoch();
    await sendCommandOrFail(commandLine);
    await refreshFromDaemon();
  };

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
    bumpStateEpoch();
    setDaemonRunning(false);
    try {
      await ports.sendCommand(hostCommand("shutdown"));
    } catch {
      // daemon 可能已死：进程清理在下面兜底。
    }
    daemon?.kill();
    daemon = null;
    ownsDaemon = false;
    await stream.closeSocket();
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

  const methods = createPhoneConnectServiceMethods({
    ports,
    getStatus: () => status,
    ensureDaemon,
    runCommand,
    refreshFromDaemon,
    fail,
    bumpStateEpoch,
    isDisposed: () => disposed,
    getCachedUidHash: () => cachedUidHash,
    stream,
    webVideo,
  });

  const service: IPhoneConnectService = {
    ...methods,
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
      if (disposed) return status;
      bumpStateEpoch();
      setDaemonRunning(false);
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
      await stream.closeSocket();
      return publish({ state: "stopped", streaming: false });
    },
    getAccount: async () => {
      const account = await loginController.getAccount();
      // 缓存本地账号哈希：listDevices 的 sameAccount 比对要用（面板打开时查询）。
      cachedUidHash = account.uidHash;
      return account;
    },
    startLogin: () => loginController.startLogin(),
    cancelLogin: () => loginController.cancelLogin(),
    onVideo: onVideo.event,
    onPointerEvent: onPointerEvent.event,
    onDidChangeStatus: onDidChangeStatus.event,
    onWebEncoderControl: webVideo.onWebEncoderControl,
    getWebEncoderControl: async () => webVideo.getControl(),
    submitWebVideoMeta: async (meta) => {
      webVideo.submitWebVideoMeta(meta);
    },
    submitWebVideoChunk: async (chunk) => {
      webVideo.submitWebVideoChunk(chunk);
    },
    reportWebEncoderError: async (error) => {
      webVideo.reportWebEncoderError(error);
    },
    onDidChangeLogin: loginController.onDidChangeLogin,
  };

  return {
    service,
    webVideo,
    async dispose() {
      if (disposed) return;
      disposed = true;
      // 心跳与守望定时器一并停掉；daemon 进程轴仍交 disposePhoneConnectRuntime 处置。
      liveness.dispose();
      bumpStateEpoch();
      const daemonReachable = daemonRunning;
      await disposePhoneConnectRuntime({
        ports,
        ownsDaemon,
        daemon,
        daemonReachable,
        previousStream: status.stream,
        setDaemonRunning,
        closeStream: () => stream.closeSocket(),
        disposeListeners: () => {
          webVideo.dispose();
          onVideo.dispose();
          onPointerEvent.dispose();
          onDidChangeStatus.dispose();
          loginController.dispose();
        },
        clearDaemon: () => {
          daemon = null;
          ownsDaemon = false;
        },
      });
    },
  };
}
