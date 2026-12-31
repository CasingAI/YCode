// ============================================================
// Sandbox 手机控制测试：daemon control 客户端、宿主租约/句柄/编排、
// guest API（devices / Phone）与 emitImage 交付
// （见 docs/specs/sandbox-phone-control.md）
// ============================================================

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ImageProcessorPort, SandboxTinyImagePort, SessionId } from "@zcode/contracts";
import { SandboxInstance } from "../src/sandbox/instance.js";
import { SandboxInstanceTable } from "../src/sandbox/instance-table.js";
import { createSandboxPhoneHost } from "../src/sandbox/phone-host-context.js";
import {
  ensurePhoneDaemonRunning,
  PhoneDaemonClientError,
  readPhoneControlEndpoint,
  resetPhoneDaemonEnsureState,
  sendPhoneCommand,
  type EnsurePhoneDaemonOptions,
  type PhoneControlReply,
} from "../src/sandbox/phone-daemon-client.js";

function freshSession(prefix: string): SessionId {
  return `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}` as SessionId;
}

function b64(bytes: number[]): string {
  return Buffer.from(bytes).toString("base64");
}

function fakeImageProcessor(): { port: ImageProcessorPort; requests: unknown[] } {
  const requests: unknown[] = [];
  const port: ImageProcessorPort = {
    resizeToFit: async (request) => ({
      data: request.data,
      mediaType: request.mediaType,
      resized: false,
    }),
    prepareForModel: async (request) => {
      requests.push(request);
      return {
        data: request.data,
        mediaType: request.mediaType,
        resized: false,
        compressed: false,
        originalSizeBytes: request.data.byteLength,
        strategy: "original" as const,
        transformedSizeBytes: request.data.byteLength,
      };
    },
  };
  return { port, requests };
}

function fakeTinyImagePort(width = 360, height = 640): SandboxTinyImagePort {
  return {
    inspect: async ({ data }) => ({
      mimeType: "image/png",
      width,
      height,
      byteLength: data.byteLength,
    }),
    crop: async (request) => ({
      data: request.data,
      mimeType: request.mimeType,
      width: request.width,
      height: request.height,
    }),
    resize: async (request) => {
      const targetWidth =
        request.width ??
        (request.height !== undefined
          ? Math.max(1, Math.round((width * request.height) / height))
          : Math.max(1, Math.round(width * (request.scale ?? 1))));
      const targetHeight =
        request.height ??
        (request.width !== undefined
          ? Math.max(1, Math.round((height * request.width) / width))
          : Math.max(1, Math.round(height * (request.scale ?? 1))));
      return {
        data: request.data,
        mimeType: request.mimeType,
        width: targetWidth,
        height: targetHeight,
      };
    },
    ocr: async () => ({ text: "", lines: [], width, height }),
    icons: async () => ({ icons: [], width, height }),
  };
}

interface FakePhoneDaemonOptions {
  busyOwner?: string;
  pngBytes?: number[];
  width?: number;
  height?: number;
  streamWidth?: number;
  streamHeight?: number;
  deviceStatus?: "online" | "standby" | "offline";
  /** daemon 记忆中的最近连接时间（epoch ms）；缺省模拟旧版 daemon 不带该字段。 */
  deviceLastConnectedMs?: number;
  mirrorStartError?: string;
}

function createFakePhoneDaemon(options: FakePhoneDaemonOptions = {}) {
  const commands: Array<Record<string, unknown>> = [];
  const inputs: Array<Record<string, unknown>> = [];
  const devices = [
    {
      did: "ab12cd34",
      hash: "0123456789abcdef",
      name: "Xiaomi 15",
      ip: "192.168.1.2",
      port: 1234,
      account_hash: "A1B2",
      ...(options.deviceStatus === undefined
        ? {}
        : {
            online: options.deviceStatus !== "offline",
            discovered: options.deviceStatus === "online",
          }),
      ...(options.deviceLastConnectedMs === undefined
        ? {}
        : { last_connected_ms: options.deviceLastConnectedMs }),
    },
  ];
  let owner: string | undefined;
  let pointer: { x: number; y: number } | undefined;
  // 模拟 daemon 的"租约因投屏会话停止被清"记录：记录存在 ⇒ 无活跃租约。
  let released: { client: string; reason: string; detail: string } | null = null;
  // display 是原始显示分辨率（坐标/截图基准），stream 是预览编码分辨率，两者独立。
  let displayWidth = options.width ?? 360;
  let displayHeight = options.height ?? 640;
  let streamWidth = options.streamWidth ?? 1080;
  let streamHeight = options.streamHeight ?? 2400;
  const pngBytes = options.pngBytes ?? [1, 2, 3];
  const notifications = [
    {
      package: "com.tencent.mm",
      app_name: "微信",
      key: "0|com.tencent.mm|1|消息|1001",
      id: 1,
      title: "张三",
      text: "在吗",
      sub_text: "微信",
      big_text: "",
      post_time: 1_700_000_000_000,
      when: 1_699_999_999_000,
      clearable: true,
    },
    {
      package: "com.example.music",
      app_name: "音乐",
      key: "0|com.example.music|2|播放中|1002",
      id: 2,
      title: "正在播放",
      text: "歌曲",
      sub_text: "",
      big_text: "歌词内容",
      post_time: 1_699_999_000_000,
      when: 1_699_999_000_000,
      clearable: false,
    },
  ];
  let settings: Record<string, unknown> = {
    "aiTakeover.dimScreen": true,
    "aiTakeover.screenBrightnessPercent": 0,
    "aiTakeover.silenceAllSounds": true,
    "aiTakeover.soundVolumePercent": 0,
    "screensaver.enabled": true,
    "screensaver.brightnessPercent": 6,
    "screensaver.showHint": true,
  };
  // WFD 流码率上限：与真实 daemon 同默认 4 Mbps。
  let maxBitrateBps = 4_000_000;

  const busyReply = (client: string | undefined): PhoneControlReply | undefined => {
    if (!owner && options.busyOwner) {
      return { ok: false, error: "busy", owner: { client: options.busyOwner, last_seen_ms: 1 } };
    }
    if (owner && owner !== client) {
      return { ok: false, error: "busy", owner: { client: owner, last_seen_ms: 1 } };
    }
    if (released) {
      // 无租约且有停止记录：真实 daemon 会在租约类错误回复里附带 released。
      return { ok: false, error: "busy", owner: null, released: { ...released } };
    }
    return undefined;
  };

  const sendCommand = async (command: Record<string, unknown>): Promise<PhoneControlReply> => {
    commands.push({ ...command });
    const client = typeof command.client === "string" ? command.client : undefined;
    switch (command.command) {
      case "devices":
        return { ok: true, devices };
      case "mirror-start": {
        if (!owner && options.busyOwner) {
          return {
            ok: false,
            error: "busy",
            owner: { client: options.busyOwner, last_seen_ms: 1 },
          };
        }
        if (owner && owner !== client) {
          return { ok: false, error: "busy", owner: { client: owner, last_seen_ms: 1 } };
        }
        if (options.mirrorStartError) {
          return { ok: false, error: options.mirrorStartError };
        }
        owner = client;
        pointer = undefined;
        released = null;
        return { ok: true };
      }
      case "status":
        return {
          ok: true,
          running: true,
          stream: { codec: "h264", width: streamWidth, height: streamHeight, frames: 1, bytes: 1 },
          display: { width: displayWidth, height: displayHeight },
          state: null,
          state_seq: 0,
          control: owner ? { client: owner, last_seen_ms: 1 } : null,
          released: released ? { ...released } : null,
          locked: owner !== undefined,
        };
      case "lease-release": {
        if (owner && owner !== client) return busyReply(client) as PhoneControlReply;
        owner = undefined;
        pointer = undefined;
        return { ok: true };
      }
      case "pointer-move": {
        const busy = busyReply(client);
        if (busy) return busy;
        const x = command.x as number;
        const y = command.y as number;
        if (x < 0 || y < 0 || x >= displayWidth || y >= displayHeight) {
          return { ok: false, error: "pointer is outside the display resolution" };
        }
        pointer = { x, y };
        return { ok: true, pointer: { x, y } };
      }
      case "input": {
        const busy = busyReply(client);
        if (busy) return busy;
        inputs.push({ ...command });
        return { ok: true, fresh_barrier_90k: 900_000 };
      }
      case "capture": {
        const busy = busyReply(client);
        if (busy) return busy;
        return {
          ok: true,
          png_b64: b64(pngBytes),
          width: displayWidth,
          height: displayHeight,
          pts_90k: 1,
          fresh: true,
        };
      }
      case "start-app": {
        const busy = busyReply(client);
        if (busy) return busy;
        return { ok: true, package: command.package };
      }
      case "recent-apps": {
        const busy = busyReply(client);
        if (busy) return busy;
        return {
          ok: true,
          apps: [{ name: "设置", package: "com.android.settings", icon: "ignored" }],
        };
      }
      case "get-settings": {
        const controlBusy = !owner
          ? released
            ? { ok: false, error: "busy", owner: null, released: { ...released } }
            : { ok: false, error: "busy", owner: null }
          : owner !== client
            ? {
                ok: false,
                error: "busy",
                owner: { client: owner, last_seen_ms: 1 },
              }
            : undefined;
        if (controlBusy) return controlBusy;
        return { ok: true, settings: { ...settings } };
      }
      case "update-settings": {
        const controlBusy = !owner
          ? released
            ? { ok: false, error: "busy", owner: null, released: { ...released } }
            : { ok: false, error: "busy", owner: null }
          : owner !== client
            ? {
                ok: false,
                error: "busy",
                owner: { client: owner, last_seen_ms: 1 },
              }
            : undefined;
        if (controlBusy) return controlBusy;
        settings = { ...settings, ...(command.patch as Record<string, unknown>) };
        return { ok: true, settings: { ...settings } };
      }
      case "get-stream-config":
      case "update-stream-config":
      case "request-idr": {
        const controlBusy = !owner
          ? released
            ? { ok: false, error: "busy", owner: null, released: { ...released } }
            : { ok: false, error: "busy", owner: null }
          : owner !== client
            ? {
                ok: false,
                error: "busy",
                owner: { client: owner, last_seen_ms: 1 },
              }
            : undefined;
        if (controlBusy) return controlBusy;
        if (command.command === "get-stream-config") {
          return { ok: true, config: { max_bitrate_bps: maxBitrateBps } };
        }
        if (command.command === "update-stream-config") {
          maxBitrateBps = command.max_bitrate_bps as number;
          return { ok: true, config: { max_bitrate_bps: maxBitrateBps } };
        }
        return { ok: true };
      }
      case "list-notifications":
        return {
          ok: true,
          notifications: notifications.map((item) => ({ ...item })),
          total: notifications.length,
        };
      case "clear-notifications": {
        if (command.scope === "all") {
          return {
            ok: true,
            cleared: 1,
            skipped: [
              {
                key: "0|com.example.music|2|播放中|1002",
                package: "com.example.music",
                reason: "ongoing",
              },
            ],
          };
        }
        return { ok: true, cleared: 1, skipped: [] };
      }
      default:
        return { ok: false, error: `unknown command ${String(command.command)}` };
    }
  };

  return {
    commands,
    inputs,
    sendCommand,
    setResolution(nextWidth: number, nextHeight: number) {
      displayWidth = nextWidth;
      displayHeight = nextHeight;
    },
    setStreamResolution(nextWidth: number, nextHeight: number) {
      streamWidth = nextWidth;
      streamHeight = nextHeight;
    },
    setOwner(nextOwner: string | undefined) {
      owner = nextOwner;
      if (!nextOwner) pointer = undefined;
    },
    /** 模拟投屏会话 Stopped：清租约；仅当清的是存在的租约时记录停止原因。 */
    stopSession(reason: string) {
      if (owner) {
        released = { client: owner, reason: "mirror_stopped", detail: reason };
      }
      owner = undefined;
      pointer = undefined;
    },
    /** 模拟 daemon 进程被强重启：新进程不保留旧租约、指针与停止记录。 */
    restart() {
      owner = undefined;
      pointer = undefined;
      released = null;
    },
    get released() {
      return released ? { ...released } : null;
    },
    get pointer() {
      return pointer;
    },
    get owner() {
      return owner;
    },
    get settings() {
      return { ...settings };
    },
    get maxBitrateBps() {
      return maxBitrateBps;
    },
  };
}

function createListeningServer(connection: (socket: Socket) => void): Promise<{
  server: Server;
  port: number;
}> {
  return new Promise((resolve) => {
    const server = createServer(connection);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, port: typeof address === "object" && address ? address.port : 0 });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(cond: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond() && Date.now() < deadline) {
    await delay(5);
  }
}

test("phone-daemon-client：发现端点并完成一行 JSON 命令往返；缺失端点给出明确提示", async () => {
  const root = await mkdtemp(join(tmpdir(), "ycode-phone-daemon-"));
  const env: NodeJS.ProcessEnv = { ...process.env, APPDATA: root, HOME: root };
  let receivedLines: string[] = [];
  let server: Server | undefined;
  try {
    const mirrorDir = join(root, "mcl", "mirror-serve");
    await mkdir(mirrorDir, { recursive: true });
    if (process.platform === "win32") {
      const { server: tcpServer, port } = await createListeningServer((socket) => {
        let buffer = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk: string) => {
          buffer += chunk;
          const lines = buffer.split("\n");
          if (lines.length >= 3) {
            receivedLines = [lines[0] ?? "", lines[1] ?? ""];
            socket.write(`${JSON.stringify({ ok: true, echoes: JSON.parse(lines[1] ?? "{}") })}\n`);
          }
        });
      });
      server = tcpServer;
      await writeFile(join(mirrorDir, "control.json"), JSON.stringify({ port, token: "secret" }));
      const endpoint = await readPhoneControlEndpoint(env);
      assert.deepEqual(endpoint, { tcp: { port, token: "secret" } });
      const reply = await sendPhoneCommand({ command: "devices", client: "sandbox-test" }, { env });
      assert.equal(reply.ok, true);
      assert.deepEqual(reply.echoes, { command: "devices", client: "sandbox-test" });
      assert.deepEqual(receivedLines, [
        "secret",
        JSON.stringify({ command: "devices", client: "sandbox-test" }),
      ]);
    } else {
      const socketPath = join(mirrorDir, "control.sock");
      let received = "";
      const { server: unixServer } = await new Promise<{ server: Server }>((resolve) => {
        const s = createServer((socket) => {
          socket.setEncoding("utf8");
          socket.on("data", (chunk: string) => {
            received += chunk;
            if (received.includes("\n")) {
              socket.write(`${JSON.stringify({ ok: true, echo: JSON.parse(received.trim()) })}\n`);
            }
          });
        });
        s.listen(socketPath, () => resolve({ server: s }));
      });
      server = unixServer;
      const reply = await sendPhoneCommand({ command: "devices", client: "sandbox-test" }, { env });
      assert.equal(reply.ok, true);
      assert.deepEqual(reply.echo, { command: "devices", client: "sandbox-test" });
    }

    // 端点缺失：Windows 无 control.json / Unix 无监听 socket，都归一为明确不可用错误。
    const missingRoot = await mkdtemp(join(tmpdir(), "ycode-phone-missing-"));
    try {
      const missingEnv: NodeJS.ProcessEnv = {
        ...process.env,
        APPDATA: missingRoot,
        HOME: missingRoot,
      };
      await assert.rejects(
        sendPhoneCommand({ command: "devices" }, { env: missingEnv }),
        (error: unknown) => {
          assert.ok(error instanceof PhoneDaemonClientError);
          assert.equal(error.code, "PHONE_DAEMON_UNAVAILABLE");
          assert.match(error.message, /桌面端/);
          return true;
        },
      );
    } finally {
      await rm(missingRoot, { recursive: true, force: true });
    }
  } finally {
    if (server) await closeServer(server);
    await rm(root, { recursive: true, force: true });
  }
});

