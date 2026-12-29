import { register } from "node:module";

try {
  register("tsx/esm", import.meta.url);
} catch {
  // 无 tsx（生产 / 打包产物）时忽略，按普通解析导入真实 worker。
}

await import("./tiny-image-worker.js");
