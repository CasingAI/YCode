import {
  SandboxTinyImagePortError,
  type SandboxTinyImageCropRequest,
  type SandboxTinyImageIcon,
  type SandboxTinyImageIconsRequest,
  type SandboxTinyImageIconsResult,
  type SandboxTinyImageInspectResult,
  type SandboxTinyImageOcrLine,
  type SandboxTinyImageOcrRequest,
  type SandboxTinyImageOcrResult,
  type SandboxTinyImagePort,
  type SandboxTinyImageProcessResult,
  type SandboxTinyImageResizeRequest,
  type TinyImageMimeType,
} from "@zcode/contracts";
import { sharedTinyImageWorkerClient } from "./tiny-image-worker-client.js";
import {
  TINY_IMAGE_MAX_DIMENSION,
  TINY_IMAGE_MAX_ICONS,
  TINY_IMAGE_MAX_OCR_LINES,
  TINY_IMAGE_MAX_OCR_TEXT_LENGTH,
  TINY_IMAGE_MAX_PIXELS,
  assertTinyImageDimensions,
  parseTinyImageHeader,
  tinyImageError,
} from "./tiny-image-metadata.js";

const ALLOWED_MIME = new Set<TinyImageMimeType>(["image/png", "image/jpeg", "image/webp"]);

export function createTinyImageProcessorAdapter(options: {
  getOcrModelTier?: () => "tiny" | "small";
} = {}): SandboxTinyImagePort {
  return new TinyImageProcessorAdapter(options.getOcrModelTier ?? (() => "small"));
}

class TinyImageProcessorAdapter implements SandboxTinyImagePort {
  constructor(private readonly getOcrModelTier: () => "tiny" | "small") {}
  async inspect(
    request: { data: Uint8Array },
    options: { signal?: AbortSignal } = {},
  ): Promise<SandboxTinyImageInspectResult> {
    throwIfAborted(options.signal);
    if (!(request.data instanceof Uint8Array)) {
      throw invalidArgument("Image data must be a Uint8Array");
    }
    const header = parseTinyImageHeader(request.data);
    return {
      mimeType: header.mimeType,
      width: header.width,
      height: header.height,
      byteLength: header.byteLength,
    };
  }

