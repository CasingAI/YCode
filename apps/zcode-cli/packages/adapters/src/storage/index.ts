// Storage adapters - EventStore, ArtifactStore, MemoryStore implementations

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type {
  ImageAttachmentPathPrimeRequest,
  MediaAttachmentPathPrimeRequest,
  MediaAttachmentPathEnsureRequest,
  MediaAttachmentPathResult,
  ToolBinaryArtifactWriteRequest,
  ToolArtifactStorePort,
  ToolArtifactReadRequest,
  ToolArtifactReadResult,
  ToolArtifactStatRequest,
  ToolArtifactStatResult,
  ToolArtifactWriteRequest,
  ToolArtifactWriteResult,
  ToolBinaryArtifactReadResult,
} from "@zcode/contracts";
import { maybeThrowStorageFsFault } from "./fs-fault-injection.js";

export * from "./session-store.js";
export {
  dismissSessionStorageWarning,
  isSessionStorageWarningDismissed,
  scanSessionStorageUsage,
  type SessionStorageCategoryUsage,
  type SessionStorageUsageScan,
  type SessionStorageUsageScanOptions,
} from "./session-storage-usage.js";

// 内存 event store 实现已下沉到 @zcode/contracts，
// 这里保持 `@zcode/adapters/storage` 的导出路径不变，避免调用方改 import。
export {
  InMemorySessionEventStore,
  createInMemorySessionEventStore,
  type InMemorySessionEventStoreOptions,
} from "@zcode/contracts";

export interface NodeToolArtifactStoreOptions {
  imageCacheRootDir: string;
  pdfCacheRootDir?: string;
  /** Legacy Zcode root; retained for reading existing zcode-artifact URIs. */
  rootDir: string;
  /** New YCode root used for all writes and ycode-artifact reads. */
  ycodeRootDir: string;
  videoCacheRootDir: string;
  /**
   * 会话目录枚举入口（默认 readdir）。仅测试注入以计数/伪造目录内容；
   * 生产不得替换，语义必须与 readdir 一致（含错误抛出）。
   */
  listSessionDir?: (sessionDir: string) => Promise<string[]>;
}

/** 恢复读取作用域内的会话目录索引态（见 runWithArtifactReadScope）。 */
interface ArtifactReadScopeState {
  /** sessionDir → 目录文件名集合（插入序 = readdir 序，保证重复匹配语义不变）。 */
  indexes: Map<string, Set<string>>;
  /** sessionDir → exact miss 刷新单飞；settle 即删，不缓存刷新结果本身。 */
  refreshFlights: Map<string, Promise<void>>;
}

export class NodeToolArtifactStore implements ToolArtifactStorePort {
  private readonly imageCacheRootDir: string;
  private readonly pdfCacheRootDir: string;
  private readonly rootDir: string;
  private readonly ycodeRootDir: string;
  private readonly videoCacheRootDir: string;
  private readonly listSessionDir: (sessionDir: string) => Promise<string[]>;
  private readonly mediaAttachmentPathFlights = new Map<
    string,
    Promise<MediaAttachmentPathResult>
  >();
  /**
   * 恢复读取作用域（docs/specs/cold-resume-material-dedup.md）。AsyncLocalStorage
   * 让作用域沿 readArtifact 调用链自动传播（含摘要聚合的 8 worker 并发），
   * 中间纯函数层不需要透传 scope 参数；作用域结束索引整体释放，不做跨代次缓存。
   */
  private readonly artifactReadScope = new AsyncLocalStorage<ArtifactReadScopeState>();

  constructor(options: NodeToolArtifactStoreOptions) {
    this.imageCacheRootDir = options.imageCacheRootDir;
    this.rootDir = options.rootDir;
    this.ycodeRootDir = options.ycodeRootDir;
    this.pdfCacheRootDir = options.pdfCacheRootDir ?? join(dirname(options.rootDir), "pdf-cache");
    this.videoCacheRootDir = options.videoCacheRootDir;
    this.listSessionDir = options.listSessionDir ?? readdir;
  }

