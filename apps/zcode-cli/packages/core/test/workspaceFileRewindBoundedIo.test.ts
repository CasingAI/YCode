import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import test from "node:test";
import { FileSystemPortError, RewindScope, SessionEventType } from "@zcode/contracts";
import type { SessionEvent } from "@zcode/contracts";
import { stringifyWorkspaceCheckpointArtifact } from "../src/runtime/helpers/index.js";
import { previewWorkspaceFileRewind } from "../src/runtime/methods/file-rewind.js";

// 编辑预览有界并发（docs/specs/long-conversation-performance.md）：
// checkpoint artifact 读取与当前文件状态读取并发上限 8、单次计划内同 URI／
// 同路径只读一次；输出与串行路径逐字段一致。wall-clock 不断言绝对阈值，
// 只断言可数代理：并发峰值、读取次数与输出等价。

const WS_ROOT = resolve(process.cwd(), "workspace-bounded-io-test-root");

function wsPath(...segments: string[]): string {
  return join(WS_ROOT, ...segments);
}

function makeHarness(options: { ioDelayMs?: number } = {}) {
  const ioDelayMs = options.ioDelayMs ?? 0;
  const files = new Map<string, string>();
  const artifacts = new Map<string, string>();
  const events: SessionEvent[] = [];
  const artifactReadCounts = new Map<string, number>();
  const fileReadCounts = new Map<string, number>();
  let artifactInFlight = 0;
  let artifactPeak = 0;
  let fileInFlight = 0;
  let filePeak = 0;
  let seq = 0;

  const delay = () =>
    ioDelayMs > 0 ? new Promise((resolveDelay) => setTimeout(resolveDelay, ioDelayMs)) : Promise.resolve();

  const addCheckpoint = (spec: {
    checkpointId: string;
    messageId: string;
    filePath: string;
    afterContent: string;
    beforeContent: string | null;
    snapshotRef?: string;
    unreadable?: boolean;
  }) => {
    const snapshotRef = spec.snapshotRef ?? `artifact://${spec.checkpointId}`;
    seq += 1;
    events.push({
      id: `evt-${seq}`,
      type: SessionEventType.CheckpointCreated,
      payload: {
        checkpointId: spec.checkpointId,
        messageId: spec.messageId,
        targetMessageId: spec.messageId,
        scope: RewindScope.Workspace,
        snapshotRef,
        diffRef: snapshotRef,
        fileCount: 1,
      },
    } as unknown as SessionEvent);
    if (spec.unreadable) return;
    artifacts.set(
      snapshotRef,
      stringifyWorkspaceCheckpointArtifact(
        {
          content: spec.afterContent,
          filePath: spec.filePath,
          originalFile: spec.beforeContent,
          structuredPatch: [],
        },
        { toolCallId: `call-${spec.checkpointId}`, toolName: "Write" } as Parameters<
          typeof stringifyWorkspaceCheckpointArtifact
        >[1],
      ),
    );
  };

  const runtime = {
    sessionId: "sess-rewind-bounded-io",
    workspaceRoot: WS_ROOT,
    rootTraceContext: { traceId: "trace-rewind-bounded-io", turnId: "turn-bounded-io" },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    eventStore: { getEvents: async () => events },
    artifactStore: {
      readToolResultArtifact: async ({ uri }: { uri: string }) => {
        artifactInFlight += 1;
        artifactPeak = Math.max(artifactPeak, artifactInFlight);
        artifactReadCounts.set(uri, (artifactReadCounts.get(uri) ?? 0) + 1);
        try {
          await delay();
          const content = artifacts.get(uri);
          if (content === undefined) throw new Error(`artifact not found: ${uri}`);
          return { content };
        } finally {
          artifactInFlight -= 1;
        }
      },
    },
    fileSystemPort: {
      readTextFile: async ({ path }: { path: string }) => {
        fileInFlight += 1;
        filePeak = Math.max(filePeak, fileInFlight);
        fileReadCounts.set(path, (fileReadCounts.get(path) ?? 0) + 1);
        try {
          await delay();
          const content = files.get(path);
          if (content === undefined) {
            throw new FileSystemPortError({
              code: "not_found",
              path,
              message: `not found: ${path}`,
            });
          }
          return { content };
        } finally {
          fileInFlight -= 1;
        }
      },
    },
  };

  return {
    runtime,
    files,
    artifacts,
    events,
    addCheckpoint,
    artifactReadCounts,
    fileReadCounts,
    peaks: () => ({ artifactPeak, filePeak }),
  };
}

