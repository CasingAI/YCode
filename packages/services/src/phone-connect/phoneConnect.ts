import type { Event } from "@zcode/rpc";
import { ServiceChannels, type PhoneConnectStreamEvent } from "@zcode/shared";
import { createServiceDescriptor } from "../descriptors.js";

/**
 * 小米手机互联（phone-connect）——桌面 Host 的窗口级服务契约。
 *
 * WFD 原始画面（手机原始显示分辨率）的唯一所有者是 `mcl mirror-serve` daemon：
 * AI 截图、桌面 PC 预览与 Web 压缩流输入都直接消费它，不压缩、不缩小。
 * Host 负责 daemon 生命周期、control 命令转发与 AU 流转发，并唯一持有 Web
 * 端压缩目标参数与 Web 编码协调状态（`streamConfig`，`source:"web"`）——
 * Web 是唯一允许压缩的地方，串流参数只作用于远端 Web 视频通道。
 * 见 docs/specs/phone-connect-mirror-plugin.md。
 */

/** daemon 进程轴的生命周期状态。`starting` 只在 spawn/握手进行中存在。 */
export type PhoneConnectState = "stopped" | "starting" | "running" | "error";

/** 可本地化的失败原因；UI 按 code 取文案，detail 只作兜底展示。 */
export type PhoneConnectErrorCode =
  /** ZCODE_PHONE_CONNECT_BINARY 未解析到（未内置且环境变量未指向 mcl）。 */
  | "binary-missing"
  /** daemon spawn、端点握手或 control ping 失败。 */
  | "daemon-failed"
  /** 注入/会话命令被 daemon 拒绝（如 mirror 会话未启动时注入）。 */
  | "command-failed"
  /** 手机正被其他客户端（租约 owner）控制，当前操作被拒绝。 */
  | "busy";

/** daemon 透传的流元信息；Host 不缓存第二份，随状态下发。 */
export interface PhoneConnectStreamInfo {
  /** 手机协商出的编码：`h264` 或 `hevc`。 */
  codec: string;
  width: number;
  height: number;
}

/** 手机原始显示分辨率；用于触控坐标映射与原始画面校验，与预览编码流分辨率无关。 */
export interface PhoneConnectDisplayInfo {
  width: number;
  height: number;
}

/**
 * Web 端压缩流的目标画面参数；只保存在运行中的桌面 Host 内存里，不写配置文件。
 *
 * 只作用于远端 Web 视频通道（桌面渲染进程 Web 编码器），不影响 WFD 原始
 * 画面、AI 截图与桌面 PC 预览。默认 360×800、码率自动、编码自动、帧率 6。
 */
export interface PhoneConnectStreamTargetConfig {
  /** 目标宽度（像素）；`0` 表示保持 WFD 原始分辨率（宽高需同时为 0）。 */
  width: number;
  /** 目标高度（像素）；`0` 表示保持 WFD 原始分辨率（宽高需同时为 0）。 */
  height: number;
  /** 目标码率（kbps），`0` 表示自动。 */
  bitrateKbps: number;
  /** 目标编码：`auto`（按 AV1、HEVC、H.264 顺序选择可用编码）、`av1`、`hevc` 或 `h264`。 */
  codec: "auto" | "av1" | "hevc" | "h264";
  /** 目标帧率（1～60，最低 1 帧）。 */
  fps: number;
}

/** Web 编码器实际输出的画面参数。 */
export interface PhoneConnectStreamActual {
  width: number;
  height: number;
  codec: string;
  /** Web 编码器回报的帧率；未提供时为空。 */
  fps?: number | null;
  /** Web 编码器回报的码率（kbps）；自动码率或未提供时为空。 */
  bitrateKbps?: number | null;
}

/** 实际测得的码率与帧率（Web 编码器输出 chunks 最近约 3 秒统计）。 */
export interface PhoneConnectStreamMeasured {
  fps: number;
  bitrateKbps: number;
}

