// PP-OCRv6 Tiny/Small 离线文字识别：检测（DB）+ 识别（CTC）。
// 资产全部来自内嵌字节；同一时间只保留当前档位的检测/识别会话。

import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import cv from "@techstark/opencv-js";
import * as ort from "onnxruntime-web/wasm";
import type {
  TinyImageOcrModelAssets,
  TinyImageOcrModelTier,
  TinyImageWorkerAssets,
} from "./tiny-image-assets.js";

const GLUE_REQUIRE_NEEDLE =
  'const {createRequire:a}=await import("module");var require=a(import.meta.url),n=require("worker_threads");';
const GLUE_WASM_URL_NEEDLE = '(new URL("ort-wasm-simd-threaded.wasm",import.meta.url)).href';

const DET_LIMIT_SIDE = 736;
const DET_MAX_SIDE = 4000;
const DET_THRESH = 0.2;
const DET_UNCLIP_RATIO = 1.4;
const DET_MAX_CANDIDATES = 3000;
const DET_MEAN = [0.485, 0.456, 0.406] as const;
const DET_STD = [0.229, 0.224, 0.225] as const;
const REC_HEIGHT = 48;
const REC_MIN_WIDTH = 320;
const REC_MAX_WIDTH = 3200;

export interface TinyOcrPoint {
  x: number;
  y: number;
}

export interface TinyOcrLine {
  text: string;
  confidence: number;
  points: TinyOcrPoint[];
}

export interface TinyOcrInput {
  data: Uint8Array;
  width: number;
  height: number;
  tier: TinyImageOcrModelTier;
}

export interface TinyOcrEngine {
  recognize(input: TinyOcrInput): Promise<TinyOcrLine[]>;
}

interface CvMat {
  rows: number;
  cols: number;
  data: Uint8Array;
  delete(): void;
}

interface CvRotatedRect {
  size: { width: number; height: number };
}

interface CvMatVector {
  size(): number;
  get(index: number): CvMat;
  delete(): void;
}

interface CvLike {
  CV_8UC1: number;
  CV_8UC4: number;
  CV_32FC2: number;
  RETR_LIST: number;
  CHAIN_APPROX_SIMPLE: number;
  INTER_LINEAR: number;
  INTER_CUBIC: number;
  BORDER_REPLICATE: number;
  ROTATE_90_COUNTERCLOCKWISE: number;
  Size: new (width: number, height: number) => unknown;
  Scalar: new (...args: number[]) => unknown;
  Mat: new (rows?: number, cols?: number, type?: number, scalar?: unknown) => CvMat;
  MatVector: new () => CvMatVector;
  matFromArray(rows: number, cols: number, type: number, data: number[]): CvMat;
  resize(
    src: CvMat,
    dst: CvMat,
    size: unknown,
    fx?: number,
    fy?: number,
    interpolation?: number,
  ): void;
  findContours(
    image: CvMat,
    contours: CvMatVector,
    hierarchy: CvMat,
    mode: number,
    method: number,
  ): void;
  minAreaRect(points: CvMat): CvRotatedRect;
  RotatedRect: { points(rect: CvRotatedRect): TinyOcrPoint[] };
  getPerspectiveTransform(src: CvMat, dst: CvMat): CvMat;
  warpPerspective(
    src: CvMat,
    dst: CvMat,
    matrix: CvMat,
    size: unknown,
    flags?: number,
    borderMode?: number,
    borderValue?: unknown,
  ): void;
  rotate(src: CvMat, dst: CvMat, code: number): void;
}

