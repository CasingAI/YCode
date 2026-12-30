import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PhoneConnectStatus, PhoneConnectVideoChunk } from "@zcode/services";
import type {
  ControlReply,
  MclCommandResult,
  MclLoginProcess,
  MirrorServeDaemon,
  PhoneConnectStreamSocket,
} from "@zcode/services/node";
import { createPhoneConnectRuntime } from "../src/host/phoneConnectService.js";
import type { PhoneConnectDaemonPorts } from "../src/host/phoneConnectService.js";
import { projectDaemonReply } from "../src/host/phoneConnectProjection.js";
import { scopePhoneConnectServiceForAttachment } from "../src/host/phoneConnectAttachmentService.js";
import type { IPhoneConnectService } from "@zcode/services";

/**
 * 纯离线替身：默认模拟"端点文件不存在、没有 daemon 在跑"，任何用例都不碰真实
 * 用户目录。sendCommand 的默认行为是抛"daemon 未运行"（真实 daemonClient 在
 * 端点缺失时的语义），并用 onCommand 记录调用——binary-missing 用例靠它断言
 * "失败后不再继续 sendCommand"。
 */
function createPorts(
  respond?: (commandLine: string) => ControlReply,
  onCommand?: (commandLine: string) => void,
): PhoneConnectDaemonPorts {
  const neverExitDaemon: MirrorServeDaemon = {
    pid: -1,
    onExit: () => undefined,
    kill: () => undefined,
  };
  return {
    readControlEndpoint: () => Promise.resolve(null),
    readStreamPort: () => Promise.resolve(null),
    removeStaleEndpoints: () => Promise.resolve(),
    sendCommand: (commandLine) => {
      onCommand?.(commandLine);
      const reply = respond?.(commandLine);
      if (reply) return Promise.resolve(reply);
      return Promise.reject(new Error("mirror-serve daemon 未运行（端点文件不存在）"));
    },
    spawnDaemon: () => neverExitDaemon,
    openStreamSocket: () => Promise.reject(new Error("测试替身不提供 stream socket")),
    runMclCommand: () => Promise.resolve({ exitCode: 1, stdout: "", stderr: "" }),
    spawnLogin: () => {
      throw new Error("测试替身未配置登录进程");
    },
  };
}

/**
 * 可驱动的 login 进程替身：测试里手动吐 stdout 行、触发退出，
 * 与真实 `mcl login` 的「打印 QR 行 → 等扫码 → 落盘 → 退出」节奏一致。
 */
function createFakeLoginProcess() {
  const lines: ((line: string) => void)[] = [];
  const exits: ((code: number | null) => void)[] = [];
  let killed = false;
  const process: MclLoginProcess = {
    pid: -1,
    onLine(listener) {
      lines.push(listener);
    },
    onExit(listener) {
      exits.push(listener);
    },
    kill() {
      killed = true;
      for (const listener of exits) listener(null);
    },
  };
  return {
    process,
    emitLine(line: string) {
      for (const listener of lines) listener(line);
    },
    exit(code: number | null) {
      for (const listener of exits) listener(code);
    },
    isKilled: () => killed,
  };
}

function metaFrame(meta: { codec: string; width: number; height: number }): Uint8Array {
  const payload = Buffer.from(JSON.stringify(meta), "utf8");
  const header = Buffer.alloc(14);
  header.writeUInt8(2, 0);
  header.writeUInt8(0, 1);
  header.writeBigUInt64LE(0n, 2);
  header.writeUInt32BE(payload.length, 10);
  return new Uint8Array(Buffer.concat([header, payload]));
}

function videoFrame(seq: number, keyframe: boolean, payload: Uint8Array): Uint8Array {
  const header = Buffer.alloc(14);
  header.writeUInt8(1, 0);
  header.writeUInt8(keyframe ? 1 : 0, 1);
  header.writeBigUInt64LE(BigInt(seq), 2);
  header.writeUInt32BE(payload.length, 10);
  return new Uint8Array(Buffer.concat([header, payload]));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(cond: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond() && Date.now() < deadline) {
    await delay(5);
  }
}

interface ControllableSocket {
  socket: PhoneConnectStreamSocket;
  emitData(chunk: Uint8Array): void;
  emitClose(): void;
  destroyed(): boolean;
}

function createControllableSocket(): ControllableSocket {
  const dataListeners: ((chunk: Uint8Array) => void)[] = [];
  const closeListeners: (() => void)[] = [];
  let isDestroyed = false;
  const socket: PhoneConnectStreamSocket = {
    on: (event: string, listener: (arg: never) => void) => {
      if (event === "data") dataListeners.push(listener as (chunk: Uint8Array) => void);
      if (event === "close") closeListeners.push(listener as () => void);
      return undefined;
    },
    destroy: () => {
      if (isDestroyed) return;
      isDestroyed = true;
      for (const listener of closeListeners) listener();
    },
  };
  return {
    socket,
    emitData: (chunk) => {
      for (const listener of dataListeners) listener(chunk);
    },
    emitClose: () => {
      for (const listener of closeListeners) listener();
    },
    destroyed: () => isDestroyed,
  };
}

describe("createPhoneConnectRuntime 失败语义", () => {
  it("binary-missing 时 listDevices 抛真实根因，不再 sendCommand 报'端点文件不存在'", async () => {
    const commands: string[] = [];
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => undefined,
      ports: createPorts(undefined, (commandLine) => commands.push(commandLine)),
    });
    try {
      await assert.rejects(
        runtime.service.listDevices(),
        /未找到 mcl 二进制/,
        "listDevices 必须抛 binary-missing 的原始文案，而不是 sendCommand 的第二错误",
      );
      // 关键回归断言：ensureDaemon 失败后不允许继续发 devices 命令
      // （status ping 仍会出现——ensureDaemon 先探测既有 daemon，这是正常路径）。
      assert.equal(
        commands.filter((commandLine) => commandLine.includes('"devices"')).length,
        0,
        "daemon 未就绪时不得继续发 devices 命令（否则'端点文件不存在'掩盖真实根因）",
      );
      const status = await runtime.service.getStatus();
      assert.equal(status.state, "error");
      assert.equal(status.errorCode, "binary-missing");
    } finally {
      await runtime.dispose();
    }
  });

  it("binary-missing 时 startMirror（runCommand 路径）同样抛真实根因", async () => {
    const commands: string[] = [];
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => undefined,
      ports: createPorts(undefined, (commandLine) => commands.push(commandLine)),
    });
    try {
      await assert.rejects(runtime.service.startMirror("did:test"), /未找到 mcl 二进制/);
      assert.equal(
        commands.filter((commandLine) => commandLine.includes("mirror-start")).length,
        0,
        "runCommand 不得在 daemon 未就绪时继续发 mirror-start 命令",
      );
    } finally {
      await runtime.dispose();
    }
  });

  it("daemon 正常应答时 listDevices 返回设备列表（正常路径不回归）", async () => {
    const commands: string[] = [];
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      // 模拟外部 daemon 已在跑：status ping 通，devices 返回快照。
      ports: createPorts(
        (commandLine) => {
          if (commandLine.includes('"devices"')) {
            return {
              ok: true,
              devices: [{ did: "d1", name: "小米手机", ip: "192.168.1.2", port: 6000 }],
            } as ControlReply;
          }
          return { ok: true } as ControlReply;
        },
        (commandLine) => commands.push(commandLine),
      ),
    });
    try {
      const devices = await runtime.service.listDevices();
      // 未查询账号（无 uidHash 缓存）→ 全部 unknown，不猜测归属。
      assert.deepEqual(devices, [
        {
          did: "d1",
          name: "小米手机",
          ip: "192.168.1.2",
          port: 6000,
          sameAccount: "unknown",
          status: "online",
        },
      ]);
      assert.ok(
        commands
          .filter((c) => c.includes("devices"))
          .every((c) => c.includes('"client":"desktop-host"')),
        "devices 命令必须携带 client=desktop-host",
      );
      assert.equal((await runtime.service.getStatus()).state, "running");
    } finally {
      await runtime.dispose();
    }
  });
});

