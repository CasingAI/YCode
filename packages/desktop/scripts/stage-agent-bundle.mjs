// Agent bundle 的暂存动作：把 apps/zcode-cli/packages/cli/dist/zcode.cjs 放进
// bundled-agents/<平台>/glm，并写 meta；官方插件资产由 stage-official-plugins.mjs
// 在同一次动作里写回 glm/packages/。
//
// dev 与打包**必须**用同一份暂存实现。
// 只有打包链（prepare-agent-node-bundle.mjs）会暂存是不够的，dev 链
// （scripts/build-desktop-agent-cli.mjs）不会；而 dev 未打包时的 agent 二进制由
// desktopRuntimeEnv.ts 的 resolveBundledZCodeAgentBinaryPath() 解析，候选**只有**
// bundled-agents/，没有 cli/dist/。于是 dev 一直跑着上一次打包时留下的那份 ——
// 实测陈旧 3 天，任何 agent CLI 侧改动在 dev 里静默不生效，排查时会把「改动没生效」
// 误判成「代码没起作用」。两边共用这一份，dev 与打包不可能再各自漂移。
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  CLI_VERSION_SIDECAR_NAME,
  readCliVersionSidecar,
} from "../../../scripts/cli-version-sidecar.mjs";
import { stageOfficialPlugins } from "./stage-official-plugins.mjs";
import { HISTORY_READ_LANE_WORKER_BUNDLE_NAME } from "../../../apps/zcode-cli/packages/cli/scripts/history-read-lane-worker-bundle.mjs";
import { SQLITE_READ_LANE_WORKER_BUNDLE_NAME } from "../../../apps/zcode-cli/packages/cli/scripts/sqlite-read-lane-worker-bundle.mjs";
import { SANDBOX_WORKER_BUNDLE_NAME } from "../../../apps/zcode-cli/packages/cli/scripts/sandbox-worker-bundle.mjs";
import { TINY_IMAGE_WORKER_BUNDLE_NAME } from "../../../apps/zcode-cli/packages/cli/scripts/tiny-image-worker-bundle.mjs";

export const AGENT_BUNDLE_SOURCE_RELATIVE = "apps/zcode-cli/packages/cli/dist/zcode.cjs";

export function resolveAgentBundlePaths({ repoRoot, platformKey }) {
  const glmDir = resolve(repoRoot, "packages", "desktop", "bundled-agents", platformKey, "glm");
  return {
    cliBundlePath: resolve(repoRoot, AGENT_BUNDLE_SOURCE_RELATIVE),
    glmDir,
    stagedBundlePath: resolve(glmDir, "zcode.cjs"),
    stagedMetaPath: resolve(glmDir, ".node-bundle-meta.json"),
    stagedVersionSidecarPath: resolve(glmDir, CLI_VERSION_SIDECAR_NAME),
  };
}

/**
 * 本次暂存的构建来源（docs/specs/long-conversation-performance.md 产物来源记录）：
 * revision 取当前检出 HEAD 短哈希，dirty 标记工作区是否有未提交改动，入口摘要为
 * 源 bundle 内容 sha256 前缀。此刻的暂存动作即构建动作的落盘点，字段与本次复制的
 * bundle 同源；旧产物走同一次暂存时同样现算，不沿用任何历史 meta 内容。
 * git 不可用时 revision/dirty 记 "unknown"，只影响诊断字段、不阻断暂存。
 */
function resolveStagedBuildProvenance({ repoRoot, cliBundlePath }) {
  let buildCommitId = "unknown";
  let dirty = "unknown";
  try {
    buildCommitId =
      execSync("git rev-parse --short=8 HEAD", {
        cwd: repoRoot,
        stdio: ["ignore", "pipe", "ignore"],
      })
        .toString()
        .trim() || "unknown";
    const status = execSync("git status --porcelain=v1 -z", {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "ignore"],
    }).toString();
    dirty = status.length > 0 ? "true" : "false";
  } catch {
    // 保持 unknown：缺诊断字段不拒绝暂存。
  }
  const entrySha256 = createHash("sha256")
    .update(readFileSync(cliBundlePath))
    .digest("hex")
    .slice(0, 16);
  return { buildCommitId, dirty, entrySha256 };
}

/**
 * 干净重建 glm 目录再拷贝。清空是刻意的：electron-builder 整目录拷贝
 * bundled-agents/<平台>/glm → resources/glm，本地工作树里上一次构建残留的原生二进制
 * （zcode-agent / zcode-acp 等）和旧 meta 会被一并打进安装包（CI 干净检出不会有，本地会）。
 *
 * 清空与官方插件写回必须是同一个动作、同一个所有者：只放回 CLI 的话，Agent 的
 * filesystem seed 找不到任何官方插件源，会静默写空 bundled-marketplace.json
 * （官方插件 0 个、Browser Use 的 node_repl 不注册），且启动侧没有任何告警。
 */
