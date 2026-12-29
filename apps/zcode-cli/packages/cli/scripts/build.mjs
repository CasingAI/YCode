import { chmod, readFile, rm } from "node:fs/promises";
import { readThirdPartyNotices, stageThirdPartyNotices } from "../../../../../scripts/third-party-notices.mjs";
import { basename, dirname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { stageBuiltinProviderConfig } from "../../../../../scripts/builtin-provider-config.mjs";
import { bumpPackageVersion } from "../../../../../packages/desktop/scripts/bump-build-version.mjs";
import { writeCliVersionSidecar } from "../../../../../scripts/cli-version-sidecar.mjs";
import {
  QUICKJS_WASM_BANNER,
  createQuickjsWasmPlugin,
  resolveQuickjsWasmSource,
  stageQuickjsWasm,
} from "./quickjs-wasm-bundle.mjs";
import {
  HISTORY_READ_LANE_WORKER_BANNER,
  buildHistoryReadLaneWorker,
} from "./history-read-lane-worker-bundle.mjs";
import {
  SQLITE_READ_LANE_WORKER_BANNER,
  buildSqliteReadLaneWorker,
} from "./sqlite-read-lane-worker-bundle.mjs";
import {
  SANDBOX_WORKER_BANNER,
  buildSandboxWorker,
} from "./sandbox-worker-bundle.mjs";
import { TINY_IMAGE_WORKER_BANNER, buildTinyImageWorker } from "./tiny-image-worker-bundle.mjs";

const cliRoot = resolve(import.meta.dirname, "..");
const projectRoot = resolve(cliRoot, "../..");
const executableFileMode = 0o755;
const packageJsonFile = "package.json";
const rootPackageVersionError = "Root package.json must define a non-empty string version.";
const desktopAgentBuildFlag = "--desktop-agent";
export const resolveBuildExternal = () => ["@zcode/tui", "playwright-core", "koffi"];

export const readZodBuildVersion = async () => {
  const sharedPackage = JSON.parse(
    await readFile(resolve(projectRoot, "../../packages/shared/package.json"), "utf8"),
  );
  const version = sharedPackage.dependencies?.zod;
  if (typeof version !== "string" || !/^4\.\d+\.\d+$/.test(version)) {
    throw new Error("packages/shared must pin one exact Zod v4 version.");
  }
  return version;
};

async function readZodPackage(file, cache) {
  for (
    let directory = dirname(file);
    directory !== dirname(directory);
    directory = dirname(directory)
  ) {
    if (basename(directory) !== "zod") continue;
    if (!cache.has(directory)) {
      cache.set(
        directory,
        readFile(resolve(directory, "package.json"), "utf8").then((text) => {
          const manifest = JSON.parse(text);
          if (manifest.name !== "zod" || typeof manifest.version !== "string") {
            throw new Error(`Invalid Zod package metadata: ${directory}`);
          }
          return { root: directory, version: manifest.version };
        }),
      );
    }
    return cache.get(directory);
  }
  return undefined;
}

function assertZodVersion(pkg, expectedV4Version) {
  if (pkg.version.startsWith("4.") && pkg.version !== expectedV4Version) {
    throw new Error(`Expected Zod v4 ${expectedV4Version}, found ${pkg.version}: ${pkg.root}`);
  }
}

export async function assertZodBundleIdentity(metafile, { workingDirectory, expectedV4Version }) {
  if (!metafile) throw new Error("Zod bundle validation requires an esbuild metafile.");
  const packages = new Map();
  const cache = new Map();
  for (const input of Object.keys(metafile.inputs)) {
    if (!/(?:^|[/\\])zod[/\\]/.test(input)) continue;
    const pkg = await readZodPackage(resolve(workingDirectory, input), cache);
    if (!pkg) continue;
    assertZodVersion(pkg, expectedV4Version);
    const previous = packages.get(pkg.version);
    if (previous && previous !== pkg.root) {
      throw new Error(`Duplicate Zod ${pkg.version} in bundle: ${previous}, ${pkg.root}`);
    }
    packages.set(pkg.version, pkg.root);
  }
}

export function createZodDedupePlugin({ expectedV4Version }) {
  return {
    name: "zcode-zod-dedupe",
    setup(builder) {
      const packages = new Map();
      const cache = new Map();
      // hoisted 安装可能给多个消费者留下字节相同、路径不同的 Zod。
      // 必须先按原消费者解析版本和 exports，再归并安装根，不能把 v3 alias 成 v4。
      builder.onResolve({ filter: /^zod(?:\/|$)/ }, async (args) => {
        if (args.pluginData?.zcodeZodResolving) return;
        const resolved = await builder.resolve(args.path, {
          importer: args.importer,
          resolveDir: args.resolveDir,
          kind: args.kind,
          pluginData: { zcodeZodResolving: true },
        });
        if (resolved.errors.length || resolved.external) return resolved;
        const pkg = await readZodPackage(resolved.path, cache);
        if (!pkg) throw new Error(`Cannot identify resolved Zod package: ${resolved.path}`);
        assertZodVersion(pkg, expectedV4Version);
        if (!packages.has(pkg.version)) packages.set(pkg.version, pkg.root);
        return {
          ...resolved,
          // 保留 exports 已选出的子入口和 .js/.cjs，不能再用 require.resolve 改写条件。
          path: resolve(packages.get(pkg.version), relative(pkg.root, resolved.path)),
          pluginData: args.pluginData,
        };
      });
      builder.onEnd(async (result) => {
        if (result.errors.length) return;
        await assertZodBundleIdentity(result.metafile, {
          workingDirectory: builder.initialOptions.absWorkingDir ?? process.cwd(),
          expectedV4Version,
        });
      });
    },
  };
}

export const readRootPackageVersion = async ({ root = projectRoot } = {}) => {
  const packageJson = JSON.parse(await readFile(resolve(root, packageJsonFile), "utf8"));

  if (typeof packageJson.version !== "string" || packageJson.version.trim() === "") {
    throw new Error(rootPackageVersionError);
  }

  return packageJson.version;
};

export const resolveBuildOptions = (args = [], env = process.env) => {
  const desktopAgent = args.includes(desktopAgentBuildFlag);
  const e2eCoverage = env.ZCODE_E2E_COVERAGE === "1";

  return {
    desktopAgent,
    // 仅预编译启动与安装包准备打开此开关：dev 每次全量编 CLI 不应把版本文件写脏。
    bumpPatch: desktopAgent && env.ZCODE_BUMP_CLI_VERSION === "1",
    // desktop-agent 正常发布仍需压缩且不携带 map；E2E coverage
    // 专用构建必须保留原始符号和 source map，c8 才能回映到各 package 的 TS 源码。
    minify: desktopAgent && !e2eCoverage,
    sourcemap: e2eCoverage || !desktopAgent,
  };
};

export const resolveBuildAliases = ({
  cliDirectory = cliRoot,
  rootDirectory = projectRoot,
} = {}) => ({
  "@zcode/shared-types": resolve(cliDirectory, "../shared-types/dist/index.js"),
  // plugin-host 启动只需这些独立入口，不能经通用 alias 重新求值 shared 总入口。
  "@zcode/shared/runtime-env": resolve(rootDirectory, "../../packages/shared/src/runtimeEnv.ts"),
  "@zcode/shared/mcp": resolve(rootDirectory, "../../packages/shared/src/mcp.ts"),
  "@zcode/shared/runtime-tool-runtime": resolve(
    rootDirectory,
    "../../packages/shared/src/runtime-tool-runtime.ts",
  ),
  // esbuild alias 按前缀改写导入路径。所有 shared subpath 必须在通用入口前精确声明，
  // 否则会被错误解析为 `src/index.ts/<subpath>` 并让 Desktop agent/SEA 打包失败。
  "@zcode/shared/zcode-protocol-v4": resolve(
    rootDirectory,
    "../../packages/shared/src/zcode-protocol-v4/index.ts",
  ),
  // ModelSelection schema 改为 shared 单一事实源后新增了本子路径引用。
  // esbuild alias 按前缀改写；若不在通用入口前精确声明，会错误拼到
  // `src/index.ts/model-selection`，导致 Desktop agent 打包失败。
  "@zcode/shared/model-selection": resolve(
    rootDirectory,
    "../../packages/shared/src/model-selection.ts",
  ),
  // 共享 Model Schema 新增的子路径不能被通用 alias 拼到 index.ts 后面。
  // esbuild 的 alias 会以前缀改写：ChatGPT Plan 独立子路径须排在 shared 总入口之前。
  "@zcode/shared/chatgpt-plan": resolve(rootDirectory, "../../packages/shared/src/chatgpt-plan.ts"),
  "@zcode/shared/model-config": resolve(rootDirectory, "../../packages/shared/src/model-config.ts"),
  // 修复：shared 总入口 alias 会把新子路径拼到 index.ts 后，必须显式映射公开入口。
  "@zcode/shared/chatgpt-plan": resolve(rootDirectory, "../../packages/shared/src/chatgpt-plan.ts"),
  // 进程异常边界在 bootstrap 之前使用该轻量契约，不能落入 shared 的通用前缀 alias。
  "@zcode/shared/process-diagnostic": resolve(
    rootDirectory,
    "../../packages/shared/src/process-diagnostic.ts",
  ),
  "@zcode/shared/config-schema": resolve(
    rootDirectory,
    "../../packages/shared/src/config-schema.ts",
  ),
  // workspace ignore 子路径同样必须精确映射；漏声明会被拼成
  // `src/index.ts/workspaceFileIgnore` 导致 CLI/Desktop agent 打包失败。
  "@zcode/shared/workspaceFileIgnore": resolve(
    rootDirectory,
    "../../packages/shared/src/workspaceFileIgnore.ts",
  ),
  "@zcode/shared/workspace-hook-discovery": resolve(
    rootDirectory,
    "../../packages/shared/src/workspace-hook-discovery.ts",
  ),
  // review controller 直连 WorkspaceHookMutationError 需要本精确
  // alias（esbuild 前缀改写规则同上，漏声明会在 Desktop agent/SEA 打包失败）。
  "@zcode/shared/workspace-hook-mutation": resolve(
    rootDirectory,
    "../../packages/shared/src/workspace-hook-mutation.ts",
  ),
  // verdict 直连 import 需要本精确 alias；漏声明会被通用
  // "@zcode/shared" 前缀改写成 `src/index.ts/workspace-hook-review-monotonicity`，
  // Desktop agent/SEA 打包直接失败。
  "@zcode/shared/workspace-hook-review-monotonicity": resolve(
    rootDirectory,
    "../../packages/shared/src/workspace-hook-review-monotonicity.ts",
  ),
  // trust store 文件 schema 单源下沉后的新 subpath；漏声明会被通用
  // "@zcode/shared" 前缀改写成 `src/index.ts/workspace-hook-trust-store-file`，
  // Desktop agent/SEA 打包失败（同上两类既有规则）。
  "@zcode/shared/workspace-hook-trust-store-file": resolve(
    rootDirectory,
    "../../packages/shared/src/workspace-hook-trust-store-file.ts",
  ),
  "@zcode/shared/zcodeEndpoint": resolve(
    rootDirectory,
    "../../packages/shared/src/zcodeEndpoint.ts",
  ),
  // 进程调度优先级是独立轻量契约（exports 指向 src/node/processPriority.ts）；
  // 漏声明会被通用 "@zcode/shared" 前缀改写成 `src/index.ts/process-priority`，
  // CLI/Desktop agent/SEA 打包全部失败。
  "@zcode/shared/process-priority": resolve(
    rootDirectory,
    "../../packages/shared/src/node/processPriority.ts",
  ),
  // bash-readonly 策略下沉到 shared 子目录后新增的子路径入口；esbuild 前缀
  // 改写规则同上，漏声明会被 "@zcode/shared/node" 拼成 `src/node.ts/<subpath>`
  // （node.ts 是文件不是目录），Desktop agent 打包直接失败。
  "@zcode/shared/node/bash-readonly": resolve(
    rootDirectory,
    "../../packages/shared/src/node/bash-readonly/index.ts",
  ),
  "@zcode/shared/node": resolve(rootDirectory, "../../packages/shared/src/node.ts"),
  "@zcode/shared": resolve(rootDirectory, "../../packages/shared/src/index.ts"),
  "@zcode/core": resolve(cliDirectory, "../core/dist/index.js"),
});

export const buildCli = async ({
  cliDirectory = cliRoot,
  rootDirectory = projectRoot,
  minify = false,
  sourcemap = true,
  bumpPatch = false,
  env = process.env,
  version,
} = {}) => {
  // 必须先递增再读版本。默认参数里启动的 read 会抢在写盘前拍下旧号，sidecar 就会和产物脱节。
  if (bumpPatch) {
    bumpPackageVersion(resolve(rootDirectory, packageJsonFile));
  }
  const cliVersion = await (version ?? readRootPackageVersion({ root: rootDirectory }));
  const outfile = resolve(cliDirectory, "dist/zcode.cjs");
  const sourcemapFile = `${outfile}.map`;
  const notices = await readThirdPartyNotices(resolve(rootDirectory, "../.."));

  await stageBuiltinProviderConfig({
    root: resolve(rootDirectory, "../.."),
    directory: resolve(cliDirectory, "dist/provider"),
    env,
  });

  await build({
    banner: {
      // SEA 与普通 CLI 共用入口；声明必须在 Agent 初始化和原生资源解压前可独立读取。
      js: `#!/usr/bin/env node\n"use strict";\nif (process.argv.length === 3 && process.argv[2] === "--licenses") { const sea = require("node:sea"); const nodeNotice = sea.isSea() ? "\\n\\n## Bundled Node.js runtime\\n\\n" + sea.getAsset("zcode-node-license", "utf8") : ""; process.stdout.write(${JSON.stringify(notices.toString("utf8"))} + nodeNotice, () => process.exit(0)); } else {${QUICKJS_WASM_BANNER}${HISTORY_READ_LANE_WORKER_BANNER}${SQLITE_READ_LANE_WORKER_BANNER}${SANDBOX_WORKER_BANNER}${TINY_IMAGE_WORKER_BANNER}`,
    },
    footer: { js: "}" },
    bundle: true,
    define: {
      __CLI_VERSION__: JSON.stringify(cliVersion),
    },
    entryPoints: [resolve(cliDirectory, "src/main.ts")],
    // Ink 7 and yoga-layout use top-level await, so the CJS CLI bundle loads the TUI
    // through Node's native dynamic import path instead of forcing esbuild to lower it.
    // playwright-core 依赖运行时 package assets 与 require.resolve，相比内联 bundle 必须保持外置。
    // managed headless adapter 只在显式 --browser-use=headless 时延迟加载，不影响 app-server/普通 CLI。
    // koffi 会按当前平台动态 require 原生 `.node` 文件；内联会让 esbuild 遍历所有
    // 平台产物并直接报 "No loader is configured for .node"。运行时仍从依赖包加载，
    // SEA 资源由 build-sea 的 native asset 收集阶段单独处理。
    external: resolveBuildExternal(),
    format: "cjs",
    // 桌面 app 集成只内置 zcode.cjs，旧 desktop-agent 构建复用 CLI 调试产物，
    // 未压缩且会留下指向未随包复制的 sourcemap。桌面 agent 模式压缩 JS，同时保留
    // 函数/类名，避免依赖 name 的诊断与注册逻辑被 esbuild 标识符压缩影响。
    keepNames: minify,
    legalComments: "none",
    logLevel: "info",
    minify,
    metafile: true,
    plugins: [createZodDedupePlugin({ expectedV4Version: await readZodBuildVersion() }), createQuickjsWasmPlugin()],
    outfile,
    platform: "node",
    sourcemap,
    // target 取所有承载运行时里最低的 Node 版本：桌面用 Electron 内置 Node 24，
    // 远端 SSH 复用已部署的独立 Node v22.16 跑同一份 zcode.cjs。降到 node22 保证这份产物
    // 在两端都不会用到目标运行时不支持的语法/特性。
    target: "node22",
    alias: resolveBuildAliases({ cliDirectory, rootDirectory }),
  });

  if (!sourcemap) {
    await rm(sourcemapFile, { force: true });
  }

  await chmod(outfile, executableFileMode);
  // 引擎 wasm 随产物分发：bundle 定位函数读同级 quickjs.wasm，不能依赖 import.meta.url。
  await stageQuickjsWasm({
    sourcePath: resolveQuickjsWasmSource({ cliDirectory }),
    targetDir: dirname(outfile),
  });
  // History 只读旁路工作线程：zcode.cjs 单文件里 import.meta 是空对象，必须同级独立产物。
  await buildHistoryReadLaneWorker({
    cliDirectory,
    minify,
    sourcemap,
  });
  // 沙盒只读 SQLite 查询工作线程：同上，必须同级独立产物。
  await buildSqliteReadLaneWorker({
    cliDirectory,
    minify,
    sourcemap,
  });
  // 沙盒 QuickJS Worker：每会话常驻，承载 VM / 定时器 / LocalStorage 活态。
  await buildSandboxWorker({
    cliDirectory,
    minify,
    sourcemap,
  });
  // 沙盒 TinyImage 图片工作线程：内嵌 OCR 模型与编解码 WASM，懒启动、进程内共享。
  await buildTinyImageWorker({
    cliDirectory,
    minify,
    sourcemap,
  });
  writeCliVersionSidecar(resolve(cliDirectory, "dist"), cliVersion);
  await stageThirdPartyNotices(resolve(cliDirectory, "dist"), resolve(rootDirectory, "../.."));
};

const entryPath = process.argv[1];
if (entryPath && import.meta.url === pathToFileURL(entryPath).href) {
  await buildCli(resolveBuildOptions(process.argv.slice(2)));
}
