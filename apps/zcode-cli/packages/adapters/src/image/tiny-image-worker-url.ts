import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** 必须与 cli/scripts/tiny-image-worker-bundle.mjs 的文件名一致。 */
export const TINY_IMAGE_WORKER_BUNDLE_NAME = "tiny-image-worker.cjs";
/** adapters tsc 出盘的引导入口 sibling 文件名。 */
export const TINY_IMAGE_WORKER_SOURCE_NAME = "tiny-image-worker-launcher.js";
/** 必须与 SEA asset 名一致。 */
export const TINY_IMAGE_WORKER_SEA_ASSET_NAME = "tiny-image-worker";

const TEST_WORKER_RELATIVE_FROM_SOURCE = "../../dist/image/tiny-image-worker-launcher.js";

export interface TinyImageWorkerUrlInput {
  metaUrl?: string;
  argv1?: string;
  bundledExists?: (absolutePath: string) => boolean;
  seaWorkerPath?: string;
}

export function resolveTinyImageWorkerUrl(input: TinyImageWorkerUrlInput = {}): URL {
  const metaUrl =
    typeof input.metaUrl === "string" && input.metaUrl.length > 0 ? input.metaUrl : undefined;
  const exists = input.bundledExists ?? existsSync;
  if (metaUrl?.endsWith(".ts")) {
    const launcher = new URL(TEST_WORKER_RELATIVE_FROM_SOURCE, metaUrl);
    if (exists(fileURLToPath(launcher))) return launcher;
    throw new Error(`Tiny image worker entry is missing (${TINY_IMAGE_WORKER_SOURCE_NAME})`);
  }
  for (const candidate of bundledWorkerCandidates(metaUrl, input.argv1)) {
    if (exists(candidate)) return pathToFileURL(candidate);
  }
  if (typeof input.seaWorkerPath === "string" && input.seaWorkerPath.length > 0) {
    return pathToFileURL(input.seaWorkerPath);
  }
  if (metaUrl) {
    const launcher = new URL(`./${TINY_IMAGE_WORKER_SOURCE_NAME}`, metaUrl);
    if (exists(fileURLToPath(launcher))) return launcher;
  }
  throw new Error(`Tiny image worker entry is missing (${TINY_IMAGE_WORKER_BUNDLE_NAME})`);
}

export function tinyImageWorkerUrl(): URL {
  const located = readBundledTinyImageWorkerUrl();
  if (located) return located;
  return resolveTinyImageWorkerUrl({
    metaUrl: typeof import.meta.url === "string" ? import.meta.url : undefined,
    argv1: process.argv[1],
    seaWorkerPath: materializeSeaTinyImageWorker(),
  });
}

function readBundledTinyImageWorkerUrl(): URL | undefined {
  const locator = (globalThis as { __zcodeTinyImageWorkerUrl?: unknown }).__zcodeTinyImageWorkerUrl;
  if (typeof locator !== "function") return undefined;
  let located: unknown;
  try {
    located = locator();
  } catch (error) {
    throw new Error(
      `Tiny image worker entry is unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (located instanceof URL) return located;
  if (typeof located === "string" && located.length > 0) return new URL(located);
  throw new Error("Tiny image worker locator returned an invalid value");
}

function bundledWorkerCandidates(metaUrl: string | undefined, argv1: string | undefined): string[] {
  const candidates: string[] = [];
  if (typeof argv1 === "string" && argv1.length > 0) {
    candidates.push(join(dirname(resolve(argv1)), TINY_IMAGE_WORKER_BUNDLE_NAME));
  }
  if (metaUrl?.startsWith("file:")) {
    try {
      candidates.push(join(dirname(fileURLToPath(metaUrl)), TINY_IMAGE_WORKER_BUNDLE_NAME));
    } catch {
      // CJS 下 import.meta.url 可能不完整，忽略后走 argv / SEA。
    }
  }
  return candidates;
}

function materializeSeaTinyImageWorker(): string | undefined {
  try {
    const href =
      typeof import.meta.url === "string" && import.meta.url.length > 0
        ? import.meta.url
        : pathToFileURL(join(tmpdir(), "tiny-image-worker-require.js")).href;
    const sea = createRequire(href)("node:sea") as {
      isSea?: () => boolean;
      getRawAsset?: (name: string) => ArrayBuffer;
    };
    if (typeof sea.isSea !== "function" || !sea.isSea()) return undefined;
    if (typeof sea.getRawAsset !== "function") return undefined;
    // 每进程独享目录：发布更新或多进程时绝不复用磁盘上旧版本的 worker 文件。
    const raw = sea.getRawAsset(TINY_IMAGE_WORKER_SEA_ASSET_NAME);
    if (!raw || raw.byteLength === 0) return undefined;
    const dir = mkdtempSync(join(tmpdir(), "zcode-tiny-image-worker-"));
    const dest = join(dir, TINY_IMAGE_WORKER_BUNDLE_NAME);
    writeFileSync(dest, Buffer.from(raw));
    return dest;
  } catch {
    return undefined;
  }
}
