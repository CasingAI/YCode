/* eslint-disable max-lines -- 远控状态机、隧道与附件生命周期集中在一个 owner，拆文件会引入双写。 */
/**
 * 手机远控 runtime —— 桌面 Host 进程内的局域网前端。
 *
 * 唯一状态所有者：由 Host 持有，窗口级生命周期。start() 起一个局域网 HTTP + WebSocket
 * 服务，把 Host 的**同一份** activeServices 用 SocketProtocol 暴露给手机浏览器，
 * 因此手机看到与桌面同一个工作区、同一个会话。
 *
 * 与 zcode --web / packages/zcode-server-cli 的区别：那两个进程各自 createLocalServices，
 * 手机连上去是"另一个工作区"；这里复用窗口 Host 现有服务与 agent。
 *
 * 端口与 token 都是**固定**的（落盘在 mobileRemoteControlStateStore）：
 * - 手机端链接可以长期收藏，App 重启后自动恢复监听，地址不变；
 * - token 轮换只有 resetToken() 一条路径，原端口被别的程序占用时才换端口。
 */
import { stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { Emitter, type DataChannelTransport, type IChannelServer } from "@zcode/rpc";
import { createLanHttpServer, type LanHttpConfigureApp, type LanHttpServer } from "@zcode/server";
import {
  DEFAULT_PUBLIC_TUNNEL_PROVIDER,
  IMobileRemoteControlService,
  isExpectedLocaltunnelUrl,
  normalizeNamedPublicUrl,
  validatePublicTunnelParams,
  validateRemoteControlConfigPatch,
  type MobileRemoteControlErrorCode,
  type MobileRemoteControlPersistedState,
  type MobileRemoteControlStartParams,
  type MobileRemoteControlStatus,
  type PublicTunnelCreateParams,
  type PublicTunnelProviderId,
  type PublicTunnelStatus,
  type ServiceCollection,
} from "@zcode/services";
import type { MobileRemoteControlConfigPatch } from "@zcode/services";
import {
  buildLanAccessView,
  createAccessToken,
  createFileMobileRemoteControlStateStore,
  listLanAddressesPrioritized,
  pickFreePort,
  type MobileRemoteControlStateStore,
} from "@zcode/services/node";
import type { ServerRemoteWorkspaceInfo } from "@zcode/shared";
import {
  createPublicUrlController,
  type NamedPublicUrlVerifier,
  type PublicTunnelStarter,
} from "./mobileRemoteControlPublicUrl.js";
import {
  createMobileAttachmentRegistry,
  readMobileClientBuildFromUrl,
} from "./mobileRemoteControlAttachment.js";
import {
  createMobileRemoteWebRtcController,
  type MobileRemoteWebRtcVideoAttachment,
} from "./mobileRemoteControlWebRtc.js";
import {
  createWeriftPeerFactory,
  type WebRtcPeerFactory,
} from "./mobileRemoteControlWebRtcPeer.js";
import { resolvePublicSubdomain } from "./mobileRemoteControlPublicSubdomain.js";
import { registerHostFileDownloadRoutes } from "./mobileRemoteFileDownload.js";
import { registerPhoneConnectVideoRoutes } from "./phoneConnectVideoHttp.js";
import { attachPhoneConnectVideoChannel } from "./phoneConnectVideoChannel.js";
import type { PhoneConnectVideoService } from "./phoneConnectVideoSession.js";
import type { LocaltunnelClientFactory } from "./publicTunnelLocaltunnel.js";

export interface MobileRemoteControlLogger {
  info(message: string, details?: Record<string, unknown>): void;
  warn(message: string, details?: Record<string, unknown>): void;
  error(message: string, details?: Record<string, unknown>): void;
}

export interface MobileRemoteControlRuntimeOptions {
  /** 当前活跃服务集合；Host 尚未初始化完成时返回 null。 */
  getServices: () => ServiceCollection | null;
  /** web 产物根目录（ZCODE_MOBILE_WEB_ROOT）；未解析到时返回 undefined。 */
  resolveWebRoot: () => string | undefined;
  /**
   * 把活跃服务暴露到这条手机连接上，返回释放函数。
   *
   * 由 Host 提供：复用与 renderer attachment 同一套 overrides 构造，并排除远控通道本身
   * 与跨 Environment 的 provisioning target。
   */
  exposeServices: (server: IChannelServer, services: ServiceCollection) => () => void;
  logger: MobileRemoteControlLogger;
  /** 与 renderer attachment 同一条 RPC 日志通道。 */
  logRpc: (message: string) => void;
  /** 固定端口 / token 的落盘位置；默认写数据目录，单测注入内存实现。 */
  stateStore?: MobileRemoteControlStateStore;
  /**
   * 内置 cloudflared 二进制路径；解析不到返回 undefined。
   *
   * 由 main 进程解析后经环境变量下发（对齐 ZCODE_LARK_CLI_BINARY 的做法）：
   * Host 是 utilityProcess，不该直接依赖 main 的打包期资源解析。
   */
  resolveTunnelBinaryPath: () => string | undefined;
  /**
   * localtunnel 客户端工厂；单测注入假客户端，避免真联网。
   *
   * 生产路径不传，走 npm 包。
   */
  createLocaltunnelClient?: LocaltunnelClientFactory;
  /**
   * 公网隧道启动器；单测注入假实现，用来撑开 closeListener 等待隧道关闭的窗口。
   *
   * 生产路径不传，按 Provider 分派到内置 launcher。
   */
  startPublicTunnel?: PublicTunnelStarter;
  /**
   * named 公网地址可达性校验；单测注入假实现，避免真联网。
   *
   * 生产路径不传，走默认的公网探测。
   */
  verifyNamedPublicUrl?: NamedPublicUrlVerifier;
  /**
   * WebRTC peer 工厂；单测注入假实现，避免真实 UDP/ICE。
   *
   * 生产路径不传，按需加载 werift。
   */
  webRtcPeerFactory?: WebRtcPeerFactory;
  /**
   * 浏览器画面预览的独立 HTTP 拉流路由；由 Host 注入（预览核心在远控 runtime 之外）。
   *
   * 返回的 closeAll 挂到当前 listener，监听重建/远控停止时与手机拉流一起整体作废。
   */
  registerBrowserPreviewRoutes?: (
    app: Parameters<LanHttpConfigureApp>[0],
  ) => () => void;
  /**
   * 浏览器画面预览的 WebRTC 专有通道；由 Host 注入。
   * 隔离规则与手机视频通道一致：故障只关通道，不回收 RPC 或整条连接。
   */
  attachBrowserVideoDataChannel?: (channel: DataChannelTransport) => MobileRemoteWebRtcVideoAttachment | void;
  /**
   * 手机互联 Web 压缩视频源（桌面 Host 分发、桌面渲染进程编码后回传）；
   * 未就绪返回 null。远端 HTTP/WebRTC 视频会话只消费它，不直接消费 WFD 原始流。
   */
  getPhoneWebVideoService?: () => PhoneConnectVideoService | null;
}

export interface MobileRemoteControlRuntime {
  service: IMobileRemoteControlService;
  /**
   * 窗口 Host 初始化完成后调用：上次是开启状态就自动恢复监听。
   *
   * 此刻才调用是因为 exposeServices 依赖 activeServices；失败不抛错，
   * 由状态机落到 error（enabled 保持 true，用户可在弹窗里看到原因并重试）。
   */
  resumeIfEnabled(params?: MobileRemoteControlStartParams): Promise<void>;
  /**
   * 窗口销毁：收回监听与手机连接，但**保留用户意图**。
   *
   * 与 UI 主动"停止"不同，这里不把 enabled 落成 false——否则 App 下次启动就没有东西可恢复。
   * 收回监听后 Host 进程若被复用，service.start() 仍可再次开启。
   */
  suspend(): Promise<void>;
  dispose(): void;
}

/** stopped 态的固定形状：只有用户意图会变。config 快照由 publish 注入。 */
function idleStatus(enabled: boolean): Omit<MobileRemoteControlStatus, "config"> {
  return { state: "stopped", enabled, lanUrls: [], connectedClients: 0 };
}

/** 只有"端口被占用"才值得让位换端口；其它绑定失败（权限、地址不可用）如实报错。 */
function isAddressInUse(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === "EADDRINUSE";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 单个 listener 的接入许可。
 *
 * 每个 listener 拥有独立 nonce 对象，只有被 runtime 提交为当前 owner 时才放行。
 * 用身份比较而不是全局 boolean：旧的 listener 闭包在重启后不可能再次匹配。
 */
interface ListeningAdmission {
  revoked: boolean;
  /** 该 listener 上全部活动 HTTP 视频拉流会话的关闭入口（重建监听时整体作废）。 */
  closeVideoSessions?: () => void;
  /** 该 listener 上全部活动浏览器预览拉流会话的关闭入口（同上）。 */
  closeBrowserPreviewSessions?: () => void;
}

export function createMobileRemoteControlRuntime(
  options: MobileRemoteControlRuntimeOptions,
): MobileRemoteControlRuntime {
  const changed = new Emitter<MobileRemoteControlStatus>();
  const stateStore = options.stateStore ?? createFileMobileRemoteControlStateStore();
  let status: MobileRemoteControlStatus = {
    ...idleStatus(false),
    // 落盘加载前的占位快照；ensurePersistedLoaded 之后所有发布都经 publish 重新注入。
    config: {
      defaultPublicProvider: DEFAULT_PUBLIC_TUNNEL_PROVIDER,
      cloudflareNamedTokenSet: false,
    },
  };
  let lan: LanHttpServer | undefined;
  /**
   * 唯一被允许接入的 listener。
   *
   * 启动阶段只有 server 真正 assigned 之后才设置；closeListener 的同步段立即清空，
   * 因此 stop/resetToken/suspend/dispose 一开始就拒绝新的 fallback/信令。
   */
  let admittedListener: ListeningAdmission | undefined;
  let workspace: ServerRemoteWorkspaceInfo | undefined;
  // 本次监听使用的 token；公网链接要复用它，公网与局域网因此是同一套凭据。
  let currentToken: string | undefined;
  // 记录最近一次 start 的入参：resetToken() 要在同端口重建监听，必须沿用同一个 workspace。
  let startParams: MobileRemoteControlStartParams | undefined;
  // 落盘状态的内存副本，唯一权威来源；写盘失败只影响下次启动能否自动恢复，不影响本次运行。
  let persisted: MobileRemoteControlPersistedState = { enabled: false };
  let persistedLoaded: Promise<void> | undefined;
  // start() 并发去重：弹窗可能被连点，第二次不能起第二个监听。
  let startInFlight: Promise<MobileRemoteControlStatus> | undefined;
  // resetToken() 也必须串行，否则两次轮换可能交叉重建监听并留下不同的 token。
  let resetInFlight: Promise<MobileRemoteControlStatus> | undefined;
  let disposed = false;

  const publish = (next: Omit<MobileRemoteControlStatus, "config">): MobileRemoteControlStatus => {
    // config 快照在发布时统一注入：落盘状态是唯一权威来源，任何一条状态轴变化
    // 都携带最新配置视图，UI 不需要单独的"配置变更"事件。
    status = { ...next, config: configSnapshot() };
    changed.fire(status);
    return status;
  };

  /**
   * 高级配置的只读快照。
   *
   * token 原文不出服务边界：凭据不该在 RPC 与渲染层之间往返，UI 只需要
   * "是否已配置"这一布尔来判断创建入口是否可用。
   */
  const configSnapshot = (): MobileRemoteControlStatus["config"] => ({
    ...(persisted.port === undefined ? {} : { port: persisted.port }),
    ...(persisted.preferredAddress === undefined
      ? {}
      : { preferredAddress: persisted.preferredAddress }),
    defaultPublicProvider: persisted.defaultPublicProvider ?? DEFAULT_PUBLIC_TUNNEL_PROVIDER,
    cloudflareNamedTokenSet: Boolean(persisted.cloudflareNamedToken),
    ...(persisted.cloudflarePublicUrl === undefined
      ? {}
      : { cloudflarePublicUrl: persisted.cloudflarePublicUrl }),
  });

  /**
   * 只更新公网隧道这一段状态。
   *
   * 公网链接是远控状态的**增量视图**，不是独立状态轴：隧道失败绝不能把远控本身
   * 打成 error（局域网链接还得继续能用），所以这里单独一个出口。
   */
  const publishPublic = (next?: PublicTunnelStatus): MobileRemoteControlStatus => {
    const { public: _previous, ...rest } = status;
    return publish(next ? { ...rest, public: next } : rest);
  };

  /**
   * 公网隧道的控制器。
   *
   * 隧道有自己的生命周期（必须与监听同生共死），但它不是远控状态轴的一部分：
   * 隧道失败只会把「公网这一段」置为 error，远控本身照常 running。
   */
  const publicUrl = createPublicUrlController({
    resolveBinaryPath: options.resolveTunnelBinaryPath,
    logger: options.logger,
    onStatus: publishPublic,
    ...(options.createLocaltunnelClient
      ? { createLocaltunnelClient: options.createLocaltunnelClient }
      : {}),
    ...(options.startPublicTunnel ? { startTunnel: options.startPublicTunnel } : {}),
    ...(options.verifyNamedPublicUrl ? { verifyNamedPublicUrl: options.verifyNamedPublicUrl } : {}),
  });

  /**
   * 读一次落盘状态（进程内只读一次）。
   *
   * 读失败/坏文件按"从未开启"处理：远控不能因为一个坏文件挡住 Host 启动。
   */
  const ensurePersistedLoaded = (): Promise<void> => {
    persistedLoaded ??= (async () => {
      try {
        const loaded = await stateStore.read();
        if (loaded) persisted = loaded;
      } catch (error) {
        options.logger.warn("mobile remote control state read failed", {
          message: errorMessage(error),
        });
      }
      // 让 getStatus() 之外的订阅者也能看到落盘的用户意图（renderer 在 Host 启动后才订阅）。
      if (status.state === "stopped" && status.enabled !== persisted.enabled) {
        publish(idleStatus(persisted.enabled));
      }
    })();
    return persistedLoaded;
  };

  const persistState = async (next: MobileRemoteControlPersistedState): Promise<void> => {
    persisted = next;
    try {
      await stateStore.write(next);
    } catch (error) {
      options.logger.warn("mobile remote control state write failed", {
        message: errorMessage(error),
      });
    }
  };

  /**
   * 落盘「公网应处于开启状态」的意图；值没变时跳过写盘。
   *
   * 意图与隧道进程的实时状态分两轴：创建成功=开，显式关闭/停止远控=关；
   * 隧道意外退出不改意图——远控还开着，用户在弹窗里重试即可。
   */
  const persistPublicIntent = async (
    enabled: boolean,
    provider?: PublicTunnelProviderId,
  ): Promise<void> => {
    const next: MobileRemoteControlPersistedState = {
      ...persisted,
      publicEnabled: enabled,
    };
    if (enabled && provider) {
      next.publicProvider = provider;
    } else {
      delete next.publicProvider;
    }
    if (persisted.publicEnabled === next.publicEnabled && persisted.publicProvider === next.publicProvider) {
      return;
    }
    await persistState(next);
  };

  const fail = (code: MobileRemoteControlErrorCode, detail: string): MobileRemoteControlStatus => {
    options.logger.warn("mobile remote control start failed", { code, detail });
    return publish({
      state: "error",
      // 失败不改用户意图：自动恢复失败时 enabled 仍为 true，弹窗里显示原因即可。
      enabled: persisted.enabled,
      lanUrls: [],
      connectedClients: 0,
      errorCode: code,
      error: detail,
    });
  };

  const setConnectedClients = (next: number): void => {
    if (status.state !== "running") return;
    publish({ ...status, connectedClients: Math.max(0, next) });
  };

  /**
   * 手机连接注册表：一条手机 WebSocket = 一个独立的 ChannelServer，
   * 与 renderer attachment 平级（同一份 activeServices，只是 transport 换成 WS）。
   */
  const attachments = createMobileAttachmentRegistry({
    getServices: options.getServices,
    exposeServices: options.exposeServices,
    logRpc: options.logRpc,
    onSizeChanged: setConnectedClients,
    logAttached: (size, clientBuild) => {
      // 构建标记来自客户端握手的 build 查询参数，写入前已按白名单字符集校验；
      // 接入日志据此核实「修复产物是否真的送达手机」。
      options.logger.info(
        `mobile remote control client attached, clients=${size}, clientBuild=${clientBuild ?? "unknown"}`,
      );
    },
  });

  /**
   * WebRTC 直连控制器：只持有 fallback/信令/peer 关联。
   *
   * DataChannel 成帧后仍走 attachment registry 的同一套 exposeServices，
   * 但不计入 connectedClients——它和对应 fallback 是同一条逻辑连接。
   */
  const webRtc = createMobileRemoteWebRtcController({
    createPeer: options.webRtcPeerFactory ?? createWeriftPeerFactory(),
    attachDataChannel: (socket) => attachments.attach(socket, { counted: false }),
    attachVideoDataChannel: (channel) =>
      attachPhoneConnectVideoChannel(channel, {
        getService: () => options.getPhoneWebVideoService?.() ?? null,
        logger: options.logger,
      }),
    attachBrowserVideoDataChannel: options.attachBrowserVideoDataChannel,
    logger: options.logger,
  });

  /** 该 listener 是否是当前已提交的 owner；旧 listener 的闭包永远匹配不到。 */
  const isListenerAdmitted = (listener: ListeningAdmission): boolean =>
    admittedListener === listener && !listener.revoked;

  /** 同步撤销当前 listener 的接入许可；后续 await 只会关闭传输，不会重新放行。 */
  const revokeListenerAdmission = (): void => {
    const listener = admittedListener;
    admittedListener = undefined;
    if (listener) listener.revoked = true;
  };

  const resolveWebRoot = async (): Promise<string | undefined> => {
    const root = options.resolveWebRoot()?.trim();
    if (!root) return undefined;
    // 只认 index.html 存在：让"未构建 web 产物"在开启时就明确失败，而不是让手机打开 404 页面。
    try {
      const indexStat = await stat(join(root, "index.html"));
      return indexStat.isFile() ? root : undefined;
    } catch {
      return undefined;
    }
  };

  /** 只回收监听与手机连接，不动落盘状态；stop() 与 resetToken() 共用。 */
  const closeListener = async (): Promise<void> => {
    // 同步段：先撤销接入许可并摘掉 listener owner，再作废所有 RTC 与 HTTP 视频会话。
    // stop/resetToken/suspend/dispose 一进入这里，新 fallback/信令就只能被 dispose，
    // 不会在 await 隧道/监听关闭期间接入或创建 peer。
    const activeListener = admittedListener;
    revokeListenerAdmission();
    activeListener?.closeVideoSessions?.();
    activeListener?.closeBrowserPreviewSessions?.();
    const nextLan = lan;
    lan = undefined;
    webRtc.closeAll();
    // 隧道必须与监听同生共死：监听没了（远控停了、窗口销毁了），公网入口不能还开着。
    await publicUrl.dispose();
    currentToken = undefined;
    if (nextLan) {
      await nextLan.close().catch((error: unknown) => {
        options.logger.warn("mobile remote control close failed", {
          message: errorMessage(error),
        });
      });
    }
    // 关监听不会断开已建立的连接，必须显式释放每条 attachment，否则手机仍持有会话。
    attachments.disposeAll();
  };

  const doStart = async (
    params?: MobileRemoteControlStartParams,
  ): Promise<MobileRemoteControlStatus> => {
    await ensurePersistedLoaded();
    publish({ state: "starting", enabled: persisted.enabled, lanUrls: [], connectedClients: 0 });
    const services = options.getServices();
    if (!services) {
      return fail("start-failed", "Host services 尚未就绪");
    }
    startParams = params;
    const workspacePath = params?.workspacePath?.trim();
    const workspaceIdentity = params?.workspaceIdentity?.trim();
    workspace = workspacePath
      ? {
          path: workspacePath,
          label: basename(workspacePath) || workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
        }
      : undefined;

    const staticRoot = await resolveWebRoot();
    if (!staticRoot) {
      return fail(
        "web-root-missing",
        "未找到手机端 Web 产物（ZCODE_MOBILE_WEB_ROOT 未指向含 index.html 的目录）",
      );
    }

    // 端口与 token 都沿用落盘值：手机端链接因此跨重启稳定。
    const token = persisted.token ?? createAccessToken();
    currentToken = token;
    // 候选地址排序：设置里的首选网卡地址命中就排首位（用户显式指定优先于探测），
    // 未命中/未配置退回默认路由探测。字符串排序会把虚拟网卡（172.*）顶在真实网卡
    // （192.168.*）之前，二维码里的地址手机永远连不上。
    const addresses = await listLanAddressesPrioritized(
      persisted.preferredAddress ? { preferredAddress: persisted.preferredAddress } : {},
    );
    // 真实绑定端口只有 listening 之后才确定：请求的端口可能被占用后让位，pickFreePort 的结果也可能
    // 被别的进程抢占，所以用 onListening 回调把实际端口捞出来，不能想当然认为等于入参。
    // 此前这里漏了这一步（tryListen 只返回 server，调用方读 started.port 得到 undefined），
    // 链接会拼成 `http://<ip>:undefined/`，落盘也写不进端口，"固定端口"形同虚设。
    const listenOn = (
      port: number,
    ): {
      server: LanHttpServer;
      boundPort: () => number | undefined;
      listener: ListeningAdmission;
    } => {
      let boundPort: number | undefined;
      // 每次创建 listener 都生成独立 nonce；未提交前 onConnection 一律拒绝。
      const listener: ListeningAdmission = { revoked: false };
      const server = createLanHttpServer({
        port,
        // 绑全部网卡：主链接已经按默认路由优先排过序，但 VPN 等场景探测结果未必
        // 是手机可达的那块网卡，多候选仍交给用户在弹窗里选。
        host: "0.0.0.0",
        token,
        staticRoot,
        configureApp: (app) => {
          // 工作区文件下载路由（ticket 表在监听闭包内，重建监听即作废）。
          registerHostFileDownloadRoutes(app, {
            getWorkspaceRoots: () => (workspace?.path ? [workspace.path] : []),
            logger: options.logger,
          });
          // 手机互联独立视频拉流：活动会话表同样属于本次监听，关闭/轮换即全部结束。
          const videoRoutes = registerPhoneConnectVideoRoutes(app, {
            getService: () => options.getPhoneWebVideoService?.() ?? null,
            logger: options.logger,
          });
          listener.closeVideoSessions = () => videoRoutes.closeAll();
          // 浏览器画面预览拉流：同属本次监听的路由表，一并随监听作废。
          const closeBrowserPreviewRoutes = options.registerBrowserPreviewRoutes?.(app);
          if (closeBrowserPreviewRoutes) {
            listener.closeBrowserPreviewSessions = closeBrowserPreviewRoutes;
          }
        },
        serverInfo: {
          // authRequired 必须显式给：createServerInfo 默认读的是 ZCODE_SERVER_TOKEN 环境变量，
          // 在桌面 Host 里那是空的，会让手机误判"无需鉴权"。
          authRequired: true,
          // 页面据此决定是否尝试 DataChannel；失败仍回退同一条 WSS。
          capabilities: { cliProxyQuota: true, webRtcDirect: true },
          // serverId 是配对/去重用的机器标识，与前缀 `zcode-desktop` 一并沿用历史值；
          // name 是手机远控页展示给用户的产品名，跟随品牌。
          serverId: `zcode-desktop-${process.pid}`,
          name: "YCode Desktop",
          workspaces: workspace ? [workspace] : [],
        },
        webSocket: {
          path: "/ws",
          onConnection: (socket, request) => {
            // listener 尚未提交或已撤销：直接断开，不能接入旧/未提交的监听。
            if (!isListenerAdmitted(listener)) {
              socket.dispose();
              return;
            }
            // 无效/重复 rtcId 直接断开；旧客户端没有 rtcId，行为保持不变。
            if (!webRtc.acceptFallbackConnection(socket, request.url)) {
              socket.dispose();
              return;
            }
            attachments.attach(socket, {
              clientBuild: readMobileClientBuildFromUrl(request.url),
            });
          },
        },
        webSockets: [
          {
            path: "/ws/rtc",
            // 信令必须来自与页面同 host 的 Origin（支持 TLS 隧道回源 HTTP）。
            requireSameOrigin: true,
            onConnection: (socket, request) => {
              // 信令也必须绑定当前 listener 的许可，避免关闭/重启窗口内的旧闭包复活。
              if (!isListenerAdmitted(listener)) {
                socket.dispose();
                return;
              }
              webRtc.acceptSignalingConnection(socket, request.url);
            },
          },
        ],
        onListening: (info) => {
          boundPort = info.port;
        },
      });
      return { server, boundPort: () => boundPort, listener };
    };
    const tryListen = async (
      port: number,
    ): Promise<
      | { ok: true; server: LanHttpServer; port: number; listener: ListeningAdmission }
      | { ok: false; error: unknown }
    > => {
      const attempt = listenOn(port);
      try {
        // createLanHttpServer 先回调 onListening 再 resolve ready，所以这里端口已经确定；
        // 兜底退回请求端口，保证任何情况下都不会把 undefined 写进链接和落盘状态。
        await attempt.server.ready;
        return {
          ok: true,
          server: attempt.server,
          port: attempt.boundPort() ?? port,
          listener: attempt.listener,
        };
      } catch (error) {
        attempt.listener.closeVideoSessions?.();
        attempt.listener.closeBrowserPreviewSessions?.();
        await attempt.server.close().catch(() => {});
        return { ok: false, error };
      }
    };

    let started = persisted.port === undefined ? undefined : await tryListen(persisted.port);
    if (started && !started.ok) {
      if (!isAddressInUse(started.error)) {
        return fail("start-failed", errorMessage(started.error));
      }
      // 固定端口被占用（另一个 YCode 窗口、或别的程序）：本次临时让位到空闲端口。
      // 让位结果**不覆盖落盘端口**——手机端链接的稳定性优先，占用者走了下次就回到原端口。
      options.logger.warn("mobile remote control port in use, falling back to a free port", {
        port: persisted.port,
      });
      started = undefined;
    }
    if (!started) {
      const attempt = await tryListen(await pickFreePort());
      if (!attempt.ok) {
        return fail("start-failed", errorMessage(attempt.error));
      }
      started = attempt;
    }
    const nextLan = started.server;
    const startedPort = started.port;

    if (disposed) {
      // 启动过程中窗口被关闭：立刻收回监听，不能留下无人管的端口。
      started.listener.closeVideoSessions?.();
      await nextLan.close().catch(() => {});
      return status;
    }
    lan = nextLan;
    // server 已真正 assigned：这一刻才允许该 listener 接入。
    revokeListenerAdmission();
    admittedListener = started.listener;

    const view = buildLanAccessView({ port: startedPort, token, addresses });
    // 用户意图、固定端口与 token 一起落盘；端口只在首次确定时写入，之后不因临时占用漂移。
    // publicSubdomain 一并保留：它是公网地址本身，不能因为开关一次远控就丢掉。
    await persistState({
      ...persisted,
      enabled: true,
      port: persisted.port ?? startedPort,
      token,
    });
    options.logger.info(
      `mobile remote control started, port=${startedPort}, addresses=${addresses.length}`,
    );
    const runningStatus = publish({
      state: "running",
      enabled: true,
      accessUrl: view.accessUrl,
      lanUrls: view.lanUrls,
      port: startedPort,
      connectedClients: 0,
    });
    // 公网意图恢复：监听起来之后按落盘意图重建公网链接。重启自动恢复、token 轮换
    // 与端口修改的重建共用这一条路径；创建是异步的，结果经 publishPublic 事件下发，
    // 失败只进公网这一段状态，远控本身照常 running（与手动创建同一套语义）。
    restorePublicUrlIfEnabled();
    return runningStatus;
  };

  const startInternal = (
    params?: MobileRemoteControlStartParams,
  ): Promise<MobileRemoteControlStatus> => {
    startInFlight ??= doStart(params).finally(() => {
      startInFlight = undefined;
    });
    return startInFlight;
  };

  const stop = async (): Promise<MobileRemoteControlStatus> => {
    await ensurePersistedLoaded();
    await closeListener();
    workspace = undefined;
    startParams = undefined;
    // 端口与 token 保持不变（手机端链接固定），这里把用户意图落成关闭。
    // 公网意图一并撤销：用户显式停了远控，重启后就不该再自动拉起公网链接。
    await persistState({ ...persisted, enabled: false });
    await persistPublicIntent(false);
    options.logger.info("mobile remote control stopped");
    return publish(idleStatus(false));
  };

  const resetTokenInternal = async (): Promise<MobileRemoteControlStatus> => {
    if (disposed) {
      return fail("start-failed", "窗口 Host 已释放");
    }
    await ensurePersistedLoaded();
    // start() 还在落盘时不能直接复用它的 in-flight promise；否则旧启动会在轮换后
    // 继续把旧 token 发布回来。先等这次启动收尾，再按最新 persisted token 重建。
    const wasRunning = status.state === "running" || status.state === "starting";
    const inFlightStart = status.state === "starting" ? startInFlight : undefined;
    if (inFlightStart) {
      await inFlightStart.catch(() => undefined);
    }
    const token = createAccessToken();
    await persistState({ ...persisted, token });
    options.logger.info("mobile remote control token rotated", { wasRunning });
    if (!wasRunning) {
      // 未运行：新 token 下次开启时才用得上，不必动监听；同时清掉上一次启动错误状态。
      return publish(idleStatus(persisted.enabled));
    }
    // 运行中：token 在建立监听时就绑定了，换 token 必须重建监听。
    // 沿用 startParams，端口优先复用，因此换完 token 地址只有 token 部分变化。
    await closeListener();
    return startInternal(startParams);
  };

  const resetToken = (): Promise<MobileRemoteControlStatus> => {
    resetInFlight ??= resetTokenInternal().finally(() => {
      resetInFlight = undefined;
    });
    return resetInFlight;
  };

  /**
   * 更新高级配置（设置 → 网络 → 远程控制）。
   *
   * 落盘是唯一动作（所有配置立即持久化）；端口是唯一的例外——它在运行中被修改时
   * 必须按同 token 重建监听（监听建立时端口就绑定了），复用 resetToken 的重建路径：
   * 等 in-flight 启动收尾 → closeListener → start(同 workspace)。重建会断开已连接
   * 设备，UI 在保存前已用确认框说明这一点，Host 不再二次确认。
   */
  const updateConfig = async (
    patch: MobileRemoteControlConfigPatch,
  ): Promise<MobileRemoteControlStatus> => {
    if (disposed) {
      throw new Error("窗口 Host 已释放");
    }
    await ensurePersistedLoaded();
    // 参数非法直接抛：设置页在保存前会用契约层的同一套校验拦截，正常路径到不了这里；
    // RPC 直连时也不能让非法值静默落盘。
    const invalid = validateRemoteControlConfigPatch(patch);
    if (invalid) {
      throw new Error(invalid);
    }
    const next: MobileRemoteControlPersistedState = { ...persisted };
    // 空串与 null 都表示"清除该配置"：清首选地址 = 恢复自动探测，清端口 = 回到
    // "首次开启时选定"，清 named 凭据 = 撤销自建隧道。
    if (patch.port !== undefined) {
      if (patch.port === null) {
        delete next.port;
      } else {
        next.port = patch.port;
      }
    }
    if (patch.preferredAddress !== undefined) {
      const address = patch.preferredAddress?.trim();
      if (!address) {
        delete next.preferredAddress;
      } else {
        next.preferredAddress = address;
      }
    }
    if (patch.defaultPublicProvider !== undefined) {
      next.defaultPublicProvider = patch.defaultPublicProvider;
    }
    if (patch.cloudflareNamedToken !== undefined) {
      const token = patch.cloudflareNamedToken?.trim();
      if (!token) {
        delete next.cloudflareNamedToken;
      } else {
        next.cloudflareNamedToken = token;
      }
    }
    if (patch.cloudflarePublicUrl !== undefined) {
      const url = patch.cloudflarePublicUrl?.trim();
      if (!url) {
        delete next.cloudflarePublicUrl;
      } else {
        next.cloudflarePublicUrl = normalizeNamedPublicUrl(url);
      }
    }
    const portChanged =
      next.port !== undefined && persisted.port !== undefined && persisted.port !== next.port;
    // 在 persistState 改写内存副本之前比较，判断 named 凭据是否真的变化。
    const namedCredentialsChanged =
      next.cloudflareNamedToken !== persisted.cloudflareNamedToken ||
      next.cloudflarePublicUrl !== persisted.cloudflarePublicUrl;
    await persistState(next);
    options.logger.info("mobile remote control config updated", {
      portChanged,
      namedTokenSet: Boolean(next.cloudflareNamedToken),
    });

    // named 凭据变更（含清除）后，旧 named 隧道不能继续按旧配置运行，
    // 旧错误也不能继续展示：当前 public 属于 named 就关闭清空。
    // 落盘的公网意图若也属于 named，同样一并撤销——凭据变了需要用户重新创建，
    // 否则下次启动会用新凭据悄悄拉起一条用户没确认过的公网入口。
    if (namedCredentialsChanged && publicUrl.status?.provider === "cloudflare-named") {
      await publicUrl.close();
    }
    if (namedCredentialsChanged && persisted.publicProvider === "cloudflare-named") {
      await persistPublicIntent(false);
    }

    const wasRunning = status.state === "running" || status.state === "starting";
    if (portChanged && wasRunning) {
      // 与 resetToken 同序：先等旧启动收尾（旧启动会把旧端口发布回来），再重建。
      const inFlightStart = status.state === "starting" ? startInFlight : undefined;
      if (inFlightStart) {
        await inFlightStart.catch(() => undefined);
      }
      await closeListener();
      return startInternal(startParams);
    }
    // 非重建路径：重新发布当前状态。publish 会重新注入 config 快照，
    // 订阅者（设置页与弹窗）由此拿到最新配置，不需要单独的配置事件。
    return publish(status);
  };

  const resumeIfEnabled = async (params?: MobileRemoteControlStartParams): Promise<void> => {
    await ensurePersistedLoaded();
    if (disposed || !persisted.enabled) {
      return;
    }
    if (status.state !== "stopped") {
      return;
    }
    options.logger.info("mobile remote control auto-restoring previous enabled state");
    await startInternal(params);
  };

  const suspend = async (): Promise<void> => {
    await closeListener();
    workspace = undefined;
    startParams = undefined;
    // 监听已收回，状态必须跟着回落，否则 Host 进程被复用后新的 renderer 会看到
    // "running 但端口没人听"的假状态；enabled 保持用户意图（true），下次启动自动恢复。
    publish(idleStatus(persisted.enabled));
  };

  /**
   * 创建公网链接。
   *
   * 幂等：已有公网隧道时直接返回当前状态，不换地址、不起第二个隧道进程。
   * 失败只影响公网这一段状态——远控本身继续 running，局域网链接照常可用。
   */
  const createPublicUrl = async (
    params: PublicTunnelCreateParams,
  ): Promise<MobileRemoteControlStatus> => {
    await ensurePersistedLoaded();
    let resolvedParams = params;
    let pendingSubdomain: string | undefined;
    if (params.provider === "localtunnel" && !validatePublicTunnelParams(params)) {
      // 只决定本次候选子域名，先不落盘：创建失败（被占用/超时）不能污染落盘值；
      // 成功并核对地址确实命中候选后再写，见下方。
      pendingSubdomain = resolvePublicSubdomain({
        requested: params.subdomain,
        persisted,
      });
      resolvedParams = { ...params, subdomain: pendingSubdomain };
    }
    if (params.provider === "cloudflare-named") {
      // named 凭据从落盘配置取：设置是唯一输入入口，弹窗创建时不收集参数。
      // 未配置时字段为 undefined，契约层校验直接报「尚未配置…」引导去设置。
      resolvedParams = {
        provider: params.provider,
        token: persisted.cloudflareNamedToken,
        publicUrl: persisted.cloudflarePublicUrl,
      };
    }
    // 现场用读取函数而不是快照：创建可能被排在一次关闭之后才执行，
    // 那时远控可能已经停了，快照里的"运行中"会起出一条指向死端口的隧道。
    await publicUrl.create(resolvedParams, () => ({
      disposed,
      running: status.state === "running" && Boolean(lan),
      port: status.port,
      fixedPort: persisted.port,
      token: currentToken,
    }));
    const activePublic = publicUrl.status;
    if (
      pendingSubdomain &&
      activePublic?.provider === "localtunnel" &&
      activePublic.state === "running" &&
      isExpectedLocaltunnelUrl(activePublic.url ?? "", pendingSubdomain) &&
      persisted.publicSubdomain !== pendingSubdomain
    ) {
      // 子域名是用户收藏链接的一部分：只有隧道真正拿到这个名字后才落盘。
      await persistState({ ...persisted, publicSubdomain: pendingSubdomain });
    }
    if (activePublic?.state === "running") {
      // 创建成功=公网意图落盘（含实际运行的 Provider，并发去重时可能与请求参数不同）：
      // 重启恢复远控时按它自动重建。幂等路径（同 Provider 重复创建）值没变化，跳过写盘。
      await persistPublicIntent(true, activePublic.provider);
    }
    return status;
  };

  /** 关闭公网链接：终止隧道进程，公网地址立即失效，并撤销落盘的公网开启意图。 */
  const closePublicUrl = async (): Promise<MobileRemoteControlStatus> => {
    await publicUrl.close();
    await persistPublicIntent(false);
    return status;
  };

  /**
   * 监听起来之后按落盘意图自动恢复公网链接；没有意图或已在恢复中就不动。
   *
   * 只在隧道进程不存在时发起：意外退出留下的 stopped 状态同样值得按意图重试一次，
   * 但手动创建在途（starting）时不能并发起第二条——publicUrl 控制器会去重，
   * 这里再加一道判断让语义更直白。
   */
  const restorePublicUrlIfEnabled = (): void => {
    if (disposed || !persisted.publicEnabled) return;
    if (publicUrl.status?.state === "running" || publicUrl.status?.state === "starting") return;
    const provider =
      persisted.publicProvider ??
      persisted.defaultPublicProvider ??
      DEFAULT_PUBLIC_TUNNEL_PROVIDER;
    options.logger.info("mobile remote control restoring public link", { provider });
    void createPublicUrl({ provider }).catch((error: unknown) => {
      // createPublicUrl 正常把失败落进公网状态不抛错；这里兜住意外异常，不影响远控。
      options.logger.warn("mobile remote control public link restore failed", {
        message: errorMessage(error),
      });
    });
  };

  const runtime: MobileRemoteControlRuntime = {
    service: {
      async getStatus() {
        await ensurePersistedLoaded();
        return status;
      },
      async start(params?: MobileRemoteControlStartParams) {
        if (disposed) {
          return fail("start-failed", "窗口 Host 已释放");
        }
        await ensurePersistedLoaded();
        if (status.state === "running") {
          return status;
        }
        return startInternal(params);
      },
      async stop() {
        await ensurePersistedLoaded();
        // enabled 也是 stop() 的职责：suspend() 之后监听没了但用户意图还在，
        // 此时点"停止"必须把意图落成关闭，否则下次启动又自动开回来。
        if (status.state === "stopped" && !lan && attachments.size === 0 && !persisted.enabled) {
          return status;
        }
        return stop();
      },
      resetToken,
      createPublicUrl,
      closePublicUrl,
      updateConfig,
      // 事件属性：直接给出 Emitter 的 event，ProxyChannel.fromService 会按 on* 约定注册为事件。
      onDidChangeStatus: changed.event,
    },
    resumeIfEnabled,
    suspend,
    dispose() {
      if (disposed) return;
      disposed = true;
      const settle = () => changed.dispose();
      // 窗口销毁只收回监听，**不写 enabled=false**：用户意图必须留在盘上，
      // 下次启动 resumeIfEnabled() 才会把远控自动恢复成同一个地址。
      void suspend().then(settle, settle);
    },
  };
  return runtime;
}
