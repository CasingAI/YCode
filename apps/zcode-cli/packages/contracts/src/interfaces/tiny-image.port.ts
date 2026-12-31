export type TinyImageMimeType = "image/png" | "image/jpeg" | "image/webp";

export type SandboxTinyImageErrorCode =
  | "TINY_IMAGE_INVALID_ARGUMENT"
  | "TINY_IMAGE_INVALID_DATA"
  | "TINY_IMAGE_UNSUPPORTED_FORMAT"
  | "TINY_IMAGE_TOO_LARGE"
  | "TINY_IMAGE_PROCESSING_FAILED"
  | "TINY_IMAGE_OCR_FAILED"
  | "TINY_IMAGE_NO_HOST";

export interface SandboxTinyImagePortErrorDetails {
  code: SandboxTinyImageErrorCode;
  message: string;
  cause?: unknown;
  name?: string;
}

export class SandboxTinyImagePortError extends Error {
  readonly code: SandboxTinyImageErrorCode;
  override readonly cause?: unknown;

  constructor(details: SandboxTinyImagePortErrorDetails) {
    super(details.message);
    this.name = details.name ?? "SandboxTinyImagePortError";
    this.code = details.code;
    this.cause = details.cause;
  }
}

export interface SandboxTinyImageInspectResult {
  mimeType: TinyImageMimeType;
  width: number;
  height: number;
  byteLength: number;
}

export interface SandboxTinyImageCropRequest {
  data: Uint8Array;
  mimeType: TinyImageMimeType;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SandboxTinyImageResizeRequest {
  data: Uint8Array;
  mimeType: TinyImageMimeType;
  width?: number;
  height?: number;
  scale?: number;
}

export interface SandboxTinyImageProcessResult {
  data: Uint8Array;
  mimeType: TinyImageMimeType;
  width: number;
  height: number;
}

export interface SandboxTinyImageRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SandboxTinyImageOcrRequest {
  data: Uint8Array;
  mimeType: TinyImageMimeType;
  region?: SandboxTinyImageRegion;
  scale?: number;
}

export interface SandboxTinyImageOcrLine {
  text: string;
  box: SandboxTinyImageRegion;
  confidence: number;
}

export interface SandboxTinyImageOcrResult {
  text: string;
  lines: SandboxTinyImageOcrLine[];
  width: number;
  height: number;
}

export interface SandboxTinyImageIcon {
  label: string;
  box: SandboxTinyImageRegion;
}

export interface SandboxTinyImageIconsRequest {
  data: Uint8Array;
  mimeType: TinyImageMimeType;
}

export interface SandboxTinyImageIconsResult {
  icons: SandboxTinyImageIcon[];
  width: number;
  height: number;
}

export interface SandboxTinyImagePort {
  inspect(
    request: { data: Uint8Array },
    options?: { signal?: AbortSignal },
  ): Promise<SandboxTinyImageInspectResult>;
  crop(
    request: SandboxTinyImageCropRequest,
    options?: { signal?: AbortSignal },
  ): Promise<SandboxTinyImageProcessResult>;
  resize(
    request: SandboxTinyImageResizeRequest,
    options?: { signal?: AbortSignal },
  ): Promise<SandboxTinyImageProcessResult>;
  ocr(
    request: SandboxTinyImageOcrRequest,
    options?: { signal?: AbortSignal },
  ): Promise<SandboxTinyImageOcrResult>;
  icons(
    request: SandboxTinyImageIconsRequest,
    options?: { signal?: AbortSignal },
  ): Promise<SandboxTinyImageIconsResult>;
}
