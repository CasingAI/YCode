// ============================================================
// TinyImage 宿主操作分发（主线程）
// ============================================================
// guest 已完成公开 API 的参数校验；这里复验跨线程参数形态与范围，
// 再调用 SandboxTinyImagePort。端口缺失显式报 TINY_IMAGE_NO_HOST，
// 不静默降级为假图片或空识别结果。

import {
  SandboxTinyImagePortError,
  type SandboxTinyImageIconsResult,
  type SandboxTinyImageInspectResult,
  type SandboxTinyImageOcrResult,
  type SandboxTinyImagePort,
  type SandboxTinyImageProcessResult,
  type SandboxTinyImageRegion,
  type SandboxTinyImageResizeRequest,
  type TinyImageMimeType,
} from "@zcode/contracts";
import { SandboxHostError, type HostArg } from "./host-args.js";
import type { SandboxHostOperation } from "./worker-protocol.js";

const ALLOWED_MIME_TYPES = new Set<TinyImageMimeType>(["image/png", "image/jpeg", "image/webp"]);

export type SandboxTinyImageHostOperation =
  | "tinyImage.inspect"
  | "tinyImage.crop"
  | "tinyImage.resize"
  | "tinyImage.ocr"
  | "tinyImage.icons";

export function isTinyImageHostOperation(
  op: SandboxHostOperation,
): op is SandboxTinyImageHostOperation {
  return op.startsWith("tinyImage.");
}

export async function runTinyImageOperation(
  port: SandboxTinyImagePort | undefined,
  op: SandboxTinyImageHostOperation,
  args: HostArg[],
  signal: AbortSignal,
): Promise<unknown> {
  if (!port) {
    throw new SandboxHostError("TINY_IMAGE_NO_HOST", "Sandbox TinyImage host is not configured");
  }
  try {
    switch (op) {
      case "tinyImage.inspect":
        return await runInspect(port, args, signal);
      case "tinyImage.crop":
        return await runCrop(port, args, signal);
      case "tinyImage.resize":
        return await runResize(port, args, signal);
      case "tinyImage.ocr":
        return await runOcr(port, args, signal);
      default:
        return await runIcons(port, args, signal);
    }
  } catch (error) {
    if (error instanceof SandboxHostError) throw error;
    if (error instanceof SandboxTinyImagePortError) {
      throw new SandboxHostError(error.code, error.message, error.name);
    }
    const code = op === "tinyImage.ocr" ? "TINY_IMAGE_OCR_FAILED" : "TINY_IMAGE_PROCESSING_FAILED";
    const message = error instanceof Error ? error.message : String(error);
    const name = error instanceof Error && error.name ? error.name : "Error";
    throw new SandboxHostError(code, message, name);
  }
}

async function runInspect(
  port: SandboxTinyImagePort,
  args: HostArg[],
  signal: AbortSignal,
): Promise<SandboxTinyImageInspectResult> {
  const data = requireBytes(args[0], "data");
  return await port.inspect({ data }, { signal });
}

async function runCrop(
  port: SandboxTinyImagePort,
  args: HostArg[],
  signal: AbortSignal,
): Promise<SandboxTinyImageProcessResult> {
  const data = requireBytes(args[0], "data");
  const mimeType = requireMimeType(args[1]);
  const x = requireInteger(args[2], "x", 0);
  const y = requireInteger(args[3], "y", 0);
  const width = requireInteger(args[4], "width", 1);
  const height = requireInteger(args[5], "height", 1);
  return await port.crop({ data, mimeType, x, y, width, height }, { signal });
}

async function runResize(
  port: SandboxTinyImagePort,
  args: HostArg[],
  signal: AbortSignal,
): Promise<SandboxTinyImageProcessResult> {
  const data = requireBytes(args[0], "data");
  const mimeType = requireMimeType(args[1]);
  const width = optionalInteger(args[2], "width", 1);
  const height = optionalInteger(args[3], "height", 1);
  const scale = optionalPositiveNumber(args[4], "scale");
  const provided = [width, height, scale].filter((value) => value !== undefined).length;
  if (provided !== 1) {
    throw invalidArgument("resize requires exactly one of width, height, or scale");
  }
  const request: SandboxTinyImageResizeRequest = {
    data,
    mimeType,
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    ...(scale === undefined ? {} : { scale }),
  };
  return await port.resize(request, { signal });
}

