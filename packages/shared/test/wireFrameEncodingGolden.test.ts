// wire 编码黄金向量测试：在改动编码算法（CRC32 查表、Base64 查表、闭式预算）
// 之前先钉死当前实现对外输出。任何后续优化必须保证这些向量逐字节一致。
// node:zlib.crc32 与 Buffer#toString("base64") 作为独立 oracle 对照。
import assert from "node:assert/strict";
import test from "node:test";
import zlib from "node:zlib";
import { z } from "zod";
import { V4_WIRE_PROTOCOL_VERSION } from "../src/zcode-protocol-v4/core.js";
import { TopicWireFrameAssembler } from "../src/zcode-protocol-v4/wire-assembler.js";
import {
  crc32WireBytes,
  decodeWireBase64,
  encodeWireBytesBase64,
} from "../src/zcode-protocol-v4/wire-binary.js";
import {
  createTopicNotificationEnvelopeEstimator,
  encodeTopicWireFrames,
  measureTopicNotificationEnvelopeBytes,
  TopicWireFrameEncodingError,
  utf8JsonByteLength,
} from "../src/zcode-protocol-v4/wire-codec.js";
import type { TopicWireFrame } from "../src/zcode-protocol-v4/wire.js";

const TOPIC = "conversation/sess-golden";
const SUBSCRIPTION_ID = "sub-golden";

interface GoldenFrame {
  topic: string;
  subscriptionId: string;
  payload: string;
}

const goldenFrameSchema = z.object({
  topic: z.string(),
  subscriptionId: z.string(),
  payload: z.string(),
});

function goldenFrame(payload: string): GoldenFrame {
  return { topic: TOPIC, subscriptionId: SUBSCRIPTION_ID, payload };
}

/** 构造精确 UTF-8 字节长度的载荷：每单元 "你🚀" 7 字节，ASCII 补齐余数。 */
function payloadOfByteLength(byteLength: number): string {
  const units = Math.floor(byteLength / 7);
  return "你🚀".repeat(units) + "a".repeat(byteLength - units * 7);
}

function measureMaxBytes(wire: TopicWireFrame<GoldenFrame>): number {
  return measureTopicNotificationEnvelopeBytes(wire).maxBytes;
}

function encodeGolden(
  frame: GoldenFrame,
  options: Partial<Parameters<typeof encodeTopicWireFrames<GoldenFrame>>[1]> = {},
): ReturnType<typeof encodeTopicWireFrames<GoldenFrame>> {
  return encodeTopicWireFrames(frame, {
    deliveryKind: "online",
    topic: frame.topic,
    subscriptionId: frame.subscriptionId,
    logicalFrameId: "lf-golden",
    logicalFrameOrdinal: 1,
    measurePhysicalFrameBytes: measureMaxBytes,
    ...options,
  });
}

test("CRC32 黄金向量（空串、标准校验值、多字节 UTF-8、emoji、旗标序对）", () => {
  const encoder = new TextEncoder();
  assert.equal(crc32WireBytes(new Uint8Array(0)), "00000000");
  assert.equal(crc32WireBytes(encoder.encode("123456789")), "cbf43926");
  assert.equal(
    crc32WireBytes(encoder.encode("The quick brown fox jumps over the lazy dog")),
    "414fa339",
  );
  assert.equal(crc32WireBytes(encoder.encode("你好，世界🚀")), "45a105ee");
  assert.equal(crc32WireBytes(encoder.encode("🇨🇳a")), "82913689");
});

test("CRC32 与 node:zlib 独立 oracle 在随机长度上逐字节一致", () => {
  const seen = new Set<number>();
  let seed = 0x9e3779b9;
  const nextByte = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return (seed >>> 16) & 0xff;
  };
  for (const byteLength of [0, 1, 2, 3, 4, 7, 64, 255, 4096, 65537]) {
    seen.add(byteLength);
    const bytes = Uint8Array.from({ length: byteLength }, nextByte);
    assert.equal(
      crc32WireBytes(bytes),
      zlib.crc32(bytes).toString(16).padStart(8, "0"),
      `byteLength=${byteLength}`,
    );
  }
  assert.ok(seen.size >= 10);
});

