import assert from "node:assert/strict";
import test from "node:test";
import { SandboxTinyImagePortError } from "@zcode/contracts";
import { TINY_IMAGE_MAX_BYTES, parseTinyImageHeader } from "../src/image/tiny-image-metadata.js";
import {
  resolveTinyImageWorkerUrl,
  TINY_IMAGE_WORKER_BUNDLE_NAME,
  TINY_IMAGE_WORKER_SOURCE_NAME,
} from "../src/image/tiny-image-worker-url.js";
import { createJpegFixture, createPngFixture, createWebpFixture } from "./tiny-image-fixtures.js";

function pngHeader(width: number, height: number, extraBytes = 0): Uint8Array {
  const bytes = new Uint8Array(33 + extraBytes);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

function jpegHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(17);
  bytes.set([0xff, 0xd8], 0);
  // APP0 段，然后 SOF0（长度覆盖到宽度字段，足够解析尺寸）。
  bytes.set([0xff, 0xe0, 0x00, 0x04, 0x00, 0x00], 2);
  bytes.set([0xff, 0xc0, 0x00, 0x07, 0x08], 8);
  const view = new DataView(bytes.buffer);
  view.setUint16(13, height);
  view.setUint16(15, width);
  return bytes;
}

function webpContainer(chunk: string, payload: Uint8Array): Uint8Array {
  const padded = payload.byteLength + (payload.byteLength % 2);
  const bytes = new Uint8Array(20 + padded);
  bytes.set(Buffer.from("RIFF"), 0);
  new DataView(bytes.buffer).setUint32(4, 12 + padded, true);
  bytes.set(Buffer.from("WEBP"), 8);
  bytes.set(Buffer.from(chunk), 12);
  new DataView(bytes.buffer).setUint32(16, payload.byteLength, true);
  bytes.set(payload, 20);
  return bytes;
}

function webpVp8x(width: number, height: number): Uint8Array {
  const payload = new Uint8Array(10);
  const w = width - 1;
  const h = height - 1;
  payload[4] = w & 0xff;
  payload[5] = (w >> 8) & 0xff;
  payload[6] = (w >> 16) & 0xff;
  payload[7] = h & 0xff;
  payload[8] = (h >> 8) & 0xff;
  payload[9] = (h >> 16) & 0xff;
  return webpContainer("VP8X", payload);
}

function webpVp8(width: number, height: number): Uint8Array {
  const payload = new Uint8Array(10);
  payload.set([0x00, 0x00, 0x00, 0x9d, 0x01, 0x2a], 0);
  new DataView(payload.buffer).setUint16(6, width, true);
  new DataView(payload.buffer).setUint16(8, height, true);
  return webpContainer("VP8 ", payload);
}

function webpVp8l(width: number, height: number): Uint8Array {
  const payload = new Uint8Array(6);
  payload[0] = 0x2f;
  new DataView(payload.buffer).setUint32(1, ((width - 1) | ((height - 1) << 14)) >>> 0, true);
  return webpContainer("VP8L", payload);
}

function expectCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof SandboxTinyImagePortError);
    assert.equal(error.code, code);
    return true;
  });
}

test("元数据解析：真实 PNG / JPEG / WebP 的格式与尺寸", async () => {
  const png = await createPngFixture(13, 7);
  assert.deepEqual(parseTinyImageHeader(png), {
    mimeType: "image/png",
    width: 13,
    height: 7,
    byteLength: png.byteLength,
  });
  const jpeg = await createJpegFixture(11, 5);
  assert.deepEqual(parseTinyImageHeader(jpeg), {
    mimeType: "image/jpeg",
    width: 11,
    height: 5,
    byteLength: jpeg.byteLength,
  });
  const webp = await createWebpFixture(9, 4);
  assert.deepEqual(parseTinyImageHeader(webp), {
    mimeType: "image/webp",
    width: 9,
    height: 4,
    byteLength: webp.byteLength,
  });
});

test("元数据解析：PNG 特殊块、JPEG 多段与 WebP 三种头布局", () => {
  assert.deepEqual(parseTinyImageHeader(pngHeader(64, 32, 100)), {
    mimeType: "image/png",
    width: 64,
    height: 32,
    byteLength: 133,
  });
  assert.deepEqual(parseTinyImageHeader(jpegHeader(320, 240)), {
    mimeType: "image/jpeg",
    width: 320,
    height: 240,
    byteLength: 17,
  });
  assert.deepEqual(parseTinyImageHeader(webpVp8x(513, 258)), {
    mimeType: "image/webp",
    width: 513,
    height: 258,
    byteLength: 30,
  });
  assert.deepEqual(parseTinyImageHeader(webpVp8(101, 202)), {
    mimeType: "image/webp",
    width: 101,
    height: 202,
    byteLength: 30,
  });
  assert.deepEqual(parseTinyImageHeader(webpVp8l(33, 17)), {
    mimeType: "image/webp",
    width: 33,
    height: 17,
    byteLength: 26,
  });
});

