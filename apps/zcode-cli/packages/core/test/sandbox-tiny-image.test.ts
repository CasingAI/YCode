// ============================================================
// TinyImage guest 对象测试：构造/不可变、裁剪/缩放/OCR 参数与结果校验、
// 宿主错误码透传、无宿主显式失败、emitImage(TinyImage) 交付
// （见 docs/specs/sandbox-tiny-image.md）
// ============================================================

import assert from "node:assert/strict";
import test from "node:test";
import {
  SandboxTinyImagePortError,
  type ImagePrepareForModelRequest,
  type ImageProcessorPort,
  type SandboxTinyImageCropRequest,
  type SandboxTinyImageIconsRequest,
  type SandboxTinyImageIconsResult,
  type SandboxTinyImageInspectResult,
  type SandboxTinyImageOcrRequest,
  type SandboxTinyImageOcrResult,
  type SandboxTinyImagePort,
  type SandboxTinyImageProcessResult,
  type SandboxTinyImageResizeRequest,
  type SessionId,
} from "@zcode/contracts";
import { SandboxInstance } from "../src/sandbox/instance.js";

function freshSession(prefix: string): SessionId {
  return `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}` as SessionId;
}

function b64(bytes: number[]): string {
  return Buffer.from(bytes).toString("base64");
}

interface RecordedTinyImageCalls {
  inspect: Uint8Array[];
  crop: SandboxTinyImageCropRequest[];
  resize: SandboxTinyImageResizeRequest[];
  ocr: SandboxTinyImageOcrRequest[];
  icons: SandboxTinyImageIconsRequest[];
}

interface FakeTinyImagePortOptions {
  width?: number;
  height?: number;
  mimeType?: "image/png" | "image/jpeg" | "image/webp";
  inspectImpl?: (data: Uint8Array) => Promise<SandboxTinyImageInspectResult>;
  cropImpl?: (request: SandboxTinyImageCropRequest) => Promise<SandboxTinyImageProcessResult>;
  resizeImpl?: (request: SandboxTinyImageResizeRequest) => Promise<SandboxTinyImageProcessResult>;
  ocrImpl?: (request: SandboxTinyImageOcrRequest) => Promise<SandboxTinyImageOcrResult>;
  iconsImpl?: (request: SandboxTinyImageIconsRequest) => Promise<SandboxTinyImageIconsResult>;
}

function fakeTinyImagePort(options: FakeTinyImagePortOptions = {}): {
  port: SandboxTinyImagePort;
  calls: RecordedTinyImageCalls;
} {
  const width = options.width ?? 100;
  const height = options.height ?? 50;
  const calls: RecordedTinyImageCalls = { inspect: [], crop: [], resize: [], ocr: [], icons: [] };
  const port: SandboxTinyImagePort = {
    inspect: async ({ data }) => {
      calls.inspect.push(new Uint8Array(data));
      if (options.inspectImpl) return await options.inspectImpl(data);
      const mimeType = options.mimeType ?? (data[0] === 0x77 ? "image/webp" : "image/png");
      return { mimeType, width, height, byteLength: data.byteLength };
    },
    crop: async (request) => {
      calls.crop.push({ ...request, data: new Uint8Array(request.data) });
      if (options.cropImpl) return await options.cropImpl(request);
      return {
        data: new Uint8Array(request.data),
        mimeType: request.mimeType,
        width: request.width,
        height: request.height,
      };
    },
    resize: async (request) => {
      calls.resize.push({ ...request, data: new Uint8Array(request.data) });
      if (options.resizeImpl) return await options.resizeImpl(request);
      let targetWidth: number;
      let targetHeight: number;
      if (request.width !== undefined) {
        targetWidth = request.width;
        targetHeight = Math.max(1, Math.round((height * request.width) / width));
      } else if (request.height !== undefined) {
        targetHeight = request.height;
        targetWidth = Math.max(1, Math.round((width * request.height) / height));
      } else {
        const scale = request.scale as number;
        targetWidth = Math.max(1, Math.round(width * scale));
        targetHeight = Math.max(1, Math.round(height * scale));
      }
      return {
        data: new Uint8Array(request.data),
        mimeType: request.mimeType,
        width: targetWidth,
        height: targetHeight,
      };
    },
    ocr: async (request) => {
      calls.ocr.push({
        ...request,
        data: new Uint8Array(request.data),
        ...(request.region ? { region: { ...request.region } } : {}),
      });
      if (options.ocrImpl) return await options.ocrImpl(request);
      return {
        text: "first\nsecond",
        lines: [
          { text: "first", box: { x: 5, y: 10, width: 80, height: 20 }, confidence: 0.9 },
          { text: "second", box: { x: 10, y: 40, width: 50, height: 8 }, confidence: 0.5 },
        ],
        width,
        height,
      };
    },
    icons: async (request) => {
      calls.icons.push({ ...request, data: new Uint8Array(request.data) });
      if (options.iconsImpl) return await options.iconsImpl(request);
      return {
        icons: [{ label: "✕", box: { x: 70, y: 5, width: 20, height: 20 } }],
        width,
        height,
      };
    },
  };
  return { port, calls };
}