  runWithArtifactReadScope<T>(work: () => Promise<T>): Promise<T> {
    return this.artifactReadScope.run({ indexes: new Map(), refreshFlights: new Map() }, work);
  }

  async writeToolResultArtifact(
    request: ToolArtifactWriteRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ToolArtifactWriteResult> {
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("Tool artifact write cancelled");
    }

    const artifactId = `tool-result-${crypto.randomUUID()}`;
    const contentType = request.contentType ?? "application/json";
    const extension = extensionForContentType(contentType);
    const sessionDir = join(this.ycodeRootDir, sanitizePathSegment(request.sessionId));
    const fileName = `${sanitizePathSegment(String(request.toolCallId))}-${artifactId}${extension}`;
    const path = join(sessionDir, fileName);

    maybeThrowStorageFsFault({ operation: "mkdir", path: sessionDir });
    await mkdir(sessionDir, { recursive: true });
    maybeThrowStorageFsFault({ operation: "writeFile", path });
    await writeFile(path, request.content, "utf8");
    this.indexWrittenArtifact(sessionDir, fileName);

    return {
      id: artifactId,
      uri: buildArtifactUri("ycode-artifact:", request.sessionId, artifactId),
      path,
      bytes: Buffer.byteLength(request.content, "utf8"),
      contentType,
      createdAt: new Date(),
    };
  }

  async writeToolResultBinaryArtifact(
    request: ToolBinaryArtifactWriteRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ToolArtifactWriteResult> {
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("Tool binary artifact write cancelled");
    }

    const artifactId = `tool-result-${crypto.randomUUID()}`;
    const extension = normalizeArtifactExtension(
      request.extension ?? extensionForBinaryContentType(request.contentType),
    );
    const sessionDir = join(this.ycodeRootDir, sanitizePathSegment(request.sessionId));
    const fileName = `${sanitizePathSegment(String(request.toolCallId))}-${artifactId}${extension}`;
    const path = join(sessionDir, fileName);
    const content = Buffer.from(request.content);

    maybeThrowStorageFsFault({ operation: "mkdir", path: sessionDir });
    await mkdir(sessionDir, { recursive: true });
    maybeThrowStorageFsFault({ operation: "writeFile", path });
    await writeFile(path, content);
    this.indexWrittenArtifact(sessionDir, fileName);

    return {
      id: artifactId,
      uri: buildArtifactUri("ycode-artifact:", request.sessionId, artifactId),
      path,
      bytes: content.byteLength,
      contentType: request.contentType,
      createdAt: new Date(),
    };
  }

  async readToolResultArtifact(
    request: ToolArtifactReadRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ToolArtifactReadResult> {
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("Tool artifact read cancelled");
    }

    const { path, contentType, bytes } = await this.readArtifactFile(request.uri);
    const content = isTextArtifactContentType(contentType)
      ? bytes.toString("utf8")
      : bytes.toString("base64");
    return {
      uri: request.uri,
      path,
      content,
      bytes: bytes.byteLength,
      contentType,
    };
  }

  /**
   * 直接读取原始字节，供 v4 分块查询和查看器使用，避免编解码改变内容。
   * contentType 仍按文件名推断，仅作兜底。
   */
  async readToolResultBinaryArtifact(
    request: ToolArtifactReadRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ToolBinaryArtifactReadResult> {
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("Tool artifact read cancelled");
    }
    const { path, contentType, bytes } = await this.readArtifactFile(request.uri);
    return { uri: request.uri, path, bytes: new Uint8Array(bytes), contentType };
  }