test("Base64 编码黄金向量（RFC 4648 + 多字节 UTF-8）", () => {
  const encoder = new TextEncoder();
  const rfc4648: Array<[string, string]> = [
    ["", ""],
    ["f", "Zg=="],
    ["fo", "Zm8="],
    ["foo", "Zm9v"],
    ["foob", "Zm9vYg=="],
    ["fooba", "Zm9vYmE="],
    ["foobar", "Zm9vYmFy"],
  ];
  for (const [input, expected] of rfc4648) {
    assert.equal(encodeWireBytesBase64(encoder.encode(input)), expected, input);
  }
  assert.equal(
    encodeWireBytesBase64(encoder.encode("你好🚀组合 e\u0301")),
    "5L2g5aW98J+agOe7hOWQiCBlzIE=",
  );
});

test("Base64 编码与 Buffer oracle 在 len%3 全余数上一致，解码严格往返", () => {
  for (let byteLength = 1; byteLength <= 99; byteLength += 1) {
    const bytes = Uint8Array.from(
      { length: byteLength },
      (_, index) => (index * 37 + byteLength) & 0xff,
    );
    const encoded = encodeWireBytesBase64(bytes);
    assert.equal(encoded, Buffer.from(bytes).toString("base64"), `byteLength=${byteLength}`);
    const decoded = decodeWireBase64(encoded);
    assert.ok(decoded, `decode byteLength=${byteLength}`);
    assert.ok(
      Buffer.from(decoded).equals(Buffer.from(bytes)),
      `roundtrip byteLength=${byteLength}`,
    );
  }
  // 空字节串编码为空串，但 decodeWireBase64 按 schema min(4) 拒绝空串：
  // wire 层不存在空 dataBase64 形态，此处只钉编码侧行为。
  assert.equal(encodeWireBytesBase64(new Uint8Array(0)), "");
});

test("decodeWireBase64 拒绝坏输入（空串、非法字符、坏 padding 形态）", () => {
  assert.equal(decodeWireBase64(""), null);
  assert.equal(decodeWireBase64("Zg="), null);
  assert.equal(decodeWireBase64("Zg=Z"), null);
  assert.equal(decodeWireBase64("!!!!"), null);
  assert.equal(decodeWireBase64("Zg==trailing"), null);
  const decoded = decodeWireBase64("Zg==");
  assert.ok(decoded);
  assert.equal(decoded[0], 0x66);
});

test("measureTopicNotificationEnvelopeBytes 黄金锚点（complete / fragment）", () => {
  const complete = measureTopicNotificationEnvelopeBytes({
    wireVersion: V4_WIRE_PROTOCOL_VERSION,
    kind: "complete",
    deliveryKind: "online",
    logicalFrameId: "lf-golden-001",
    logicalFrameOrdinal: 7,
    topic: TOPIC,
    subscriptionId: SUBSCRIPTION_ID,
    frame: goldenFrame("中文🚀黄金载荷"),
  });
  assert.deepEqual(complete, {
    cliNdjsonBytes: 336,
    channelSocketBytes: 330,
    mobileRelayBytes: 1158,
    maxBytes: 1158,
  });

  const fragment = measureTopicNotificationEnvelopeBytes({
    wireVersion: V4_WIRE_PROTOCOL_VERSION,
    kind: "fragment",
    deliveryKind: "recovery",
    logicalFrameId: "lf-golden-002",
    logicalFrameOrdinal: 9,
    topic: TOPIC,
    subscriptionId: SUBSCRIPTION_ID,
    fragmentIndex: 2,
    fragmentCount: 9,
    logicalBytes: 1234,
    checksum: { algorithm: "crc32", value: "deadbeef" },
    dataBase64: encodeWireBytesBase64(new TextEncoder().encode("片段#2-🚀")),
  });
  assert.deepEqual(fragment, {
    cliNdjsonBytes: 372,
    channelSocketBytes: 366,
    mobileRelayBytes: 1206,
    maxBytes: 1206,
  });
});

