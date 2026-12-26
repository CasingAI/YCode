/**
 * 公网临时链接的隧道 Provider 契约（纯逻辑）。
 *
 * 与 RPC、Electron、child_process 都无关：这里只回答三件事——
 * 有哪些 Provider、每个 Provider 需要用户准备什么、公网地址从哪来。
 * 桌面端据此把远控端口暴露到公网（`packages/desktop/src/host/` 下的两个 launcher），
 * UI 据此渲染下拉与子域名输入区；新增 Provider 只需改 `PUBLIC_TUNNEL_PROVIDERS`
 * 与一个 launcher，不动主流程。
 *
 * 浏览器安全：不引入 node 内建模块，可从 `@zcode/services` 根入口导出。
 */

/** 公网隧道 Provider 标识。 */
export type PublicTunnelProviderId = "cloudflare-quick" | "localtunnel" | "cloudflare-named";

/** 未做过任何配置时的默认 Provider：免账号免配置的临时隧道。 */
export const DEFAULT_PUBLIC_TUNNEL_PROVIDER: PublicTunnelProviderId = "cloudflare-quick";

export interface PublicTunnelProviderDescriptor {
  id: PublicTunnelProviderId;
  /**
   * 公网域名是否固定不变。
   *
   * localtunnel 的子域名由服务端长期保留（名字与 URL 绑定，隧道关闭后名字仍在），
   * 所以它算固定域名；Cloudflare Quick Tunnel 每次重建都是随机域名。
   * cloudflare-named 用的是用户自己面板里配置的 Public Hostname，完全固定。
   */
  stableDomain: boolean;
  /** 是否需要一个公网子域名（用户可填，留空则沿用已保存的或自动生成一个）。 */
  requiresSubdomain: boolean;
  /**
   * 是否需要用户先在设置里配置凭据（cloudflare-named 的 connector token）。
   * true 时创建参数不带 token 就是非法输入，UI 据此禁用创建入口并引导去设置。
   */
  requiresToken: boolean;
  /** 公网地址是否由用户提供（YCode 无法从进程输出解析，只能由用户在面板配置后填进来）。 */
  userProvidesUrl: boolean;
}

/**
 * Provider 目录。
 *
 * 这是 UI 下拉与表单区的唯一数据来源：桌面端不认 Provider 名字之外的约定，
 * 也不维护第二份清单。
 */
export const PUBLIC_TUNNEL_PROVIDERS: readonly PublicTunnelProviderDescriptor[] = [
  {
    id: "cloudflare-quick",
    stableDomain: false,
    requiresSubdomain: false,
    requiresToken: false,
    userProvidesUrl: false,
  },
  {
    id: "localtunnel",
    stableDomain: true,
    requiresSubdomain: true,
    requiresToken: false,
    userProvidesUrl: false,
  },
  {
    id: "cloudflare-named",
    stableDomain: true,
    requiresSubdomain: false,
    requiresToken: true,
    userProvidesUrl: true,
  },
];

/** 按 id 查 Provider；未知 id 返回 undefined（调用方据此报错，不静默兜底）。 */
export function findPublicTunnelProvider(id: string): PublicTunnelProviderDescriptor | undefined {
  return PUBLIC_TUNNEL_PROVIDERS.find((provider) => provider.id === id);
}

/** createPublicUrl 的入参。 */
export interface PublicTunnelCreateParams {
  provider: PublicTunnelProviderId;
  /**
   * localtunnel 的公网子域名。
   *
   * 留空表示"用上次保存的，没有就自动生成一个"——由宿主决定，UI 只负责收集。
   */
  subdomain?: string;
  /**
   * cloudflare-named 的 connector token。
   *
   * 由宿主从落盘配置取（设置里保存过），UI 不经手原文；它是启动 named tunnel
   * 的唯一凭据，缺失时 validatePublicTunnelParams 直接报"未配置"。
   */
  token?: string;
  /**
   * cloudflare-named 的公网地址（用户在 Cloudflare 面板 Public Hostname 配置的那条）。
   *
   * YCode 无法从 cloudflared 输出解析 named 模式的地址，只能由用户提供；
   * 校验必须是 https URL。
   */
  publicUrl?: string;
}