test("SandboxPhoneHost：open 获取租约、busy 拒绝、心跳刷新、stop 释放并清空句柄", async () => {
  const daemon = createFakePhoneDaemon();
  let nowMs = 1_000;
  const sessionA = freshSession("sess_phone_host_a");
  const sessionB = freshSession("sess_phone_host_b");
  const hostA = createSandboxPhoneHost({
    sessionId: sessionA,
    sendCommand: daemon.sendCommand,
    now: () => nowMs,
    heartbeatIntervalMs: 20,
  });
  const hostB = createSandboxPhoneHost({
    sessionId: sessionB,
    sendCommand: daemon.sendCommand,
    now: () => nowMs,
  });
  try {
    const list = await hostA.devices();
    assert.deepEqual(list, [{ hash: "0123456789abcdef", name: "Xiaomi 15", status: "online" }]);
    const opened = await hostA.open("0123456789abcdef");
    assert.match(opened.token, /^[0-9a-f]{32}$/);
    assert.equal(daemon.owner, `sandbox-${sessionA}`);
    const start = daemon.commands.find((command) => command.command === "mirror-start");
    assert.equal(start?.peer, "did:ab12cd34");
    assert.equal(start?.client, `sandbox-${sessionA}`);

    // 另一会话拿同一台手机：daemon busy → 明确归属错误（占用会话写成可点会话引用链接），不产生本地租约。
    await assert.rejects(hostB.open("0123456789abcdef"), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as { code?: string }).code, "PHONE_BUSY");
      assert.ok(
        error.message.includes(`[${sessionA}](ycode://session/open?sessionId=${sessionA})`),
        error.message,
      );
      assert.ok(!error.message.includes(`sandbox-${sessionA}`), error.message);
      return true;
    });
    await assert.rejects(hostB.open("ffffffffffffffff"), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_DEVICE_NOT_FOUND");
      return true;
    });

    // 心跳：持有期间每 10s（此处注入 20ms）发带 client 的 status。
    const before = daemon.commands.filter(
      (command) => command.command === "status" && command.client === `sandbox-${sessionA}`,
    ).length;
    await new Promise((resolve) => setTimeout(resolve, 95));
    const after = daemon.commands.filter(
      (command) => command.command === "status" && command.client === `sandbox-${sessionA}`,
    ).length;
    assert.ok(after >= before + 2, `expected heartbeat status calls, got ${after - before}`);

    const moved = await hostA.action(opened.token, "movePointer", [100, 200]);
    const position = moved.position as string;
    await hostA.stop(opened.token);
    assert.equal(daemon.owner, undefined);
    const release = daemon.commands.filter((command) => command.command === "lease-release");
    assert.equal(release.at(-1)?.client, `sandbox-${sessionA}`);
    await assert.rejects(
      hostA.action(opened.token, "clickPointer", [position]),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "PHONE_NO_LEASE");
        return true;
      },
    );
    const statusAfterStop = daemon.commands.filter(
      (command) => command.command === "status",
    ).length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(
      daemon.commands.filter((command) => command.command === "status").length,
      statusAfterStop,
    );

    // 释放后另一会话可以拿到同一台手机。
    const openedB = await hostB.open("0123456789abcdef");
    assert.equal(daemon.owner, `sandbox-${sessionB}`);
    await hostB.stop(openedB.token);
  } finally {
    hostA.dispose();
    hostB.dispose();
  }
});

test("SandboxPhoneHost：devices 透出在线状态，待机设备经 mirror-start 显式唤醒后可连接", async () => {
  const daemon = createFakePhoneDaemon({ deviceStatus: "standby" });
  const host = createSandboxPhoneHost({
    sessionId: freshSession("sess_phone_standby"),
    sendCommand: daemon.sendCommand,
  });
  try {
    assert.deepEqual(await host.devices(), [
      { hash: "0123456789abcdef", name: "Xiaomi 15", status: "standby" },
    ]);
    const opened = await host.open("0123456789abcdef");
    assert.match(opened.token, /^[0-9a-f]{32}$/);
    assert.equal(daemon.commands.filter((command) => command.command === "mirror-start").length, 1);
    await host.stop(opened.token);
  } finally {
    host.dispose();
  }
});

test("SandboxPhoneHost：devices 透出最近连接时间，旧版 daemon 缺字段时不带该键", async () => {
  const connected = createFakePhoneDaemon({ deviceLastConnectedMs: 1_700_000_000_000 });
  const connectedHost = createSandboxPhoneHost({
    sessionId: freshSession("sess_phone_last_connected"),
    sendCommand: connected.sendCommand,
  });
  const legacy = createFakePhoneDaemon();
  const legacyHost = createSandboxPhoneHost({
    sessionId: freshSession("sess_phone_last_connected_legacy"),
    sendCommand: legacy.sendCommand,
  });
  try {
    assert.deepEqual(await connectedHost.devices(), [
      {
        hash: "0123456789abcdef",
        name: "Xiaomi 15",
        status: "online",
        lastConnectedMs: 1_700_000_000_000,
      },
    ]);
    // 旧版 daemon 回复没有 last_connected_ms：条目不带 lastConnectedMs 键，
    // 不自造「从未连接」的假值。
    const legacyList = await legacyHost.devices();
    assert.deepEqual(legacyList, [
      { hash: "0123456789abcdef", name: "Xiaomi 15", status: "online" },
    ]);
    assert.ok(!("lastConnectedMs" in legacyList[0]));
  } finally {
    connectedHost.dispose();
    legacyHost.dispose();
  }
});

test("SandboxPhoneHost：离线设备直接拒绝，不发 mirror-start 也不释放租约", async () => {
  const daemon = createFakePhoneDaemon({ deviceStatus: "offline" });
  const host = createSandboxPhoneHost({
    sessionId: freshSession("sess_phone_offline"),
    sendCommand: daemon.sendCommand,
  });
  try {
    assert.deepEqual(await host.devices(), [
      { hash: "0123456789abcdef", name: "Xiaomi 15", status: "offline" },
    ]);
    await assert.rejects(host.open("0123456789abcdef"), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as { code?: string }).code, "PHONE_DEVICE_OFFLINE");
      assert.match(error.message, /已离线/);
      return true;
    });
    assert.equal(daemon.commands.filter((command) => command.command === "mirror-start").length, 0);
    assert.equal(
      daemon.commands.filter((command) => command.command === "lease-release").length,
      0,
    );
  } finally {
    host.dispose();
  }
});

test("SandboxPhoneHost：daemon 离线与唤醒失败回复映射为独立错误码", async () => {
  const offlineDaemon = createFakePhoneDaemon({ mirrorStartError: "device offline: did:ab12cd34" });
  const offlineHost = createSandboxPhoneHost({
    sessionId: freshSession("sess_phone_offline_reply"),
    sendCommand: offlineDaemon.sendCommand,
  });
  const wakeDaemon = createFakePhoneDaemon({ mirrorStartError: "wake failed: 配套软件拒绝唤醒" });
  const wakeHost = createSandboxPhoneHost({
    sessionId: freshSession("sess_phone_wake_failed"),
    sendCommand: wakeDaemon.sendCommand,
  });
  try {
    await assert.rejects(offlineHost.open("0123456789abcdef"), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_DEVICE_OFFLINE");
      return true;
    });
    await assert.rejects(wakeHost.open("0123456789abcdef"), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_WAKE_FAILED");
      assert.match((error as Error).message, /唤醒手机失败/);
      return true;
    });
  } finally {
    offlineHost.dispose();
    wakeHost.dispose();
  }
});

test("SandboxPhoneHost：指针两步、动作编排顺序、白名单与句柄 TTL/分辨率失效", async () => {
  const daemon = createFakePhoneDaemon();
  let nowMs = 5_000;
  const sessionId = freshSession("sess_phone_actions");
  const host = createSandboxPhoneHost({
    sessionId,
    sendCommand: daemon.sendCommand,
    now: () => nowMs,
    pointerTtlMs: 60_000,
    resolutionTimeoutMs: 100,
    resolutionPollMs: 1,
  });
  try {
    const { token } = await host.open("0123456789abcdef");
    const moved = await host.action(token, "movePointer", [100, 200]);
    const position = moved.position as string;
    assert.match(position, /^[0-9a-f]{32}$/);
    assert.deepEqual(moved.image, { png_b64: b64([1, 2, 3]), width: 360, height: 640 });
    const moveTail = daemon.commands.slice(-2);
    assert.deepEqual(
      moveTail.map((command) => command.command),
      ["pointer-move", "capture"],
    );
    assert.equal(moveTail[1]?.pointer, true);
    assert.equal(moveTail[1]?.barrier_90k, undefined);

    // clickPointer：status → input(tap) → capture(barrier, pointer:true)。
    const beforeClick = daemon.commands.length;
    const clicked = await host.action(token, "clickPointer", [position]);
    const clickCommands = daemon.commands.slice(beforeClick);
    assert.deepEqual(
      clickCommands.map((command) => command.command),
      ["status", "input", "capture"],
    );
    assert.deepEqual(
      {
        kind: clickCommands[1]?.kind,
        x: clickCommands[1]?.x,
        y: clickCommands[1]?.y,
        client: clickCommands[1]?.client,
      },
      { kind: "tap", x: 100, y: 200, client: `sandbox-${sessionId}` },
    );
    assert.equal(clickCommands[2]?.barrier_90k, 900_000);
    assert.equal(clickCommands[2]?.pointer, true);
    assert.equal(clicked.fresh, true);

    // longPressPointer 透传 ms；typeText / pressKey / nav 走 input+屏障。
    await host.action(token, "longPressPointer", [position, 750]);
    assert.deepEqual(
      {
        kind: daemon.inputs.at(-1)?.kind,
        x: daemon.inputs.at(-1)?.x,
        y: daemon.inputs.at(-1)?.y,
        ms: daemon.inputs.at(-1)?.ms,
      },
      { kind: "long-press", x: 100, y: 200, ms: 750 },
    );
    await host.action(token, "typeText", ["hello"]);
    assert.deepEqual(
      { kind: daemon.inputs.at(-1)?.kind, text: daemon.inputs.at(-1)?.text },
      { kind: "text", text: "hello" },
    );
    await host.action(token, "pressKey", ["enter"]);
    assert.deepEqual(
      { kind: daemon.inputs.at(-1)?.kind, code: daemon.inputs.at(-1)?.code },
      { kind: "key", code: 66 },
    );
    await assert.rejects(host.action(token, "pressKey", ["volume-up"]), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_INVALID_ARGUMENT");
      assert.match((error as Error).message, /不支持的按键/);
      return true;
    });
    await host.action(token, "nav", ["recents"]);
    assert.deepEqual(
      { kind: daemon.inputs.at(-1)?.kind, which: daemon.inputs.at(-1)?.which },
      { kind: "nav", which: "menu" },
    );

    // swipe：两个句柄必须有效，命令顺序 input(swipe) → pointer-move(to) → capture(barrier)。
    const movedTo = await host.action(token, "movePointer", [300, 500]);
    const toPosition = movedTo.position as string;
    const beforeSwipe = daemon.commands.length;
    await host.action(token, "swipe", [position, toPosition, 450]);
    const swipeCommands = daemon.commands.slice(beforeSwipe);
    const swipeInput = swipeCommands.find((command) => command.command === "input");
    assert.deepEqual(
      {
        kind: swipeInput?.kind,
        x1: swipeInput?.x1,
        y1: swipeInput?.y1,
        x2: swipeInput?.x2,
        y2: swipeInput?.y2,
        ms: swipeInput?.ms,
      },
      { kind: "swipe", x1: 100, y1: 200, x2: 300, y2: 500, ms: 450 },
    );
    const swipeOrder = swipeCommands
      .map((command) => command.command)
      .filter(
        (command) => command === "input" || command === "pointer-move" || command === "capture",
      );
    assert.deepEqual(swipeOrder, ["input", "pointer-move", "capture"]);
    assert.deepEqual(daemon.pointer, { x: 300, y: 500 });

    // startApp / screenshot 无屏障走原始画面通道，直接返回当前帧 fresh:true。
    const beforeApp = daemon.commands.length;
    const started = await host.action(token, "startApp", ["com.android.settings"]);
    assert.deepEqual(
      daemon.commands.slice(beforeApp).map((command) => command.command),
      ["status", "start-app", "capture"],
    );
    assert.equal(daemon.commands.at(-1)?.barrier_90k, undefined);
    assert.equal(started.fresh, true);
    const shot = await host.action(token, "screenshot", []);
    assert.equal(shot.fresh, true);
    assert.deepEqual(await host.action(token, "recentApps", []), {
      apps: [{ name: "设置", package: "com.android.settings" }],
    });

    // 仅预览编码流分辨率变化：不改原始坐标、不使旧句柄失效，也不拒绝显示范围内的坐标。
    daemon.setStreamResolution(360, 800);
    const beforeStreamChangeClick = daemon.inputs.length;
    await host.action(token, "clickPointer", [toPosition]);
    assert.equal(daemon.inputs.length, beforeStreamChangeClick + 1);
    assert.deepEqual(
      { x: daemon.inputs.at(-1)?.x, y: daemon.inputs.at(-1)?.y },
      { x: 300, y: 500 },
    );
    const movedAfterStream = await host.action(token, "movePointer", [40, 60]);
    assert.equal(movedAfterStream.image.width, 360);
    assert.equal(movedAfterStream.image.height, 640);

    // TTL 过期：句柄超过 60s 后拒绝，且不发 input。
    nowMs += 60_001;
    const inputsBeforeExpired = daemon.inputs.length;
    await assert.rejects(host.action(token, "clickPointer", [position]), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_INVALID_HANDLE");
      assert.match((error as Error).message, /过期/);
      return true;
    });
    assert.equal(daemon.inputs.length, inputsBeforeExpired);

    // 重建句柄后改分辨率：旧句柄全部失效并报分辨率变化错误。
    const rebuilt = await host.action(token, "movePointer", [10, 20]);
    const rebuiltPosition = rebuilt.position as string;
    daemon.setResolution(720, 1280);
    await assert.rejects(
      host.action(token, "clickPointer", [rebuiltPosition]),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "PHONE_RESOLUTION_CHANGED");
        assert.match((error as Error).message, /分辨率/);
        return true;
      },
    );
    assert.equal(daemon.inputs.length, inputsBeforeExpired);
    // 句柄已被清空：同一新分辨率下再试旧句柄报无效，而不是再次报分辨率变化。
    await assert.rejects(
      host.action(token, "clickPointer", [rebuiltPosition]),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "PHONE_INVALID_HANDLE");
        return true;
      },
    );
    // 新分辨率下重建句柄后可继续操作；恢复旧分辨率同样触发失效。
    const afterChange = await host.action(token, "movePointer", [30, 40]);
    assert.match(afterChange.position as string, /^[0-9a-f]{32}$/);
    daemon.setResolution(360, 640);
    await assert.rejects(
      host.action(token, "clickPointer", [afterChange.position as string]),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "PHONE_RESOLUTION_CHANGED");
        return true;
      },
    );

    // dispose：同步清理并异步释放租约。
    host.dispose();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(daemon.owner, undefined);
    assert.equal(
      daemon.commands.filter((command) => command.command === "lease-release").at(-1)?.client,
      `sandbox-${sessionId}`,
    );
  } finally {
    host.dispose();
  }
});

test("SandboxPhoneHost：busy 外部占用与等待分辨率超时错误明确", async () => {
  const busyDaemon = createFakePhoneDaemon({ busyOwner: "desktop-host" });
  const busyHost = createSandboxPhoneHost({
    sessionId: freshSession("sess_phone_busy"),
    sendCommand: busyDaemon.sendCommand,
  });
  try {
    await assert.rejects(busyHost.open("0123456789abcdef"), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_BUSY");
      assert.match((error as Error).message, /desktop-host/);
      assert.match((error as Error).message, /桌面端手机互联面板/);
      return true;
    });
    assert.equal(busyDaemon.owner, undefined);
  } finally {
    busyHost.dispose();
  }

  // 占用方是其他 AI 会话：文案写成会话引用链接，用户可点击跳到占用会话。
  const ownerSessionId = "sess_26891eef-90bd-4af8-ab29-59145cad81f1";
  const sessionBusyDaemon = createFakePhoneDaemon({
    busyOwner: `sandbox-${ownerSessionId}`,
  });
  const sessionBusyHost = createSandboxPhoneHost({
    sessionId: freshSession("sess_phone_busy_ai"),
    sendCommand: sessionBusyDaemon.sendCommand,
  });
  try {
    await assert.rejects(sessionBusyHost.open("0123456789abcdef"), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_BUSY");
      assert.ok(
        (error as Error).message.includes(
          `[${ownerSessionId}](ycode://session/open?sessionId=${ownerSessionId})`,
        ),
        (error as Error).message,
      );
      assert.ok(!(error as Error).message.includes(`sandbox-${ownerSessionId}`));
      return true;
    });
  } finally {
    sessionBusyHost.dispose();
  }

  const zeroDaemon = createFakePhoneDaemon({ width: 0, height: 0 });
  const zeroHost = createSandboxPhoneHost({
    sessionId: freshSession("sess_phone_zero"),
    sendCommand: zeroDaemon.sendCommand,
    resolutionTimeoutMs: 20,
    resolutionPollMs: 5,
  });
  try {
    const { token } = await zeroHost.open("0123456789abcdef");
    await assert.rejects(zeroHost.action(token, "movePointer", [1, 2]), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_STREAM_NOT_READY");
      assert.match((error as Error).message, /等待手机投屏就绪超时/);
      return true;
    });
  } finally {
    zeroHost.dispose();
  }
});