interface TierSession {
  tier: TinyImageOcrModelTier;
  det: ort.InferenceSession;
  rec: ort.InferenceSession;
  dictionary: string[];
  detInputName: string;
  recInputName: string;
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

function buildDictionary(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return ["<blank>", ...lines, " "];
}

function firstOutput(results: Record<string, ort.Tensor>): ort.Tensor {
  const output = Object.values(results)[0];
  if (!output) throw new Error("OCR session returned no output");
  return output;
}

function computeDetSize(width: number, height: number): { w: number; h: number } {
  const shortSide = Math.min(width, height);
  const ratio = shortSide < DET_LIMIT_SIDE ? DET_LIMIT_SIDE / shortSide : 1;
  let w = Math.floor(width * ratio);
  let h = Math.floor(height * ratio);
  const longest = Math.max(w, h);
  if (longest > DET_MAX_SIDE) {
    const shrink = DET_MAX_SIDE / longest;
    w = Math.floor(w * shrink);
    h = Math.floor(h * shrink);
  }
  const round32 = (value: number) => Math.max(Math.round(value / 32) * 32, 32);
  return { w: round32(w), h: round32(h) };
}

function miniBoxes(
  points: TinyOcrPoint[],
  minSide: number,
): { points: TinyOcrPoint[]; minSide: number } {
  const sorted = [...points].sort((a, b) => a.x - b.x);
  let idx1 = 0;
  let idx2 = 1;
  let idx3 = 2;
  let idx4 = 3;
  if (sorted[1]!.y > sorted[0]!.y) {
    idx1 = 0;
    idx4 = 1;
  } else {
    idx1 = 1;
    idx4 = 0;
  }
  if (sorted[3]!.y > sorted[2]!.y) {
    idx2 = 2;
    idx3 = 3;
  } else {
    idx2 = 3;
    idx3 = 2;
  }
  return {
    points: [sorted[idx1]!, sorted[idx2]!, sorted[idx3]!, sorted[idx4]!],
    minSide,
  };
}

function polygonArea(points: TinyOcrPoint[]): number {
  let sum = 0;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i]!;
    const b = points[(i + 1) % points.length]!;
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) / 2;
}

function polygonPerimeter(points: TinyOcrPoint[]): number {
  let length = 0;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i]!;
    const b = points[(i + 1) % points.length]!;
    length += Math.hypot(a.x - b.x, a.y - b.y);
  }
  return length;
}

function boxScoreFast(
  pred: Float32Array,
  probWidth: number,
  probHeight: number,
  points: TinyOcrPoint[],
): number {
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  const xmin = Math.max(0, Math.min(probWidth - 1, Math.floor(Math.min(...xs))));
  const xmax = Math.max(0, Math.min(probWidth - 1, Math.ceil(Math.max(...xs))));
  const ymin = Math.max(0, Math.min(probHeight - 1, Math.floor(Math.min(...ys))));
  const ymax = Math.max(0, Math.min(probHeight - 1, Math.ceil(Math.max(...ys))));
  const width = xmax - xmin + 1;
  const height = ymax - ymin + 1;
  if (width <= 0 || height <= 0) return 0;
  const mask = new Uint8Array(width * height);
  const polygon = points.map((point) => ({
    x: Math.trunc(point.x) - xmin,
    y: Math.trunc(point.y) - ymin,
  }));
  for (let row = 0; row < height; row += 1) {
    const sy = row + 0.5;
    const intersections: number[] = [];
    for (let i = 0; i < polygon.length; i += 1) {
      const a = polygon[i]!;
      const b = polygon[(i + 1) % polygon.length]!;
      if ((a.y <= sy && b.y > sy) || (b.y <= sy && a.y > sy)) {
        intersections.push(a.x + ((sy - a.y) * (b.x - a.x)) / (b.y - a.y));
      }
    }
    intersections.sort((a, b) => a - b);
    for (let index = 0; index + 1 < intersections.length; index += 2) {
      const start = Math.max(0, Math.ceil(intersections[index]! - 0.5));
      const end = Math.min(width - 1, Math.floor(intersections[index + 1]! - 0.5));
      for (let column = start; column <= end; column += 1) mask[row * width + column] = 1;
    }
  }
  let sum = 0;
  let count = 0;
  for (let row = 0; row < height; row += 1) {
    const base = (row + ymin) * probWidth + xmin;
    for (let column = 0; column < width; column += 1) {
      if (mask[row * width + column] !== 1) continue;
      sum += pred[base + column] ?? 0;
      count += 1;
    }
  }
  return count > 0 ? sum / count : 0;
}

