/**
 * NDJSON 帧解析器（docs/specs/long-conversation-performance.md 传输治理）。
 *
 * 背景：两端曾经都是字符串拼接 + 反复 indexOf/slice，单个超大帧会让
 * O(n²) 收帧把 Host 事件循环同步阻塞。这里改为字节段队列 + 单次顺序扫描：
 * - 每段字节只扫描一次（只找 LF，0x0A 不会出现在多字节 UTF-8 序列内部）；
 * - 完整行只组装一次后再解码，跨块多字节字符不会乱码；
 * - 已消费的字节段立即丢弃，不做整段缓冲的反复拷贝；
 * - 单行超过物理上限时抛错，避免无界内存增长。
 *
 * 共享层保持运行环境中立：只用 Uint8Array / TextDecoder / TextEncoder，
 * Buffer 作为 Uint8Array 的子类型可被直接接受。解析器只剥 `\n`，
 * 并额外剥掉行尾单个 `\r`（兼容 CRLF）；其余空白交给调用方处理。
 */

export const NDJSON_FRAME_TOO_LARGE_CODE = "NDJSON_FRAME_TOO_LARGE";

/** 默认单行物理上限：1 MiB。 */
export const DEFAULT_NDJSON_MAX_LINE_BYTES = 1024 * 1024;

/**
 * 单行超过上限时抛出。错误只带字节数与上限，不携带行内容，
 * 避免把大帧内容写进日志或错误链。
 */
export class NdjsonFrameTooLargeError extends Error {
  readonly code = NDJSON_FRAME_TOO_LARGE_CODE;
  readonly actualBytes: number;
  readonly maxBytes: number;

  constructor(actualBytes: number, maxBytes: number) {
    super(`NDJSON frame too large: ${actualBytes} bytes exceeds limit of ${maxBytes} bytes`);
    this.name = "NdjsonFrameTooLargeError";
    this.actualBytes = actualBytes;
    this.maxBytes = maxBytes;
  }
}

const LF = 0x0a;
const CR = 0x0d;

export class NdjsonLineFramer {
  /** 尚未遇到 LF 的字节段，按到达顺序排列；每段只被扫描一次。 */
  private segments: Uint8Array[] = [];
  private pendingByteLength = 0;
  private readonly maxLineBytes: number;
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();

  constructor(maxLineBytes: number = DEFAULT_NDJSON_MAX_LINE_BYTES) {
    if (!Number.isFinite(maxLineBytes) || maxLineBytes <= 0) {
      throw new Error(
        `NdjsonLineFramer maxLineBytes must be a positive number, got ${maxLineBytes}`,
      );
    }
    this.maxLineBytes = Math.floor(maxLineBytes);
  }

  /** 当前未完成行累计的字节数。 */
  get pendingBytes(): number {
    return this.pendingByteLength;
  }

  /**
   * 增量喂入数据，返回本次新完成的所有行（不含结尾 `\n`，行尾单个 `\r` 已剥离）。
   * 连续 `\n` 会产生空字符串行，由调用方决定是否跳过。
   * 未完成行字节数超过上限时抛 {@link NdjsonFrameTooLargeError}。
   */
  push(chunk: Buffer | Uint8Array | string): string[] {
    const incoming: Uint8Array = typeof chunk === "string" ? this.encoder.encode(chunk) : chunk;
    const lines: string[] = [];
    let cursor = 0;

    while (cursor < incoming.length) {
      const lfIndex = incoming.indexOf(LF, cursor);
      if (lfIndex === -1) {
        const remaining = incoming.subarray(cursor);
        const totalBytes = this.pendingByteLength + remaining.length;
        if (totalBytes > this.maxLineBytes) {
          throw new NdjsonFrameTooLargeError(totalBytes, this.maxLineBytes);
        }
        if (remaining.length > 0) {
          this.segments.push(remaining);
          this.pendingByteLength = totalBytes;
        }
        break;
      }

      const prefixBytes = lfIndex - cursor;
      const lineBytes = this.pendingByteLength + prefixBytes;
      if (lineBytes > this.maxLineBytes) {
        throw new NdjsonFrameTooLargeError(lineBytes, this.maxLineBytes);
      }

      lines.push(this.completeLine(incoming.subarray(cursor, lfIndex), lineBytes));
      cursor = lfIndex + 1;
    }

    return lines;
  }

  /**
   * EOF 时返回剩余的未完成行（没有换行结尾的尾帧）；没有剩余字节时返回 null。
   * 尾帧同样沿用“剥离行尾单个 `\r`”的语义。
   */
  flushTrailing(): string | null {
    if (this.pendingByteLength === 0) {
      return null;
    }
    const line = this.decodeAssembled(this.pendingByteLength);
    return stripTrailingCr(line);
  }

  /**
   * 组装并解码一行。incomingPrefix 是本块中该行已扫描到的字节，
   * segments 为空时直接解码视图，避免无谓拷贝。
   */
  private completeLine(incomingPrefix: Uint8Array, lineBytes: number): string {
    if (lineBytes === 0) {
      return "";
    }
    const decoded =
      this.segments.length === 0
        ? this.decoder.decode(incomingPrefix)
        : this.decodeAssembled(lineBytes, incomingPrefix);
    return stripTrailingCr(decoded);
  }

  /** 把已排队段 + 最后一块前缀组装成一段字节后解码，并清空待处理状态。 */
  private decodeAssembled(lineBytes: number, incomingPrefix?: Uint8Array): string {
    const assembled = new Uint8Array(lineBytes);
    let offset = 0;
    for (const segment of this.segments) {
      assembled.set(segment, offset);
      offset += segment.length;
    }
    if (incomingPrefix && incomingPrefix.length > 0) {
      assembled.set(incomingPrefix, offset);
    }
    this.segments = [];
    this.pendingByteLength = 0;
    return this.decoder.decode(assembled);
  }
}

function stripTrailingCr(line: string): string {
  return line.length > 0 && line.charCodeAt(line.length - 1) === CR ? line.slice(0, -1) : line;
}