test("元数据解析：空数据、未知格式、截断与非法尺寸", async () => {
  expectCode(() => parseTinyImageHeader(new Uint8Array(0)), "TINY_IMAGE_INVALID_DATA");
  expectCode(
    () => parseTinyImageHeader(Buffer.from("GIF89a0000000000")),
    "TINY_IMAGE_UNSUPPORTED_FORMAT",
  );
  expectCode(
    () => parseTinyImageHeader(new Uint8Array([0x89, 0x50, 0x4e, 0x47])),
    "TINY_IMAGE_UNSUPPORTED_FORMAT",
  );
  expectCode(
    () => parseTinyImageHeader(pngHeader(10, 10).subarray(0, 20)),
    "TINY_IMAGE_INVALID_DATA",
  );
  expectCode(() => parseTinyImageHeader(pngHeader(0, 10)), "TINY_IMAGE_INVALID_DATA");
  expectCode(
    () => parseTinyImageHeader(jpegHeader(10, 10).subarray(0, 12)),
    "TINY_IMAGE_INVALID_DATA",
  );
  expectCode(
    () => parseTinyImageHeader(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00])),
    "TINY_IMAGE_INVALID_DATA",
  );
  // WebP 容器长度超过实际字节。
  const truncatedWebp = webpVp8x(10, 10);
  truncatedWebp[4] = 0xff;
  expectCode(() => parseTinyImageHeader(truncatedWebp), "TINY_IMAGE_INVALID_DATA");
  // 未知且不支持的 WebP chunk。
  expectCode(
    () => parseTinyImageHeader(webpContainer("ALPH", new Uint8Array(8))),
    "TINY_IMAGE_INVALID_DATA",
  );
  // VP8 帧头签名错误。
  const badVp8 = webpVp8(10, 10);
  badVp8[23] = 0x00;
  expectCode(() => parseTinyImageHeader(badVp8), "TINY_IMAGE_INVALID_DATA");
});

test("元数据解析：单边、像素数与字节数上限", () => {
  expectCode(() => parseTinyImageHeader(pngHeader(8193, 1)), "TINY_IMAGE_TOO_LARGE");
  expectCode(() => parseTinyImageHeader(jpegHeader(5000, 5000)), "TINY_IMAGE_TOO_LARGE");
  expectCode(() => parseTinyImageHeader(pngHeader(8192, 8192)), "TINY_IMAGE_TOO_LARGE");
  const oversized = new Uint8Array(TINY_IMAGE_MAX_BYTES + 1);
  oversized.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  expectCode(() => parseTinyImageHeader(oversized), "TINY_IMAGE_TOO_LARGE");
  // 边界值：8192x1 与 4000x4000 可接受。
  assert.equal(parseTinyImageHeader(pngHeader(8192, 1)).width, 8192);
  assert.equal(parseTinyImageHeader(jpegHeader(4000, 4000)).width, 4000);
});

test("工作线程入口定位：源码模式缺引导文件报错，打包模式按同级文件优先", () => {
  const sourceMeta = "file:///C:/repo/adapters/src/image/tiny-image-worker-url.ts";
  assert.throws(
    () => resolveTinyImageWorkerUrl({ metaUrl: sourceMeta, bundledExists: () => false }),
    new RegExp(TINY_IMAGE_WORKER_SOURCE_NAME),
  );
  const sourceUrl = resolveTinyImageWorkerUrl({ metaUrl: sourceMeta, bundledExists: () => true });
  assert.equal(sourceUrl.pathname.endsWith(`/${TINY_IMAGE_WORKER_SOURCE_NAME}`), true);

  const seen: string[] = [];
  const bundledUrl = resolveTinyImageWorkerUrl({
    metaUrl: "file:///C:/repo/cli/dist/sandbox-worker.cjs",
    argv1: "C:/repo/cli/dist/zcode.cjs",
    bundledExists: (path) => {
      seen.push(path);
      return path.endsWith(TINY_IMAGE_WORKER_BUNDLE_NAME);
    },
  });
  assert.equal(bundledUrl.pathname.endsWith(`/${TINY_IMAGE_WORKER_BUNDLE_NAME}`), true);
  assert.equal(
    seen.every((path) => path.endsWith(TINY_IMAGE_WORKER_BUNDLE_NAME)),
    true,
  );
  assert.equal(seen.length, 1);
  assert.throws(
    () =>
      resolveTinyImageWorkerUrl({
        metaUrl: "file:///C:/repo/cli/dist/sandbox-worker.cjs",
        argv1: "C:/repo/cli/dist/zcode.cjs",
        bundledExists: () => false,
      }),
    new RegExp(TINY_IMAGE_WORKER_BUNDLE_NAME),
  );
  // SEA 路径只在其他入口都缺失时使用。
  const seaUrl = resolveTinyImageWorkerUrl({
    metaUrl: "file:///C:/virtual/zcode.cjs",
    bundledExists: () => false,
    seaWorkerPath: "C:/tmp/sea/tiny-image-worker.cjs",
  });
  assert.equal(seaUrl.pathname.endsWith("/tiny-image-worker.cjs"), true);
});
