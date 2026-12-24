/**
 * 手机远控的纯逻辑：访问令牌、空闲端口、局域网地址。
 *
 * 与 RPC、Electron 都无关，便于用 node:test 直接覆盖；node-only，只从
 * `@zcode/services/node` 导出，不进 browser-safe 根入口。
 */
import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { createServer } from "node:net";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";

/** 每次开启远控都重新生成的不透明令牌；base64url 天然 URL 安全。 */
export function createAccessToken(): string {
  return randomBytes(24).toString("base64url");
}

/**
 * 让 OS 分配一个空闲端口后立即释放。
 *
 * 必须先 close 再返回：远控服务和探测服务在同一个进程里，探测 socket 不释放时
 * 后续 listen 会 EADDRINUSE。与 scripts/zcode-distribution/runner.mjs 的 pickPort 同法。
 */
export function pickFreePort(host = "0.0.0.0"): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, host, () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => {
        if (port > 0) {
          resolve(port);
          return;
        }
        reject(new Error("Failed to pick a free port"));
      });
    });
  });
}

/**
 * 手机要连的地址：非 internal 的 IPv4。
 *
 * 排除 link-local（169.254/16）：那是自分配地址，局域网内其它设备不可达。
 * 保留全部候选（多网卡时会有多个），让用户挑能连通的那个。
 */
export function listLanAddresses(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string[] {
  const addresses: string[] = [];
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue;
      if (entry.family !== "IPv4") continue;
      if (entry.address.startsWith("169.254.")) continue;
      addresses.push(entry.address);
    }
  }
  return [...new Set(addresses)].sort();
}

/**
 * 默认路由探测用的公网地址与端口。
 *
 * UDP connect 不发送任何数据包，只在本机路由表里查"到这个目标走哪块网卡"，端口与
 * 协议都无所谓；选公网 IP 是为了让内核命中默认路由而不是本机子网路由。
 */
const EGRESS_PROBE_HOST = "8.8.8.8";
const EGRESS_PROBE_PORT = 80;
/** connect 只是本机路由查询，正常应立即返回；超时兜底避免拖慢远控启动。 */
const EGRESS_PROBE_TIMEOUT_MS = 250;

/**
 * 探测默认路由实际使用的本机源地址（即"出网走的那块网卡"的 IPv4）。
 *
 * 为什么不按字符串排序取第一个：Windows 上 WSL/Hyper-V/Docker 的虚拟网卡
 * （`172.*`）恰好排在真实网卡（`192.168.*`）之前，手机永远连不上虚拟网卡。
 * 探测失败（离线、无默认路由、防火墙拦截）返回 undefined，由调用方退回原顺序。
 */
export function detectEgressAddress(
  options: {
    probeHost?: string;
    probePort?: number;
    timeoutMs?: number;
  } = {},
): Promise<string | undefined> {
  const {
    probeHost = EGRESS_PROBE_HOST,
    probePort = EGRESS_PROBE_PORT,
    timeoutMs = EGRESS_PROBE_TIMEOUT_MS,
  } = options;
  return new Promise<string | undefined>((resolve) => {
    let settled = false;
    const socket = createSocket("udp4");
    const finish = (address?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // connect 失败/超时时 socket 可能从未连接，close 会抛同步错误；探测失败
      // 不允许影响远控启动，这里统一吞掉。
      try {
        socket.close();
      } catch {
        // 已关闭或从未打开：忽略。
      }
      resolve(address);
    };
    const timer = setTimeout(() => finish(), timeoutMs);
    socket.once("error", () => finish());
    socket.connect(probePort, probeHost, () => {
      try {
        const local = socket.address();
        finish(typeof local === "object" && local ? local.address : undefined);
      } catch {
        finish();
      }
    });
  });
}

/**
 * 把探测到的默认路由地址排到候选首位，其余保持原相对顺序。
 *
 * preferred 不在候选里（源地址是 loopback、或候选已被 link-local 过滤）时保持原样，
 * 上层继续用字符串排序兜底。
 */
export function rankAddresses(addresses: readonly string[], preferred?: string): string[] {
  if (!preferred) return [...addresses];
  const head = addresses.filter((address) => address === preferred);
  const rest = addresses.filter((address) => address !== preferred);
  return [...head, ...rest];
}

export interface ListLanAddressesPrioritizedOptions {
  /** 注入网卡表（测试用）；缺省读本机。 */
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
  /** 注入探测函数（测试用）；缺省走 detectEgressAddress。 */
  probe?: () => Promise<string | undefined>;
  /**
   * 用户在设置里指定的首选网卡地址（IPv4）。
   *
   * 命中候选就排到主链接首位——用户显式指定优先于默认路由探测（探测到的可能
   * 是 VPN 虚拟网卡，用户比探测更清楚哪块网卡手机可达）。未命中静默退回探测
   * 结果，不报错：网卡地址会随网络环境变化，配置过期的地址不该堵住远控开启。
   */
  preferredAddress?: string;
}

/** 枚举候选并决定主链接排序；≤1 个候选时跳过探测，不多付一次路由查询。 */
export async function listLanAddressesPrioritized(
  options: ListLanAddressesPrioritizedOptions = {},
): Promise<string[]> {
  const addresses = listLanAddresses(options.interfaces);
  if (addresses.length <= 1) return addresses;
  const detected = await (options.probe ?? (() => detectEgressAddress()))();
  // 优先级：用户显式指定（且命中候选）> 默认路由探测 > 原字符串排序。
  // 配置过期的首选地址（网卡换了、地址变了）静默退回探测结果，不堵住远控开启。
  const preferred =
    options.preferredAddress !== undefined && addresses.includes(options.preferredAddress)
      ? options.preferredAddress
      : detected;
  return rankAddresses(addresses, preferred);
}

/** `http://<ip>:<port>/?token=<token>`；首次访问由服务端种 cookie。 */
export function buildAccessUrl(port: number, token: string, address: string): string {
  return `http://${address}:${port}/?token=${encodeURIComponent(token)}`;
}

export interface LanAccessView {
  /**
   * 全部候选的**完整**访问链接（含 token），按连通概率排序。
   *
   * 之前这里是不含 token 的半截 origin，用户得自己往后面拼 `?token=…`；备选地址
   * 必须可以直接打开，第一项与 `accessUrl` 同地址，其余在「其他可用地址」逐条展示。
   */
  lanUrls: string[];
  /** 二维码与复制按钮使用的地址；没有局域网地址时回退 loopback。 */
  accessUrl: string;
}

/**
 * 组装弹窗要展示的地址。
 *
 * `addresses` 应当已经是排过序的候选（默认路由优先，见 listLanAddressesPrioritized）。
 * 无局域网地址（断网、只有 loopback）时回退 127.0.0.1：此时手机连不上，但桌面本机
 * 仍可打开验证，比给一个不存在的地址更有用。
 */
export function buildLanAccessView(options: {
  port: number;
  token: string;
  addresses: readonly string[];
}): LanAccessView {
  const lanUrls = options.addresses.map((address) =>
    buildAccessUrl(options.port, options.token, address),
  );
  const primary = options.addresses[0] ?? "127.0.0.1";
  return { lanUrls, accessUrl: buildAccessUrl(options.port, options.token, primary) };
}
