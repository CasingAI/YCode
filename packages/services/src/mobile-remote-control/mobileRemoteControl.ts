import type { Event } from "@zcode/rpc";
import { ServiceChannels } from "@zcode/shared";
import { createServiceDescriptor } from "../descriptors.js";
import { findPublicTunnelProvider, validateNamedPublicUrl } from "./publicTunnel.js";
import type {
  PublicTunnelCreateParams,
  PublicTunnelProviderId,
  PublicTunnelStatus,
} from "./publicTunnel.js";

/** 远控服务生命周期状态。`starting` 只在 start() 进行中存在。 */
export type MobileRemoteControlState = "stopped" | "starting" | "running" | "error";

/** 可本地化的失败原因；UI 按 code 取文案，detail 只作兜底展示。 */
export type MobileRemoteControlErrorCode =
  /** ZCODE_MOBILE_WEB_ROOT 指向的目录不存在或缺 index.html：需要先构建 @zcode/web。 */
  | "web-root-missing"
  /** 端口监听等运行时失败。 */
  | "start-failed";

export interface MobileRemoteControlStatus {
  state: MobileRemoteControlState;
  /**
   * 用户意图（落盘）：true 表示用户开启过远控，App 重启后据此自动恢复监听。
   *
   * 它与 `state` 不同轴：自动恢复失败（例如 web 产物缺失、端口被占）时仍为 true，
   * 错误由 errorCode/error 表达。UI 的"已启用"信号取这个字段。
   */
  enabled: boolean;
  /**
   * 手机可直接打开的地址（含 token）。仅 running 时为字符串。
   *
   * token 与端口都是**固定**的：stop() 不会换，只有 resetToken() 换 token、
   * 或原端口被别的程序占用时才会换端口，两者都会重新下发给 UI。
   */
  accessUrl?: string;
  /**
   * 全部候选的完整访问链接（含 token），按连通概率排序；第一项与 `accessUrl` 同地址。
   *
   * 弹窗把第一项之后的每条都完整展示并配独立复制按钮——不能给半截 origin 让用户
   * 自己拼 token。token 在 `accessUrl` 里已经暴露，这里补上不增加新的暴露面。
   */
  lanUrls: string[];
  port?: number;
  /** 已建立的手机 WebSocket 连接数。 */
  connectedClients: number;
  /**
   * 公网临时链接状态（可选）。
   *
   * 它是本状态的**增量视图**而不是独立状态轴：`public.state === "running"`
   * 只能出现在远控 `state === "running"` 时；远控停止/暂停会清空 `public`。
   * 对 stopped 状态直接调用 `createPublicUrl` 只在该增量字段上报 error，
   * 不改变远控 `state`（下次启动前清空），因此 `public` 存在不等价于 running。
   * 隧道进程本身不落盘；落盘的是「公网应处于开启状态」的意图
   * （`MobileRemoteControlPersistedState.publicEnabled`），App 重启后按它自动恢复。
   */
  public?: PublicTunnelStatus;
  /**
   * 高级配置快照（「设置 → 网络 → 远程控制」分组的事实来源）。
   *
   * 它是落盘配置的**只读视图**，随每次状态发布下发，UI 不缓存第二份：
   * named tunnel 的 token 原文不回流（凭据不该在 RPC 与渲染层之间往返），
   * UI 只需要"是否已配置"这一布尔。
   */
  config: MobileRemoteControlConfigSnapshot;
  errorCode?: MobileRemoteControlErrorCode;
  error?: string;
}

/** 高级配置的只读快照；token 原文不出服务边界。 */
export interface MobileRemoteControlConfigSnapshot {
  /** 固定端口（落盘值）；未开启过时为 undefined。 */
  port?: number;
  /** 首选网卡地址（IPv4）；空表示自动探测默认路由。 */
  preferredAddress?: string;
  /** 公网链接的默认隧道服务商。 */
  defaultPublicProvider: PublicTunnelProviderId;
  /** named tunnel 的 connector token 是否已配置（不回传原文）。 */
  cloudflareNamedTokenSet: boolean;
  /** named tunnel 的公网地址（用户在 Cloudflare 面板配置的 Public Hostname）。 */
  cloudflarePublicUrl?: string;
}

