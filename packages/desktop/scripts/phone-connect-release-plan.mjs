// mcl（小米手机互联 daemon）内置产物的三方对账口径：
// prepare:phone-connect 写入、ensure-local-runtime-assets 自检、electron-builder
// 打包/断言全部收敛到本模块的路径与文件名规则。
// 与 cli-proxy / cloudflared 不同，mcl 没有上游 release——产物只能来自本地 fork
// （cargo build mc-daemon），因此"是否内置"按产物文件是否存在判定：无 fork 的
// 机器没有东西可打包，功能降级为"未找到 mcl"，不阻断 dev 与打包。
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const desktopRoot = resolve(import.meta.dirname, "..");

/** 内置产物目录（bundled-tools/<platformKey>/phone-connect）。 */
export function phoneConnectBundledDir(platformKey) {
  return join(desktopRoot, "bundled-tools", platformKey, "phone-connect");
}

/** 内置二进制文件名（fork mc-daemon 的 [[bin]] name = "mcl"，Windows 带 .exe）。 */
export function phoneConnectBinaryFileName(platformKey) {
  return platformKey.startsWith("win32") ? "mcl.exe" : "mcl";
}

/** 本机是否已有 mcl 内置产物（文件存在性语义，见文件头注释）。 */
export function hasBundledPhoneConnect(platformKey) {
  return existsSync(
    join(phoneConnectBundledDir(platformKey), phoneConnectBinaryFileName(platformKey)),
  );
}