  /** 两条读回共用的定位 + 读文件：uri → 会话目录里含 artifactId 的那个文件。 */
  private async readArtifactFile(
    uri: string,
  ): Promise<{ path: string; contentType: string; bytes: Buffer }> {
    const { artifactId, sessionId, scheme } = parseArtifactUri(uri);
    const sessionDir = join(this.rootForScheme(scheme), sanitizePathSegment(sessionId));
    const scope = this.artifactReadScope.getStore();
    if (!scope) {
      const fileName = await this.locateByEnumeration(sessionDir, artifactId, uri);
      const path = join(sessionDir, fileName);
      return { path, contentType: contentTypeForFileName(fileName), bytes: await readFile(path) };
    }
    const fileName = await this.locateArtifact(scope, sessionDir, artifactId, uri);
    const path = join(sessionDir, fileName);
    return {
      path,
      contentType: contentTypeForFileName(fileName),
      bytes: await this.readScopedFile(scope, sessionDir, artifactId, uri, path),
    };
  }

  /** 无作用域时的定位：逐条枚举（与历史行为一致，每次 read/stat 都枚举目录）。 */
  private async locateByEnumeration(
    sessionDir: string,
    artifactId: string,
    uri: string,
  ): Promise<string> {
    const entries = await this.listSessionDir(sessionDir);
    const fileName = entries.find((entry) => entry.includes(artifactId));
    if (!fileName) {
      throw new Error(`Tool artifact not found: ${uri}`);
    }
    return fileName;
  }

  /**
   * 作用域内定位：同目录首读建一次索引；未命中按 exact miss 刷新一次再找
   * （恢复期间新写入的产物因此可见）。Set 插入序 = 枚举序，重复匹配取第一个
   * 的语义与逐条 readdir 基线一致。
   */
  private async locateArtifact(
    scope: ArtifactReadScopeState,
    sessionDir: string,
    artifactId: string,
    uri: string,
  ): Promise<string> {
    let entries = scope.indexes.get(sessionDir);
    if (!entries) {
      entries = await this.enumerateSessionDir(sessionDir);
      scope.indexes.set(sessionDir, entries);
    }
    let fileName = findArtifactFileName(entries, artifactId);
    if (fileName) return fileName;
    await this.refreshSessionDirIndex(scope, sessionDir);
    const refreshed = scope.indexes.get(sessionDir);
    fileName = refreshed ? findArtifactFileName(refreshed, artifactId) : undefined;
    if (!fileName) {
      throw new Error(`Tool artifact not found: ${uri}`);
    }
    return fileName;
  }

