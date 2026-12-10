/**
 * History 只读旁路工作线程引导入口（编译产物与真实 worker 同目录）。
 *
 * 源码测试（tsx）下真实 worker 的静态导入链会进入 `@zcode/shared` 的源码子入口，
 * 其中 `.js` 说明符需要映射到 `.ts` 文件。工作线程不继承父进程的 `--import tsx`，
 * 给线程透传该参数实测也无法恢复映射（Node 24 下 tsx 的 --import 只对主线程生效，
 * 且 register 直接注册会被 tsx 拒绝）。先在本文件里自注册 tsx 转换器、再动态导入
 * 真实 worker，是已对照验证可行的入口形态；生产环境没有 tsx 时注册失败即忽略，
 * 后续走无加载器的普通解析，行为与此前一致。
 * 见 docs/specs/session-history-tools.md。
 */
import { register } from "node:module";

try {
  register("tsx/esm", import.meta.url);
} catch {
  // 无 tsx（如生产 / 打包产物）时忽略：后续按普通解析导入真实 worker。
}

await import("./history-read-lane-worker.js");
