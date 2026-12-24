#!/usr/bin/env node
// 小米手机互联（mcl）内置二进制准备：从本地 fork 仓库取 mc-daemon 构建产物，
// 拷贝 mcl 到 bundled-tools/<platform>-<arch>/phone-connect/，并记录 fork commit
// 作为缓存标记。
//
// 依据：docs/specs/phone-connect-mirror-plugin.md「fork 产物分发」。
// mcl 没有上游 release，产物只能来自本地 fork，所以 fork 路径经
// ZCODE_PHONE_CONNECT_MCL_REPO 指定，不写死任何机器路径；未配置时本脚本直接
// 跳过（可选内置语义：无 fork 的机器不阻断 dev/打包，运行时报"未找到 mcl"，
// 并可用 ZCODE_PHONE_CONNECT_BINARY 显式路径兜底）。二进制不进 git（bundled-tools
// 已在 .gitignore）。fork 拉了新代码后重跑本脚本即可刷新内置产物。
import { existsSync, statSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import process from "node:process";
import { getTargetPlatform } from "./target-platform.mjs";
import {
  phoneConnectBundledDir,
  phoneConnectBinaryFileName,
} from "./phone-connect-release-plan.mjs";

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
  const repoPath = process.env.ZCODE_PHONE_CONNECT_MCL_REPO?.trim();
  if (!repoPath) {
    console.log(
      "[prepare:phone-connect] 未配置 ZCODE_PHONE_CONNECT_MCL_REPO，跳过 mcl 内置" +
        "（运行时可用 ZCODE_PHONE_CONNECT_BINARY 显式路径兜底）",
    );
    return;
  }
  const repo = resolve(repoPath);
  if (!existsSync(join(repo, "Cargo.toml"))) {
    throw new Error(
      `ZCODE_PHONE_CONNECT_MCL_REPO 不是 fork 仓库（缺 Cargo.toml）：${repo}；` +
        "清空该变量可跳过 mcl 内置",
    );
  }
  console.log(`[prepare:phone-connect] 目标平台 key=${targetKey}，fork=${repo}`);

  const forkCommit = runCaptured("git", ["rev-parse", "--short", "HEAD"], repo);
  const outDir = phoneConnectBundledDir(targetKey);
  const outBinary = join(outDir, phoneConnectBinaryFileName(targetKey));
  const versionFile = join(outDir, "VERSION");

  // 缓存命中条件：二进制存在且 VERSION 记录的 fork commit 与当前一致。
  // fork 更新代码后 commit 变化 → 缓存失效，重新拷贝（产物本身由 fork 的
  // cargo 构建缓存负责新鲜度，需要强制重建时在 fork 内跑 cargo build）。
  const stampedVersion = await readFile(versionFile, "utf8").catch(() => null);
  if (forkCommit && stampedVersion?.trim() === forkCommit && existsSync(outBinary)) {
    console.log(`[prepare:phone-connect] 已就绪（fork=${forkCommit}），跳过：${outBinary}`);
    return;
  }

  const forkBinary = join(repo, "target", "release", phoneConnectBinaryFileName(targetKey));
  if (!existsSync(forkBinary)) {
    console.log(
      "[prepare:phone-connect] fork 无现成产物，构建 mc-daemon：cargo build --release -p mc-daemon",
    );
    runOrThrow("cargo", ["build", "--release", "-p", "mc-daemon"], repo);
  }
  const st = statSync(forkBinary);
  if (!st.isFile()) throw new Error(`fork 产物不是文件：${forkBinary}`);

  await rm(outDir, { force: true, recursive: true });
  await mkdir(outDir, { recursive: true });
  await copyFile(forkBinary, outBinary);
  if (!targetKey.startsWith("win32")) {
    await chmod(outBinary, 0o755);
    // macOS 未签名 arm64 会被内核拒绝执行：ad-hoc 签名（与 prepare:cli-proxy 同法）。
    if (target.os === "darwin") {
      runOrThrow("codesign", ["-s", "-", "--force", outBinary], outDir);
    }
  }
  await writeFile(versionFile, `${forkCommit ?? "unknown"}\n`, "utf8");
  console.log(`[prepare:phone-connect] 就绪：${outBinary}（fork=${forkCommit ?? "unknown"}）`);
}

try {
  await main();
} catch (error) {
  console.error(
    `[prepare:phone-connect] 失败：${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}