test("measureTopicNotificationEnvelopeBytes 结构不变量与 VQL 位宽跨位", () => {
  const wireFor = (dataBase64Chars: number) => ({
    wireVersion: V4_WIRE_PROTOCOL_VERSION,
    kind: "fragment" as const,
    deliveryKind: "online" as const,
    logicalFrameId: "lf-vql",
    logicalFrameOrdinal: 1,
    topic: TOPIC,
    subscriptionId: SUBSCRIPTION_ID,
    fragmentIndex: 0,
    fragmentCount: 2,
    logicalBytes: dataBase64Chars * 2,
    checksum: { algorithm: "crc32", value: "0123abcd" },
    dataBase64: "A".repeat(dataBase64Chars),
  });

  const small = measureTopicNotificationEnvelopeBytes(wireFor(120));
  const medium = measureTopicNotificationEnvelopeBytes(wireFor(130));
  const large = measureTopicNotificationEnvelopeBytes(wireFor(16_300));
  const larger = measureTopicNotificationEnvelopeBytes(wireFor(16_500));

  assert.deepEqual(small, {
    cliNdjsonBytes: 462,
    channelSocketBytes: 456,
    mobileRelayBytes: 1326,
    maxBytes: 1326,
  });
  assert.deepEqual(medium, {
    cliNdjsonBytes: 472,
    channelSocketBytes: 466,
    mobileRelayBytes: 1338,
    maxBytes: 1338,
  });
  assert.deepEqual(large, {
    cliNdjsonBytes: 16_644,
    channelSocketBytes: 16_639,
    mobileRelayBytes: 22_902,
    maxBytes: 22_902,
  });
  assert.deepEqual(larger, {
    cliNdjsonBytes: 16_844,
    channelSocketBytes: 16_839,
    mobileRelayBytes: 23_170,
    maxBytes: 23_170,
  });

  for (const measured of [small, medium, large, larger]) {
    assert.equal(
      measured.maxBytes,
      Math.max(measured.cliNdjsonBytes, measured.channelSocketBytes, measured.mobileRelayBytes),
    );
    assert.ok(measured.mobileRelayBytes > measured.channelSocketBytes);
  }
  // wireJsonBytes 随 dataBase64 线性 +1/字符；130→16300 跨 16383 时 channel 侧
  // VQL 位宽 2→3（+1），logicalBytes 字段同时从 3 位变 5 位（+2），
  // 因此 channelSocketBytes 增量 = 16170 + 3。
  assert.equal(large.channelSocketBytes - medium.channelSocketBytes, 16_300 - 130 + 3);
  // 16300→16500 位宽不变，增量恰为字符数。
  assert.equal(larger.channelSocketBytes - large.channelSocketBytes, 16_500 - 16_300);
});

test("encodeTopicWireFrames 小 frame 走 complete 单帧路径且逐字段黄金一致", () => {
  const frame = goldenFrame("中文🚀黄金载荷");
  let measureCalls = 0;
  const frames = encodeTopicWireFrames(frame, {
    deliveryKind: "online",
    topic: frame.topic,
    subscriptionId: frame.subscriptionId,
    logicalFrameId: "lf-complete",
    logicalFrameOrdinal: 42,
    measurePhysicalFrameBytes: (wire) => {
      measureCalls += 1;
      return measureTopicNotificationEnvelopeBytes(wire).maxBytes;
    },
  });
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0], {
    wireVersion: V4_WIRE_PROTOCOL_VERSION,
    kind: "complete",
    deliveryKind: "online",
    logicalFrameId: "lf-complete",
    logicalFrameOrdinal: 42,
    topic: TOPIC,
    subscriptionId: SUBSCRIPTION_ID,
    frame,
  });
  assert.equal(measureCalls, 1);
});

// mobile relay 层固定 envelope ≈ 1158 字节（见 measure 黄金锚点），预算上限必须
// 高于该固定开销，否则预算搜索必然返回 0 并 fail closed。
const FRAGMENT_TEST_MAX_PHYSICAL = 1_500;

