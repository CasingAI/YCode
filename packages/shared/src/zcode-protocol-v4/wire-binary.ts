// V4 wire 的跨 Node/browser 二进制纯函数。独立成小模块，避免 codec 主文件
// 同时承载 schema、分片状态机和编码细节。
import { z } from "zod";

export const topicWireBase64Schema = z
  .string()
  .min(4)
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u);

export function crc32WireBytes(bytes: Uint8Array): string {
  let crc = 0xffffffff;
  for (let offset = 0; offset < bytes.byteLength; offset += 1) {
    crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ (bytes[offset] ?? 0)) & 0xff]!;
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0");
}

// 反射式 CRC32 查表：表项 i 即原逐位算法处理首个字节 i 后的内部状态，
// 逐字节 `(crc >>> 8) ^ TABLE[(crc ^ byte) & 0xff]` 与逐位循环数学等价。
const CRC32_TABLE = /* @__PURE__ */ (() => {
  const table = new Uint32Array(256);
  for (let value = 0; value < 256; value += 1) {
    let entry = value;
    for (let bit = 0; bit < 8; bit += 1) {
      entry = entry & 1 ? (entry >>> 1) ^ 0xedb88320 : entry >>> 1;
    }
    table[value] = entry;
  }
  return table;
})();

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function encodeWireBytesBase64(bytes: Uint8Array): string {
  const byteLength = bytes.byteLength;
  // Base64 全 ASCII：预分配输出槽位一次性 join，消除逐 16K block 的中间串拼接。
  // 有意 new Array(n) 预分配：所有槽位都会被写入，Array.from 的逐槽填充是纯开销。
  // eslint-disable-next-line unicorn/no-new-array
  const out = new Array<string>(4 * Math.ceil(byteLength / 3));
  let write = 0;
  for (let offset = 0; offset < byteLength; offset += 3) {
    const a = bytes[offset] ?? 0;
    const hasB = offset + 1 < byteLength;
    const hasC = offset + 2 < byteLength;
    const b = hasB ? (bytes[offset + 1] ?? 0) : 0;
    const c = hasC ? (bytes[offset + 2] ?? 0) : 0;
    out[write] = BASE64_ALPHABET[a >>> 2]!;
    out[write + 1] = BASE64_ALPHABET[((a & 0x03) << 4) | (b >>> 4)]!;
    out[write + 2] = hasB ? BASE64_ALPHABET[((b & 0x0f) << 2) | (c >>> 6)]! : "=";
    out[write + 3] = hasC ? BASE64_ALPHABET[c & 0x3f]! : "=";
    write += 4;
  }
  return out.join("");
}

// 反查表消除逐字符 indexOf（O(64)/字符）；zod 正则已保证输入字母表，>127 视为非法。
const BASE64_DECODE_TABLE = /* @__PURE__ */ (() => {
  const table = new Int8Array(128).fill(-1);
  for (let index = 0; index < BASE64_ALPHABET.length; index += 1) {
    table[BASE64_ALPHABET.charCodeAt(index)] = index;
  }
  return table;
})();

function decodeBase64Char(char: string | undefined): number {
  if (char === undefined) return -1;
  const code = char.charCodeAt(0);
  return code < 128 ? BASE64_DECODE_TABLE[code]! : -1;
}

export function decodeWireBase64(value: string): Uint8Array | null {
  if (!topicWireBase64Schema.safeParse(value).success) return null;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const output = new Uint8Array((value.length / 4) * 3 - padding);
  let writeOffset = 0;
  for (let offset = 0; offset < value.length; offset += 4) {
    const a = decodeBase64Char(value[offset]);
    const b = decodeBase64Char(value[offset + 1]);
    const c = value[offset + 2] === "=" ? 0 : decodeBase64Char(value[offset + 2]);
    const d = value[offset + 3] === "=" ? 0 : decodeBase64Char(value[offset + 3]);
    if (a < 0 || b < 0 || c < 0 || d < 0) return null;
    const combined = (a << 18) | (b << 12) | (c << 6) | d;
    if (writeOffset < output.length) output[writeOffset++] = combined >>> 16;
    if (writeOffset < output.length) {
      output[writeOffset++] = (combined >>> 8) & 0xff;
    }
    if (writeOffset < output.length) output[writeOffset++] = combined & 0xff;
  }
  return output;
}