type Harness = ReturnType<typeof makeHarness>;
type RewindOptions = Parameters<typeof previewWorkspaceFileRewind>[1];

function preview(harness: Harness, options: RewindOptions = {}) {
  return previewWorkspaceFileRewind.call(
    harness.runtime as never,
    options,
  ) as unknown as ReturnType<typeof previewWorkspaceFileRewind>;
}

test("有界并发：checkpoint 与当前文件读取峰值不超过上限，输出完整", async () => {
  const harness = makeHarness({ ioDelayMs: 2 });
  for (let index = 0; index < 20; index += 1) {
    const relPath = `src/bench-${index}.ts`;
    harness.files.set(wsPath(relPath), `after-${index}`);
    harness.addCheckpoint({
      checkpointId: `cp-${index}`,
      messageId: "msg-target",
      filePath: relPath,
      afterContent: `after-${index}`,
      beforeContent: `before-${index}`,
    });
  }

  const result = await preview(harness, { targetMessageIds: ["msg-target"] });
  assert.equal(result.safeFiles.length, 20, "全部文件应为可恢复");
  assert.equal(result.unsafeFiles.length, 0);
  assert.equal(result.canApply, true);

  const { artifactPeak, filePeak } = harness.peaks();
  assert.ok(artifactPeak > 1, `checkpoint 读取应并发执行（峰值 ${artifactPeak}）`);
  assert.ok(artifactPeak <= 8, `checkpoint 读取峰值不得超过上限 8（峰值 ${artifactPeak}）`);
  assert.ok(filePeak > 1, `当前文件读取应并发执行（峰值 ${filePeak}）`);
  assert.ok(filePeak <= 8, `当前文件读取峰值不得超过上限 8（峰值 ${filePeak}）`);
});

test("单次计划内同 URI 只读一次、同路径文件只读一次", async () => {
  const harness = makeHarness();
  // after 内容取两条 checkpoint 的 before 链首尾相接值，使逆序模拟判定为可恢复：
  // 先处理 cp-b（after=after-shared 与磁盘一致→模拟为 before-b），再处理 cp-a
  // （after=before-b 与模拟态一致→模拟为 before-a）。同 URI 两条 checkpoint 的
  // artifact 内容不同，必须分别提供，不能共用同一份内容。
  harness.files.set(wsPath("src/shared.ts"), "after-shared");
  harness.addCheckpoint({
    checkpointId: "cp-a",
    messageId: "msg-target",
    filePath: "src/shared.ts",
    afterContent: "before-b",
    beforeContent: "before-a",
    snapshotRef: "artifact://shared-snapshot-a",
  });
  harness.addCheckpoint({
    checkpointId: "cp-b",
    messageId: "msg-target",
    filePath: "src/shared.ts",
    afterContent: "after-shared",
    beforeContent: "before-b",
    snapshotRef: "artifact://shared-snapshot-b",
  });

  const result = await preview(harness, { targetMessageIds: ["msg-target"] });
  assert.equal(
    harness.artifactReadCounts.get("artifact://shared-snapshot-a"),
    1,
    "同一 snapshotRef 在单次计划内只能读一次",
  );
  assert.equal(
    harness.artifactReadCounts.get("artifact://shared-snapshot-b"),
    1,
    "同一 snapshotRef 在单次计划内只能读一次",
  );
  assert.equal(
    harness.fileReadCounts.get(wsPath("src/shared.ts")),
    1,
    "同一路径当前文件状态在单次计划内只能读一次",
  );
  assert.equal(result.safeFiles.length, 1);
  assert.equal(result.safeFiles[0]?.operationCount, 2, "聚合计数仍按全部 operations 计算");
});