describe("createPhoneConnectRuntime 账号与扫码登录", () => {
  it("getAccount 投影 loggedIn+certOk+uidHash；二进制缺失返回未登录", async () => {
    // account 与 cert-status 两条探测并行发出。
    const probeArgs: string[][] = [];
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...createPorts(),
        runMclCommand: (binaryPath, args) => {
          probeArgs.push(args);
          const exitCode = args.includes("account") || args.includes("cert-status") ? 0 : 1;
          return Promise.resolve({
            exitCode,
            stdout: args.includes("cert-status")
              ? "bundle      C:/users/x/identity.json\nuid hash    A1B2\ndid short   ab12"
              : "user id     ***",
            stderr: "",
          } satisfies MclCommandResult);
        },
      },
    });
    try {
      assert.deepEqual(await runtime.service.getAccount(), {
        loggedIn: true,
        certOk: true,
        uidHash: "A1B2",
      });
      assert.ok(
        probeArgs.some((args) => args.includes("cert-status")),
        "证书包探测必须发出（已登录 ≠ 可用）",
      );
    } finally {
      await runtime.dispose();
    }

    // 账号在、证书缺失（--no-enroll / enroll 失败过）：loggedIn=true 而 certOk=false。
    const certMissing = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...createPorts(),
        runMclCommand: (binaryPath, args) =>
          Promise.resolve({
            exitCode: args.includes("account") ? 0 : 1,
            stdout: "",
            stderr: "",
          } satisfies MclCommandResult),
      },
    });
    try {
      assert.deepEqual(await certMissing.service.getAccount(), { loggedIn: true, certOk: false });
    } finally {
      await certMissing.dispose();
    }

    const notLoggedIn = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: createPorts(),
    });
    try {
      assert.deepEqual(await notLoggedIn.service.getAccount(), { loggedIn: false, certOk: false });
    } finally {
      await notLoggedIn.dispose();
    }

    const binaryMissing = createPhoneConnectRuntime({
      resolveBinaryPath: () => undefined,
      ports: createPorts(),
    });
    try {
      assert.deepEqual(await binaryMissing.service.getAccount(), {
        loggedIn: false,
        certOk: false,
      });
    } finally {
      await binaryMissing.dispose();
    }
  });

  it("startLogin 解析 expires 与 Login URL 行发出 waiting，退出码 0 收尾 success", async () => {
    const login = createFakeLoginProcess();
    const events: { phase: string; qrUrl?: string; expiresAt?: number }[] = [];
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...createPorts(),
        spawnLogin: () => login.process,
      },
    });
    try {
      runtime.service.onDidChangeLogin((state) => events.push(state));
      await runtime.service.startLogin();
      const beforeExpires = Date.now();
      login.emitLine("Xiaomi Passport QR login (expires in 300s):");
      // expires 行先于 Login URL 行到达：waiting 先带过期时刻，再补登录链接。
      assert.equal(events.length, 2);
      assert.ok(
        (events[1]?.expiresAt ?? 0) >= beforeExpires + 300_000 - 1000 &&
          (events[1]?.expiresAt ?? 0) <= beforeExpires + 300_000 + 1000,
        "expiresAt 必须等于收到行时刻 + N 秒",
      );
      // UI 在面板内自绘二维码，内容本体是 Login URL（不是 QR image 图片外链）。
      login.emitLine("  QR image : https://account.xiaomi.com/qr-image/abc");
      login.emitLine("  Login URL: https://account.xiaomi.com/qr/abc");
      login.emitLine("saved standalone Xiaomi account to account.json (user ***, uid_hash abcd)");
      assert.deepEqual(events.slice(2), [
        {
          phase: "waiting",
          qrUrl: "https://account.xiaomi.com/qr/abc",
          expiresAt: events[1]?.expiresAt,
        },
        { phase: "enrolling" },
      ]);
      login.exit(0);
      assert.deepEqual(events.at(-1), { phase: "success" });
    } finally {
      await runtime.dispose();
    }
  });

  it("登录失败按原始输出分类 errorCode：过期 → qr-expired，原文降级为详情", async () => {
    const login = createFakeLoginProcess();
    const events: { phase: string; error?: string; errorCode?: string }[] = [];
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...createPorts(),
        spawnLogin: () => login.process,
      },
    });
    try {
      runtime.service.onDidChangeLogin((state) => events.push(state));
      await runtime.service.startLogin();
      login.emitLine("mcl: QR login failed or expired: session closed");
      login.exit(1);
      assert.deepEqual(events.at(-1), {
        phase: "failed",
        errorCode: "qr-expired",
        error: "mcl: QR login failed or expired: session closed",
      });
    } finally {
      await runtime.dispose();
    }

    // 无过期特征的失败归 generic。
    const generic = createFakeLoginProcess();
    const genericEvents: { phase: string; errorCode?: string }[] = [];
    const runtime2 = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: { ...createPorts(), spawnLogin: () => generic.process },
    });
    try {
      runtime2.service.onDidChangeLogin((state) => genericEvents.push(state));
      await runtime2.service.startLogin();
      generic.emitLine("mcl: network unreachable");
      generic.exit(1);
      assert.deepEqual(genericEvents.at(-1)?.errorCode, "generic");
    } finally {
      await runtime2.dispose();
    }
  });

  it("cancelLogin 杀掉登录进程并以 failed(cancelled) 收尾；await 后可立即重新登录", async () => {
    const login = createFakeLoginProcess();
    const events: { phase: string; errorCode?: string }[] = [];
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...createPorts(),
        spawnLogin: () => login.process,
      },
    });
    try {
      runtime.service.onDidChangeLogin((state) => events.push(state));
      await runtime.service.startLogin();
      await runtime.service.cancelLogin();
      assert.ok(login.isKilled(), "cancelLogin 必须杀掉登录进程");
      assert.deepEqual(events.at(-1), { phase: "failed", errorCode: "cancelled" });
      // cancelLogin resolve 于退出回调完成之后：立即 startLogin 不应撞重入保护
      // （「重新扫码」路径依赖这个顺序）。
      const retry = createFakeLoginProcess();
      const runtime2 = createPhoneConnectRuntime({
        resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
        ports: { ...createPorts(), spawnLogin: () => retry.process },
      });
      try {
        await runtime2.service.startLogin();
        await runtime2.service.cancelLogin();
        await runtime2.service.startLogin();
        assert.ok(retry.isKilled());
      } finally {
        await runtime2.dispose();
      }
    } finally {
      await runtime.dispose();
    }
  });

  it("二进制缺失时 startLogin 拒绝且不 spawn 登录进程", async () => {
    let spawned = false;
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => undefined,
      ports: {
        ...createPorts(),
        spawnLogin: () => {
          spawned = true;
          return createFakeLoginProcess().process;
        },
      },
    });
    try {
      await assert.rejects(runtime.service.startLogin(), /未找到 mcl 二进制/);
      assert.equal(spawned, false);
    } finally {
      await runtime.dispose();
    }
  });
});

describe("createPhoneConnectRuntime 设备账号比对", () => {
  it("listDevices 用本地账号哈希标注 sameAccount 并排序：yes → unknown → no", async () => {
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...createPorts((commandLine) => {
          if (commandLine.includes('"devices"')) {
            return {
              ok: true,
              devices: [
                // 故意乱序：daemon 发现顺序为 other → same → unknown。
                {
                  did: "d-other",
                  name: "别人手机",
                  ip: "192.168.1.3",
                  port: 6000,
                  account_hash: "FFFF",
                },
                {
                  did: "d-same",
                  name: "我的手机",
                  ip: "192.168.1.2",
                  port: 6000,
                  account_hash: "A1B2",
                },
                {
                  did: "d-unknown",
                  name: "无广播",
                  ip: "192.168.1.4",
                  port: 6000,
                  account_hash: null,
                },
              ],
            } as ControlReply;
          }
          return { ok: true } as ControlReply;
        }),
        runMclCommand: (binaryPath, args) =>
          Promise.resolve({
            exitCode: args.includes("account") || args.includes("cert-status") ? 0 : 1,
            stdout: args.includes("cert-status") ? "uid hash    A1B2" : "",
            stderr: "",
          } satisfies MclCommandResult),
      },
    });
    try {
      // 未查询账号前全部 unknown（不猜测归属）。
      const before = await runtime.service.listDevices();
      assert.deepEqual(
        before.map((device) => device.sameAccount),
        ["unknown", "unknown", "unknown"],
      );
      // 面板打开时查询账号 → 缓存 uidHash → 之后每次刷新都做比对。
      await runtime.service.getAccount();
      const devices = await runtime.service.listDevices();
      assert.deepEqual(devices, [
        {
          did: "d-same",
          name: "我的手机",
          ip: "192.168.1.2",
          port: 6000,
          sameAccount: "yes",
          status: "online",
        },
        {
          did: "d-unknown",
          name: "无广播",
          ip: "192.168.1.4",
          port: 6000,
          sameAccount: "unknown",
          status: "online",
        },
        {
          did: "d-other",
          name: "别人手机",
          ip: "192.168.1.3",
          port: 6000,
          sameAccount: "no",
          status: "online",
        },
      ]);
    } finally {
      await runtime.dispose();
    }
  });

  it("listDevices 投影在线状态，并在同账号组内按在线→待机→离线排序", async () => {
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...createPorts((commandLine) => {
          if (commandLine.includes('"devices"')) {
            return {
              ok: true,
              devices: [
                {
                  did: "d-same-offline",
                  name: "离线同账号",
                  ip: "192.168.1.2",
                  port: 6000,
                  account_hash: "A1B2",
                  online: false,
                  discovered: true,
                },
                {
                  did: "d-same-standby",
                  name: "待机同账号",
                  ip: "192.168.1.3",
                  port: 6000,
                  account_hash: "A1B2",
                  online: true,
                  discovered: false,
                },
                {
                  did: "d-same-online-a",
                  name: "在线同账号甲",
                  ip: "192.168.1.4",
                  port: 6000,
                  account_hash: "A1B2",
                  online: true,
                  discovered: true,
                },
                {
                  did: "d-same-online-b",
                  name: "在线同账号乙",
                  ip: "192.168.1.5",
                  port: 6000,
                  account_hash: "A1B2",
                  online: true,
                  discovered: true,
                },
                {
                  did: "d-other-standby",
                  name: "待机其他账号",
                  ip: "192.168.1.6",
                  port: 6000,
                  account_hash: "FFFF",
                  online: true,
                  discovered: false,
                },
              ],
            } as ControlReply;
          }
          return { ok: true } as ControlReply;
        }),
        runMclCommand: (binaryPath, args) =>
          Promise.resolve({
            exitCode: args.includes("account") || args.includes("cert-status") ? 0 : 1,
            stdout: args.includes("cert-status") ? "uid hash    A1B2" : "",
            stderr: "",
          } satisfies MclCommandResult),
      },
    });
    try {
      await runtime.service.getAccount();
      const devices = await runtime.service.listDevices();
      assert.deepEqual(
        devices.map((device) => [device.did, device.sameAccount, device.status]),
        [
          ["d-same-online-a", "yes", "online"],
          ["d-same-online-b", "yes", "online"],
          ["d-same-standby", "yes", "standby"],
          ["d-same-offline", "yes", "offline"],
          ["d-other-standby", "no", "standby"],
        ],
      );
    } finally {
      await runtime.dispose();
    }
  });
});

describe("createPhoneConnectRuntime 登录后的 daemon 重启", () => {
  it("投屏中登录成功不打断会话；stopMirror 后补做重启（旧身份 daemon 不复用）", async () => {
    let daemonUp = false;
    let sessionActive = false;
    let shutdownCount = 0;
    let daemonKilled = false;
    const login = createFakeLoginProcess();
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...createPorts((commandLine) => {
          // daemon 未 spawn 前按"端点不存在"拒绝，逼 ensureDaemon 走 spawn 路径
          // （重启语义只对自己 spawn 的实例生效，ownsDaemon 必须为 true）。
          if (commandLine.includes('"status"') && !daemonUp) return undefined;
          if (commandLine.includes('"status"')) {
            return {
              ok: true,
              running: sessionActive,
              stream: sessionActive ? { codec: "h264", width: 1080, height: 2400 } : undefined,
            } as ControlReply;
          }
          if (commandLine.includes('"mirror-start"')) {
            sessionActive = true;
            return { ok: true } as ControlReply;
          }
          if (commandLine.includes('"mirror-stop"')) {
            sessionActive = false;
            return { ok: true } as ControlReply;
          }
          if (commandLine.includes('"shutdown"')) {
            shutdownCount += 1;
            return { ok: true } as ControlReply;
          }
          return { ok: true } as ControlReply;
        }),
        // 默认替身的 spawnDaemon 永不退出；这里换成可观察 kill 的替身。
        spawnDaemon: () => {
          daemonUp = true;
          return {
            pid: -2,
            onExit: () => undefined,
            kill: () => {
              daemonKilled = true;
            },
          };
        },
        spawnLogin: () => login.process,
      },
    });
    try {
      const statusAfterEnsure = await runtime.service.ensureDaemon();
      assert.equal(statusAfterEnsure.state, "running");
      // 打开投屏会话（streaming = true）。
      await runtime.service.startMirror("did:ab12");
      assert.equal((await runtime.service.getStatus()).streaming, true);
      // 投屏中登录成功：会话不打断，也不立刻重启 daemon。
      // runtime 只在 startLogin 里才 spawn 登录进程并注册监听，必须先真正发起。
      await runtime.service.startLogin();
      login.emitLine("Xiaomi Passport QR login (expires in 300s):");
      login.emitLine("  Login URL: https://account.xiaomi.com/qr/abc");
      login.exit(0);
      assert.equal(shutdownCount, 0, "投屏中登录成功不得立刻重启 daemon");
      assert.equal(daemonKilled, false);
      assert.equal((await runtime.service.getStatus()).streaming, true);
      // 停止投屏 → 补做重启：shutdown 发出、kill 调用、状态回 stopped。
      await runtime.service.stopMirror();
      assert.equal(shutdownCount, 1, "stopMirror 后必须补做 daemon 重启");
      assert.equal(daemonKilled, true);
      const stopped = await runtime.service.getStatus();
      assert.equal(stopped.state, "stopped");
      assert.equal(stopped.streaming, false);
    } finally {
      await runtime.dispose();
    }
  });
});