test("encodeTopicWireFrames 分片：多字节载荷、CRC、片序、重组逐字节一致", () => {
  const frame = goldenFrame(payloadOfByteLength(3_002));
  const maxPhysicalFrameBytes = FRAGMENT_TEST_MAX_PHYSICAL;
  const frames = encodeGolden(frame, { maxPhysicalFrameBytes });

  assert.ok(frames.length > 1);
  const checksum = frames[0]?.kind === "fragment" ? frames[0].checksum : null;
  assert.ok(checksum);
  const logicalBytes = frames[0]?.kind === "fragment" ? frames[0].logicalBytes : 0;
  const logical = new TextEncoder().encode(JSON.stringify(frame));
  assert.equal(logicalBytes, logical.byteLength);
  assert.equal(checksum.algorithm, "crc32");
  assert.equal(checksum.value, crc32WireBytes(logical));

  const chunks: Uint8Array[] = [];
  frames.forEach((wire, index) => {
    assert.equal(wire.kind, "fragment");
    if (wire.kind !== "fragment") return;
    assert.equal(wire.fragmentIndex, index);
    assert.equal(wire.fragmentCount, frames.length);
    assert.equal(wire.logicalBytes, logical.byteLength);
    assert.deepEqual(wire.checksum, checksum);
    assert.equal(wire.deliveryKind, "online");
    assert.ok(measureTopicNotificationEnvelopeBytes(wire).maxBytes <= maxPhysicalFrameBytes);
    const decoded = decodeWireBase64(wire.dataBase64);
    assert.ok(decoded);
    chunks.push(decoded);
  });
  const reassembled = new Uint8Array(logical.byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    reassembled.set(chunk, offset);
    offset += chunk.byteLength;
  }
  assert.ok(Buffer.from(reassembled).equals(Buffer.from(logical)));
});

test("encode→assemble 端到端：乱序投递重组出与原 frame deepEqual 的逻辑帧", () => {
  const frame = goldenFrame(payloadOfByteLength(8_000));
  const maxPhysicalFrameBytes = FRAGMENT_TEST_MAX_PHYSICAL;
  const frames = encodeGolden(frame, { maxPhysicalFrameBytes });
  assert.ok(frames.length > 1);
  const assembler = new TopicWireFrameAssembler<GoldenFrame>(goldenFrameSchema, {
    maxPhysicalFrameBytes,
  });
  const produced: TopicWireFrame<GoldenFrame>[] = [];
  // 乱序 + 中途夹带重复片
  const shuffled = [...frames].reverse();
  shuffled.forEach((wire, index) => {
    produced.push(...assembler.accept(wire, 1_000 + index));
    if (index === 1) produced.push(...assembler.accept(wire, 1_000 + index));
  });
  const complete = produced.filter((item) => item.kind === "complete");
  assert.equal(complete.length, 1);
  assert.deepEqual(complete[0]!.kind === "complete" ? complete[0].frame : null, frame);
  assert.deepEqual(complete[0]!.kind === "complete" ? complete[0].deliveryKind : null, "online");
});

test("encode→assemble：片长余数与 fragmentCount 跨位（9→10→11 位数）不影响重组", () => {
  // 预算搜索在 limit=1500 下选出的 chunkBytes ∈ [177,181]，三种载荷字节数
  // （1500%3=0、1700%3=1、1900%3=2）分别得到 9/10/11 片，钉住位数跨 1→2。
  const expectations: Array<[number, number]> = [
    [1_500, 9],
    [1_700, 10],
    [1_900, 11],
  ];
  for (const [payloadBytes, expectedFragmentCount] of expectations) {
    const frame = goldenFrame(payloadOfByteLength(payloadBytes));
    const maxPhysicalFrameBytes = FRAGMENT_TEST_MAX_PHYSICAL;
    const frames = encodeGolden(frame, { maxPhysicalFrameBytes });
    assert.equal(frames.length, expectedFragmentCount, `payloadBytes=${payloadBytes}`);
    const assembler = new TopicWireFrameAssembler<GoldenFrame>(goldenFrameSchema, {
      maxPhysicalFrameBytes,
    });
    const events = frames.flatMap((wire, index) => assembler.accept(wire, index));
    const complete = events.filter((item) => item.kind === "complete");
    assert.equal(complete.length, 1, `payloadBytes=${payloadBytes}`);
    assert.deepEqual(
      complete[0]!.kind === "complete" ? complete[0].frame : null,
      frame,
      `payloadBytes=${payloadBytes}`,
    );
  }
});

test("encodeTopicWireFrames fail-closed：envelope 装不下最小分片时抛 frameEnvelopeTooLarge", () => {
  const hugeTopic = "t".repeat(4_000);
  const frame: GoldenFrame = { topic: hugeTopic, subscriptionId: SUBSCRIPTION_ID, payload: "hi" };
  assert.throws(
    () => encodeGolden(frame, { maxPhysicalFrameBytes: 1_300 }),
    (error: unknown) =>
      error instanceof TopicWireFrameEncodingError &&
      error.reasonCode === "proto.frameEnvelopeTooLarge",
  );
});