export type PublicTunnelState = "starting" | "running" | "error" | "stopped";

/** 公网链接状态；挂在 `MobileRemoteControlStatus.public` 上，不是独立状态轴。 */
export interface PublicTunnelStatus {
  provider: PublicTunnelProviderId;
  state: PublicTunnelState;
  /**
   * 公网地址（**含 token**），与 `MobileRemoteControlStatus.accessUrl` 同一语义：
   * 手机可直接打开的地址。running 时存在。
   */
  url?: string;
  /** 失败原因（可读文案）；error 时存在。 */
  error?: string;
}

/** DNS label 规则：小写字母、数字、连字符，且不能以连字符开头/结尾。 */
const LOCALTUNNEL_SUBDOMAIN_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * 校验创建参数。
 *
 * 返回可读错误文案；undefined 表示通过。校验放在契约层，UI 与 Host 用同一套规则，
 * 不会出现"UI 放行但 Host 拒绝"的分裂。
 */
export function validatePublicTunnelParams(params: PublicTunnelCreateParams): string | undefined {
  const provider = findPublicTunnelProvider(params.provider);
  if (!provider) {
    return `未知的隧道服务商：${String(params.provider)}`;
  }
  // named 凭据必须成对配置：token 是启动隧道的凭据，公网地址是它对外承诺的入口，
  // 缺任何一个这条链接都不可达，必须在创建前拦下而不是让用户等启动失败。
  if (provider.requiresToken) {
    if (!params.token?.trim()) {
      return "尚未配置 Cloudflare Tunnel token，请先在设置 → 网络 → 远程控制里配置";
    }
    return validateNamedPublicUrl(params.publicUrl);
  }
  if (!provider.requiresSubdomain) {
    return undefined;
  }
  const subdomain = params.subdomain?.trim();
  // 空着是合法的：宿主会用已保存的子域名，没有就自动生成一个。
  if (!subdomain) return undefined;
  if (!LOCALTUNNEL_SUBDOMAIN_PATTERN.test(normalizeLocaltunnelSubdomain(subdomain))) {
    return "公网子域名只能包含小写字母、数字和连字符，且不能以连字符开头或结尾";
  }
  return undefined;
}

/**
 * named 隧道是否已配置完整：token 与公网地址缺一不可。
 *
 * 设置里的"已配置"徽标与弹窗里的创建按钮共用这一判定——只保存 token 或只保存
 * 地址时链接都不可达，不能一边显示已配置、另一边禁用创建。
 */
export function isNamedPublicTunnelConfigured(config: {
  cloudflareNamedTokenSet?: boolean | undefined;
  cloudflarePublicUrl?: string | undefined;
}): boolean {
  return Boolean(config.cloudflareNamedTokenSet && config.cloudflarePublicUrl?.trim());
}

/**
 * 校验 named 隧道目标端口是否与固定端口一致。
 *
 * Cloudflare 面板的 Public Hostname 只能指向一个本地端口（用户的固定端口）。
 * 固定端口被占用时远控本次会临时让位到其它端口；此时 tunnel 即使连上，
 * 流量也会被 Cloudflare 转回固定端口，公网链接实际不可用，必须在启动前拦下。
 */
export function validatePublicTunnelPort(params: {
  provider: PublicTunnelProviderId;
  port: number;
  fixedPort?: number | undefined;
}): string | undefined {
  if (params.provider !== "cloudflare-named" || params.fixedPort === undefined) return undefined;
  if (params.port === params.fixedPort) return undefined;
  return `远控固定端口 ${params.fixedPort} 被占用，本次临时改用端口 ${params.port}；Cloudflare 自建隧道的 Public Hostname 仍指向固定端口 ${params.fixedPort}，无法转发。请先释放端口 ${params.fixedPort}，或改用其他隧道服务商`;
}

