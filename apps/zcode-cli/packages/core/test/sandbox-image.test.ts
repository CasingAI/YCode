// ============================================================
// Sandbox 图片通道测试：emitImage 入参归一/同步校验、主线程规范化与
// 按 eval 归属收集、交错不串图、失败丢图、模型内容块与 TaskOutput 投影
// （见 docs/specs/sandbox-image-emit.md）
// ============================================================

import assert from "node:assert/strict";
import test from "node:test";
import {
  READ_IMAGE_MAX_BASE64_BYTES,
  READ_IMAGE_MAX_DIMENSION,
  READ_IMAGE_TARGET_BYTES,
  type ImagePrepareForModelRequest,
  type ImageProcessorPort,
  type SessionId,
  type ToolExecutionContext,
} from "@zcode/contracts";
import { SandboxInstance } from "../src/sandbox/instance.js";
import { configureSandboxTableDeps, getSandboxInstanceTable } from "../src/sandbox/session.js";
import { isSandboxWorkerOutboundMessage } from "../src/sandbox/worker-protocol.js";
import type { RuntimeTaskSnapshot } from "../src/runtime-task/registry.js";
import { sandboxToolEntry } from "../src/tool/handlers/sandbox.js";
import { taskOutputToolEntry } from "../src/tool/handlers/task-output.js";
import { projectTask } from "../src/tool/handlers/task-output-projection.js";

interface FakeImageProcessor {
  port: ImageProcessorPort;
  requests: ImagePrepareForModelRequest[];
}

