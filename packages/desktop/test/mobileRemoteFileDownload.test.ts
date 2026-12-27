import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { ServiceCollection } from "@zcode/services";
import { createMemoryMobileRemoteControlStateStore } from "@zcode/services/node";
import type { MobileRemoteControlStateStore } from "@zcode/services/node";
import { createMobileRemoteControlRuntime } from "../src/host/mobileRemoteControlService.js";
import { createHostFileDownloadTicketStore } from "../src/host/mobileRemoteFileDownload.js";

const TOKEN_COOKIE = "zcode_lite_token";

const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

let webRoot: string;
let workspaceDir: string;
let outsideDir: string;

function createRuntime(stateStore?: MobileRemoteControlStateStore) {
  return createMobileRemoteControlRuntime({
    getServices: () => new ServiceCollection(),
    resolveWebRoot: () => webRoot,
    exposeServices: () => () => undefined,
    logger: silentLogger,
    logRpc: () => undefined,
    stateStore: stateStore ?? createMemoryMobileRemoteControlStateStore(),
    resolveTunnelBinaryPath: () => undefined,
  });
}

/** accessUrl 一定带 token，取出来给 Cookie 断言用。 */
function tokenOf(accessUrl: string | undefined): string {
  assert.ok(accessUrl, "accessUrl 缺失");
  const token = new URL(accessUrl).searchParams.get("token");
  assert.ok(token, "accessUrl 缺少 token");
  return token;
}