test("JSVM guest：devices / new Phone thenable / 指针两步 / 动作图片直接交付 emitImage", async () => {
  const daemon = createFakePhoneDaemon({ pngBytes: [1, 2, 3] });
  const sessionId = freshSession("sess_phone_guest");
  const host = createSandboxPhoneHost({
    sessionId,
    sendCommand: daemon.sendCommand,
  });
  const instance = await SandboxInstance.create(undefined, undefined, undefined, undefined, {
    sessionId,
    phoneHost: host,
    imageProcessorPort: fakeImageProcessor().port,
    tinyImagePort: fakeTinyImagePort(),
  });
  try {
    const outcome = await instance.eval(`
      const list = await devices();
      const phone = await new Phone(list[0].hash);
      const isPhone = phone instanceof Phone;
      const moved = await phone.movePointer(10, 20);
      const clicked = await phone.clickPointer(moved.position);
      emitImage(clicked.image);
      const typed = await phone.typeText("hi");
      const keyed = await phone.pressKey("dpad-center");
      const badly = await phone.pressKey("volume-up").then(
        () => "resolved",
        (error) => error.name + ":" + error.message,
      );
      const apps = await phone.recentApps();
      const shot = await phone.screenshot();
      const copy = clicked.image.bytes;
      const copyIsFresh = copy !== clicked.image.bytes;
      copy[0] = 99;
      const unchangedAfterCopyEdit = clicked.image.bytes[0] === 1;
      await phone.stop();
      return JSON.stringify({
        list,
        isPhone,
        position: moved.position,
        movedKeys: Object.keys(moved),
        clickedFresh: clicked.fresh,
        clickedImage: [
          clicked.image instanceof TinyImage,
          Object.isFrozen(clicked.image),
          clicked.image.mimeType,
          clicked.image.width,
          clicked.image.height,
          clicked.image.byteLength,
          clicked.image.bytes instanceof Uint8Array,
          clicked.image.bytes.length,
          copyIsFresh,
          unchangedAfterCopyEdit,
        ],
        typedFresh: typed.fresh,
        keyedFresh: keyed.fresh,
        badly,
        apps,
        shotFresh: shot.fresh,
        shotImageType: shot.image instanceof TinyImage,
      });
    `);
    assert.equal(outcome.result.kind, "completed");
    if (outcome.result.kind !== "completed") return;
    const payload = JSON.parse(outcome.result.returnText ?? "{}") as Record<string, unknown>;
    assert.deepEqual(payload.list, [
      { hash: "0123456789abcdef", name: "Xiaomi 15", status: "online" },
    ]);
    assert.equal(payload.isPhone, true);
    assert.match(String(payload.position), /^[0-9a-f]{32}$/);
    assert.deepEqual(payload.movedKeys, ["image", "position"]);
    assert.equal(payload.clickedFresh, true);
    assert.deepEqual(payload.clickedImage, [
      true,
      true,
      "image/png",
      360,
      640,
      3,
      true,
      3,
      true,
      true,
    ]);
    assert.equal(payload.typedFresh, true);
    assert.equal(payload.keyedFresh, true);
    assert.match(String(payload.badly), /^TypeError:Unsupported key/);
    assert.deepEqual(payload.apps, [{ name: "设置", package: "com.android.settings" }]);
    assert.equal(payload.shotFresh, true);
    assert.equal(payload.shotImageType, true);
    assert.deepEqual(outcome.result.images, [{ base64: b64([1, 2, 3]), mimeType: "image/png" }]);

    // 真实宿主侧的编排顺序：movePointer capture 后，click/type/key 都是 input → 带 barrier 的 capture。
    const commandNames = daemon.commands
      .filter((command) => command.command === "input" || command.command === "capture")
      .map((command) => command.command);
    assert.deepEqual(commandNames, [
      "capture",
      "input",
      "capture",
      "input",
      "capture",
      "input",
      "capture",
      "capture",
    ]);
    const capturesWithBarrier = daemon.commands.filter(
      (command) => command.command === "capture" && command.barrier_90k !== undefined,
    ).length;
    assert.ok(capturesWithBarrier >= 3);
    // guest pressKey 越界在进入宿主前就被拒。
    assert.equal(daemon.commands.filter((command) => command.command === "input").length, 3);
    // stop 释放租约（guest stop 走 phone.stop → host lease-release）。
    assert.equal(daemon.owner, undefined);
    assert.equal(
      daemon.commands.filter((command) => command.command === "lease-release").length,
      1,
    );
  } finally {
    instance.dispose();
    host.dispose();
  }
});

test("JSVM guest：手机动作与 OCR 不自动发图，不触发模型图片规范化", async () => {
  const daemon = createFakePhoneDaemon({ pngBytes: [1, 2, 3] });
  const sessionId = freshSession("sess_phone_no_auto_emit");
  const host = createSandboxPhoneHost({
    sessionId,
    sendCommand: daemon.sendCommand,
  });
  const processor = fakeImageProcessor();
  const instance = await SandboxInstance.create(undefined, undefined, undefined, undefined, {
    sessionId,
    phoneHost: host,
    imageProcessorPort: processor.port,
    tinyImagePort: fakeTinyImagePort(),
  });
  try {
    const outcome = await instance.eval(`
      const list = await devices();
      const phone = await new Phone(list[0].hash);
      const moved = await phone.movePointer(10, 20);
      for (let i = 0; i < 5; i += 1) {
        const clicked = await phone.clickPointer(moved.position);
        await clicked.image.ocr();
      }
      const shot = await phone.screenshot();
      const ocr = await shot.image.ocr();
      await phone.stop();
      return ocr.text;
    `);
    assert.equal(outcome.result.kind, "completed");
    if (outcome.result.kind !== "completed") return;
    assert.equal(outcome.result.returnText, "");
    assert.equal(outcome.result.images, undefined);
    assert.equal(outcome.result.imagesDropped, undefined);
    assert.equal(processor.requests.length, 0);
    assert.equal(daemon.owner, undefined);
  } finally {
    instance.dispose();
    host.dispose();
  }
});

test("JSVM guest：phone.snapshot 返回中心点元素且不交付图片", async () => {
  const daemon = createFakePhoneDaemon({ pngBytes: [1, 2, 3], width: 360, height: 640 });
  const sessionId = freshSession("sess_phone_snapshot");
  const host = createSandboxPhoneHost({
    sessionId,
    sendCommand: daemon.sendCommand,
  });
  const processor = fakeImageProcessor();
  const basePort = fakeTinyImagePort(360, 640);
  const ocrRequests: unknown[] = [];
  const iconRequests: unknown[] = [];
  let ocrCalls = 0;
  let iconCalls = 0;
  const tinyImagePort: SandboxTinyImagePort = {
    ...basePort,
    ocr: async (request) => {
      ocrRequests.push(request);
      ocrCalls += 1;
      if (ocrCalls === 1) {
        return {
          text: "网易云音乐\n登录",
          lines: [
            {
              text: "网易云音乐",
              box: { x: 10, y: 21, width: 101, height: 40 },
              confidence: 0.99,
            },
            {
              text: "登录",
              box: { x: 50, y: 300, width: 61, height: 41 },
              confidence: 0.97,
            },
          ],
          width: 360,
          height: 640,
        };
      }
      return { text: "", lines: [], width: 360, height: 640 };
    },
    icons: async (request) => {
      iconRequests.push(request);
      iconCalls += 1;
      if (iconCalls === 1) {
        return {
          icons: [
            // 与「登录」文字框几乎完全重叠，应被文字元素吸收。
            { label: "✕", box: { x: 55, y: 305, width: 20, height: 20 } },
            // 右上角关闭按钮，独立保留并参与排序。
            { label: "✕", box: { x: 310, y: 100, width: 22, height: 22 } },
          ],
          width: 360,
          height: 640,
        };
      }
      return { icons: [], width: 360, height: 640 };
    },
  };
  const instance = await SandboxInstance.create(undefined, undefined, undefined, undefined, {
    sessionId,
    phoneHost: host,
    imageProcessorPort: processor.port,
    tinyImagePort,
  });
  try {
    const outcome = await instance.eval(`
      const list = await devices();
      const phone = await new Phone(list[0].hash);
      const first = await phone.snapshot();
      const second = await phone.snapshot();
      await phone.stop();
      return JSON.stringify({ first, second });
    `);
    assert.equal(outcome.result.kind, "completed");
    if (outcome.result.kind !== "completed") return;
    const payload = JSON.parse(outcome.result.returnText ?? "{}") as Record<string, unknown>;
    assert.deepEqual(payload.first, {
      screen: { width: 360, height: 640 },
      elements: [
        { text: "网易云音乐", center: { x: 61, y: 41 } },
        { text: "✕", center: { x: 321, y: 111 } },
        { text: "登录", center: { x: 81, y: 321 } },
      ],
    });
    assert.deepEqual(payload.second, {
      screen: { width: 360, height: 640 },
      elements: [],
    });
    assert.equal(outcome.result.images, undefined);
    assert.equal(outcome.result.imagesDropped, undefined);
    assert.equal(processor.requests.length, 0);
    assert.equal(daemon.owner, undefined);
    assert.equal(daemon.commands.filter((command) => command.command === "capture").length, 2);
    assert.equal(daemon.commands.filter((command) => command.command === "pointer-move").length, 0);
    assert.equal(daemon.commands.filter((command) => command.command === "input").length, 0);
    assert.equal(ocrRequests.length, 2);
    assert.equal(iconRequests.length, 2);
    const firstOcr = ocrRequests[0] as { data?: Uint8Array };
    const firstIcons = iconRequests[0] as { data?: Uint8Array };
    assert.deepEqual(Array.from(firstOcr.data ?? []), [1, 2, 3]);
    assert.deepEqual(Array.from(firstIcons.data ?? []), [1, 2, 3]);
  } finally {
    instance.dispose();
    host.dispose();
  }
});

test("实例表：实例销毁 / reset 自动释放租约；resolvePhoneHost 缺席时调用报明确错误", async () => {
  const daemon = createFakePhoneDaemon();
  const sessionId = freshSession("sess_phone_table");
  let nowMs = 1_000;
  const hosts: Array<ReturnType<typeof createSandboxPhoneHost>> = [];
  const table = new SandboxInstanceTable({
    resolvePhoneHost: () => {
      const host = createSandboxPhoneHost({
        sessionId,
        sendCommand: daemon.sendCommand,
        now: () => nowMs,
      });
      hosts.push(host);
      return host;
    },
  });
  try {
    const opened = await table.eval({
      sessionId,
      code: 'globalThis.phone = await new Phone("0123456789abcdef"); return "opened";',
    });
    assert.equal(opened.result.kind, "completed");
    assert.equal(daemon.owner, `sandbox-${sessionId}`);

    // reset 销毁旧实例 → host.dispose 异步发 lease-release。
    await table.reset(sessionId);
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(daemon.owner, undefined);
    assert.equal(
      daemon.commands.filter((command) => command.command === "lease-release").length,
      1,
    );

    // 新实例再次获取租约，会话关闭 dispose(sessionId) 同样自动释放。
    const second = await table.eval({
      sessionId,
      code: 'await new Phone("0123456789abcdef"); return "second";',
    });
    assert.equal(second.result.kind, "completed");
    assert.equal(daemon.owner, `sandbox-${sessionId}`);
    table.dispose(sessionId);
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(daemon.owner, undefined);
    assert.equal(
      daemon.commands.filter((command) => command.command === "lease-release").length,
      2,
    );
  } finally {
    table.disposeAll();
    for (const host of hosts) host.dispose();
  }

  const sessionNoHost = freshSession("sess_phone_no_host");
  const instance = await SandboxInstance.create(undefined, undefined, undefined, undefined, {
    sessionId: sessionNoHost,
  });
  try {
    const outcome = await instance.eval(`
      return devices().then(
        () => "resolved",
        (error) => error.code + "|" + error.message,
      );
    `);
    assert.equal(outcome.result.kind, "completed");
    if (outcome.result.kind === "completed") {
      assert.match(outcome.result.returnText ?? "", /^SANDBOX_PHONE_NO_HOST\|/);
    }
    assert.equal(nowMs, 1_000);
  } finally {
    instance.dispose();
  }
});

test("JSVM guest：new Phone 设备不存在 / busy 拒绝，设备哈希与参数形态校验", async () => {
  const daemon = createFakePhoneDaemon();
  const busyDaemon = createFakePhoneDaemon({ busyOwner: "desktop-host" });
  const sessionId = freshSession("sess_phone_guest_reject");
  const busySession = freshSession("sess_phone_guest_busy");
  const host = createSandboxPhoneHost({ sessionId, sendCommand: daemon.sendCommand });
  const busyHost = createSandboxPhoneHost({
    sessionId: busySession,
    sendCommand: busyDaemon.sendCommand,
  });
  const instance = await SandboxInstance.create(undefined, undefined, undefined, undefined, {
    sessionId,
    phoneHost: host,
  });
  const busyInstance = await SandboxInstance.create(undefined, undefined, undefined, undefined, {
    sessionId: busySession,
    phoneHost: busyHost,
  });
  try {
    const missing = await instance.eval(`
      try {
        await new Phone("ffffffffffffffff");
        return "resolved";
      } catch (error) {
        return error.code + "|" + error.message;
      }
    `);
    assert.equal(missing.result.kind, "completed");
    if (missing.result.kind === "completed") {
      assert.match(missing.result.returnText ?? "", /^PHONE_DEVICE_NOT_FOUND\|未找到手机/);
    }

    const syntax = await instance.eval(`
      const errors = [];
      try { new Phone("bad-hash"); } catch (error) { errors.push(error.name); }
      const phone = await new Phone("0123456789abcdef");
      try {
        const bad = await phone.movePointer(-1, 2);
        errors.push("moved:" + bad.position);
      } catch (error) { errors.push(error.name); }
      await phone.stop();
      return errors.join(",");
    `);
    assert.equal(syntax.result.kind, "completed");
    if (syntax.result.kind === "completed") {
      assert.equal(syntax.result.returnText, "TypeError,TypeError");
    }
    assert.equal(daemon.owner, undefined);

    const busy = await busyInstance.eval(`
      try {
        await new Phone("0123456789abcdef");
        return "resolved";
      } catch (error) {
        return error.code + "|" + error.message;
      }
    `);
    assert.equal(busy.result.kind, "completed");
    if (busy.result.kind === "completed") {
      assert.match(busy.result.returnText ?? "", /^PHONE_BUSY\|.*desktop-host/);
    }
  } finally {
    instance.dispose();
    busyInstance.dispose();
    host.dispose();
    busyHost.dispose();
  }
});

test("SandboxPhoneHost：open 等待 mirror-start 期间 dispose 会释放已获租约且不启动心跳", async () => {
  const daemon = createFakePhoneDaemon();
  const sessionId = freshSession("sess_phone_open_dispose");
  let enteredResolve!: () => void;
  let releaseResolve!: () => void;
  const entered = new Promise<void>((resolve) => {
    enteredResolve = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    releaseResolve = resolve;
  });
  let firstStart = true;
  const host = createSandboxPhoneHost({
    sessionId,
    heartbeatIntervalMs: 15,
    sendCommand: async (command) => {
      if (command.command === "mirror-start" && firstStart) {
        firstStart = false;
        enteredResolve();
        await gate;
      }
      return daemon.sendCommand(command);
    },
  });
  try {
    const opening = host.open("0123456789abcdef");
    await entered;
    host.dispose();
    releaseResolve();
    await assert.rejects(opening, (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_HOST_DISPOSED");
      assert.match((error as Error).message, /宿主已销毁/);
      return true;
    });
    await waitFor(
      () =>
        daemon.owner === undefined &&
        daemon.commands.some((command) => command.command === "lease-release"),
    );
    assert.equal(daemon.owner, undefined, "已取消的 open 必须在 daemon 侧释放刚拿到的租约");
    assert.equal(
      daemon.commands.filter(
        (command) =>
          command.command === "lease-release" && command.client === `sandbox-${sessionId}`,
      ).length,
      1,
    );
    const statusCount = daemon.commands.filter((command) => command.command === "status").length;
    await delay(60);
    assert.equal(
      daemon.commands.filter((command) => command.command === "status").length,
      statusCount,
      "被销毁的 open 不得启动心跳",
    );
  } finally {
    host.dispose();
  }
});