  /**
   * 索引命中但文件已被删除（恢复期间外部清理）：刷新一次索引重试定位，
   * 保持 "not found" 错误语义与逐条枚举基线一致，不把过期索引泄漏成裸 ENOENT。
   */
  private async readScopedFile(
    scope: ArtifactReadScopeState,
    sessionDir: string,
    artifactId: string,
    uri: string,
    path: string,
  ): Promise<Buffer> {
    try {
      return await readFile(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await this.refreshSessionDirIndex(scope, sessionDir);
      const refreshed = scope.indexes.get(sessionDir);
      const fileName = refreshed ? findArtifactFileName(refreshed, artifactId) : undefined;
      if (!fileName) {
        throw new Error(`Tool artifact not found: ${uri}`, { cause: error });
      }
      return readFile(join(sessionDir, fileName));
    }
  }

  /** exact miss 刷新单飞：并发 miss 共享同一次枚举，settle 即删，不缓存刷新本身。 */
  private refreshSessionDirIndex(scope: ArtifactReadScopeState, sessionDir: string): Promise<void> {
    const existing = scope.refreshFlights.get(sessionDir);
    if (existing) return existing;
    const flight = this.enumerateSessionDir(sessionDir)
      .then((entries) => {
        scope.indexes.set(sessionDir, entries);
      })
      .finally(() => {
        if (scope.refreshFlights.get(sessionDir) === flight) {
          scope.refreshFlights.delete(sessionDir);
        }
      });
    scope.refreshFlights.set(sessionDir, flight);
    return flight;
  }

  private enumerateSessionDir(sessionDir: string): Promise<Set<string>> {
    return this.listSessionDir(sessionDir).then((entries) => new Set(entries));
  }

  /** 作用域内写入后同步进索引：写后立读不触发 exact miss 刷新。 */
  private indexWrittenArtifact(sessionDir: string, fileName: string): void {
    const entries = this.artifactReadScope.getStore()?.indexes.get(sessionDir);
    if (entries) entries.add(fileName);
  }

  private rootForScheme(scheme: "zcode-artifact:" | "ycode-artifact:"): string {
    return scheme === "zcode-artifact:" ? this.rootDir : this.ycodeRootDir;
  }

  async statToolResultArtifact(
    request: ToolArtifactStatRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ToolArtifactStatResult> {
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("Tool artifact stat cancelled");
    }
    const { artifactId, sessionId, scheme } = parseArtifactUri(request.uri);
    const sessionDir = join(this.rootForScheme(scheme), sanitizePathSegment(sessionId));
    const scope = this.artifactReadScope.getStore();
    const fileName = scope
      ? await this.locateArtifact(scope, sessionDir, artifactId, request.uri)
      : await this.locateByEnumeration(sessionDir, artifactId, request.uri);
    const path = join(sessionDir, fileName);
    const artifactStat = await stat(path);
    return {
      uri: request.uri,
      bytes: artifactStat.size,
      contentType: contentTypeForFileName(fileName),
      path,
      mtimeMs: artifactStat.mtimeMs,
    };
  }

  primeImageAttachmentPath(
    request: ImageAttachmentPathPrimeRequest,
  ): Promise<MediaAttachmentPathResult> {
    return this.primeMediaAttachmentPath(request);
  }

  primeMediaAttachmentPath(
    request: MediaAttachmentPathPrimeRequest,
  ): Promise<MediaAttachmentPathResult> {
    return this.runMediaAttachmentPathFlight(request.uri, () =>
      this.writeDerivedMediaAttachment(request.uri, request.mediaType, Buffer.from(request.bytes)),
    );
  }

  ensureMediaAttachmentPath(
    request: MediaAttachmentPathEnsureRequest,
  ): Promise<MediaAttachmentPathResult> {
    return this.runMediaAttachmentPathFlight(request.uri, async () => {
      const requestedPath = derivedMediaAttachmentPath(
        this.imageCacheRootDir,
        this.pdfCacheRootDir,
        this.videoCacheRootDir,
        request.uri,
        request.mediaType,
      );
      if (!requestedPath) return { status: "unsupported" };
      if (await isRegularFile(requestedPath)) return { status: "ready", path: requestedPath };

      const artifact = await this.readToolResultArtifact({ uri: request.uri });
      const decoded = decodeMediaDataUrlArtifact(
        artifact.content,
        request.uri,
        mediaKindForContentType(request.mediaType)!,
      );
      if (mediaKindForContentType(decoded.mediaType) === "pdf" && !isPdfBytes(decoded.bytes)) {
        throw new Error(`Media attachment artifact is not a PDF: ${request.uri}`);
      }
      return this.writeDerivedMediaAttachment(request.uri, decoded.mediaType, decoded.bytes);
    });
  }

  private runMediaAttachmentPathFlight(
    uri: string,
    materialize: () => Promise<MediaAttachmentPathResult>,
  ): Promise<MediaAttachmentPathResult> {
    const inFlight = this.mediaAttachmentPathFlights.get(uri);
    if (inFlight) return inFlight;

    // paste 落盘与紧随其后的发送会并发进入物化；URI 级 singleflight
    // 保证发送等待同一写任务，不会对同一派生媒体重复落盘。
    let flight!: Promise<MediaAttachmentPathResult>;
    flight = materialize().finally(() => {
      if (this.mediaAttachmentPathFlights.get(uri) === flight) {
        this.mediaAttachmentPathFlights.delete(uri);
      }
    });
    this.mediaAttachmentPathFlights.set(uri, flight);
    return flight;
  }

  private async writeDerivedMediaAttachment(
    uri: string,
    mediaType: string,
    bytes: Buffer,
  ): Promise<MediaAttachmentPathResult> {
    const path = derivedMediaAttachmentPath(
      this.imageCacheRootDir,
      this.pdfCacheRootDir,
      this.videoCacheRootDir,
      uri,
      mediaType,
    );
    // 既有媒体处理链可接收派生缓存无法命名的格式。
    // 派生 path 是增强信息，不支持该 MIME 时应跳过，不能阻断原 media/base64 请求。
    if (!path) return { status: "unsupported" };
    if (await isRegularFile(path)) return { status: "ready", path };

    const sessionDir = dirname(path);
    const temporaryPath = `${path}.tmp-${randomUUID()}`;
    maybeThrowStorageFsFault({ operation: "mkdir", path: sessionDir });
    await mkdir(sessionDir, { recursive: true });
    try {
      maybeThrowStorageFsFault({ operation: "writeFile", path: temporaryPath });
      await writeFile(temporaryPath, bytes);
      maybeThrowStorageFsFault({ operation: "rename", path });
      await rename(temporaryPath, path);
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
    return { status: "ready", path };
  }
}

export function createNodeToolArtifactStore(
  options: NodeToolArtifactStoreOptions,
): ToolArtifactStorePort {
  return new NodeToolArtifactStore(options);
}

function sanitizePathSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "unknown";
}

/** 与逐条枚举基线同序的匹配：首个文件名包含 artifactId 的条目。 */
function findArtifactFileName(entries: Set<string>, artifactId: string): string | undefined {
  for (const entry of entries) {
    if (entry.includes(artifactId)) return entry;
  }
  return undefined;
}

function extensionForContentType(contentType: string): string {
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  switch (mime) {
    case "text/plain":
      return ".txt";
    case "text/markdown":
      return ".md";
    case "application/json":
      return ".json";
    case "image/png":
      return ".png";
    case "image/jpeg":
    case "image/jpg":
      return ".jpg";
    case "image/gif":
      return ".gif";
    case "image/webp":
      return ".webp";
    case "application/pdf":
      return ".pdf";
    default:
      return ".json";
  }
}

function extensionForBinaryContentType(contentType: string): string {
  const extension = extensionForContentType(contentType);
  return extension === ".json" && !contentType.toLowerCase().includes("json") ? ".bin" : extension;
}

function normalizeArtifactExtension(extension: string): string {
  const withDot = extension.startsWith(".") ? extension : `.${extension}`;
  const sanitized = withDot
    .replace(/[^a-zA-Z0-9.]/g, "")
    .slice(0, 16)
    .toLowerCase();
  return /^\.[a-z0-9]+$/.test(sanitized) ? sanitized : ".bin";
}

function contentTypeForFileName(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".txt")) return "text/plain";
  if (lower.endsWith(".md")) return "text/markdown";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".bin")) return "application/octet-stream";
  // dwf 产物按原扩展名落盘（`extension` 入参），推断表补齐它们。文本类给 text/*
  // （utf8 读回正确），办公文件与 svg 之外的未知二进制一律 octet-stream——**绝不**再让一个
  // 不认识的扩展名落到 application/json 走 utf8（那正是读回损坏的根因）。
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
  if (lower.endsWith(".csv")) return "text/csv";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  // 文本写入的默认扩展名就是 .json（extensionForContentType 的 default），所以既有文件全部
  // 落在上面的分支里；到这里的只有按原扩展名落盘的二进制产物（.xlsx / .docx / .pptx …）。
  if (lower.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

function isTextArtifactContentType(contentType: string): boolean {
  return contentType === "application/json" || contentType.startsWith("text/");
}

function isPdfBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  );
}

