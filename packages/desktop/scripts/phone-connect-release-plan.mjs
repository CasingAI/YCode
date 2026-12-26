// mcl（小米手机互联 daemon）内置产物的三方对账口径：
// prepare:phone-connect 写入、ensure-local-runtime-assets 自检、electron-builder
// 打包/断言全部收敛到本模块的路径与文件名规则。
// mcl 由 prepare:phone-connect 从仓库内 crates/ Rust workspace 构建，"是否内置"
// 按产物文件是否存在判定：无 Rust 工具链的机器没有产物可打包，功能降级为
// "未找到 mcl"，不阻断 dev 与打包。
// 产物是否新鲜按 crates/ 源码指纹（SOURCE_HASH）判定：旧 daemon 与新协议
// 不兼容时会直接表现为投屏花屏/控制失败，不能让存在性判断掩盖过期产物。
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

const desktopRoot = resolve(import.meta.dirname, "..");
const workspaceRoot = resolve(desktopRoot, "..", "..");
const cratesDir = join(workspaceRoot, "crates");

/** 记录 crates/ 源码指纹的旁路文件名（与 VERSION 同目录）。 */
export const PHONE_CONNECT_SOURCE_HASH_FILE = "SOURCE_HASH";

/** 内置产物目录（bundled-tools/<platformKey>/phone-connect）。 */
export function phoneConnectBundledDir(platformKey) {
  return join(desktopRoot, "bundled-tools", platformKey, "phone-connect");
}

/** 内置二进制文件名（仓库内 crates/mc-daemon 的 [[bin]] name = "mcl"，Windows 带 .exe）。 */
export function phoneConnectBinaryFileName(platformKey) {
  return platformKey.startsWith("win32") ? "mcl.exe" : "mcl";
}

/** 本机是否已有 mcl 内置产物（文件存在性语义，见文件头注释）。 */
export function hasBundledPhoneConnect(platformKey) {
  return existsSync(
    join(phoneConnectBundledDir(platformKey), phoneConnectBinaryFileName(platformKey)),
  );
}

function collectSourceFiles(dir, files) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const entryPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      // target/ 是构建缓存，不参与源码指纹，否则每次 cargo build 都会改变指纹。
      if (entry.name === "target") continue;
      collectSourceFiles(entryPath, files);
      continue;
    }
    if (entry.isFile()) files.push(entryPath);
  }
}

/**
 * 计算 crates/ Rust workspace 的源码指纹。
 *
 * 遍历 crates/ 下除 target/ 外的全部文件（含 Cargo.toml / Cargo.lock 与源码），
 * 按相对路径排序后把路径、字节数与内容喂给 SHA-256，避免依赖文件系统枚举顺序。
 */
export function computePhoneConnectSourceHash({ workspaceRoot: root = workspaceRoot } = {}) {
  const sourceDir = join(root, "crates");
  if (!existsSync(join(sourceDir, "Cargo.toml"))) {
    throw new Error(`仓库内 Rust workspace 缺失（无 ${join(sourceDir, "Cargo.toml")}）`);
  }
  const files = [];
  collectSourceFiles(sourceDir, files);
  const entries = files
    .map((filePath) => ({
      filePath,
      relativePath: relative(sourceDir, filePath).split(sep).join("/"),
    }))
    .sort((a, b) =>
      a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0,
    );
  const hash = createHash("sha256");
  for (const entry of entries) {
    const content = readFileSync(entry.filePath);
    hash.update(entry.relativePath);
    hash.update("\0");
    hash.update(String(content.length));
    hash.update("\0");
    hash.update(content);
    hash.update("\0");
  }
  return hash.digest("hex");
}

/** 读取内置产物记录的源码指纹；缺失或不可读返回 null。 */
export function readBundledPhoneConnectSourceHash(
  platformKey,
  bundledDir = phoneConnectBundledDir(platformKey),
) {
  try {
    const value = readFileSync(join(bundledDir, PHONE_CONNECT_SOURCE_HASH_FILE), "utf8").trim();
    return value || null;
  } catch {
    return null;
  }
}

/**
 * 本机内置产物是否与当前 crates/ 源码一致。
 *
 * 二进制存在但缺少 SOURCE_HASH 的旧产物返回 false，触发重建。
 * bundledDir 仅供测试注入隔离目录，生产调用使用平台默认目录。
 */
export function isBundledPhoneConnectFresh(platformKey, options = {}) {
  const bundledDir = options.bundledDir ?? phoneConnectBundledDir(platformKey);
  const binaryPath = join(bundledDir, phoneConnectBinaryFileName(platformKey));
  if (!existsSync(binaryPath)) return false;
  const recorded = readBundledPhoneConnectSourceHash(platformKey, bundledDir);
  if (!recorded) return false;
  try {
    return recorded === computePhoneConnectSourceHash({ workspaceRoot: options.workspaceRoot });
  } catch {
    return false;
  }
}