test("SandboxPhoneHost：新的 open 取代等待中的旧 open，旧尝试释放租约后新尝试成功", async () => {
  const daemon = createFakePhoneDaemon();
  const sessionId = freshSession("sess_phone_open_supersede");
  let enteredResolve!: () => void;
  let releaseResolve!: () => void;
  const entered = new Promise<void>((resolve) => {
    enteredResolve = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    releaseResolve = resolve;
  });
  let startCalls = 0;
  const host = createSandboxPhoneHost({
    sessionId,
    heartbeatIntervalMs: 20,
    sendCommand: async (command) => {
      if (command.command === "mirror-start" && startCalls++ === 0) {
        enteredResolve();
        await gate;
      }
      return daemon.sendCommand(command);
    },
  });
  try {
    const first = host.open("0123456789abcdef");
    await entered;
    const second = host.open("0123456789abcdef");
    releaseResolve();
    await assert.rejects(first, (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_HOST_DISPOSED");
      assert.match((error as Error).message, /新的 Phone 实例取代/);
      return true;
    });
    const { token } = await second;
    assert.equal(daemon.owner, `sandbox-${sessionId}`);
    const names = daemon.commands.map((command) => command.command);
    const startIndexes = names.flatMap((name, index) => (name === "mirror-start" ? [index] : []));
    const releaseIndexes = names.flatMap((name, index) =>
      name === "lease-release" ? [index] : [],
    );
    assert.equal(startIndexes.length, 2);
    assert.equal(releaseIndexes.length, 1);
    assert.ok(
      releaseIndexes[0]! > startIndexes[0]! && releaseIndexes[0]! < startIndexes[1]!,
      "旧尝试的 lease-release 必须先于新尝试的 mirror-start",
    );
    await host.stop(token);
    assert.equal(daemon.owner, undefined);
  } finally {
    host.dispose();
  }
});

test("SandboxPhoneHost：心跳发现 daemon 控制权丢失后停止心跳并清空本地租约", async () => {
  for (const nextOwner of [undefined, "desktop-host"]) {
    const daemon = createFakePhoneDaemon();
    const sessionId = freshSession("sess_phone_lease_lost");
    const client = `sandbox-${sessionId}`;
    const host = createSandboxPhoneHost({
      sessionId,
      sendCommand: daemon.sendCommand,
      heartbeatIntervalMs: 15,
    });
    try {
      const { token } = await host.open("0123456789abcdef");
      const statusCount = () =>
        daemon.commands.filter(
          (command) => command.command === "status" && command.client === client,
        ).length;
      const before = statusCount();
      daemon.setOwner(nextOwner);
      await waitFor(() => statusCount() >= before + 1);
      await delay(10);
      const afterDetection = statusCount();
      await delay(60);
      assert.equal(statusCount(), afterDetection, "租约丢失后必须停止心跳");
      await assert.rejects(host.action(token, "screenshot", []), (error: unknown) => {
        assert.equal((error as { code?: string }).code, "PHONE_NO_LEASE");
        return true;
      });
    } finally {
      host.dispose();
    }
  }
});

test("SandboxPhoneHost：投屏会话断开清租约后按 PHONE_MIRROR_DROPPED 分类，与夺权对照", async () => {
  const daemon = createFakePhoneDaemon();
  const sessionId = freshSession("sess_phone_mirror_dropped");
  const client = `sandbox-${sessionId}`;
  const host = createSandboxPhoneHost({
    sessionId,
    sendCommand: daemon.sendCommand,
    heartbeatIntervalMs: 15,
  });
  try {
    const { token } = await host.open("0123456789abcdef");
    const statusCount = () =>
      daemon.commands.filter((command) => command.command === "status" && command.client === client)
        .length;
    const before = statusCount();
    daemon.stopSession("sequence 22 was retransmitted too many times");
    // 心跳读到 status 里的 released 记录：按投屏断开分类清租约并停止心跳。
    await waitFor(() => statusCount() >= before + 1);
    await delay(10);
    const afterDetection = statusCount();
    await delay(60);
    assert.equal(statusCount(), afterDetection, "租约丢失后必须停止心跳");
    await assert.rejects(host.action(token, "screenshot", []), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_MIRROR_DROPPED");
      assert.match((error as Error).message, /投屏会话已断开/);
      assert.match((error as Error).message, /重新获取控制权/);
      assert.match((error as Error).message, /无需向用户确认/);
      return true;
    });

    // 对照组：被桌面端夺权（无 released 记录）仍按 PHONE_NO_LEASE 收口，不自动重抢。
    const reopened = await host.open("0123456789abcdef");
    assert.equal(daemon.owner, client, "重新获取后新租约生效");
    const statusReply = await daemon.sendCommand({ command: "status", client });
    assert.equal(statusReply.released, null, "新租约建立必须清空 released 记录");
    const heartbeatHost = statusCount();
    daemon.setOwner("desktop-host");
    await waitFor(() => statusCount() >= heartbeatHost + 1);
    await delay(60);
    await assert.rejects(host.action(reopened.token, "screenshot", []), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_NO_LEASE");
      assert.match((error as Error).message, /不要自动重新获取/);
      return true;
    });
  } finally {
    host.dispose();
  }
});

test("SandboxPhoneHost：投屏断开后重新获取控制权即可恢复正常操作", async () => {
  const daemon = createFakePhoneDaemon();
  const host = createSandboxPhoneHost({
    sessionId: freshSession("sess_phone_mirror_reopen"),
    sendCommand: daemon.sendCommand,
    heartbeatIntervalMs: 15,
  });
  try {
    const first = await host.open("0123456789abcdef");
    daemon.stopSession("screen locked");
    await assert.rejects(host.action(first.token, "screenshot", []), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_MIRROR_DROPPED");
      assert.match((error as Error).message, /原因：screen locked/);
      return true;
    });
    // 重新 open：新租约建立，旧记录作废，任务按同一流程继续。
    const second = await host.open("0123456789abcdef");
    const shot = await host.action(second.token, "screenshot", []);
    assert.ok(shot.image);
    await host.action(second.token, "movePointer", [10, 20]);
    assert.deepEqual(daemon.pointer, { x: 10, y: 20 });
    await host.stop(second.token);
    assert.equal(daemon.owner, undefined);
  } finally {
    host.dispose();
  }
});

test("SandboxPhoneHost：busy 回复附带本会话投屏停止记录时直接分类为 PHONE_MIRROR_DROPPED", async () => {
  const daemon = createFakePhoneDaemon();
  const sessionId = freshSession("sess_phone_busy_released");
  let override: PhoneControlReply | undefined;
  const host = createSandboxPhoneHost({
    sessionId,
    sendCommand: async (command) => (override ? override : daemon.sendCommand(command)),
  });
  try {
    const { token } = await host.open("0123456789abcdef");
    // 不等心跳：daemon 直接在 busy 回复里带 released，宿主立即按投屏断开分类。
    daemon.stopSession("phone screen locked");
    await assert.rejects(host.action(token, "screenshot", []), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_MIRROR_DROPPED");
      assert.match((error as Error).message, /原因：phone screen locked/);
      return true;
    });
    // released 记录不属于本会话（如被其他会话拿走后残留）时不命中新分类。
    override = {
      ok: false,
      error: "busy",
      owner: null,
      released: { client: "sandbox-sess_other", reason: "mirror_stopped", detail: "x" },
    };
    await assert.rejects(host.action(token, "screenshot", []), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_NO_LEASE");
      return true;
    });
    // reason 不是 mirror_stopped 的记录同样不命中。
    override = {
      ok: false,
      error: "busy",
      owner: null,
      released: { client: `sandbox-${sessionId}`, reason: "unknown", detail: "x" },
    };
    await assert.rejects(host.action(token, "screenshot", []), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_NO_LEASE");
      return true;
    });
  } finally {
    host.dispose();
  }
});

test("JSVM guest 与宿主：手势时长 ms 上限 2000 校验", async () => {
  const hostDaemon = createFakePhoneDaemon();
  const hostSession = freshSession("sess_phone_ms_host");
  const host = createSandboxPhoneHost({
    sessionId: hostSession,
    sendCommand: hostDaemon.sendCommand,
  });
  try {
    const { token } = await host.open("0123456789abcdef");
    const moved = await host.action(token, "movePointer", [10, 20]);
    const position = moved.position as string;
    const before = hostDaemon.inputs.length;
    await assert.rejects(
      host.action(token, "longPressPointer", [position, 2_001]),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "PHONE_INVALID_ARGUMENT");
        assert.match((error as Error).message, /0 到 2000/);
        return true;
      },
    );
    await assert.rejects(
      host.action(token, "swipe", [position, position, 2_001]),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "PHONE_INVALID_ARGUMENT");
        assert.match((error as Error).message, /0 到 2000/);
        return true;
      },
    );
    assert.equal(hostDaemon.inputs.length, before, "越界 ms 不得发 input");
    await host.stop(token);
  } finally {
    host.dispose();
  }

  const daemon = createFakePhoneDaemon();
  const sessionId = freshSession("sess_phone_ms_guest");
  const guestHost = createSandboxPhoneHost({
    sessionId,
    sendCommand: daemon.sendCommand,
  });
  const instance = await SandboxInstance.create(undefined, undefined, undefined, undefined, {
    sessionId,
    phoneHost: guestHost,
    tinyImagePort: fakeTinyImagePort(),
  });
  try {
    const outcome = await instance.eval(`
      const phone = await new Phone("0123456789abcdef");
      const first = await phone.movePointer(10, 20);
      const second = await phone.movePointer(30, 40);
      const errors = [];
      try { await phone.longPressPointer(first.position, 2001); } catch (error) { errors.push(error.name + ":" + error.message); }
      try { await phone.swipe(first.position, second.position, 2001); } catch (error) { errors.push(error.name + ":" + error.message); }
      const accepted = await phone.longPressPointer(first.position, 2000);
      await phone.stop();
      return JSON.stringify({ errors, fresh: accepted.fresh });
    `);
    assert.equal(outcome.result.kind, "completed");
    if (outcome.result.kind === "completed") {
      const payload = JSON.parse(outcome.result.returnText ?? "{}") as {
        errors?: string[];
        fresh?: unknown;
      };
      assert.deepEqual(payload.errors, [
        "TypeError:ms must be between 0 and 2000 milliseconds",
        "TypeError:ms must be between 0 and 2000 milliseconds",
      ]);
      assert.equal(payload.fresh, true);
    }
    const inputs = daemon.inputs.filter((command) => command.command === "input");
    assert.equal(inputs.length, 1, "越界 ms 不得到达 daemon");
    assert.equal(inputs[0]?.kind, "long-press");
    assert.equal(inputs[0]?.ms, 2_000);
    assert.equal(daemon.owner, undefined);
  } finally {
    instance.dispose();
    guestHost.dispose();
  }
});

// ============================================================
// daemon 自动拉起（ensure）：编排、串行锁、冷却与宿主重试路径
// （见 docs/specs/sandbox-phone-control.md「daemon 自动拉起」）
// ============================================================

test("ensurePhoneDaemonRunning：不可达时不预删端点并拉起，并发共用一次拉起", async () => {
  resetPhoneDaemonEnsureState();
  const root = await mkdtemp(join(tmpdir(), "ycode-phone-ensure-"));
  try {
    const env: NodeJS.ProcessEnv = {
      APPDATA: root,
      HOME: root,
      ZCODE_PHONE_CONNECT_BINARY: "/bin/mcl",
    };
    const mirrorDir = join(root, "mcl", "mirror-serve");
    await mkdir(mirrorDir, { recursive: true });
    const controlName = process.platform === "win32" ? "control.json" : "control.sock";
    await writeFile(join(mirrorDir, controlName), "stale");
    await writeFile(join(mirrorDir, "stream.json"), "stale");

    let spawnCount = 0;
    let ready = false;
    const options: EnsurePhoneDaemonOptions = {
      env,
      ping: async () => ready,
      spawnDaemon: async () => {
        spawnCount += 1;
        ready = true;
      },
      readyTimeoutMs: 1_000,
      readyPollMs: 10,
    };

    // 并发两次调用共用同一次拉起（串行锁内一次探测 + 一次 spawn）。
    const [first, second] = await Promise.all([
      ensurePhoneDaemonRunning(options),
      ensurePhoneDaemonRunning(options),
    ]);
    assert.equal(first, "spawned");
    assert.equal(second, "spawned");
    assert.equal(spawnCount, 1);
    // 旧端点文件不被 CLI 预先删除，由新 daemon 确认无人监听后自行替换。
    assert.equal(await readFile(join(mirrorDir, controlName), "utf8"), "stale");
    assert.equal(await readFile(join(mirrorDir, "stream.json"), "utf8"), "stale");

    // daemon 可达后再次调用直接复用，不 spawn。
    const reused = await ensurePhoneDaemonRunning(options);
    assert.equal(reused, "reused");
    assert.equal(spawnCount, 1);
  } finally {
    resetPhoneDaemonEnsureState();
    await rm(root, { recursive: true, force: true });
  }
});

test("ensurePhoneDaemonRunning：单次未响应后再探测可达时复用，不杀不拉起", async () => {
  resetPhoneDaemonEnsureState();
  try {
    let probes = 0;
    let spawnCount = 0;
    let terminateCount = 0;
    const options: EnsurePhoneDaemonOptions = {
      env: { ZCODE_PHONE_CONNECT_BINARY: "/bin/mcl" },
      probe: async () => {
        probes += 1;
        return probes === 1 ? "unresponsive" : "alive";
      },
      spawnDaemon: async () => {
        spawnCount += 1;
      },
      terminateDaemon: async () => {
        terminateCount += 1;
      },
      readyTimeoutMs: 100,
      readyPollMs: 10,
    };
    assert.equal(await ensurePhoneDaemonRunning(options), "reused");
    assert.equal(probes, 2);
    assert.equal(spawnCount, 0);
    assert.equal(terminateCount, 0);
  } finally {
    resetPhoneDaemonEnsureState();
  }
});

test("ensurePhoneDaemonRunning：二次探测确认旧实例已退出时按无监听拉起", async () => {
  resetPhoneDaemonEnsureState();
  try {
    const sequence: Array<"unresponsive" | "unreachable" | "alive"> = [
      "unresponsive",
      "unreachable",
      "alive",
    ];
    let probes = 0;
    let spawnCount = 0;
    let terminateCount = 0;
    const options: EnsurePhoneDaemonOptions = {
      env: { ZCODE_PHONE_CONNECT_BINARY: "/bin/mcl" },
      probe: async () => sequence[Math.min(probes++, sequence.length - 1)] ?? "alive",
      spawnDaemon: async () => {
        spawnCount += 1;
      },
      terminateDaemon: async () => {
        terminateCount += 1;
      },
      readyTimeoutMs: 100,
      readyPollMs: 10,
    };
    assert.equal(await ensurePhoneDaemonRunning(options), "spawned");
    assert.equal(probes, 3);
    assert.equal(spawnCount, 1);
    assert.equal(terminateCount, 0);
  } finally {
    resetPhoneDaemonEnsureState();
  }
});