/**
 * 高级配置的增量补丁。
 *
 * `null` 表示清除该配置（首选地址清空 = 恢复自动探测；named token 清空 = 撤销凭据）；
 * `undefined` 表示保持不变。校验用 `validateRemoteControlConfigPatch`，UI 与 Host 同一套规则。
 */
export interface MobileRemoteControlConfigPatch {
  port?: number | null;
  preferredAddress?: string | null;
  defaultPublicProvider?: PublicTunnelProviderId;
  cloudflareNamedToken?: string | null;
  cloudflarePublicUrl?: string | null;
}

/** start() 的入参：把桌面当前展示的 workspace 交给远控，让手机落在同一个工作区。 */
export interface MobileRemoteControlStartParams {
  workspacePath?: string;
  workspaceIdentity?: string;
}

/**
 * 落盘的远控配置。端口与 token 固定下来，手机端链接才能长期收藏/复用；
 * 唯一的轮换入口是 resetToken()。
 */
export interface MobileRemoteControlPersistedState {
  /** 用户是否开启过远控；App 重启后按它自动恢复监听。 */
  enabled: boolean;
  /** 固定端口；首次开启时选定，之后只在被别的程序占用时让位。 */
  port?: number;
  /** 固定 token；只有 resetToken() 会换。 */
  token?: string;
  /**
   * 公网链接的开启意图。
   *
   * 状态里的 `public` 是隧道进程的实时视图，不落盘；这里落的是「用户创建过公网链接
   * 且没有显式关闭」这个意图。App 重启自动恢复监听成功后按它重建公网链接，
   * 与局域网恢复构成同一个闭环。创建成功、显式关闭、停止远控是它的三个变更入口。
   */
  publicEnabled?: boolean;
  /**
   * 公网意图对应的隧道服务商；恢复公网链接时按它重起，不弹回默认选项。
   *
   * 与 `defaultPublicProvider`（弹窗下拉的初始选中项）不同轴：那是配置，这是意图。
   */
  publicProvider?: PublicTunnelProviderId;
  /**
   * 固定公网子域名（localtunnel）。
   *
   * 子域名决定公网地址本身：`https://<子域名>.loca.lt`。它必须跨重启固定，
   * 否则用户收藏的链接每次都变。因此它只在隧道实际建立成功后落盘，失败不污染落盘值。
   */
  publicSubdomain?: string;
  /**
   * 首选网卡地址（用户在设置里指定的 IPv4）。
   *
   * 开启远控时它命中候选就排到主链接首位（用户显式指定优先于默认路由探测）；
   * 未命中静默退回探测结果，不报错——多网卡机器的地址会随网络环境变化。
   */
  preferredAddress?: string;
  /** 公网链接的默认隧道服务商（弹窗下拉的初始选中项）。 */
  defaultPublicProvider?: PublicTunnelProviderId;
  /** cloudflare-named 的 connector token；凭据，只落盘不回流 UI。 */
  cloudflareNamedToken?: string;
  /** cloudflare-named 的公网地址（Cloudflare 面板 Public Hostname）。 */
  cloudflarePublicUrl?: string;
}

/**
 * 桌面 Host 的窗口级手机远控服务。
 *
 * 唯一状态所有者：服务实例由 Host 持有，随窗口销毁而停止。UI 不缓存状态，
 * 只渲染 getStatus() 快照与 onDidChangeStatus 事件。
 */