describe("createPhoneConnectRuntime stream watcher 自愈", () => {
  /** 等待补连微任务链落地（refreshFromDaemon 里的补连是 void 不 await）。 */
  async function waitForConnects(getCount: () => number, expected: number): Promise<void> {
    for (let i = 0; i < 50 && getCount() < expected; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it("面板先开（daemon 未起）订阅不丢失，mirror-start 后状态刷新补连并转发帧", async () => {
    let daemonUp = false;
    let sessionActive = false;
    let socketConnects = 0;
    const dataListeners: ((chunk: Uint8Array) => void)[] = [];
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...createPorts((commandLine) => {
          // daemon 未 spawn 前端点不存在：逼 ensureDaemon 走 spawn 路径。
          if (commandLine.includes('"status"') && !daemonUp) return undefined;
          if (commandLine.includes('"status"')) {
            return {
              ok: true,
              running: sessionActive,
              stream: sessionActive ? { codec: "h264", width: 1080, height: 2400 } : undefined,
            } as ControlReply;
          }
          if (commandLine.includes('"mirror-start"')) {
            sessionActive = true;
            return { ok: true } as ControlReply;
          }
          if (commandLine.includes('"mirror-stop"')) {
            sessionActive = false;
            return { ok: true } as ControlReply;
          }
          return { ok: true } as ControlReply;
        }),
        // stream 端点文件随 daemon spawn 出现：未起时订阅必然连不上。
        readStreamPort: () => Promise.resolve(daemonUp ? 7777 : null),
        spawnDaemon: () => {
          daemonUp = true;
          return { pid: -2, onExit: () => undefined, kill: () => undefined };
        },
        openStreamSocket: () => {
          socketConnects += 1;
          return Promise.resolve({
            on: (event: string, listener: (chunk: Uint8Array) => void) => {
              if (event === "data") dataListeners.push(listener);
              return undefined;
            },
            destroy: () => undefined,
          } as PhoneConnectStreamSocket);
        },
      },
    });
    try {
      const videos: unknown[] = [];
      runtime.service.onVideo((chunk) => videos.push(chunk));
      // 连接优先面板的标准时序：订阅意愿先于 daemon 存在。原实现在此抛
      // "stream 端点不存在"并回滚计数，mirror-start 后无人重连 → 永久黑屏。
      await runtime.service.openStream();
      assert.equal(socketConnects, 0, "daemon 未起时 readStreamPort 为 null，不得误连");

      // 点「连接手机」：daemon spawn → mirror-start → 状态刷新补连 watcher。
      await runtime.service.ensureDaemon();
      await runtime.service.startMirror("did:ab12");
      await waitForConnects(() => socketConnects, 1);
      assert.equal(socketConnects, 1, "daemon 就绪后的状态刷新必须补连 watcher");

      // 补连 socket 收到视频 AU：首帧闸门在 meta 到达前先扣住，meta 后按序放行。
      const payload = new Uint8Array([1, 2, 3, 4]);
      for (const listener of dataListeners) {
        listener(videoFrame(0, true, payload));
      }
      assert.equal(videos.length, 0, "meta 到达前的视频帧必须被首帧闸门扣住");
      for (const listener of dataListeners) {
        listener(metaFrame({ codec: "h264", width: 1080, height: 2400 }));
      }
      await waitUntil(() => videos.length === 1);
      assert.equal(videos.length, 1, "meta 同步后补连后的视频帧必须按序转发到 onVideo");
      assert.deepEqual(videos[0], [0, true, payload]);
    } finally {
      await runtime.dispose();
    }
  });

  it("订阅归零后状态刷新不再补连（计数语义不回归）", async () => {
    let daemonUp = false;
    let sessionActive = false;
    let socketConnects = 0;
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...createPorts((commandLine) => {
          if (commandLine.includes('"status"') && !daemonUp) return undefined;
          if (commandLine.includes('"status"')) {
            return {
              ok: true,
              running: sessionActive,
              stream: sessionActive ? { codec: "h264", width: 1080, height: 2400 } : undefined,
            } as ControlReply;
          }
          if (commandLine.includes('"mirror-start"')) {
            sessionActive = true;
            return { ok: true } as ControlReply;
          }
          return { ok: true } as ControlReply;
        }),
        readStreamPort: () => Promise.resolve(daemonUp ? 7777 : null),
        spawnDaemon: () => {
          daemonUp = true;
          return { pid: -2, onExit: () => undefined, kill: () => undefined };
        },
        openStreamSocket: () => {
          socketConnects += 1;
          return Promise.resolve({
            on: () => undefined,
            destroy: () => undefined,
          } as PhoneConnectStreamSocket);
        },
      },
    });
    try {
      // 打开后立即关闭面板：订阅归零，daemon 就绪后不得补连。
      await runtime.service.openStream();
      await runtime.service.closeStream();
      await runtime.service.ensureDaemon();
      await runtime.service.startMirror("did:ab12");
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(socketConnects, 0, "无订阅者时状态刷新不得建立 watcher");
    } finally {
      await runtime.dispose();
    }
  });
});

describe("createPhoneConnectRuntime 注入与流投影稳定性", () => {
  /** 等待异步条件成立（补连/刷新是 void 启动的微任务链）。 */
  async function waitFor(cond: () => boolean): Promise<void> {
    for (let i = 0; i < 50 && !cond(); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /** 构造一个 AU_KIND_META 帧（14 字节头：kind/flags/seq u64LE/len u32BE + JSON）。 */
  function metaFrame(meta: { codec: string; width: number; height: number }): Uint8Array {
    const payload = Buffer.from(JSON.stringify(meta), "utf8");
    const header = Buffer.alloc(14);
    header.writeUInt8(2, 0);
    header.writeUInt8(0, 1);
    header.writeBigUInt64LE(0n, 2);
    header.writeUInt32BE(payload.length, 10);
    return new Uint8Array(Buffer.concat([header, payload]));
  }

  it("input 注入不刷新 status、不触发状态事件（高频注入不得重置解码器）", async () => {
    let daemonUp = false;
    let sessionActive = false;
    const commands: string[] = [];
    const statusEvents: unknown[] = [];
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...createPorts(
          (commandLine) => {
            if (commandLine.includes('"status"') && !daemonUp) return undefined;
            if (commandLine.includes('"status"')) {
              return {
                ok: true,
                running: sessionActive,
                stream: sessionActive ? { codec: "h264", width: 1080, height: 2400 } : undefined,
              } as ControlReply;
            }
            if (commandLine.includes('"mirror-start"')) {
              sessionActive = true;
              return { ok: true } as ControlReply;
            }
            return { ok: true } as ControlReply;
          },
          (commandLine) => commands.push(commandLine),
        ),
        spawnDaemon: () => {
          daemonUp = true;
          return { pid: -2, onExit: () => undefined, kill: () => undefined };
        },
      },
    });
    try {
      await runtime.service.startMirror("did:ab12");
      runtime.service.onDidChangeStatus((next) => statusEvents.push(next));
      commands.length = 0;
      await runtime.service.input({ kind: "tap", x: 10, y: 20 });
      assert.equal(
        statusEvents.length,
        0,
        "注入不得 publish 状态事件（否则 UI 反复 reconfigure 丢帧）",
      );
      assert.equal(
        commands.filter((c) => c.includes('"status"')).length,
        0,
        "注入不得附带 status 刷新与 ensureDaemon 探测",
      );
      assert.equal(commands.filter((c) => c.includes('"input"')).length, 1);
      // 注入命令同样带桌面 Host 客户端 id（控制权租约归属）。
      assert.ok(
        commands.some((c) => c.includes('"input"') && c.includes('"client":"desktop-host"')),
        "input 命令必须携带 client=desktop-host",
      );
    } finally {
      await runtime.dispose();
    }
  });

  it("meta 帧重发值未变复用 stream 引用；空 meta（手机端断开）清流回列表", async () => {
    let daemonUp = false;
    let sessionActive = false;
    let streamMeta = { codec: "h264", width: 1080, height: 2400 };
    const dataListeners: ((chunk: Uint8Array) => void)[] = [];
    let statusEvents = 0;
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...createPorts((commandLine) => {
          if (commandLine.includes('"status"') && !daemonUp) return undefined;
          if (commandLine.includes('"status"')) {
            return {
              ok: true,
              running: sessionActive,
              stream: sessionActive ? { ...streamMeta } : undefined,
            } as ControlReply;
          }
          if (commandLine.includes('"mirror-start"')) {
            sessionActive = true;
            return { ok: true } as ControlReply;
          }
          return { ok: true } as ControlReply;
        }),
        readStreamPort: () => Promise.resolve(daemonUp ? 7777 : null),
        spawnDaemon: () => {
          daemonUp = true;
          return { pid: -2, onExit: () => undefined, kill: () => undefined };
        },
        openStreamSocket: () =>
          Promise.resolve({
            on: (event: string, listener: (chunk: Uint8Array) => void) => {
              if (event === "data") dataListeners.push(listener);
              return undefined;
            },
            destroy: () => undefined,
          } as PhoneConnectStreamSocket),
      },
    });
    try {
      await runtime.service.ensureDaemon();
      await runtime.service.openStream();
      await runtime.service.startMirror("did:ab12");
      const streamBefore = (await runtime.service.getStatus()).stream;
      assert.ok(streamBefore, "投屏建立后 stream 投影必须存在");
      runtime.service.onDidChangeStatus(() => {
        statusEvents += 1;
      });

      // 同值 meta 帧重发（watcher 重连/状态刷新）→ Host 刷新后必须复用
      // 同一个 stream 引用：引用不变 UI 解码器 effect 才不会 reconfigure。
      dataListeners.forEach((listener) => listener(metaFrame(streamMeta)));
      const target = statusEvents + 1;
      await waitFor(() => statusEvents >= target);
      const statusAfterMeta = await runtime.service.getStatus();
      assert.equal(
        statusAfterMeta.stream,
        streamBefore,
        "值未变时 refreshFromDaemon 必须复用 stream 对象引用",
      );

      // daemon Stopped 事件清空 meta（手机端断开/锁屏）：watcher 收到空
      // meta 帧 → Host 投影 streaming=false → 面板退出画面回设备列表。
      streamMeta = { codec: "", width: 0, height: 0 };
      const endTarget = statusEvents + 1;
      dataListeners.forEach((listener) => listener(metaFrame(streamMeta)));
      await waitFor(() => statusEvents >= endTarget);
      const statusAfterEnd = await runtime.service.getStatus();
      assert.equal(statusAfterEnd.streaming, false, "空 meta 必须投影 streaming=false");
    } finally {
      await runtime.dispose();
    }
  });

  it("input 被 daemon 拒绝只抛给调用方，不改写状态投影", async () => {
    let daemonUp = false;
    let sessionActive = false;
    const commands: string[] = [];
    let statusEvents = 0;
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...createPorts(
          (commandLine) => {
            if (commandLine.includes('"status"') && !daemonUp) return undefined;
            if (commandLine.includes('"status"')) {
              return {
                ok: true,
                running: sessionActive,
                stream: sessionActive ? { codec: "h264", width: 1080, height: 2400 } : undefined,
              } as ControlReply;
            }
            if (commandLine.includes('"mirror-start"')) {
              sessionActive = true;
              return { ok: true } as ControlReply;
            }
            if (commandLine.includes('"input"')) {
              return { ok: false, error: "mirror session is not running" } as ControlReply;
            }
            return { ok: true } as ControlReply;
          },
          (line) => commands.push(line),
        ),
        spawnDaemon: () => {
          daemonUp = true;
          return { pid: -2, onExit: () => undefined, kill: () => undefined };
        },
      },
    });
    try {
      await runtime.service.startMirror("did:ab12");
      runtime.service.onDidChangeStatus(() => {
        statusEvents += 1;
      });
      commands.length = 0;
      await assert.rejects(
        () => runtime.service.input({ kind: "tap", x: 1, y: 2 }),
        /mirror session is not running/,
      );
      assert.equal(statusEvents, 0, "单次注入被拒不得 publish 状态事件（徽章不能凭空翻成异常）");
      const status = await runtime.service.getStatus();
      assert.equal(status.streaming, true, "注入失败不得清掉流投影");
      assert.equal(status.state, "running");
      assert.equal(commands.length, 1, "失败路径不得追加 status 刷新");
    } finally {
      await runtime.dispose();
    }
  });
});