test("ensurePhoneDaemonRunning：两次未响应且缺 PID 或二进制时不杀、不拉起、不进冷却", async () => {
  resetPhoneDaemonEnsureState();
  const root = await mkdtemp(join(tmpdir(), "ycode-phone-unresponsive-"));
  try {
    const env: NodeJS.ProcessEnv = {
      APPDATA: root,
      HOME: root,
      ZCODE_PHONE_CONNECT_BINARY: "/bin/mcl",
    };
    const mirrorDir = join(root, "mcl", "mirror-serve");
    await mkdir(mirrorDir, { recursive: true });
    const controlName = process.platform === "win32" ? "control.json" : "control.sock";
    await writeFile(join(mirrorDir, controlName), "live");
    await writeFile(join(mirrorDir, "stream.json"), "live");

    let spawnCount = 0;
    let terminateCount = 0;
    let probes = 0;
    let mode: "unresponsive" | "alive" = "unresponsive";
    const options: EnsurePhoneDaemonOptions = {
      env,
      probe: async () => {
        probes += 1;
        return mode;
      },
      spawnDaemon: async () => {
        spawnCount += 1;
      },
      terminateDaemon: async () => {
        terminateCount += 1;
      },
      readyTimeoutMs: 100,
      readyPollMs: 10,
      cooldownMs: 30_000,
    };

    await assert.rejects(ensurePhoneDaemonRunning(options), (error: unknown) => {
      assert.ok(error instanceof PhoneDaemonClientError);
      assert.equal(error.code, "PHONE_DAEMON_UNAVAILABLE");
      assert.equal(error.reason, "timeout");
      assert.match(error.message, /正在运行但没有及时响应/);
      assert.match(error.message, /无法确定服务进程/);
      return true;
    });
    assert.equal(probes, 2);
    assert.equal(spawnCount, 0);
    assert.equal(terminateCount, 0);
    // 不删除仍在运行实例的端点文件，旧租约保持不受影响。
    assert.equal(await readFile(join(mirrorDir, controlName), "utf8"), "live");
    assert.equal(await readFile(join(mirrorDir, "stream.json"), "utf8"), "live");

    // 未进入失败冷却：立刻再次调用仍会先探测。
    await assert.rejects(ensurePhoneDaemonRunning(options), /无法确定服务进程/);
    assert.equal(probes, 4);
    assert.equal(spawnCount, 0);
    assert.equal(terminateCount, 0);

    // 缺随包二进制时即使两次未响应也不杀进程，保持原“暂未响应”提示。
    await assert.rejects(
      ensurePhoneDaemonRunning({ ...options, env: { APPDATA: root, HOME: root } }),
      (error: unknown) => {
        assert.ok(error instanceof PhoneDaemonClientError);
        assert.equal(error.reason, "timeout");
        assert.match(error.message, /正在运行但没有及时响应/);
        assert.match(error.message, /当前控制权保持不变/);
        return true;
      },
    );
    assert.equal(probes, 6);
    assert.equal(spawnCount, 0);
    assert.equal(terminateCount, 0);

    // 恢复响应后直接复用，不追加拉起。
    mode = "alive";
    assert.equal(await ensurePhoneDaemonRunning(options), "reused");
    assert.equal(probes, 7);
    assert.equal(spawnCount, 0);
  } finally {
    resetPhoneDaemonEnsureState();
    await rm(root, { recursive: true, force: true });
  }
});

test("ensurePhoneDaemonRunning：连续两次未响应时校验 PID 强重启并等待新实例就绪", async () => {
  resetPhoneDaemonEnsureState();
  const root = await mkdtemp(join(tmpdir(), "ycode-phone-restart-"));
  try {
    const env: NodeJS.ProcessEnv = {
      APPDATA: root,
      HOME: root,
      ZCODE_PHONE_CONNECT_BINARY: "/bin/mcl",
    };
    const mirrorDir = join(root, "mcl", "mirror-serve");
    await mkdir(mirrorDir, { recursive: true });
    const controlName = process.platform === "win32" ? "control.json" : "control.sock";
    await writeFile(join(mirrorDir, controlName), "live");
    await writeFile(join(mirrorDir, "stream.json"), "live");
    await writeFile(join(mirrorDir, "mirror-serve.pid"), "4321\n");

    let probes = 0;
    let spawnCount = 0;
    const terminated: number[] = [];
    let alive = false;
    const options: EnsurePhoneDaemonOptions = {
      env,
      probe: async () => {
        probes += 1;
        return alive ? "alive" : "unresponsive";
      },
      terminateDaemon: async (pid) => {
        terminated.push(pid);
        // 终止时端点由旧进程残留，CLI 不得预先删除。
        assert.equal(await readFile(join(mirrorDir, controlName), "utf8"), "live");
        assert.equal(await readFile(join(mirrorDir, "stream.json"), "utf8"), "live");
      },
      spawnDaemon: async (binaryPath) => {
        assert.equal(binaryPath, "/bin/mcl");
        spawnCount += 1;
        alive = true;
      },
      readyTimeoutMs: 100,
      readyPollMs: 10,
    };

    assert.equal(await ensurePhoneDaemonRunning(options), "restarted");
    assert.deepEqual(terminated, [4321]);
    assert.equal(spawnCount, 1);
    // 两次探测确认卡死 + 拉起后一次就绪探测。
    assert.equal(probes, 3);
    assert.equal(await readFile(join(mirrorDir, controlName), "utf8"), "live");
  } finally {
    resetPhoneDaemonEnsureState();
    await rm(root, { recursive: true, force: true });
  }
});

test("ensurePhoneDaemonRunning：PID 校验失败或终止失败不进冷却，也不拉起", async () => {
  resetPhoneDaemonEnsureState();
  const root = await mkdtemp(join(tmpdir(), "ycode-phone-terminate-fail-"));
  try {
    const env: NodeJS.ProcessEnv = {
      APPDATA: root,
      HOME: root,
      ZCODE_PHONE_CONNECT_BINARY: "/bin/mcl",
    };
    const mirrorDir = join(root, "mcl", "mirror-serve");
    await mkdir(mirrorDir, { recursive: true });
    await writeFile(join(mirrorDir, "mirror-serve.pid"), "4321\n");

    let spawnCount = 0;
    let failTerminate = true;
    let alive = false;
    const options: EnsurePhoneDaemonOptions = {
      env,
      probe: async () => (alive ? "alive" : "unresponsive"),
      terminateDaemon: async () => {
        if (failTerminate) throw new Error("无法确认进程 4321 是手机互联服务进程");
      },
      spawnDaemon: async () => {
        spawnCount += 1;
        alive = true;
      },
      readyTimeoutMs: 50,
      readyPollMs: 10,
      cooldownMs: 30_000,
    };
    await assert.rejects(ensurePhoneDaemonRunning(options), (error: unknown) => {
      assert.ok(error instanceof PhoneDaemonClientError);
      assert.equal(error.code, "PHONE_DAEMON_UNAVAILABLE");
      assert.equal(error.reason, "timeout");
      assert.match(error.message, /自动重启失败/);
      assert.match(error.message, /无法确认进程/);
      return true;
    });
    assert.equal(spawnCount, 0);

    // 未进入冷却：再次调用会重新探测/终止并完成强重启，而不是直接报“刚刚失败”。
    failTerminate = false;
    assert.equal(await ensurePhoneDaemonRunning(options), "restarted");
    assert.equal(spawnCount, 1);
  } finally {
    resetPhoneDaemonEnsureState();
    await rm(root, { recursive: true, force: true });
  }
});

test("ensurePhoneDaemonRunning：强重启后新实例失败进入冷却并标记旧进程已终止", async () => {
  resetPhoneDaemonEnsureState();
  const root = await mkdtemp(join(tmpdir(), "ycode-phone-restart-fail-"));
  try {
    const env: NodeJS.ProcessEnv = {
      APPDATA: root,
      HOME: root,
      ZCODE_PHONE_CONNECT_BINARY: "/bin/mcl",
    };
    const mirrorDir = join(root, "mcl", "mirror-serve");
    await mkdir(mirrorDir, { recursive: true });
    await writeFile(join(mirrorDir, "mirror-serve.pid"), "4321\n");

    let nowMs = 1_000;
    let spawnCount = 0;
    let probes = 0;
    let spawnThrows = true;
    const options: EnsurePhoneDaemonOptions = {
      env,
      now: () => nowMs,
      probe: async () => {
        probes += 1;
        // 推进假时钟，让就绪轮询的等待超时能够在有限步数内触发。
        nowMs += 50;
        return "unresponsive";
      },
      terminateDaemon: async () => undefined,
      spawnDaemon: async () => {
        spawnCount += 1;
        if (spawnThrows) throw new Error("boom");
      },
      readyTimeoutMs: 40,
      readyPollMs: 10,
      cooldownMs: 30_000,
    };

    await assert.rejects(ensurePhoneDaemonRunning(options), (error: unknown) => {
      assert.ok(error instanceof PhoneDaemonClientError);
      assert.equal(error.code, "PHONE_DAEMON_UNAVAILABLE");
      assert.equal(error.daemonTerminated, true);
      assert.match(error.message, /已终止旧进程/);
      assert.match(error.message, /新服务启动失败/);
      assert.match(error.message, /boom/);
      return true;
    });
    assert.equal(spawnCount, 1);
    assert.equal(probes, 2);

    // 进入冷却期：不再探测、不再 spawn。
    await assert.rejects(ensurePhoneDaemonRunning(options), /刚刚失败/);
    assert.equal(spawnCount, 1);
    assert.equal(probes, 2);

    // 冷却后新进程启动成功但未在时限内就绪：同样标记旧进程已终止。
    nowMs += 31_000;
    spawnThrows = false;
    await assert.rejects(ensurePhoneDaemonRunning(options), (error: unknown) => {
      assert.ok(error instanceof PhoneDaemonClientError);
      assert.equal(error.daemonTerminated, true);
      assert.match(error.message, /已终止旧进程/);
      assert.match(error.message, /新服务启动超时/);
      return true;
    });
    assert.equal(spawnCount, 2);
  } finally {
    resetPhoneDaemonEnsureState();
    await rm(root, { recursive: true, force: true });
  }
});

test("ensurePhoneDaemonRunning：无二进制保持旧提示，失败进入冷却，冷却后恢复", async () => {
  resetPhoneDaemonEnsureState();
  try {
    let nowMs = 1_000;
    let spawnCount = 0;
    const baseOptions = (env: NodeJS.ProcessEnv): EnsurePhoneDaemonOptions => ({
      env,
      ping: async () => false,
      spawnDaemon: async () => {
        spawnCount += 1;
        throw new Error("boom");
      },
      now: () => nowMs,
      cooldownMs: 30_000,
      readyTimeoutMs: 100,
      readyPollMs: 10,
    });

    // 无二进制环境：保持"请先在桌面端打开手机互联面板"的旧提示，不 spawn。
    await assert.rejects(ensurePhoneDaemonRunning(baseOptions({})), (error: unknown) => {
      assert.ok(error instanceof PhoneDaemonClientError);
      assert.equal(error.code, "PHONE_DAEMON_UNAVAILABLE");
      assert.match(error.message, /桌面端/);
      return true;
    });
    assert.equal(spawnCount, 0);

    // 拉起失败：报带原因的中文错误并进入冷却。
    await assert.rejects(
      ensurePhoneDaemonRunning(baseOptions({ ZCODE_PHONE_CONNECT_BINARY: "/bin/mcl" })),
      (error: unknown) => {
        assert.ok(error instanceof PhoneDaemonClientError);
        assert.match(error.message, /自动启动失败/);
        assert.match(error.message, /boom/);
        return true;
      },
    );
    assert.equal(spawnCount, 1);

    // 冷却期内：直接报冷却错误，不再尝试 spawn。
    await assert.rejects(
      ensurePhoneDaemonRunning(baseOptions({ ZCODE_PHONE_CONNECT_BINARY: "/bin/mcl" })),
      (error: unknown) => {
        assert.ok(error instanceof PhoneDaemonClientError);
        assert.match(error.message, /刚刚失败/);
        return true;
      },
    );
    assert.equal(spawnCount, 1);

    // 推进时间超过冷却期后恢复尝试。
    nowMs += 31_000;
    await assert.rejects(
      ensurePhoneDaemonRunning(baseOptions({ ZCODE_PHONE_CONNECT_BINARY: "/bin/mcl" })),
      /自动启动失败/,
    );
    assert.equal(spawnCount, 2);
  } finally {
    resetPhoneDaemonEnsureState();
  }
});

test("SandboxPhoneHost：服务未运行时自动拉起并重试原命令", async () => {
  const daemon = createFakePhoneDaemon();
  let failing = true;
  let ensureCalls = 0;
  const sendCommand = async (command: Record<string, unknown>): Promise<PhoneControlReply> => {
    if (failing) {
      throw new PhoneDaemonClientError(
        "PHONE_DAEMON_UNAVAILABLE",
        "手机互联服务未运行：请先在桌面端打开手机互联面板并连接手机，再重试。",
      );
    }
    return daemon.sendCommand(command);
  };
  const host = createSandboxPhoneHost({
    sessionId: freshSession("sess_phone_ensure_retry"),
    sendCommand,
    ensureDaemon: async () => {
      ensureCalls += 1;
      failing = false;
      return "reused";
    },
  });
  try {
    const list = await host.devices();
    assert.deepEqual(list, [{ hash: "0123456789abcdef", name: "Xiaomi 15", status: "online" }]);
    assert.equal(ensureCalls, 1);
    // daemon 命令收到原始 devices 命令（带 client），重试成功。
    assert.equal(daemon.commands[0]?.command, "devices");
  } finally {
    host.dispose();
  }
});

test("SandboxPhoneHost：daemon 被重新拉起后旧租约按失效收口且不自动重抢", async () => {
  const daemon = createFakePhoneDaemon();
  let failing = false;
  let ensureResult: "spawned" | "reused" = "reused";
  let ensureCalls = 0;
  const sendCommand = async (command: Record<string, unknown>): Promise<PhoneControlReply> => {
    if (failing) {
      throw new PhoneDaemonClientError("PHONE_DAEMON_UNAVAILABLE", "手机互联服务未运行");
    }
    return daemon.sendCommand(command);
  };
  const host = createSandboxPhoneHost({
    sessionId: freshSession("sess_phone_ensure_lease"),
    sendCommand,
    ensureDaemon: async () => {
      ensureCalls += 1;
      return ensureResult;
    },
  });
  try {
    const acquired = await host.open("0123456789abcdef");
    assert.ok(daemon.owner?.startsWith("sandbox-"));

    // daemon 挂掉后被重新拉起：下一个动作按"控制权已释放"收口。
    failing = true;
    ensureResult = "spawned";
    await assert.rejects(host.action(acquired.token, "screenshot", []), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as { code?: string }).code, "PHONE_NO_LEASE");
      assert.match(error.message, /不要自动重新获取/);
      return true;
    });
    assert.equal(ensureCalls, 1);

    // 本地租约已清空：旧 token 的后续动作直接报 PHONE_NO_LEASE，不再触达 daemon。
    await assert.rejects(host.action(acquired.token, "screenshot", []), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_NO_LEASE");
      return true;
    });
    assert.equal(ensureCalls, 1);
  } finally {
    host.dispose();
  }
});

test("SandboxPhoneHost：ensure 报服务正在运行但未响应时保留租约，恢复后继续操作", async () => {
  const daemon = createFakePhoneDaemon();
  let unavailableOnce = false;
  const clientHost = createSandboxPhoneHost({
    sessionId: freshSession("sess_phone_ensure_unresponsive"),
    sendCommand: async (command) => {
      if (unavailableOnce) {
        unavailableOnce = false;
        throw new PhoneDaemonClientError("PHONE_DAEMON_UNAVAILABLE", "手机互联服务未运行");
      }
      return daemon.sendCommand(command);
    },
    ensureDaemon: async () => {
      throw new PhoneDaemonClientError(
        "PHONE_DAEMON_UNAVAILABLE",
        "手机互联服务正在运行但没有及时响应，请稍后重试；当前控制权保持不变。",
        "timeout",
      );
    },
  });
  try {
    const acquired = await clientHost.open("0123456789abcdef");
    assert.ok(daemon.owner?.startsWith("sandbox-"));
    unavailableOnce = true;
    await assert.rejects(clientHost.action(acquired.token, "screenshot", []), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_DAEMON_UNAVAILABLE");
      assert.match((error as Error).message, /正在运行但没有及时响应/);
      return true;
    });
    // ensure 失败不清本地租约，daemon 侧 owner 也不变；恢复后可继续用同一 token。
    assert.ok(daemon.owner?.startsWith("sandbox-"));
    const shot = await clientHost.action(acquired.token, "screenshot", []);
    assert.ok(shot.image);
  } finally {
    clientHost.dispose();
  }
});

