// 独立图片工作线程：解码、裁剪、缩放、离线文字识别都在这里执行。
// 主线程与 QuickJS 沙盒不加载模型，也不接触像素数组。
// 资产由 loadTinyImageWorkerAssets 提供：源码模式读依赖文件，生产打包为内嵌字节。

import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parentPort } from "node:worker_threads";
import cv from "@techstark/opencv-js";
import BaseOcr, { FileUtilsBase, ImageRawBase, registerBackend } from "@gutenye/ocr-common";
import { splitIntoLineImages } from "@gutenye/ocr-common/splitIntoLineImages";
import * as ort from "onnxruntime-web/wasm";
import { Jimp, JimpMime, ResizeStrategy } from "jimp";
import { SandboxTinyImagePortError, type SandboxTinyImageOcrLine } from "@zcode/contracts";
import { loadTinyImageWorkerAssets, type TinyImageWorkerAssets } from "./tiny-image-assets.js";
import {
  TINY_IMAGE_MAX_ICONS,
  TINY_IMAGE_MAX_OCR_LINES,
  tinyImageError,
} from "./tiny-image-metadata.js";
import {
  isTinyImageWorkerResponse,
  type TinyImageWorkerRequest,
  type TinyImageWorkerResponse,
} from "./tiny-image-worker-protocol.js";

type JimpImage = Awaited<ReturnType<typeof Jimp.read>>;

const GLUE_REQUIRE_NEEDLE =
  'const {createRequire:a}=await import("module");var require=a(import.meta.url),n=require("worker_threads");';
const GLUE_WASM_URL_NEEDLE = '(new URL("ort-wasm-simd-threaded.wasm",import.meta.url)).href';

let assetsPromise: Promise<TinyImageWorkerAssets> | undefined;
let ocrPromise: Promise<BaseOcr> | undefined;
let webpReadyPromise: Promise<WebPCodec> | undefined;
let opencvReadyPromise: Promise<void> | undefined;

function loadAssets(): Promise<TinyImageWorkerAssets> {
  assetsPromise ??= loadTinyImageWorkerAssets();
  return assetsPromise;
}

type WebPCodec = {
  decode: (
    input: ArrayBuffer,
  ) => Promise<{ data: Uint8ClampedArray; width: number; height: number }>;
  encode: (
    input: { data: Uint8ClampedArray; width: number; height: number },
    options: { quality: number },
  ) => Promise<ArrayBuffer>;
};

async function loadWebpCodec(assets: TinyImageWorkerAssets): Promise<WebPCodec> {
  const decodeModule = (await import("@jsquash/webp/decode.js")) as unknown as {
    init: (module: WebAssembly.Module) => Promise<unknown>;
    default: WebPCodec["decode"];
  };
  const encodeModule = (await import("@jsquash/webp/encode.js")) as unknown as {
    init: (module: WebAssembly.Module) => Promise<unknown>;
    default: WebPCodec["encode"];
  };
  const { simd } = (await import("wasm-feature-detect")) as { simd: () => Promise<boolean> };
  const useSimd = await simd();
  const encodeWasm = useSimd ? assets.webpEncodeSimdWasm : assets.webpEncodeWasm;
  await decodeModule.init(await WebAssembly.compile(toArrayBuffer(assets.webpDecodeWasm)));
  await encodeModule.init(await WebAssembly.compile(toArrayBuffer(encodeWasm)));
  return { decode: decodeModule.default, encode: encodeModule.default };
}