export function stageAgentBundle({ repoRoot, platformKey, log = console.log }) {
  const { cliBundlePath, glmDir, stagedBundlePath, stagedMetaPath, stagedVersionSidecarPath } =
    resolveAgentBundlePaths({
      repoRoot,
      platformKey,
    });
  if (!existsSync(cliBundlePath)) {
    throw new Error(`[stage:agent-bundle] agent bundle 源产物不存在：${cliBundlePath}`);
  }
  const cliVersion = readCliVersionSidecar(dirname(cliBundlePath));
  if (!cliVersion) {
    throw new Error(
      `[stage:agent-bundle] CLI sidecar 不存在或版本非法：${dirname(cliBundlePath)}/${CLI_VERSION_SIDECAR_NAME}`,
    );
  }
  rmSync(glmDir, { recursive: true, force: true });
  mkdirSync(glmDir, { recursive: true });
  copyFileSync(cliBundlePath, stagedBundlePath);
  copyFileSync(resolve(dirname(cliBundlePath), CLI_VERSION_SIDECAR_NAME), stagedVersionSidecarPath);
  // 引擎 wasm 与 bundle 同级分发：zcode.cjs 的定位函数读 glm/quickjs.wasm，不能依赖 import.meta.url。
  const quickjsWasmSource = resolve(dirname(cliBundlePath), "quickjs.wasm");
  if (!existsSync(quickjsWasmSource)) {
    throw new Error(`[stage:agent-bundle] 引擎 wasm 缺失：${quickjsWasmSource}`);
  }
  copyFileSync(quickjsWasmSource, resolve(glmDir, "quickjs.wasm"));
  // History 只读旁路工作线程与 bundle 同级：zcode.cjs 不能靠 import.meta.url 找 sibling。
  const historyWorkerSource = resolve(dirname(cliBundlePath), HISTORY_READ_LANE_WORKER_BUNDLE_NAME);
  if (!existsSync(historyWorkerSource)) {
    throw new Error(`[stage:agent-bundle] History 只读旁路工作线程缺失：${historyWorkerSource}`);
  }
  copyFileSync(historyWorkerSource, resolve(glmDir, HISTORY_READ_LANE_WORKER_BUNDLE_NAME));
  // SQLite 查询 worker 与 CJS bundle 同级，否则 Sandbox 的宿主查询不能启动线程。
  const sqliteWorkerSource = resolve(dirname(cliBundlePath), SQLITE_READ_LANE_WORKER_BUNDLE_NAME);
  if (!existsSync(sqliteWorkerSource)) {
    throw new Error(`[stage:agent-bundle] SQLite 只读查询工作线程缺失：${sqliteWorkerSource}`);
  }
  copyFileSync(sqliteWorkerSource, resolve(glmDir, SQLITE_READ_LANE_WORKER_BUNDLE_NAME));
  // 沙盒 QuickJS 常驻 Worker 与 CJS bundle 同级；缺它 Sandbox 启动即显式失败。
  const sandboxWorkerSource = resolve(dirname(cliBundlePath), SANDBOX_WORKER_BUNDLE_NAME);
  if (!existsSync(sandboxWorkerSource)) {
    throw new Error(`[stage:agent-bundle] 沙盒 QuickJS Worker 缺失：${sandboxWorkerSource}`);
  }
  copyFileSync(sandboxWorkerSource, resolve(glmDir, SANDBOX_WORKER_BUNDLE_NAME));
  // TinyImage 图片工作线程与 CJS bundle 同级；缺它 TinyImage 初始化即显式失败。
  const tinyImageWorkerSource = resolve(dirname(cliBundlePath), TINY_IMAGE_WORKER_BUNDLE_NAME);
  if (!existsSync(tinyImageWorkerSource)) {
    throw new Error(`[stage:agent-bundle] TinyImage 图片工作线程缺失：${tinyImageWorkerSource}`);
  }
  copyFileSync(tinyImageWorkerSource, resolve(glmDir, TINY_IMAGE_WORKER_BUNDLE_NAME));
  const provenance = resolveStagedBuildProvenance({ repoRoot, cliBundlePath });
  const meta = {
    runtime: "electron-node",
    entry: "zcode.cjs",
    platform: platformKey,
    source: AGENT_BUNDLE_SOURCE_RELATIVE,
    cliVersion,
    ...provenance,
    stagedAt: new Date().toISOString(),
  };
  writeFileSync(stagedMetaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  stageOfficialPlugins({ repoRoot, glmDir, log });
  log(
    `[stage:agent-bundle] staged ${stagedBundlePath} cliVersion=${cliVersion} commit=${provenance.buildCommitId} dirty=${provenance.dirty}`,
  );
  return { stagedBundlePath, stagedMetaPath, stagedVersionSidecarPath, cliVersion };
}
