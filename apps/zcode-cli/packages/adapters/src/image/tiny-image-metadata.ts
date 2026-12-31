import { SandboxTinyImagePortError, type TinyImageMimeType } from "@zcode/contracts";

export const TINY_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
export const TINY_IMAGE_MAX_DIMENSION = 8192;
export const TINY_IMAGE_MAX_PIXELS = 16_000_000;
export const TINY_IMAGE_MAX_OCR_LINES = 2000;
export const TINY_IMAGE_MAX_OCR_TEXT_LENGTH = 200_000;
export const TINY_IMAGE_MAX_ICONS = 200;

export interface TinyImageHeader {
  mimeType: TinyImageMimeType;
  width: number;
  height: number;
  byteLength: number;
}

export function tinyImageError(
  code: ConstructorParameters<typeof SandboxTinyImagePortError>[0]["code"],
  message: string,
  cause?: unknown,
): SandboxTinyImagePortError {
  return new SandboxTinyImagePortError({ code, message, cause });
}

export function assertTinyImageDimensions(width: number, height: number): void {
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
      `Image dimensions ${width}x${height} exceed the supported limit (max ${TINY_IMAGE_MAX_DIMENSION} per side, ${TINY_IMAGE_MAX_PIXELS} pixels)`,
    );
  }
}

export function parseTinyImageHeader(data: Uint8Array): TinyImageHeader {
  if (data.byteLength === 0) {
    throw tinyImageError("TINY_IMAGE_INVALID_DATA", "Image data is empty");
  }
  if (data.byteLength > TINY_IMAGE_MAX_BYTES) {
    throw tinyImageError(
      "TINY_IMAGE_TOO_LARGE",
      `Image data exceeds ${TINY_IMAGE_MAX_BYTES} bytes`,
    );
  }
  const detected = detectContainer(data);
  if (!detected) {
    throw tinyImageError(
      "TINY_IMAGE_UNSUPPORTED_FORMAT",
      "TinyImage supports PNG, JPEG, and WebP only",
    );
  }
  const { mimeType, width, height } = parseDimensions(data, detected);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw tinyImageError("TINY_IMAGE_INVALID_DATA", `Invalid ${mimeType} dimensions`);
  }
  assertTinyImageDimensions(width, height);
  return { mimeType, width, height, byteLength: data.byteLength };
}

type Container = "png" | "jpeg" | "webp";

function detectContainer(data: Uint8Array): Container | undefined {
  if (
    data.byteLength >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return "png";
  }
  if (data.byteLength >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return "jpeg";
  }
  if (data.byteLength >= 12 && ascii(data, 0, 4) === "RIFF" && ascii(data, 8, 4) === "WEBP") {
    return "webp";
  }
  return undefined;
}

function parseDimensions(
  data: Uint8Array,
  container: Container,
): { mimeType: TinyImageMimeType; width: number; height: number } {
  if (container === "png") return { mimeType: "image/png", ...parsePng(data) };
  if (container === "jpeg") return { mimeType: "image/jpeg", ...parseJpeg(data) };
  return { mimeType: "image/webp", ...parseWebp(data) };
}

function parsePng(data: Uint8Array): { width: number; height: number } {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.byteLength < 33 || view.getUint32(8) !== 13 || ascii(data, 12, 4) !== "IHDR") {
    throw tinyImageError("TINY_IMAGE_INVALID_DATA", "Invalid PNG header");
  }
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

function parseJpeg(data: Uint8Array): { width: number; height: number } {
  let offset = 2;
  while (offset + 3 < data.byteLength) {
    if (data[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    let marker = data[offset + 1] ?? 0;
    while (marker === 0xff && offset + 2 < data.byteLength) {
      offset += 1;
      marker = data[offset + 1] ?? 0;
    }
    offset += 2;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > data.byteLength) break;
    const length = ((data[offset] ?? 0) << 8) | (data[offset + 1] ?? 0);
    if (length < 2 || offset + length > data.byteLength) {
      throw tinyImageError("TINY_IMAGE_INVALID_DATA", "Truncated JPEG segment");
    }
    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (length < 7) {
        throw tinyImageError("TINY_IMAGE_INVALID_DATA", "Invalid JPEG frame header");
      }
      const height = ((data[offset + 3] ?? 0) << 8) | (data[offset + 4] ?? 0);
      const width = ((data[offset + 5] ?? 0) << 8) | (data[offset + 6] ?? 0);
      return { width, height };
    }
    offset += length;
  }
  throw tinyImageError("TINY_IMAGE_INVALID_DATA", "JPEG dimensions not found");
}

function parseWebp(data: Uint8Array): { width: number; height: number } {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.byteLength < 20) {
    throw tinyImageError("TINY_IMAGE_INVALID_DATA", "Truncated WebP data");
  }
  const riffEnd = 8 + view.getUint32(4, true);
  if (riffEnd > data.byteLength) {
    throw tinyImageError("TINY_IMAGE_INVALID_DATA", "Truncated WebP container");
  }
  const chunk = ascii(data, 12, 4);
  const chunkSize = view.getUint32(16, true);
  const payload = 20;
  if (payload + chunkSize > data.byteLength) {
    throw tinyImageError("TINY_IMAGE_INVALID_DATA", "Truncated WebP chunk");
  }
  if (chunk === "VP8X") {
    if (chunkSize < 10) throw tinyImageError("TINY_IMAGE_INVALID_DATA", "Invalid WebP VP8X chunk");
    const width = 1 + (data[payload + 4]! | (data[payload + 5]! << 8) | (data[payload + 6]! << 16));
    const height =
      1 + (data[payload + 7]! | (data[payload + 8]! << 8) | (data[payload + 9]! << 16));
    return { width, height };
  }
  if (chunk === "VP8 ") {
    if (
      chunkSize < 10 ||
      data[payload + 3] !== 0x9d ||
      data[payload + 4] !== 0x01 ||
      data[payload + 5] !== 0x2a
    ) {
      throw tinyImageError("TINY_IMAGE_INVALID_DATA", "Invalid WebP VP8 frame header");
    }
    const width = view.getUint16(payload + 6, true) & 0x3fff;
    const height = view.getUint16(payload + 8, true) & 0x3fff;
    return { width, height };
  }
  if (chunk === "VP8L") {
    if (chunkSize < 5 || data[payload] !== 0x2f) {
      throw tinyImageError("TINY_IMAGE_INVALID_DATA", "Invalid WebP VP8L header");
    }
    const bits = view.getUint32(payload + 1, true);
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >> 14) & 0x3fff) + 1,
    };
  }
  throw tinyImageError("TINY_IMAGE_INVALID_DATA", "Unsupported WebP chunk layout");
}

function ascii(data: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i += 1) out += String.fromCharCode(data[offset + i] ?? 0);
  return out;
}
