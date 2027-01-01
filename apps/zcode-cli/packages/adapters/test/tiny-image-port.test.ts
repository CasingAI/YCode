import assert from "node:assert/strict";
import test, { after } from "node:test";
import { SandboxTinyImagePortError } from "@zcode/contracts";
import { createTinyImageProcessorAdapter } from "../src/image/index.js";
import { resetTinyImageWorkerClientForTests } from "../src/image/tiny-image-worker-client.js";
import { parseTinyImageHeader } from "../src/image/tiny-image-metadata.js";
import {
  createBlankPngFixture,
  createIconsPngFixture,
  createJpegFixture,
  createPngFixture,
  createTextPngFixture,
  createWebpFixture,
  decodeWebpFixture,
  decodeWithJimp,
} from "./tiny-image-fixtures.js";

after(async () => {
  await resetTinyImageWorkerClientForTests();
});

async function expectPortError(
  promise: Promise<unknown>,
  code: string,
  name?: string,
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof SandboxTinyImagePortError);
    assert.equal(error.code, code);
    if (name) assert.equal(error.name, name);
    return true;
  });
}

function syntheticPng(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

function preAbortedSignal(): AbortSignal {
  const controller = new AbortController();
  controller.abort();
  return controller.signal;
}

test("端口入参校验：inspect / crop / resize / ocr 在触达工作线程前拒绝非法输入", async () => {
  const port = createTinyImageProcessorAdapter();
  const png = syntheticPng(100, 50);

  await expectPortError(port.inspect({ data: new Uint8Array(0) }), "TINY_IMAGE_INVALID_DATA");
  await expectPortError(
    port.inspect({ data: Buffer.from("GIF89a0000000000") }),
    "TINY_IMAGE_UNSUPPORTED_FORMAT",
  );
  await expectPortError(
    port.inspect({ data: png }, { signal: preAbortedSignal() }),
    "TINY_IMAGE_PROCESSING_FAILED",
    "AbortError",
  );
  await expectPortError(
    port.inspect({ data: "not bytes" as unknown as Uint8Array }),
    "TINY_IMAGE_INVALID_ARGUMENT",
  );

  await expectPortError(
    port.crop({ data: png, mimeType: "image/gif" as never, x: 0, y: 0, width: 1, height: 1 }),
    "TINY_IMAGE_INVALID_ARGUMENT",
  );
  await expectPortError(
    port.crop({ data: png, mimeType: "image/jpeg", x: 0, y: 0, width: 1, height: 1 }),
    "TINY_IMAGE_INVALID_ARGUMENT",
  );
  await expectPortError(
    port.crop({
      data: "x" as unknown as Uint8Array,
      mimeType: "image/png",
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    }),
    "TINY_IMAGE_INVALID_ARGUMENT",
  );
  for (const rect of [
    { x: -1, y: 0, width: 1, height: 1 },
    { x: 0, y: -1, width: 1, height: 1 },
    { x: 1.5, y: 0, width: 1, height: 1 },
    { x: 0, y: 1.5, width: 1, height: 1 },
    { x: 0, y: 0, width: 0, height: 1 },
    { x: 0, y: 0, width: 1, height: 0 },
    { x: 0, y: 0, width: 1.5, height: 1 },
    { x: 0, y: 0, width: 1, height: 1.5 },
    { x: 100, y: 0, width: 1, height: 1 },
    { x: 0, y: 50, width: 1, height: 1 },
    { x: 99, y: 0, width: 2, height: 1 },
  ]) {
    await expectPortError(
      port.crop({ data: png, mimeType: "image/png", ...rect }),
      "TINY_IMAGE_INVALID_ARGUMENT",
    );
  }
  await expectPortError(
    port.crop(
      { data: png, mimeType: "image/png", x: 0, y: 0, width: 1, height: 1 },
      { signal: preAbortedSignal() },
    ),
    "TINY_IMAGE_PROCESSING_FAILED",
    "AbortError",
  );

  await expectPortError(
    port.resize({ data: png, mimeType: "image/png" }),
    "TINY_IMAGE_INVALID_ARGUMENT",
  );
  await expectPortError(
    port.resize({ data: png, mimeType: "image/png", width: 10, height: 10 }),
    "TINY_IMAGE_INVALID_ARGUMENT",
  );
  await expectPortError(
    port.resize({ data: png, mimeType: "image/png", width: 10, scale: 1 }),
    "TINY_IMAGE_INVALID_ARGUMENT",
  );
  await expectPortError(
    port.resize({ data: png, mimeType: "image/png", width: 1.5 }),
    "TINY_IMAGE_INVALID_ARGUMENT",
  );
  await expectPortError(
    port.resize({ data: png, mimeType: "image/png", width: 0 }),
    "TINY_IMAGE_INVALID_ARGUMENT",
  );
  await expectPortError(
    port.resize({ data: png, mimeType: "image/png", height: 0 }),
    "TINY_IMAGE_INVALID_ARGUMENT",
  );
  await expectPortError(
    port.resize({ data: png, mimeType: "image/png", scale: 0 }),
    "TINY_IMAGE_INVALID_ARGUMENT",
  );
  await expectPortError(
    port.resize({ data: png, mimeType: "image/png", scale: Number.NaN }),
    "TINY_IMAGE_INVALID_ARGUMENT",
  );
  await expectPortError(
    port.resize({ data: png, mimeType: "image/png", scale: Number.POSITIVE_INFINITY }),
    "TINY_IMAGE_INVALID_ARGUMENT",
  );
  await expectPortError(
    port.resize({ data: png, mimeType: "image/png", width: 9000 }),
    "TINY_IMAGE_TOO_LARGE",
  );
  await expectPortError(
    port.resize({ data: png, mimeType: "image/png", scale: 1000 }),
    "TINY_IMAGE_TOO_LARGE",
  );
  await expectPortError(
    port.resize({ data: png, mimeType: "image/jpeg", width: 10 }),
    "TINY_IMAGE_INVALID_ARGUMENT",
  );
  await expectPortError(
    port.resize({ data: png, mimeType: "image/png", width: 10 }, { signal: preAbortedSignal() }),
    "TINY_IMAGE_PROCESSING_FAILED",
    "AbortError",
  );

  for (const request of [
    { data: png, mimeType: "image/png" as const, region: { x: -1, y: 0, width: 1, height: 1 } },
    { data: png, mimeType: "image/png" as const, region: { x: 0, y: -1, width: 1, height: 1 } },
    { data: png, mimeType: "image/png" as const, region: { x: 0, y: 0, width: 0, height: 1 } },
    { data: png, mimeType: "image/png" as const, region: { x: 0, y: 0, width: 1, height: 1.5 } },
    { data: png, mimeType: "image/png" as const, region: { x: 100, y: 0, width: 1, height: 1 } },
    { data: png, mimeType: "image/png" as const, region: { x: 0, y: 0, width: 101, height: 1 } },
    { data: png, mimeType: "image/png" as const, scale: 0 },
    { data: png, mimeType: "image/png" as const, scale: -1 },
    { data: png, mimeType: "image/png" as const, scale: 4.5 },
    { data: png, mimeType: "image/png" as const, scale: Number.NaN },
    { data: png, mimeType: "image/jpeg" as const },
  ]) {
    await expectPortError(port.ocr(request), "TINY_IMAGE_INVALID_ARGUMENT");
  }
  await expectPortError(
    port.ocr({ data: syntheticPng(4000, 4000), mimeType: "image/png", scale: 4 }, {}),
    "TINY_IMAGE_TOO_LARGE",
  );
  await expectPortError(
    port.ocr({ data: png, mimeType: "image/png" }, { signal: preAbortedSignal() }),
    "TINY_IMAGE_PROCESSING_FAILED",
    "AbortError",
  );
  await expectPortError(
    port.icons({ data: png, mimeType: "image/gif" as never }),
    "TINY_IMAGE_INVALID_ARGUMENT",
  );
  await expectPortError(
    port.icons({ data: png, mimeType: "image/jpeg" }),
    "TINY_IMAGE_INVALID_ARGUMENT",
  );
  await expectPortError(
    port.icons({ data: "x" as unknown as Uint8Array, mimeType: "image/png" }),
    "TINY_IMAGE_INVALID_ARGUMENT",
  );
  await expectPortError(
    port.icons({ data: png, mimeType: "image/png" }, { signal: preAbortedSignal() }),
    "TINY_IMAGE_PROCESSING_FAILED",
    "AbortError",
  );
});

test("真实工作线程：图形识别只返回 X 形图标，带标签与原图坐标", async () => {
  const port = createTinyImageProcessorAdapter();
  const fixture = await createIconsPngFixture();
  const original = new Uint8Array(fixture.bytes);
  const result = await port.icons({ data: fixture.bytes, mimeType: "image/png" });
  assert.equal(result.width, fixture.width);
  assert.equal(result.height, fixture.height);
  assert.equal(result.icons.length, fixture.expected.length);
  result.icons.forEach((icon, index) => {
    const expected = fixture.expected[index]!;
    assert.equal(icon.label, "✕");
    assert.equal(
      Math.abs(icon.box.x - expected.x) <= 3,
      true,
      `x mismatch: ${JSON.stringify(icon)}`,
    );
    assert.equal(
      Math.abs(icon.box.y - expected.y) <= 3,
      true,
      `y mismatch: ${JSON.stringify(icon)}`,
    );
    assert.equal(
      Math.abs(icon.box.width - expected.width) <= 4,
      true,
      `width mismatch: ${JSON.stringify(icon)}`,
    );
    assert.equal(
      Math.abs(icon.box.height - expected.height) <= 4,
      true,
      `height mismatch: ${JSON.stringify(icon)}`,
    );
  });
  assert.deepEqual(Array.from(fixture.bytes), Array.from(original));
  const blank = await port.icons({
    data: await createBlankPngFixture(200, 100),
    mimeType: "image/png",
  });
  assert.deepEqual(blank, { icons: [], width: 200, height: 100 });
  await expectPortError(
    port.icons({ data: syntheticPng(10, 6), mimeType: "image/png" }),
    "TINY_IMAGE_INVALID_DATA",
  );
});

test("真实工作线程：PNG 裁剪/缩放保留格式，像素与尺寸正确，原字节不变", async () => {
  const port = createTinyImageProcessorAdapter();
  const png = await createPngFixture(10, 6);
  const original = new Uint8Array(png);

  const cropped = await port.crop({
    data: png,
    mimeType: "image/png",
    x: 0,
    y: 0,
    width: 5,
    height: 6,
  });
  assert.equal(cropped.mimeType, "image/png");
  assert.equal(cropped.width, 5);
  assert.equal(cropped.height, 6);
  assert.deepEqual(parseTinyImageHeader(cropped.data), {
    mimeType: "image/png",
    width: 5,
    height: 6,
    byteLength: cropped.data.byteLength,
  });
  const croppedDecoded = await decodeWithJimp(cropped.data);
  assert.equal(croppedDecoded.width, 5);
  assert.equal(croppedDecoded.height, 6);
  // 左半全部是红色（RGBA 255,0,0,255）。
  assert.deepEqual(Array.from(croppedDecoded.rgba.slice(0, 4)), [255, 0, 0, 255]);
  assert.equal(croppedDecoded.rgba.length, 5 * 6 * 4);

  const rightHalf = await port.crop({
    data: png,
    mimeType: "image/png",
    x: 5,
    y: 0,
    width: 5,
    height: 6,
  });
  const rightDecoded = await decodeWithJimp(rightHalf.data);
  assert.deepEqual(Array.from(rightDecoded.rgba.slice(0, 4)), [0, 0, 255, 255]);

  const byWidth = await port.resize({ data: png, mimeType: "image/png", width: 4 });
  assert.equal(byWidth.mimeType, "image/png");
  assert.equal(byWidth.width, 4);
  assert.equal(byWidth.height, 2);
  assert.equal(parseTinyImageHeader(byWidth.data).width, 4);
  assert.equal(parseTinyImageHeader(byWidth.data).height, 2);

  const byHeight = await port.resize({ data: png, mimeType: "image/png", height: 3 });
  assert.deepEqual([byHeight.width, byHeight.height], [5, 3]);
  const byScale = await port.resize({ data: png, mimeType: "image/png", scale: 0.5 });
  assert.deepEqual([byScale.width, byScale.height], [5, 3]);
  assert.deepEqual(
    [byScale.mimeType, parseTinyImageHeader(byScale.data).mimeType],
    ["image/png", "image/png"],
  );
  assert.deepEqual(Array.from(png), Array.from(original));
});

test("真实工作线程：JPEG 与 WebP 的裁剪、缩放输出可解码且格式不变", async () => {
  const port = createTinyImageProcessorAdapter();
  const jpeg = await createJpegFixture(20, 12);
  const jpegCropped = await port.crop({
    data: jpeg,
    mimeType: "image/jpeg",
    x: 2,
    y: 2,
    width: 10,
    height: 8,
  });
  assert.equal(jpegCropped.mimeType, "image/jpeg");
  assert.deepEqual([jpegCropped.width, jpegCropped.height], [10, 8]);
  assert.equal(parseTinyImageHeader(jpegCropped.data).mimeType, "image/jpeg");
  const jpegDecoded = await decodeWithJimp(jpegCropped.data);
  assert.deepEqual([jpegDecoded.width, jpegDecoded.height], [10, 8]);
  const jpegResized = await port.resize({ data: jpeg, mimeType: "image/jpeg", width: 10 });
  assert.deepEqual([jpegResized.width, jpegResized.height], [10, 6]);
  assert.equal(parseTinyImageHeader(jpegResized.data).mimeType, "image/jpeg");
  const jpegResizedDecoded = await decodeWithJimp(jpegResized.data);
  assert.deepEqual([jpegResizedDecoded.width, jpegResizedDecoded.height], [10, 6]);

  const webp = await createWebpFixture(16, 12);
  const webpCropped = await port.crop({
    data: webp,
    mimeType: "image/webp",
    x: 4,
    y: 2,
    width: 8,
    height: 6,
  });
  assert.equal(webpCropped.mimeType, "image/webp");
  assert.deepEqual([webpCropped.width, webpCropped.height], [8, 6]);
  assert.equal(parseTinyImageHeader(webpCropped.data).mimeType, "image/webp");
  const webpDecoded = await decodeWebpFixture(webpCropped.data);
  assert.deepEqual([webpDecoded.width, webpDecoded.height], [8, 6]);
  assert.equal(webpDecoded.data.length, 8 * 6 * 4);

  const webpResized = await port.resize({ data: webp, mimeType: "image/webp", height: 6 });
  assert.deepEqual([webpResized.width, webpResized.height], [8, 6]);
  const webpResizedDecoded = await decodeWebpFixture(webpResized.data);
  assert.deepEqual([webpResizedDecoded.width, webpResizedDecoded.height], [8, 6]);
});

test("真实工作线程：损坏图片报 INVALID_DATA 后工作线程仍能继续处理", async () => {
  const port = createTinyImageProcessorAdapter();
  const brokenPng = syntheticPng(10, 6);
  await expectPortError(
    port.crop({ data: brokenPng, mimeType: "image/png", x: 0, y: 0, width: 2, height: 2 }),
    "TINY_IMAGE_INVALID_DATA",
  );
  const png = await createPngFixture(10, 6);
  const resized = await port.resize({ data: png, mimeType: "image/png", width: 5 });
  assert.deepEqual([resized.width, resized.height], [5, 3]);
});

test("真实工作线程：离线 OCR 返回文本与坐标，区域/缩放映射回原图", async () => {
  const port = createTinyImageProcessorAdapter();
  const fixture = await createTextPngFixture("HELLO 123");

  const plain = await port.ocr({ data: fixture.bytes, mimeType: "image/png" });
  assert.equal(plain.width, fixture.width);
  assert.equal(plain.height, fixture.height);
  assert.equal(plain.text.replace(/\s+/g, " ").includes("HELLO"), true);
  assert.equal(plain.text.replace(/\s+/g, " ").includes("123"), true);
  assert.equal(plain.lines.length >= 1, true);
  const first = plain.lines[0]!;
  assert.equal(first.text.length > 0, true);
  assert.equal(first.box.x >= 20 && first.box.x <= 120, true);
  assert.equal(first.box.y >= 20 && first.box.y <= 120, true);
  assert.equal(first.box.x + first.box.width <= fixture.width, true);
  assert.equal(first.box.y + first.box.height <= fixture.height, true);
  assert.equal(first.confidence >= 0 && first.confidence <= 1, true);

  const scoped = await port.ocr({
    data: fixture.bytes,
    mimeType: "image/png",
    region: fixture.textBox,
    scale: 2,
  });
  assert.equal(scoped.width, fixture.width);
  assert.equal(scoped.height, fixture.height);
  assert.equal(scoped.text.replace(/\s+/g, " ").includes("HELLO"), true);
  const scopedLine = scoped.lines[0]!;
  // 坐标必须叠加区域偏移，而不是从 0,0 开始。
  assert.equal(scopedLine.box.x >= fixture.textBox.x, true);
  assert.equal(scopedLine.box.y >= fixture.textBox.y, true);
  assert.equal(
    scopedLine.box.x + scopedLine.box.width <= fixture.textBox.x + fixture.textBox.width,
    true,
  );
  assert.equal(
    scopedLine.box.y + scopedLine.box.height <= fixture.textBox.y + fixture.textBox.height,
    true,
  );
  assert.equal(scopedLine.box.x > fixture.textBox.x + 5, true);
  assert.equal(scopedLine.box.y > fixture.textBox.y + 5, true);

  const blank = await port.ocr({
    data: await createBlankPngFixture(200, 100),
    mimeType: "image/png",
  });
  assert.deepEqual(blank, { text: "", lines: [], width: 200, height: 100 });
});

test("真实工作线程：排队任务可单独取消，不影响正在执行的任务", async () => {
  const port = createTinyImageProcessorAdapter();
  const text = await createTextPngFixture("CANCEL 456");
  const png = await createPngFixture(10, 6);
  const controller = new AbortController();
  const first = port.ocr({ data: text.bytes, mimeType: "image/png" });
  const cancelled = port.crop(
    { data: png, mimeType: "image/png", x: 0, y: 0, width: 5, height: 6 },
    { signal: controller.signal },
  );
  controller.abort();
  await expectPortError(cancelled, "TINY_IMAGE_PROCESSING_FAILED", "AbortError");
  const firstResult = await first;
  assert.equal(firstResult.text.replace(/\s+/g, " ").includes("CANCEL"), true);
  const afterCancel = await port.crop({
    data: png,
    mimeType: "image/png",
    x: 0,
    y: 0,
    width: 5,
    height: 6,
  });
  assert.deepEqual([afterCancel.width, afterCancel.height], [5, 6]);
});

test("真实工作线程：离线 OCR 按档位切换 Tiny 与 Small，切换后下一次识别生效", async () => {
  let tier: "tiny" | "small" = "tiny";
  const port = createTinyImageProcessorAdapter({ getOcrModelTier: () => tier });
  const fixture = await createTextPngFixture("SWITCH 789");

  const tiny = await port.ocr({ data: fixture.bytes, mimeType: "image/png" });
  assert.equal(tiny.text.replace(/\s+/g, " ").includes("SWITCH"), true);
  assert.equal(tiny.text.replace(/\s+/g, " ").includes("789"), true);
  assert.equal(tiny.lines.length >= 1, true);

  tier = "small";
  const small = await port.ocr({ data: fixture.bytes, mimeType: "image/png" });
  assert.equal(small.text.replace(/\s+/g, " ").includes("SWITCH"), true);
  assert.equal(small.text.replace(/\s+/g, " ").includes("789"), true);
  assert.equal(small.lines.length >= 1, true);
  assert.equal(small.width, fixture.width);
  assert.equal(small.height, fixture.height);

  tier = "tiny";
  const backToTiny = await port.ocr({ data: fixture.bytes, mimeType: "image/png" });
  assert.equal(backToTiny.text.replace(/\s+/g, " ").includes("SWITCH"), true);
  assert.equal(backToTiny.lines.length >= 1, true);
});
