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
  return createSessionStorageWarningHost(
    context,
    fileSystemGate ? { beforeFilesystemOperation: fileSystemGate } : {},
  );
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

test("排队中的 job 失去全部 waiter 后不再启动（无人认领的扫描不自跑）", async () => {
  const temporaryRoot = await mkdtemp(join(tmpdir(), "session-storage-nowaiter-"));
  try {
    await writeSizedFile(join(temporaryRoot, ".zcode", "cli", "exec", SESSION_A, "a.bin"), 256);

    let fileSystemCalls = 0;
    let releaseFirst!: () => void;
    const firstOperation = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    // 缩短预算：让排队中的 waiter 在拿到执行槽之前就到期离开。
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

    // A 占住全局槽且第一个 fs 操作挂起；B 排队后预算到期离开。
    const scanA = host.readSessionStorageUsage(SESSION_A);
    await settleMacrotasks();
    assert.equal(fileSystemCalls, 1, "A 的扫描应已进入 fs 阶段并挂起");
    const scanB = host.readSessionStorageUsage(SESSION_B);
    await settleMacrotasks();
    assert.equal(fileSystemCalls, 1, "B 只能排队，不能与 A 并发遍历");

    await assert.rejects(scanA, /scanTimeout/);
    await assert.rejects(scanB, /scanTimeout/);

    // A 的底层 IO 真实停止（放行挂起的 fs 调用，abort 信号生效）后，全局槽放行；
    // 此时 B 已无有效 waiter：排队 job 必须直接失败，不得发起目录 IO。
    releaseFirst();
    await settleMacrotasks();
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    assert.equal(fileSystemCalls, 1, "失去全部 waiter 的排队 job 不得启动目录扫描");
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("超时让等待方提前失败，但全局槽等底层 IO 真实停止才放行", async () => {
  const temporaryRoot = await mkdtemp(join(tmpdir(), "session-storage-slot-"));
  try {
    await writeSizedFile(join(temporaryRoot, ".zcode", "cli", "exec", SESSION_A, "a.bin"), 256);
    await writeSizedFile(join(temporaryRoot, ".zcode", "cli", "exec", SESSION_B, "b.bin"), 512);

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
      scanTimeoutMs: 40,
      beforeFilesystemOperation: async () => {
        fileSystemCalls += 1;
        if (fileSystemCalls === 1) await firstOperation;
      },
    });

    const scanA = host.readSessionStorageUsage(SESSION_A);
    await settleMacrotasks();
    // A 超时失败后，其底层扫描仍挂在第一个 fs 调用上（取消只停止后续遍历）。
    await assert.rejects(scanA, /scanTimeout/);
    assert.equal(fileSystemCalls, 1);

    // 旧实现会在这里立即放行全局槽，B 与 A 未停止的遍历并发；
    // 正确行为是 B 只排队，等 A 的底层 IO 真实 settle。
    const scanB = host.readSessionStorageUsage(SESSION_B);
    await settleMacrotasks();
    assert.equal(fileSystemCalls, 1, "A 的底层 IO 停止前，B 不得开始目录遍历");

    releaseFirst();
    await settleMacrotasks();
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    assert.ok(fileSystemCalls > 1, "A 的 IO 停止后 B 才开始扫描");
    await scanB.then(
      () => undefined,
      () => undefined,
    );
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("dispose 停止接新查询并中止在途扫描", async () => {
  const temporaryRoot = await mkdtemp(join(tmpdir(), "session-storage-dispose-"));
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

    const scanA = host.readSessionStorageUsage(SESSION_A);
    await settleMacrotasks();
    assert.equal(fileSystemCalls, 1);

    host.dispose();
    // 在途扫描在当前 fs 调用返回后被中止，不是永久挂起。
    releaseFirst();
    await assert.rejects(scanA, /disposed/);

    // dispose 后停止接新任务：新查询立即失败，不发起目录 IO。
    await assert.rejects(host.readSessionStorageUsage(SESSION_B), /unavailable/);
    await assert.rejects(host.readSessionStorageUsage(SESSION_A), /unavailable/);
    await settleMacrotasks();
    assert.equal(fileSystemCalls, 1, "dispose 后不得发起新的目录扫描");
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});