test("SandboxPhoneHost：卡死强重启后自动恢复同一手机控制权并保持原 token 重试", async () => {
  const daemon = createFakePhoneDaemon();
  let failing = false;
  let ensureCalls = 0;
  const sendCommand = async (command: Record<string, unknown>): Promise<PhoneControlReply> => {
    if (failing) {
      throw new PhoneDaemonClientError("PHONE_DAEMON_UNAVAILABLE", "手机互联服务未运行");
    }
    return daemon.sendCommand(command);
  };
  const host = createSandboxPhoneHost({
    sessionId: freshSession("sess_phone_restart_recover"),
    sendCommand,
    ensureDaemon: async () => {
      ensureCalls += 1;
      daemon.restart();
      failing = false;
      return "restarted";
    },
  });
  try {
    const acquired = await host.open("0123456789abcdef");
    const client = daemon.owner;
    assert.ok(client?.startsWith("sandbox-"));
    const moved = await host.action(acquired.token, "movePointer", [12, 34]);
    const position = moved.position;
    assert.equal(typeof position, "string");
    const beforeRestart = daemon.commands.length;

    failing = true;
    const shot = await host.action(acquired.token, "screenshot", []);
    assert.ok(shot.image);
    assert.equal(ensureCalls, 1);
    // 同一 client 重新取得同一手机控制权。
    assert.equal(daemon.owner, client);
    // 重连顺序：devices → mirror-start，再重试原命令。
    const afterRestart = daemon.commands.slice(beforeRestart);
    assert.deepEqual(
      afterRestart.slice(0, 2).map((item) => item.command),
      ["devices", "mirror-start"],
    );
    const mirrorStart = afterRestart.find((item) => item.command === "mirror-start");
    assert.equal(mirrorStart?.peer, "did:ab12cd34");
    assert.equal(mirrorStart?.client, client);
    // 旧指针句柄随重启清空失效。
    await assert.rejects(
      host.action(acquired.token, "clickPointer", [position]),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "PHONE_INVALID_HANDLE");
        return true;
      },
    );
  } finally {
    host.dispose();
  }
});

test("SandboxPhoneHost：强重启后重新获取控制权失败按 PHONE_MIRROR_DROPPED 收口且可重新获取", async () => {
  const daemon = createFakePhoneDaemon();
  let failing = false;
  let hideDevice = false;
  let ensureCalls = 0;
  const sendCommand = async (command: Record<string, unknown>): Promise<PhoneControlReply> => {
    if (failing) {
      throw new PhoneDaemonClientError("PHONE_DAEMON_UNAVAILABLE", "手机互联服务未运行");
    }
    if (hideDevice && command.command === "devices") {
      return { ok: true, devices: [] };
    }
    return daemon.sendCommand(command);
  };
  const host = createSandboxPhoneHost({
    sessionId: freshSession("sess_phone_restart_recover_fail"),
    sendCommand,
    ensureDaemon: async () => {
      ensureCalls += 1;
      daemon.restart();
      failing = false;
      hideDevice = true;
      return "restarted";
    },
  });
  try {
    const acquired = await host.open("0123456789abcdef");
    failing = true;
    await assert.rejects(host.action(acquired.token, "screenshot", []), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_MIRROR_DROPPED");
      assert.match((error as Error).message, /已自动重启/);
      return true;
    });
    assert.equal(ensureCalls, 1);
    // 本地租约已清：旧 token 后续直接按 PHONE_MIRROR_DROPPED 收口且不再触达 daemon。
    const commandCount = daemon.commands.length;
    await assert.rejects(host.action(acquired.token, "screenshot", []), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_MIRROR_DROPPED");
      return true;
    });
    assert.equal(daemon.commands.length, commandCount);
    // 设备重新可见后可重新获取控制权继续操作。
    hideDevice = false;
    const again = await host.open("0123456789abcdef");
    const shot = await host.action(again.token, "screenshot", []);
    assert.ok(shot.image);
  } finally {
    host.dispose();
  }
});

test("SandboxPhoneHost：强重启旧进程已终止但新服务未就绪时按 PHONE_MIRROR_DROPPED 清租约", async () => {
  const daemon = createFakePhoneDaemon();
  let failing = false;
  let ensureCalls = 0;
  const sendCommand = async (command: Record<string, unknown>): Promise<PhoneControlReply> => {
    if (failing) {
      throw new PhoneDaemonClientError("PHONE_DAEMON_UNAVAILABLE", "手机互联服务未运行");
    }
    return daemon.sendCommand(command);
  };
  const host = createSandboxPhoneHost({
    sessionId: freshSession("sess_phone_restart_terminated"),
    sendCommand,
    ensureDaemon: async () => {
      ensureCalls += 1;
      daemon.restart();
      throw new PhoneDaemonClientError(
        "PHONE_DAEMON_UNAVAILABLE",
        "手机互联服务已卡死并已终止旧进程，但新服务启动失败（boom）",
        undefined,
        true,
      );
    },
  });
  try {
    const acquired = await host.open("0123456789abcdef");
    failing = true;
    await assert.rejects(host.action(acquired.token, "screenshot", []), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_MIRROR_DROPPED");
      assert.match((error as Error).message, /新服务未能就绪/);
      assert.match((error as Error).message, /新服务启动失败/);
      return true;
    });
    assert.equal(ensureCalls, 1);
    // 本地租约已清空：旧 token 后续直接按 PHONE_MIRROR_DROPPED 收口，不再触发拉起。
    await assert.rejects(host.action(acquired.token, "screenshot", []), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_MIRROR_DROPPED");
      return true;
    });
    assert.equal(ensureCalls, 1);
  } finally {
    host.dispose();
  }
});

test("SandboxPhoneHost：拉起失败把原因带上 PHONE_DAEMON_UNAVAILABLE", async () => {
  const sendCommand = async (): Promise<PhoneControlReply> => {
    throw new PhoneDaemonClientError("PHONE_DAEMON_UNAVAILABLE", "手机互联服务未运行");
  };
  const host = createSandboxPhoneHost({
    sessionId: freshSession("sess_phone_ensure_fail"),
    sendCommand,
    ensureDaemon: async () => {
      throw new PhoneDaemonClientError(
        "PHONE_DAEMON_UNAVAILABLE",
        "手机互联服务刚刚自动启动失败，请稍后重试或在桌面端手机互联面板手动连接。",
      );
    },
  });
  try {
    await assert.rejects(host.devices(), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_DAEMON_UNAVAILABLE");
      assert.match(error.message, /自动启动失败/);
      return true;
    });
  } finally {
    host.dispose();
  }
});

test("SandboxPhoneHost：协议错误不触发自动拉起", async () => {
  const daemon = createFakePhoneDaemon();
  let ensureCalls = 0;
  const sendCommand = async (): Promise<PhoneControlReply> => {
    throw new PhoneDaemonClientError("PHONE_DAEMON_PROTOCOL", "手机互联服务回复无法解析。");
  };
  const host = createSandboxPhoneHost({
    sessionId: freshSession("sess_phone_ensure_protocol"),
    sendCommand,
    ensureDaemon: async () => {
      ensureCalls += 1;
      return "reused";
    },
  });
  try {
    await assert.rejects(host.devices(), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_DAEMON_PROTOCOL");
      return true;
    });
    assert.equal(ensureCalls, 0);
    assert.equal(daemon.commands.length, 0);
  } finally {
    host.dispose();
  }
});

test("SandboxPhoneHost：getSettings/updateSettings 读取与部分更新完整设置且不缓存", async () => {
  const daemon = createFakePhoneDaemon();
  const sessionId = freshSession("sess_phone_settings");
  const host = createSandboxPhoneHost({
    sessionId,
    sendCommand: daemon.sendCommand,
  });
  const defaults = {
    "aiTakeover.dimScreen": true,
    "aiTakeover.screenBrightnessPercent": 0,
    "aiTakeover.silenceAllSounds": true,
    "aiTakeover.soundVolumePercent": 0,
    "screensaver.enabled": true,
    "screensaver.brightnessPercent": 6,
    "screensaver.showHint": true,
  };
  try {
    const { token } = await host.open("0123456789abcdef");
    const initial = await host.action(token, "getSettings", []);
    assert.deepEqual(initial, { settings: defaults });
    const getCommands = () =>
      daemon.commands.filter(
        (command) =>
          command.command === "get-settings" && command.client === `sandbox-${sessionId}`,
      );
    assert.equal(getCommands().length, 1);

    const patch = {
      "aiTakeover.dimScreen": false,
      "aiTakeover.screenBrightnessPercent": 25,
      "screensaver.enabled": false,
      "screensaver.showHint": false,
    };
    const updated = await host.action(token, "updateSettings", [patch]);
    assert.deepEqual(updated, {
      settings: {
        "aiTakeover.dimScreen": false,
        "aiTakeover.screenBrightnessPercent": 25,
        "aiTakeover.silenceAllSounds": true,
        "aiTakeover.soundVolumePercent": 0,
        "screensaver.enabled": false,
        "screensaver.brightnessPercent": 6,
        "screensaver.showHint": false,
      },
    });
    const updateCommand = daemon.commands.find((command) => command.command === "update-settings");
    assert.deepEqual(updateCommand?.patch, patch);
    assert.equal(updateCommand?.client, `sandbox-${sessionId}`);

    // 连续读取必须再次请求 daemon，不能复用上一次结果。
    const reread = await host.action(token, "getSettings", []);
    assert.deepEqual(reread, updated);
    assert.equal(getCommands().length, 2);

    const commandsBeforeInvalid = daemon.commands.length;
    for (const badPatch of [null, [], "text", 7, new Date()]) {
      await assert.rejects(host.action(token, "updateSettings", [badPatch]), (error: unknown) => {
        assert.equal((error as { code?: string }).code, "PHONE_INVALID_ARGUMENT");
        assert.match((error as Error).message, /JSON 对象/);
        return true;
      });
    }
    assert.equal(
      daemon.commands.length,
      commandsBeforeInvalid,
      "非法 patch 必须在宿主侧拒绝，不得发出 daemon 请求",
    );

    // 停止控制后与宿主销毁后都不得再发 daemon 请求。
    await host.stop(token);
    const commandsAfterStop = daemon.commands.length;
    await assert.rejects(host.action(token, "getSettings", []), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_NO_LEASE");
      return true;
    });
    await assert.rejects(host.action(token, "updateSettings", [{}]), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_NO_LEASE");
      return true;
    });
    assert.equal(daemon.commands.length, commandsAfterStop);

    host.dispose();
    const commandsAfterDispose = daemon.commands.length;
    await assert.rejects(host.action(token, "getSettings", []), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_HOST_DISPOSED");
      return true;
    });
    assert.equal(daemon.commands.length, commandsAfterDispose);
  } finally {
    host.dispose();
  }
});

test("SandboxPhoneHost：被夺权后设置调用拒绝且不再发 daemon 请求", async () => {
  const daemon = createFakePhoneDaemon();
  const sessionId = freshSession("sess_phone_settings_revoked");
  const client = `sandbox-${sessionId}`;
  const host = createSandboxPhoneHost({
    sessionId,
    sendCommand: daemon.sendCommand,
    heartbeatIntervalMs: 10,
  });
  try {
    const { token } = await host.open("0123456789abcdef");
    const statusCount = () =>
      daemon.commands.filter((command) => command.command === "status" && command.client === client)
        .length;
    const before = statusCount();
    daemon.setOwner("desktop-host");
    await waitFor(() => statusCount() >= before + 1);
    await delay(15);
    const afterRevoked = daemon.commands.length;
    await assert.rejects(host.action(token, "getSettings", []), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_NO_LEASE");
      return true;
    });
    await assert.rejects(host.action(token, "updateSettings", [{}]), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_NO_LEASE");
      return true;
    });
    assert.equal(daemon.commands.length, afterRevoked);
  } finally {
    host.dispose();
  }
});

test("SandboxPhoneHost：设置错误按约定映射参数错误或命令失败，并校验回复形状", async () => {
  const daemon = createFakePhoneDaemon();
  const sessionId = freshSession("sess_phone_settings_errors");
  let override: PhoneControlReply | undefined;
  let overrideCommand: string | undefined;
  const host = createSandboxPhoneHost({
    sessionId,
    sendCommand: async (command) => {
      if (override && command.command === overrideCommand) return override;
      return daemon.sendCommand(command);
    },
  });
  try {
    const { token } = await host.open("0123456789abcdef");

    overrideCommand = "get-settings";
    override = { ok: false, error: "settings_invalid", message: "不支持的设置项：foo" };
    await assert.rejects(host.action(token, "getSettings", []), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_INVALID_ARGUMENT");
      assert.match((error as Error).message, /不支持的设置项：foo/);
      return true;
    });

    overrideCommand = "update-settings";
    override = {
      ok: false,
      error: "settings_invalid",
      message: "设置项 aiTakeover.soundVolumePercent 必须是 0 到 100 的整数",
    };
    await assert.rejects(
      host.action(token, "updateSettings", [{ "aiTakeover.soundVolumePercent": -1 }]),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "PHONE_INVALID_ARGUMENT");
        assert.match((error as Error).message, /0 到 100 的整数/);
        return true;
      },
    );

    overrideCommand = "get-settings";
    override = {
      ok: false,
      error: "settings_unsupported",
      message: "手机上的 YCode 互联版本过旧，请更新配套软件后再读写设置。",
    };
    await assert.rejects(host.action(token, "getSettings", []), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_COMMAND_FAILED");
      assert.match((error as Error).message, /版本过旧/);
      return true;
    });

    overrideCommand = "update-settings";
    override = { ok: false, error: "settings_failed", message: "无法连接手机" };
    await assert.rejects(host.action(token, "updateSettings", [{}]), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_COMMAND_FAILED");
      assert.match((error as Error).message, /无法连接手机/);
      return true;
    });

    overrideCommand = "get-settings";
    override = { ok: false, error: "busy", owner: { client: "desktop-host", last_seen_ms: 1 } };
    await assert.rejects(host.action(token, "getSettings", []), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_BUSY");
      return true;
    });
    override = { ok: false, error: "busy", owner: null };
    overrideCommand = "update-settings";
    await assert.rejects(host.action(token, "updateSettings", [{}]), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_NO_LEASE");
      return true;
    });

    overrideCommand = "get-settings";
    for (const malformed of [
      { ok: true, settings: { "aiTakeover.dimScreen": true } },
      {
        ok: true,
        settings: {
          "aiTakeover.dimScreen": true,
          "aiTakeover.screenBrightnessPercent": 101,
          "aiTakeover.silenceAllSounds": true,
          "aiTakeover.soundVolumePercent": 0,
          "screensaver.enabled": true,
          "screensaver.brightnessPercent": 6,
          "screensaver.showHint": true,
        },
      },
      {
        ok: true,
        settings: {
          "aiTakeover.dimScreen": "yes",
          "aiTakeover.screenBrightnessPercent": 0,
          "aiTakeover.silenceAllSounds": true,
          "aiTakeover.soundVolumePercent": 0,
          "screensaver.enabled": true,
          "screensaver.brightnessPercent": 6,
          "screensaver.showHint": true,
        },
      },
      {
        ok: true,
        settings: {
          "aiTakeover.dimScreen": true,
          "aiTakeover.screenBrightnessPercent": 0,
          "aiTakeover.silenceAllSounds": true,
          "aiTakeover.soundVolumePercent": 0,
          "screensaver.enabled": true,
          "screensaver.brightnessPercent": 101,
          "screensaver.showHint": true,
        },
      },
      { ok: true },
    ]) {
      override = malformed;
      await assert.rejects(host.action(token, "getSettings", []), (error: unknown) => {
        assert.equal((error as { code?: string }).code, "PHONE_COMMAND_FAILED");
        assert.match((error as Error).message, /设置格式不正确/);
        return true;
      });
    }
  } finally {
    host.dispose();
  }
});