describe("createPhoneConnectRuntime 会话结束与失败投影", () => {
  async function waitFor(cond: () => boolean): Promise<void> {
    for (let i = 0; i < 50 && !cond(); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  function metaFrame(meta: { codec: string; width: number; height: number }): Uint8Array {
    const payload = Buffer.from(JSON.stringify(meta), "utf8");
    const header = Buffer.alloc(14);
    header.writeUInt8(2, 0);
    header.writeUInt8(0, 1);
    header.writeBigUInt64LE(0n, 2);
    header.writeUInt32BE(payload.length, 10);
    return new Uint8Array(Buffer.concat([header, payload]));
  }

  it("投屏中 daemon 意外退出：清空流投影并落 daemon-failed，不留冻结画面", async () => {
    let daemonUp = false;
    let sessionActive = false;
    const exitListeners: ((code: number | null) => void)[] = [];
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...createPorts((commandLine) => {
          if (commandLine.includes('"status"') && !daemonUp) return undefined;
          if (commandLine.includes('"status"')) {
            return {
              ok: true,
              running: sessionActive,
              stream: sessionActive ? { codec: "h264", width: 1080, height: 2400 } : undefined,
            } as ControlReply;
          }
          if (commandLine.includes('"mirror-start"')) {
            sessionActive = true;
            return { ok: true } as ControlReply;
          }
          return { ok: true } as ControlReply;
        }),
        spawnDaemon: () => {
          daemonUp = true;
          return {
            pid: -2,
            onExit: (listener) => exitListeners.push(listener),
            kill: () => undefined,
          };
        },
      },
    });
    try {
      await runtime.service.ensureDaemon();
      await runtime.service.startMirror("did:ab12");
      assert.equal((await runtime.service.getStatus()).streaming, true);

      for (const listener of exitListeners) listener(3221225477);
      const status = await runtime.service.getStatus();
      assert.equal(status.state, "error");
      assert.equal(status.errorCode, "daemon-failed");
      assert.equal(status.streaming, false, "daemon 已死，会话事实归零，不得保留冻结画面");
      assert.equal(status.stream, undefined);
    } finally {
      await runtime.dispose();
    }
  });

  it("status 的 Stopped 失败事件投影为 command-failed；同 state_seq 不重复报，新失败再报", async () => {
    let daemonUp = false;
    let sessionActive = false;
    let streamMeta = { codec: "h264", width: 1080, height: 2400 };
    let stateValue: unknown = null;
    let stateSeq = 0;
    let statusEvents = 0;
    const dataListeners: ((chunk: Uint8Array) => void)[] = [];
    const pushMeta = (): void => {
      dataListeners.forEach((listener) => listener(metaFrame(streamMeta)));
    };
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...createPorts((commandLine) => {
          if (commandLine.includes('"status"') && !daemonUp) return undefined;
          if (commandLine.includes('"status"')) {
            return {
              ok: true,
              running: sessionActive,
              stream: sessionActive ? { ...streamMeta } : undefined,
              state: stateValue,
              state_seq: stateSeq,
            } as ControlReply;
          }
          if (commandLine.includes('"mirror-start"')) {
            sessionActive = true;
            streamMeta = { codec: "h264", width: 1080, height: 2400 };
            // 真实 daemon 在 mirror-start 清空 state 槽，旧 Stopped 不再是新会话结果。
            stateValue = null;
            return { ok: true } as ControlReply;
          }
          return { ok: true } as ControlReply;
        }),
        readStreamPort: () => Promise.resolve(daemonUp ? 7777 : null),
        spawnDaemon: () => {
          daemonUp = true;
          return { pid: -2, onExit: () => undefined, kill: () => undefined };
        },
        openStreamSocket: () =>
          Promise.resolve({
            on: (event: string, listener: (chunk: Uint8Array) => void) => {
              if (event === "data") dataListeners.push(listener);
              return undefined;
            },
            destroy: () => undefined,
          } as PhoneConnectStreamSocket),
      },
    });
    try {
      await runtime.service.ensureDaemon();
      await runtime.service.openStream();
      await runtime.service.startMirror("did:ab12");
      assert.equal((await runtime.service.getStatus()).streaming, true);
      runtime.service.onDidChangeStatus(() => {
        statusEvents += 1;
      });

      // 手机端拒绝投屏/断开：daemon 清空 meta 并记录 Stopped（reason 非 "stopped"）。
      streamMeta = { codec: "", width: 0, height: 0 };
      stateValue = { kind: "stopped", reason: "phone denied mirror permission" };
      stateSeq += 1;
      let target = statusEvents + 1;
      pushMeta();
      await waitFor(() => statusEvents >= target);
      const failed = await runtime.service.getStatus();
      assert.equal(failed.state, "error", "会话非正常结束必须投影为错误，不能静默停在列表");
      assert.equal(failed.errorCode, "command-failed");
      assert.equal(failed.error, "phone denied mirror permission");
      assert.equal(failed.streaming, false);

      // 同一条 Stopped（state_seq 未变）再次刷新：不重复报错，回到 running 投影。
      target = statusEvents + 1;
      pushMeta();
      await waitFor(() => statusEvents >= target);
      const afterReplay = await runtime.service.getStatus();
      assert.equal(afterReplay.state, "running");
      assert.equal(afterReplay.streaming, false);

      // 重试成功：新会话重新投影 streaming。
      await runtime.service.startMirror("did:ab12");
      assert.equal((await runtime.service.getStatus()).streaming, true);

      // 第二次不同失败（新 state_seq）必须再报。
      streamMeta = { codec: "", width: 0, height: 0 };
      stateValue = { kind: "stopped", reason: "rtsp connection closed" };
      stateSeq += 1;
      target = statusEvents + 1;
      pushMeta();
      await waitFor(() => statusEvents >= target);
      const failedAgain = await runtime.service.getStatus();
      assert.equal(failedAgain.state, "error");
      assert.equal(failedAgain.error, "rtsp connection closed");
    } finally {
      await runtime.dispose();
    }
  });
});

describe("createPhoneConnectRuntime 控制权租约", () => {
  it("daemon 回 busy 时 startMirror 抛错并投影为 busy 错误码；命令携带桌面 Host 客户端 id", async () => {
    const commands: string[] = [];
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...createPorts(
          (commandLine) => {
            if (commandLine.includes('"mirror-start"')) {
              return {
                ok: false,
                error: "busy",
                owner: { client: "sandbox-session", last_seen_ms: 123 },
              } as ControlReply;
            }
            return { ok: true } as ControlReply;
          },
          (commandLine) => commands.push(commandLine),
        ),
        readControlEndpoint: () => Promise.resolve(null),
      },
    });
    try {
      await assert.rejects(runtime.service.startMirror("did:ab12"), /busy/);
      const status = await runtime.service.getStatus();
      assert.equal(status.state, "error");
      assert.equal(status.errorCode, "busy");
      assert.ok(
        commands
          .filter((c) => c.includes("mirror-start"))
          .every((c) => c.includes('"client":"desktop-host"')),
        "mirror-start 必须携带 client=desktop-host",
      );
    } finally {
      await runtime.dispose();
    }
  });

  it("listDevices 遇 busy 时投影为 busy 错误码并保持流投影", async () => {
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: createPorts((commandLine) => {
        if (commandLine.includes('"devices"')) {
          return { ok: false, error: "busy" } as ControlReply;
        }
        return { ok: true } as ControlReply;
      }),
    });
    try {
      await assert.rejects(runtime.service.listDevices(), /busy/);
      const status = await runtime.service.getStatus();
      assert.equal(status.state, "error");
      assert.equal(status.errorCode, "busy");
      assert.equal(status.streaming, false);
    } finally {
      await runtime.dispose();
    }
  });
});