test("encodeTopicWireFrames fail-closed：分片数超过上限抛 frameFragmentCountExceeded", () => {
  const frame = goldenFrame(payloadOfByteLength(600_000));
  assert.throws(
    () => encodeGolden(frame, { maxPhysicalFrameBytes: 1_350 }),
    (error: unknown) =>
      error instanceof TopicWireFrameEncodingError &&
      error.reasonCode === "proto.frameFragmentCountExceeded",
  );
});

test("encodeTopicWireFrames fail-closed：logical 超过 assembly 上限抛 frameAssemblyTooLarge", () => {
  const frame = goldenFrame(payloadOfByteLength(2_000));
  assert.throws(
    () => encodeGolden(frame, { maxAssemblyBytes: 1_000 }),
    (error: unknown) =>
      error instanceof TopicWireFrameEncodingError &&
      error.reasonCode === "proto.frameAssemblyTooLarge",
  );
});

test("encodeTopicWireFrames 拒绝非法上限（0/NaN/负数）", () => {
  const frame = goldenFrame("payload");
  for (const limit of [0, -1, Number.NaN]) {
    assert.throws(
      () => encodeGolden(frame, { maxPhysicalFrameBytes: limit }),
      (error: unknown) =>
        error instanceof TopicWireFrameEncodingError &&
        error.reasonCode === "proto.invalidLimit.maxPhysicalFrameBytes",
    );
    assert.throws(
      () => encodeGolden(frame, { maxAssemblyBytes: limit }),
      (error: unknown) =>
        error instanceof TopicWireFrameEncodingError &&
        error.reasonCode === "proto.invalidLimit.maxAssemblyBytes",
    );
  }
});

test("assembler typed fault：缺片不产帧、坏 CRC 拒绝、片间元数据冲突、超时", () => {
  const frame = goldenFrame(payloadOfByteLength(8_000));
  const maxPhysicalFrameBytes = FRAGMENT_TEST_MAX_PHYSICAL;
  const frames = encodeGolden(frame, { maxPhysicalFrameBytes });
  assert.ok(frames.length > 1);

  // 缺片：只投递前一半必须零 complete 事件
  const partialAssembler = new TopicWireFrameAssembler<GoldenFrame>(goldenFrameSchema, {
    maxPhysicalFrameBytes,
  });
  const partialEvents = frames
    .slice(0, Math.ceil(frames.length / 2))
    .flatMap((wire) => partialAssembler.accept(wire, 0));
  assert.equal(partialEvents.filter((item) => item.kind === "complete").length, 0);
  assert.equal(partialEvents.length, 0);
  assert.ok(partialAssembler.getStats().assemblies >= 1);

  // 坏 CRC：所有片带同一个错误 checksum（片间一致）→ 组装完成后 checksumMismatch
  const corruptAssembler = new TopicWireFrameAssembler<GoldenFrame>(goldenFrameSchema, {
    maxPhysicalFrameBytes,
  });
  const corruptEvents = frames.flatMap((wire, index) => {
    const corrupted =
      wire.kind === "fragment"
        ? { ...wire, checksum: { algorithm: "crc32", value: "00000000" } }
        : wire;
    return corruptAssembler.accept(corrupted, index);
  });
  const corruptFaults = corruptEvents.filter((item) => item.kind === "fault");
  assert.equal(corruptFaults.length, 1);
  assert.deepEqual(
    corruptFaults[0]!.kind === "fault" ? corruptFaults[0].fault.reasonCode : null,
    "proto.frameAssemblyChecksumMismatch",
  );

  // 片间元数据冲突：fragmentCount 不一致 → metadataMismatch
  const conflictAssembler = new TopicWireFrameAssembler<GoldenFrame>(goldenFrameSchema, {
    maxPhysicalFrameBytes,
  });
  const first = frames[0];
  const second = frames[1];
  assert.ok(first && second && first.kind === "fragment" && second.kind === "fragment");
  const conflictEvents = [
    ...conflictAssembler.accept(first, 0),
    ...conflictAssembler.accept({ ...second, fragmentCount: second.fragmentCount + 1 }, 1),
  ];
  const conflictFaults = conflictEvents.filter((item) => item.kind === "fault");
  assert.equal(conflictFaults.length, 1);
  assert.deepEqual(
    conflictFaults[0]!.kind === "fault" ? conflictFaults[0].fault.reasonCode : null,
    "proto.frameAssemblyMetadataMismatch",
  );

  // 超时：分片投递一半后 expire → frameAssemblyTimedOut
  const timeoutAssembler = new TopicWireFrameAssembler<GoldenFrame>(goldenFrameSchema, {
    maxPhysicalFrameBytes,
    timeoutMs: 1_000,
  });
  for (const wire of frames.slice(0, 2)) timeoutAssembler.accept(wire, 0);
  const expired = timeoutAssembler.expire(5_000);
  assert.equal(expired.length, 1);
  assert.deepEqual(
    expired[0]!.kind === "fault" ? expired[0].fault.reasonCode : null,
    "proto.frameAssemblyTimedOut",
  );
});

