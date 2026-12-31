import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Emitter } from "@zcode/rpc";
import {
  IPhoneConnectService,
  ServiceCollection,
  type PhoneConnectStatus,
  type PhoneConnectVideoChunk,
} from "@zcode/services";
import { createMemoryMobileRemoteControlStateStore } from "@zcode/services/node";
import {
  AU_KIND_META,
  AU_KIND_VIDEO,
  AuStreamAssembler,
  PHONE_CONNECT_VIDEO_STREAM_PATH,
  parsePhoneConnectVideoMeta,
  type AuStreamFrame,
} from "@zcode/shared";
import { createMobileRemoteControlRuntime } from "../src/host/mobileRemoteControlService.js";
import type { PhoneConnectVideoService } from "../src/host/phoneConnectVideoSession.js";

const TOKEN_COOKIE = "zcode_lite_token";
const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

let webRoot: string;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timeout waiting for condition");
    await delay(10);
  }
}

function tokenOf(accessUrl: string | undefined): string {
  assert.ok(accessUrl, "accessUrl 缺失");
  const token = new URL(accessUrl).searchParams.get("token");
  assert.ok(token, "accessUrl 缺少 token");
  return token;
}

function createFakePhoneConnectService() {
  const onVideo = new Emitter<PhoneConnectVideoChunk>();
  const onDidChangeStatus = new Emitter<PhoneConnectStatus>();
  let status: PhoneConnectStatus = { state: "running", streaming: false };
  const openStreamCalls: (string | undefined)[] = [];
  const closeStreamCalls: (string | undefined)[] = [];
  let idrRequests = 0;
  const service = {
    getStatus: () => Promise.resolve(status),
    openStream: (id?: string) => {
      openStreamCalls.push(id);
      return Promise.resolve();
    },
    closeStream: (id?: string) => {
      closeStreamCalls.push(id);
      return Promise.resolve();
    },
    requestIdr: () => {
      idrRequests += 1;
      return Promise.resolve();
    },
    onVideo: onVideo.event,
    onDidChangeStatus: onDidChangeStatus.event,
  } as unknown as IPhoneConnectService;
  return {
    service,
    openStreamCalls,
    closeStreamCalls,
    idrRequests: () => idrRequests,
    emitStatus(next: PhoneConnectStatus) {
      status = next;
      onDidChangeStatus.fire(next);
    },
    emitVideo(seq: number, keyframe: boolean, data: Uint8Array) {
      onVideo.fire([seq, keyframe, data]);
    },
    dispose() {
      onVideo.dispose();
      onDidChangeStatus.dispose();
    },
  };
}

function createRuntime(
  services: ServiceCollection,
  getPhoneWebVideoService?: () => PhoneConnectVideoService | null,
) {
  return createMobileRemoteControlRuntime({
    getServices: () => services,
    getPhoneWebVideoService,
    resolveWebRoot: () => webRoot,
    exposeServices: () => () => undefined,
    logger: silentLogger,
    logRpc: () => undefined,
    stateStore: createMemoryMobileRemoteControlStateStore(),
    resolveTunnelBinaryPath: () => undefined,
  });
}

async function readStream(
  response: Response,
): Promise<{ frames: AuStreamFrame[]; done: () => boolean }> {
  assert.ok(response.body);
  const reader = response.body.getReader();
  const assembler = new AuStreamAssembler();
  const frames: AuStreamFrame[] = [];
  let finished = false;
  const pump = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        assembler.push(value, (frame) => frames.push(frame));
      }
    } catch {
      // 客户端主动 abort 时 read 可能抛错，测试只关心已收到帧与连接关闭。
    } finally {
      finished = true;
    }
  })();
  return { frames, done: () => finished, pump };
}

before(async () => {
  webRoot = await mkdtemp(join(tmpdir(), "zcode-video-http-"));
  await writeFile(join(webRoot, "index.html"), "<!doctype html><title>mobile</title>");
});

after(async () => {
  await rm(webRoot, { recursive: true, force: true });
});