function unclipRect(points: TinyOcrPoint[], ratio: number): TinyOcrPoint[] {
  const area = polygonArea(points);
  const length = polygonPerimeter(points);
  if (length <= 0) return points;
  const distance = (area * ratio) / length;
  const first = points[0]!;
  const second = points[1]!;
  const fourth = points[3]!;
  const e1Length = Math.hypot(second.x - first.x, second.y - first.y) + 1e-6;
  const e2Length = Math.hypot(fourth.x - first.x, fourth.y - first.y) + 1e-6;
  const e1 = {
    x: (second.x - first.x) / e1Length,
    y: (second.y - first.y) / e1Length,
  };
  const e2 = {
    x: (fourth.x - first.x) / e2Length,
    y: (fourth.y - first.y) / e2Length,
  };
  const center = {
    x: points.reduce((sum, point) => sum + point.x, 0) / points.length,
    y: points.reduce((sum, point) => sum + point.y, 0) / points.length,
  };
  return points.map((point) => {
    const dx = point.x - center.x;
    const dy = point.y - center.y;
    const s1 = dx * e1.x + dy * e1.y >= 0 ? 1 : -1;
    const s2 = dx * e2.x + dy * e2.y >= 0 ? 1 : -1;
    return {
      x: point.x + s1 * distance * e1.x + s2 * distance * e2.x,
      y: point.y + s1 * distance * e1.y + s2 * distance * e2.y,
    };
  });
}

function detectBoxes(
  openCv: CvLike,
  pred: Float32Array,
  probWidth: number,
  probHeight: number,
  destWidth: number,
  destHeight: number,
  boxThresh: number,
): TinyOcrPoint[][] {
  const bitmap = new Uint8Array(probWidth * probHeight);
  for (let i = 0; i < bitmap.length; i += 1) {
    bitmap[i] = (pred[i] ?? 0) > DET_THRESH ? 255 : 0;
  }
  const bitmapMat = new openCv.Mat(probHeight, probWidth, openCv.CV_8UC1);
  bitmapMat.data.set(bitmap);
  const contours = new openCv.MatVector();
  const hierarchy = new openCv.Mat();
  const boxes: TinyOcrPoint[][] = [];
  try {
    openCv.findContours(
      bitmapMat,
      contours,
      hierarchy,
      openCv.RETR_LIST,
      openCv.CHAIN_APPROX_SIMPLE,
    );
    const count = contours.size();
    for (let index = 0; index < count; index += 1) {
      const contour = contours.get(index);
      try {
        if (index >= DET_MAX_CANDIDATES) continue;
        const rect = openCv.minAreaRect(contour);
        const original = miniBoxes(
          openCv.RotatedRect.points(rect),
          Math.min(rect.size.width, rect.size.height),
        );
        if (original.minSide < 3) continue;
        const score = boxScoreFast(pred, probWidth, probHeight, original.points);
        if (score < boxThresh) continue;
        const expanded = unclipRect(original.points, DET_UNCLIP_RATIO);
        const expandedMat = openCv.matFromArray(4, 1, openCv.CV_32FC2, [
          expanded[0]!.x,
          expanded[0]!.y,
          expanded[1]!.x,
          expanded[1]!.y,
          expanded[2]!.x,
          expanded[2]!.y,
          expanded[3]!.x,
          expanded[3]!.y,
        ]);
        let expandedBox: { points: TinyOcrPoint[]; minSide: number };
        try {
          const expandedRect = openCv.minAreaRect(expandedMat);
          expandedBox = miniBoxes(
            openCv.RotatedRect.points(expandedRect),
            Math.min(expandedRect.size.width, expandedRect.size.height),
          );
        } finally {
          expandedMat.delete();
        }
        if (expandedBox.minSide < 5) continue;
        boxes.push(
          expandedBox.points.map((point) => ({
            x: Math.max(0, Math.min(destWidth, Math.round((point.x / probWidth) * destWidth))),
            y: Math.max(0, Math.min(destHeight, Math.round((point.y / probHeight) * destHeight))),
          })),
        );
      } finally {
        contour.delete();
      }
    }
  } finally {
    hierarchy.delete();
    contours.delete();
    bitmapMat.delete();
  }
  return boxes;
}

