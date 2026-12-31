#!/usr/bin/env node
// 小米手机互联（mcl）内置二进制准备：从仓库内 Rust workspace（crates/）构建
// mc-daemon，拷贝 mcl 到 bundled-tools/<platform>-<arch>/phone-connect/，并记录
// 当前 commit（VERSION）与 crates/ 源码指纹（SOURCE_HASH）供诊断与新鲜度自检。
//
// 依据：docs/specs/phone-connect-mirror-plugin.md「daemon 源码仓库化 / 产物分发」。
// 源码在仓库内（commit 即版本，无版本钉），本脚本总是先 cargo build（增量构建
// 源码未变时秒级完成）；源码指纹与既有产物一致时跳过二进制替换，避免无意义地
// 触碰正在运行的 daemon 锁定的文件。cargo 缺失时警告后跳过（可选内置语义：
// 不挡 dev，运行时报"未找到 mcl"并可显式路径兜底）。
// 二进制与 target/ 均不进 git（bundled-tools/ 与 crates/target/ 已在 .gitignore）。
import { existsSync, statSync } from "node:fs";
import { chmod, copyFile, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import process from "node:process";
import { getTargetPlatform } from "./target-platform.mjs";
import {
  PHONE_CONNECT_SOURCE_HASH_FILE,
  computePhoneConnectSourceHash,
  phoneConnectBundledDir,
  phoneConnectBinaryFileName,
  readBundledPhoneConnectSourceHash,
} from "./phone-connect-release-plan.mjs";

const scriptDir = resolve(import.meta.dirname);
const desktopRoot = resolve(scriptDir, "..");
const workspaceRoot = resolve(desktopRoot, "..", "..");
const cratesDir = join(workspaceRoot, "crates");

function runOrThrow(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.status !== 0) throw new Error(`命令失败：${command} ${args.join(" ")}`);
}

function runCaptured(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

function isLockedFileError(error) {
  return (
    error instanceof Error &&
    "code" in error &&
    ["EBUSY", "EPERM", "EACCES"].includes(String(error.code))
  );
}

async function writeFileAtomically(filePath, content) {
  const tempPath = `${filePath}.tmp-${process.pid}`;
  try {
    await writeFile(tempPath, content, "utf8");
    await rename(tempPath, filePath);
  } finally {
    await rm(tempPath, { force: true });
  }
}

const target = getTargetPlatform();
const targetKey = target.key;

// 配套软件安装包与 mcl 同目录分发：局域网安装服务按 ZCODE_PHONEKEEPER_APK
// 或该目录读取；APK 未构建时只提示不阻断 mcl 内置。
async function syncPhonekeeperApk(outDir) {
  const apkSource = join(workspaceRoot, "apps", "phonekeeper", "dist", "phonekeeper.apk");
  if (!existsSync(apkSource)) {
    console.warn(
      `[prepare:phone-connect] 未找到配套安装包（${apkSource}），跳过内置；` +
        "需要时执行 bash apps/phonekeeper/build.sh 后重跑本脚本。",
    );
    return;
  }
  await mkdir(outDir, { recursive: true });
  const apkTarget = join(outDir, "phonekeeper.apk");
  const tempApk = `${apkTarget}.tmp-${process.pid}`;
  try {
    await copyFile(apkSource, tempApk);
    await rename(tempApk, apkTarget);
  } finally {
    await rm(tempApk, { force: true });
  }
  console.log(`[prepare:phone-connect] 已内置配套安装包：${apkTarget}`);
}

async function main() {
  if (!existsSync(join(cratesDir, "Cargo.toml"))) {
    throw new Error(`仓库内 Rust workspace 缺失（无 ${cratesDir}/Cargo.toml）`);
  }
  if (!runCaptured("cargo", ["--version"], cratesDir)) {
    console.warn(
      "[prepare:phone-connect] 未检测到 cargo（Rust 工具链），跳过 mcl 内置。" +
        "安装 rustup（https://rustup.rs）后重跑 pnpm prepare:phone-connect；" +
        "运行时可用 ZCODE_PHONE_CONNECT_BINARY 显式路径兜底。",
    );
    await syncPhonekeeperApk(phoneConnectBundledDir(targetKey));
    return;
  }
  console.log(`[prepare:phone-connect] 目标平台 key=${targetKey}，workspace=${cratesDir}`);

  // 总是先构建（增量幂等），保证产物与当前源码一致；手动重跑即刷新。
  runOrThrow("cargo", ["build", "--release", "-p", "mc-daemon"], cratesDir);
  const builtBinary = join(cratesDir, "target", "release", phoneConnectBinaryFileName(targetKey));
  const st = statSync(builtBinary);
  if (!st.isFile()) throw new Error(`构建产物不是文件：${builtBinary}`);
  // 构建后再取指纹：cargo 可能刷新 Cargo.lock，必须记录与产物对应的源码状态。
  const sourceHash = computePhoneConnectSourceHash({ workspaceRoot });

  const outDir = phoneConnectBundledDir(targetKey);
  const outBinary = join(outDir, phoneConnectBinaryFileName(targetKey));
  const commit = runCaptured("git", ["rev-parse", "--short", "HEAD"], workspaceRoot) ?? "unknown";

  await syncPhonekeeperApk(outDir);

  // 源码与产物已一致时不碰现有二进制：Windows 上正在运行的 daemon 会锁定 mcl.exe，
  // 无意义的替换只会让自检误报失败。仅刷新诊断标记（VERSION）。
  if (existsSync(outBinary) && readBundledPhoneConnectSourceHash(targetKey) === sourceHash) {
    await writeFileAtomically(join(outDir, "VERSION"), `${commit}\n`);
    console.log(
      `[prepare:phone-connect] 已是最新：${outBinary}（crates@${commit}，source=${sourceHash.slice(0, 12)}）`,
    );
    return;
  }

  await mkdir(outDir, { recursive: true });
  // 先写同目录临时文件并在替换前完成权限/签名处理，避免整目录删除导致半成品。
  const tempBinary = `${outBinary}.tmp-${process.pid}`;
  try {
    await copyFile(builtBinary, tempBinary);
    if (!targetKey.startsWith("win32")) {
      await chmod(tempBinary, 0o755);
      // macOS 未签名 arm64 会被内核拒绝执行：ad-hoc 签名（与 prepare:cli-proxy 同法）。
      if (target.os === "darwin") {
        runOrThrow("codesign", ["-s", "-", "--force", tempBinary], outDir);
      }
    }
    try {
      await rename(tempBinary, outBinary);
    } catch (error) {
      if (isLockedFileError(error)) {
        throw new Error(
          `无法替换被占用的内置产物：${outBinary}。` +
            `可能仍有正在运行的 YCode / mcl 在使用旧产物；请先完全退出 YCode 后重试。` +
            `旧产物已保留。原因：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      throw error;
    }
    await writeFileAtomically(join(outDir, PHONE_CONNECT_SOURCE_HASH_FILE), `${sourceHash}\n`);
    await writeFileAtomically(join(outDir, "VERSION"), `${commit}\n`);
  } finally {
    await rm(tempBinary, { force: true });
  }
  console.log(
    `[prepare:phone-connect] 就绪：${outBinary}（crates@${commit}，source=${sourceHash.slice(0, 12)}）`,
  );
}

try {
  await main();
} catch (error) {
  console.error(
    `[prepare:phone-connect] 失败：${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}
