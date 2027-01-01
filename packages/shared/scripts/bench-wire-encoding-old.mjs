// 旧实现复刻（ecd9d24f^ 逐字节同源）：仅供 wire 编码基准脚本作基线对比。
import { z } from "zod";
import { PROTOCOL_V4_LIMITS, V4_WIRE_PROTOCOL_VERSION } from "../src/zcode-protocol-v4/core.js";

const topicWireBase64Schema = z
  .string()
  .min(4)
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u);

function oldCrc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0");
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function oldEncode(bytes) {
  let result = "";
  let block = [];
  for (let offset = 0; offset < bytes.byteLength; offset += 3) {
    const a = bytes[offset] ?? 0;
    const hasB = offset + 1 < bytes.byteLength;
    const hasC = offset + 2 < bytes.byteLength;
    const b = hasB ? (bytes[offset + 1] ?? 0) : 0;
    const c = hasC ? (bytes[offset + 2] ?? 0) : 0;
    block.push(
      BASE64_ALPHABET[a >>> 2],
      BASE64_ALPHABET[((a & 0x03) << 4) | (b >>> 4)],
      hasB ? BASE64_ALPHABET[((b & 0x0f) << 2) | (c >>> 6)] : "=",
      hasC ? BASE64_ALPHABET[c & 0x3f] : "=",
    );
    if (block.length >= 16_384) {
      result += block.join("");
      block = [];
    }
  }
  return result + block.join("");
}

function oldDecode(value) {
  if (!topicWireBase64Schema.safeParse(value).success) return null;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const output = new Uint8Array((value.length / 4) * 3 - padding);
  let writeOffset = 0;
  for (let offset = 0; offset < value.length; offset += 4) {
    const a = BASE64_ALPHABET.indexOf(value[offset]);
    const b = BASE64_ALPHABET.indexOf(value[offset + 1]);
    const c = value[offset + 2] === "=" ? 0 : BASE64_ALPHABET.indexOf(value[offset + 2]);
    const d = value[offset + 3] === "=" ? 0 : BASE64_ALPHABET.indexOf(value[offset + 3]);
    if (a < 0 || b < 0 || c < 0 || d < 0) return null;
    const combined = (a << 18) | (b << 12) | (c << 6) | d;
    if (writeOffset < output.length) output[writeOffset++] = combined >>> 16;
    if (writeOffset < output.length) output[writeOffset++] = (combined >>> 8) & 0xff;
    if (writeOffset < output.length) output[writeOffset++] = combined & 0xff;
  }
  return output;
}

