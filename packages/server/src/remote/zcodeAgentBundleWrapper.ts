// 远端 ZCode Agent 以「独立 node + 编译产物 zcode.cjs」的形态运行，而不是各平台内嵌 node 的原生二进制。
// 远端部署时本来就有一份独立 node（用于跑 zcode-server.cjs），agent 复用它执行 zcode.cjs 即可。
//
// 部署布局：把 zcode.cjs 放到 agents/<provider>/zcode.cjs，再写一个同名 wrapper —— 就是 resolver
// 期望找到的可执行入口（如 agents/glm/zcode-agent）—— 由它用远端 node 执行 zcode.cjs。
// 这样 provider runtime resolver 不需要区分原生/JS，照旧找 zcode-agent 这个可执行文件即可。
// 开发态与生产态共用同一份 wrapper 语义。

export const REMOTE_AGENT_BUNDLE_NAME = "zcode.cjs";
/** 必须与 cli/scripts/history-read-lane-worker-bundle.mjs 的文件名一致。 */
export const REMOTE_AGENT_HISTORY_WORKER_NAME = "history-read-lane-worker.cjs";
/** 必须与 cli/scripts/sqlite-read-lane-worker-bundle.mjs 的文件名一致。 */
export const REMOTE_AGENT_SQLITE_WORKER_NAME = "sqlite-read-lane-worker.cjs";
/** 必须与 cli/scripts/sandbox-worker-bundle.mjs 的文件名一致。 */
export const REMOTE_AGENT_SANDBOX_WORKER_NAME = "sandbox-worker.cjs";
/** 必须与 cli/scripts/tiny-image-worker-bundle.mjs 的文件名一致。 */
export const REMOTE_AGENT_TINY_IMAGE_WORKER_NAME = "tiny-image-worker.cjs";
/** 必须与 cli/scripts/quickjs-wasm-bundle.mjs 的文件名一致。 */
export const REMOTE_AGENT_QUICKJS_WASM_NAME = "quickjs.wasm";

export function buildRemoteAgentBundleWrapper(runtimeResourceDir: string): string {
  return [
    "#!/bin/sh",
    "set -eu",
    // 远端运行时根随 YCode 私有目录，与官方 ZCode 的 ~/.zcode/server 互不影响。
    'runtime_root="${ZCODE_SERVER_RUNTIME_ROOT:-$HOME/.ycode/server}"',
    `exec "$runtime_root/node" "$HOME/.ycode/server/agents/${runtimeResourceDir}/${REMOTE_AGENT_BUNDLE_NAME}" "$@"`,
    "",
  ].join("\n");
}

export function isRemoteAgentBundleWrapperCurrent(
  content: string,
  runtimeResourceDir: string,
): boolean {
  return content.replace(/\r\n/g, "\n") === buildRemoteAgentBundleWrapper(runtimeResourceDir);
}
