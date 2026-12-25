import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  ControlReply,
  MclCommandResult,
  MclLoginProcess,
  MirrorServeDaemon,
  PhoneConnectStreamSocket,
} from "@zcode/services/node";
import { createPhoneConnectRuntime } from "../src/host/phoneConnectService.js";
import type { PhoneConnectDaemonPorts } from "../src/host/phoneConnectService.js";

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
        { did: "d1", name: "小米手机", ip: "192.168.1.2", port: 6000, sameAccount: "unknown" },
      ]);
      assert.ok(
        commands.filter((c) => c.includes("devices")).every((c) =>
          c.includes('"client":"desktop-host"'),
        ),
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
        { did: "d-same", name: "我的手机", ip: "192.168.1.2", port: 6000, sameAccount: "yes" },
        { did: "d-unknown", name: "无广播", ip: "192.168.1.4", port: 6000, sameAccount: "unknown" },
        { did: "d-other", name: "别人手机", ip: "192.168.1.3", port: 6000, sameAccount: "no" },
      ]);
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

      // 补连 socket 收到一帧视频 AU → assembler → onVideo 转发（keyframe）。
      const payload = new Uint8Array([1, 2, 3, 4]);
      const header = Buffer.alloc(14);
      header.writeUInt8(1, 0); // kind = AU_KIND_VIDEO
      header.writeUInt8(1, 1); // flags bit0 = keyframe
      header.writeBigUInt64LE(0n, 2); // seq
      header.writeUInt32BE(payload.length, 10);
      for (const listener of dataListeners) {
        listener(new Uint8Array(Buffer.concat([header, payload])));
      }
      assert.equal(videos.length, 1, "补连后视频帧必须转发到 onVideo");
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
                stream: sessionActive
                  ? { codec: "h264", width: 1080, height: 2400 }
                  : undefined,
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
      assert.equal(statusEvents.length, 0, "注入不得 publish 状态事件（否则 UI 反复 reconfigure 丢帧）");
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
        commands.filter((c) => c.includes("mirror-start")).every((c) =>
          c.includes('"client":"desktop-host"'),
        ),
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