describe("createPhoneConnectRuntime 桌面 Host 修正", () => {
  function createStreamingPorts(options: {
    socketFactory?: () => ControllableSocket;
    sendCommand?: (line: string) => Promise<ControlReply>;
    onCommand?: (line: string) => void;
  }) {
    let daemonUp = false;
    let sessionActive = false;
    const sockets: ControllableSocket[] = [];
    const base = createPorts(undefined, options.onCommand);
    const ports: PhoneConnectDaemonPorts = {
      ...base,
      sendCommand:
        options.sendCommand ??
        ((line) => {
          if (!daemonUp) {
            return Promise.reject(new Error("mirror-serve daemon 未运行（端点文件不存在）"));
          }
          if (line.includes('"status"')) {
            return Promise.resolve({
              ok: true,
              running: sessionActive,
              stream: sessionActive ? { codec: "h264", width: 1080, height: 2400 } : undefined,
            } as ControlReply);
          }
          if (line.includes('"mirror-start"')) {
            sessionActive = true;
            return Promise.resolve({ ok: true } as ControlReply);
          }
          if (line.includes('"mirror-stop"')) {
            sessionActive = false;
            return Promise.resolve({ ok: true } as ControlReply);
          }
          return Promise.resolve({ ok: true } as ControlReply);
        }),
      readStreamPort: () => Promise.resolve(daemonUp ? 7777 : null),
      spawnDaemon: () => {
        daemonUp = true;
        return { pid: -2, onExit: () => undefined, kill: () => undefined };
      },
      openStreamSocket: () => {
        const controllable = (options.socketFactory ?? createControllableSocket)();
        sockets.push(controllable);
        return Promise.resolve(controllable.socket);
      },
    };
    return {
      ports,
      sockets,
      setDaemonUp: (value: boolean) => {
        daemonUp = value;
      },
      isDaemonUp: () => daemonUp,
    };
  }

  it("首帧闸门：meta 前积压有界视频，空 meta 清队列，非空 meta 仍须等关键帧", async () => {
    const shared = createStreamingPorts({});
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: shared.ports,
    });
    try {
      const videos: Array<[number, boolean, Uint8Array]> = [];
      runtime.service.onVideo((chunk) => videos.push(chunk));
      await runtime.service.ensureDaemon();
      await runtime.service.openStream();
      await runtime.service.startMirror("did:ab12");
      await waitUntil(() => shared.sockets.length === 1);
      const socket = shared.sockets[0]!;

      socket.emitData(videoFrame(0, true, new Uint8Array([1])));
      socket.emitData(metaFrame({ codec: "", width: 0, height: 0 }));
      assert.equal(videos.length, 0, "空 meta 必须清空已排队视频");
      assert.equal((await runtime.service.getStatus()).streaming, false);

      // 队列上限 240 帧会挤掉 seq0 关键帧；meta 到达时缓存里只有残帧，不得放行。
      for (let seq = 0; seq < 245; seq += 1) {
        socket.emitData(videoFrame(seq, seq === 0, new Uint8Array([seq % 256])));
      }
      assert.equal(videos.length, 0, "闸门关闭时不得转发视频");
      socket.emitData(metaFrame({ codec: "h264", width: 1080, height: 2400 }));
      assert.equal(videos.length, 0, "无关键帧的旧残帧不得配新 meta 放行");
      const status = await runtime.service.getStatus();
      assert.equal(status.streaming, true);
      assert.deepEqual(status.stream, { codec: "h264", width: 1080, height: 2400 });

      socket.emitData(videoFrame(245, false, new Uint8Array([9])));
      assert.equal(videos.length, 0, "关键帧到达前的 delta 仍不得转发");
      socket.emitData(videoFrame(246, true, new Uint8Array([10])));
      socket.emitData(videoFrame(247, false, new Uint8Array([11])));
      assert.deepEqual(
        videos.map((chunk) => chunk[0]),
        [246, 247],
        "从首个新关键帧开始才允许转发",
      );
    } finally {
      await runtime.dispose();
    }
  });

  it("meta 切换代次：丢弃旧 GOP，等待新参数下的关键帧后再转发", async () => {
    const shared = createStreamingPorts({});
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: shared.ports,
    });
    try {
      const videos: Array<[number, boolean, Uint8Array]> = [];
      runtime.service.onVideo((chunk) => videos.push(chunk));
      await runtime.service.ensureDaemon();
      await runtime.service.openStream();
      await runtime.service.startMirror("did:ab12");
      await waitUntil(() => shared.sockets.length === 1);
      const socket = shared.sockets[0]!;

      socket.emitData(metaFrame({ codec: "h264", width: 1080, height: 2400 }));
      socket.emitData(videoFrame(1, true, new Uint8Array([1])));
      socket.emitData(videoFrame(2, false, new Uint8Array([2])));
      assert.deepEqual(
        videos.map((chunk) => chunk[0]),
        [1, 2],
      );

      socket.emitData(metaFrame({ codec: "hevc", width: 720, height: 1600 }));
      socket.emitData(videoFrame(3, false, new Uint8Array([3])));
      assert.deepEqual(
        videos.map((chunk) => chunk[0]),
        [1, 2],
        "分辨率/编码切换后的旧 delta 不得转发",
      );
      const status = await runtime.service.getStatus();
      assert.deepEqual(status.stream, { codec: "hevc", width: 720, height: 1600 });

      socket.emitData(videoFrame(4, true, new Uint8Array([4])));
      socket.emitData(videoFrame(5, false, new Uint8Array([5])));
      assert.deepEqual(
        videos.map((chunk) => chunk[0]),
        [1, 2, 4, 5],
      );
    } finally {
      await runtime.dispose();
    }
  });

  it("多预览独立订阅共用连接，最后一个关闭即断开且零订阅不重连", async () => {
    const shared = createStreamingPorts({});
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: shared.ports,
      streamReconnectInitialMs: 5,
      streamReconnectMaxMs: 10,
    });
    try {
      await runtime.service.ensureDaemon();
      await runtime.service.openStream("preview-a");
      await runtime.service.openStream("preview-b");
      await runtime.service.openStream("preview-a");
      await waitUntil(() => shared.sockets.length === 1);
      await delay(20);
      assert.equal(shared.sockets.length, 1, "多个订阅共用同一条 watcher 连接");

      await runtime.service.closeStream("preview-a");
      await delay(20);
      assert.equal(shared.sockets[0]?.destroyed(), false, "还有其他预览时保持连接");
      assert.equal(shared.sockets.length, 1);

      await runtime.service.closeStream("preview-b");
      assert.equal(shared.sockets[0]?.destroyed(), true, "最后一个订阅关闭必须断开");
      await delay(40);
      assert.equal(shared.sockets.length, 1, "零订阅时不得自动重连");

      await runtime.service.openStream("preview-c");
      await waitUntil(() => shared.sockets.length === 2);
      assert.equal(shared.sockets.length, 2, "重新订阅按需建立新连接");
    } finally {
      await runtime.dispose();
    }
  });

  it("watcher 断开后按退避重连，旧 socket 数据被忽略", async () => {
    const shared = createStreamingPorts({});
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: shared.ports,
      streamReconnectInitialMs: 5,
      streamReconnectMaxMs: 20,
    });
    try {
      const videos: Array<[number, boolean, Uint8Array]> = [];
      runtime.service.onVideo((chunk) => videos.push(chunk));
      await runtime.service.ensureDaemon();
      await runtime.service.openStream();
      await runtime.service.startMirror("did:ab12");
      await waitUntil(() => shared.sockets.length === 1);
      const first = shared.sockets[0]!;
      first.emitClose();
      await waitUntil(() => shared.sockets.length === 2);
      assert.equal(shared.sockets.length, 2, "socket 断开后必须自动重连");
      first.emitData(metaFrame({ codec: "h264", width: 1080, height: 2400 }));
      first.emitData(videoFrame(1, true, new Uint8Array([1])));
      assert.equal(videos.length, 0, "关闭后的旧 socket 数据不得再转发");

      const second = shared.sockets[1]!;
      second.emitData(videoFrame(7, true, new Uint8Array([7])));
      assert.equal(videos.length, 0);
      second.emitData(metaFrame({ codec: "h264", width: 1080, height: 2400 }));
      assert.equal(videos.length, 1);
      assert.equal(videos[0]?.[0], 7);
    } finally {
      await runtime.dispose();
    }
  });

  it("openStreamSocket await 期间 closeStream 不会残留 socket", async () => {
    let opened = false;
    let releaseSocket!: (socket: PhoneConnectStreamSocket) => void;
    const pending = new Promise<PhoneConnectStreamSocket>((resolve) => {
      releaseSocket = resolve;
    });
    const base = createPorts((line) =>
      line.includes('"status"')
        ? ({ ok: true, running: false } as ControlReply)
        : ({ ok: true } as ControlReply),
    );
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...base,
        readStreamPort: () => Promise.resolve(7777),
        openStreamSocket: () => {
          opened = true;
          return pending;
        },
      },
    });
    try {
      await runtime.service.ensureDaemon();
      const openPromise = runtime.service.openStream();
      await waitUntil(() => opened);
      const closePromise = runtime.service.closeStream();
      const lateSocket = createControllableSocket();
      releaseSocket(lateSocket.socket);
      await Promise.all([openPromise, closePromise]);
      assert.equal(lateSocket.destroyed(), true, "await 返回的迟到 socket 必须销毁");
    } finally {
      await runtime.dispose();
    }
  });

  it("旧 status 刷新回复不得覆盖更新的命令状态", async () => {
    let daemonUp = false;
    let sessionActive = false;
    let deferNextStatus = false;
    let releaseDeferred!: (reply: ControlReply) => void;
    const sockets: ControllableSocket[] = [];
    const base = createPorts();
    const sendCommand = (line: string): Promise<ControlReply> => {
      if (line.includes('"status"')) {
        if (!daemonUp) {
          return Promise.reject(new Error("mirror-serve daemon 未运行（端点文件不存在）"));
        }
        if (deferNextStatus) {
          deferNextStatus = false;
          return new Promise<ControlReply>((resolve) => {
            releaseDeferred = resolve;
          });
        }
        return Promise.resolve({
          ok: true,
          running: true,
          stream: sessionActive ? { codec: "h264", width: 1080, height: 2400 } : undefined,
        } as ControlReply);
      }
      if (line.includes('"mirror-start"')) {
        sessionActive = true;
        return Promise.resolve({ ok: true } as ControlReply);
      }
      if (line.includes('"mirror-stop"')) {
        sessionActive = false;
        return Promise.resolve({ ok: true } as ControlReply);
      }
      return Promise.resolve({ ok: true } as ControlReply);
    };
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...base,
        sendCommand,
        readStreamPort: () => Promise.resolve(daemonUp ? 7777 : null),
        spawnDaemon: () => {
          daemonUp = true;
          return { pid: -2, onExit: () => undefined, kill: () => undefined };
        },
        openStreamSocket: () => {
          const socket = createControllableSocket();
          sockets.push(socket);
          return Promise.resolve(socket.socket);
        },
      },
    });
    try {
      await runtime.service.ensureDaemon();
      await runtime.service.openStream();
      await runtime.service.startMirror("did:ab12");
      await waitUntil(() => sockets.length === 1);
      deferNextStatus = true;
      sockets[0]!.emitData(metaFrame({ codec: "h264", width: 1080, height: 2400 }));
      await runtime.service.stopMirror();
      assert.equal((await runtime.service.getStatus()).streaming, false);

      releaseDeferred({
        ok: true,
        running: true,
        stream: { codec: "h264", width: 1080, height: 2400 },
      });
      await delay(20);
      assert.equal(
        (await runtime.service.getStatus()).streaming,
        false,
        "旧 epoch 的 status 回复必须被丢弃",
      );
    } finally {
      await runtime.dispose();
    }
  });

  it("心跳周期发送 status 刷新租约但不 publish 状态事件", async () => {
    const commands: string[] = [];
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      heartbeatIntervalMs: 10,
      ports: createPorts(
        (line) =>
          line.includes('"status"')
            ? ({ ok: true, running: false } as ControlReply)
            : ({ ok: true } as ControlReply),
        (line) => commands.push(line),
      ),
    });
    try {
      await runtime.service.ensureDaemon();
      commands.length = 0;
      let statusEvents = 0;
      runtime.service.onDidChangeStatus(() => {
        statusEvents += 1;
      });
      await delay(60);
      const heartbeats = commands.filter((line) => line.includes('"status"'));
      assert.ok(
        heartbeats.length >= 2,
        `expected heartbeat status calls, got ${heartbeats.length}`,
      );
      assert.ok(
        heartbeats.every((line) => line.includes('"client":"desktop-host"')),
        "心跳 status 必须携带 client=desktop-host",
      );
      assert.equal(statusEvents, 0, "心跳不得 publish 状态事件");
    } finally {
      await runtime.dispose();
    }
  });

  it("releaseControl 释放租约并刷新 owner；requestIdr 转发命令", async () => {
    let ownerClient: string | undefined = "desktop-host";
    const commands: string[] = [];
    const base = createPorts();
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...base,
        sendCommand: (line) => {
          commands.push(line);
          if (line.includes('"status"')) {
            return Promise.resolve({
              ok: true,
              running: true,
              stream: { codec: "h264", width: 1080, height: 2400 },
              control: ownerClient ? { client: ownerClient, last_seen_ms: 1 } : null,
              locked: ownerClient !== undefined,
            } as ControlReply);
          }
          if (line.includes('"lease-release"')) {
            ownerClient = undefined;
            return Promise.resolve({ ok: true } as ControlReply);
          }
          return Promise.resolve({ ok: true } as ControlReply);
        },
      },
    });
    try {
      await runtime.service.startMirror("did:ab12");
      let status = await runtime.service.getStatus();
      assert.equal(status.controlOwner, "desktop-host");
      assert.equal(status.locked, true);

      commands.length = 0;
      await runtime.service.releaseControl();
      assert.ok(
        commands.some(
          (line) => line.includes('"lease-release"') && line.includes('"client":"desktop-host"'),
        ),
        "releaseControl 必须发送带 desktop-host 的 lease-release",
      );
      status = await runtime.service.getStatus();
      assert.equal(status.controlOwner, null);
      assert.equal(status.locked, false);

      commands.length = 0;
      await runtime.service.requestIdr();
      assert.ok(
        commands.some(
          (line) => line.includes('"request-idr"') && line.includes('"client":"desktop-host"'),
        ),
        "requestIdr 必须转发 request-idr 命令",
      );
    } finally {
      await runtime.dispose();
    }
  });

  it("input busy 文案区分控制权归属且不改投影", async () => {
    let busyOwner: string | undefined = "sandbox-sess";
    const base = createPorts();
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...base,
        sendCommand: (line) => {
          if (line.includes('"status"')) {
            return Promise.resolve({
              ok: true,
              running: true,
              stream: { codec: "h264", width: 1080, height: 2400 },
            } as ControlReply);
          }
          if (line.includes('"input"')) {
            return Promise.resolve({
              ok: false,
              error: "busy",
              owner: busyOwner ? { client: busyOwner, last_seen_ms: 1 } : undefined,
            } as ControlReply);
          }
          return Promise.resolve({ ok: true } as ControlReply);
        },
      },
    });
    try {
      await runtime.service.startMirror("did:ab12");
      await assert.rejects(
        runtime.service.input({ kind: "tap", x: 1, y: 2 }),
        /控制权属于 sandbox-sess（busy）/,
      );
      busyOwner = undefined;
      await assert.rejects(
        runtime.service.input({ kind: "tap", x: 1, y: 2 }),
        /控制权不在本窗口（busy）/,
      );
      const status = await runtime.service.getStatus();
      assert.equal(status.state, "running");
      assert.equal(status.streaming, true);
    } finally {
      await runtime.dispose();
    }
  });

  it("多窗口并发 ensureDaemon 只 spawn 一个 daemon", async () => {
    let daemonUp = false;
    let spawnCount = 0;
    const createSharedPorts = (): PhoneConnectDaemonPorts => ({
      ...createPorts((line) => {
        if (line.includes('"status"')) {
          return daemonUp ? ({ ok: true, running: false } as ControlReply) : undefined;
        }
        return { ok: true } as ControlReply;
      }),
      readStreamPort: () => Promise.resolve(daemonUp ? 7777 : null),
      spawnDaemon: () => {
        spawnCount += 1;
        daemonUp = true;
        return { pid: -2, onExit: () => undefined, kill: () => undefined };
      },
    });
    const left = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: createSharedPorts(),
    });
    const right = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: createSharedPorts(),
    });
    try {
      const [leftStatus, rightStatus] = await Promise.all([
        left.service.ensureDaemon(),
        right.service.ensureDaemon(),
      ]);
      assert.equal(spawnCount, 1, "两个窗口并发 ensureDaemon 不得各起一个 daemon");
      assert.equal(leftStatus.state, "running");
      assert.equal(rightStatus.state, "running");
    } finally {
      await left.dispose();
      await right.dispose();
    }
  });

  it("dispose 在仍投屏或控制权属于其他 client 时保留 daemon 只让出租约", async () => {
    const runCase = async (statusReply: ControlReply) => {
      let spawned = false;
      let shutdownCount = 0;
      let killed = false;
      const commands: string[] = [];
      const runtime = createPhoneConnectRuntime({
        resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
        ports: {
          ...createPorts(
            (line) => {
              if (line.includes('"status"')) {
                return spawned ? ({ ok: true, ...statusReply } as ControlReply) : undefined;
              }
              if (line.includes('"shutdown"')) {
                shutdownCount += 1;
                return { ok: true } as ControlReply;
              }
              return { ok: true } as ControlReply;
            },
            (line) => commands.push(line),
          ),
          spawnDaemon: () => {
            spawned = true;
            return {
              pid: -2,
              onExit: () => undefined,
              kill: () => {
                killed = true;
              },
            };
          },
        },
      });
      await runtime.service.ensureDaemon();
      await runtime.dispose();
      return {
        shutdownCount,
        killed,
        leaseReleases: commands.filter((line) => line.includes('"lease-release"')).length,
      };
    };

    const streaming = await runCase({
      running: true,
      stream: { codec: "h264", width: 1080, height: 2400 },
    });
    assert.equal(streaming.shutdownCount, 0);
    assert.equal(streaming.killed, false);
    assert.equal(streaming.leaseReleases, 1);

    const otherOwner = await runCase({
      running: true,
      stream: undefined,
      control: { client: "sandbox-other", last_seen_ms: 1 },
    });
    assert.equal(otherOwner.shutdownCount, 0);
    assert.equal(otherOwner.killed, false);
    assert.equal(otherOwner.leaseReleases, 1);

    const idle = await runCase({ running: true, stream: undefined, control: null });
    assert.equal(idle.shutdownCount, 1);
    assert.equal(idle.killed, false);
    assert.equal(idle.leaseReleases, 0);
  });

  it("projectDaemonReply 投影 controlOwner/locked，缺省不产生字段", () => {
    const without = projectDaemonReply({
      ok: true,
      running: true,
      stream: { codec: "h264", width: 10, height: 20 },
    });
    assert.equal(without.streaming, true);
    assert.equal("controlOwner" in without, false);
    assert.equal("locked" in without, false);

    const withFields = projectDaemonReply({
      ok: true,
      running: true,
      stream: { codec: "h264", width: 10, height: 20 },
      control: { client: "sandbox-a", last_seen_ms: 5 },
      locked: true,
    });
    assert.equal(withFields.controlOwner, "sandbox-a");
    assert.equal(withFields.locked, true);

    const previous = { codec: "h264", width: 10, height: 20 };
    const reused = projectDaemonReply(
      { ok: true, running: true, stream: { ...previous } },
      previous,
    );
    assert.equal(reused.stream, previous);

    const stopped = projectDaemonReply({
      ok: true,
      running: true,
      stream: { codec: "", width: 0, height: 0 },
      control: null,
      locked: false,
    });
    assert.equal(stopped.streaming, false);
    assert.equal(stopped.locked, false);
    assert.equal(stopped.controlOwner, null);
    assert.equal("controlOwner" in stopped, true);
  });
});

