// 只读 process 与 path 平台信息测试（spec sandbox-system-tool.md 验收 46–49）。
// 真实创建 worker_threads Worker：cwd 现读、冻结面、无宿主抛码、协议校验。

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as nodePath from "node:path";
import test from "node:test";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.js";
import type { CollaborationMode, SessionId } from "@zcode/contracts";
import { SandboxInstance } from "../src/sandbox/instance.js";
import { isSandboxWorkerInboundMessage } from "../src/sandbox/worker-protocol.js";

const SESSION = "sess_test_sandbox_process" as SessionId;
const join = nodePath.join;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function evalText(instance: SandboxInstance, code: string): Promise<string> {
  const outcome = await instance.eval(code);
  assert.equal(
    outcome.result.kind,
    "completed",
    outcome.result.kind === "failed"
      ? `${outcome.result.error.code}: ${outcome.result.error.message}`
      : "",
  );
  assert.equal(outcome.alive, true);
  if (outcome.result.kind !== "completed") return "";
  return outcome.result.returnText ?? "";
}

interface MutableHost {
  mode: CollaborationMode;
  workingDirectory: string;
  workspaceRoot: string;
}

async function withLiveHost(input: {
  run: (instance: SandboxInstance, host: MutableHost) => Promise<void>;
}): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "zcode-sandbox-process-"));
  const host: MutableHost = { mode: "yolo", workingDirectory: root, workspaceRoot: root };
  const instance = await SandboxInstance.create(undefined, {
    sessionId: SESSION,
    resolve: () => ({
      sessionId: SESSION,
      fileSystemPort: new NodeFileSystemAdapter(),
      ...host,
    }),
  });
  try {
    await input.run(instance, host);
  } finally {
    instance.dispose();
    await rm(root, { recursive: true, force: true });
  }
}

test("process 常量与冻结面（验收 46）", async () => {
  await withLiveHost({
    run: async (instance) => {
      assert.equal(await evalText(instance, `return process.platform;`), process.platform);
      assert.equal(await evalText(instance, `return process.arch;`), process.arch);
      assert.equal(await evalText(instance, `return Object.isFrozen(process);`), "true");
      assert.equal(
        await evalText(
          instance,
          `return [typeof process.env, typeof process.pid, typeof process.argv,
                   typeof process.execPath, typeof process.title, typeof process.version,
                   typeof process.versions, typeof process.exit, typeof process.kill,
                   typeof process.on, typeof process.nextTick].join(",");`,
        ),
        "undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined",
      );
      assert.equal(
        await evalText(instance, `try { require("node:process"); return "ok"; } catch (e) { return e.code; }`),
        "SANDBOX_NO_MODULE",
      );
    },
  });
});

test("cwd 每次 eval 现读，不缓存创建实例时的值（验收 47）", async () => {
  await withLiveHost({
    run: async (instance, host) => {
      assert.equal(await evalText(instance, `return process.cwd();`), host.workingDirectory);
      // 换目录后下一次 eval 读到新值：模型 eval 与控制台用户 eval 共用同一条路径。
      host.workingDirectory = join(host.workspaceRoot, "nested");
      assert.equal(await evalText(instance, `return process.cwd();`), host.workingDirectory);
      const user = await instance.evalUser(`process.cwd()`);
      assert.equal(user.result.kind, "completed");
      if (user.result.kind === "completed") {
        assert.equal(user.result.returnText, host.workingDirectory);
      }
    },
  });
});

test("无 FS 宿主时 cwd 抛 SANDBOX_CWD_UNAVAILABLE，实例仍可用（验收 48）", async () => {
  const instance = await SandboxInstance.create();
  try {
    const outcome = await instance.eval(
      `try { process.cwd(); return "unexpected"; } catch (e) { return e.code; }`,
    );
    assert.equal(outcome.result.kind, "completed");
    if (outcome.result.kind === "completed") {
      assert.equal(outcome.result.returnText, "SANDBOX_CWD_UNAVAILABLE");
    }
    // 实例仍活着：纯计算不受影响。
    assert.equal(await evalText(instance, `return 1 + 1;`), "2");
  } finally {
    instance.dispose();
  }
});

test("path 平台成员与 node:path 一致（验收 49 前半）", async () => {
  await withLiveHost({
    run: async (instance) => {
      assert.equal(await evalText(instance, `return path.sep;`), nodePath.sep);
      assert.equal(await evalText(instance, `return path.delimiter;`), nodePath.delimiter);
      assert.equal(
        await evalText(instance, `return [path.isAbsolute("C:/x"), path.isAbsolute("rel/x")].join(",");`),
        [nodePath.isAbsolute("C:/x"), nodePath.isAbsolute("rel/x")].map(String).join(","),
      );
    },
  });
});

test("eval 消息 cwd 非字符串被整条拒收（验收 49 后半）", () => {
  const base = { workerId: "w", generation: 1, sessionId: "s", requestId: 1, code: "1", mode: "model" as const };
  assert.equal(isSandboxWorkerInboundMessage({ ...base, type: "eval" }), true);
  assert.equal(isSandboxWorkerInboundMessage({ ...base, type: "eval", cwd: "/tmp" }), true);
  assert.equal(isSandboxWorkerInboundMessage({ ...base, type: "eval", cwd: 42 }), false);
});

test("定时器在两次 eval 之间读到上一次 cwd（既定局限）", { timeout: 10_000 }, async () => {
  await withLiveHost({
    run: async (instance, host) => {
      await evalText(instance, `globalThis.seen = []; setTimeout(() => globalThis.seen.push(process.cwd()), 0);`);
      host.workingDirectory = join(host.workspaceRoot, "moved");
      await evalText(instance, `return 1;`);
      await delay(50);
      // 定时器在第二次 eval 之前排队，读到的可能是刷新后的值；断言只要求不抛错。
      const outcome = await evalText(instance, `return typeof globalThis.seen[0];`);
      assert.equal(outcome, "string");
    },
  });
});
