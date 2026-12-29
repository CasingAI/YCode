import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import models from "@gutenye/ocr-models/node";

export const TINY_IMAGE_MODEL_DETECTION_PATH = "embedded://ocr/detection.onnx";
export const TINY_IMAGE_MODEL_RECOGNITION_PATH = "embedded://ocr/recognition.onnx";
export const TINY_IMAGE_MODEL_DICTIONARY_PATH = "embedded://ocr/dictionary.txt";

export interface TinyImageWorkerAssets {
  detectionPath: string;
  recognitionPath: string;
  dictionaryPath: string;
  detectionBytes: Uint8Array;
  recognitionBytes: Uint8Array;
  dictionaryText: string;
  ortGlueText: string;
  ortWasmBytes: Uint8Array;
  webpDecodeWasm: Uint8Array;
  webpEncodeWasm: Uint8Array;
  webpEncodeSimdWasm: Uint8Array;
}

/** 源码/未打包运行：直接从已安装依赖读取资产；打包构建会用虚拟资产模块替换本文件。 */
export async function loadTinyImageWorkerAssets(): Promise<TinyImageWorkerAssets> {
  const require = createRequire(import.meta.url);
  const ortEntry = require.resolve("onnxruntime-web/wasm");
  const ortDist = dirname(ortEntry);
  const webpRoot = dirname(require.resolve("@jsquash/webp/package.json"));
  const ortGlueText = readFileSync(join(ortDist, "ort-wasm-simd-threaded.mjs"), "utf8");
  return {
    detectionPath: models.detectionPath,
    recognitionPath: models.recognitionPath,
    dictionaryPath: models.dictionaryPath,
    detectionBytes: new Uint8Array(readFileSync(models.detectionPath)),
    recognitionBytes: new Uint8Array(readFileSync(models.recognitionPath)),
    dictionaryText: readFileSync(models.dictionaryPath, "utf8"),
    ortGlueText,
    ortWasmBytes: new Uint8Array(readFileSync(join(ortDist, "ort-wasm-simd-threaded.wasm"))),
    webpDecodeWasm: new Uint8Array(readFileSync(join(webpRoot, "codec/dec/webp_dec.wasm"))),
    webpEncodeWasm: new Uint8Array(readFileSync(join(webpRoot, "codec/enc/webp_enc.wasm"))),
    webpEncodeSimdWasm: new Uint8Array(
      readFileSync(join(webpRoot, "codec/enc/webp_enc_simd.wasm")),
    ),
  };
}