/** Web 压缩流状态（`streamConfig`）。 */
export interface PhoneConnectStreamConfigStatus {
  target: PhoneConnectStreamTargetConfig;
  actual: PhoneConnectStreamActual | null;
  measured: PhoneConnectStreamMeasured | null;
  /** 目标参数是否已在 Web 压缩流生效（未在 Web 观看时恒为 true）。 */
  effective: boolean;
  /** 是否正在按新目标重配 Web 编码器。 */
  applying: boolean;
  /** 最近一次 Web 编码失败的失败原因；无错误为空。 */
  error: string | null;
  /** 来源恒为 `"web"`：串流参数只作用于 Web 端压缩流。 */
  source: "web";
}

/**
 * Host → 桌面渲染进程的 Web 编码控制负载。
 *
 * `running:true` 时渲染进程订阅 WFD 原始 AU、解码并按 `target` 缩放/限帧后
 * 用 WebCodecs `VideoEncoder` 编码回传；`running:false` 时停止编码并关闭原始
 * 订阅。`requestKeyframeId` 递增要求编码器下一帧输出关键帧。
 */
export interface PhoneConnectWebEncoderControl {
  running: boolean;
  target: PhoneConnectStreamTargetConfig;
  /** 当前 WFD 原始流信息；缺少原始流时为 null。 */
  source: PhoneConnectStreamInfo | null;
  requestKeyframeId: number;
}

/**
 * 本地小米账号状态。
 *
 * 「已登录」≠「可用」：`account.json` 在而设备证书包（identity.json）缺失
 * （`--no-enroll` 登录过或 enroll 失败过）时 `loggedIn=true, certOk=false`，
 * mirror 握手必失败——UI 显示证书缺失态并引导重新扫码修复。
 */
export interface PhoneConnectAccount {
  /** `mcl account` 退出码 0（账号文件存在）。 */
  loggedIn: boolean;
  /** `mcl cert-status` 退出码 0（设备证书包在）。 */
  certOk: boolean;
  /**
   * 本地账号哈希（`mcl cert-status` 的 `uid hash` 行，4 位大写 hex）。
   *
   * Host 缓存它用于设备列表的 sameAccount 比对；未登录或解析失败时缺省。
   */
  uidHash?: string;
}

/** 扫码登录流程的阶段。 */
export type PhoneConnectLoginPhase =
  /** 无进行中的登录流程。 */
  | "idle"
  /** 二维码已生成，等手机扫码确认（qrUrl 有效）。 */
  | "waiting"
  /** 手机已确认，正在登记账号与设备证书（mcl 就地 cert-enroll）。 */
  | "enrolling"
  | "success"
  | "failed";

/** 登录失败的人话分类；UI 按 code 取文案，原始输出降级为技术详情。 */
export type PhoneConnectLoginErrorCode =
  /** 二维码会话过期（mcl 报 QR login failed or expired）。 */
  | "qr-expired"
  /** 用户主动取消。 */
  | "cancelled"
  /** 其余失败（网络、enroll 被拒等）。 */
  | "generic";

/** 扫码登录流程的快照（onDidChangeLogin 事件的 payload）。 */
export interface PhoneConnectLoginState {
  phase: PhoneConnectLoginPhase;
  /**
   * waiting 阶段的登录链接（`mcl login` stdout 的 `Login URL:` 行）。
   *
   * 这是二维码的内容本体：UI 在面板内自绘二维码（`useQrDataUrl`），
   * 不跳外部浏览器。mcl stdout 还有一行 `QR image : <url>`（小米现成的
   * 二维码图片外链），面板内渲染用不到它，不解析。
   */
  qrUrl?: string;
  /**
   * waiting 二维码的过期时刻（epoch ms）。
   *
   * 来自 `mcl login` 首行 `expires in <N>s`（小米 passport 下发的会话时长，
   * mcl 侧已 clamp 30–300s）。到期仍在 waiting 时 UI 就地提示过期，
   * 不自动重启——mcl 到期自行报错退出，自动重启会与退出回调竞态。
   */
  expiresAt?: number;
  /** failed 阶段的人话分类；UI 按 code 取主文案。 */
  errorCode?: PhoneConnectLoginErrorCode;
  /** failed 阶段的技术详情（mcl 的原始输出行），降级展示。 */
  error?: string;
}