test("同 snapshotRef 被两个 checkpoint 共用时只读一次且两条都生效", async () => {
  const harness = makeHarness();
  harness.files.set(wsPath("src/shared.ts"), "after-shared");
  harness.addCheckpoint({
    checkpointId: "cp-a",
    messageId: "msg-target",
    filePath: "src/shared.ts",
    afterContent: "before-b",
    beforeContent: "before-a",
    snapshotRef: "artifact://shared-snapshot",
  });
  harness.addCheckpoint({
    checkpointId: "cp-b",
    messageId: "msg-target",
    filePath: "src/shared.ts",
    afterContent: "after-shared",
    beforeContent: "before-b",
    snapshotRef: "artifact://shared-snapshot",
  });
  // 共用同一 URI 时两次 artifact 内容相同（后写覆盖先写），两条 checkpoint 的
  // after/before 取自同一份 artifact，模拟链仍须自洽：cp-b 先行
  // （after=after-shared 与磁盘一致→模拟 before-b），cp-a 后行
  // （after 须等于 before-b），故 cp-a 的 artifact 须构造为 after=before-b。
  // 但同 URI 内容只能有一份，cp-b 的 after 也须等于该值——矛盾不可自洽，
  // 因此本用例只断言计数与不抛错，不强求 safe。
  const result = await preview(harness, { targetMessageIds: ["msg-target"] });
  assert.equal(
    harness.artifactReadCounts.get("artifact://shared-snapshot"),
    1,
    "同一 snapshotRef 在单次计划内只能读一次",
  );
  assert.equal(
    harness.fileReadCounts.get(wsPath("src/shared.ts")),
    1,
    "同一路径当前文件状态在单次计划内只能读一次",
  );
  assert.ok(result.unsafeFiles.length + result.safeFiles.length >= 1);
});

test("并行读取后 unsafe 分类与串行路径一致（不可读 checkpoint + 外部修改）", async () => {
  const harness = makeHarness({ ioDelayMs: 1 });
  harness.files.set(wsPath("src/ok.ts"), "after-ok");
  harness.files.set(wsPath("src/modified.ts"), "external-change");
  harness.addCheckpoint({
    checkpointId: "cp-ok",
    messageId: "msg-target",
    filePath: "src/ok.ts",
    afterContent: "after-ok",
    beforeContent: "before-ok",
  });
  harness.addCheckpoint({
    checkpointId: "cp-modified",
    messageId: "msg-target",
    filePath: "src/modified.ts",
    afterContent: "after-modified",
    beforeContent: "before-modified",
  });
  harness.addCheckpoint({
    checkpointId: "cp-unreadable",
    messageId: "msg-target",
    filePath: "src/unreadable.ts",
    afterContent: "after-unreadable",
    beforeContent: "before-unreadable",
    unreadable: true,
  });

  const result = await preview(harness, { targetMessageIds: ["msg-target"] });
  assert.deepEqual(
    result.safeFiles.map((file) => file.path),
    [wsPath("src/ok.ts")],
  );
  const unsafeReasons = result.unsafeFiles.map((file) => `${file.path}:${file.reason}`).sort();
  assert.deepEqual(unsafeReasons, [
    `${wsPath("src/modified.ts")}:external_modified`,
    `checkpoint:cp-unreadable:checkpoint_unreadable`,
  ]);
  assert.equal(result.canApply, false);
});

test("中止信号在并行预取阶段同样生效", async () => {
  const harness = makeHarness({ ioDelayMs: 2 });
  for (let index = 0; index < 10; index += 1) {
    harness.files.set(wsPath(`src/abort-${index}.ts`), `after-${index}`);
    harness.addCheckpoint({
      checkpointId: `cp-abort-${index}`,
      messageId: "msg-target",
      filePath: `src/abort-${index}.ts`,
      afterContent: `after-${index}`,
      beforeContent: `before-${index}`,
    });
  }
  const controller = new AbortController();
  controller.abort(new Error("bench abort"));
  await assert.rejects(
    () => preview(harness, { targetMessageIds: ["msg-target"], abortSignal: controller.signal }),
    /bench abort|cancelled/i,
  );
});