describe("createPhoneConnectRuntime 外部 daemon 守望与 AI 归属感知", () => {
  it("守望发现外部 daemon：不调用 ensureDaemon 也转 running 并发布归属", async () => {
    let daemonUp = false;
    let statusEvents: PhoneConnectStatus[] = [];
    const base = createPorts();
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      daemonWatchIntervalMs: 15,
      ports: {
        ...base,
        sendCommand: (line) => {
          if (!line.includes('"status"') || !daemonUp) {
            return Promise.reject(new Error("mirror-serve daemon 未运行（端点文件不存在）"));
          }
          return Promise.resolve({
            ok: true,
            running: false,
            control: { client: "sandbox-s1", last_seen_ms: 1 },
          } as ControlReply);
        },
      },
    });
    try {
      runtime.service.onDidChangeStatus((next) => {
        statusEvents.push(next);
      });
      await delay(30);
      daemonUp = true;
      await waitUntil(
        () =>
          statusEvents.some(
            (next) => next.state === "running" && next.controlOwner === "sandbox-s1",
          ),
        2_000,
      );
      const status = await runtime.service.getStatus();
      assert.equal(status.state, "running");
      assert.equal(status.controlOwner, "sandbox-s1");
    } finally {
      await runtime.dispose();
    }
  });

  it("心跳发现 AI 拿到控制权：归属变化触发状态发布，无变化不发布", async () => {
    let ownerClient: string | null = null;
    const base = createPorts();
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      heartbeatIntervalMs: 10,
      ports: {
        ...base,
        sendCommand: (line) => {
          if (line.includes('"status"')) {
            return Promise.resolve({
              ok: true,
              running: false,
              control: ownerClient ? { client: ownerClient, last_seen_ms: 1 } : null,
            } as ControlReply);
          }
          return Promise.resolve({ ok: true } as ControlReply);
        },
      },
    });
    try {
      await runtime.service.ensureDaemon();
      let statusEvents: PhoneConnectStatus[] = [];
      runtime.service.onDidChangeStatus((next) => {
        statusEvents.push(next);
      });
      await delay(60);
      assert.equal(statusEvents.length, 0, "归属未变化时心跳不得发布");
      ownerClient = "sandbox-s1";
      await waitUntil(() => statusEvents.some((next) => next.controlOwner === "sandbox-s1"), 2_000);
      assert.ok(
        statusEvents.some((next) => next.controlOwner === "sandbox-s1"),
        "心跳应在归属变化后触发一次刷新发布",
      );
    } finally {
      await runtime.dispose();
    }
  });

  it("revokeSandboxControl：归属匹配时以 sandbox 名义发 lease-release 并刷新", async () => {
    let ownerClient: string | undefined = "sandbox-s1";
    const commands: string[] = [];
    const base = createPorts();
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...base,
        sendCommand: (line) => {
          commands.push(line);
          if (line.includes('"status"')) {
            return Promise.resolve({
              ok: true,
              running: true,
              stream: { codec: "h264", width: 1080, height: 2400 },
              control: ownerClient ? { client: ownerClient, last_seen_ms: 1 } : null,
            } as ControlReply);
          }
          if (line.includes('"lease-release"')) {
            ownerClient = undefined;
            return Promise.resolve({ ok: true } as ControlReply);
          }
          return Promise.resolve({ ok: true } as ControlReply);
        },
      },
    });
    try {
      await runtime.service.startMirror("did:ab12");
      const before = await runtime.service.getStatus();
      assert.equal(before.controlOwner, "sandbox-s1");
      assert.equal(before.streaming, true, "投屏流不因夺权命令受影响（先验证会话在）");

      await runtime.service.revokeSandboxControl("s1");
      assert.ok(
        commands.some(
          (line) => line.includes('"lease-release"') && line.includes('"client":"sandbox-s1"'),
        ),
        "夺权必须以 sandbox-<sessionId> 名义发送 lease-release",
      );
      const after = await runtime.service.getStatus();
      assert.equal(after.controlOwner, null);
      assert.equal(after.streaming, true, "夺权后投屏流必须仍在（面板继续可看）");
    } finally {
      await runtime.dispose();
    }
  });

  it("revokeSandboxControl：归属不符时不发命令直接返回；busy 视为已达成", async () => {
    let ownerClient: string | undefined = "desktop-host";
    let busyReplied = false;
    const commands: string[] = [];
    const base = createPorts();
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...base,
        sendCommand: (line) => {
          commands.push(line);
          if (line.includes('"status"')) {
            return Promise.resolve({
              ok: true,
              running: false,
              control: ownerClient ? { client: ownerClient, last_seen_ms: 1 } : null,
            } as ControlReply);
          }
          if (line.includes('"lease-release"')) {
            busyReplied = true;
            return Promise.resolve({
              ok: false,
              error: "busy",
              owner: { client: "desktop-host", last_seen_ms: 1 },
            } as ControlReply);
          }
          return Promise.resolve({ ok: true } as ControlReply);
        },
      },
    });
    try {
      await runtime.service.ensureDaemon();
      // 归属是 desktop-host：夺权 s1 的前置校验不过，一条命令都不发。
      await runtime.service.revokeSandboxControl("s1");
      assert.equal(
        commands.some((line) => line.includes('"lease-release"')),
        false,
        "归属不符时不得发送 lease-release",
      );

      // 校验后归属易主的竞态（daemon 回 busy）：不当作失败。
      ownerClient = "sandbox-s1";
      await runtime.service.startMirror("did:ab12");
      commands.length = 0;
      await runtime.service.revokeSandboxControl("s1");
      assert.equal(busyReplied, true, "busy 分支应被走到");
      assert.equal(
        commands.some((line) => line.includes('"lease-release"')),
        true,
      );
    } finally {
      await runtime.dispose();
    }
  });
});