function cropRotated(
  openCv: CvLike,
  source: CvMat,
  box: TinyOcrPoint[],
): { mat: CvMat; width: number; height: number } | undefined {
  const p0 = box[0]!;
  const p1 = box[1]!;
  const p2 = box[2]!;
  const p3 = box[3]!;
  const cropWidth = Math.floor(
    Math.max(Math.hypot(p0.x - p1.x, p0.y - p1.y), Math.hypot(p2.x - p3.x, p2.y - p3.y)),
  );
  const cropHeight = Math.floor(
    Math.max(Math.hypot(p0.x - p3.x, p0.y - p3.y), Math.hypot(p1.x - p2.x, p1.y - p2.y)),
  );
  if (cropWidth < 1 || cropHeight < 1) return undefined;
  const srcPoints = openCv.matFromArray(4, 1, openCv.CV_32FC2, [
    p0.x,
    p0.y,
    p1.x,
    p1.y,
    p2.x,
    p2.y,
    p3.x,
    p3.y,
  ]);
  const dstPoints = openCv.matFromArray(4, 1, openCv.CV_32FC2, [
    0,
    0,
    cropWidth,
    0,
    cropWidth,
    cropHeight,
    0,
    cropHeight,
  ]);
  const transform = openCv.getPerspectiveTransform(srcPoints, dstPoints);
  const crop = new openCv.Mat();
  try {
    openCv.warpPerspective(
      source,
      crop,
      transform,
      new openCv.Size(cropWidth, cropHeight),
      openCv.INTER_CUBIC,
      openCv.BORDER_REPLICATE,
      new openCv.Scalar(),
    );
  } catch (error) {
    crop.delete();
    throw error;
  } finally {
    transform.delete();
    dstPoints.delete();
    srcPoints.delete();
  }
  if (cropHeight / Math.max(cropWidth, 1) >= 1.5) {
    const rotated = new openCv.Mat();
    try {
      openCv.rotate(crop, rotated, openCv.ROTATE_90_COUNTERCLOCKWISE);
    } catch (error) {
      rotated.delete();
      crop.delete();
      throw error;
    }
    crop.delete();
    return { mat: rotated, width: rotated.cols, height: rotated.rows };
  }
  return { mat: crop, width: cropWidth, height: cropHeight };
}

function buildRecInput(openCv: CvLike, crop: CvMat, width: number, height: number) {
  const ratio = width / Math.max(height, 1);
  const targetWidth = Math.min(
    REC_MAX_WIDTH,
    Math.max(REC_MIN_WIDTH, Math.ceil(REC_HEIGHT * ratio)),
  );
  const resizedWidth = Math.min(targetWidth, Math.ceil(REC_HEIGHT * ratio));
  const resized = new openCv.Mat();
  try {
    openCv.resize(
      crop,
      resized,
      new openCv.Size(resizedWidth, REC_HEIGHT),
      0,
      0,
      openCv.INTER_LINEAR,
    );
    const input = new Float32Array(3 * REC_HEIGHT * targetWidth);
    const plane = REC_HEIGHT * targetWidth;
    const pixels = resized.data;
    for (let y = 0; y < REC_HEIGHT; y += 1) {
      for (let x = 0; x < resizedWidth; x += 1) {
        const srcOffset = (y * resizedWidth + x) * 4;
        const dstOffset = y * targetWidth + x;
        input[dstOffset] = (pixels[srcOffset + 2]! / 255 - 0.5) / 0.5;
        input[plane + dstOffset] = (pixels[srcOffset + 1]! / 255 - 0.5) / 0.5;
        input[plane * 2 + dstOffset] = (pixels[srcOffset]! / 255 - 0.5) / 0.5;
      }
    }
    return { data: input, width: targetWidth };
  } finally {
    resized.delete();
  }
}

function ctcDecode(
  data: Float32Array,
  dims: readonly number[],
  dictionary: string[],
): { text: string; confidence: number } {
  const classes = dims[dims.length - 1] ?? 0;
  const steps = dims[dims.length - 2] ?? 0;
  if (classes <= 0 || steps <= 0) return { text: "", confidence: 0 };
  let text = "";
  let confidenceSum = 0;
  let count = 0;
  let previous = 0;
  for (let step = 0; step < steps; step += 1) {
    const base = step * classes;
    let bestIndex = 0;
    let bestProbability = -Infinity;
    for (let cls = 0; cls < classes; cls += 1) {
      const value = data[base + cls] ?? -Infinity;
      if (value > bestProbability) {
        bestProbability = value;
        bestIndex = cls;
      }
    }
    if (bestIndex !== 0 && bestIndex !== previous) {
      text += dictionary[bestIndex] ?? "?";
      confidenceSum += bestProbability;
      count += 1;
    }
    previous = bestIndex;
  }
  return { text, confidence: count > 0 ? confidenceSum / count : 0 };
}

