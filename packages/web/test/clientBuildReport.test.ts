import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  appendClientBuildParam,
  readClientBuildStamp,
} from "../src/connection/clientBuildReport.js";

const HERE = dirname(fileURLToPath(import.meta.url));

test("构建标记作为 build 查询参数附加到 ws URL，原有查询参数保留", () => {
  assert.equal(
    appendClientBuildParam("http://10.0.0.2:58059/ws", "2026-12-26T07:33:44.207Z"),
    "http://10.0.0.2:58059/ws?build=2026-12-26T07%3A33%3A44.207Z",
  );
  const withQuery = appendClientBuildParam("ws://host/ws?rtcId=abc", "stamp-1");
  const url = new URL(withQuery);
  assert.equal(url.searchParams.get("rtcId"), "abc");
  assert.equal(url.searchParams.get("build"), "stamp-1");
});

test("没有构建标记或 URL 非法时原样返回", () => {
  assert.equal(appendClientBuildParam("http://10.0.0.2:58059/ws", undefined), "http://10.0.0.2:58059/ws");
  assert.equal(appendClientBuildParam("http://10.0.0.2:58059/ws", "   "), "http://10.0.0.2:58059/ws");
  assert.equal(appendClientBuildParam("not a url", "stamp-1"), "not a url");
});

test("readClientBuildStamp 在无 window 环境返回 undefined，读取页面注入的 builtAt", () => {
  assert.equal(readClientBuildStamp(), undefined);
  const scope = globalThis as { window?: { __ZCODE_WEB_BUILD__?: { builtAt?: string } } };
  const previous = scope.window;
  try {
    scope.window = { __ZCODE_WEB_BUILD__: { builtAt: " 2026-12-26T07:33:44.207Z " } };
    assert.equal(readClientBuildStamp(), "2026-12-26T07:33:44.207Z");
    scope.window = { __ZCODE_WEB_BUILD__: {} };
    assert.equal(readClientBuildStamp(), undefined);
  } finally {
    scope.window = previous;
  }
});

test("web 入口把构建标记带到 /ws 握手（relay 的 /ws/remote 不附加）", () => {
  const mainSource = readFileSync(resolve(HERE, "../src/main.tsx"), "utf-8");
  assert.match(
    mainSource,
    /appendClientBuildParam\(`\$\{resolveDefaultWsOrigin\(\)\}\/ws`, readClientBuildStamp\(\)\)/,
    "默认 /ws 连接必须携带构建标记",
  );
  assert.match(
    mainSource,
    /`\$\{resolveDefaultWsOrigin\(\)\}\/ws\/remote\/\$\{remoteId\}`/,
    "官方 relay 路径保持原样，不附加构建标记",
  );
});