describe("scopePhoneConnectServiceForAttachment 预览订阅回收", () => {
  it("断连释放该连接全部订阅并按连接隔离标识，已关闭的不重复释放", async () => {
    const openCalls: string[] = [];
    const closeCalls: string[] = [];
    const base = {
      openStream: (subscriptionId?: string) => {
        openCalls.push(subscriptionId ?? "<anonymous>");
        return Promise.resolve();
      },
      closeStream: (subscriptionId?: string) => {
        closeCalls.push(subscriptionId ?? "<anonymous>");
        return Promise.resolve();
      },
    } as unknown as IPhoneConnectService;

    const a = scopePhoneConnectServiceForAttachment(base);
    const b = scopePhoneConnectServiceForAttachment(base);
    await a.service.openStream("same");
    await a.service.openStream();
    await b.service.openStream("same");

    assert.equal(openCalls.length, 3);
    assert.notEqual(openCalls[0], openCalls[1], "不同连接的本地标识不得冲突");
    assert.notEqual(openCalls[0], openCalls[2], "不同连接的本地标识不得冲突");
    assert.notEqual(openCalls[1], openCalls[2], "匿名订阅也要独立标识");

    await a.service.closeStream("same");
    assert.deepEqual(closeCalls, [openCalls[0]]);

    await a.dispose();
    await a.dispose();
    assert.deepEqual(
      closeCalls.slice().sort(),
      [openCalls[0], openCalls[1]].sort(),
      "断连必须释放剩余订阅，且不重复关闭已释放订阅、不碰其他连接",
    );
    assert.equal(closeCalls.includes(openCalls[2]!), false, "释放当前连接不得关闭另一连接的订阅");

    await b.dispose();
    assert.equal(closeCalls.includes(openCalls[2]!), true);
  });

  it("远端 attachment 隐藏 onVideo，桌面本地 attachment 仍收到画面事件", () => {
    const listeners = new Set<(chunk: PhoneConnectVideoChunk) => void>();
    const base = {
      openStream: () => Promise.resolve(),
      closeStream: () => Promise.resolve(),
      onVideo: (listener: (chunk: PhoneConnectVideoChunk) => void) => {
        listeners.add(listener);
        return { dispose: () => listeners.delete(listener) };
      },
    } as unknown as IPhoneConnectService;
    const local = scopePhoneConnectServiceForAttachment(base);
    const remote = scopePhoneConnectServiceForAttachment(base, { hideVideo: true });
    const localReceived: PhoneConnectVideoChunk[] = [];
    const remoteReceived: PhoneConnectVideoChunk[] = [];
    const localSub = local.service.onVideo((chunk) => localReceived.push(chunk));
    const remoteSub = remote.service.onVideo((chunk) => remoteReceived.push(chunk));
    const chunk: PhoneConnectVideoChunk = [1, true, new Uint8Array([9])];
    for (const listener of listeners) listener(chunk);
    assert.deepEqual(localReceived, [chunk]);
    assert.deepEqual(remoteReceived, []);
    localSub.dispose();
    remoteSub.dispose();
    void local.dispose();
    void remote.dispose();
  });
});