test("SandboxPhoneHost：流码率读取与更新经租约校验、不缓存，非法 patch 不发请求", async () => {
  const daemon = createFakePhoneDaemon();
  const sessionId = freshSession("sess_phone_stream_config");
  const client = `sandbox-${sessionId}`;
  const host = createSandboxPhoneHost({ sessionId, sendCommand: daemon.sendCommand });
  try {
    const { token } = await host.open("0123456789abcdef");
    const initial = await host.action(token, "getStreamConfig", []);
    assert.deepEqual(initial, { maxBitrateBps: 4_000_000 });

    const updated = await host.action(token, "updateStreamConfig", [{ maxBitrateBps: 2_000_000 }]);
    assert.deepEqual(updated, { maxBitrateBps: 2_000_000 });
    assert.equal(daemon.maxBitrateBps, 2_000_000);
    const updateCommand = daemon.commands.find(
      (command) => command.command === "update-stream-config",
    );
    assert.equal(updateCommand?.max_bitrate_bps, 2_000_000);
    assert.equal(updateCommand?.client, client);

    // 连续读取必须再次请求 daemon，不能复用上一次结果。
    const reread = await host.action(token, "getStreamConfig", []);
    assert.deepEqual(reread, { maxBitrateBps: 2_000_000 });
    assert.equal(
      daemon.commands.filter(
        (command) => command.command === "get-stream-config" && command.client === client,
      ).length,
      2,
    );

    // 关键帧请求透传为 request-idr。
    assert.deepEqual(await host.action(token, "requestKeyframe", []), {});
    assert.equal(
      daemon.commands.filter(
        (command) => command.command === "request-idr" && command.client === client,
      ).length,
      1,
    );

    const commandsBeforeInvalid = daemon.commands.length;
    for (const badPatch of [
      null,
      [],
      "text",
      7,
      new Date(),
      {},
      { maxBitrateBps: 1.5 },
      { maxBitrateBps: 999_999 },
      { maxBitrateBps: 8_000_001 },
      { maxBitrateBps: true },
      { bitrate: 4_000_000 },
      { maxBitrateBps: 4_000_000, extra: 1 },
    ]) {
      await assert.rejects(
        host.action(token, "updateStreamConfig", [badPatch]),
        (error: unknown) => {
          assert.equal((error as { code?: string }).code, "PHONE_INVALID_ARGUMENT");
          return true;
        },
      );
    }
    assert.equal(
      daemon.commands.length,
      commandsBeforeInvalid,
      "非法 patch 必须在宿主侧拒绝，不得发出 daemon 请求",
    );

    // 停止控制后三个动作都不得再发 daemon 请求。
    await host.stop(token);
    const commandsAfterStop = daemon.commands.length;
    await assert.rejects(host.action(token, "getStreamConfig", []), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_NO_LEASE");
      return true;
    });
    await assert.rejects(
      host.action(token, "updateStreamConfig", [{ maxBitrateBps: 1_000_000 }]),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "PHONE_NO_LEASE");
        return true;
      },
    );
    await assert.rejects(host.action(token, "requestKeyframe", []), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_NO_LEASE");
      return true;
    });
    assert.equal(daemon.commands.length, commandsAfterStop);

    host.dispose();
    const commandsAfterDispose = daemon.commands.length;
    await assert.rejects(host.action(token, "getStreamConfig", []), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_HOST_DISPOSED");
      return true;
    });
    assert.equal(daemon.commands.length, commandsAfterDispose);
  } finally {
    host.dispose();
  }
});

test("SandboxPhoneHost：流参数与关键帧错误按约定映射并校验回复形状", async () => {
  const daemon = createFakePhoneDaemon();
  const sessionId = freshSession("sess_phone_stream_errors");
  let override: PhoneControlReply | undefined;
  let overrideCommand: string | undefined;
  const host = createSandboxPhoneHost({
    sessionId,
    sendCommand: async (command) => {
      if (override && command.command === overrideCommand) return override;
      return daemon.sendCommand(command);
    },
  });
  try {
    const { token } = await host.open("0123456789abcdef");

    overrideCommand = "update-stream-config";
    override = { ok: false, error: "busy", owner: { client: "desktop-host", last_seen_ms: 1 } };
    await assert.rejects(
      host.action(token, "updateStreamConfig", [{ maxBitrateBps: 1_000_000 }]),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "PHONE_BUSY");
        return true;
      },
    );

    overrideCommand = "get-stream-config";
    override = { ok: false, error: "busy", owner: null };
    await assert.rejects(host.action(token, "getStreamConfig", []), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_NO_LEASE");
      return true;
    });

    overrideCommand = "request-idr";
    override = { ok: false, error: "mirror session is not running" };
    await assert.rejects(host.action(token, "requestKeyframe", []), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_COMMAND_FAILED");
      assert.match((error as Error).message, /mirror session is not running/);
      return true;
    });

    // ok 回复但 config 形状不对：一律按命令失败报回复格式不正确。
    overrideCommand = "get-stream-config";
    for (const malformed of [
      { ok: true },
      { ok: true, config: {} },
      { ok: true, config: { max_bitrate_bps: 0 } },
      { ok: true, config: { max_bitrate_bps: "4000000" } },
      { ok: true, config: { max_bitrate_bps: 1.5 } },
    ]) {
      override = malformed;
      await assert.rejects(host.action(token, "getStreamConfig", []), (error: unknown) => {
        assert.equal((error as { code?: string }).code, "PHONE_COMMAND_FAILED");
        assert.match((error as Error).message, /流参数格式不正确/);
        return true;
      });
    }

    overrideCommand = "update-stream-config";
    override = { ok: true, config: { max_bitrate_bps: "4000000" } };
    await assert.rejects(
      host.action(token, "updateStreamConfig", [{ maxBitrateBps: 4_000_000 }]),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "PHONE_COMMAND_FAILED");
        assert.match((error as Error).message, /流参数格式不正确/);
        return true;
      },
    );
  } finally {
    host.dispose();
  }
});

test("JSVM guest：Phone.getSettings/updateSettings 校验参数与返回形状，停止后不再请求", async () => {
  const daemon = createFakePhoneDaemon();
  const sessionId = freshSession("sess_phone_settings_guest");
  const host = createSandboxPhoneHost({
    sessionId,
    sendCommand: daemon.sendCommand,
  });
  const instance = await SandboxInstance.create(undefined, undefined, undefined, undefined, {
    sessionId,
    phoneHost: host,
  });
  try {
    const outcome = await instance.eval(`
      const phone = await new Phone("0123456789abcdef");
      const initial = await phone.getSettings();
      const updated = await phone.updateSettings({
        "aiTakeover.dimScreen": false,
        "aiTakeover.screenBrightnessPercent": 25,
      });
      const again = await phone.getSettings();
      const errors = [];
      for (const bad of [null, [], "text", 7, new Date()]) {
        try {
          await phone.updateSettings(bad);
          errors.push("resolved");
        } catch (error) {
          errors.push(error.name + ":" + error.code);
        }
      }
      const unchanged = await phone.getSettings();
      await phone.stop();
      try {
        await phone.getSettings();
        errors.push("stopped-get-resolved");
      } catch (error) {
        errors.push("stopped-get:" + error.code);
      }
      try {
        await phone.updateSettings({});
        errors.push("stopped-update-resolved");
      } catch (error) {
        errors.push("stopped-update:" + error.code);
      }
      return JSON.stringify({ initial, updated, again, unchanged, errors });
    `);
    assert.equal(outcome.result.kind, "completed");
    if (outcome.result.kind === "completed") {
      const payload = JSON.parse(outcome.result.returnText ?? "{}") as {
        initial?: unknown;
        updated?: unknown;
        again?: unknown;
        unchanged?: unknown;
        errors?: string[];
      };
      const defaults = {
        "aiTakeover.dimScreen": true,
        "aiTakeover.screenBrightnessPercent": 0,
        "aiTakeover.silenceAllSounds": true,
        "aiTakeover.soundVolumePercent": 0,
        "screensaver.enabled": true,
        "screensaver.brightnessPercent": 6,
        "screensaver.showHint": true,
      };
      const expected = {
        ...defaults,
        "aiTakeover.dimScreen": false,
        "aiTakeover.screenBrightnessPercent": 25,
      };
      assert.deepEqual(payload.initial, defaults);
      assert.deepEqual(payload.updated, expected);
      assert.deepEqual(payload.again, expected);
      assert.deepEqual(payload.unchanged, expected);
      assert.deepEqual(payload.errors, [
        "TypeError:PHONE_INVALID_ARGUMENT",
        "TypeError:PHONE_INVALID_ARGUMENT",
        "TypeError:PHONE_INVALID_ARGUMENT",
        "TypeError:PHONE_INVALID_ARGUMENT",
        "TypeError:PHONE_INVALID_ARGUMENT",
        "stopped-get:PHONE_NO_LEASE",
        "stopped-update:PHONE_NO_LEASE",
      ]);
    }
    const client = `sandbox-${sessionId}`;
    assert.equal(
      daemon.commands.filter(
        (command) => command.command === "get-settings" && command.client === client,
      ).length,
      3,
      "每次 getSettings 与更新后的读取都应重新请求 daemon",
    );
    assert.equal(
      daemon.commands.filter(
        (command) => command.command === "update-settings" && command.client === client,
      ).length,
      1,
      "非法 patch 与停止后的调用不得发 update-settings 请求",
    );
    assert.deepEqual(daemon.settings, {
      "aiTakeover.dimScreen": false,
      "aiTakeover.screenBrightnessPercent": 25,
      "aiTakeover.silenceAllSounds": true,
      "aiTakeover.soundVolumePercent": 0,
      "screensaver.enabled": true,
      "screensaver.brightnessPercent": 6,
      "screensaver.showHint": true,
    });
    assert.equal(daemon.owner, undefined);
  } finally {
    instance.dispose();
    host.dispose();
  }
});

test("JSVM guest：Phone.getStreamConfig/updateStreamConfig/requestKeyframe 校验参数与返回形状", async () => {
  const daemon = createFakePhoneDaemon();
  const sessionId = freshSession("sess_phone_stream_guest");
  const host = createSandboxPhoneHost({ sessionId, sendCommand: daemon.sendCommand });
  const instance = await SandboxInstance.create(undefined, undefined, undefined, undefined, {
    sessionId,
    phoneHost: host,
  });
  try {
    const outcome = await instance.eval(`
      const phone = await new Phone("0123456789abcdef");
      const initial = await phone.getStreamConfig();
      const updated = await phone.updateStreamConfig({ maxBitrateBps: 2000000 });
      const reread = await phone.getStreamConfig();
      const keyframe = String(await phone.requestKeyframe());
      const errors = [];
      for (const bad of [null, [], "text", 7, new Date(), {}, { maxBitrateBps: 1.5 }, { maxBitrateBps: 999999 }, { maxBitrateBps: 8000001 }, { bitrate: 4000000 }, { maxBitrateBps: 4000000, extra: 1 }]) {
        try {
          await phone.updateStreamConfig(bad);
          errors.push("resolved");
        } catch (error) {
          errors.push(error.name + ":" + error.code);
        }
      }
      await phone.stop();
      try {
        await phone.getStreamConfig();
        errors.push("stopped-get-resolved");
      } catch (error) {
        errors.push("stopped-get:" + error.code);
      }
      try {
        await phone.updateStreamConfig({ maxBitrateBps: 1000000 });
        errors.push("stopped-update-resolved");
      } catch (error) {
        errors.push("stopped-update:" + error.code);
      }
      try {
        await phone.requestKeyframe();
        errors.push("stopped-keyframe-resolved");
      } catch (error) {
        errors.push("stopped-keyframe:" + error.code);
      }
      return JSON.stringify({ initial, updated, reread, keyframe, errors });
    `);
    assert.equal(outcome.result.kind, "completed");
    if (outcome.result.kind === "completed") {
      const payload = JSON.parse(outcome.result.returnText ?? "{}") as {
        initial?: unknown;
        updated?: unknown;
        reread?: unknown;
        keyframe?: string;
        errors?: string[];
      };
      assert.deepEqual(payload.initial, { maxBitrateBps: 4_000_000 });
      assert.deepEqual(payload.updated, { maxBitrateBps: 2_000_000 });
      assert.deepEqual(payload.reread, { maxBitrateBps: 2_000_000 });
      assert.equal(payload.keyframe, "undefined", "requestKeyframe 应无返回值");
      assert.deepEqual(payload.errors, [
        "TypeError:PHONE_INVALID_ARGUMENT",
        "TypeError:PHONE_INVALID_ARGUMENT",
        "TypeError:PHONE_INVALID_ARGUMENT",
        "TypeError:PHONE_INVALID_ARGUMENT",
        "TypeError:PHONE_INVALID_ARGUMENT",
        "TypeError:PHONE_INVALID_ARGUMENT",
        "TypeError:PHONE_INVALID_ARGUMENT",
        "TypeError:PHONE_INVALID_ARGUMENT",
        "TypeError:PHONE_INVALID_ARGUMENT",
        "TypeError:PHONE_INVALID_ARGUMENT",
        "TypeError:PHONE_INVALID_ARGUMENT",
        "stopped-get:PHONE_NO_LEASE",
        "stopped-update:PHONE_NO_LEASE",
        "stopped-keyframe:PHONE_NO_LEASE",
      ]);
    }
    const client = `sandbox-${sessionId}`;
    assert.equal(
      daemon.commands.filter(
        (command) => command.command === "get-stream-config" && command.client === client,
      ).length,
      2,
      "每次 getStreamConfig 与更新后的读取都应重新请求 daemon",
    );
    assert.equal(
      daemon.commands.filter(
        (command) => command.command === "update-stream-config" && command.client === client,
      ).length,
      1,
      "非法 patch 与停止后的调用不得发 update-stream-config 请求",
    );
    assert.equal(
      daemon.commands.filter(
        (command) => command.command === "request-idr" && command.client === client,
      ).length,
      1,
      "非法 patch 与停止后的调用不得发 request-idr 请求",
    );
    assert.equal(daemon.maxBitrateBps, 2_000_000);
  } finally {
    instance.dispose();
    host.dispose();
  }
});

test("SandboxPhoneHost：通知列表与清除不依赖租约，映射参数、后续调用与销毁语义", async () => {
  const daemon = createFakePhoneDaemon();
  const sessionId = freshSession("sess_phone_notif");
  const client = `sandbox-${sessionId}`;
  const host = createSandboxPhoneHost({ sessionId, sendCommand: daemon.sendCommand });
  try {
    // 未打开手机、没有租约时即可读取。
    const all = await host.listNotifications();
    assert.equal(all.total, 2);
    assert.equal(all.notifications.length, 2);
    assert.deepEqual(all.notifications[0], {
      package: "com.tencent.mm",
      app_name: "微信",
      key: "0|com.tencent.mm|1|消息|1001",
      id: 1,
      title: "张三",
      text: "在吗",
      sub_text: "微信",
      big_text: "",
      post_time: 1_700_000_000_000,
      when: 1_699_999_999_000,
      clearable: true,
    });
    const listed = () =>
      daemon.commands.filter((command) => command.command === "list-notifications");
    assert.deepEqual(listed()[0], { command: "list-notifications", client });

    const filtered = await host.listNotifications({
      package: "com.tencent.mm",
      appName: "微信",
      content: "在",
    });
    assert.equal(filtered.total, 2);
    assert.deepEqual(listed()[1], {
      command: "list-notifications",
      client,
      package: "com.tencent.mm",
      app_name: "微信",
      content: "在",
    });

    // 三种清除范围映射为对应命令。
    const clearedKey = await host.clearNotifications({
      scope: "key",
      key: "0|com.tencent.mm|1|消息|1001",
    });
    assert.deepEqual(clearedKey, { cleared: 1, skipped: [] });
    const clearedApp = await host.clearNotifications({ scope: "app", package: "com.tencent.mm" });
    assert.deepEqual(clearedApp, { cleared: 1, skipped: [] });
    const clearedAll = await host.clearNotifications({ scope: "all" });
    assert.deepEqual(clearedAll, {
      cleared: 1,
      skipped: [
        {
          key: "0|com.example.music|2|播放中|1002",
          package: "com.example.music",
          reason: "ongoing",
        },
      ],
    });
    const clearedCommands = daemon.commands.filter(
      (command) => command.command === "clear-notifications",
    );
    assert.deepEqual(clearedCommands, [
      { command: "clear-notifications", client, scope: "key", key: "0|com.tencent.mm|1|消息|1001" },
      { command: "clear-notifications", client, scope: "app", package: "com.tencent.mm" },
      { command: "clear-notifications", client, scope: "all" },
    ]);

    // 非法参数必须在宿主侧拒绝且不发请求。
    const beforeInvalid = daemon.commands.length;
    for (const bad of [
      [],
      "text",
      7,
      new Date(),
      { unknown: "x" },
      { package: "" },
      { appName: 1 },
      { content: null },
    ]) {
      await assert.rejects(host.listNotifications(bad), (error: unknown) => {
        assert.equal((error as { code?: string }).code, "PHONE_INVALID_ARGUMENT");
        return true;
      });
    }
    for (const bad of [
      null,
      undefined,
      [],
      "all",
      {},
      { scope: "bad" },
      { scope: "key" },
      { scope: "key", key: "" },
      { scope: "key", key: "a", package: "com.example.app" },
      { scope: "key", key: "中".repeat(171) },
      { scope: "app" },
      { scope: "app", package: "1bad" },
      { scope: "app", package: "bad-name" },
      { scope: "app", package: "com.example.app", key: "a" },
      { scope: "all", key: "a" },
      { scope: "all", package: "com.example.app" },
      { scope: "all", extra: 1 },
    ]) {
      await assert.rejects(host.clearNotifications(bad), (error: unknown) => {
        assert.equal((error as { code?: string }).code, "PHONE_INVALID_ARGUMENT");
        return true;
      });
    }
    assert.equal(daemon.commands.length, beforeInvalid, "非法通知参数不得发出 daemon 请求");

    // 512 字节 ASCII key 与 510 字节中文 key 合法。
    await host.clearNotifications({ scope: "key", key: "a".repeat(512) });
    await host.clearNotifications({ scope: "key", key: "中".repeat(170) });

    // 打开并停止控制后，静态方法仍可用；宿主销毁后拒绝。
    const { token } = await host.open("0123456789abcdef");
    await host.stop(token);
    const afterStop = await host.listNotifications({ content: "在" });
    assert.equal(afterStop.total, 2);
    const afterStopClear = await host.clearNotifications({ scope: "all" });
    assert.equal(afterStopClear.cleared, 1);

    host.dispose();
    const beforeDisposed = daemon.commands.length;
    await assert.rejects(host.listNotifications(), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_HOST_DISPOSED");
      return true;
    });
    await assert.rejects(host.clearNotifications({ scope: "all" }), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PHONE_HOST_DISPOSED");
      return true;
    });
    assert.equal(daemon.commands.length, beforeDisposed);
  } finally {
    host.dispose();
  }
});