/** 服务的只读快照。 */
export interface PhoneConnectStatus {
  /** daemon 进程轴（spawn/退出），与投屏会话轴分开。 */
  state: PhoneConnectState;
  /**
   * 投屏会话是否 streaming（daemon `status` 回复的转发）。
   *
   * daemon 未运行时恒为 false；daemon 在跑但没有会话时也是 false。
   */
  streaming: boolean;
  /** 流元信息；仅在 streaming 时提供。 */
  stream?: PhoneConnectStreamInfo;
  /** 手机原始显示分辨率（WFD 原始画面尺寸）；原始画面就绪后提供。 */
  display?: PhoneConnectDisplayInfo;
  /** Web 压缩流目标与状态；由 Host 持有并合成（`source:"web"`）。 */
  streamConfig?: PhoneConnectStreamConfigStatus;
  /**
   * 当前控制权租约持有者的 client id（daemon `status.control` 投影）。
   *
   * 缺省表示旧版 daemon 未返回该字段（兼容旧版，不做 owner 限制）；`null`
   * 表示新版 daemon 当前没有活跃租约（本窗口没有控制权）。
   */
  controlOwner?: string | null;
  /** 手机是否处于锁屏（最近一次 `TrustStatus` 投影；旧版 daemon 缺省）。 */
  locked?: boolean;
  errorCode?: PhoneConnectErrorCode;
  error?: string;
}

/** 导航键。daemon 侧 `which` 取 home/back/recents。 */
export type PhoneConnectNavKey = "home" | "back" | "recents";

/**
 * 局域网自动发现或记住的一台手机（daemon `devices` 命令的透传 + Host 侧账号比对）。
 *
 * 来源是 mDNS `_lyra-mdns._udp` 广播与 daemon 记住的设备；`sameAccount` 由 Host
 * 把设备的广播 `account_hash` 与本地账号哈希（`mcl cert-status` 的 uid hash）比对得出。
 */
export interface PhoneConnectDevice {
  /** 手机短 DID（mDNS 实例名解码）。 */
  did: string;
  /** 机型名（advert 缺失时回退为 did）。 */
  name: string;
  /** 手机 IP。 */
  ip: string;
  /** 手机链路端口。 */
  port: number;
  /**
   * 账号归属：`yes` = 与本地登录账号一致（可投屏），`no` = 明确不一致
   * （仍允许尝试，UI 排后并标记），`unknown` = 本地未登录或广播缺失。
   */
  sameAccount: "yes" | "no" | "unknown";
  /**
   * 在线状态：`online` 正在广播且可达；`standby` 已记住但当前未广播（通常
   * 熄屏待机，连接时会显式唤醒）；`offline` 已确认连不上（不可连接）。
   */
  status: "online" | "standby" | "offline";
}

/**
 * 一次注入动作。坐标全部是**手机像素坐标**（与投屏帧分辨率一致）。
 *
 * kind 与 daemon `input` 命令一一对应；非法组合（缺坐标/文本）在
 * encodePhoneConnectInput 构造命令行时抛错，而不是发到 daemon 才失败。
 */
export interface PhoneConnectInputAction {
  kind: "tap" | "swipe" | "long-press" | "text" | "key" | "nav";
  x?: number;
  y?: number;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  /** swipe/long-press 的时长（毫秒）；缺省或 0 由 daemon 决定（300/600），显式值上限 2000。 */
  ms?: number;
  text?: string;
  /** Android keycode（down + up）。 */
  key?: number;
  nav?: PhoneConnectNavKey;
}

/**
 * AU 帧事件 payload。
 *
 * **必须保持 tuple 而不是对象**：RPC 二进制序列化对数组逐元素编码，
 * Uint8Array 元素走零拷贝 Buffer 标签；对象字段会落到 JSON fallback，
 * 整帧 base64（+33% 体积且每帧多两次编解码）。
 * `[seq, keyframe, data]`；data 是手机编码的 H.264/HEVC Annex-B。
 */
export type PhoneConnectVideoChunk = [seq: number, keyframe: boolean, data: Uint8Array];

/**
 * 桌面 Host 的窗口级手机互联服务。
 *
 * 状态唯一所有者是本服务实例（daemon 进程轴）；UI 不缓存状态，
 * 只渲染 getStatus() 快照与 onDidChangeStatus 事件。
 */