describe("画面参数调试", () => {
  function streamConfig(overrides: Record<string, unknown> = {}) {
    return {
      target: { width: 360, height: 800, bitrate_kbps: 0, codec: "auto", fps: 60 },
      actual: { width: 360, height: 800, codec: "hevc", fps: 60, bitrate_kbps: null },
      measured: { fps: 60.6, bitrate_kbps: 2881.5 },
      effective: true,
      applying: false,
      error: null,
      source: "companion",
      ...overrides,
    };
  }

  it("projectDaemonReply 解析 streamConfig 并在值未变时复用引用", () => {
    const reply: ControlReply = {
      ok: true,
      running: true,
      stream: { codec: "h264", width: 1080, height: 2400 },
      stream_config: streamConfig(),
    };
    const first = projectDaemonReply(reply);
    assert.deepEqual(first.streamConfig, {
      target: { width: 360, height: 800, bitrateKbps: 0, codec: "auto", fps: 60 },
      actual: { width: 360, height: 800, codec: "hevc", fps: 60, bitrateKbps: null },
      measured: { fps: 60.6, bitrateKbps: 2881.5 },
      effective: true,
      applying: false,
      error: null,
      source: "companion",
    });
    const reused = projectDaemonReply(reply, first.stream, first.streamConfig);
    assert.equal(reused.streamConfig, first.streamConfig);

    const changed = projectDaemonReply(
      {
        ...reply,
        stream_config: streamConfig({
          target: { width: 720, height: 1600, bitrate_kbps: 2000, codec: "hevc", fps: 30 },
          actual: { width: 720, height: 1600, codec: "hevc", fps: 30, bitrate_kbps: 2000 },
          effective: false,
          error: "手机未按目标参数输出画面",
          source: "companion",
        }),
      },
      first.stream,
      first.streamConfig,
    );
    assert.notEqual(changed.streamConfig, first.streamConfig);
    assert.equal(changed.streamConfig?.target.width, 720);
    assert.equal(changed.streamConfig?.effective, false);
    assert.equal(changed.streamConfig?.error, "手机未按目标参数输出画面");
    assert.equal(changed.streamConfig?.source, "companion");

    const missing = projectDaemonReply({
      ok: true,
      running: true,
      stream: { codec: "h264", width: 1080, height: 2400 },
    });
    assert.equal(missing.streamConfig, undefined);
  });

  it("projectDaemonReply 解析原始显示分辨率 display，非法值时省略", () => {
    const reply: ControlReply = {
      ok: true,
      running: true,
      stream: { codec: "h264", width: 360, height: 800 },
      display: { width: 1080, height: 2400 },
    };
    const first = projectDaemonReply(reply);
    assert.deepEqual(first.display, { width: 1080, height: 2400 });
    const reused = projectDaemonReply(reply, first.stream, first.streamConfig, first.display);
    assert.equal(reused.display, first.display);
    const changed = projectDaemonReply(
      { ...reply, display: { width: 1440, height: 3200 } },
      first.stream,
      first.streamConfig,
      first.display,
    );
    assert.deepEqual(changed.display, { width: 1440, height: 3200 });
    assert.notEqual(changed.display, first.display);
    assert.equal(
      projectDaemonReply({ ...reply, display: { width: 0, height: 2400 } }).display,
      undefined,
    );
    assert.equal(projectDaemonReply({ ok: true, running: true }).display, undefined);
  });

  it("applyStreamConfig 发送目标参数并刷新实际值与实测值，保留控制权", async () => {
    const commands: string[] = [];
    let config = streamConfig();
    let stream = { codec: "hevc", width: 1080, height: 2400 };
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...createPorts(),
        sendCommand: (line) => {
          commands.push(line);
          if (line.includes('"status"')) {
            return Promise.resolve({
              ok: true,
              running: true,
              stream,
              stream_config: config,
              control: { client: "desktop-host", last_seen_ms: 1 },
            } as ControlReply);
          }
          if (line.includes('"apply-stream-config"')) {
            const parsed = JSON.parse(line) as {
              width: number;
              height: number;
              bitrate_kbps: number;
              codec: string;
              fps: number;
            };
            stream = { codec: parsed.codec, width: parsed.width, height: parsed.height };
            config = streamConfig({
              target: {
                width: parsed.width,
                height: parsed.height,
                bitrate_kbps: parsed.bitrate_kbps,
                codec: parsed.codec,
                fps: parsed.fps,
              },
              actual: {
                width: parsed.width,
                height: parsed.height,
                codec: parsed.codec,
                fps: parsed.fps,
                bitrate_kbps: parsed.bitrate_kbps,
              },
              measured: { fps: 29.7, bitrate_kbps: 1985.4 },
              effective: true,
              source: "companion",
            });
            return Promise.resolve({ ok: true } as ControlReply);
          }
          return Promise.resolve({ ok: true } as ControlReply);
        },
      },
    });
    try {
      const result = await runtime.service.applyStreamConfig({
        width: 720,
        height: 1600,
        bitrateKbps: 2000,
        codec: "hevc",
        fps: 30,
      });
      const applyLine = commands.find((line) => line.includes('"apply-stream-config"'));
      assert.ok(applyLine, "必须发送 apply-stream-config 命令");
      assert.deepEqual(JSON.parse(applyLine), {
        command: "apply-stream-config",
        client: "desktop-host",
        width: 720,
        height: 1600,
        bitrate_kbps: 2000,
        codec: "hevc",
        fps: 30,
      });
      assert.equal(result.state, "running");
      assert.equal(result.streaming, true);
      assert.equal(result.controlOwner, "desktop-host");
      assert.deepEqual(result.streamConfig?.target, {
        width: 720,
        height: 1600,
        bitrateKbps: 2000,
        codec: "hevc",
        fps: 30,
      });
      assert.equal(result.streamConfig?.actual?.width, 720);
      assert.equal(result.streamConfig?.actual?.codec, "hevc");
      assert.equal(result.streamConfig?.measured?.fps, 29.7);
      assert.equal(result.streamConfig?.measured?.bitrateKbps, 1985.4);
      assert.equal(result.streamConfig?.effective, true);
      assert.equal(result.streamConfig?.source, "companion");
    } finally {
      await runtime.dispose();
    }
  });

  it("applyStreamConfig 失败时恢复服务端旧参数、不破坏投屏与控制权并抛出明确错误", async () => {
    const restoredError = "应用画面参数失败，已恢复原参数：手机未响应";
    const oldConfig = streamConfig({
      target: { width: 720, height: 1600, bitrate_kbps: 2000, codec: "hevc", fps: 30 },
      actual: { width: 720, height: 1600, codec: "hevc", fps: 30, bitrate_kbps: 2000 },
      effective: true,
      source: "companion",
    });
    let config = oldConfig;
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...createPorts(),
        sendCommand: (line) => {
          if (line.includes('"status"')) {
            return Promise.resolve({
              ok: true,
              running: true,
              stream: { codec: "hevc", width: 720, height: 1600 },
              stream_config: config,
              control: { client: "sandbox-s1", last_seen_ms: 1 },
            } as ControlReply);
          }
          if (line.includes('"apply-stream-config"')) {
            config = { ...oldConfig, error: restoredError };
            return Promise.resolve({ ok: false, error: "手机未响应" } as ControlReply);
          }
          return Promise.resolve({ ok: true } as ControlReply);
        },
      },
    });
    try {
      await assert.rejects(
        runtime.service.applyStreamConfig({
          width: 540,
          height: 1200,
          bitrateKbps: 1000,
          codec: "h264",
          fps: 15,
        }),
        new RegExp(restoredError),
      );
      const status = await runtime.service.getStatus();
      assert.equal(status.state, "running");
      assert.equal(status.streaming, true);
      assert.equal(status.stream?.width, 720);
      assert.equal(status.controlOwner, "sandbox-s1");
      assert.deepEqual(status.streamConfig?.target, {
        width: 720,
        height: 1600,
        bitrateKbps: 2000,
        codec: "hevc",
        fps: 30,
      });
      assert.equal(status.streamConfig?.effective, true);
      assert.equal(status.streamConfig?.error, restoredError);
    } finally {
      await runtime.dispose();
    }
  });

  it("resetStreamConfig 转发恢复默认命令并发布默认参数", async () => {
    const commands: string[] = [];
    let config = streamConfig({
      target: { width: 720, height: 1600, bitrate_kbps: 2000, codec: "hevc", fps: 30 },
      actual: { width: 720, height: 1600, codec: "hevc", fps: 30, bitrate_kbps: 2000 },
      effective: true,
      source: "companion",
    });
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...createPorts((line) => {
          commands.push(line);
          if (line.includes('"status"')) {
            return {
              ok: true,
              running: true,
              stream: { codec: "h264", width: 1080, height: 2400 },
              display: { width: 1080, height: 2400 },
              stream_config: config,
              control: { client: "sandbox-s1", last_seen_ms: 1 },
            } as ControlReply;
          }
          if (line.includes('"reset-stream-config"')) {
            config = streamConfig();
            return { ok: true, stream_config: config } as ControlReply;
          }
          return { ok: true } as ControlReply;
        }),
      },
    });
    try {
      const result = await runtime.service.resetStreamConfig();
      const resetLine = commands.find((line) => line.includes('"reset-stream-config"'));
      assert.ok(resetLine, "必须发送 reset-stream-config 命令");
      assert.deepEqual(JSON.parse(resetLine), {
        command: "reset-stream-config",
        client: "desktop-host",
      });
      assert.equal(result.state, "running");
      assert.equal(result.streaming, true);
      assert.equal(result.controlOwner, "sandbox-s1");
      assert.deepEqual(result.streamConfig?.target, {
        width: 360,
        height: 800,
        bitrateKbps: 0,
        codec: "auto",
        fps: 60,
      });
      assert.equal(result.streamConfig?.source, "companion");
      assert.deepEqual(result.display, { width: 1080, height: 2400 });
    } finally {
      await runtime.dispose();
    }
  });
  it("可见预览收到视频帧后按间隔刷新实测参数", async () => {
    let measuredFps = 0;
    let statusCalls = 0;
    const sockets: ControllableSocket[] = [];
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      heartbeatIntervalMs: 0,
      daemonWatchIntervalMs: 0,
      ports: {
        ...createPorts((line) => {
          if (line.includes('"status"')) {
            statusCalls += 1;
            return {
              ok: true,
              running: true,
              stream: { codec: "h264", width: 360, height: 800 },
              stream_config: streamConfig({
                target: { width: 360, height: 800, bitrate_kbps: 0, codec: "auto", fps: 1 },
                actual: { width: 360, height: 800, codec: "h264", fps: 1, bitrate_kbps: 1000 },
                measured: measuredFps > 0 ? { fps: measuredFps, bitrate_kbps: 400 } : null,
              }),
              control: { client: "desktop-host", last_seen_ms: 1 },
            } as ControlReply;
          }
          return { ok: true } as ControlReply;
        }),
        readStreamPort: () => Promise.resolve(7777),
        openStreamSocket: () => {
          const controllable = createControllableSocket();
          sockets.push(controllable);
          return Promise.resolve(controllable.socket);
        },
      },
    });
    const waitMeasured = async (fps: number): Promise<boolean> => {
      const deadline = Date.now() + 1_500;
      while (Date.now() < deadline) {
        const current = await runtime.service.getStatus();
        if (current.streamConfig?.measured?.fps === fps) return true;
        await delay(5);
      }
      return false;
    };
    try {
      await runtime.service.ensureDaemon();
      await runtime.service.applyStreamConfig({
        width: 360,
        height: 800,
        bitrateKbps: 0,
        codec: "auto",
        fps: 1,
      });
      await runtime.service.openStream("debug");
      await waitUntil(() => sockets.length === 1);
      const socket = sockets[0]!;
      socket.emitData(metaFrame({ codec: "h264", width: 360, height: 800 }));
      measuredFps = 1;
      // 关键帧通过首帧闸门后才触发 onVideo，从而触发一次实测刷新。
      socket.emitData(videoFrame(1, true, new Uint8Array([1])));
      assert.equal(await waitMeasured(1), true, "预览收帧后必须刷新实测参数");

      const callsAfterFirst = statusCalls;
      socket.emitData(videoFrame(2, false, new Uint8Array([2])));
      await delay(30);
      assert.equal(statusCalls, callsAfterFirst, "刷新间隔内不得逐帧查询状态");

      measuredFps = 2;
      await delay(1_050);
      socket.emitData(videoFrame(3, false, new Uint8Array([3])));
      assert.equal(await waitMeasured(2), true, "超过间隔后下一帧必须刷新实测参数");
    } finally {
      await runtime.dispose();
    }
  });

  it("resetStreamConfig 失败时保留投屏与控制权并抛出明确错误", async () => {
    const custom = streamConfig({
      target: { width: 720, height: 1600, bitrate_kbps: 2000, codec: "hevc", fps: 30 },
      actual: { width: 720, height: 1600, codec: "hevc", fps: 30, bitrate_kbps: 2000 },
      effective: true,
      source: "companion",
    });
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...createPorts((line) => {
          if (line.includes('"status"')) {
            return {
              ok: true,
              running: true,
              stream: { codec: "hevc", width: 720, height: 1600 },
              stream_config: custom,
              control: { client: "sandbox-s1", last_seen_ms: 1 },
            } as ControlReply;
          }
          if (line.includes('"reset-stream-config"')) {
            return { ok: false, error: "恢复默认参数失败" } as ControlReply;
          }
          return { ok: true } as ControlReply;
        }),
      },
    });
    try {
      await assert.rejects(() => runtime.service.resetStreamConfig(), /恢复默认参数失败/);
      const status = await runtime.service.getStatus();
      assert.equal(status.state, "running");
      assert.equal(status.streaming, true);
      assert.equal(status.controlOwner, "sandbox-s1");
      assert.deepEqual(status.streamConfig?.target, {
        width: 720,
        height: 1600,
        bitrateKbps: 2000,
        codec: "hevc",
        fps: 30,
      });
    } finally {
      await runtime.dispose();
    }
  });
});
