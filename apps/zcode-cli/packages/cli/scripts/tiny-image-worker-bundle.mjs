/**
 * 沙盒 TinyImage 图片工作线程的独立 CJS 产物（tiny-image-worker.cjs）。
 *
 * 主 bundle 是单文件 CJS，不能依赖 adapters 源码目录或 node_modules 里的模型文件。
 * 这里把 OCR 模型、字典、ONNX Runtime 胶水与 WASM、WebP 编解码 WASM 全部内嵌进
 * 单个 worker 脚本，运行时只靠 Node 内置模块启动。见 docs/specs/sandbox-tiny-image.md。
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { build } from "esbuild";

/** 必须与 adapters/src/image/tiny-image-worker-url.ts 的文件名一致。 */
export const TINY_IMAGE_WORKER_BUNDLE_NAME = "tiny-image-worker.cjs";
/** 必须与 build-sea.mjs 的 asset 名一致。 */
export const TINY_IMAGE_WORKER_SEA_ASSET_NAME = "tiny-image-worker";

/**
 * 注入主 bundle 顶部：定位同级 tiny-image-worker.cjs。
 * SEA 首次使用时为当前进程建独立临时目录并写入本进程内嵌的 worker，绝不按固定路径复用旧文件。
 * 缺资产时显式抛错，不静默回退到其他执行路径。
 */
export const TINY_IMAGE_WORKER_BANNER = `
function __zcodeTinyImageWorkerUrl() {
  if (__zcodeTinyImageWorkerUrl.cached) return __zcodeTinyImageWorkerUrl.cached;
  var path = require("node:path");
  var url = require("node:url");
  var fs = require("node:fs");
  var sea;
  try { sea = require("node:sea"); } catch (error) { sea = undefined; }
  if (sea && typeof sea.isSea === "function" && sea.isSea()) {
    var os = require("node:os");
    var bytes = sea.getRawAsset("${TINY_IMAGE_WORKER_SEA_ASSET_NAME}");
    if (!bytes || typeof bytes.byteLength !== "number" || bytes.byteLength === 0) {
      throw new Error("Tiny image worker SEA asset is missing: ${TINY_IMAGE_WORKER_SEA_ASSET_NAME}");
    }
    var base = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-tiny-image-worker-"));
    var seaWorker = path.join(base, "${TINY_IMAGE_WORKER_BUNDLE_NAME}");
    fs.writeFileSync(seaWorker, Buffer.from(bytes));
    __zcodeTinyImageWorkerUrl.cached = url.pathToFileURL(seaWorker);
    return __zcodeTinyImageWorkerUrl.cached;
  }
  var sibling = path.join(__dirname, "${TINY_IMAGE_WORKER_BUNDLE_NAME}");
  if (!fs.existsSync(sibling)) {
    throw new Error("Tiny image worker entry is missing: " + sibling);
  }
  __zcodeTinyImageWorkerUrl.cached = url.pathToFileURL(sibling);
  return __zcodeTinyImageWorkerUrl.cached;
}
globalThis.__zcodeTinyImageWorkerUrl = __zcodeTinyImageWorkerUrl;
`;

export function tinyImageWorkerOutfile(cliDirectory) {
  return resolve(cliDirectory, "dist", TINY_IMAGE_WORKER_BUNDLE_NAME);
}

function resolveTinyImageAssets(cliDirectory) {
  const requireFromAdapters = createRequire(resolve(cliDirectory, "../adapters/package.json"));
  const modelsDir = resolve(cliDirectory, "../adapters/assets/ppocrv6");
  const ortDist = dirname(requireFromAdapters.resolve("onnxruntime-web/wasm"));
  const webpRoot = dirname(requireFromAdapters.resolve("@jsquash/webp/package.json"));
  return {
    tinyDetectionBytes: resolve(modelsDir, "tiny_det.onnx"),
    tinyRecognitionBytes: resolve(modelsDir, "tiny_rec.onnx"),
    tinyDictionaryText: resolve(modelsDir, "tiny_dict.txt"),
    smallDetectionBytes: resolve(modelsDir, "small_det.onnx"),
    smallRecognitionBytes: resolve(modelsDir, "small_rec.onnx"),
    smallDictionaryText: resolve(modelsDir, "small_dict.txt"),
    ortGlueText: resolve(ortDist, "ort-wasm-simd-threaded.mjs"),
    ortWasmBytes: resolve(ortDist, "ort-wasm-simd-threaded.wasm"),
    webpDecodeWasm: resolve(webpRoot, "codec/dec/webp_dec.wasm"),
    webpEncodeWasm: resolve(webpRoot, "codec/enc/webp_enc.wasm"),
    webpEncodeSimdWasm: resolve(webpRoot, "codec/enc/webp_enc_simd.wasm"),
  };
}