type DerivedMediaKind = "image" | "video" | "pdf";

function derivedMediaAttachmentPath(
  imageCacheRootDir: string,
  pdfCacheRootDir: string,
  videoCacheRootDir: string,
  uri: string,
  mediaType: string,
): string | undefined {
  const { sessionId, scheme } = parseArtifactUri(uri);
  const kind = mediaKindForContentType(mediaType);
  const extension = extensionForDerivedMediaContentType(mediaType);
  if (!kind || !extension) return undefined;
  const cacheRootDir =
    kind === "image" ? imageCacheRootDir : kind === "video" ? videoCacheRootDir : pdfCacheRootDir;
  const uriHash = createHash("sha256").update(uri).digest("hex").slice(0, 32);
  const schemePrefix = scheme === "zcode-artifact:" ? "zcode" : "ycode";
  return join(
    cacheRootDir,
    sanitizePathSegment(`${schemePrefix}-${sessionId}`),
    `${kind}-${uriHash}${extension}`,
  );
}

function mediaKindForContentType(mediaType: string): DerivedMediaKind | undefined {
  const normalized = mediaType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (normalized.startsWith("image/")) return "image";
  if (normalized.startsWith("video/")) return "video";
  if (normalized === "application/pdf") return "pdf";
  return undefined;
}