export interface IMobileRemoteControlService {
  getStatus(): Promise<MobileRemoteControlStatus>;
  /**
   * 幂等：已 running 时直接返回当前状态，不换端口、不换 token。
   * 端口与 token 沿用落盘值，因此"关闭再开启"得到的是同一个链接。
   */
  start(params?: MobileRemoteControlStartParams): Promise<MobileRemoteControlStatus>;
  /** 幂等：已 stopped 时直接返回。保留端口与 token，只把用户意图置为关闭。 */
  stop(): Promise<MobileRemoteControlStatus>;
  /**
   * 维护动作：换一个新 token 并立即生效。
   *
   * 正在运行时按同端口重建监听（token 是连接建立时确定的，换 token 必须重建），
   * 因此旧链接/旧 cookie 立刻失效，已连接的手机被断开。未运行时只落盘，下次开启生效。
   */
  resetToken(): Promise<MobileRemoteControlStatus>;
  /**
   * 创建公网临时链接。
   *
   * 幂等：已有 running 的公网隧道时直接返回当前状态，不换地址、不起第二个隧道进程。
   * 只有远控处于 running 时才允许创建——隧道转发的就是远控服务，远控没开时没有意义。
   * 隧道只做端口转发，token 与会话全部复用远控本身，不新增账号或存储。
   * 创建成功后把「公网开启」意图落盘（含所用 Provider），App 重启恢复远控时自动重建。
   */
  createPublicUrl(params: PublicTunnelCreateParams): Promise<MobileRemoteControlStatus>;
  /**
   * 关闭公网链接：终止隧道进程，公网地址立即失效。
   *
   * 幂等：没有公网链接时直接返回。远控停止、窗口销毁也会连带终止隧道。
   * 显式关闭同时撤销落盘的公网开启意图，下次启动不再自动恢复。
   */
  closePublicUrl(): Promise<MobileRemoteControlStatus>;
  /**
   * 更新高级配置（「设置 → 网络 → 远程控制」分组的唯一命令入口）。
   *
   * 全部配置落盘到 mobile-remote-control.json（凭据不进 settings.json），
   * 返回值与后续事件都带最新的 config 快照。端口在运行中被修改时按同 token
   * 重建监听并关闭当前公网链接（已连接设备会断开）；named 凭据发生变化时
   * 关闭并清空当前属于 cloudflare-named 的公网状态，避免旧隧道沿用旧配置。
   * 参数非法抛带可读文案的 Error（文案由 validateRemoteControlConfigPatch 提供）。
   */
  updateConfig(patch: MobileRemoteControlConfigPatch): Promise<MobileRemoteControlStatus>;
  /**
   * 状态变更事件。
   *
   * 必须声明为**事件属性**而不是方法：ProxyChannel 按 `on*` 命名约定把该属性直接映射成
   * 可订阅的 Event（方法会被当成 RPC 调用，客户端拿到的是返回值而不是 Event 函数）。
   */
  readonly onDidChangeStatus: Event<MobileRemoteControlStatus>;
}

/** IPv4：四段十进制，每段 ≤255。首选网卡地址的格式门槛，填错当场报而不是静默失效。 */
const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function isIpv4(value: string): boolean {
  const match = IPV4_PATTERN.exec(value);
  if (!match) return false;
  return match.slice(1).every((part) => Number(part) <= 255);
}

/**
 * 校验高级配置补丁；返回可读错误文案，undefined 表示通过。
 *
 * 与 validatePublicTunnelParams 同一设计：规则放在契约层，设置页与 Host 用同一套，
 * 不会出现"UI 放行但 Host 拒绝"的分裂。空串与 null 都表示"清除该配置"，合法。
 */
export function validateRemoteControlConfigPatch(
  patch: MobileRemoteControlConfigPatch,
): string | undefined {
  if (patch.port !== undefined && patch.port !== null) {
    if (!Number.isInteger(patch.port) || patch.port < 1 || patch.port > 65535) {
      return "端口必须是 1–65535 之间的整数";
    }
  }
  if (patch.preferredAddress !== undefined && patch.preferredAddress !== null) {
    const address = patch.preferredAddress.trim();
    if (address && !isIpv4(address)) {
      return "首选网卡地址格式不正确，请填写本机网卡的 IPv4 地址（如 192.168.1.10）";
    }
  }
  if (
    patch.defaultPublicProvider !== undefined &&
    !findPublicTunnelProvider(patch.defaultPublicProvider)
  ) {
    return `未知的隧道服务商：${String(patch.defaultPublicProvider)}`;
  }
  if (patch.cloudflarePublicUrl !== undefined && patch.cloudflarePublicUrl !== null) {
    return validateNamedPublicUrl(patch.cloudflarePublicUrl);
  }
  return undefined;
}

export const IMobileRemoteControlService = createServiceDescriptor<IMobileRemoteControlService>(
  ServiceChannels.MobileRemoteControl,
);