function createEngine(assets: TinyImageWorkerAssets): TinyOcrEngine {
  configureOrt(assets);
  const openCv = cv as unknown as CvLike;
  let active: TierSession | undefined;

  async function releaseActive(): Promise<void> {
    const old = active;
    active = undefined;
    if (!old) return;
    await Promise.allSettled([old.det.release(), old.rec.release()]);
  }

  async function ensureTier(tier: TinyImageOcrModelTier): Promise<TierSession> {
    if (active?.tier === tier) return active;
    await releaseActive();
    const model: TinyImageOcrModelAssets = assets.ocrModels[tier];
    const [det, rec] = await Promise.all([
      ort.InferenceSession.create(model.detectionBytes),
      ort.InferenceSession.create(model.recognitionBytes),
    ]);
    const session: TierSession = {
      tier,
      det,
      rec,
      dictionary: buildDictionary(model.dictionaryText),
      detInputName:
        (det as unknown as { inputNames?: readonly string[] }).inputNames?.[0] ?? "x",
      recInputName:
        (rec as unknown as { inputNames?: readonly string[] }).inputNames?.[0] ?? "x",
    };
    active = session;
    return session;
  }

  return {
    async recognize(input: TinyOcrInput): Promise<TinyOcrLine[]> {
      const session = await ensureTier(input.tier);
      const source = new openCv.Mat(input.height, input.width, openCv.CV_8UC4);
      source.data.set(input.data.subarray(0, input.width * input.height * 4));
      try {
        const detSize = computeDetSize(input.width, input.height);
        const resized = new openCv.Mat();
        try {
          openCv.resize(
            source,
            resized,
            new openCv.Size(detSize.w, detSize.h),
            0,
            0,
            openCv.INTER_LINEAR,
          );
          const plane = detSize.h * detSize.w;
          const detInput = new Float32Array(3 * plane);
          const pixels = resized.data;
          for (let index = 0; index < plane; index += 1) {
            const offset = index * 4;
            detInput[index] = (pixels[offset + 2]! / 255 - DET_MEAN[0]) / DET_STD[0];
            detInput[plane + index] = (pixels[offset + 1]! / 255 - DET_MEAN[1]) / DET_STD[1];
            detInput[plane * 2 + index] =
              (pixels[offset]! / 255 - DET_MEAN[2]) / DET_STD[2];
          }
          const detResult = await session.det.run({
            [session.detInputName]: new ort.Tensor("float32", detInput, [
              1,
              3,
              detSize.h,
              detSize.w,
            ]),
          });
          const detOutput = firstOutput(detResult);
          const probDims = detOutput.dims;
          const probHeight = probDims[probDims.length - 2] ?? 0;
          const probWidth = probDims[probDims.length - 1] ?? 0;
          if (probHeight < 1 || probWidth < 1) return [];
          const boxes = detectBoxes(
            openCv,
            detOutput.data as Float32Array,
            probWidth,
            probHeight,
            input.width,
            input.height,
            input.tier === "tiny" ? 0.4 : 0.45,
          );
          const lines: TinyOcrLine[] = [];
          for (const box of boxes) {
            const crop = cropRotated(openCv, source, box);
            if (!crop) continue;
            try {
              if (crop.mat.rows < 4 || crop.mat.cols < 4) continue;
              const recInput = buildRecInput(openCv, crop.mat, crop.width, crop.height);
              const recResult = await session.rec.run({
                [session.recInputName]: new ort.Tensor("float32", recInput.data, [
                  1,
                  3,
                  REC_HEIGHT,
                  recInput.width,
                ]),
              });
              const recOutput = firstOutput(recResult);
              const decoded = ctcDecode(
                recOutput.data as Float32Array,
                recOutput.dims,
                session.dictionary,
              );
              const text = decoded.text.trim();
              if (!text) continue;
              lines.push({
                text,
                confidence: Math.max(0, Math.min(1, decoded.confidence)),
                points: box,
              });
            } finally {
              crop.mat.delete();
            }
          }
          return lines;
        } finally {
          resized.delete();
        }
      } finally {
        source.delete();
      }
    },
  };
}

let enginePromise: Promise<TinyOcrEngine> | undefined;

export function ensureTinyOcrEngine(assets: TinyImageWorkerAssets): Promise<TinyOcrEngine> {
  enginePromise ??= Promise.resolve().then(() => createEngine(assets));
  return enginePromise;
}