/**
 * 补齐省略的协议：Cloudflare 面板的 Public Hostname 只显示裸域名，
 * 用户直接粘贴时按 https:// 处理；已显式写出的协议原样保留，交给 https 校验拒绝。
 */
function withDefaultHttpsScheme(raw: string): string {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
}

/** 归一化用户填写的 named 公网地址：补协议、去空白、规范 origin（去尾部斜杠、主机名小写）。 */
export function normalizeNamedPublicUrl(raw: string): string {
  const trimmed = withDefaultHttpsScheme(raw.trim());
  try {
    return new URL(trimmed).origin;
  } catch {
    return raw.trim().replace(/\/+$/, "");
  }
}

/**
 * 校验 named 公网地址；返回可读错误，undefined 表示通过。
 *
 * named 模式的地址 YCode 解析不到，只能靠用户填对，所以格式必须当场拦下：
 * 只接受 https origin（`https://域名[:端口]`）；从面板复制的裸域名自动补 https://。
 * 路径/查询/片段/用户名密码都会让 `buildPublicAccessUrl` 拼出畸形链接或指向错误入口，
 * 直接拒绝，不留给启动阶段才失败。
 */
export function validateNamedPublicUrl(raw: string | undefined): string | undefined {
  const publicUrl = raw?.trim();
  if (!publicUrl) {
    return "尚未配置公网地址，请先在设置 → 网络 → 远程控制里填写 Cloudflare 面板 Public Hostname 的地址";
  }
  let parsed: URL;
  try {
    parsed = new URL(withDefaultHttpsScheme(publicUrl));
  } catch {
    return "公网地址格式不正确，请填写完整的 https 地址（含域名）";
  }
  if (parsed.protocol !== "https:") {
    return "公网地址必须是 https:// 开头的完整地址";
  }
  if (!parsed.hostname || !parsed.hostname.includes(".")) {
    // 补默认协议后单段主机名（如 not-a-url）也能被 URL 解析，但没有域名不算公网入口。
    return "公网地址格式不正确，请填写完整的 https 地址（含域名）";
  }
  if (parsed.username || parsed.password) {
    return "公网地址不能包含用户名或密码，只填写 https://域名";
  }
  if ((parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) {
    return "公网地址只填写 https://域名（可带端口），不要包含路径、查询参数或 # 片段";
  }
  return undefined;
}

/** 归一化用户填写的子域名：去空白、转小写。 */
export function normalizeLocaltunnelSubdomain(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * 子域名随机字符表。
 *
 * 去掉了 i / l / o / 0 / 1 这几个在小字号和二维码里容易认错的字符——
 * 公网链接是要被扫二维码的，认错一个字符就等于链接打不开。
 */
const LOCALTUNNEL_SUBDOMAIN_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

/**
 * 自动生成一个公网子域名，如 `ycode-7k2mq9x4`。
 *
 * 随机源由调用方注入（桌面端传 `node:crypto` 的 randomBytes），本文件因此仍是
 * browser-safe，可在纯逻辑测试里用固定字节断言输出。
 */
export function generateLocaltunnelSubdomain(random: Uint8Array): string {
  let suffix = "";
  for (const byte of random) {
    // 字母表长度 32 整除 256，取模没有偏置。
    suffix += LOCALTUNNEL_SUBDOMAIN_ALPHABET[byte % 32] ?? "a";
  }
  return `ycode-${suffix}`;
}

/**
 * localtunnel 服务的候选地址。
 *
 * 官方落地页用的域名是 `loca.lt`，而 npm 客户端的默认 host 是 `localtunnel.me`；
 * 两个都留着，桌面端按顺序尝试，第一个不通就用下一个。
 */
export const LOCALTUNNEL_HOST_CANDIDATES: readonly string[] = [
  "https://loca.lt",
  "https://localtunnel.me",
];

/** localtunnel 客户端的入参（对应 npm 包 `localtunnel` 的选项）。 */
export interface LocaltunnelOptions {
  /** 本地转发目标端口（远控服务监听的端口）。 */
  port: number;
  /** 公网子域名。 */
  subdomain: string;
  /** 服务端地址。 */
  host: string;
}

/** 组装 localtunnel 客户端入参。 */
export function buildLocaltunnelOptions(options: {
  port: number;
  subdomain: string;
  host: string;
}): LocaltunnelOptions {
  return { port: options.port, subdomain: options.subdomain, host: options.host };
}

/**
 * 判断拿到的公网地址是不是用户要的那个子域名。
 *
 * localtunnel 的子域名是"先到先得"：名字被别人占用时，服务端不会报错，而是
 * **悄悄分配一个随机名字**。不校验就会把一个随机地址当成固定域名交出去，
 * 用户下次打开收藏的链接却发现域名变了——所以这里必须显式比对。
 */
export function isExpectedLocaltunnelUrl(url: string, subdomain: string): boolean {
  const expected = normalizeLocaltunnelSubdomain(subdomain);
  if (!expected) return false;
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    const [label] = hostname.split(".");
    return label === expected;
  } catch {
    return false;
  }
}

/**
 * 从 cloudflared 输出里解析 Quick Tunnel 的公网地址。
 *
 * cloudflared 打印形如 `Your quick Tunnel has been created! Visit it at https://xxx.trycloudflare.com`，
 * stdout 与 stderr 都可能出现，所以两路都要喂进来。
 */
export function parseQuickTunnelUrl(line: string): string | undefined {
  const match = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i.exec(line);
  return match?.[0];
}

/**
 * 从 Quick Tunnel 启动阶段的输出里识别已知失败，给出用户能执行的处置建议。
 *
 * 输入是进程退出前最后的几行输出（stdout/stderr 混在一起，顺序不敏感）。
 * cloudflared 的输出格式可能随版本变化，这里只对「实测出现过、含义明确」的模式
 * 做归因；识别不出返回 undefined，调用方原样展示原始输出，不硬套解释。
 *
 * 实测样例（2026-11-30，cloudflared 2026.10.4）：
 * `quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed`
 * —— Cloudflare 按来源地址对免费临时隧道限流，稍后重试通常即可成功。
 */
export function describeQuickTunnelFailure(lines: string[]): string | undefined {
  const joined = lines.join("\n");
  if (/provisioning failed with status 4\d{2}/i.test(joined)) {
    return "Cloudflare 拒绝了本次临时域名申请（请求过多），通常是临时限流，请稍后再试";
  }
  return undefined;
}

/**
 * 拼 cloudflared 的命令行参数。
 *
 * `--no-autoupdate` 与 `--metrics` 是 `tunnel` 级选项，必须排在 `run` 之前；
 * `--metrics 127.0.0.1:0` 显式指定随机端口，避免与用户自己已在跑的 cloudflared 抢
 * 默认的 metrics 端口。
 */
export function buildTunnelArgs(target: string): string[] {
  return ["tunnel", "--url", target, "--no-autoupdate", "--metrics", "127.0.0.1:0"];
}

/**
 * 拼 cloudflared named tunnel（dashboard token 模式）的命令行参数。
 *
 * Quick Tunnel 是 `tunnel --url <target>`（隐式运行）；named 模式是显式 `run`
 * 子命令 + `--token`，公网入口由用户在 Cloudflare 面板的 Public Hostname 决定，
 * 进程输出里没有地址可解析。`--no-autoupdate` 沿用 Quick 的用法（`tunnel` 级选项）。
 */
export function buildNamedTunnelArgs(token: string): string[] {
  return ["tunnel", "--no-autoupdate", "run", "--token", token];
}

/** 公网根地址 + 现有远控 token，拼成可直接打开的链接。 */
export function buildPublicAccessUrl(origin: string, token: string): string {
  return `${origin.replace(/\/+$/, "")}/?token=${encodeURIComponent(token)}`;
}