test("SandboxPhoneHost：通知错误码映射与回复形状校验", async () => {
  const daemon = createFakePhoneDaemon();
  const sessionId = freshSession("sess_phone_notif_errors");
  let overrideCommand: string | undefined;
  let override: PhoneControlReply | undefined;
  const host = createSandboxPhoneHost({
    sessionId,
    sendCommand: async (command) => {
      if (override && command.command === overrideCommand) return override;
      return daemon.sendCommand(command);
    },
  });
  try {
    const expectNotificationError = async (
      command: "list-notifications" | "clear-notifications",
      reply: PhoneControlReply,
      code: string,
      messagePattern?: RegExp,
    ): Promise<void> => {
      overrideCommand = command;
      override = reply;
      const call =
        command === "list-notifications"
          ? host.listNotifications()
          : host.clearNotifications({ scope: "all" });
      await assert.rejects(call, (error: unknown) => {
        assert.equal((error as { code?: string }).code, code);
        if (messagePattern) assert.match((error as Error).message, messagePattern);
        return true;
      });
    };

    await expectNotificationError(
      "list-notifications",
      {
        ok: false,
        error: "notif_no_listener",
        message: "手机未开启通知使用权：请在「YCode 互联」中开启通知使用权。",
      },
      "PHONE_NOTIF_NO_LISTENER",
      /通知使用权/,
    );
    await expectNotificationError(
      "list-notifications",
      {
        ok: false,
        error: "notif_unsupported",
        message: "手机上的 YCode 互联版本过旧，请更新配套软件。",
      },
      "PHONE_NOTIF_UNSUPPORTED",
      /版本过旧/,
    );
    await expectNotificationError(
      "list-notifications",
      { ok: false, error: "offline", message: "无法定位手机。" },
      "PHONE_DEVICE_OFFLINE",
      /无法定位手机/,
    );
    await expectNotificationError(
      "list-notifications",
      { ok: false, error: "notif_denied", message: "配对密钥被拒绝。" },
      "PHONE_COMMAND_FAILED",
      /配对密钥被拒绝/,
    );
    await expectNotificationError(
      "list-notifications",
      { ok: false, error: "notif_failed", message: "手机处理通知请求失败。" },
      "PHONE_COMMAND_FAILED",
      /处理通知请求失败/,
    );
    await expectNotificationError(
      "list-notifications",
      { ok: false, error: "busy", owner: { client: "desktop-host", last_seen_ms: 1 } },
      "PHONE_BUSY",
    );
    await expectNotificationError(
      "list-notifications",
      { ok: false, error: "busy", owner: null },
      "PHONE_NO_LEASE",
    );
    await expectNotificationError(
      "clear-notifications",
      { ok: false, error: "not_found", message: "该通知已不存在。" },
      "PHONE_NOTIF_NOT_FOUND",
      /已不存在/,
    );
    await expectNotificationError(
      "clear-notifications",
      { ok: false, error: "busy", owner: { client: "desktop-host", last_seen_ms: 1 } },
      "PHONE_BUSY",
    );
    await expectNotificationError(
      "clear-notifications",
      { ok: false, error: "busy", owner: null },
      "PHONE_NO_LEASE",
    );

    overrideCommand = "list-notifications";
    for (const malformed of [
      { ok: true, total: 1 },
      { ok: true, notifications: {}, total: 0 },
      { ok: true, notifications: [], total: -1 },
      {
        ok: true,
        total: 1,
        notifications: [
          {
            package: "com.tencent.mm",
            app_name: "微信",
            key: "k",
            id: 1,
            title: "t",
            text: "x",
            sub_text: "",
            big_text: "",
            post_time: 1,
            when: 1,
            clearable: "yes",
          },
        ],
      },
      {
        ok: true,
        total: 1,
        notifications: [
          {
            package: "com.tencent.mm",
            app_name: "微信",
            key: "k",
            id: 1,
            title: "t",
            text: "x",
            sub_text: "",
            big_text: "",
            post_time: "1",
            when: 1,
            clearable: true,
          },
        ],
      },
    ]) {
      override = malformed;
      await assert.rejects(host.listNotifications(), (error: unknown) => {
        assert.equal((error as { code?: string }).code, "PHONE_COMMAND_FAILED");
        assert.match((error as Error).message, /格式不正确/);
        return true;
      });
    }

    overrideCommand = "clear-notifications";
    for (const malformed of [
      { ok: true },
      { ok: true, cleared: -1, skipped: [] },
      { ok: true, cleared: 1, skipped: {} },
      { ok: true, cleared: 1, skipped: [{ key: "k" }] },
      { ok: true, cleared: 1, skipped: [{ key: "k", package: "p", reason: 3 }] },
    ]) {
      override = malformed;
      await assert.rejects(host.clearNotifications({ scope: "all" }), (error: unknown) => {
        assert.equal((error as { code?: string }).code, "PHONE_COMMAND_FAILED");
        assert.match((error as Error).message, /格式不正确/);
        return true;
      });
    }
  } finally {
    host.dispose();
  }
});

test("JSVM guest：Phone.listNotifications/clearNotifications 静态方法、参数校验与停止后可用", async () => {
  const daemon = createFakePhoneDaemon();
  const sessionId = freshSession("sess_phone_notif_guest");
  const client = `sandbox-${sessionId}`;
  const host = createSandboxPhoneHost({ sessionId, sendCommand: daemon.sendCommand });
  const instance = await SandboxInstance.create(undefined, undefined, undefined, undefined, {
    sessionId,
    phoneHost: host,
  });
  try {
    const outcome = await instance.eval(`
      const listAll = await Phone.listNotifications();
      const listNull = await Phone.listNotifications(null);
      const listFiltered = await Phone.listNotifications({
        package: "com.tencent.mm",
        appName: "微信",
        content: "在",
      });
      const clearedKey = await Phone.clearNotifications({
        scope: "key",
        key: "0|com.tencent.mm|1|消息|1001",
      });
      const clearedApp = await Phone.clearNotifications({ scope: "app", package: "com.tencent.mm" });
      const clearedAll = await Phone.clearNotifications({ scope: "all" });
      const clearedLongKey = await Phone.clearNotifications({ scope: "key", key: "a".repeat(512) });
      const phone = await new Phone("0123456789abcdef");
      await phone.stop();
      const afterStop = await Phone.listNotifications({ content: "x" });
      const afterStopClear = await Phone.clearNotifications({ scope: "all" });
      const badFilters = [];
      for (const bad of [[], "x", 7, new Date(), { foo: "x" }, { package: "" }, { appName: "" }, { content: 1 }, { package: "x", extra: "y" }]) {
        try {
          await Phone.listNotifications(bad);
          badFilters.push("resolved");
        } catch (error) {
          badFilters.push(error.name + ":" + error.code);
        }
      }
      const badClear = [];
      for (const bad of [null, undefined, [], "x", {}, { scope: "bad" }, { scope: "key" }, { scope: "key", key: "" }, { scope: "key", key: "a", package: "com.example.app" }, { scope: "key", key: "中".repeat(171) }, { scope: "app" }, { scope: "app", package: "1bad" }, { scope: "app", package: "bad-name" }, { scope: "app", package: "com.example.app", key: "a" }, { scope: "all", key: "a" }, { scope: "all", package: "com.example.app" }, { scope: "all", extra: 1 }]) {
        try {
          await Phone.clearNotifications(bad);
          badClear.push("resolved");
        } catch (error) {
          badClear.push(error.name + ":" + error.code);
        }
      }
      return JSON.stringify({
        listAll,
        listNull,
        listFiltered,
        clearedKey,
        clearedApp,
        clearedAll,
        clearedLongKey,
        afterStop,
        afterStopClear,
        badFilters,
        badClear,
      });
    `);
    assert.equal(outcome.result.kind, "completed");
    if (outcome.result.kind !== "completed") return;
    const payload = JSON.parse(outcome.result.returnText ?? "{}") as {
      listAll?: { notifications: Array<Record<string, unknown>>; total: number };
      listNull?: { total: number };
      listFiltered?: { total: number };
      clearedKey?: unknown;
      clearedApp?: unknown;
      clearedAll?: unknown;
      clearedLongKey?: unknown;
      afterStop?: { total: number };
      afterStopClear?: unknown;
      badFilters?: string[];
      badClear?: string[];
    };
    assert.equal(payload.listAll?.total, 2);
    assert.equal(payload.listAll?.notifications.length, 2);
    assert.deepEqual(payload.listAll?.notifications[0], {
      package: "com.tencent.mm",
      app_name: "微信",
      key: "0|com.tencent.mm|1|消息|1001",
      id: 1,
      title: "张三",
      text: "在吗",
      sub_text: "微信",
      big_text: "",
      post_time: 1_700_000_000_000,
      when: 1_699_999_999_000,
      clearable: true,
    });
    assert.equal(payload.listNull?.total, 2);
    assert.equal(payload.listFiltered?.total, 2);
    assert.deepEqual(payload.clearedKey, { cleared: 1, skipped: [] });
    assert.deepEqual(payload.clearedApp, { cleared: 1, skipped: [] });
    assert.deepEqual(payload.clearedAll, {
      cleared: 1,
      skipped: [
        {
          key: "0|com.example.music|2|播放中|1002",
          package: "com.example.music",
          reason: "ongoing",
        },
      ],
    });
    assert.deepEqual(payload.clearedLongKey, { cleared: 1, skipped: [] });
    assert.equal(payload.afterStop?.total, 2);
    assert.deepEqual(payload.afterStopClear, payload.clearedAll);
    assert.deepEqual(
      payload.badFilters,
      Array.from({ length: 9 }, () => "TypeError:PHONE_INVALID_ARGUMENT"),
    );
    assert.deepEqual(
      payload.badClear,
      Array.from({ length: 17 }, () => "TypeError:PHONE_INVALID_ARGUMENT"),
    );

    const listCommands = daemon.commands.filter(
      (command) => command.command === "list-notifications" && command.client === client,
    );
    assert.deepEqual(listCommands, [
      { command: "list-notifications", client },
      { command: "list-notifications", client },
      {
        command: "list-notifications",
        client,
        package: "com.tencent.mm",
        app_name: "微信",
        content: "在",
      },
      { command: "list-notifications", client, content: "x" },
    ]);
    const clearCommands = daemon.commands.filter(
      (command) => command.command === "clear-notifications" && command.client === client,
    );
    assert.deepEqual(clearCommands, [
      { command: "clear-notifications", client, scope: "key", key: "0|com.tencent.mm|1|消息|1001" },
      { command: "clear-notifications", client, scope: "app", package: "com.tencent.mm" },
      { command: "clear-notifications", client, scope: "all" },
      { command: "clear-notifications", client, scope: "key", key: "a".repeat(512) },
      { command: "clear-notifications", client, scope: "all" },
    ]);
    assert.equal(daemon.owner, undefined);
  } finally {
    instance.dispose();
    host.dispose();
  }
});

test("SandboxPhoneHost：installServer 不依赖租约与 stop 后可调用，失败映射 PHONE_INSTALL_SERVER_FAILED", async () => {
  const sessionId = freshSession("sess_phone_install_host");
  const daemon = createFakePhoneDaemon();
  let fail = false;
  let calls = 0;
  const host = createSandboxPhoneHost({
    sessionId,
    sendCommand: daemon.sendCommand,
    installServer: async () => {
      calls += 1;
      if (fail) throw new Error("未找到配套软件安装包");
      return { url: "http://192.168.1.10:4321/phonekeeper/" };
    },
  });
  try {
    assert.deepEqual(await host.installServer(), {
      url: "http://192.168.1.10:4321/phonekeeper/",
    });
    const phone = await host.open("0123456789abcdef");
    await host.stop(phone.token);
    const commandsBefore = daemon.commands.length;
    assert.deepEqual(await host.installServer(), {
      url: "http://192.168.1.10:4321/phonekeeper/",
    });
    assert.equal(daemon.commands.length, commandsBefore);
    assert.equal(calls, 2);

    fail = true;
    await assert.rejects(host.installServer(), (error: unknown) => {
      const record = error as { code?: string; message?: string };
      assert.equal(record.code, "PHONE_INSTALL_SERVER_FAILED");
      assert.match(record.message ?? "", /未找到配套软件安装包/);
      return true;
    });
  } finally {
    host.dispose();
  }
  await assert.rejects(host.installServer(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "PHONE_HOST_DISPOSED");
    return true;
  });
});

test("JSVM guest：Phone.installServer 静态方法、stop 后可用与失败错误码", async () => {
  const sessionId = freshSession("sess_phone_install_guest");
  const daemon = createFakePhoneDaemon();
  let fail = false;
  const host = createSandboxPhoneHost({
    sessionId,
    sendCommand: daemon.sendCommand,
    installServer: async () => {
      if (fail) throw new Error("未找到配套软件安装包");
      return { url: "http://192.168.1.10:4321/phonekeeper/" };
    },
  });
  const instance = await SandboxInstance.create(undefined, undefined, undefined, undefined, {
    sessionId,
    phoneHost: host,
  });
  try {
    const success = await instance.eval(`
      const before = await Phone.installServer();
      const phone = await new Phone("0123456789abcdef");
      await phone.stop();
      const after = await Phone.installServer();
      return JSON.stringify({ before, after });
    `);
    assert.equal(success.result.kind, "completed");
    if (success.result.kind !== "completed") return;
    const payload = JSON.parse(success.result.returnText ?? "{}") as {
      before?: unknown;
      after?: unknown;
    };
    assert.deepEqual(payload.before, { url: "http://192.168.1.10:4321/phonekeeper/" });
    assert.deepEqual(payload.after, { url: "http://192.168.1.10:4321/phonekeeper/" });

    fail = true;
    const failure = await instance.eval(`
      try {
        await Phone.installServer();
        return "resolved";
      } catch (error) {
        return error.name + ":" + error.code + ":" + error.message;
      }
    `);
    assert.equal(failure.result.kind, "completed");
    if (failure.result.kind !== "completed") return;
    const text = failure.result.returnText ?? "";
    assert.match(text, /PHONE_INSTALL_SERVER_FAILED/);
    assert.match(text, /未找到配套软件安装包/);
  } finally {
    instance.dispose();
    host.dispose();
  }
});