test("assembler typed fault：同序号不同 id 冲突与超限 envelope", () => {
  const frame = goldenFrame(payloadOfByteLength(8_000));
  const maxPhysicalFrameBytes = FRAGMENT_TEST_MAX_PHYSICAL;
  const frames = encodeGolden(frame, { maxPhysicalFrameBytes });
  const first = frames[0];
  assert.ok(first);

  // 同 ordinal 不同 logicalFrameId → ordinalConflict
  const conflictAssembler = new TopicWireFrameAssembler<GoldenFrame>(goldenFrameSchema, {
    maxPhysicalFrameBytes,
  });
  const conflictEvents = [
    ...conflictAssembler.accept(first, 0),
    ...conflictAssembler.accept({ ...first, logicalFrameId: "lf-other" }, 1),
  ];
  const conflictFaults = conflictEvents.filter((item) => item.kind === "fault");
  assert.equal(conflictFaults.length, 1);
  assert.deepEqual(
    conflictFaults[0]!.kind === "fault" ? conflictFaults[0].fault.reasonCode : null,
    "proto.frameAssemblyOrdinalConflict",
  );

  // 超过 assembler 物理上限的 complete → frameEnvelopeTooLarge
  const tightAssembler = new TopicWireFrameAssembler<GoldenFrame>(goldenFrameSchema, {
    maxPhysicalFrameBytes: 128,
  });
  const oversized = encodeGolden(goldenFrame("小载荷"), {});
  assert.equal(oversized[0]?.kind, "complete");
  const oversizedEvents = tightAssembler.accept(oversized[0]!, 0);
  assert.equal(oversizedEvents.length, 1);
  assert.deepEqual(
    oversizedEvents[0]!.kind === "fault" ? oversizedEvents[0].fault.reasonCode : null,
    "proto.frameEnvelopeTooLarge",
  );
});

test("utf8JsonByteLength 与 Buffer UTF-8 字节数一致（含多字节与转义）", () => {
  for (const value of [
    goldenFrame('中文🚀"quoted"\\backslash\nnewline\ttab'),
    goldenFrame(payloadOfByteLength(1_024)),
    { nested: { array: ["你好", "🚀", 1, true, null] } },
  ]) {
    assert.equal(utf8JsonByteLength(value), Buffer.byteLength(JSON.stringify(value), "utf8"));
  }
});

test("闭式估算器差分：跨余数与位数边界与真实测量精确相等", () => {
  // 骨架与真实分片同字段值（dataBase64 空串求常量），estimate(chars) 必须
  // 与 measure(真实 chars 字符 dataBase64) 逐字节相等。
  const skeletons: Array<Parameters<typeof measureTopicNotificationEnvelopeBytes>[0]> = [
    {
      wireVersion: V4_WIRE_PROTOCOL_VERSION,
      kind: "fragment",
      deliveryKind: "online",
      logicalFrameId: "lf-diff",
      logicalFrameOrdinal: 1,
      topic: TOPIC,
      subscriptionId: SUBSCRIPTION_ID,
      fragmentIndex: 2,
      fragmentCount: 9,
      logicalBytes: 1234,
      checksum: { algorithm: "crc32", value: "deadbeef" },
      dataBase64: "",
    },
    {
      wireVersion: V4_WIRE_PROTOCOL_VERSION,
      kind: "fragment",
      deliveryKind: "recovery",
      logicalFrameId: "lf-diff-wide",
      logicalFrameOrdinal: 98_765,
      topic: TOPIC,
      subscriptionId: SUBSCRIPTION_ID,
      fragmentIndex: 999,
      fragmentCount: 1024,
      logicalBytes: 16_777_216,
      checksum: { algorithm: "crc32", value: "0123abcd" },
      dataBase64: "",
    },
  ];
  const charSamples = [
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 126, 127, 128, 129, 200, 1_000, 16_000, 16_382, 16_383, 16_384,
    30_000,
  ];
  for (const skeleton of skeletons) {
    const estimate = createTopicNotificationEnvelopeEstimator(skeleton);
    for (const chars of charSamples) {
      const realWire = { ...skeleton, dataBase64: "A".repeat(chars) };
      assert.equal(
        estimate(chars),
        measureTopicNotificationEnvelopeBytes(realWire).maxBytes,
        `chars=${chars}`,
      );
    }
  }
});