function extensionForDerivedMediaContentType(mediaType: string): string | undefined {
  const normalized = mediaType.split(";")[0]?.trim().toLowerCase();
  switch (normalized) {
    case "image/png":
      return ".png";
    case "image/jpeg":
    case "image/jpg":
      return ".jpg";
    case "image/gif":
      return ".gif";
    case "image/webp":
      return ".webp";
    case "video/mp4":
      return ".mp4";
    case "video/quicktime":
      return ".mov";
    case "video/webm":
      return ".webm";
    case "video/x-matroska":
      return ".mkv";
    case "video/x-m4v":
      return ".m4v";
    case "video/x-msvideo":
      return ".avi";
    case "application/pdf":
      return ".pdf";
    default:
      return undefined;
  }
}

function decodeMediaDataUrlArtifact(
  content: string,
  uri: string,
  expectedKind: DerivedMediaKind,
): { bytes: Buffer; mediaType: string } {
  const commaIndex = content.indexOf(",");
  const headerParts =
    content.slice(0, "data:".length).toLowerCase() === "data:" && commaIndex >= 0
      ? content.slice("data:".length, commaIndex).split(";")
      : [];
  const mediaType = headerParts.shift()?.trim();
  if (
    mediaKindForContentType(mediaType ?? "") !== expectedKind ||
    headerParts.at(-1)?.trim().toLowerCase() !== "base64" ||
    commaIndex < 0
  ) {
    throw new Error(`Media attachment artifact is not a base64 ${expectedKind} data URL: ${uri}`);
  }
  const bytes = Buffer.from(content.slice(commaIndex + 1), "base64");
  if (bytes.byteLength === 0) {
    throw new Error(`Media attachment artifact is empty: ${uri}`);
  }
  return { bytes, mediaType: mediaType! };
}

async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function buildArtifactUri(
  scheme: "zcode-artifact:" | "ycode-artifact:",
  sessionId: string,
  artifactId: string,
): string {
  return `${scheme}//${encodeURIComponent(sessionId)}/${encodeURIComponent(artifactId)}`;
}

function parseArtifactUri(uri: string): {
  artifactId: string;
  scheme: "zcode-artifact:" | "ycode-artifact:";
  sessionId: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch (error) {
    throw new Error(`Invalid tool artifact URI: ${uri}`, {
      cause: error instanceof Error ? error : undefined,
    });
  }

  if (parsed.protocol !== "zcode-artifact:" && parsed.protocol !== "ycode-artifact:") {
    throw new Error(`Unsupported tool artifact URI: ${uri}`);
  }

  const encodedSessionId = uri.slice(uri.indexOf("//") + 2).split("/", 1)[0] ?? "";
  let sessionId: string;
  let artifactId: string;
  try {
    sessionId = decodeURIComponent(encodedSessionId);
    artifactId = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
  } catch (error) {
    throw new Error(`Invalid tool artifact URI: ${uri}`, {
      cause: error instanceof Error ? error : undefined,
    });
  }
  if (!sessionId || !artifactId) {
    throw new Error(`Invalid tool artifact URI: ${uri}`);
  }

  return { artifactId, scheme: parsed.protocol, sessionId };
}
export * from "./workspace-hook-trust-store.js";
