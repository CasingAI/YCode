#!/usr/bin/env node
// Web 产物浏览器基线门禁，规则见 docs/specs/web-browser-compatibility-baseline.md：
// 1) 所有 JS chunk 必须能被 esbuild 以 safari16.0/ios16.0 目标解析（存在无法降级的
//    语法时 esbuild 直接报错）；
// 2) 产物中不允许残留 Safari 16.4+ 才会被保留的语法（如 class static blocks `static{`）。
//    该模式出现即说明构建目标没有生效（如 Vite 升级后默认值变化、worker 目标丢失）；
// 3) 产物中不允许出现 iOS 16.0 的 JavaScriptCore 编译不了的正则构造：lookbehind 断言
//    （Safari 16.4+，解析/编译直接抛 "Invalid regular expression"）与 v flag（Safari 17+）。
//    检查覆盖正则字面量与 RegExp(...) 构造调用的静态字面量参数——构建器只转译语法、
//    不降级正则；本检查是 iOS 16.1 启动事故（@pierre/diffs 的 SPLIT_WITH_NEWLINES、
//    monaco 颜色正则、mdast email autolink 等）的回归防线。
// 用法：node scripts/check-web-browser-target.mjs [distDir]（默认 packages/web/dist/assets）
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const assetsDir = resolve(repoRoot, process.argv[2] ?? "packages/web/dist/assets");
const require = createRequire(import.meta.url);
const esbuild = require(join(repoRoot, "node_modules", "esbuild"));
const acorn = require(join(repoRoot, "node_modules", "acorn"));
const walk = require(join(repoRoot, "node_modules", "acorn-walk"));

const files = readdirSync(assetsDir).filter(
  (file) => /\.(js|mjs)$/.test(file) && !file.endsWith(".map"),
);
if (files.length === 0) {
  console.error(`[web-browser-target] 未找到产物：${assetsDir}（先执行 vite build）`);
  process.exit(1);
}

// Safari 16.4+ 才支持的语法特征：构建目标一旦没生效，esbuild 不会降级这些语法。
const targetOnlySyntaxPatterns = [{ name: "class static blocks", pattern: /static\{/ }];

// iOS 16.0 的 JavaScriptCore 编译不了的正则特征。
const LOOKBEHIND = /\(\?<[=!]/;
const V_FLAG = /(^|[^a-z])v([^a-z]|$)/;

function describeRegexFailure(source, pattern, flags) {
  if (LOOKBEHIND.test(pattern)) {
    return `${source}: 正则含 lookbehind 断言（iOS 16.0 编译即抛 SyntaxError）`;
  }
  if (V_FLAG.test(flags)) {
    return `${source}: 正则使用 v flag（Safari 17+）`;
  }
  return null;
}

function staticStringOf(node) {
  if (!node) return undefined;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (
    node.type === "TemplateLiteral" &&
    node.expressions.length === 0 &&
    node.quasis.length === 1
  ) {
    return node.quasis[0].value.cooked;
  }
  return undefined;
}

function checkRegexCompat(file, code, failures) {
  let ast;
  try {
    ast = acorn.parse(code, { ecmaVersion: "latest", sourceType: "module", locations: false });
  } catch (error) {
    failures.push(`${file}: acorn 无法解析（疑似非标准语法）— ${error.message}`);
    return;
  }
  walk.full(ast, (node) => {
    if (node.type === "RegExpLiteral" && node.regex) {
      const failure = describeRegexFailure(
        `${file}:${node.start}`,
        node.regex.pattern ?? "",
        node.regex.flags ?? "",
      );
      if (failure) failures.push(failure);
      return;
    }
    const isRegExpCall =
      (node.type === "CallExpression" || node.type === "NewExpression") &&
      node.callee?.type === "Identifier" &&
      node.callee.name === "RegExp";
    if (!isRegExpCall) return;
    const [patternArg, flagsArg] = node.arguments;
    const pattern = staticStringOf(patternArg);
    if (pattern === undefined) {
      // 拼接变量等动态 pattern 无法静态判定，由 spec 的源码约束兜底。
      return;
    }
    const failure = describeRegexFailure(
      `${file}:${node.start}`,
      pattern,
      staticStringOf(flagsArg) ?? "",
    );
    if (failure) failures.push(failure);
  });
}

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
  checkRegexCompat(file, code, failures);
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