// 旧 utf8JsonByteLength 每次调用都新建 TextEncoder。
function oldUtf8JsonByteLength(value) {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

const CHANNEL_EVENT_RESPONSE_TYPE = 204;
const SOCKET_PROTOCOL_HEADER_BYTES = 13;

function vqlByteLength(value) {
  let bytes = 1;
  for (let remaining = value >>> 7; remaining > 0; remaining >>>= 7) bytes += 1;
  return bytes;
}

// 旧 measure 全量复刻（含每调用新建 TextEncoder 与三层完整序列化）。
function oldMeasure(wire) {
  const cliNdjsonBytes =
    oldUtf8JsonByteLength({ method: "v4/conversation/frame", params: wire }) + 1;
  const wireJsonBytes = oldUtf8JsonByteLength(wire);
  const maxEventIdJsonBytes = String(Number.MAX_SAFE_INTEGER).length;
  const maxEventIdSerializedBytes = 1 + vqlByteLength(maxEventIdJsonBytes) + maxEventIdJsonBytes;
  const channelHeaderBytes =
    1 +
    vqlByteLength(2) +
    1 +
    vqlByteLength(CHANNEL_EVENT_RESPONSE_TYPE) +
    maxEventIdSerializedBytes;
  const channelPayloadBytes = channelHeaderBytes + 1 + vqlByteLength(wireJsonBytes) + wireJsonBytes;
  const channelSocketBytes = channelPayloadBytes + SOCKET_PROTOCOL_HEADER_BYTES;
  const dataBase64Bytes = 4 * Math.ceil(channelPayloadBytes / 3);
  const transportId = "x".repeat(PROTOCOL_V4_LIMITS.transportEnvelopeIdMaxChars);
  const mobileRelayFixedBytes = oldUtf8JsonByteLength({
    type: "data",
    payload: {
      zcode_type: "rpc-frame",
      bridgeSessionId: transportId,
      bridgeGeneration: Number.MAX_SAFE_INTEGER,
      recoveryId: transportId,
      seq: Number.MAX_SAFE_INTEGER,
      dataBase64: "",
    },
    client_ts: Number.MAX_SAFE_INTEGER,
    server_ts: Number.MAX_SAFE_INTEGER,
  });
  const mobileRelayBytes = mobileRelayFixedBytes + dataBase64Bytes;
  return {
    cliNdjsonBytes,
    channelSocketBytes,
    mobileRelayBytes,
    maxBytes: Math.max(cliNdjsonBytes, channelSocketBytes, mobileRelayBytes),
  };
}

class EncodeError extends Error {
  constructor(reasonCode) {
    super(reasonCode);
    this.name = "TopicWireFrameEncodingError";
  }
}

function oldHardBound(value, maximum, name) {
  const resolved = value ?? maximum;
  if (!Number.isFinite(resolved) || resolved <= 0)
    throw new EncodeError(`proto.invalidLimit.${name}`);
  return Math.min(Math.floor(resolved), maximum);
}

function oldMakeFragment(
  options,
  fragmentIndex,
  fragmentCount,
  logicalBytes,
  checksum,
  dataBase64,
) {
  return {
    wireVersion: V4_WIRE_PROTOCOL_VERSION,
    kind: "fragment",
    deliveryKind: options.deliveryKind,
    logicalFrameId: options.logicalFrameId,
    logicalFrameOrdinal: options.logicalFrameOrdinal,
    topic: options.topic,
    subscriptionId: options.subscriptionId,
    fragmentIndex,
    fragmentCount,
    logicalBytes,
    checksum,
    dataBase64,
  };
}

// 旧 findFragmentByteBudget：占位串二分搜索，每候选全量三层序列化。
function oldFindBudget(options, logicalBytes, checksum, maxPhysicalFrameBytes) {
  let low = 1;
  let high = Math.min(logicalBytes, maxPhysicalFrameBytes);
  let best = 0;
  const worstCount = logicalBytes;
  while (low <= high) {
    const candidate = Math.floor((low + high) / 2);
    const dataBase64 = "A".repeat(4 * Math.ceil(candidate / 3));
    const wire = oldMakeFragment(
      options,
      Math.max(0, worstCount - 1),
      worstCount,
      logicalBytes,
      checksum,
      dataBase64,
    );
    if (oldMeasure(wire).maxBytes <= maxPhysicalFrameBytes) {
      best = candidate;
      low = candidate + 1;
    } else {
      high = candidate - 1;
    }
  }
  return best;
}

// 旧 encodeTopicWireFrames 完整流程（旧 CRC/旧 Base64/旧 measure 预算搜索）。
function oldEncodeFrames(frame, options) {
  const maxPhysicalFrameBytes = oldHardBound(
    options.maxPhysicalFrameBytes,
    PROTOCOL_V4_LIMITS.maxFrameBytes,
    "maxPhysicalFrameBytes",
  );
  const maxAssemblyBytes = oldHardBound(
    options.maxAssemblyBytes,
    PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxBytes,
    "maxAssemblyBytes",
  );
  const logical = new TextEncoder().encode(JSON.stringify(frame));
  if (logical.byteLength > maxAssemblyBytes) throw new EncodeError("proto.frameAssemblyTooLarge");

  const complete = {
    wireVersion: V4_WIRE_PROTOCOL_VERSION,
    kind: "complete",
    deliveryKind: options.deliveryKind,
    logicalFrameId: options.logicalFrameId,
    logicalFrameOrdinal: options.logicalFrameOrdinal,
    topic: options.topic,
    subscriptionId: options.subscriptionId,
    frame,
  };
  if (oldMeasure(complete).maxBytes <= maxPhysicalFrameBytes) return [complete];

  const checksum = { algorithm: "crc32", value: oldCrc32(logical) };
  const chunkBytes = oldFindBudget(options, logical.byteLength, checksum, maxPhysicalFrameBytes);
  if (chunkBytes < 1) throw new EncodeError("proto.frameEnvelopeTooLarge");
  const fragmentCount = Math.ceil(logical.byteLength / chunkBytes);
  if (fragmentCount > PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxFragments) {
    throw new EncodeError("proto.frameFragmentCountExceeded");
  }
  const frames = [];
  for (let fragmentIndex = 0; fragmentIndex < fragmentCount; fragmentIndex += 1) {
    const start = fragmentIndex * chunkBytes;
    const end = Math.min(start + chunkBytes, logical.byteLength);
    const wire = oldMakeFragment(
      options,
      fragmentIndex,
      fragmentCount,
      logical.byteLength,
      checksum,
      oldEncode(logical.subarray(start, end)),
    );
    if (oldMeasure(wire).maxBytes > maxPhysicalFrameBytes)
      throw new EncodeError("proto.frameEnvelopeTooLarge");
    frames.push(wire);
  }
  return frames;
}

export { oldCrc32, oldDecode, oldEncode, oldEncodeFrames, oldMeasure };
