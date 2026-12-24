#!/usr/bin/env node
// 小米手机互联（mcl）内置二进制准备：从仓库内 Rust workspace（crates/）构建
// mc-daemon，拷贝 mcl 到 bundled-tools/<platform>-<arch>/phone-connect/，并记录
// 当前 commit 作为 VERSION 诊断标记。
//
// 依据：docs/specs/phone-connect-mirror-plugin.md「daemon 源码仓库化」。
// 源码在仓库内（commit 即版本，无版本钉），本脚本总是先 cargo build（增量构建
// 源码未变时秒级完成）再拷贝，手动重跑即刷新到最新源码。cargo 缺失时警告后
// 跳过（可选内置语义：不挡 dev，运行时报"未找到 mcl"并可显式路径兜底）。
// 二进制与 target/ 均不进 git（bundled-tools/ 与 crates/target/ 已在 .gitignore）。
import { existsSync, statSync } from "node:fs";
import { chmod, copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import process from "node:process";
import { getTargetPlatform } from "./target-platform.mjs";
import {
  phoneConnectBundledDir,
  phoneConnectBinaryFileName,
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

const target = getTargetPlatform();
const targetKey = target.key;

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
    return;
  }
  console.log(`[prepare:phone-connect] 目标平台 key=${targetKey}，workspace=${cratesDir}`);

  // 总是先构建（增量幂等），保证产物与当前源码一致；手动重跑即刷新。
  runOrThrow("cargo", ["build", "--release", "-p", "mc-daemon"], cratesDir);
  const builtBinary = join(cratesDir, "target", "release", phoneConnectBinaryFileName(targetKey));
  const st = statSync(builtBinary);
  if (!st.isFile()) throw new Error(`构建产物不是文件：${builtBinary}`);

  const outDir = phoneConnectBundledDir(targetKey);
  const outBinary = join(outDir, phoneConnectBinaryFileName(targetKey));
  await rm(outDir, { force: true, recursive: true });
  await mkdir(outDir, { recursive: true });
  await copyFile(builtBinary, outBinary);
  if (!targetKey.startsWith("win32")) {
    await chmod(outBinary, 0o755);
    // macOS 未签名 arm64 会被内核拒绝执行：ad-hoc 签名（与 prepare:cli-proxy 同法）。
    if (target.os === "darwin") {
      runOrThrow("codesign", ["-s", "-", "--force", outBinary], outDir);
    }
  }
  const commit = runCaptured("git", ["rev-parse", "--short", "HEAD"], workspaceRoot) ?? "unknown";
  await writeFile(join(outDir, "VERSION"), `${commit}\n`, "utf8");
  console.log(`[prepare:phone-connect] 就绪：${outBinary}（crates@${commit}）`);
}

try {
  await main();
} catch (error) {
  console.error(
    `[prepare:phone-connect] 失败：${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}
