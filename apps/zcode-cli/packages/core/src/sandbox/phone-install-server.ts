// ============================================================
// 手机配套软件局域网安装服务（沙盒宿主进程内单例）
// ============================================================
// 依据 docs/specs/sandbox-phone-control.md「局域网安装服务」：
// 只提供 /phonekeeper/ 安装页与 /phonekeeper/download/phonekeeper.apk，
// 其余路径一律 404；配对密钥由电脑身份文件 SHA-256 派生，只在服务端
// 拼进页面深链，不返回给沙盒调用方、不写日志。按需启动、进程内复用、
// 进程退出自动关闭；不持久化任何状态。

import { createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { networkInterfaces, tmpdir, type NetworkInterfaceInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import process from "node:process";

const INSTALL_PAGE_PATH = "/phonekeeper/";
const APK_DOWNLOAD_PATH = "/phonekeeper/download/phonekeeper.apk";
const APK_FILE_NAME = "phonekeeper.apk";
const IDENTITY_FILE_NAME = "identity.json";
const EGRESS_PROBE_HOST = "8.8.8.8";
const EGRESS_PROBE_PORT = 80;
const EGRESS_PROBE_TIMEOUT_MS = 250;

export interface PhoneInstallServerResult {
  url: string;
}

export interface PhoneInstallServerOptions {
  /** 测试注入：替换环境变量解析。 */
  env?: NodeJS.ProcessEnv;
  /** 测试注入：直接指定身份文件路径。 */
  identityPath?: string;
  /** 测试注入：直接指定安装包路径。 */
  apkPath?: string;
  /** 测试注入：网卡表（缺省读本机）。 */
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
  /** 测试注入：默认路由探测（缺省走 detectEgressAddress）。 */
  probe?: () => Promise<string | undefined>;
}

interface InstallServerHandle {
  server: Server;
  url: string;
  apkPath: string;
  identityPath: string;
}

let singleton: InstallServerHandle | undefined;
let starting: Promise<InstallServerHandle> | undefined;

/** 解析电脑身份文件路径，与 crates/mc-core/src/paths.rs::config_dir 对齐。 */
export function resolvePhoneIdentityPath(env: NodeJS.ProcessEnv = process.env): string {
  const absolute = (name: string): string | undefined => {
    const value = env[name];
    if (value === undefined || value.length === 0) return undefined;
    return isAbsolute(value) ? value : undefined;
  };
  if (process.platform === "win32") {
    const appData = absolute("APPDATA");
    if (appData) return join(appData, "mcl", IDENTITY_FILE_NAME);
    const profile = absolute("USERPROFILE");
    if (profile) return join(profile, "AppData", "Roaming", "mcl", IDENTITY_FILE_NAME);
    const drive = env.HOMEDRIVE;
    const homePath = env.HOMEPATH;
    if (drive && homePath) {
      const combined = `${drive}${homePath}`;
      if (isAbsolute(combined)) {
        return join(combined, "AppData", "Roaming", "mcl", IDENTITY_FILE_NAME);
      }
    }
    return join(tmpdir(), "mcl", IDENTITY_FILE_NAME);
  }
  const home = absolute("HOME");
  if (home) return join(home, ".config", "mcl", IDENTITY_FILE_NAME);
  return join(tmpdir(), "mcl", IDENTITY_FILE_NAME);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/** 从起点目录逐级向上查找仓库内开发态安装包。 */
async function findRepoApk(startDir: string): Promise<string | undefined> {
  let current = resolve(startDir);
  for (let depth = 0; depth < 10; depth += 1) {
    const candidate = join(current, "apps", "phonekeeper", "dist", APK_FILE_NAME);
    if (await fileExists(candidate)) return candidate;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

/**
 * 定位配套软件安装包。
 *
 * 顺序：ZCODE_PHONEKEEPER_APK → 桌面内置（ZCODE_PHONE_CONNECT_BINARY 同目录 /
 * 打包 resources/tools/phone-connect）→ 仓库 bundled-tools 与开发态
 * apps/phonekeeper/dist/phonekeeper.apk。
 */
export async function resolvePhonekeeperApkPath(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const explicit = env.ZCODE_PHONEKEEPER_APK?.trim();
  if (explicit && (await fileExists(explicit))) return explicit;

  const phoneConnectBinary = env.ZCODE_PHONE_CONNECT_BINARY?.trim();
  if (phoneConnectBinary) {
    const sibling = join(dirname(phoneConnectBinary), APK_FILE_NAME);
    if (await fileExists(sibling)) return sibling;
  }

  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    const packaged = join(resourcesPath, "tools", "phone-connect", APK_FILE_NAME);
    if (await fileExists(packaged)) return packaged;
  }

  const platformKey = `${process.platform}-${process.arch}`;
  for (const startDir of [import.meta.dirname, process.cwd()]) {
    let current = resolve(startDir);
    for (let depth = 0; depth < 10; depth += 1) {
      const bundled = join(
        current,
        "packages",
        "desktop",
        "bundled-tools",
        platformKey,
        "phone-connect",
        APK_FILE_NAME,
      );
      if (await fileExists(bundled)) return bundled;
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  return findRepoApk(import.meta.dirname).then((found) =>
    found ?? findRepoApk(process.cwd()),
  );
}

/** 与 crates/mc-daemon/src/companion.rs::pairing_key 同源：身份文件原始字节 SHA-256。 */
async function readPairingKey(identityPath: string): Promise<string> {
  let bytes: Buffer;
  try {
    bytes = await readFile(identityPath);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `无法读取账号身份文件以派生配对密钥（${identityPath}）：${reason}。请先在 YCode 登录账号。`,
    );
  }
  return createHash("sha256").update(bytes).digest("hex");
}

/** 非 internal IPv4，排除 169.254 链路本地地址（与桌面远控 lanAccess.ts 同规则）。 */
function listLanAddresses(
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

function detectEgressAddress(): Promise<string | undefined> {
  return new Promise<string | undefined>((resolveProbe) => {
    let settled = false;
    const socket = createSocket("udp4");
    const finish = (address?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // 已关闭或从未打开：忽略。
      }
      resolveProbe(address);
    };
    const timer = setTimeout(() => finish(), EGRESS_PROBE_TIMEOUT_MS);
    socket.once("error", () => finish());
    socket.connect(EGRESS_PROBE_PORT, EGRESS_PROBE_HOST, () => {
      try {
        const local = socket.address();
        finish(typeof local === "object" && local ? local.address : undefined);
      } catch {
        finish();
      }
    });
  });
}

async function pickPrimaryLanAddress(options: PhoneInstallServerOptions): Promise<string> {
  const addresses = listLanAddresses(options.interfaces);
  if (addresses.length === 0) return "127.0.0.1";
  if (addresses.length === 1) return addresses[0];
  const detected = await (options.probe ?? detectEgressAddress)();
  if (detected && addresses.includes(detected)) return detected;
  return addresses[0];
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderInstallPage(pairLink: string): string {
  const safeLink = escapeHtml(pairLink);
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>YCode 互联安装</title>
<style>
  body { margin: 0; padding: 24px 20px; font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; background: #f5f6f8; color: #1f2329; }
  main { max-width: 520px; margin: 0 auto; background: #fff; border-radius: 16px; padding: 24px 20px; box-shadow: 0 4px 20px rgba(0,0,0,.06); }
  h1 { margin: 0 0 8px; font-size: 24px; }
  p { margin: 0 0 14px; line-height: 1.6; color: #4e5969; font-size: 15px; }
  .button { display: block; text-align: center; text-decoration: none; font-size: 17px; font-weight: 600; border-radius: 12px; padding: 15px 16px; margin: 12px 0; }
  .download { background: #1677ff; color: #fff; }
  .pair { background: #f2f3f5; color: #1f2329; }
  ol { margin: 0; padding-left: 20px; line-height: 1.8; color: #4e5969; font-size: 15px; }
</style>
</head>
<body>
<main>
  <h1>YCode 互联</h1>
  <p>安装手机配套软件，解锁设置同步、通知与原始画面通道。</p>
  <a class="button download" href="${APK_DOWNLOAD_PATH}" download="phonekeeper.apk">下载安装包</a>
  <ol>
    <li>点击「下载安装包」，按系统提示允许安装未知来源应用并完成安装。</li>
    <li>安装完成后回到本页面，点击下方「完成配对」。</li>
    <li>在「YCode 互联」中按提示逐项开启权限。</li>
  </ol>
  <a class="button pair" href="${safeLink}">完成配对</a>
</main>
</body>
</html>
`;
}

function sendText(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  apkPath: string,
  pairLink: string,
): Promise<void> {
  try {
    if (req.method !== "GET") {
      sendText(res, 404, "Not Found");
      return;
    }
    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      sendText(res, 404, "Not Found");
      return;
    }
    if (pathname === INSTALL_PAGE_PATH) {
      const html = renderInstallPage(pairLink);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(html);
      return;
    }
    if (pathname === APK_DOWNLOAD_PATH) {
      let bytes: Buffer;
      try {
        bytes = await readFile(apkPath);
      } catch {
        sendText(res, 404, "Not Found");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/vnd.android.package-archive",
        "Content-Length": String(bytes.byteLength),
        "Content-Disposition": 'attachment; filename="phonekeeper.apk"',
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(bytes);
      return;
    }
    sendText(res, 404, "Not Found");
  } catch {
    if (!res.headersSent) {
      sendText(res, 500, "Internal Server Error");
    } else {
      res.end();
    }
  }
}

function listen(server: Server): Promise<number> {
  return new Promise<number>((resolvePort, rejectPort) => {
    const onError = (error: Error) => {
      rejectPort(new Error(`局域网安装服务启动失败：${error.message}`));
    };
    server.once("error", onError);
    server.listen(0, "0.0.0.0", () => {
      server.off("error", onError);
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      if (port > 0) {
        resolvePort(port);
        return;
      }
      rejectPort(new Error("局域网安装服务启动失败：未能分配监听端口。"));
    });
  });
}

async function createInstallServer(
  options: PhoneInstallServerOptions,
): Promise<InstallServerHandle> {
  const env = options.env ?? process.env;
  const apkPath = options.apkPath ?? (await resolvePhonekeeperApkPath(env));
  if (!apkPath || !(await fileExists(apkPath))) {
    throw new Error(
      "未找到配套软件安装包：请先执行 bash apps/phonekeeper/build.sh 构建，" +
        "或通过 ZCODE_PHONEKEEPER_APK 指定安装包路径。",
    );
  }
  const identityPath = options.identityPath ?? resolvePhoneIdentityPath(env);
  const pairKey = await readPairingKey(identityPath);
  const pairLink = `ycode-phonekeeper://pair?key=${pairKey}`;
  const server = createServer((req, res) => {
    void handleRequest(req, res, apkPath, pairLink);
  });
  let port: number;
  try {
    port = await listen(server);
  } catch (error) {
    server.close();
    throw error;
  }
  // 不阻止 Node 进程退出；进程退出钩子会关闭监听。
  server.unref();
  const primaryAddress = await pickPrimaryLanAddress(options);
  const url = `http://${primaryAddress}:${port}${INSTALL_PAGE_PATH}`;
  return { server, url, apkPath, identityPath };
}

/**
 * 按需启动或复用局域网安装服务，返回手机浏览器可访问的安装页地址。
 * 并发调用共享同一次启动；失败后下一次调用可重新尝试。
 */
export async function startPhoneInstallServer(
  options: PhoneInstallServerOptions = {},
): Promise<PhoneInstallServerResult> {
  if (singleton) return { url: singleton.url };
  if (starting) {
    const handle = await starting;
    return { url: handle.url };
  }
  const attempt = createInstallServer(options).then((handle) => {
    singleton = handle;
    return handle;
  });
  starting = attempt;
  try {
    const handle = await attempt;
    return { url: handle.url };
  } finally {
    if (starting === attempt) starting = undefined;
  }
}

/** 关闭当前进程内安装服务（测试清理与进程退出钩子共用）。 */
export async function closePhoneInstallServer(): Promise<void> {
  const handle = singleton;
  singleton = undefined;
  if (!handle) return;
  await new Promise<void>((resolveClose) => {
    handle.server.close(() => resolveClose());
    handle.server.closeAllConnections?.();
  });
}

process.once("exit", () => {
  singleton?.server.close();
});