  async crop(
    request: SandboxTinyImageCropRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SandboxTinyImageProcessResult> {
    throwIfAborted(options.signal);
    const header = this.validateImage(request.data, request.mimeType);
    assertPositiveInteger(request.width, "width");
    assertPositiveInteger(request.height, "height");
    assertNonNegativeInteger(request.x, "x");
    assertNonNegativeInteger(request.y, "y");
    if (request.x + request.width > header.width || request.y + request.height > header.height) {
      throw invalidArgument("Crop rectangle must stay inside the image");
    }
    const result = await this.runImageTask(
      {
        op: "crop",
        data: request.data,
        mimeType: request.mimeType,
        x: request.x,
        y: request.y,
        width: request.width,
        height: request.height,
      },
      options.signal,
    );
    return this.validateProcessResult(result, request.mimeType, request.width, request.height);
  }

  async resize(
    request: SandboxTinyImageResizeRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SandboxTinyImageProcessResult> {
    throwIfAborted(options.signal);
    const header = this.validateImage(request.data, request.mimeType);
    const specified = [request.width, request.height, request.scale].filter(
      (value) => value !== undefined,
    ).length;
    if (specified !== 1) {
      throw invalidArgument("resize requires exactly one of width, height, or scale");
    }
    let targetWidth: number;
    let targetHeight: number;
    if (request.width !== undefined) {
      assertPositiveInteger(request.width, "width");
      targetWidth = request.width;
      targetHeight = Math.max(1, Math.round((header.height * request.width) / header.width));
    } else if (request.height !== undefined) {
      assertPositiveInteger(request.height, "height");
      targetHeight = request.height;
      targetWidth = Math.max(1, Math.round((header.width * request.height) / header.height));
    } else {
      const scale = request.scale as number;
      if (!Number.isFinite(scale) || scale <= 0) {
        throw invalidArgument("scale must be a positive finite number");
      }
      targetWidth = Math.max(1, Math.round(header.width * scale));
      targetHeight = Math.max(1, Math.round(header.height * scale));
    }
    assertTargetWithinLimits(targetWidth, targetHeight);
    const result = await this.runImageTask(
      {
        op: "resize",
        data: request.data,
        mimeType: request.mimeType,
        width: targetWidth,
        height: targetHeight,
      },
      options.signal,
    );
    return this.validateProcessResult(result, request.mimeType, targetWidth, targetHeight);
  }

  async ocr(
    request: SandboxTinyImageOcrRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SandboxTinyImageOcrResult> {
    throwIfAborted(options.signal);
    const header = this.validateImage(request.data, request.mimeType);
    const region = request.region ?? {
      x: 0,
      y: 0,
      width: header.width,
      height: header.height,
    };
    assertNonNegativeInteger(region.x, "region.x");
    assertNonNegativeInteger(region.y, "region.y");
    assertPositiveInteger(region.width, "region.width");
    assertPositiveInteger(region.height, "region.height");
    if (region.x + region.width > header.width || region.y + region.height > header.height) {
      throw invalidArgument("OCR region must stay inside the image");
    }
    const scale = request.scale ?? 1;
    if (!Number.isFinite(scale) || scale <= 0 || scale > 4) {
      throw invalidArgument("scale must be a finite number in (0, 4]");
    }
    const scaledWidth = Math.max(1, Math.round(region.width * scale));
    const scaledHeight = Math.max(1, Math.round(region.height * scale));
    assertTargetWithinLimits(scaledWidth, scaledHeight);
    let value: { lines: SandboxTinyImageOcrLine[]; width: number; height: number };
    try {
      const result = await sharedTinyImageWorkerClient().request(
        {
          op: "ocr",
          data: request.data,
          mimeType: request.mimeType,
          region,
          scale,
          tier: this.getOcrModelTier() === "tiny" ? "tiny" : "small",
        },
        { signal: options.signal },
      );
      value = parseWorkerOcrResult(result);
    } catch (error) {
      throw normalizePortError(error, "TINY_IMAGE_OCR_FAILED");
    }
    const width = value.width;
    const height = value.height;
    if (width !== header.width || height !== header.height) {
      throw tinyImageError(
        "TINY_IMAGE_OCR_FAILED",
        "OCR result dimensions do not match the source image",
      );
    }
    if (value.lines.length > TINY_IMAGE_MAX_OCR_LINES) {
      throw tinyImageError(
        "TINY_IMAGE_TOO_LARGE",
        `OCR returned more than ${TINY_IMAGE_MAX_OCR_LINES} lines`,
      );
    }
    const lines = value.lines.map((line) => {
      const x = clampInt(line.box.x, 0, width);
      const y = clampInt(line.box.y, 0, height);
      const right = clampInt(line.box.x + line.box.width, 0, width);
      const bottom = clampInt(line.box.y + line.box.height, 0, height);
      return {
        text: line.text,
        box: { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) },
        confidence: Number.isFinite(line.confidence)
          ? Math.max(0, Math.min(1, line.confidence))
          : 0,
      };
    });
    lines.sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
    const text = lines.map((line) => line.text).join("\n");
    if (text.length > TINY_IMAGE_MAX_OCR_TEXT_LENGTH) {
      throw tinyImageError(
        "TINY_IMAGE_TOO_LARGE",
        `OCR text exceeds ${TINY_IMAGE_MAX_OCR_TEXT_LENGTH} characters`,
      );
    }
    return { text, lines, width, height };
  }

  async icons(
    request: SandboxTinyImageIconsRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SandboxTinyImageIconsResult> {
    throwIfAborted(options.signal);
    const header = this.validateImage(request.data, request.mimeType);
    let value: { icons: SandboxTinyImageIcon[]; width: number; height: number };
    try {
      const result = await sharedTinyImageWorkerClient().request(
        {
          op: "icons",
          data: request.data,
          mimeType: request.mimeType,
        },
        { signal: options.signal },
      );
      value = parseWorkerIconsResult(result);
    } catch (error) {
      throw normalizePortError(error, "TINY_IMAGE_PROCESSING_FAILED");
    }
    const width = value.width;
    const height = value.height;
    if (width !== header.width || height !== header.height) {
      throw tinyImageError(
        "TINY_IMAGE_PROCESSING_FAILED",
        "Icon detection result dimensions do not match the source image",
      );
    }
    if (value.icons.length > TINY_IMAGE_MAX_ICONS) {
      throw tinyImageError(
        "TINY_IMAGE_TOO_LARGE",
        `Icon detection returned more than ${TINY_IMAGE_MAX_ICONS} icons`,
      );
    }
    const icons = value.icons.map((icon) => {
      const x = clampInt(icon.box.x, 0, width);
      const y = clampInt(icon.box.y, 0, height);
      const right = clampInt(icon.box.x + icon.box.width, 0, width);
      const bottom = clampInt(icon.box.y + icon.box.height, 0, height);
      return {
        label: icon.label,
        box: { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) },
      };
    });
    icons.sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
    return { icons, width, height };
  }

  private validateImage(
    data: Uint8Array,
    mimeType: string,
  ): ReturnType<typeof parseTinyImageHeader> {
    if (!(data instanceof Uint8Array)) {
      throw invalidArgument("Image data must be a Uint8Array");
    }
    if (!ALLOWED_MIME.has(mimeType as TinyImageMimeType)) {
      throw invalidArgument(`Unsupported image mime type: ${String(mimeType)}`);
    }
    const header = parseTinyImageHeader(data);
    if (header.mimeType !== mimeType) {
      throw invalidArgument(`Image data is ${header.mimeType}, not ${String(mimeType)}`);
    }
    return header;
  }

  private async runImageTask(
    input:
      | {
          op: "crop";
          data: Uint8Array;
          mimeType: TinyImageMimeType;
          x: number;
          y: number;
          width: number;
          height: number;
        }
      | {
          op: "resize";
          data: Uint8Array;
          mimeType: TinyImageMimeType;
          width: number;
          height: number;
        },
    signal: AbortSignal | undefined,
  ): Promise<Extract<Awaited<TinyImageWorkerClientRequest>, { kind: "image" }>> {
    try {
      const result = await sharedTinyImageWorkerClient().request(input, { signal });
      if (result.kind !== "image") {
        throw tinyImageError("TINY_IMAGE_PROCESSING_FAILED", "Unexpected worker response");
      }
      return result;
    } catch (error) {
      throw normalizePortError(error, "TINY_IMAGE_PROCESSING_FAILED");
    }
  }

  private validateProcessResult(
    result: { data: Uint8Array; mimeType: TinyImageMimeType; width: number; height: number },
    expectedMime: TinyImageMimeType,
    expectedWidth: number,
    expectedHeight: number,
  ): SandboxTinyImageProcessResult {
    if (!(result.data instanceof Uint8Array) || result.data.byteLength === 0) {
      throw tinyImageError("TINY_IMAGE_PROCESSING_FAILED", "Image processing returned no data");
    }
    const header = parseTinyImageHeader(result.data);
    if (
      result.mimeType !== expectedMime ||
      header.mimeType !== expectedMime ||
      result.width !== header.width ||
      result.height !== header.height ||
      header.width !== expectedWidth ||
      header.height !== expectedHeight
    ) {
      throw tinyImageError(
        "TINY_IMAGE_PROCESSING_FAILED",
        "Processed image does not match the requested format or dimensions",
      );
    }
    return {
      data: result.data,
      mimeType: header.mimeType,
      width: header.width,
      height: header.height,
    };
  }
}

type TinyImageWorkerClientRequest = ReturnType<
  ReturnType<typeof sharedTinyImageWorkerClient>["request"]
>; // Promise<ResponseValue>

function parseWorkerOcrResult(value: unknown): {
  lines: SandboxTinyImageOcrLine[];
  width: number;
  height: number;
} {
  if (!value || typeof value !== "object") {
    throw tinyImageError("TINY_IMAGE_OCR_FAILED", "Unexpected worker response for OCR");
  }
  const record = value as { kind?: unknown; lines?: unknown; width?: unknown; height?: unknown };
  if (
    record.kind !== "ocr" ||
    !Array.isArray(record.lines) ||
    !Number.isInteger(record.width) ||
    !Number.isInteger(record.height) ||
    (record.width as number) < 1 ||
    (record.height as number) < 1
  ) {
    throw tinyImageError("TINY_IMAGE_OCR_FAILED", "OCR worker response is malformed");
  }
  const lines: SandboxTinyImageOcrLine[] = [];
  for (const item of record.lines) {
    if (!item || typeof item !== "object") {
      throw tinyImageError("TINY_IMAGE_OCR_FAILED", "OCR worker returned an invalid line");
    }
    const line = item as { text?: unknown; box?: unknown; confidence?: unknown };
    const box = line.box as { x?: unknown; y?: unknown; width?: unknown; height?: unknown } | null;
    if (
      typeof line.text !== "string" ||
      typeof line.confidence !== "number" ||
      !Number.isFinite(line.confidence) ||
      !box ||
      typeof box !== "object" ||
      !Number.isInteger(box.x) ||
      !Number.isInteger(box.y) ||
      !Number.isInteger(box.width) ||
      !Number.isInteger(box.height) ||
      (box.x as number) < 0 ||
      (box.y as number) < 0 ||
      (box.width as number) < 0 ||
      (box.height as number) < 0
    ) {
      throw tinyImageError("TINY_IMAGE_OCR_FAILED", "OCR worker returned an invalid line");
    }
    lines.push({
      text: line.text,
      box: {
        x: box.x as number,
        y: box.y as number,
        width: box.width as number,
        height: box.height as number,
      },
      confidence: line.confidence,
    });
  }
  return {
    lines,
    width: record.width as number,
    height: record.height as number,
  };
}

function parseWorkerIconsResult(value: unknown): {
  icons: SandboxTinyImageIcon[];
  width: number;
  height: number;
} {
  if (!value || typeof value !== "object") {
    throw tinyImageError("TINY_IMAGE_PROCESSING_FAILED", "Unexpected worker response for icons");
  }
  const record = value as { kind?: unknown; icons?: unknown; width?: unknown; height?: unknown };
  if (
    record.kind !== "icons" ||
    !Array.isArray(record.icons) ||
    !Number.isInteger(record.width) ||
    !Number.isInteger(record.height) ||
    (record.width as number) < 1 ||
    (record.height as number) < 1
  ) {
    throw tinyImageError(
      "TINY_IMAGE_PROCESSING_FAILED",
      "Icon detection worker response is malformed",
    );
  }
  const icons: SandboxTinyImageIcon[] = [];
  for (const item of record.icons) {
    if (!item || typeof item !== "object") {
      throw tinyImageError(
        "TINY_IMAGE_PROCESSING_FAILED",
        "Icon detection returned an invalid icon",
      );
    }
    const icon = item as { label?: unknown; box?: unknown };
    const box = icon.box as { x?: unknown; y?: unknown; width?: unknown; height?: unknown } | null;
    if (
      typeof icon.label !== "string" ||
      !box ||
      typeof box !== "object" ||
      !Number.isInteger(box.x) ||
      !Number.isInteger(box.y) ||
      !Number.isInteger(box.width) ||
      !Number.isInteger(box.height) ||
      (box.x as number) < 0 ||
      (box.y as number) < 0 ||
      (box.width as number) < 0 ||
      (box.height as number) < 0
    ) {
      throw tinyImageError(
        "TINY_IMAGE_PROCESSING_FAILED",
        "Icon detection returned an invalid icon",
      );
    }
    icons.push({
      label: icon.label,
      box: {
        x: box.x as number,
        y: box.y as number,
        width: box.width as number,
        height: box.height as number,
      },
    });
  }
  return {
    icons,
    width: record.width as number,
    height: record.height as number,
  };
}

function normalizePortError(
  error: unknown,
  fallbackCode: "TINY_IMAGE_PROCESSING_FAILED" | "TINY_IMAGE_OCR_FAILED",
): SandboxTinyImagePortError {
  if (error instanceof SandboxTinyImagePortError) return error;
  return tinyImageError(
    fallbackCode,
    error instanceof Error ? error.message : String(error),
    error,
  );
}

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw invalidArgument(`${label} must be a positive integer`);
  }
}

function assertNonNegativeInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw invalidArgument(`${label} must be a non-negative integer`);
  }
}

function assertTargetWithinLimits(width: number, height: number): void {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > TINY_IMAGE_MAX_DIMENSION ||
    height > TINY_IMAGE_MAX_DIMENSION ||
    width * height > TINY_IMAGE_MAX_PIXELS
  ) {
    throw tinyImageError(
      "TINY_IMAGE_TOO_LARGE",
      `Output dimensions ${width}x${height} exceed the supported limit`,
    );
  }
  assertTinyImageDimensions(width, height);
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function invalidArgument(message: string): SandboxTinyImagePortError {
  return tinyImageError("TINY_IMAGE_INVALID_ARGUMENT", message);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw new SandboxTinyImagePortError({
    code: "TINY_IMAGE_PROCESSING_FAILED",
    message: "TinyImage operation was cancelled",
    name: "AbortError",
  });
}