async function runOcr(
  port: SandboxTinyImagePort,
  args: HostArg[],
  signal: AbortSignal,
): Promise<SandboxTinyImageOcrResult> {
  const data = requireBytes(args[0], "data");
  const mimeType = requireMimeType(args[1]);
  const region = optionalRegion(args[2]);
  const scale = optionalScale(args[3]);
  return await port.ocr(
    {
      data,
      mimeType,
      ...(region === undefined ? {} : { region }),
      ...(scale === undefined ? {} : { scale }),
    },
    { signal },
  );
}

async function runIcons(
  port: SandboxTinyImagePort,
  args: HostArg[],
  signal: AbortSignal,
): Promise<SandboxTinyImageIconsResult> {
  const data = requireBytes(args[0], "data");
  const mimeType = requireMimeType(args[1]);
  return await port.icons({ data, mimeType }, { signal });
}

function requireBytes(arg: HostArg | undefined, label: string): Uint8Array {
  if (!arg || arg.kind !== "bytes") {
    throw invalidArgument(`${label} must be a Uint8Array`);
  }
  return arg.value;
}

function requireMimeType(arg: HostArg | undefined): TinyImageMimeType {
  if (!arg || arg.kind !== "string" || !ALLOWED_MIME_TYPES.has(arg.value as TinyImageMimeType)) {
    throw invalidArgument("mimeType must be image/png, image/jpeg, or image/webp");
  }
  return arg.value as TinyImageMimeType;
}

function requireInteger(arg: HostArg | undefined, label: string, min: number): number {
  if (!arg || arg.kind !== "number") {
    throw invalidArgument(`${label} must be a number`);
  }
  if (!Number.isInteger(arg.value) || arg.value < min) {
    throw invalidRange(`${label} must be an integer >= ${min}`);
  }
  return arg.value;
}

function optionalInteger(arg: HostArg | undefined, label: string, min: number): number | undefined {
  if (!arg || arg.kind === "undefined" || arg.kind === "null") return undefined;
  return requireInteger(arg, label, min);
}

function optionalPositiveNumber(arg: HostArg | undefined, label: string): number | undefined {
  if (!arg || arg.kind === "undefined" || arg.kind === "null") return undefined;
  if (arg.kind !== "number") throw invalidArgument(`${label} must be a number`);
  if (!Number.isFinite(arg.value) || arg.value <= 0) {
    throw invalidRange(`${label} must be a positive finite number`);
  }
  return arg.value;
}

function optionalRegion(arg: HostArg | undefined): SandboxTinyImageRegion | undefined {
  if (!arg || arg.kind === "undefined" || arg.kind === "null") return undefined;
  if (arg.kind !== "object") throw invalidArgument("region must be an object");
  const record = arg.value;
  return {
    x: requireObjectInteger(record.x, "region.x", 0),
    y: requireObjectInteger(record.y, "region.y", 0),
    width: requireObjectInteger(record.width, "region.width", 1),
    height: requireObjectInteger(record.height, "region.height", 1),
  };
}

function requireObjectInteger(value: unknown, label: string, min: number): number {
  if (typeof value !== "number") throw invalidArgument(`${label} must be a number`);
  if (!Number.isInteger(value) || value < min) {
    throw invalidRange(`${label} must be an integer >= ${min}`);
  }
  return value;
}

function optionalScale(arg: HostArg | undefined): number | undefined {
  if (!arg || arg.kind === "undefined" || arg.kind === "null") return undefined;
  if (arg.kind !== "number") throw invalidArgument("scale must be a number");
  if (!Number.isFinite(arg.value) || arg.value <= 0 || arg.value > 4) {
    throw invalidRange("scale must be in (0, 4]");
  }
  return arg.value;
}

function invalidArgument(message: string): SandboxHostError {
  return new SandboxHostError("TINY_IMAGE_INVALID_ARGUMENT", message, "TypeError");
}

function invalidRange(message: string): SandboxHostError {
  return new SandboxHostError("TINY_IMAGE_INVALID_ARGUMENT", message, "RangeError");
}