function createTinyImageAssetsPlugin(assetFiles) {
  const namespace = "tiny-image-embedded";
  const loaded = new Map();
  return {
    name: "tiny-image-embedded-assets",
    setup(builder) {
      builder.onResolve({ filter: /^\.\/tiny-image-assets\.js$/ }, (args) => {
        if (args.importer.replaceAll("\\", "/").endsWith("/tiny-image-worker.ts")) {
          return { path: "tiny-image-assets", namespace: "tiny-image-assets-module" };
        }
        return undefined;
      });
      builder.onLoad({ filter: /.*/, namespace: "tiny-image-assets-module" }, () => ({
        contents: `
import tinyDetectionBytes from "embedded:tinyDetectionBytes";
import tinyRecognitionBytes from "embedded:tinyRecognitionBytes";
import tinyDictionaryText from "embedded:tinyDictionaryText";
import smallDetectionBytes from "embedded:smallDetectionBytes";
import smallRecognitionBytes from "embedded:smallRecognitionBytes";
import smallDictionaryText from "embedded:smallDictionaryText";
import ortGlueText from "embedded:ortGlueText";
import ortWasmBytes from "embedded:ortWasmBytes";
import webpDecodeWasm from "embedded:webpDecodeWasm";
import webpEncodeWasm from "embedded:webpEncodeWasm";
import webpEncodeSimdWasm from "embedded:webpEncodeSimdWasm";

export async function loadTinyImageWorkerAssets() {
  return {
    ocrModels: {
      tiny: {
        detectionPath: "embedded://ocr/tiny/detection.onnx",
        recognitionPath: "embedded://ocr/tiny/recognition.onnx",
        dictionaryPath: "embedded://ocr/tiny/dictionary.txt",
        detectionBytes: tinyDetectionBytes,
        recognitionBytes: tinyRecognitionBytes,
        dictionaryText: tinyDictionaryText,
      },
      small: {
        detectionPath: "embedded://ocr/small/detection.onnx",
        recognitionPath: "embedded://ocr/small/recognition.onnx",
        dictionaryPath: "embedded://ocr/small/dictionary.txt",
        detectionBytes: smallDetectionBytes,
        recognitionBytes: smallRecognitionBytes,
        dictionaryText: smallDictionaryText,
      },
    },
    ortGlueText,
    ortWasmBytes,
    webpDecodeWasm,
    webpEncodeWasm,
    webpEncodeSimdWasm,
  };
}
`,
        resolveDir: process.cwd(),
      }));
      builder.onResolve({ filter: /^embedded:/ }, (args) => ({
        path: args.path.slice("embedded:".length),
        namespace,
      }));
      builder.onLoad({ filter: /.*/, namespace }, (args) => {
        const file = assetFiles[args.path];
        if (!file) throw new Error(`Unknown embedded TinyImage asset: ${args.path}`);
        if (
          args.path === "tinyDictionaryText" ||
          args.path === "smallDictionaryText" ||
          args.path === "ortGlueText"
        ) {
          return { contents: readFileSync(file, "utf8"), loader: "text" };
        }
        if (!loaded.has(args.path)) loaded.set(args.path, readFileSync(file));
        return { contents: loaded.get(args.path), loader: "binary" };
      });
    },
  };
}

export async function buildTinyImageWorker({
  cliDirectory,
  minify = false,
  sourcemap = false,
} = {}) {
  const outfile = tinyImageWorkerOutfile(cliDirectory);
  const assets = resolveTinyImageAssets(cliDirectory);
  await build({
    bundle: true,
    entryPoints: [resolve(cliDirectory, "../adapters/src/image/tiny-image-worker.ts")],
    outfile,
    format: "cjs",
    platform: "node",
    target: "node22",
    minify,
    keepNames: minify,
    sourcemap,
    legalComments: "none",
    logLevel: "info",
    define: {
      // 依赖里几处 import.meta.url 只用于默认定位外部资源；本 worker 的模型与 WASM 全部内嵌，
      // 运行时由 worker 显式初始化，给一个稳定 URL 避免 CJS 下空对象告警。
      "import.meta.url": '"file:///tiny-image-worker.cjs"',
    },
    plugins: [createTinyImageAssetsPlugin(assets)],
  });
  return outfile;
}