describe("手机互联独立 HTTP 视频拉流", () => {
  it("无 Cookie 401；无手机互联服务 404；鉴权后返回流式帧且断开释放订阅", async () => {
    const emptyRuntime = createRuntime(new ServiceCollection());
    try {
      const started = await emptyRuntime.service.start();
      assert.equal(started.state, "running");
      const port = started.port;
      assert.ok(port);
      const cookie = `${TOKEN_COOKIE}=${tokenOf(started.accessUrl)}`;
      const base = `http://127.0.0.1:${port}`;

      const unauthorized = await fetch(`${base}${PHONE_CONNECT_VIDEO_STREAM_PATH}`);
      assert.equal(unauthorized.status, 401);

      const missing = await fetch(`${base}${PHONE_CONNECT_VIDEO_STREAM_PATH}`, {
        headers: { cookie },
      });
      assert.equal(missing.status, 404);
    } finally {
      emptyRuntime.dispose();
    }
  });

  it("有服务时流式发送流信息与画面帧，响应头齐全，断开后释放订阅", async () => {
    const fake = createFakePhoneConnectService();
    const services = new ServiceCollection().register(IPhoneConnectService, fake.service);
    const runtime = createRuntime(services, () => fake.service as unknown as PhoneConnectVideoService);
    const controller = new AbortController();
    try {
      const started = await runtime.service.start();
      assert.equal(started.state, "running");
      const port = started.port;
      assert.ok(port);
      const base = `http://127.0.0.1:${port}`;
      const cookie = `${TOKEN_COOKIE}=${tokenOf(started.accessUrl)}`;

      const response = await fetch(`${base}${PHONE_CONNECT_VIDEO_STREAM_PATH}`, {
        headers: { cookie },
        signal: controller.signal,
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "application/octet-stream");
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
      const stream = await readStream(response);
      await waitUntil(() => fake.openStreamCalls.length === 1);
      assert.ok(fake.openStreamCalls[0]);

      fake.emitStatus({
        state: "running",
        streaming: true,
        stream: { codec: "h264", width: 1080, height: 2400 },
      });
      fake.emitVideo(1, false, new Uint8Array([1]));
      fake.emitVideo(2, true, new Uint8Array([2, 3]));
      fake.emitVideo(3, false, new Uint8Array([4]));
      await waitUntil(() => stream.frames.length === 3);

      assert.equal(stream.frames[0].kind, AU_KIND_META);
      assert.deepEqual(parsePhoneConnectVideoMeta(stream.frames[0].payload), {
        codec: "h264",
        width: 1080,
        height: 2400,
      });
      assert.equal(stream.frames[1].kind, AU_KIND_VIDEO);
      assert.equal(stream.frames[1].seq, 2);
      assert.equal(stream.frames[1].flags, 1);
      assert.equal(stream.frames[2].seq, 3);

      controller.abort();
      await waitUntil(() => fake.closeStreamCalls.length === 1);
      assert.deepEqual(fake.closeStreamCalls, [fake.openStreamCalls[0]]);
      await stream.pump;
    } finally {
      runtime.dispose();
      fake.dispose();
    }
  });

  it("多观看会话共享手机流、各自释放自己的订阅", async () => {
    const fake = createFakePhoneConnectService();
    const services = new ServiceCollection().register(IPhoneConnectService, fake.service);
    const runtime = createRuntime(services, () => fake.service as unknown as PhoneConnectVideoService);
    const firstAbort = new AbortController();
    const secondAbort = new AbortController();
    try {
      const started = await runtime.service.start();
      const port = started.port;
      assert.ok(port);
      const base = `http://127.0.0.1:${port}`;
      const cookie = `${TOKEN_COOKIE}=${tokenOf(started.accessUrl)}`;
      const headers = { cookie };

      const first = await fetch(`${base}${PHONE_CONNECT_VIDEO_STREAM_PATH}`, {
        headers,
        signal: firstAbort.signal,
      });
      const second = await fetch(`${base}${PHONE_CONNECT_VIDEO_STREAM_PATH}`, {
        headers,
        signal: secondAbort.signal,
      });
      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      const firstStream = await readStream(first);
      const secondStream = await readStream(second);
      await waitUntil(() => fake.openStreamCalls.length === 2);
      assert.notEqual(fake.openStreamCalls[0], fake.openStreamCalls[1]);

      fake.emitStatus({
        state: "running",
        streaming: true,
        stream: { codec: "h264", width: 720, height: 1600 },
      });
      fake.emitVideo(1, true, new Uint8Array([1]));
      await waitUntil(() => firstStream.frames.length === 2 && secondStream.frames.length === 2);

      firstAbort.abort();
      await waitUntil(() => fake.closeStreamCalls.length === 1);
      assert.equal(fake.closeStreamCalls[0], fake.openStreamCalls[0]);
      // 第二个观看者仍在接收。
      fake.emitVideo(2, false, new Uint8Array([2]));
      await waitUntil(() => secondStream.frames.length === 3);
      assert.equal(secondStream.frames[2].seq, 2);

      secondAbort.abort();
      await waitUntil(() => fake.closeStreamCalls.length === 2);
      assert.equal(fake.closeStreamCalls[1], fake.openStreamCalls[1]);
      await Promise.all([firstStream.pump, secondStream.pump]);
    } finally {
      runtime.dispose();
      fake.dispose();
    }
  });

  it("远控停止与令牌轮换会结束活动响应并释放全部订阅", async () => {
    const fake = createFakePhoneConnectService();
    const services = new ServiceCollection().register(IPhoneConnectService, fake.service);
    const runtime = createRuntime(services, () => fake.service as unknown as PhoneConnectVideoService);
    try {
      const started = await runtime.service.start();
      const port = started.port;
      assert.ok(port);
      const base = `http://127.0.0.1:${port}`;
      const cookie = `${TOKEN_COOKIE}=${tokenOf(started.accessUrl)}`;

      const response = await fetch(`${base}${PHONE_CONNECT_VIDEO_STREAM_PATH}`, {
        headers: { cookie },
      });
      assert.equal(response.status, 200);
      const stream = await readStream(response);
      await waitUntil(() => fake.openStreamCalls.length === 1);

      await runtime.service.stop();
      await waitUntil(() => fake.closeStreamCalls.length === 1);
      await stream.pump;
      assert.equal(stream.done(), true);

      // 重新启动后新活动响应在令牌轮换时同样被结束并释放订阅。
      const restarted = await runtime.service.start();
      const newPort = restarted.port;
      assert.ok(newPort);
      const newBase = `http://127.0.0.1:${newPort}`;
      const rotatedResponse = await fetch(`${newBase}${PHONE_CONNECT_VIDEO_STREAM_PATH}`, {
        headers: { cookie: `${TOKEN_COOKIE}=${tokenOf(restarted.accessUrl)}` },
      });
      assert.equal(rotatedResponse.status, 200);
      const rotatedStream = await readStream(rotatedResponse);
      await waitUntil(() => fake.openStreamCalls.length === 2);

      await runtime.service.resetToken();
      await waitUntil(() => fake.closeStreamCalls.length === 2);
      await rotatedStream.pump;
      assert.equal(rotatedStream.done(), true);
    } finally {
      runtime.dispose();
      fake.dispose();
    }
  });
});
