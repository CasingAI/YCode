import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  ControlReply,
  MclCommandResult,
  MclLoginProcess,
  MirrorServeDaemon,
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
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      // 模拟外部 daemon 已在跑：status ping 通，devices 返回快照。
      ports: createPorts((commandLine) => {
        if (commandLine.includes('"devices"')) {
          return {
            ok: true,
            devices: [{ did: "d1", name: "小米手机", ip: "192.168.1.2", port: 6000 }],
          } as ControlReply;
        }
        return { ok: true } as ControlReply;
      }),
    });
    try {
      const devices = await runtime.service.listDevices();
      assert.deepEqual(devices, [{ did: "d1", name: "小米手机", ip: "192.168.1.2", port: 6000 }]);
      assert.equal((await runtime.service.getStatus()).state, "running");
    } finally {
      await runtime.dispose();
    }
  });
});

describe("createPhoneConnectRuntime 账号与扫码登录", () => {
  it("getAccount 按 mcl account 退出码投影登录状态；二进制缺失返回未登录", async () => {
    const probeArgs: string[][] = [];
    const runtime = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: {
        ...createPorts(),
        runMclCommand: (binaryPath, args) => {
          probeArgs.push(args);
          return Promise.resolve({
            exitCode: args.includes("account") ? 0 : 1,
            stdout: "user id     ***",
            stderr: "",
          } satisfies MclCommandResult);
        },
      },
    });
    try {
      assert.deepEqual(await runtime.service.getAccount(), { loggedIn: true });
      assert.deepEqual(probeArgs.at(-1), ["account"]);
    } finally {
      await runtime.dispose();
    }

    const notLoggedIn = createPhoneConnectRuntime({
      resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
      ports: createPorts(),
    });
    try {
      assert.deepEqual(await notLoggedIn.service.getAccount(), { loggedIn: false });
    } finally {
      await notLoggedIn.dispose();
    }

    const binaryMissing = createPhoneConnectRuntime({
      resolveBinaryPath: () => undefined,
      ports: createPorts(),
    });
    try {
      assert.deepEqual(await binaryMissing.service.getAccount(), { loggedIn: false });
    } finally {
      await binaryMissing.dispose();
    }
  });

  it("startLogin 解析 Login URL 行发出 waiting，退出码 0 收尾 success", async () => {
    const login = createFakeLoginProcess();
    const events: { phase: string; qrUrl?: string }[] = [];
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
      login.emitLine("Xiaomi Passport QR login (expires in 300s):");
      // UI 在面板内自绘二维码，内容本体是 Login URL（不是 QR image 图片外链）。
      login.emitLine("  QR image : https://account.xiaomi.com/qr-image/abc");
      login.emitLine("  Login URL: https://account.xiaomi.com/qr/abc");
      login.emitLine("saved standalone Xiaomi account to account.json (user ***, uid_hash abcd)");
      assert.deepEqual(events, [
        { phase: "waiting" },
        { phase: "waiting", qrUrl: "https://account.xiaomi.com/qr/abc" },
        { phase: "enrolling" },
      ]);
      login.exit(0);
      assert.deepEqual(events.at(-1), { phase: "success" });
    } finally {
      await runtime.dispose();
    }
  });

  it("登录失败（退出码非 0）以最后输出行收尾 failed", async () => {
    const login = createFakeLoginProcess();
    const events: { phase: string; error?: string }[] = [];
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
      login.emitLine("mcl: QR login expired; run `mcl login` again");
      login.exit(1);
      assert.deepEqual(events.at(-1), {
        phase: "failed",
        error: "mcl: QR login expired; run `mcl login` again",
      });
    } finally {
      await runtime.dispose();
    }
  });

  it("cancelLogin 杀掉登录进程并以 failed(已取消) 收尾；流程结束后 startLogin 可重开", async () => {
    const login = createFakeLoginProcess();
    const events: { phase: string; error?: string }[] = [];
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
      assert.deepEqual(events.at(-1), { phase: "failed", error: "已取消登录" });
      // failed 收尾后流程已结束，允许再次发起（重试路径）。
      const retry = createFakeLoginProcess();
      const runtime2 = createPhoneConnectRuntime({
        resolveBinaryPath: () => "C:/nonexistent/mcl.exe",
        ports: { ...createPorts(), spawnLogin: () => retry.process },
      });
      try {
        await runtime2.service.startLogin();
        await assert.rejects(runtime2.service.startLogin(), /已有扫码登录流程进行中/);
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