function fakeImageProcessor(transform?: (data: Uint8Array, mediaType: string) => Uint8Array): {
  port: ImageProcessorPort;
  requests: ImagePrepareForModelRequest[];
} {
  const requests: ImagePrepareForModelRequest[] = [];
  const port: ImageProcessorPort = {
    resizeToFit: async (request) => ({
      data: request.data,
      mediaType: request.mediaType,
      resized: false,
    }),
    prepareForModel: async (request) => {
      requests.push(request);
      const data = transform ? transform(request.data, request.mediaType) : request.data;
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

test("TinyImage.fromBytes：字节副本、只读属性、冻结与三种输入形态", async () => {
  const sessionId = freshSession("sess_tiny_construct");
  const { port, calls } = fakeTinyImagePort();
  const instance = await SandboxInstance.create(undefined, undefined, undefined, undefined, {
    sessionId,
    tinyImagePort: port,
  });
  try {
    const outcome = await instance.eval(`
      const source = new Uint8Array([1, 2, 3]);
      const image = await TinyImage.fromBytes(source);
      source[0] = 9;
      const firstCopy = image.bytes;
      firstCopy[0] = 8;
      const freshCopy = image.bytes;
      try { image.width = 1; } catch (error) {}
      const widthAfterWrite = image.width;
      const fromBuffer = await TinyImage.fromBytes(Uint8Array.from([4, 5]).buffer);
      const view = new Uint8Array([6, 7, 8, 9]).subarray(1, 3);
      const fromView = await TinyImage.fromBytes(view);
      view[0] = 0;
      let noNew = "";
      try { TinyImage(new Uint8Array([1])); } catch (error) {
        noNew = error.name + ":" + error.code;
      }
      return JSON.stringify({
        isTinyImage: image instanceof TinyImage,
        frozen: Object.isFrozen(image),
        width: image.width,
        height: image.height,
        mimeType: image.mimeType,
        byteLength: image.byteLength,
        freshCopy: Array.from(freshCopy),
        copyIsNewArray: firstCopy !== image.bytes,
        widthAfterWrite,
        bufferBytes: Array.from(fromBuffer.bytes),
        viewBytes: Array.from(fromView.bytes),
        noNew,
      });
    `);
    assert.equal(outcome.result.kind, "completed");
    if (outcome.result.kind !== "completed") return;
    const payload = JSON.parse(outcome.result.returnText ?? "{}") as Record<string, unknown>;
    assert.equal(payload.isTinyImage, true);
    assert.equal(payload.frozen, true);
    assert.equal(payload.width, 100);
    assert.equal(payload.height, 50);
    assert.equal(payload.mimeType, "image/png");
    assert.equal(payload.byteLength, 3);
    assert.deepEqual(payload.freshCopy, [1, 2, 3]);
    assert.equal(payload.copyIsNewArray, true);
    assert.equal(payload.widthAfterWrite, 100);
    assert.deepEqual(payload.bufferBytes, [4, 5]);
    assert.deepEqual(payload.viewBytes, [7, 8]);
    assert.equal(payload.noNew, "TypeError:TINY_IMAGE_INVALID_ARGUMENT");
    assert.equal(calls.inspect.length, 3);
    assert.deepEqual([...calls.inspect[0]!], [1, 2, 3]);
    assert.deepEqual([...calls.inspect[1]!], [4, 5]);
    assert.deepEqual([...calls.inspect[2]!], [7, 8]);
  } finally {
    instance.dispose();
  }
});

test("TinyImage.fromBytes：空字节、超限、类型错误、格式与元数据异常", async () => {
  const sessionId = freshSession("sess_tiny_construct_errors");
  const { port, calls } = fakeTinyImagePort({
    inspectImpl: async (data) => {
      if (data[0] === 0x89) {
        throw new SandboxTinyImagePortError({
          code: "TINY_IMAGE_UNSUPPORTED_FORMAT",
          message: "only png jpeg webp",
          name: "UnsupportedFormatError",
        });
      }
      if (data[0] === 0x47) {
        return { mimeType: "image/png", width: 100, height: 50, byteLength: data.byteLength + 1 };
      }
      if (data[0] === 0x99) {
        return {
          mimeType: "image/gif" as never,
          width: 100,
          height: 50,
          byteLength: data.byteLength,
        };
      }
      if (data[0] === 0x88) {
        return { mimeType: "image/png", width: 9000, height: 50, byteLength: data.byteLength };
      }
      if (data[0] === 0x66) throw new Error("host exploded");
      return { mimeType: "image/png", width: 100, height: 50, byteLength: data.byteLength };
    },
  });
  const instance = await SandboxInstance.create(undefined, undefined, undefined, undefined, {
    sessionId,
    tinyImagePort: port,
  });
  try {
    const outcome = await instance.eval(`
      async function capture(fn) {
        try {
          await fn();
          return "resolved";
        } catch (error) {
          return error.name + "|" + error.code + "|" + error.message;
        }
      }
      const results = [];
      results.push(await capture(() => TinyImage.fromBytes(new Uint8Array(0))));
      results.push(await capture(() => TinyImage.fromBytes("not bytes")));
      results.push(await capture(() => TinyImage.fromBytes(new Uint8Array(${8 * 1024 * 1024 + 1}))));
      results.push(await capture(() => TinyImage.fromBytes(new Uint8Array([0x89]))));
      results.push(await capture(() => TinyImage.fromBytes(new Uint8Array([0x47]))));
      results.push(await capture(() => TinyImage.fromBytes(new Uint8Array([0x99]))));
      results.push(await capture(() => TinyImage.fromBytes(new Uint8Array([0x88]))));
      results.push(await capture(() => TinyImage.fromBytes(new Uint8Array([0x66]))));
      return results.join("\\n");
    `);
    assert.equal(outcome.result.kind, "completed");
    if (outcome.result.kind !== "completed") return;
    const lines = (outcome.result.returnText ?? "").split("\n");
    assert.equal(lines[0]?.startsWith("Error|TINY_IMAGE_INVALID_DATA|"), true);
    assert.equal(lines[1]?.startsWith("TypeError|TINY_IMAGE_INVALID_ARGUMENT|"), true);
    assert.equal(lines[2]?.startsWith("Error|TINY_IMAGE_TOO_LARGE|"), true);
    assert.equal(
      lines[3]?.startsWith("UnsupportedFormatError|TINY_IMAGE_UNSUPPORTED_FORMAT|"),
      true,
    );
    assert.equal(lines[4]?.startsWith("Error|TINY_IMAGE_PROCESSING_FAILED|"), true);
    assert.equal(lines[5]?.startsWith("Error|TINY_IMAGE_UNSUPPORTED_FORMAT|"), true);
    assert.equal(lines[6]?.startsWith("Error|TINY_IMAGE_TOO_LARGE|"), true);
    assert.equal(lines[7]?.startsWith("Error|TINY_IMAGE_PROCESSING_FAILED|"), true);
    // 空字节、类型错误、超限都不进入宿主 inspect。
    assert.equal(calls.inspect.length, 5);
    assert.deepEqual([...calls.inspect[0]!], [0x89]);
  } finally {
    instance.dispose();
  }
});

test("TinyImage 无宿主：所有构造请求显式报 TINY_IMAGE_NO_HOST", async () => {
  const sessionId = freshSession("sess_tiny_no_host");
  const instance = await SandboxInstance.create(undefined, undefined, undefined, undefined, {
    sessionId,
  });
  try {
    const outcome = await instance.eval(`
      try {
        await TinyImage.fromBytes(new Uint8Array([1, 2, 3]));
        return "resolved";
      } catch (error) {
        return error.code + "|" + error.message;
      }
    `);
    assert.equal(outcome.result.kind, "completed");
    if (outcome.result.kind !== "completed") return;
    assert.match(outcome.result.returnText ?? "", /^TINY_IMAGE_NO_HOST\|/);
  } finally {
    instance.dispose();
  }
});

test("crop / resize：参数校验、宿主入参、返回元数据与不可变原图", async () => {
  const sessionId = freshSession("sess_tiny_process");
  const { port, calls } = fakeTinyImagePort();
  const instance = await SandboxInstance.create(undefined, undefined, undefined, undefined, {
    sessionId,
    tinyImagePort: port,
  });
  try {
    const outcome = await instance.eval(`
      const image = await TinyImage.fromBytes(new Uint8Array([1, 2, 3, 4]));
      const cropped = await image.crop({ x: 10, y: 5, width: 20, height: 10 });
      const resizedWidth = await image.resize({ width: 40 });
      const resizedHeight = await image.resize({ height: 10 });
      const resizedScale = await image.resize({ scale: 0.25 });
      const tiny = await image.resize({ scale: 0.001 });
      const [parallelCrop, parallelResize] = await Promise.all([
        image.crop({ x: 1, y: 2, width: 3, height: 4 }),
        image.resize({ width: 10 }),
      ]);
      const errors = [];
      async function expectError(fn) {
        try {
          await fn();
          errors.push("resolved");
        } catch (error) {
          errors.push(error.name + ":" + error.code);
        }
      }
      await expectError(() => image.crop({ x: -1, y: 0, width: 1, height: 1 }));
      await expectError(() => image.crop({ x: 10.5, y: 0, width: 1, height: 1 }));
      await expectError(() => image.crop({ x: 0, y: 0, width: 0, height: 1 }));
      await expectError(() => image.crop({ x: 99, y: 0, width: 2, height: 1 }));
      await expectError(() => image.crop(null));
      await expectError(() => image.resize({}));
      await expectError(() => image.resize({ width: 10, height: 10 }));
      await expectError(() => image.resize({ width: 0 }));
      await expectError(() => image.resize({ width: 1.5 }));
      await expectError(() => image.resize({ scale: 0 }));
      await expectError(() => image.resize({ scale: -1 }));
      await expectError(() => image.resize({ scale: 1000 }));
      return JSON.stringify({
        original: [image.width, image.height, Array.from(image.bytes)],
        cropped: [cropped.width, cropped.height, cropped.mimeType, cropped.byteLength],
        resized: [
          [resizedWidth.width, resizedWidth.height],
          [resizedHeight.width, resizedHeight.height],
          [resizedScale.width, resizedScale.height],
          [tiny.width, tiny.height],
          [parallelCrop.width, parallelCrop.height],
          [parallelResize.width, parallelResize.height],
        ],
        errors,
      });
    `);
    assert.equal(outcome.result.kind, "completed");
    if (outcome.result.kind !== "completed") return;
    const payload = JSON.parse(outcome.result.returnText ?? "{}") as {
      original: [number, number, number[]];
      cropped: [number, number, string, number];
      resized: number[][];
      errors: string[];
    };
    assert.deepEqual(payload.original, [100, 50, [1, 2, 3, 4]]);
    assert.deepEqual(payload.cropped, [20, 10, "image/png", 4]);
    assert.deepEqual(payload.resized, [
      [40, 20],
      [20, 10],
      [25, 13],
      [1, 1],
      [3, 4],
      [10, 5],
    ]);
    assert.deepEqual(payload.errors, [
      "RangeError:TINY_IMAGE_INVALID_ARGUMENT",
      "RangeError:TINY_IMAGE_INVALID_ARGUMENT",
      "RangeError:TINY_IMAGE_INVALID_ARGUMENT",
      "RangeError:TINY_IMAGE_INVALID_ARGUMENT",
      "TypeError:TINY_IMAGE_INVALID_ARGUMENT",
      "TypeError:TINY_IMAGE_INVALID_ARGUMENT",
      "TypeError:TINY_IMAGE_INVALID_ARGUMENT",
      "RangeError:TINY_IMAGE_INVALID_ARGUMENT",
      "RangeError:TINY_IMAGE_INVALID_ARGUMENT",
      "RangeError:TINY_IMAGE_INVALID_ARGUMENT",
      "RangeError:TINY_IMAGE_INVALID_ARGUMENT",
      "Error:TINY_IMAGE_TOO_LARGE",
    ]);
    // 2 次合法裁剪 + 并行 1 次；非法参数不触达宿主。
    assert.equal(calls.crop.length, 2);
    assert.deepEqual(
      {
        x: calls.crop[0]!.x,
        y: calls.crop[0]!.y,
        width: calls.crop[0]!.width,
        height: calls.crop[0]!.height,
        mimeType: calls.crop[0]!.mimeType,
      },
      { x: 10, y: 5, width: 20, height: 10, mimeType: "image/png" },
    );
    assert.deepEqual([...calls.crop[0]!.data], [1, 2, 3, 4]);
    // 4 次顺序缩放 + 并行 1 次。
    assert.equal(calls.resize.length, 5);
    assert.equal(calls.resize[0]!.width, 40);
    assert.equal(calls.resize[0]!.height, undefined);
    assert.equal(calls.resize[0]!.scale, undefined);
    assert.equal(calls.resize[1]!.height, 10);
    assert.equal(calls.resize[2]!.scale, 0.25);
    assert.equal(calls.resize[3]!.scale, 0.001);
  } finally {
    instance.dispose();
  }
});

test("TinyImage 处理结果异常或端口报错：错误码明确且不返回半成品", async () => {
  const sessionId = freshSession("sess_tiny_process_errors");
  let mode = "wrongWidth";
  const { port } = fakeTinyImagePort({
    cropImpl: async (request) => {
      if (mode === "zeroBytes") {
        return {
          data: new Uint8Array(0),
          mimeType: request.mimeType,
          width: request.width,
          height: request.height,
        };
      }
      if (mode === "portError") {
        throw new SandboxTinyImagePortError({
          code: "TINY_IMAGE_INVALID_DATA",
          message: "corrupt crop input",
          name: "CorruptImageError",
        });
      }
      return {
        data: new Uint8Array([1]),
        mimeType: request.mimeType,
        width: request.width + 1,
        height: request.height,
      };
    },
    resizeImpl: async (request) => ({
      data: new Uint8Array([1]),
      mimeType: "image/webp",
      width: 100,
      height: 50,
    }),
  });
  const instance = await SandboxInstance.create(undefined, undefined, undefined, undefined, {
    sessionId,
    tinyImagePort: port,
  });
  try {
    const run = async () => {
      const outcome = await instance.eval(`
        const image = await TinyImage.fromBytes(new Uint8Array([1, 2]));
        async function capture(fn) {
          try {
            const value = await fn();
            return "resolved:" + value.byteLength;
          } catch (error) {
            return error.name + "|" + error.code + "|" + error.message;
          }
        }
        const crop = await capture(() => image.crop({ x: 0, y: 0, width: 2, height: 2 }));
        const resize = await capture(() => image.resize({ width: 2 }));
        return [crop, resize].join("\\n");
      `);
      assert.equal(outcome.result.kind, "completed");
      if (outcome.result.kind !== "completed") return "";
      return outcome.result.returnText ?? "";
    };
    let lines = (await run()).split("\n");
    assert.equal(lines[0]?.startsWith("Error|TINY_IMAGE_PROCESSING_FAILED|"), true);
    assert.equal(lines[1]?.startsWith("Error|TINY_IMAGE_PROCESSING_FAILED|"), true);

    mode = "zeroBytes";
    lines = (await run()).split("\n");
    assert.equal(lines[0]?.startsWith("Error|TINY_IMAGE_INVALID_DATA|"), true);

    mode = "portError";
    lines = (await run()).split("\n");
    assert.equal(lines[0]?.startsWith("CorruptImageError|TINY_IMAGE_INVALID_DATA|"), true);
  } finally {
    instance.dispose();
  }
});

test("TinyImage.ocr：区域/缩放入参、结果规范化与错误/异常结果校验", async () => {
  const sessionId = freshSession("sess_tiny_ocr");
  let mode = "valid";
  const { port, calls } = fakeTinyImagePort({
    ocrImpl: async (request) => {
      if (request.scale === 4) return { text: "", lines: [], width: 100, height: 50 };
      if (mode === "portError") {
        throw new SandboxTinyImagePortError({
          code: "TINY_IMAGE_OCR_FAILED",
          message: "model missing",
          name: "OcrEngineError",
        });
      }
      if (mode === "wrongDims") {
        return { text: "", lines: [], width: 99, height: 50 };
      }
      if (mode === "badBox") {
        return {
          text: "x",
          lines: [{ text: "x", box: { x: 99, y: 0, width: 2, height: 2 }, confidence: 0.5 }],
          width: 100,
          height: 50,
        };
      }
      if (mode === "badConfidence") {
        return {
          text: "x",
          lines: [{ text: "x", box: { x: 0, y: 0, width: 2, height: 2 }, confidence: 1.2 }],
          width: 100,
          height: 50,
        };
      }
      if (mode === "badText") {
        return {
          text: "wrong",
          lines: [{ text: "x", box: { x: 0, y: 0, width: 2, height: 2 }, confidence: 0.5 }],
          width: 100,
          height: 50,
        };
      }
      if (mode === "tooManyLines") {
        const lines = Array.from({ length: 2001 }, (_, index) => ({
          text: String(index),
          box: { x: 0, y: 0, width: 2, height: 2 },
          confidence: 0.5,
        }));
        return {
          text: lines.map((line) => line.text).join("\n"),
          lines,
          width: 100,
          height: 50,
        };
      }
      if (mode === "tooMuchText") {
        const text = "a".repeat(200_001);
        return {
          text,
          lines: [{ text, box: { x: 0, y: 0, width: 2, height: 2 }, confidence: 0.5 }],
          width: 100,
          height: 50,
        };
      }
      return {
        text: "第一行\nsecond",
        lines: [
          { text: "第一行", box: { x: 5, y: 10, width: 80, height: 20 }, confidence: 0.9 },
          { text: "second", box: { x: 10, y: 40, width: 50, height: 8 }, confidence: 0.5 },
        ],
        width: 100,
        height: 50,
      };
    },
  });
  const instance = await SandboxInstance.create(undefined, undefined, undefined, undefined, {
    sessionId,
    tinyImagePort: port,
  });
  try {
    const valid = await instance.eval(`
      const image = await TinyImage.fromBytes(new Uint8Array([1, 2]));
      const plain = await image.ocr();
      const scoped = await image.ocr({ region: { x: 1, y: 2, width: 30, height: 20 }, scale: 2 });
      const empty = await image.ocr({ scale: 4 });
      const errors = [];
      async function expectError(fn) {
        try {
          await fn();
          errors.push("resolved");
        } catch (error) {
          errors.push(error.name + ":" + error.code);
        }
      }
      await expectError(() => image.ocr({ region: { x: -1, y: 0, width: 1, height: 1 } }));
      await expectError(() => image.ocr({ region: { x: 90, y: 0, width: 20, height: 1 } }));
      await expectError(() => image.ocr({ region: { x: 0, y: 0, width: 0, height: 1 } }));
      await expectError(() => image.ocr({ scale: 0 }));
      await expectError(() => image.ocr({ scale: 4.5 }));
      await expectError(() => image.ocr(null));
      return JSON.stringify({
        plain,
        scopedKeys: Object.keys(scoped),
        scopedOriginal: [scoped.width, scoped.height],
        originalSize: [image.width, image.height],
        empty,
        errors,
      });
    `);
    assert.equal(valid.result.kind, "completed");
    if (valid.result.kind !== "completed") return;
    const payload = JSON.parse(valid.result.returnText ?? "{}") as {
      plain: SandboxTinyImageOcrResult;
      scopedKeys: string[];
      scopedOriginal: number[];
      originalSize: number[];
      empty: SandboxTinyImageOcrResult;
      errors: string[];
    };
    assert.equal(payload.plain.text, "第一行\nsecond");
    assert.deepEqual(payload.plain.lines[0], {
      text: "第一行",
      box: { x: 5, y: 10, width: 80, height: 20 },
      confidence: 0.9,
    });
    assert.deepEqual(payload.scopedKeys, ["text", "lines", "width", "height"]);
    assert.deepEqual(payload.scopedOriginal, [100, 50]);
    assert.deepEqual(payload.originalSize, [100, 50]);
    assert.deepEqual(payload.empty, { text: "", lines: [], width: 100, height: 50 });
    assert.deepEqual(payload.errors, [
      "RangeError:TINY_IMAGE_INVALID_ARGUMENT",
      "RangeError:TINY_IMAGE_INVALID_ARGUMENT",
      "RangeError:TINY_IMAGE_INVALID_ARGUMENT",
      "RangeError:TINY_IMAGE_INVALID_ARGUMENT",
      "RangeError:TINY_IMAGE_INVALID_ARGUMENT",
      "TypeError:TINY_IMAGE_INVALID_ARGUMENT",
    ]);
    assert.equal(calls.ocr.length, 3);
    assert.equal(calls.ocr[0]!.region, undefined);
    assert.equal(calls.ocr[0]!.scale, undefined);
    assert.deepEqual(calls.ocr[1]!.region, { x: 1, y: 2, width: 30, height: 20 });
    assert.equal(calls.ocr[1]!.scale, 2);
    assert.equal(calls.ocr[2]!.scale, 4);

    async function checkMode(nextMode: string, expectedPrefix: string): Promise<void> {
      mode = nextMode;
      const outcome = await instance.eval(`
        const image = await TinyImage.fromBytes(new Uint8Array([1, 2]));
        try {
          await image.ocr();
          return "resolved";
        } catch (error) {
          return error.name + "|" + error.code + "|" + error.message;
        }
      `);
      assert.equal(outcome.result.kind, "completed");
      if (outcome.result.kind !== "completed") return;
      assert.equal((outcome.result.returnText ?? "").startsWith(expectedPrefix), true);
    }
    await checkMode("wrongDims", "Error|TINY_IMAGE_OCR_FAILED|");
    await checkMode("badBox", "Error|TINY_IMAGE_OCR_FAILED|");
    await checkMode("badConfidence", "Error|TINY_IMAGE_OCR_FAILED|");
    await checkMode("badText", "Error|TINY_IMAGE_OCR_FAILED|");
    await checkMode("tooManyLines", "Error|TINY_IMAGE_TOO_LARGE|");
    await checkMode("tooMuchText", "Error|TINY_IMAGE_TOO_LARGE|");
    await checkMode("portError", "OcrEngineError|TINY_IMAGE_OCR_FAILED|");
  } finally {
    instance.dispose();
  }
});

test("TinyImage.icons：图形结果规范化与异常结果校验，OCR 不受影响", async () => {
  const sessionId = freshSession("sess_tiny_icons");
  let mode = "valid";
  const { port, calls } = fakeTinyImagePort({
    iconsImpl: async () => {
      if (mode === "portError") {
        throw new SandboxTinyImagePortError({
          code: "TINY_IMAGE_PROCESSING_FAILED",
          message: "detector crashed",
          name: "IconError",
        });
      }
      if (mode === "wrongDims") {
        return { icons: [], width: 99, height: 50 };
      }
      if (mode === "badLabel") {
        return {
          icons: [{ label: "", box: { x: 0, y: 0, width: 2, height: 2 } }],
          width: 100,
          height: 50,
        };
      }
      if (mode === "badBox") {
        return {
          icons: [{ label: "✕", box: { x: 99, y: 0, width: 2, height: 2 } }],
          width: 100,
          height: 50,
        };
      }
      if (mode === "tooManyIcons") {
        return {
          icons: Array.from({ length: 201 }, () => ({
            label: "✕",
            box: { x: 0, y: 0, width: 2, height: 2 },
          })),
          width: 100,
          height: 50,
        };
      }
      return {
        icons: [
          { label: "✕", box: { x: 70, y: 5, width: 20, height: 20 } },
          { label: "✕", box: { x: 4, y: 30, width: 12, height: 12 } },
        ],
        width: 100,
        height: 50,
      };
    },
  });
  const instance = await SandboxInstance.create(undefined, undefined, undefined, undefined, {
    sessionId,
    tinyImagePort: port,
  });
  try {
    const valid = await instance.eval(`
      const image = await TinyImage.fromBytes(new Uint8Array([1, 2]));
      const result = await image.icons();
      const ocr = await image.ocr();
      return JSON.stringify({ result, ocrKeys: Object.keys(ocr) });
    `);
    assert.equal(valid.result.kind, "completed");
    if (valid.result.kind !== "completed") return;
    const payload = JSON.parse(valid.result.returnText ?? "{}") as {
      result: SandboxTinyImageIconsResult;
      ocrKeys: string[];
    };
    assert.deepEqual(payload.result, {
      icons: [
        { label: "✕", box: { x: 70, y: 5, width: 20, height: 20 } },
        { label: "✕", box: { x: 4, y: 30, width: 12, height: 12 } },
      ],
      width: 100,
      height: 50,
    });
    assert.deepEqual(payload.ocrKeys, ["text", "lines", "width", "height"]);
    assert.equal(calls.icons.length, 1);
    assert.deepEqual(Array.from(calls.icons[0]!.data), [1, 2]);
    assert.equal(calls.icons[0]!.mimeType, "image/png");

    async function checkMode(nextMode: string, expectedPrefix: string): Promise<void> {
      mode = nextMode;
      const outcome = await instance.eval(`
        const image = await TinyImage.fromBytes(new Uint8Array([1, 2]));
        try {
          await image.icons();
          return "resolved";
        } catch (error) {
          return error.name + "|" + error.code + "|" + error.message;
        }
      `);
      assert.equal(outcome.result.kind, "completed");
      if (outcome.result.kind !== "completed") return;
      assert.equal((outcome.result.returnText ?? "").startsWith(expectedPrefix), true);
    }
    await checkMode("wrongDims", "Error|TINY_IMAGE_PROCESSING_FAILED|");
    await checkMode("badLabel", "Error|TINY_IMAGE_PROCESSING_FAILED|");
    await checkMode("badBox", "Error|TINY_IMAGE_PROCESSING_FAILED|");
    await checkMode("tooManyIcons", "Error|TINY_IMAGE_TOO_LARGE|");
    await checkMode("portError", "IconError|TINY_IMAGE_PROCESSING_FAILED|");
  } finally {
    instance.dispose();
  }
});

test("不显式 emitImage：TinyImage 构造/裁剪/缩放/OCR 不交付图片，也不请求模型规范化", async () => {
  const sessionId = freshSession("sess_tiny_no_emit");
  const { port } = fakeTinyImagePort();
  const processor = fakeImageProcessor();
  const instance = await SandboxInstance.create(undefined, undefined, undefined, undefined, {
    sessionId,
    tinyImagePort: port,
    imageProcessorPort: processor.port,
  });
  try {
    const outcome = await instance.eval(`
      const image = await TinyImage.fromBytes(new Uint8Array([1, 2, 3]));
      const cropped = await image.crop({ x: 0, y: 0, width: 10, height: 10 });
      const resized = await image.resize({ width: 50 });
      const ocr = await image.ocr();
      return JSON.stringify({
        text: ocr.text,
        cropSize: [cropped.width, cropped.height],
        resizedSize: [resized.width, resized.height],
        bytes: Array.from(resized.bytes),
        isImage: resized instanceof TinyImage,
      });
    `);
    assert.equal(outcome.result.kind, "completed");
    if (outcome.result.kind !== "completed") return;
    assert.deepEqual(JSON.parse(outcome.result.returnText ?? "{}"), {
      text: "first\nsecond",
      cropSize: [10, 10],
      resizedSize: [50, 25],
      bytes: [1, 2, 3],
      isImage: true,
    });
    assert.equal(outcome.result.images, undefined);
    assert.equal(outcome.result.imagesDropped, undefined);
    assert.equal(processor.requests.length, 0);

    const returned = await instance.eval(`
      const image = await TinyImage.fromBytes(new Uint8Array([1, 2, 3]));
      return image;
    `);
    assert.equal(returned.result.kind, "completed");
    assert.equal(returned.result.images, undefined);
    assert.equal(returned.result.imagesDropped, undefined);
    assert.equal(processor.requests.length, 0);
  } finally {
    instance.dispose();
  }
});

test("emitImage 直接接受 TinyImage：沿用格式与字节，原实例保持不变", async () => {
  const sessionId = freshSession("sess_tiny_emit");
  const { port, calls } = fakeTinyImagePort();
  const processor = fakeImageProcessor((data) => new Uint8Array([...data, 9]));
  const instance = await SandboxInstance.create(undefined, undefined, undefined, undefined, {
    sessionId,
    tinyImagePort: port,
    imageProcessorPort: processor.port,
  });
  try {
    const outcome = await instance.eval(`
      const png = await TinyImage.fromBytes(new Uint8Array([1, 2, 3]));
      const webp = await TinyImage.fromBytes(new Uint8Array([0x77, 4]));
      emitImage(png);
      emitImage(webp);
      return JSON.stringify({ png: [png.mimeType, png.byteLength], webp: [webp.mimeType, webp.byteLength] });
    `);
    assert.equal(outcome.result.kind, "completed");
    if (outcome.result.kind !== "completed") return;
    assert.deepEqual(JSON.parse(outcome.result.returnText ?? "{}"), {
      png: ["image/png", 3],
      webp: ["image/webp", 2],
    });
    assert.deepEqual(outcome.result.images, [
      { base64: b64([1, 2, 3, 9]), mimeType: "image/png" },
      { base64: b64([0x77, 4, 9]), mimeType: "image/webp" },
    ]);
    assert.equal(processor.requests.length, 2);
    assert.deepEqual([...processor.requests[0]!.data], [1, 2, 3]);
    assert.equal(processor.requests[0]!.mediaType, "image/png");
    assert.deepEqual([...processor.requests[1]!.data], [0x77, 4]);
    assert.equal(processor.requests[1]!.mediaType, "image/webp");
    assert.deepEqual([...calls.inspect[0]!], [1, 2, 3]);
  } finally {
    instance.dispose();
  }
});
