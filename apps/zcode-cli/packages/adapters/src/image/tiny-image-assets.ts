import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type TinyImageOcrModelTier = "tiny" | "small";

export interface TinyImageOcrModelAssets {
  detectionPath: string;
  recognitionPath: string;
  dictionaryPath: string;
  detectionBytes: Uint8Array;
  recognitionBytes: Uint8Array;
  dictionaryText: string;
}

export interface TinyImageWorkerAssets {
  ocrModels: Record<TinyImageOcrModelTier, TinyImageOcrModelAssets>;
  ortGlueText: string;
  ortWasmBytes: Uint8Array;
  webpDecodeWasm: Uint8Array;
  webpEncodeWasm: Uint8Array;
  webpEncodeSimdWasm: Uint8Array;
}

/** 源码/未打包运行：从仓库内置的 PP-OCRv6 资产读取；打包构建会用虚拟资产模块替换本文件。 */
export async function loadTinyImageWorkerAssets(): Promise<TinyImageWorkerAssets> {
  const require = createRequire(import.meta.url);
  const ortEntry = require.resolve("onnxruntime-web/wasm");
  const ortDist = dirname(ortEntry);
  const webpRoot = dirname(require.resolve("@jsquash/webp/package.json"));
  const assetDir = fileURLToPath(new URL("../../assets/ppocrv6/", import.meta.url));
  const readModel = (
    tier: TinyImageOcrModelTier,
  ): TinyImageOcrModelAssets => {
    const prefix = `embedded://ocr/${tier}/`;
    return {
      detectionPath: `${prefix}detection.onnx`,
      recognitionPath: `${prefix}recognition.onnx`,
      dictionaryPath: `${prefix}dictionary.txt`,
      detectionBytes: new Uint8Array(readFileSync(join(assetDir, `${tier}_det.onnx`))),
      recognitionBytes: new Uint8Array(readFileSync(join(assetDir, `${tier}_rec.onnx`))),
      dictionaryText: readFileSync(join(assetDir, `${tier}_dict.txt`), "utf8"),
    };
  };
  return {
    ocrModels: { tiny: readModel("tiny"), small: readModel("small") },
    ortGlueText: readFileSync(join(ortDist, "ort-wasm-simd-threaded.mjs"), "utf8"),
    ortWasmBytes: new Uint8Array(readFileSync(join(ortDist, "ort-wasm-simd-threaded.wasm"))),
    webpDecodeWasm: new Uint8Array(readFileSync(join(webpRoot, "codec/dec/webp_dec.wasm"))),
    webpEncodeWasm: new Uint8Array(readFileSync(join(webpRoot, "codec/enc/webp_enc.wasm"))),
    webpEncodeSimdWasm: new Uint8Array(
      readFileSync(join(webpRoot, "codec/enc/webp_enc_simd.wasm")),
    ),
  };
}