export interface IPhoneConnectService {
  getStatus(): Promise<PhoneConnectStatus>;
  /**
   * 幂等：确保 daemon 在跑。
   *
   * 端点文件可 ping 通时复用现有实例（包括用户手工启动的 `mcl mirror-serve`，
   * 不接管它的生命周期——stopDaemon 对这类实例拒绝）；端点文件缺失或 ping
   * 不通时清掉陈旧文件并 spawn 新 daemon。
   */
  ensureDaemon(): Promise<PhoneConnectStatus>;
  /**
   * 列出实时发现与 daemon 记住的手机（`devices` 命令透传，含在线状态）。
   *
   * 空数组 = 从未发现且没有记忆（UI 展示排查清单）；
   * daemon 未运行时先走 ensureDaemon 的等价路径（缺失端点时报错）。
   */
  listDevices(): Promise<PhoneConnectDevice[]>;
  /**
   * 打开投屏会话。
   *
   * `target` 是 `did:xxx` / `name:xxx` / `ip:port`；前两者由 daemon 优先
   * 在实时发现里解析，未广播但记住的设备经配套软件显式唤醒后再启动，
   * 两者都没有时等待最长 4s。UI 正常只传 `did:` 前缀。
   */
  startMirror(target: string): Promise<PhoneConnectStatus>;
  /** 关闭投屏会话（daemon 保留在跑）。 */
  stopMirror(): Promise<PhoneConnectStatus>;
  /**
   * 更新 Web 端压缩目标（分辨率/码率/编码/帧率），只保存在运行中的桌面
   * Host 内存里。校验失败直接抛中文原因；成功只重配桌面渲染进程的 Web
   * 编码器，不重连手机 WFD 会话、不改变控制权归属、不影响 AI 截图/坐标与
   * 桌面 PC 原始预览。
   */
  applyStreamConfig(config: PhoneConnectStreamTargetConfig): Promise<PhoneConnectStatus>;
  /** 恢复默认 Web 压缩目标（360×800、码率自动、编码自动、帧率 6）。 */
  resetStreamConfig(): Promise<PhoneConnectStatus>;
  /**
   * 停止 daemon。只对自己 spawn 的实例生效；复用的外部实例拒绝，
   * 提示由启动方管理。
   */
  stopDaemon(): Promise<PhoneConnectStatus>;
  /**
   * 查询本地小米账号状态（`mcl account`，退出码 0 = 已登录）。
   *
   * 二进制缺失时返回未登录而不抛错——调用方（面板引导页）此时展示未登录态，
   * 真实的 binary-missing 根因由连接路径的错误卡片呈现。
   */
  getAccount(): Promise<PhoneConnectAccount>;
  /**
   * 开始扫码登录（spawn `mcl login`）。已有流程进行中或二进制缺失时抛错。
   * 进度经 onDidChangeLogin 事件下发；二维码由 UI 在面板内自绘。
   */
  startLogin(): Promise<void>;
  /** 取消进行中的扫码登录（杀子进程，流程以 failed 收尾）。 */
  cancelLogin(): Promise<void>;
  /** 注入一次触控/文本/按键；mirror 会话未启动时 daemon 报 command-failed。 */
  input(action: PhoneConnectInputAction): Promise<void>;
  /**
   * 只发送 `lease-release`（带 desktop-host），释放控制权但不断开投屏流。
   * 失败抛错；成功后刷新状态，`controlOwner` 随之下发。
   */
  releaseControl(): Promise<void>;
  /**
   * 夺回 AI 会话持有的手机控制权（「正在操作手机」侧边 Tab 的关闭动作）。
   *
   * 校验当前 `controlOwner` 确为 `sandbox-<sessionId>` 后，以该会话名义发
   * `lease-release`（daemon 客户端身份即自报字符串，无需 daemon 改动），
   * 随后刷新状态。归属不符（已被释放或被他人接管）视为已夺权成功，
   * 不报错。投屏流不断，面板不受影响。
   */
  revokeSandboxControl(sessionId: string): Promise<void>;
  /** 转发 `request-idr`（带 desktop-host）；失败静默忽略，不改写状态。 */
  requestIdr(): Promise<void>;
  /**
   * 打开 AU 流转发（按订阅标识幂等）。
   *
   * 每次可见预览用自己的订阅标识登记并建立（或复用）watcher 连接；
   * 最后一个订阅释放时断开 watcher——没有可见预览就不该有带宽和 CPU 消耗。
   * 订阅标识缺省时按匿名计数兼容旧调用方。
   */
  openStream(subscriptionId?: string): Promise<void>;
  /** 释放一个预览订阅（归零断开 watcher 并取消自动重连）。 */
  closeStream(subscriptionId?: string): Promise<void>;
  /**
   * WFD 原始 AU 帧事件（手机原始显示分辨率，零重编码）。
   *
   * 仅在存在原始流订阅时转发；首帧总是与当前 meta 对应的关键帧。
   * 桌面本地 PC 预览与渲染进程 Web 编码器（`openStream("web-encoder")`）
   * 消费它；远端 attachment 隐藏该事件。tuple 形状的原因见
   * PhoneConnectVideoChunk 注释。
   */
  readonly onVideo: Event<PhoneConnectVideoChunk>;
  /**
   * AI 指针与注入动作的实时事件（daemon watcher kind=4 帧透传）。
   *
   * 事件事实归 daemon，Host 只转发不缓存：瞬时广播、不重放，订阅前的
   * 事件不会补发。UI 只为 `sandbox-*` 会话画指针（`client` 字段），
   * 坐标是手机原始显示分辨率像素。远端 attachment 不隐藏该事件，
   * 手机 Web 端预览同样可见指针。
   */
  readonly onPointerEvent: Event<PhoneConnectStreamEvent>;
  /** 状态变更事件（事件属性，ProxyChannel `on*` 约定）。 */
  readonly onDidChangeStatus: Event<PhoneConnectStatus>;
  /**
   * Host → 桌面渲染进程的 Web 编码控制事件（`on*` 约定）。
   *
   * 仅在存在远端 Web 视频订阅且 WFD 原始流就绪时下发 `running:true`；
   * 订阅归零或原始流停止时下发 `running:false`。远端 attachment 隐藏该事件。
   */
  readonly onWebEncoderControl: Event<PhoneConnectWebEncoderControl>;
  /** 当前 Web 编码控制快照（渲染进程挂载/重连后先取快照再监听事件）。 */
  getWebEncoderControl(): Promise<PhoneConnectWebEncoderControl>;
  /**
   * 桌面渲染进程提交 Web 编码器实际输出流信息（`null` 清空）。
   * Host 以此更新远端视频会话流信息与 `streamConfig.actual`。
   */
  submitWebVideoMeta(meta: PhoneConnectStreamInfo | null): Promise<void>;
  /**
   * 桌面渲染进程提交编码后的 Web 压缩帧（tuple 约定同 `onVideo`）。
   * Host 分发给所有远端 Web 视频会话并计入 `streamConfig.measured`。
   */
  submitWebVideoChunk(chunk: PhoneConnectVideoChunk): Promise<void>;
  /**
   * 桌面渲染进程上报 Web 编码错误（`null` 清除）。
   * 写入 `streamConfig.error` 且 `effective:false`，不影响 WFD 原始流、AI 与 PC 预览。
   */
  reportWebEncoderError(error: string | null): Promise<void>;
  /**
   * 扫码登录流程事件。
   *
   * 流程由 `startLogin()` 触发（同一时刻只允许一个）；Host spawn `mcl login`
   * 子进程并解析其 stdout：`expires in Ns` 行 → 记录过期时刻，`Login URL:`
   * 行 → `waiting`（UI 在面板内自绘二维码），账号落盘 → `enrolling`，
   * 退出码 0 → `success`（此时 Host 停掉自己 spawn 且未在投屏的 daemon，
   * 在投屏则置 pendingDaemonRestart 于停止投屏后重启），否则 `failed`
   * （按原始输出分类出 errorCode）。`cancelLogin()` 杀进程 → `failed`。
   */
  readonly onDidChangeLogin: Event<PhoneConnectLoginState>;
}

export const IPhoneConnectService = createServiceDescriptor<IPhoneConnectService>(
  ServiceChannels.PhoneConnect,
);
// 事件 payload 类型来自共享协议：随契约一起对外导出，消费者无需直接依赖 shared。
export type { PhoneConnectStreamEvent };