async function requestTicket(
  base: string,
  cookie: string,
  body: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(`${base}/api/host-file/download-ticket`, {
    method: "POST",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

async function fetchDownload(
  base: string,
  query: string,
  cookie?: string,
): Promise<Response> {
  return fetch(`${base}/api/host-file/download?${query}`, cookie ? { headers: { cookie } } : {});
}

before(async () => {
  // 手机端 Web 产物目录：服务启动要求存在 index.html，内容无关紧要。
  webRoot = await mkdtemp(join(tmpdir(), "zcode-dl-root-"));
  await writeFile(join(webRoot, "index.html"), "<!doctype html><title>mobile</title>");
  // 工作区内文件（含子目录与非 ASCII 文件名）+ 工作区外文件，覆盖白名单两类模式。
  workspaceDir = await mkdtemp(join(tmpdir(), "zcode-dl-ws-"));
  await mkdir(join(workspaceDir, "nested"), { recursive: true });
  await writeFile(join(workspaceDir, "inside.txt"), "inside-payload");
  await writeFile(join(workspaceDir, "nested", "nested.txt"), "nested-payload");
  await writeFile(join(workspaceDir, "报告.txt"), "chinese-content");
  outsideDir = await mkdtemp(join(tmpdir(), "zcode-dl-out-"));
  await writeFile(join(outsideDir, "outside.txt"), "outside-payload");
});

after(async () => {
  await rm(webRoot, { recursive: true, force: true });
  await rm(workspaceDir, { recursive: true, force: true });
  await rm(outsideDir, { recursive: true, force: true });
});

describe("host file download routes", () => {
  let runtime: ReturnType<typeof createRuntime>;
  let base: string;
  let cookie: string;

  before(async () => {
    runtime = createRuntime();
    const status = await runtime.service.start({ workspacePath: workspaceDir });
    assert.equal(status.state, "running");
    const port = status.port;
    assert.ok(port);
    base = `http://127.0.0.1:${port}`;
    cookie = `${TOKEN_COOKIE}=${tokenOf(status.accessUrl)}`;
  });

  after(() => {
    runtime.dispose();
  });

  it("ticket 模式：换票后流式下载工作区外文件，响应头齐全且可重复下载", async () => {
    // 工作区外的文件恰好覆盖「AI 发的」场景：ticket 模式不限制路径。
    const outsidePath = join(outsideDir, "outside.txt");
    const granted = await requestTicket(base, cookie, { path: outsidePath });
    assert.equal(granted.status, 200);
    assert.equal(granted.json.ok, true);
    assert.equal(granted.json.name, "outside.txt");
    assert.equal(granted.json.sizeBytes, Buffer.byteLength("outside-payload"));
    assert.ok(typeof granted.json.ticketId === "string" && granted.json.ticketId.length > 0);
    assert.ok((granted.json.expiresInMillis as number) > 0);

    const first = await fetchDownload(
      base,
      new URLSearchParams({ ticket: granted.json.ticketId as string }).toString(),
      cookie,
    );
    assert.equal(first.status, 200);
    assert.equal(await first.text(), "outside-payload");
    assert.equal(first.headers.get("content-type"), "application/octet-stream");
    assert.equal(first.headers.get("content-length"), String(Buffer.byteLength("outside-payload")));
    assert.equal(first.headers.get("x-content-type-options"), "nosniff");
    assert.equal(first.headers.get("cache-control"), "no-store");
    assert.match(first.headers.get("content-disposition") ?? "", /^attachment; filename="outside\.txt"/);
    assert.match(first.headers.get("content-disposition") ?? "", /filename\*=UTF-8''outside\.txt/);

    // consume 只刷新 LRU 不销毁：同一预览反复下载可用同一张票。
    const second = await fetchDownload(
      base,
      new URLSearchParams({ ticket: granted.json.ticketId as string }).toString(),
      cookie,
    );
    assert.equal(second.status, 200);
    assert.equal(await second.text(), "outside-payload");
  });

  it("workspace 模式：工作区内文件（含子目录）直接下载", async () => {
    const inside = await fetchDownload(
      base,
      new URLSearchParams({ workspacePath: workspaceDir, path: join(workspaceDir, "inside.txt") }).toString(),
      cookie,
    );
    assert.equal(inside.status, 200);
    assert.equal(await inside.text(), "inside-payload");
    assert.match(inside.headers.get("content-disposition") ?? "", /filename="inside\.txt"/);

    const nested = await fetchDownload(
      base,
      new URLSearchParams({
        workspacePath: workspaceDir,
        path: join(workspaceDir, "nested", "nested.txt"),
      }).toString(),
      cookie,
    );
    assert.equal(nested.status, 200);
    assert.equal(await nested.text(), "nested-payload");
  });

  it("workspace 模式：工作区外路径 403，伪造 workspacePath 根也被 403", async () => {
    const outside = await fetchDownload(
      base,
      new URLSearchParams({ workspacePath: workspaceDir, path: join(outsideDir, "outside.txt") }).toString(),
      cookie,
    );
    assert.equal(outside.status, 403);

    // 传 `/` 等任意目录充当工作区根不能绕过白名单：根必须 realpath 后命中已注册工作区。
    const forgedRoot = await fetchDownload(
      base,
      new URLSearchParams({ workspacePath: "/", path: join(workspaceDir, "inside.txt") }).toString(),
      cookie,
    );
    assert.equal(forgedRoot.status, 403);
  });

  it("workspace 模式：文件不存在 404（区别于越界 403）", async () => {
    const missing = await fetchDownload(
      base,
      new URLSearchParams({ workspacePath: workspaceDir, path: join(workspaceDir, "gone.txt") }).toString(),
      cookie,
    );
    assert.equal(missing.status, 404);
  });

  it("换票拒绝：远程会话 400 not_supported，相对路径 400，目录 400，缺失 404", async () => {
    const remote = await requestTicket(base, cookie, {
      path: join(workspaceDir, "inside.txt"),
      workspaceRemoteSessionId: "remote-1",
    });
    assert.equal(remote.status, 400);
    assert.equal(remote.json.ok, false);
    assert.equal(remote.json.errorCode, "not_supported");

    const relative = await requestTicket(base, cookie, { path: "relative/inside.txt" });
    assert.equal(relative.status, 400);
    assert.equal(relative.json.errorCode, "invalid_path");

    const directory = await requestTicket(base, cookie, { path: workspaceDir });
    assert.equal(directory.status, 400);
    assert.equal(directory.json.errorCode, "invalid_path");

    const missing = await requestTicket(base, cookie, {
      path: join(workspaceDir, "gone.txt"),
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.errorCode, "invalid_path");
  });

  it("非 ASCII 文件名：传统 filename 回退 download，filename* 保留中文名", async () => {
    const granted = await requestTicket(base, cookie, {
      path: join(workspaceDir, "报告.txt"),
    });
    assert.equal(granted.status, 200);
    assert.equal(granted.json.name, "报告.txt");

    const download = await fetchDownload(
      base,
      new URLSearchParams({ ticket: granted.json.ticketId as string }).toString(),
      cookie,
    );
    assert.equal(download.status, 200);
    const disposition = download.headers.get("content-disposition") ?? "";
    assert.match(disposition, /^attachment; filename="download"/);
    assert.ok(disposition.includes(encodeURIComponent("报告.txt")));
    assert.equal(await download.text(), "chinese-content");
  });

  it("未知与伪造 ticket 统一 404", async () => {
    const unknown = await fetchDownload(
      base,
      new URLSearchParams({ ticket: "00000000-0000-4000-8000-000000000000" }).toString(),
      cookie,
    );
    assert.equal(unknown.status, 404);

    const neither = await fetchDownload(base, "", cookie);
    assert.equal(neither.status, 400);
  });

  it("无 Cookie 无 token：换票与下载都被 401 拦截", async () => {
    const deniedTicket = await requestTicket(base, "", {
      path: join(workspaceDir, "inside.txt"),
    });
    assert.equal(deniedTicket.status, 401);
    const deniedDownload = await fetchDownload(
      base,
      new URLSearchParams({ workspacePath: workspaceDir, path: join(workspaceDir, "inside.txt") }).toString(),
    );
    assert.equal(deniedDownload.status, 401);
  });
});

describe("host file download listener lifecycle", () => {
  it("resetToken 重建监听后旧 ticket 随闭包作废", async () => {
    const stateStore = createMemoryMobileRemoteControlStateStore();
    const runtime = createRuntime(stateStore);
    try {
      const started = await runtime.service.start({ workspacePath: workspaceDir });
      const port = started.port;
      assert.ok(port);
      const oldCookie = `${TOKEN_COOKIE}=${tokenOf(started.accessUrl)}`;
      const granted = await requestTicket(`http://127.0.0.1:${port}`, oldCookie, {
        path: join(outsideDir, "outside.txt"),
      });
      assert.equal(granted.status, 200);

      const rotated = await runtime.service.resetToken();
      const newCookie = `${TOKEN_COOKIE}=${tokenOf(rotated.accessUrl)}`;
      // 新 token 是合法会话，但旧 ticket 不在重建后的表里：凭证不跨监听存活。
      const stale = await fetchDownload(
        `http://127.0.0.1:${port}`,
        new URLSearchParams({ ticket: granted.json.ticketId as string }).toString(),
        newCookie,
      );
      assert.equal(stale.status, 404);
    } finally {
      runtime.dispose();
    }
  });

  it("ticket 表 LRU：超上限淘汰最早一张，consume 刷新最近使用", async () => {
    const store = createHostFileDownloadTicketStore();
    const ids: string[] = [];
    for (let i = 0; i < 64; i += 1) {
      ids.push(store.issue(`file-${i}`, `file-${i}.txt`, i));
    }
    // 取用第一张后它变成最近使用：随后第 65 张挤掉的是第二张。
    assert.ok(store.consume(ids[0]));
    ids.push(store.issue("file-extra", "extra.txt", 64));
    assert.equal(store.consume(ids[1]), undefined);
    for (const id of [ids[0], ids[63], ids[64]]) {
      assert.ok(store.consume(id));
    }
    // 直接超出上限（未 consume 场景）同样只保留最近 64 张。
    const tight = createHostFileDownloadTicketStore();
    const overflow: string[] = [];
    for (let i = 0; i < 65; i += 1) overflow.push(tight.issue(`f-${i}`, "f.txt", i));
    assert.equal(tight.consume(overflow[0]), undefined);
    assert.ok(tight.consume(overflow[64]));
  });
});
