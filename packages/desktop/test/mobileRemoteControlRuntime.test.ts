import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { WebSocket } from "ws";
import { ServiceCollection } from "@zcode/services";
import type { MobileRemoteControlStatus, PublicTunnelCreateParams } from "@zcode/services";
import { createMemoryMobileRemoteControlStateStore } from "@zcode/services/node";
import { createMobileRemoteControlRuntime } from "../src/host/mobileRemoteControlService.js";
import type { MobileRemoteControlRuntimeOptions } from "../src/host/mobileRemoteControlService.js";
import type { MobileRemoteControlStateStore } from "@zcode/services/node";

const TOKEN_COOKIE = "zcode_lite_token";
const RTC_ID = "6f1d2c3a-4b5e-4f60-8a7b-9c0d1e2f3a4b";

let webRoot: string;

const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

function createDeferred(): { promise: Promise<void>; resolve: () => void; reject: () => void } {
  let resolve: () => void = () => undefined;
  let reject: () => void = () => undefined;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface RuntimeHarnessOptions {
  webRoot?: string | undefined;
  stateStore?: MobileRemoteControlStateStore;
  startPublicTunnel?: MobileRemoteControlRuntimeOptions["startPublicTunnel"];
  verifyNamedPublicUrl?: MobileRemoteControlRuntimeOptions["verifyNamedPublicUrl"];
  webRtcPeerFactory?: MobileRemoteControlRuntimeOptions["webRtcPeerFactory"];
}

function createRuntime(options: RuntimeHarnessOptions = {}) {
  return createMobileRemoteControlRuntime({
    getServices: () => new ServiceCollection(),
    resolveWebRoot: () => ("webRoot" in options ? options.webRoot : webRoot),
    // 真机上是 Host 的 attachment overrides；这里只验证连接被建立与释放。
    exposeServices: () => () => undefined,
    logger: silentLogger,
    logRpc: () => undefined,
    // 默认注入内存落盘，任何用例都不许碰真实数据目录。
    stateStore: options.stateStore ?? createMemoryMobileRemoteControlStateStore(),
    // 默认没有内置 cloudflared：公网链接相关用例另开文件单独覆盖。
    resolveTunnelBinaryPath: () => undefined,
    ...(options.startPublicTunnel ? { startPublicTunnel: options.startPublicTunnel } : {}),
    ...(options.verifyNamedPublicUrl
      ? { verifyNamedPublicUrl: options.verifyNamedPublicUrl }
      : {}),
    ...(options.webRtcPeerFactory ? { webRtcPeerFactory: options.webRtcPeerFactory } : {}),
  });
}

/** 轮询等待状态满足条件；远控状态由异步连接事件驱动，不能用同步断言。 */
async function waitForStatus(
  runtime: { service: { getStatus(): Promise<MobileRemoteControlStatus> } },
  predicate: (status: MobileRemoteControlStatus) => boolean,
  timeoutMs = 5000,
): Promise<MobileRemoteControlStatus> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = await runtime.service.getStatus();
    if (predicate(status)) return status;
    if (Date.now() > deadline) {
      throw new Error(`timeout waiting for status, last=${JSON.stringify(status)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("operation timed out")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function connectWebSocket(url: string, cookieToken: string): Promise<WebSocket> {
  return new Promise<WebSocket>((resolve, reject) => {
    const socket = new WebSocket(url, {
      headers: { cookie: `${TOKEN_COOKIE}=${cookieToken}` },
    });
    socket.once("open", () => resolve(socket));
    socket.once("unexpected-response", (_request, response) => {
      reject(new Error(`handshake rejected: ${response.statusCode}`));
    });
    socket.once("error", reject);
  });
}

/**
 * 断言连接不会保持可用。
 *
 * 升级可能在 admission 检查前完成，因此"先 open 再被立刻关闭"也是合格结果；
 * 只有连接一直活着才算失败。
 */
function expectWebSocketRejected(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 5000,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const socket = new WebSocket(url, { headers });
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.terminate();
      reject(new Error(`socket stayed open: ${url}`));
    }, timeoutMs);
    socket.once("open", () => {
      // 等待随后由服务端 admission 触发的 close；不在这里放行。
    });
    socket.once("close", finish);
    socket.once("error", finish);
    socket.once("unexpected-response", (_request, response) => {
      response.resume();
      finish();
    });
  });
}

/** accessUrl 一定带 token，取出来给 401/200 断言用。 */
function tokenOf(accessUrl: string | undefined): string {
  assert.ok(accessUrl, "accessUrl 缺失");
  const token = new URL(accessUrl).searchParams.get("token");
  assert.ok(token, "accessUrl 缺少 token");
  return token;
}

before(async () => {
  webRoot = await mkdtemp(join(tmpdir(), "zcode-mobile-root-"));
  await writeFile(join(webRoot, "index.html"), "<!doctype html><title>mobile</title>");
});

after(async () => {
  await rm(webRoot, { recursive: true, force: true });
});

describe("mobile remote control runtime", () => {
  it("未构建 web 产物时进入 error 且不监听端口", async () => {
    const runtime = createRuntime({ webRoot: join(webRoot, "does-not-exist") });
    try {
      const status = await runtime.service.start();
      assert.equal(status.state, "error");
      assert.equal(status.errorCode, "web-root-missing");
      assert.equal(status.port, undefined);
      assert.equal(status.accessUrl, undefined);
      // 没开成功就不能落成"已启用"，否则下次启动会一直重试一个必然失败的动作。
      assert.equal(status.enabled, false);
    } finally {
      runtime.dispose();
    }
  });

  it("没有 Host services 时返回 error", async () => {
    const runtime = createMobileRemoteControlRuntime({
      getServices: () => null,
      resolveWebRoot: () => webRoot,
      exposeServices: () => () => undefined,
      logger: silentLogger,
      logRpc: () => undefined,
      stateStore: createMemoryMobileRemoteControlStateStore(),
      resolveTunnelBinaryPath: () => undefined,
    });
    try {
      const status = await runtime.service.start();
      assert.equal(status.state, "error");
      assert.equal(status.errorCode, "start-failed");
    } finally {
      runtime.dispose();
    }
  });

  it("start 后进入 running 并落盘用户意图，重复 start 不换端口与 token", async () => {
    const stateStore = createMemoryMobileRemoteControlStateStore();
    const runtime = createRuntime({ stateStore });
    try {
      const first = await runtime.service.start({ workspacePath: "/tmp/demo-project" });
      assert.equal(first.state, "running");
      assert.equal(first.enabled, true);
      assert.ok(first.port && first.port > 0);
      assert.ok(first.accessUrl?.startsWith(`http://`));
      assert.ok(first.accessUrl?.includes("?token="));
      assert.equal(first.connectedClients, 0);

      const persisted = await stateStore.read();
      assert.equal(persisted?.enabled, true);
      assert.equal(persisted?.port, first.port);
      assert.equal(persisted?.token, tokenOf(first.accessUrl));

      const second = await runtime.service.start();
      assert.equal(second.port, first.port);
      assert.equal(second.accessUrl, first.accessUrl);
    } finally {
      runtime.dispose();
    }
  });

  it("stop 幂等，端口与 token 固定：再次开启回到同一个链接", async () => {
    const stateStore = createMemoryMobileRemoteControlStateStore();
    const runtime = createRuntime({ stateStore });
    try {
      const first = await runtime.service.start();
      const stopped = await runtime.service.stop();
      assert.equal(stopped.state, "stopped");
      assert.equal(stopped.enabled, false);
      assert.equal(stopped.accessUrl, undefined);
      assert.equal((await runtime.service.stop()).state, "stopped");

      // 停止只改用户意图，端口与 token 都必须留在盘上。
      const persisted = await stateStore.read();
      assert.equal(persisted?.enabled, false);
      assert.equal(persisted?.port, first.port);
      assert.equal(persisted?.token, tokenOf(first.accessUrl));

      const restarted = await runtime.service.start();
      assert.equal(restarted.state, "running");
      assert.equal(restarted.port, first.port);
      assert.equal(restarted.accessUrl, first.accessUrl);
    } finally {
      runtime.dispose();
    }
  });

  it("窗口销毁（suspend）收回监听但保留用户意图", async () => {
    const stateStore = createMemoryMobileRemoteControlStateStore();
    const runtime = createRuntime({ stateStore });
    try {
      const started = await runtime.service.start();
      const port = started.port;
      assert.ok(port);

      await runtime.suspend();

      // 状态必须回落：Host 进程被复用后不能让人看到"running 但端口没人听"。
      const status = await runtime.service.getStatus();
      assert.equal(status.state, "stopped");
      assert.equal(status.enabled, true);
      assert.equal(status.accessUrl, undefined);
      // 落盘的用户意图不变，下次启动才有东西可恢复。
      assert.equal((await stateStore.read())?.enabled, true);
      // 监听确实收回了。必须打 loopback：accessUrl 用的是真实局域网 IP，本机到某些虚拟网卡
      // 地址的连接会 SYN 重试而不是立刻 ECONNREFUSED，断言会一直挂着。
      await assert.rejects(fetch(`http://127.0.0.1:${port}/api/server-info`));
    } finally {
      runtime.dispose();
    }
  });

  it("重启后按落盘状态自动恢复，端口与 token 不变", async () => {
    const stateStore = createMemoryMobileRemoteControlStateStore();
    const first = createRuntime({ stateStore });
    const started = await first.service.start({ workspacePath: "/tmp/demo-project" });
    assert.equal(started.state, "running");
    await first.suspend();

    const second = createRuntime({ stateStore });
    try {
      await second.resumeIfEnabled({ workspacePath: "/tmp/demo-project" });
      const resumed = await second.service.getStatus();
      assert.equal(resumed.state, "running");
      assert.equal(resumed.enabled, true);
      assert.equal(resumed.port, started.port);
      // 手机端链接完全不变：端口与 token 都沿用落盘值。
      assert.equal(resumed.accessUrl, started.accessUrl);
    } finally {
      second.dispose();
    }
  });

  it("未开启过时不自动恢复", async () => {
    const runtime = createRuntime();
    try {
      await runtime.resumeIfEnabled({ workspacePath: "/tmp/demo-project" });
      const status = await runtime.service.getStatus();
      assert.equal(status.state, "stopped");
      assert.equal(status.enabled, false);
    } finally {
      runtime.dispose();
    }
  });

  it("自动恢复失败时保留用户意图，可在修好后重试", async () => {
    const stateStore = createMemoryMobileRemoteControlStateStore({
      enabled: true,
      token: "persisted-token",
    });
    const broken = createRuntime({ webRoot: join(webRoot, "does-not-exist"), stateStore });
    try {
      await broken.resumeIfEnabled({ workspacePath: "/tmp/demo-project" });
      const status = await broken.service.getStatus();
      assert.equal(status.state, "error");
      assert.equal(status.errorCode, "web-root-missing");
      assert.equal(status.enabled, true);
    } finally {
      broken.dispose();
    }

    // web 产物补上后（同一份落盘状态）：重试即可恢复，token 仍是原值。
    const fixed = createRuntime({ stateStore });
    try {
      const status = await fixed.service.start({ workspacePath: "/tmp/demo-project" });
      assert.equal(status.state, "running");
      assert.equal(tokenOf(status.accessUrl), "persisted-token");
    } finally {
      fixed.dispose();
    }
  });

  it("创建公网链接成功后落盘公网意图，显式关闭即撤销", async () => {
    const stateStore = createMemoryMobileRemoteControlStateStore();
    const runtime = createRuntime({
      stateStore,
      startPublicTunnel: async () => ({
        url: "https://demo-sub.loca.lt",
        stop: async () => undefined,
      }),
    });
    try {
      await runtime.service.start();
      const created = await runtime.service.createPublicUrl({
        provider: "localtunnel",
        subdomain: "demo-sub",
      });
      assert.equal(created.public?.state, "running");
      // 意图与实际 Provider 一起落盘：重启恢复远控时据此自动重建。
      assert.equal((await stateStore.read())?.publicEnabled, true);
      assert.equal((await stateStore.read())?.publicProvider, "localtunnel");

      await runtime.service.closePublicUrl();
      assert.equal((await stateStore.read())?.publicEnabled, false);
      assert.equal((await stateStore.read())?.publicProvider, undefined);
    } finally {
      runtime.dispose();
    }
  });

  it("重启后按公网意图自动恢复 localtunnel：子域名与 token 沿用落盘值", async () => {
    const stateStore = createMemoryMobileRemoteControlStateStore({
      enabled: true,
      token: "persisted-token",
      publicEnabled: true,
      publicProvider: "localtunnel",
      publicSubdomain: "demo-sub",
    });
    const tunnelParams: PublicTunnelCreateParams[] = [];
    const second = createRuntime({
      stateStore,
      startPublicTunnel: async (params) => {
        tunnelParams.push(params);
        return { url: "https://demo-sub.loca.lt", stop: async () => undefined };
      },
    });
    try {
      await second.resumeIfEnabled({ workspacePath: "/tmp/demo-project" });
      const resumed = await waitForStatus(second, (s) => s.public?.state === "running");
      // 隧道转发的是远控监听端口，子域名沿用落盘值：收藏的公网链接跨重启不变。
      assert.equal(tunnelParams.length, 1);
      assert.equal(tunnelParams[0]?.provider, "localtunnel");
      assert.equal(tunnelParams[0]?.subdomain, "demo-sub");
      assert.match(resumed.public?.url ?? "", /demo-sub\.loca\.lt/);
      assert.match(resumed.public?.url ?? "", /token=persisted-token/);
      // 恢复成功不改意图。
      assert.equal((await stateStore.read())?.publicEnabled, true);
    } finally {
      second.dispose();
    }
  });

  it("named 凭据缺失时公网自动恢复失败只进公网段，意图保留", async () => {
    const stateStore = createMemoryMobileRemoteControlStateStore({
      enabled: true,
      token: "persisted-token",
      publicEnabled: true,
      publicProvider: "cloudflare-named",
    });
    let tunnelCalls = 0;
    const runtime = createRuntime({
      stateStore,
      startPublicTunnel: async () => {
        tunnelCalls += 1;
        return { url: "https://rme.example.com", stop: async () => undefined };
      },
    });
    try {
      await runtime.resumeIfEnabled({ workspacePath: "/tmp/demo-project" });
      const resumed = await waitForStatus(runtime, (s) => s.public?.state === "error");
      // 远控本身照常 running，局域网链接不受公网失败影响；凭据缺失不起隧道。
      assert.equal(resumed.state, "running");
      assert.match(resumed.public?.error ?? "", /尚未配置/);
      assert.equal(tunnelCalls, 0);
      // 意图保留：凭据补齐后（重启或重试）还能自动/手动恢复。
      assert.equal((await stateStore.read())?.publicEnabled, true);
    } finally {
      runtime.dispose();
    }
  });

  it("stop 撤销公网意图：再次开启远控不再自动起隧道", async () => {
    const stateStore = createMemoryMobileRemoteControlStateStore({
      enabled: true,
      token: "persisted-token",
      publicEnabled: true,
      publicProvider: "cloudflare-quick",
    });
    let tunnelCalls = 0;
    const runtime = createRuntime({
      stateStore,
      startPublicTunnel: async () => {
        tunnelCalls += 1;
        return { url: "https://quick.trycloudflare.com", stop: async () => undefined };
      },
    });
    try {
      await runtime.resumeIfEnabled({ workspacePath: "/tmp/demo-project" });
      await waitForStatus(runtime, (s) => s.public?.state === "running");
      assert.equal(tunnelCalls, 1);

      await runtime.service.stop();
      assert.equal((await stateStore.read())?.publicEnabled, false);

      const restarted = await runtime.service.start({ workspacePath: "/tmp/demo-project" });
      assert.equal(restarted.state, "running");
      assert.equal(restarted.public, undefined);
      assert.equal(tunnelCalls, 1);
    } finally {
      runtime.dispose();
    }
  });

  it("resetToken 重建监听后按公网意图自动恢复，公网地址换成新 token", async () => {
    const stateStore = createMemoryMobileRemoteControlStateStore();
    let stopCount = 0;
    const runtime = createRuntime({
      stateStore,
      startPublicTunnel: async (params) => ({
        url: `https://${params.subdomain ?? "demo-sub"}.loca.lt`,
        stop: async () => {
          stopCount += 1;
        },
      }),
    });
    try {
      await runtime.service.start({ workspacePath: "/tmp/demo-project" });
      await runtime.service.createPublicUrl({ provider: "localtunnel", subdomain: "demo-sub" });
      assert.equal((await runtime.service.getStatus()).public?.state, "running");

      const rotated = await runtime.service.resetToken();
      assert.equal(rotated.state, "running");
      // token 轮换重建监听，旧隧道随之终止。
      assert.equal(stopCount, 1);
      // 意图还在：监听重建后隧道跟着自动重建，公网地址携带新 token。
      const restored = await waitForStatus(
        runtime,
        (s) =>
          s.public?.state === "running" &&
          (s.public.url ?? "").includes(tokenOf(rotated.accessUrl)),
      );
      assert.match(restored.public?.url ?? "", /demo-sub\.loca\.lt/);
    } finally {
      runtime.dispose();
    }
  });

  it("固定端口被占用时本次让位，但不覆盖落盘端口", async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "0.0.0.0", () => resolve()));
    const blockedPort = (blocker.address() as AddressInfo).port;
    const stateStore = createMemoryMobileRemoteControlStateStore({
      enabled: true,
      port: blockedPort,
      token: "persisted-token",
    });
    const runtime = createRuntime({ stateStore });
    try {
      const status = await runtime.service.start();
      assert.equal(status.state, "running");
      assert.notEqual(status.port, blockedPort);
      // 占用者走了要能回到原端口，所以落盘值不能被临时让位结果覆盖。
      assert.equal((await stateStore.read())?.port, blockedPort);
      assert.equal(tokenOf(status.accessUrl), "persisted-token");
    } finally {
      runtime.dispose();
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it("固定端口被占用且使用 named 时：直接报端口漂移，不启动隧道；其它 Provider 仍可用", async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "0.0.0.0", () => resolve()));
    const blockedPort = (blocker.address() as AddressInfo).port;
    const stateStore = createMemoryMobileRemoteControlStateStore({
      enabled: true,
      port: blockedPort,
      token: "persisted-token",
      cloudflareNamedToken: "cf-token",
      cloudflarePublicUrl: "https://rme.example.com",
    });
    let tunnelCalls = 0;
    const runtime = createRuntime({
      stateStore,
      startPublicTunnel: async (params) => {
        tunnelCalls += 1;
        return {
          url:
            params.provider === "cloudflare-quick"
              ? "https://quick.trycloudflare.com"
              : "https://rme.example.com",
          stop: async () => undefined,
        };
      },
    });
    try {
      const status = await runtime.service.start();
      assert.equal(status.state, "running");
      assert.notEqual(status.port, blockedPort);

      const blocked = await runtime.service.createPublicUrl({ provider: "cloudflare-named" });
      assert.equal(blocked.state, "running");
      assert.equal(blocked.public?.state, "error");
      assert.match(blocked.public?.error ?? "", new RegExp(String(blockedPort)));
      assert.match(blocked.public?.error ?? "", new RegExp(String(status.port)));
      assert.equal(tunnelCalls, 0);

      const quick = await runtime.service.createPublicUrl({ provider: "cloudflare-quick" });
      assert.equal(quick.public?.state, "running");
      assert.equal(tunnelCalls, 1);
    } finally {
      runtime.dispose();
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it("named 凭据变化时关闭当前 named 公网隧道并清空状态，不影响其它 Provider", async () => {
    const stateStore = createMemoryMobileRemoteControlStateStore();
    let stopCount = 0;
    const runtime = createRuntime({
      stateStore,
      verifyNamedPublicUrl: async () => undefined,
      startPublicTunnel: async (params) => ({
        url:
          params.provider === "cloudflare-named"
            ? (params.publicUrl ?? "")
            : "https://quick.trycloudflare.com",
        stop: async () => {
          stopCount += 1;
        },
      }),
    });
    try {
      await runtime.service.start();
      await runtime.service.updateConfig({
        cloudflareNamedToken: "cf-token",
        cloudflarePublicUrl: "https://rme.example.com/",
      });
      const created = await runtime.service.createPublicUrl({ provider: "cloudflare-named" });
      assert.equal(created.public?.state, "running");
      assert.equal(stopCount, 0);
      // 创建成功即落盘公网意图（含 Provider）。
      assert.equal((await stateStore.read())?.publicEnabled, true);
      assert.equal((await stateStore.read())?.publicProvider, "cloudflare-named");

      const changed = await runtime.service.updateConfig({
        cloudflarePublicUrl: "https://new.example.com",
      });
      assert.equal(changed.state, "running");
      assert.equal(changed.public, undefined);
      assert.equal(stopCount, 1);
      // named 凭据变化撤销 named 公网意图：下次启动不会用新凭据自动拉起公网入口。
      assert.equal((await stateStore.read())?.publicEnabled, false);
      assert.equal((await stateStore.read())?.publicProvider, undefined);

      const quick = await runtime.service.createPublicUrl({ provider: "cloudflare-quick" });
      assert.equal(quick.public?.state, "running");
      const cleared = await runtime.service.updateConfig({
        cloudflareNamedToken: null,
        cloudflarePublicUrl: null,
      });
      assert.equal(cleared.public?.state, "running");
      assert.match(cleared.public?.url ?? "", /quick\.trycloudflare\.com/);
      assert.equal(stopCount, 1);
      // 凭据清除只影响 named：quick 的意图不受影响。
      assert.equal((await stateStore.read())?.publicEnabled, true);
      assert.equal((await stateStore.read())?.publicProvider, "cloudflare-quick");
    } finally {
      runtime.dispose();
    }
  });

  it("named 凭据变化也清空 named 失败态", async () => {
    const stateStore = createMemoryMobileRemoteControlStateStore();
    const runtime = createRuntime({
      stateStore,
      startPublicTunnel: async () => {
        throw new Error("named 启动失败");
      },
    });
    try {
      await runtime.service.start();
      await runtime.service.updateConfig({
        cloudflareNamedToken: "cf-token",
        cloudflarePublicUrl: "https://rme.example.com",
      });
      const failed = await runtime.service.createPublicUrl({ provider: "cloudflare-named" });
      assert.equal(failed.public?.state, "error");
      const cleared = await runtime.service.updateConfig({ cloudflareNamedToken: null });
      assert.equal(cleared.public, undefined);
    } finally {
      runtime.dispose();
    }
  });

  it("手机连接计入 connectedClients，断开后归零", async () => {
    const runtime = createRuntime();
    let socket: WebSocket | undefined;
    try {
      const status = await runtime.service.start();
      assert.equal(status.state, "running");
      const url = status.accessUrl;
      assert.ok(url);
      const token = tokenOf(url);
      const port = status.port;
      assert.ok(port);

      socket = await connectWebSocket(`ws://127.0.0.1:${port}/ws`, token);
      const connected = await waitForStatus(runtime, (s) => s.connectedClients === 1);
      assert.equal(connected.state, "running");
      assert.equal(connected.connectedClients, 1);

      socket.close();
      socket = undefined;
      const disconnected = await waitForStatus(runtime, (s) => s.connectedClients === 0);
      assert.equal(disconnected.connectedClients, 0);
    } finally {
      socket?.close();
      runtime.dispose();
    }
  });

  it("stop 会主动断开已连接手机并收回监听", async () => {
    const runtime = createRuntime();
    let socket: WebSocket | undefined;
    try {
      const status = await runtime.service.start();
      const accessUrl = status.accessUrl;
      assert.ok(accessUrl);
      const token = tokenOf(accessUrl);
      const port = status.port;
      assert.ok(port);
      socket = await connectWebSocket(`ws://127.0.0.1:${port}/ws`, token);
      await waitForStatus(runtime, (s) => s.connectedClients === 1);

      const stopped = await runtime.service.stop();
      assert.equal(stopped.state, "stopped");
      assert.equal(stopped.connectedClients, 0);
      await assert.rejects(fetch(`http://127.0.0.1:${port}/api/server-info`));
    } finally {
      socket?.close();
      runtime.dispose();
    }
  });

  it("resetToken 运行中换 token：同端口、旧链接与旧 cookie 立即失效", async () => {
    const stateStore = createMemoryMobileRemoteControlStateStore();
    const runtime = createRuntime({ stateStore });
    try {
      const before = await runtime.service.start();
      const beforeToken = tokenOf(before.accessUrl);
      const port = before.port;
      assert.ok(port);

      const rotated = await runtime.service.resetToken();
      assert.equal(rotated.state, "running");
      assert.equal(rotated.enabled, true);
      // token 变了，端口没变：手机收藏的地址只需换 token 部分。
      assert.equal(rotated.port, port);
      const afterToken = tokenOf(rotated.accessUrl);
      assert.notEqual(afterToken, beforeToken);
      assert.equal((await stateStore.read())?.token, afterToken);

      const oldLink = await fetch(`http://127.0.0.1:${port}/api/server-info?token=${beforeToken}`);
      assert.equal(oldLink.status, 401);
      const oldCookie = await fetch(`http://127.0.0.1:${port}/api/server-info`, {
        headers: { cookie: `${TOKEN_COOKIE}=${beforeToken}` },
      });
      assert.equal(oldCookie.status, 401);

      const newLink = await fetch(`http://127.0.0.1:${port}/api/server-info?token=${afterToken}`);
      assert.equal(newLink.status, 200);
      const newCookieHeader = (newLink.headers.get("set-cookie") ?? "").split(";")[0];
      assert.ok(newCookieHeader.startsWith(`${TOKEN_COOKIE}=`));
      const newCookie = await fetch(`http://127.0.0.1:${port}/api/server-info`, {
        headers: { cookie: newCookieHeader },
      });
      assert.equal(newCookie.status, 200);
    } finally {
      runtime.dispose();
    }
  });

  it("resetToken 与启动中的 start 并发时不会复活旧 token", async () => {
    const memoryStore = createMemoryMobileRemoteControlStateStore();
    let releaseFirstWrite: (() => void) | undefined;
    let firstWriteStarted: (() => void) | undefined;
    const firstWriteReached = new Promise<void>((resolve) => {
      firstWriteStarted = resolve;
    });
    let writeCount = 0;
    const stateStore: MobileRemoteControlStateStore = {
      read: () => memoryStore.read(),
      write: async (state) => {
        writeCount += 1;
        if (writeCount === 1) {
          firstWriteStarted?.();
          await new Promise<void>((resolve) => {
            releaseFirstWrite = resolve;
          });
        }
        await memoryStore.write(state);
      },
    };
    const runtime = createRuntime({ stateStore });
    try {
      const startPromise = runtime.service.start();
      await withTimeout(firstWriteReached);
      const starting = await runtime.service.getStatus();
      assert.equal(starting.state, "starting");

      const resetPromise = runtime.service.resetToken();
      releaseFirstWrite?.();
      const [started, rotated] = await withTimeout(Promise.all([startPromise, resetPromise]));

      const oldToken = tokenOf(started.accessUrl);
      const newToken = tokenOf(rotated.accessUrl);
      assert.equal(rotated.state, "running");
      assert.notEqual(newToken, oldToken);
      assert.equal(newToken, (await memoryStore.read())?.token);

      const port = rotated.port;
      assert.ok(port);
      const oldLink = await fetch(`http://127.0.0.1:${port}/api/server-info?token=${oldToken}`);
      assert.equal(oldLink.status, 401);
      const newLink = await fetch(`http://127.0.0.1:${port}/api/server-info?token=${newToken}`);
      assert.equal(newLink.status, 200);
    } finally {
      releaseFirstWrite?.();
      runtime.dispose();
    }
  });

  it("并发 resetToken 共享同一次轮换结果", async () => {
    const stateStore = createMemoryMobileRemoteControlStateStore();
    const runtime = createRuntime({ stateStore });
    try {
      await runtime.service.start();
      const [first, second] = await withTimeout(
        Promise.all([runtime.service.resetToken(), runtime.service.resetToken()]),
      );
      assert.equal(first.accessUrl, second.accessUrl);
      assert.equal(tokenOf(first.accessUrl), (await stateStore.read())?.token);
    } finally {
      runtime.dispose();
    }
  });

  it("resetToken 未运行时只落盘，下次开启用新 token", async () => {
    const stateStore = createMemoryMobileRemoteControlStateStore();
    const runtime = createRuntime({ stateStore });
    try {
      const started = await runtime.service.start();
      const oldToken = tokenOf(started.accessUrl);
      const port = started.port;
      await runtime.service.stop();

      const rotated = await runtime.service.resetToken();
      assert.equal(rotated.state, "stopped");
      assert.equal(rotated.enabled, false);

      const restarted = await runtime.service.start();
      assert.equal(restarted.port, port);
      assert.notEqual(tokenOf(restarted.accessUrl), oldToken);
    } finally {
      runtime.dispose();
    }
  });

  it("未运行时保存高级配置：落盘并随状态回流 config 快照，token 原文不出服务边界", async () => {
    const stateStore = createMemoryMobileRemoteControlStateStore();
    const runtime = createRuntime({ stateStore });
    try {
      const updated = await runtime.service.updateConfig({
        preferredAddress: "192.168.1.10",
        defaultPublicProvider: "cloudflare-named",
        cloudflareNamedToken: "cf-token",
        cloudflarePublicUrl: "https://rme.example.com/",
      });
      assert.equal(updated.state, "stopped");
      assert.deepEqual(updated.config, {
        preferredAddress: "192.168.1.10",
        defaultPublicProvider: "cloudflare-named",
        cloudflareNamedTokenSet: true,
        // 公网地址被归一化（去尾部斜杠）。
        cloudflarePublicUrl: "https://rme.example.com",
      });
      const persisted = await stateStore.read();
      assert.equal(persisted?.cloudflareNamedToken, "cf-token");
      assert.equal(persisted?.preferredAddress, "192.168.1.10");

      // null / 空串都是清除语义：清首选地址 = 恢复自动探测。
      const cleared = await runtime.service.updateConfig({ preferredAddress: null });
      assert.equal(cleared.config.preferredAddress, undefined);
      assert.equal((await stateStore.read())?.preferredAddress, undefined);

      // 直接粘贴 Cloudflare 面板的裸域名：补 https:// 后落盘。
      const bare = await runtime.service.updateConfig({
        cloudflarePublicUrl: "ycode.casing-ai.com",
      });
      assert.equal(bare.config.cloudflarePublicUrl, "https://ycode.casing-ai.com");
    } finally {
      runtime.dispose();
    }
  });

  it("updateConfig 参数非法时抛可读错误，不落盘", async () => {
    const stateStore = createMemoryMobileRemoteControlStateStore();
    const runtime = createRuntime({ stateStore });
    try {
      await assert.rejects(runtime.service.updateConfig({ port: 70000 }), /端口/);
      await assert.rejects(runtime.service.updateConfig({ preferredAddress: "not-an-ip" }), /IPv4/);
      await assert.rejects(
        runtime.service.updateConfig({ cloudflarePublicUrl: "not-a-url" }),
        /公网地址/,
      );
      assert.equal((await stateStore.read())?.port, undefined);
    } finally {
      runtime.dispose();
    }
  });

  it("运行中修改固定端口：按同 token 重建监听，旧端口不再可达", async () => {
    const stateStore = createMemoryMobileRemoteControlStateStore();
    const runtime = createRuntime({ stateStore });
    try {
      const started = await runtime.service.start();
      const oldPort = started.port;
      assert.ok(oldPort);
      const token = tokenOf(started.accessUrl);

      const updated = await withTimeout(runtime.service.updateConfig({ port: oldPort + 1 }));
      assert.equal(updated.state, "running");
      assert.equal(updated.port, oldPort + 1);
      // 重建走的是同 token：链接只有端口部分变化，手机端换端口即可继续用。
      assert.equal(tokenOf(updated.accessUrl), token);
      assert.equal((await stateStore.read())?.port, oldPort + 1);

      await assert.rejects(
        fetch(`http://127.0.0.1:${oldPort}/api/server-info?token=${token}`),
        () => true,
      );
      const newLink = await fetch(`http://127.0.0.1:${oldPort + 1}/api/server-info?token=${token}`);
      assert.equal(newLink.status, 200);
    } finally {
      runtime.dispose();
    }
  });

  it("named 凭据从落盘配置注入 createPublicUrl，弹窗创建不需要带参数", async () => {
    const stateStore = createMemoryMobileRemoteControlStateStore();
    const seenParams: PublicTunnelCreateParams[] = [];
    const runtime = createRuntime({
      stateStore,
      verifyNamedPublicUrl: async () => undefined,
      startPublicTunnel: async (params) => {
        seenParams.push(params);
        return { url: "https://rme.example.com", stop: async () => undefined };
      },
    });
    try {
      await runtime.service.start();
      await runtime.service.updateConfig({
        cloudflareNamedToken: "cf-token",
        cloudflarePublicUrl: "https://rme.example.com/",
      });
      const created = await runtime.service.createPublicUrl({ provider: "cloudflare-named" });
      assert.equal(created.public?.state, "running");
      assert.equal(seenParams[0]?.token, "cf-token");
      assert.equal(seenParams[0]?.publicUrl, "https://rme.example.com");
      // 公网链接 = 用户配置的公网地址 + 现有远控 token。
      assert.match(created.public?.url ?? "", /^https:\/\/rme\.example\.com\/\?token=/);
      // config 快照只回"是否已配置"，token 原文不回流 UI。
      assert.equal(created.config.cloudflareNamedTokenSet, true);
      assert.equal(JSON.stringify(created.config).includes("cf-token"), false);
    } finally {
      runtime.dispose();
    }
  });

  it("named 凭据未配置时创建直接报「尚未配置」，不起隧道", async () => {
    const runtime = createRuntime({
      startPublicTunnel: async () => {
        throw new Error("不应起隧道");
      },
    });
    try {
      await runtime.service.start();
      const created = await runtime.service.createPublicUrl({ provider: "cloudflare-named" });
      assert.equal(created.public?.state, "error");
      assert.match(created.public?.error ?? "", /尚未配置/);
      // 远控本身不受公网失败影响。
      assert.equal(created.state, "running");
    } finally {
      runtime.dispose();
    }
  });
});

