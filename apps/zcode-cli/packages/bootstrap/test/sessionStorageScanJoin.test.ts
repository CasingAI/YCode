import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { ZCodeProtocolAgentServerContext } from "../src/zcode-protocol/server-types.js";
import { createSessionStorageWarningHost } from "../src/zcode-protocol/session-storage-warning.js";

const SESSION_A = "sess_join_a";
const SESSION_B = "sess_join_b";

async function writeSizedFile(path: string, bytes: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, Buffer.alloc(bytes, 65));
}

function createContext(temporaryRoot: string, fileSystemGate?: () => Promise<void>) {
  const context = {
    deps: {
      sessionStore: {
        getSession: async (sessionId: string) => ({ id: sessionId }),
        listSessions: async () => [],
      },
      sessionStorageRoots: [join(temporaryRoot, ".zcode")],
      sessionStorageWarningStateRoot: join(temporaryRoot, ".ycode"),
    },
    sessions: new Map(),
  } as unknown as ZCodeProtocolAgentServerContext;
  return createSessionStorageWarningHost(context, {
    ...(fileSystemGate ? { beforeFilesystemOperation: fileSystemGate } : {}),
  });
}

async function settleMacrotasks(): Promise<void> {
  for (let index = 0; index < 4; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

test("同会话并发查询共享一次在途扫描（挂起期间不触发第二次）", async () => {
  const temporaryRoot = await mkdtemp(join(tmpdir(), "session-storage-join-"));
  try {
    await writeSizedFile(join(temporaryRoot, ".zcode", "cli", "exec", SESSION_A, "a.bin"), 256);

    let fileSystemCalls = 0;
    let releaseFirst!: () => void;
    const firstOperation = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const host = createContext(temporaryRoot, async () => {
      fileSystemCalls += 1;
      if (fileSystemCalls === 1) await firstOperation;
    });

    const first = host.readSessionStorageUsage(SESSION_A);
    await settleMacrotasks();
    const second = host.readSessionStorageUsage(SESSION_A);
    await settleMacrotasks();

    // 第一次 fs 操作仍挂起：第二个查询 join 在途扫描，没有触发自己的扫描序列。
    assert.equal(fileSystemCalls, 1);

    releaseFirst();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(firstResult.totalBytes, secondResult.totalBytes);
    assert.equal(firstResult.complete, secondResult.complete);
    assert.ok(fileSystemCalls >= 1);
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("跨会话查询在扫描挂起期间排队（全局至多一个目录扫描）", async () => {
  const temporaryRoot = await mkdtemp(join(tmpdir(), "session-storage-queue-"));
  try {
    await writeSizedFile(join(temporaryRoot, ".zcode", "cli", "exec", SESSION_A, "a.bin"), 256);
    await writeSizedFile(join(temporaryRoot, ".zcode", "cli", "exec", SESSION_B, "b.bin"), 512);

    let fileSystemCalls = 0;
    let releaseFirst!: () => void;
    const firstOperation = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const host = createContext(temporaryRoot, async () => {
      fileSystemCalls += 1;
      if (fileSystemCalls === 1) await firstOperation;
    });

    const scanA = host.readSessionStorageUsage(SESSION_A);
    await settleMacrotasks();
    const scanB = host.readSessionStorageUsage(SESSION_B);
    await settleMacrotasks();

    // B 的扫描排队在 A 之后：挂起期间只有 A 的扫描进了 fs 阶段。
    assert.equal(fileSystemCalls, 1);

    releaseFirst();
    const [resultA, resultB] = await Promise.all([scanA, scanB]);
    assert.equal(resultA.sessionId, SESSION_A);
    assert.equal(resultB.sessionId, SESSION_B);
    assert.ok(fileSystemCalls > 1);
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("扫描 settle 后释放：下一次查询发起新扫描而非复用结果", async () => {
  const temporaryRoot = await mkdtemp(join(tmpdir(), "session-storage-release-"));
  try {
    await writeSizedFile(join(temporaryRoot, ".zcode", "cli", "exec", SESSION_A, "a.bin"), 256);

    let fileSystemCalls = 0;
    const host = createContext(temporaryRoot, async () => {
      fileSystemCalls += 1;
    });

    const first = await host.readSessionStorageUsage(SESSION_A);
    assert.equal(first.totalBytes, 256);
    const callsAfterFirst = fileSystemCalls;

    const second = await host.readSessionStorageUsage(SESSION_A);
    assert.equal(second.totalBytes, 256);
    // 第二次查询触发了新的 fs 序列，不是缓存结果。
    assert.ok(fileSystemCalls > callsAfterFirst);
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("扫描超时传播给所有等待方，settle 释放后新查询可重新扫描", async () => {
  const temporaryRoot = await mkdtemp(join(tmpdir(), "session-storage-timeout-"));
  try {
    await writeSizedFile(join(temporaryRoot, ".zcode", "cli", "exec", SESSION_A, "a.bin"), 256);

    let fileSystemCalls = 0;
    let releaseFirst!: () => void;
    const firstOperation = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const context = {
      deps: {
        sessionStore: {
          getSession: async (sessionId: string) => ({ id: sessionId }),
          listSessions: async () => [],
        },
        sessionStorageRoots: [join(temporaryRoot, ".zcode")],
        sessionStorageWarningStateRoot: join(temporaryRoot, ".ycode"),
      },
      sessions: new Map(),
    } as unknown as ZCodeProtocolAgentServerContext;
    const host = createSessionStorageWarningHost(context, {
      scanTimeoutMs: 20,
      beforeFilesystemOperation: async () => {
        fileSystemCalls += 1;
        if (fileSystemCalls === 1) await firstOperation;
      },
    });

    const scanA = host.readSessionStorageUsage(SESSION_A);
    await settleMacrotasks();
    // B join A 的在途扫描：同一超时一起失败。
    const scanB = host.readSessionStorageUsage(SESSION_A);
    await assert.rejects(scanA, /scanTimeout/);
    await assert.rejects(scanB, /scanTimeout/);

    // settle 即释放：释放挂起的 fs 操作后，新查询走全新扫描并正常完成。
    releaseFirst();
    const retry = await host.readSessionStorageUsage(SESSION_A);
    assert.equal(retry.totalBytes, 256);
    assert.equal(retry.complete, true);
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});