test("闭式估算器 worst-case 骨架不小于真实分片测量（余量方向正确）", () => {
  const worstCount = 45_000;
  const worstEstimate = createTopicNotificationEnvelopeEstimator({
    wireVersion: V4_WIRE_PROTOCOL_VERSION,
    kind: "fragment",
    deliveryKind: "online",
    logicalFrameId: "lf-worst",
    logicalFrameOrdinal: 1,
    topic: TOPIC,
    subscriptionId: SUBSCRIPTION_ID,
    fragmentIndex: worstCount - 1,
    fragmentCount: worstCount,
    logicalBytes: worstCount,
    checksum: { algorithm: "crc32", value: "deadbeef" },
    dataBase64: "",
  });
  for (const chars of [4, 8, 1_000, 20_000]) {
    const realWire = {
      wireVersion: V4_WIRE_PROTOCOL_VERSION,
      kind: "fragment" as const,
      deliveryKind: "online" as const,
      logicalFrameId: "lf-worst",
      logicalFrameOrdinal: 1,
      topic: TOPIC,
      subscriptionId: SUBSCRIPTION_ID,
      fragmentIndex: 0,
      fragmentCount: 2,
      logicalBytes: chars * 2,
      checksum: { algorithm: "crc32", value: "deadbeef" },
      dataBase64: "A".repeat(chars),
    };
    assert.ok(
      worstEstimate(4 * Math.ceil(chars / 3)) >=
        measureTopicNotificationEnvelopeBytes(realWire).maxBytes,
      `chars=${chars}`,
    );
  }
});

test("开/关闭式估算两条路径产出逐字节一致的分片序列", () => {
  const frame = goldenFrame(payloadOfByteLength(5_000));
  const baseOptions = {
    deliveryKind: "online" as const,
    topic: frame.topic,
    subscriptionId: frame.subscriptionId,
    logicalFrameId: "lf-paths",
    logicalFrameOrdinal: 5,
    maxPhysicalFrameBytes: FRAGMENT_TEST_MAX_PHYSICAL,
  };
  const closedForm = encodeTopicWireFrames(frame, {
    ...baseOptions,
    measurePhysicalFrameBytes: measureMaxBytes,
    useClosedFormEnvelopeEstimate: true,
  });
  const generic = encodeTopicWireFrames(frame, {
    ...baseOptions,
    measurePhysicalFrameBytes: measureMaxBytes,
  });
  assert.equal(closedForm.length, generic.length);
  assert.deepEqual(closedForm, generic);
});

test("闭式路径序列化计数：measure 调用恰好 complete 检查 1 次 + 逐片实测", () => {
  const frame = goldenFrame(payloadOfByteLength(9_000));
  let measureCalls = 0;
  const frames = encodeTopicWireFrames(frame, {
    deliveryKind: "online",
    topic: frame.topic,
    subscriptionId: frame.subscriptionId,
    logicalFrameId: "lf-count",
    logicalFrameOrdinal: 3,
    maxPhysicalFrameBytes: FRAGMENT_TEST_MAX_PHYSICAL,
    measurePhysicalFrameBytes: (wire) => {
      measureCalls += 1;
      return measureTopicNotificationEnvelopeBytes(wire).maxBytes;
    },
    useClosedFormEnvelopeEstimate: true,
  });
  const fragmentCount = frames.length;
  assert.ok(fragmentCount > 1);
  assert.equal(measureCalls, 1 + fragmentCount);
});