function ensureWebpCodec(): Promise<WebPCodec> {
  webpReadyPromise ??= loadAssets().then(loadWebpCodec);
  return webpReadyPromise;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function ensureOpenCv(): Promise<void> {
  if (!opencvReadyPromise) {
    opencvReadyPromise = (async () => {
      const module = cv as unknown as { Mat?: unknown; onRuntimeInitialized?: () => void };
      if (!module.Mat) {
        await new Promise<void>((resolve) => {
          module.onRuntimeInitialized = () => resolve();
        });
      }
      // OpenCV 模块本身带 then()；不能从 async 函数直接返回它，否则 Promise 会把同一对象
      // 反复当作 thenable 展开导致永不结束。这里只等待初始化完成，调用方直接使用导入的 cv。
    })();
  }
  return opencvReadyPromise;
}

function configureOrt(assets: TinyImageWorkerAssets): void {
  let glue = assets.ortGlueText;
  if (!glue.includes(GLUE_REQUIRE_NEEDLE) || !glue.includes(GLUE_WASM_URL_NEEDLE)) {
    throw new Error("ONNX Runtime glue format is not recognized");
  }
  glue = glue.replace(
    GLUE_REQUIRE_NEEDLE,
    'var require=globalThis.__tinyImageGlueRequire,n=require("worker_threads");',
  );
  glue = glue.replaceAll(GLUE_WASM_URL_NEEDLE, '"file:///ort-wasm-simd-threaded.wasm"');
  const globalScope = globalThis as { __tinyImageGlueRequire?: NodeRequire };
  globalScope.__tinyImageGlueRequire = createRequire(join(tmpdir(), "tiny-image-worker.cjs"));
  const env = ort.env.wasm as unknown as {
    wasmBinary?: Uint8Array;
    numThreads?: number;
    wasmPaths?: { mjs: string };
  };
  env.wasmBinary = assets.ortWasmBytes;
  env.numThreads = 1;
  env.wasmPaths = {
    mjs: `data:text/javascript;base64,${Buffer.from(glue).toString("base64")}`,
  };
}

async function ensureOcr(): Promise<BaseOcr> {
  if (!ocrPromise) {
    ocrPromise = (async () => {
      const assets = await loadAssets();
      await ensureOpenCv();
      configureOrt(assets);
      const sessions = new Map<string, ort.InferenceSession>();
      const virtualSession = {
        create: async (path: string, options: ort.InferenceSession.SessionOptions) => {
          const cached = sessions.get(path);
          if (cached) return cached;
          const bytes =
            path === assets.detectionPath
              ? assets.detectionBytes
              : path === assets.recognitionPath
                ? assets.recognitionBytes
                : undefined;
          if (!bytes) throw new Error(`Unknown OCR model: ${path}`);
          const session = await ort.InferenceSession.create(bytes, options);
          sessions.set(path, session);
          return session;
        },
      };
      class FileUtils extends FileUtilsBase {
        static override async read(file: string): Promise<string> {
          if (file === assets.dictionaryPath) return assets.dictionaryText;
          throw new Error(`OCR dictionary file is not embedded: ${file}`);
        }
      }
      class ImageRaw extends ImageRawBase {
        static async open(): Promise<ImageRaw> {
          throw new Error("OCR ImageRaw.open is not supported in the embedded worker");
        }

        async resize(options: { width?: number; height?: number } = {}): Promise<ImageRaw> {
          const targetWidth =
            options.width !== undefined
              ? Math.max(1, Math.round(options.width))
              : options.height !== undefined
                ? Math.max(1, Math.round((this.width * options.height) / this.height))
                : this.width;
          const targetHeight =
            options.height !== undefined
              ? Math.max(1, Math.round(options.height))
              : options.width !== undefined
                ? Math.max(1, Math.round((this.height * options.width) / this.width))
                : this.height;
          const image = new Jimp({
            data: Buffer.from(this.data),
            width: this.width,
            height: this.height,
          }) as unknown as JimpImage;
          image.resize({
            w: targetWidth,
            h: targetHeight,
            mode: ResizeStrategy.BICUBIC,
          });
          return new ImageRaw({
            data: new Uint8ClampedArray(image.bitmap.data),
            width: image.bitmap.width,
            height: image.bitmap.height,
          });
        }

        async write(): Promise<ImageRaw> {
          throw new Error("OCR ImageRaw.write is not supported");
        }

        async drawBox(): Promise<ImageRaw> {
          return this;
        }
      }
      registerBackend({
        FileUtils,
        ImageRaw,
        InferenceSession: virtualSession,
        splitIntoLineImages,
        defaultModels: {
          detectionPath: assets.detectionPath,
          recognitionPath: assets.recognitionPath,
          dictionaryPath: assets.dictionaryPath,
        },
      });
      const ocr = await BaseOcr.create({
        models: {
          detectionPath: assets.detectionPath,
          recognitionPath: assets.recognitionPath,
          dictionaryPath: assets.dictionaryPath,
        },
      });
      return ocr;
    })();
  }
  return ocrPromise;
}

async function decodeToJimp(data: Uint8Array, mimeType: string): Promise<JimpImage> {
  if (mimeType === "image/webp") {
    const codec = await ensureWebpCodec();
    let decoded: { data: Uint8ClampedArray; width: number; height: number };
    try {
      decoded = await codec.decode(toArrayBuffer(data));
    } catch (cause) {
      throw tinyImageError("TINY_IMAGE_INVALID_DATA", "Unable to decode WebP image", cause);
    }
    return new Jimp({
      data: Buffer.from(decoded.data),
      width: decoded.width,
      height: decoded.height,
    }) as unknown as JimpImage;
  }
  try {
    return await Jimp.read(Buffer.from(data));
  } catch (cause) {
    throw tinyImageError("TINY_IMAGE_INVALID_DATA", "Unable to decode image data", cause);
  }
}

async function encodeFromJimp(image: JimpImage, mimeType: string): Promise<Uint8Array> {
  try {
    if (mimeType === "image/webp") {
      const codec = await ensureWebpCodec();
      const encoded = await codec.encode(
        {
          data: new Uint8ClampedArray(image.bitmap.data),
          width: image.bitmap.width,
          height: image.bitmap.height,
        },
        { quality: 90 },
      );
      return new Uint8Array(encoded);
    }
    const output =
      mimeType === "image/jpeg"
        ? await image.getBuffer(JimpMime.jpeg, { quality: 90 })
        : await image.getBuffer(JimpMime.png);
    return new Uint8Array(output);
  } catch (cause) {
    throw tinyImageError("TINY_IMAGE_PROCESSING_FAILED", "Unable to encode image data", cause);
  }
}

async function processCrop(request: Extract<TinyImageWorkerRequest, { op: "crop" }>) {
  const image = await decodeToJimp(request.data, request.mimeType);
  if (
    request.x + request.width > image.bitmap.width ||
    request.y + request.height > image.bitmap.height
  ) {
    throw tinyImageError("TINY_IMAGE_INVALID_ARGUMENT", "Crop rectangle is outside the image");
  }
  image.crop({ x: request.x, y: request.y, w: request.width, h: request.height });
  return {
    data: await encodeFromJimp(image, request.mimeType),
    mimeType: request.mimeType,
    width: image.bitmap.width,
    height: image.bitmap.height,
  };
}

async function processResize(request: Extract<TinyImageWorkerRequest, { op: "resize" }>) {
  const image = await decodeToJimp(request.data, request.mimeType);
  image.resize({
    w: request.width,
    h: request.height,
    mode: ResizeStrategy.BICUBIC,
  });
  return {
    data: await encodeFromJimp(image, request.mimeType),
    mimeType: request.mimeType,
    width: image.bitmap.width,
    height: image.bitmap.height,
  };
}

async function processOcr(request: Extract<TinyImageWorkerRequest, { op: "ocr" }>) {
  const image = await decodeToJimp(request.data, request.mimeType);
  const originalWidth = image.bitmap.width;
  const originalHeight = image.bitmap.height;
  const region = request.region ?? {
    x: 0,
    y: 0,
    width: originalWidth,
    height: originalHeight,
  };
  if (
    region.x !== 0 ||
    region.y !== 0 ||
    region.width !== originalWidth ||
    region.height !== originalHeight
  ) {
    image.crop({ x: region.x, y: region.y, w: region.width, h: region.height });
  }
  if (request.scale !== 1) {
    const targetWidth = Math.max(1, Math.round(region.width * request.scale));
    const targetHeight = Math.max(1, Math.round(region.height * request.scale));
    image.resize({
      w: targetWidth,
      h: targetHeight,
      mode: ResizeStrategy.BICUBIC,
    });
  }
  const ocr = await ensureOcr();
  let result: Awaited<ReturnType<BaseOcr["detect"]>>;
  try {
    result = await ocr.detect({
      data: new Uint8ClampedArray(image.bitmap.data),
      width: image.bitmap.width,
      height: image.bitmap.height,
    });
  } catch (cause) {
    throw tinyImageError("TINY_IMAGE_OCR_FAILED", "Offline text recognition failed", cause);
  }
  const detWidth = result.resizedImageWidth || image.bitmap.width;
  const detHeight = result.resizedImageHeight || image.bitmap.height;
  const lines: SandboxTinyImageOcrLine[] = [];
  for (const item of result.texts) {
    const text = String(item.text ?? "").trim();
    if (!text || !Array.isArray(item.box) || item.box.length === 0) continue;
    const xs = item.box.map((point) => Number((point as number[])[0]));
    const ys = item.box.map((point) => Number((point as number[])[1]));
    if (
      !xs.every((value) => Number.isFinite(value)) ||
      !ys.every((value) => Number.isFinite(value))
    ) {
      continue;
    }
    const left = clamp(
      Math.round(region.x + (Math.min(...xs) * region.width) / detWidth),
      0,
      originalWidth,
    );
    const right = clamp(
      Math.round(region.x + (Math.max(...xs) * region.width) / detWidth),
      0,
      originalWidth,
    );
    const top = clamp(
      Math.round(region.y + (Math.min(...ys) * region.height) / detHeight),
      0,
      originalHeight,
    );
    const bottom = clamp(
      Math.round(region.y + (Math.max(...ys) * region.height) / detHeight),
      0,
      originalHeight,
    );
    if (right <= left || bottom <= top) continue;
    const rawConfidence = Number(item.mean);
    const confidence = Number.isFinite(rawConfidence) ? Math.max(0, Math.min(1, rawConfidence)) : 0;
    lines.push({
      text,
      box: { x: left, y: top, width: right - left, height: bottom - top },
      confidence,
    });
  }
  lines.sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
  if (lines.length > TINY_IMAGE_MAX_OCR_LINES) {
    throw tinyImageError(
      "TINY_IMAGE_TOO_LARGE",
      `OCR returned more than ${TINY_IMAGE_MAX_OCR_LINES} lines`,
    );
  }
  return { lines, width: originalWidth, height: originalHeight };
}

interface OpenCvMat {
  data32S: Int32Array;
  delete(): void;
}

interface OpenCvLike {
  CV_8UC1: number;
  CV_32S: number;
  THRESH_BINARY: number;
  MORPH_RECT: number;
  MORPH_CLOSE: number;
  Size: new (width: number, height: number) => unknown;
  Mat: new () => OpenCvMat;
  matFromArray(rows: number, cols: number, type: number, data: number[]): OpenCvMat;
  GaussianBlur(src: OpenCvMat, dst: OpenCvMat, size: unknown, sigma: number): void;
  getStructuringElement(shape: number, size: unknown): OpenCvMat;
  subtract(src1: OpenCvMat, src2: OpenCvMat, dst: OpenCvMat): void;
  threshold(src: OpenCvMat, dst: OpenCvMat, thresh: number, maxval: number, type: number): void;
  morphologyEx(src: OpenCvMat, dst: OpenCvMat, op: number, kernel: OpenCvMat): void;
  connectedComponentsWithStats(
    image: OpenCvMat,
    labels: OpenCvMat,
    stats: OpenCvMat,
    centroids: OpenCvMat,
    connectivity: number,
    ltype: number,
  ): number;
}

interface DetectedIcon {
  x: number;
  y: number;
  width: number;
  height: number;
}

// 图形识别：按局部背景差异提取前景连通域，再按几何比例筛出两条对角线交叉的 X 形。
// 深浅两种极性各检一次（深色图标配浅底、浅色图标配深底），避免嵌套卡片漏检；
// 用连通域而不是轮廓外接框，能同时覆盖内外两层的独立图案。
function detectXicons(openCv: OpenCvLike, width: number, height: number, gray: Uint8Array) {
  const src = openCv.matFromArray(height, width, openCv.CV_8UC1, Array.from(gray));
  const blur = new openCv.Mat();
  const kernel = openCv.getStructuringElement(openCv.MORPH_RECT, new openCv.Size(3, 3));
  const found: DetectedIcon[] = [];
  try {
    openCv.GaussianBlur(src, blur, new openCv.Size(0, 0), Math.max(2, width * 0.012));
    const minSize = Math.max(8, Math.round(width * 0.015));
    const maxSize = Math.round(width * 0.14);
    for (const polarity of ["dark", "light"] as const) {
      const mask = new openCv.Mat();
      const diff = new openCv.Mat();
      const labels = new openCv.Mat();
      const stats = new openCv.Mat();
      const centroids = new openCv.Mat();
      try {
        if (polarity === "dark") openCv.subtract(blur, src, diff);
        else openCv.subtract(src, blur, diff);
        openCv.threshold(diff, mask, 10, 255, openCv.THRESH_BINARY);
        openCv.morphologyEx(mask, mask, openCv.MORPH_CLOSE, kernel);
        const count = openCv.connectedComponentsWithStats(
          mask,
          labels,
          stats,
          centroids,
          8,
          openCv.CV_32S,
        );
        const statData = stats.data32S;
        const labelData = labels.data32S;
        for (let label = 1; label < count; label += 1) {
          const x = statData[label * 5] ?? 0;
          const y = statData[label * 5 + 1] ?? 0;
          const w = statData[label * 5 + 2] ?? 0;
          const h = statData[label * 5 + 3] ?? 0;
          const area = statData[label * 5 + 4] ?? 0;
          if (w < minSize || h < minSize || w > maxSize || h > maxSize) continue;
          const aspect = w / h;
          if (aspect < 0.6 || aspect > 1.7) continue;
          const fill = area / (w * h);
          if (fill < 0.08 || fill > 0.65 || area < 20) continue;
          const cx = x + (w - 1) / 2;
          const cy = y + (h - 1) / 2;
          const half = Math.max(w, h) / 2;
          let onDiagonal = 0;
          let quadMask = 0;
          let center = 0;
          let edgeMid = 0;
          const cornerQuadrants = [0, 0, 0, 0];
          for (let yy = y; yy < y + h; yy += 1) {
            for (let xx = x; xx < x + w; xx += 1) {
              if (labelData[yy * width + xx] !== label) continue;
              const nx = (xx - cx) / half;
              const ny = (yy - cy) / half;
              const ax = Math.abs(nx);
              const ay = Math.abs(ny);
              if (Math.abs(ax - ay) <= 0.3) onDiagonal += 1;
              if (nx > 0.1 && ny > 0.1) quadMask |= 1;
              if (nx < -0.1 && ny > 0.1) quadMask |= 2;
              if (nx > 0.1 && ny < -0.1) quadMask |= 4;
              if (nx < -0.1 && ny < -0.1) quadMask |= 8;
              if (ax <= 0.25 && ay <= 0.25) center += 1;
              if ((ax > 0.8 && ay < 0.3) || (ay > 0.8 && ax < 0.3)) edgeMid += 1;
              if (ax > 0.6 && ay > 0.6) {
                const index = (nx < 0 ? 0 : 1) + (ny < 0 ? 0 : 2);
                cornerQuadrants[index] = (cornerQuadrants[index] ?? 0) + 1;
              }
            }
          }
          const diagRatio = onDiagonal / area;
          const centerRatio = center / area;
          const edgeRatio = edgeMid / area;
          if (quadMask !== 15 || diagRatio < 0.85 || edgeRatio > 0.04 || centerRatio < 0.02) {
            continue;
          }
          if (cornerQuadrants.some((value) => value / area < 0.03)) continue;
          found.push({ x, y, width: w, height: h });
        }
      } finally {
        labels.delete();
        stats.delete();
        centroids.delete();
        mask.delete();
        diff.delete();
      }
    }
  } finally {
    kernel.delete();
    src.delete();
    blur.delete();
  }
  const icons: DetectedIcon[] = [];
  for (const candidate of found) {
    const duplicate = icons.some(
      (icon) =>
        Math.abs(icon.x - candidate.x) < Math.max(icon.width, candidate.width) * 0.5 &&
        Math.abs(icon.y - candidate.y) < Math.max(icon.height, candidate.height) * 0.5,
    );
    if (!duplicate) icons.push(candidate);
  }
  icons.sort((a, b) => a.y - b.y || a.x - b.x);
  return icons;
}

async function processIcons(request: Extract<TinyImageWorkerRequest, { op: "icons" }>) {
  const image = await decodeToJimp(request.data, request.mimeType);
  const width = image.bitmap.width;
  const height = image.bitmap.height;
  await ensureOpenCv();
  const gray = new Uint8Array(width * height);
  const rgba = image.bitmap.data;
  for (let i = 0; i < gray.length; i += 1) {
    gray[i] = Math.round(
      0.299 * (rgba[i * 4] ?? 0) + 0.587 * (rgba[i * 4 + 1] ?? 0) + 0.114 * (rgba[i * 4 + 2] ?? 0),
    );
  }
  let detected: DetectedIcon[];
  try {
    detected = detectXicons(cv as unknown as OpenCvLike, width, height, gray);
  } catch (cause) {
    throw tinyImageError("TINY_IMAGE_PROCESSING_FAILED", "Icon detection failed", cause);
  }
  if (detected.length > TINY_IMAGE_MAX_ICONS) {
    throw tinyImageError(
      "TINY_IMAGE_TOO_LARGE",
      `Icon detection returned more than ${TINY_IMAGE_MAX_ICONS} icons`,
    );
  }
  const icons = detected.map((icon) => ({
    label: "✕",
    box: {
      x: clamp(icon.x, 0, width),
      y: clamp(icon.y, 0, height),
      width: Math.max(0, Math.min(icon.width, width - icon.x)),
      height: Math.max(0, Math.min(icon.height, height - icon.y)),
    },
  }));
  return { icons, width, height };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

async function handleRequest(request: TinyImageWorkerRequest): Promise<TinyImageWorkerResponse> {
  try {
    if (request.op === "crop") {
      const value = await processCrop(request);
      return { id: request.id, ok: true, value: { kind: "image", ...value } };
    }
    if (request.op === "resize") {
      const value = await processResize(request);
      return { id: request.id, ok: true, value: { kind: "image", ...value } };
    }
    if (request.op === "icons") {
      const value = await processIcons(request);
      return { id: request.id, ok: true, value: { kind: "icons", ...value } };
    }
    const value = await processOcr(request);
    return { id: request.id, ok: true, value: { kind: "ocr", ...value } };
  } catch (error) {
    const normalized =
      error instanceof SandboxTinyImagePortError
        ? error
        : tinyImageError(
            request.op === "ocr" ? "TINY_IMAGE_OCR_FAILED" : "TINY_IMAGE_PROCESSING_FAILED",
            error instanceof Error ? error.message : String(error),
            error,
          );
    return {
      id: request.id,
      ok: false,
      error: { code: normalized.code, message: normalized.message, name: normalized.name },
    };
  }
}

const port = parentPort;
if (!port) throw new Error("tiny-image-worker must run inside worker_threads");

let chain = Promise.resolve();
port.on("message", (message: TinyImageWorkerRequest) => {
  chain = chain
    .then(async () => {
      const response = await handleRequest(message);
      if (isTinyImageWorkerResponse(response)) port.postMessage(response);
    })
    .catch(() => undefined);
});