function fakeImageProcessor(
  options: {
    transform?: (data: Uint8Array, mediaType: string) => Uint8Array;
    failWhen?: (request: ImagePrepareForModelRequest) => boolean;
    delayMs?: (request: ImagePrepareForModelRequest) => number;
  } = {},
): FakeImageProcessor {
  const requests: ImagePrepareForModelRequest[] = [];
  const port: ImageProcessorPort = {
    resizeToFit: async (request) => ({
      data: request.data,
      mediaType: request.mediaType,
      resized: false,
    }),
    prepareForModel: async (request) => {
      requests.push(request);
      const delay = options.delayMs?.(request);
      if (delay !== undefined && delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      if (options.failWhen?.(request)) throw new Error("unsupported image bytes");
      const data = options.transform
        ? options.transform(request.data, request.mediaType)
        : request.data;
      return {
        data,
        mediaType: request.mediaType,
        resized: false,
        compressed: false,
        originalSizeBytes: request.data.byteLength,
        strategy: "original" as const,
        transformedSizeBytes: data.byteLength,
      };
    },
  };
  return { port, requests };
}

function freshSession(prefix: string): SessionId {
  return `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}` as SessionId;
}

function b64(bytes: number[]): string {
  return Buffer.from(bytes).toString("base64");
}

async function createInstance(
  sessionId: SessionId,
  port?: ImageProcessorPort,
): Promise<SandboxInstance> {
  return SandboxInstance.create(undefined, undefined, undefined, undefined, {
    sessionId,
    ...(port === undefined ? {} : { imageProcessorPort: port }),
  });
}

test("emitImage 三种入参归一，经 ImageProcessorPort 按 Read 常量规范化后收集", async () => {
  const sessionId = freshSession("sess_sandbox_img_norm");
  const fake = fakeImageProcessor({
    // 给规范化结果追加字节，证明实例交付的是端口产物而非 guest 原始入参。
    transform: (data) => new Uint8Array([...data, 0x63]),
  });
  const instance = await createInstance(sessionId, fake.port);
  try {
    const outcome = await instance.eval(`
      emitImage(new Uint8Array([1, 2, 3]));
      emitImage({ bytes: new Uint8Array([4, 5]), mimeType: "image/webp" });
      emitImage("data:image/jpeg;base64,BAUG");
      emitImage({ base64: "Bwg=", mimeType: "image/jpeg" });
    `);
    assert.equal(outcome.result.kind, "completed");
    if (outcome.result.kind !== "completed") return;
    assert.deepEqual(outcome.result.images, [
      { base64: b64([1, 2, 3, 0x63]), mimeType: "image/png" },
      { base64: b64([4, 5, 0x63]), mimeType: "image/webp" },
      { base64: b64([4, 5, 6, 0x63]), mimeType: "image/jpeg" },
      { base64: b64([7, 8, 0x63]), mimeType: "image/jpeg" },
    ]);
    assert.equal(outcome.result.imagesDropped, undefined);
    assert.equal(fake.requests.length, 4);
    assert.equal(fake.requests[0]?.maxBase64Bytes, READ_IMAGE_MAX_BASE64_BYTES);
    assert.equal(fake.requests[0]?.maxDimension, READ_IMAGE_MAX_DIMENSION);
    assert.equal(fake.requests[0]?.maxRawBytes, READ_IMAGE_TARGET_BYTES);
  } finally {
    instance.dispose();
  }
});

test("emitImage 同步校验：类型、data URL、空数据、mime、8MB；超限调用不抛错", async () => {
  const sessionId = freshSession("sess_sandbox_img_validate");
  const fake = fakeImageProcessor();
  const instance = await createInstance(sessionId, fake.port);
  try {
    const outcome = await instance.eval(`
      const errors = [];
      function capture(fn) {
        try { fn(); return "ok"; } catch (e) { return e.name + ": " + e.message; }
      }
      errors.push(capture(() => emitImage(123)));
      errors.push(capture(() => emitImage("not-a-data-url")));
      errors.push(capture(() => emitImage(new Uint8Array(0))));
      errors.push(capture(() => emitImage({ bytes: new Uint8Array([1]), mimeType: "image/gif" })));
      errors.push(capture(() => emitImage(new Uint8Array(${8 * 1024 * 1024 + 1}))));
      for (let i = 0; i < 4; i += 1) emitImage(new Uint8Array([i + 1]));
      errors.push(capture(() => emitImage(new Uint8Array([9]))));
      errors.push(capture(() => emitImage(new Uint8Array([10]))));
      return errors.join("\\n");
    `);
    assert.equal(outcome.result.kind, "completed");
    if (outcome.result.kind !== "completed") return;
    const text = outcome.result.returnText ?? "";
    const lines = text.split("\n");
    assert.match(lines[0] ?? "", /^TypeError: emitImage expects/);
    assert.match(lines[1] ?? "", /^TypeError: emitImage string input must be a data: URL/);
    assert.match(lines[2] ?? "", /^TypeError: emitImage image data is empty/);
    assert.match(lines[3] ?? "", /^TypeError: emitImage supports image\/png/);
    assert.match(lines[4] ?? "", /^Error: emitImage image exceeds 8 MB/);
    assert.equal(lines[5], "ok");
    assert.equal(lines[6], "ok");
    assert.equal(outcome.result.images?.length, 4);
    assert.equal(outcome.result.imagesDropped, 2);
    assert.equal(fake.requests.length, 4);
  } finally {
    instance.dispose();
  }
});

test("emitImage 超过 4 张：循环 100 次不中断，前 4 张交付、其余计 dropped 并提示模型", async () => {
  const sessionId = freshSession("sess_sandbox_img_overflow");
  const fake = fakeImageProcessor();
  const instance = await createInstance(sessionId, fake.port);
  try {
    const outcome = await instance.eval(`
      for (let i = 0; i < 100; i += 1) emitImage(new Uint8Array([i, 1]));
      return "done";
    `);
    assert.equal(outcome.result.kind, "completed");
    if (outcome.result.kind !== "completed") return;
    assert.equal(outcome.result.returnText, "done");
    assert.deepEqual(outcome.result.images, [
      { base64: b64([0, 1]), mimeType: "image/png" },
      { base64: b64([1, 1]), mimeType: "image/png" },
      { base64: b64([2, 1]), mimeType: "image/png" },
      { base64: b64([3, 1]), mimeType: "image/png" },
    ]);
    assert.equal(outcome.result.imagesDropped, 96);
    assert.equal(fake.requests.length, 4);

    const content = sandboxToolEntry.formatModelContent?.({
      status: "success",
      returnText: outcome.result.returnText,
      console: "",
      images: outcome.result.images,
      imagesDropped: outcome.result.imagesDropped,
    });
    assert.ok(Array.isArray(content));
    assert.equal(content.length, 5);
    const textBlock = content[content.length - 1];
    assert.equal(textBlock?.type, "text");
    assert.match(
      textBlock?.type === "text" ? textBlock.text : "",
      /\[emitImage\] 96 image\(s\) could not be delivered\./,
    );
  } finally {
    instance.dispose();
  }
});

test("规范化失败丢图计 imagesDropped 并写 console error，其余图片照常交付", async () => {
  const sessionId = freshSession("sess_sandbox_img_drop");
  const fake = fakeImageProcessor({
    failWhen: (request) => request.data[0] === 0xff,
  });
  const instance = await createInstance(sessionId, fake.port);
  try {
    const outcome = await instance.eval(`
      emitImage(new Uint8Array([1, 2]));
      emitImage(new Uint8Array([0xff, 3]));
      return "done";
    `);
    assert.equal(outcome.result.kind, "completed");
    if (outcome.result.kind !== "completed") return;
    assert.equal(outcome.result.returnText, "done");
    assert.deepEqual(outcome.result.images, [{ base64: b64([1, 2]), mimeType: "image/png" }]);
    assert.equal(outcome.result.imagesDropped, 1);
    assert.ok(
      outcome.result.consoleLines.some(
        (line) => line.method === "error" && line.text.includes("emitImage"),
      ),
      "丢弃图片必须留下 console error",
    );
  } finally {
    instance.dispose();
  }
});

test("图片宿主缺席：丢图计 imagesDropped 并写 console error，不毁调用", async () => {
  const sessionId = freshSession("sess_sandbox_img_no_host");
  const instance = await createInstance(sessionId);
  try {
    const outcome = await instance.eval(`emitImage(new Uint8Array([1, 2, 3])); return "ok";`);
    assert.equal(outcome.result.kind, "completed");
    if (outcome.result.kind !== "completed") return;
    assert.equal(outcome.result.returnText, "ok");
    assert.equal(outcome.result.images, undefined);
    assert.equal(outcome.result.imagesDropped, 1);
    assert.ok(
      outcome.result.consoleLines.some(
        (line) => line.method === "error" && line.text.includes("Sandbox image host"),
      ),
    );
  } finally {
    instance.dispose();
  }
});

test("异步续体的图片归属原 eval；两个交错 eval 不串图且等待规范化完成", async () => {
  const sessionId = freshSession("sess_sandbox_img_interleave");
  const fake = fakeImageProcessor({
    delayMs: (request) => (request.data[0] === 0xa1 ? 40 : 0),
  });
  const instance = await createInstance(sessionId, fake.port);
  try {
    const first = instance.eval(`
      await new Promise((resolve) => setTimeout(resolve, 10));
      emitImage(new Uint8Array([0xa1]));
    `);
    const second = instance.eval(`
      await new Promise((resolve) => setTimeout(resolve, 20));
      emitImage(new Uint8Array([0xb2]));
      return "second";
    `);
    const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
    assert.equal(firstOutcome.result.kind, "completed");
    assert.equal(secondOutcome.result.kind, "completed");
    if (firstOutcome.result.kind !== "completed" || secondOutcome.result.kind !== "completed") {
      return;
    }
    assert.equal(firstOutcome.result.returnText, undefined);
    assert.equal(secondOutcome.result.returnText, "second");
    assert.deepEqual(firstOutcome.result.images, [{ base64: b64([0xa1]), mimeType: "image/png" }]);
    assert.deepEqual(secondOutcome.result.images, [{ base64: b64([0xb2]), mimeType: "image/png" }]);
  } finally {
    instance.dispose();
  }
});

test("eval 失败丢弃已收集图片；dispose 时在飞图片不交付", async () => {
  const sessionId = freshSession("sess_sandbox_img_fail");
  const failFake = fakeImageProcessor();
  const failing = await createInstance(sessionId, failFake.port);
  try {
    const outcome = await failing.eval(`
      emitImage(new Uint8Array([1]));
      throw new Error("boom");
    `);
    assert.equal(outcome.result.kind, "failed");
    if (outcome.result.kind !== "failed") return;
    assert.equal("images" in outcome.result, false);
    assert.match(outcome.result.error.message, /boom/);
  } finally {
    failing.dispose();
  }

  const slowFake = fakeImageProcessor({ delayMs: () => 150 });
  const disposing = await createInstance(sessionId, slowFake.port);
  try {
    const pending = disposing.eval(`emitImage(new Uint8Array([1])); return "late";`);
    const deadline = Date.now() + 2_000;
    while (slowFake.requests.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(slowFake.requests.length, 1);
    disposing.dispose();
    const outcome = await pending;
    assert.equal(outcome.result.kind, "failed");
    if (outcome.result.kind !== "failed") return;
    assert.equal("images" in outcome.result, false);
  } finally {
    disposing.dispose();
  }
});

test("Worker 协议校验 host-call 的 evalRequestId 只能是数字或缺席", () => {
  const base = {
    workerId: "w1",
    generation: 1,
    sessionId: "sess_proto",
    type: "host-call",
    requestId: 7,
    op: "image.emit",
    args: [],
  };
  assert.equal(isSandboxWorkerOutboundMessage(base), true);
  assert.equal(isSandboxWorkerOutboundMessage({ ...base, evalRequestId: 3 }), true);
  assert.equal(isSandboxWorkerOutboundMessage({ ...base, evalRequestId: "3" }), false);
});

test("模型内容：有图时图片块在前、文本块在后；无图仍返回字符串", () => {
  const withImages = sandboxToolEntry.formatModelContent?.({
    status: "success",
    returnText: "42",
    console: "",
    images: [{ base64: "AQID", mimeType: "image/png" }],
  });
  assert.ok(Array.isArray(withImages));
  assert.equal(withImages.length, 2);
  assert.equal(withImages[0]?.type, "image");
  assert.equal(withImages[0]?.mediaType, "image/png");
  assert.equal(withImages[0]?.dataUrl, "data:image/png;base64,AQID");
  assert.equal(withImages[1]?.type, "text");
  assert.match(withImages[1]?.type === "text" ? withImages[1].text : "", /<return>\n42\n<\/return>/);

  const plain = sandboxToolEntry.formatModelContent?.({
    status: "success",
    returnText: "42",
    console: "",
  });
  assert.equal(typeof plain, "string");

  const dropped = sandboxToolEntry.formatModelContent?.({
    status: "success",
    console: "",
    imagesDropped: 2,
  });
  assert.equal(typeof dropped, "string");
  assert.match(dropped as string, /\[emitImage\] 2 image\(s\) could not be delivered\./);
});

test("后台快照与 TaskOutput 透传图片、丢图提示，模型内容块顺序一致", async () => {
  const sessionId = freshSession("sess_sandbox_img_task");
  const fake = fakeImageProcessor({
    failWhen: (request) => request.data[0] === 0xff,
  });
  configureSandboxTableDeps({ imageProcessorPort: fake.port });
  try {
    const context = {
      toolCallId: "call_sandbox_img_task",
      abortSignal: new AbortController().signal,
      sessionId,
      workingDirectory: "/work",
      workspaceRoot: "/work",
    } as unknown as ToolExecutionContext;
    const output = await sandboxToolEntry.handler(
      {
        description: "后台交一张图",
        code: `
          emitImage(new Uint8Array([1, 2, 3]));
          emitImage(new Uint8Array([0xff, 4]));
          return "bg-return";
        `,
        runInBackground: true,
      },
      context,
    );
    const taskId = (output as { backgroundTaskId?: string }).backgroundTaskId as string;
    assert.ok(taskId.startsWith("sandbox_"));
    const snapshot = await getSandboxInstanceTable().waitForBackgroundEval(taskId);
    assert.equal(snapshot?.status, "completed");
    assert.deepEqual(snapshot?.images, [{ base64: b64([1, 2, 3]), mimeType: "image/png" }]);
    assert.equal(snapshot?.imagesDropped, 1);

    const task = {
      taskId,
      taskType: "local_sandbox",
      type: "local_sandbox",
      description: "后台交一张图",
      status: "completed",
    } as unknown as RuntimeTaskSnapshot;
    const projected = await projectTask(task, context);
    assert.deepEqual(projected.images, [{ base64: b64([1, 2, 3]), mimeType: "image/png" }]);
    assert.match(projected.output, /bg-return/);
    assert.match(projected.output, /\[emitImage\] 1 image\(s\) could not be delivered\./);

    const content = taskOutputToolEntry.formatModelContent?.({
      retrieval_status: "success",
      waited_ms: 0,
      task: projected,
    });
    assert.ok(Array.isArray(content));
    assert.equal(content.length, 2);
    assert.equal(content[0]?.type, "image");
    assert.equal(
      content[0]?.type === "image" ? content[0].dataUrl : "",
      `data:image/png;base64,${b64([1, 2, 3])}`,
    );
    assert.equal(content[1]?.type, "text");
    assert.match(
      content[1]?.type === "text" ? content[1].text : "",
      /\[emitImage\] 1 image\(s\) could not be delivered\./,
    );
  } finally {
    getSandboxInstanceTable().dispose(sessionId);
  }
});
