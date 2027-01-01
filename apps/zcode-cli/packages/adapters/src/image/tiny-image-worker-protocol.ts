import type {
  SandboxTinyImageErrorCode,
  SandboxTinyImageIcon,
  SandboxTinyImageOcrLine,
  TinyImageMimeType,
} from "@zcode/contracts";

export interface TinyImageWorkerRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type TinyImageWorkerRequest =
  | {
      id: number;
      op: "crop";
      data: Uint8Array;
      mimeType: TinyImageMimeType;
      x: number;
      y: number;
      width: number;
      height: number;
    }
  | {
      id: number;
      op: "resize";
      data: Uint8Array;
      mimeType: TinyImageMimeType;
      width: number;
      height: number;
    }
  | {
      id: number;
      op: "ocr";
      data: Uint8Array;
      mimeType: TinyImageMimeType;
      region?: TinyImageWorkerRegion;
      scale: number;
      /** 本次识别使用的 PP-OCRv6 模型档位；由端口在发起时读取当前偏好。 */
      tier: "tiny" | "small";
    }
  | {
      id: number;
      op: "icons";
      data: Uint8Array;
      mimeType: TinyImageMimeType;
    };

export type TinyImageWorkerResponse =
  | {
      id: number;
      ok: true;
      value:
        | {
            kind: "image";
            data: Uint8Array;
            mimeType: TinyImageMimeType;
            width: number;
            height: number;
          }
        | {
            kind: "ocr";
            lines: SandboxTinyImageOcrLine[];
            width: number;
            height: number;
          }
        | {
            kind: "icons";
            icons: SandboxTinyImageIcon[];
            width: number;
            height: number;
          };
    }
  | {
      id: number;
      ok: false;
      error: { code: SandboxTinyImageErrorCode; message: string; name?: string };
    };

export function isTinyImageWorkerResponse(value: unknown): value is TinyImageWorkerResponse {
  if (!value || typeof value !== "object") return false;
  const record = value as { id?: unknown; ok?: unknown };
  return typeof record.id === "number" && typeof record.ok === "boolean";
}