describe("mobile remote control runtime listener admission", () => {
  it("stop 等待隧道关闭期间拒绝新 WS/信令，不创建 attachment 或 peer", async () => {
    const stopEntered = createDeferred();
    const stopGate = createDeferred();
    let peerFactoryCalls = 0;
    const runtime = createRuntime({
      // 句柄的 stop 一直挂着，让 closeListener 卡在 publicUrl.dispose。
      startPublicTunnel: async () => ({
        url: "https://admission.trycloudflare.com",
        stop: () => {
          stopEntered.resolve();
          return stopGate.promise;
        },
      }),
      webRtcPeerFactory: async () => {
        peerFactoryCalls += 1;
        throw new Error("peer factory 不应在 closing admission 期间运行");
      },
    });
    try {
      const started = await runtime.service.start();
      assert.equal(started.state, "running");
      const port = started.port;
      assert.ok(port);
      const token = tokenOf(started.accessUrl);

      const created = await runtime.service.createPublicUrl({ provider: "cloudflare-quick" });
      assert.equal(created.public?.state, "running");

      const stopping = runtime.service.stop();
      await withTimeout(stopEntered.promise);

      // 监听仍然开着（closeListener 还在 await 隧道关闭），但 admission 已撤销。
      await expectWebSocketRejected(`ws://127.0.0.1:${port}/ws?rtcId=${RTC_ID}`, {
        cookie: `${TOKEN_COOKIE}=${token}`,
      });
      await expectWebSocketRejected(`ws://127.0.0.1:${port}/ws/rtc?rtcId=${RTC_ID}`, {
        cookie: `${TOKEN_COOKIE}=${token}`,
        origin: `http://127.0.0.1:${port}`,
      });

      const duringClosing = await runtime.service.getStatus();
      // stop 尚未走完，状态仍是 running；关键是没有任何附件/peer 被创建。
      assert.equal(duringClosing.state, "running");
      assert.equal(duringClosing.connectedClients, 0);
      assert.equal(peerFactoryCalls, 0);

      stopGate.resolve();
      const stopped = await withTimeout(stopping);
      assert.equal(stopped.state, "stopped");
      assert.equal(stopped.connectedClients, 0);
    } finally {
      stopGate.resolve();
      runtime.dispose();
    }
  });

  it("dispose 同步撤销 admission：隧道关闭仍 pending 时新 WS 也被拒绝", async () => {
    const stopEntered = createDeferred();
    const stopGate = createDeferred();
    const runtime = createRuntime({
      startPublicTunnel: async () => ({
        url: "https://dispose.trycloudflare.com",
        stop: () => {
          stopEntered.resolve();
          return stopGate.promise;
        },
      }),
    });
    try {
      const started = await runtime.service.start();
      const port = started.port;
      assert.ok(port);
      const token = tokenOf(started.accessUrl);
      await runtime.service.createPublicUrl({ provider: "cloudflare-quick" });

      // 同步调用 dispose：closeListener 的同步段必须先撤销 admission。
      runtime.dispose();

      // 这里不先 await stopEntered，直接验证 dispose 返回后就已经不可接入。
      await expectWebSocketRejected(`ws://127.0.0.1:${port}/ws?rtcId=${RTC_ID}`, {
        cookie: `${TOKEN_COOKIE}=${token}`,
      });

      await withTimeout(stopEntered.promise);
      stopGate.resolve();

      const stopped = await waitForStatus(runtime, (status) => status.state === "stopped");
      assert.equal(stopped.connectedClients, 0);
      await assert.rejects(fetch(`http://127.0.0.1:${port}/api/server-info`));
    } finally {
      stopGate.resolve();
      runtime.dispose();
    }
  });

  it("下一次成功 start 后才恢复 admission", async () => {
    const runtime = createRuntime();
    let socket: WebSocket | undefined;
    try {
      const first = await runtime.service.start();
      assert.equal(first.state, "running");
      await runtime.service.stop();

      const second = await runtime.service.start();
      assert.equal(second.state, "running");
      const port = second.port;
      assert.ok(port);
      socket = await connectWebSocket(`ws://127.0.0.1:${port}/ws`, tokenOf(second.accessUrl));
      const connected = await waitForStatus(runtime, (status) => status.connectedClients === 1);
      assert.equal(connected.state, "running");
      assert.equal(connected.connectedClients, 1);

      socket.close();
      socket = undefined;
      await waitForStatus(runtime, (status) => status.connectedClients === 0);
    } finally {
      socket?.close();
      runtime.dispose();
    }
  });
});
