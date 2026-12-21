#!/usr/bin/env node
// Web 产物浏览器基线门禁，规则见 docs/specs/web-browser-compatibility-baseline.md：
// 1) 所有 JS chunk 必须能被 esbuild 以 safari16.0/ios16.0 目标解析（存在无法降级的
//    语法时 esbuild 直接报错，例如个别正则特性）；
// 2) 产物中不允许残留 Safari 16.4+ 才会被保留的语法（如 class static blocks `static{`）。
//    该模式出现即说明构建目标没有生效（如 Vite 升级后默认值变化、worker 目标丢失）。
// 用法：node scripts/check-web-browser-target.mjs [distDir]（默认 packages/web/dist/assets）
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const assetsDir = resolve(repoRoot, process.argv[2] ?? "packages/web/dist/assets");
const require = createRequire(import.meta.url);
const esbuild = require(join(repoRoot, "node_modules", "esbuild"));

const files = readdirSync(assetsDir).filter(
  (file) => /\.(js|mjs)$/.test(file) && !file.endsWith(".map"),
);
if (files.length === 0) {
  console.error(`[web-browser-target] 未找到产物：${assetsDir}（先执行 vite build）`);
  process.exit(1);
}

// Safari 16.4+ 才支持的语法特征：构建目标一旦没生效，esbuild 不会降级这些语法。
const targetOnlySyntaxPatterns = [{ name: "class static blocks", pattern: /static\{/ }];

const failures = [];
let checked = 0;
for (const file of files) {
  const code = readFileSync(join(assetsDir, file), "utf8");
  checked++;
  for (const { name, pattern } of targetOnlySyntaxPatterns) {
    if (pattern.test(code)) {
      failures.push(`${file}: 含 ${name}（构建目标未生效）`);
    }
  }
  try {
    esbuild.transformSync(code, {
      loader: "js",
      target: ["safari16.0", "ios16.0"],
      minify: false,
      legalComments: "none",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failures.push(
      `${file}: 无法以 safari16.0 目标解析 — ${message.split("\n").slice(0, 3).join(" ")}`,
    );
  }
}

if (failures.length > 0) {
  console.error(`[web-browser-target] ${failures.length} 个产物不符合 Safari/iOS 16.0 基线：`);
  for (const failure of failures.slice(0, 20)) {
    console.error(`  - ${failure}`);
  }
  process.exit(1);
}
console.log(`[web-browser-target] OK：${checked} 个 chunk 均符合 Safari/iOS 16.0 基线`);
