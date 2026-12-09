import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { loadChromium, resolveSource, uiRoot } from "./helpers/chromiumFixture.js";

// 隔离浏览器回归：只启动本测试自己的 Chromium 与临时 profile，
// 不连接、不下载、不操作正在运行的 YCode，也不使用 CDP/DevTools 对现有应用。
//
// docs/specs/wire-frame-encoding-budget.md 验收 6：wire 编码的黄金向量必须在
// 浏览器环境跑同一组。shared 不依赖 Node Buffer，生产实现跨端可用；Node 侧
// golden（zlib/Buffer oracle）已验证输出，这里把同一批向量钉值搬进真实
// Chromium：CRC32 黄金值与 LCG 伪随机流钉值、RFC 4648 全套、decode 拒绝、
// measure 三层锚点与 VQL 位宽跨位、complete 单帧计数、分片重组（乱序+重复片）、
// fragmentCount 跨位 9/10/11、闭式估算器差分、双路径逐字节一致与闭式序列化计数。

const sharedPath = (name: string) =>
  JSON.stringify(join(uiRoot, "..", "shared", "src", name).replace(/\\/g, "/"));

// LCG 伪随机流的 CRC 钉值：与 packages/shared/test/wireFrameEncodingGolden.test.ts
// 同一随机序列（跨长度连续消费），由已通过 zlib oracle 验证的现实现计算。
const CRC_STREAM_PINS: Record<string, string> = {
  "0": "00000000",
  "1": "deb4f4b5",
  "2": "8e34efd3",
  "3": "bb396c8a",
  "4": "9e3bbad6",
  "7": "62088227",
  "64": "2d418289",
  "255": "54aae908",
  "4096": "4c641046",
};

function fixtureSource(): string {
  return `
import { crc32WireBytes, decodeWireBase64, encodeWireBytesBase64 } from ${sharedPath("zcode-protocol-v4/wire-binary.ts")};
import {
  createTopicNotificationEnvelopeEstimator,
  encodeTopicWireFrames,
  measureTopicNotificationEnvelopeBytes,
  TopicWireFrameEncodingError,
  utf8JsonByteLength,
} from ${sharedPath("zcode-protocol-v4/wire-codec.ts")};
import { TopicWireFrameAssembler } from ${sharedPath("zcode-protocol-v4/wire-assembler.ts")};
import { V4_WIRE_PROTOCOL_VERSION } from ${sharedPath("zcode-protocol-v4/core.ts")};
import { z } from "zod";

const TOPIC = "conversation/sess-golden";
const SUBSCRIPTION_ID = "sub-golden";
const FRAGMENT_TEST_MAX_PHYSICAL = 1500;
const goldenFrameSchema = z.object({
  topic: z.string(),
  subscriptionId: z.string(),
  payload: z.string(),
});
const goldenFrame = (payload) => ({ topic: TOPIC, subscriptionId: SUBSCRIPTION_ID, payload });
// 每单元 "你🚀" 7 字节，ASCII 补齐余数——与 Node golden 同一构造。
const payloadOfByteLength = (byteLength) => {
  const units = Math.floor(byteLength / 7);
  return "你🚀".repeat(units) + "a".repeat(byteLength - units * 7);
};
// 深比较用键序稳定的 JSON；分片对象按同一构造顺序生成，键序一致。
function stableStringify(value) {
  if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + stableStringify(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

const results = { failures: [], checks: 0 };
function check(name, condition, detail) {
  results.checks += 1;
  if (!condition) results.failures.push(name + (detail ? ": " + String(detail) : ""));
}
function assertEqual(name, actual, expected) {
  check(name, stableStringify(actual) === stableStringify(expected), "actual=" + stableStringify(actual) + " expected=" + stableStringify(expected));
}

const encoder = new TextEncoder();

// ── CRC32 黄金向量（与 Node golden 同一批钉值）──
assertEqual("crc.empty", crc32WireBytes(new Uint8Array(0)), "00000000");
assertEqual("crc.123456789", crc32WireBytes(encoder.encode("123456789")), "cbf43926");
assertEqual("crc.fox", crc32WireBytes(encoder.encode("The quick brown fox jumps over the lazy dog")), "414fa339");
assertEqual("crc.cjk-emoji", crc32WireBytes(encoder.encode("你好，世界🚀")), "45a105ee");
assertEqual("crc.flag", crc32WireBytes(encoder.encode("🇨🇳a")), "82913689");

// LCG 伪随机流：跨长度连续消费同一序列，钉值与 Node golden 同源。
{
  let seed = 0x9e3779b9;
  const nextByte = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return (seed >>> 16) & 0xff;
  };
  const pins = ${JSON.stringify(CRC_STREAM_PINS)};
  for (const byteLength of Object.keys(pins).map(Number)) {
    const bytes = Uint8Array.from({ length: byteLength }, nextByte);
    assertEqual("crc.stream." + byteLength, crc32WireBytes(bytes), pins[String(byteLength)]);
  }
}

// ── Base64 RFC 4648 + 多字节 UTF-8 ──
{
  const rfc4648 = [
    ["", ""],
    ["f", "Zg=="],
    ["fo", "Zm8="],
    ["foo", "Zm9v"],
    ["foob", "Zm9vYg=="],
    ["fooba", "Zm9vYmE="],
    ["foobar", "Zm9vYmFy"],
  ];
  for (const [input, expected] of rfc4648) {
    assertEqual("b64." + (input || "empty"), encodeWireBytesBase64(encoder.encode(input)), expected);
  }
  assertEqual(
    "b64.cjk-emoji",
    encodeWireBytesBase64(encoder.encode("你好🚀组合 e\\u0301")),
    "5L2g5aW98J+agOe7hOWQiCBlzIE=",
  );
  // len%3 全余数严格往返（1..99）。
  for (let byteLength = 1; byteLength <= 99; byteLength += 1) {
    const bytes = Uint8Array.from({ length: byteLength }, (_, index) => (index * 37 + byteLength) & 0xff);
    const encoded = encodeWireBytesBase64(bytes);
    const decoded = decodeWireBase64(encoded);
    check(
      "b64.roundtrip." + byteLength,
      decoded !== null && decoded.length === bytes.length && decoded.every((value, index) => value === bytes[index]),
      "byteLength=" + byteLength,
    );
  }
  check("b64.empty", encodeWireBytesBase64(new Uint8Array(0)) === "", "empty encode");
}

// ── decode 拒绝坏输入 ──
{
  for (const bad of ["", "Zg=", "Zg=Z", "!!!!", "Zg==trailing"]) {
    check("b64.reject." + JSON.stringify(bad), decodeWireBase64(bad) === null, bad);
  }
  const decoded = decodeWireBase64("Zg==");
  check("b64.Zg==", decoded !== null && decoded[0] === 0x66, "Zg==");
}

// ── measure 三层黄金锚点（complete / fragment）──
{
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
  assertEqual("measure.complete", complete, {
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
    dataBase64: encodeWireBytesBase64(encoder.encode("片段#2-🚀")),
  });
  assertEqual("measure.fragment", fragment, {
    cliNdjsonBytes: 372,
    channelSocketBytes: 366,
    mobileRelayBytes: 1206,
    maxBytes: 1206,
  });
}

// ── VQL 位宽跨位（120/130/16300/16500）──
{
  const wireFor = (chars) => ({
    wireVersion: V4_WIRE_PROTOCOL_VERSION,
    kind: "fragment",
    deliveryKind: "online",
    logicalFrameId: "lf-vql",
    logicalFrameOrdinal: 1,
    topic: TOPIC,
    subscriptionId: SUBSCRIPTION_ID,
    fragmentIndex: 0,
    fragmentCount: 2,
    logicalBytes: chars * 2,
    checksum: { algorithm: "crc32", value: "0123abcd" },
    dataBase64: "A".repeat(chars),
  });
  const small = measureTopicNotificationEnvelopeBytes(wireFor(120));
  const medium = measureTopicNotificationEnvelopeBytes(wireFor(130));
  const large = measureTopicNotificationEnvelopeBytes(wireFor(16300));
  const larger = measureTopicNotificationEnvelopeBytes(wireFor(16500));
  assertEqual("vql.120", small, { cliNdjsonBytes: 462, channelSocketBytes: 456, mobileRelayBytes: 1326, maxBytes: 1326 });
  assertEqual("vql.130", medium, { cliNdjsonBytes: 472, channelSocketBytes: 466, mobileRelayBytes: 1338, maxBytes: 1338 });
  assertEqual("vql.16300", large, { cliNdjsonBytes: 16644, channelSocketBytes: 16639, mobileRelayBytes: 22902, maxBytes: 22902 });
  assertEqual("vql.16500", larger, { cliNdjsonBytes: 16844, channelSocketBytes: 16839, mobileRelayBytes: 23170, maxBytes: 23170 });
  check(
    "vql.delta.cross-bit",
    large.channelSocketBytes - medium.channelSocketBytes === 16300 - 130 + 3,
    String(large.channelSocketBytes - medium.channelSocketBytes),
  );
  check(
    "vql.delta.flat",
    larger.channelSocketBytes - large.channelSocketBytes === 16500 - 16300,
    String(larger.channelSocketBytes - large.channelSocketBytes),
  );
}

// ── 编码入口与重组 ──
const encodeGolden = (frame, options = {}) =>
  encodeTopicWireFrames(frame, {
    deliveryKind: "online",
    topic: frame.topic,
    subscriptionId: frame.subscriptionId,
    logicalFrameId: "lf-golden",
    logicalFrameOrdinal: 1,
    measurePhysicalFrameBytes: (wire) => measureTopicNotificationEnvelopeBytes(wire).maxBytes,
    ...options,
  });

// complete 单帧：逐字段黄金一致 + measure 恰好 1 次。
{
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
  check("encode.complete.count", frames.length === 1 && measureCalls === 1, "frames=" + frames.length + " calls=" + measureCalls);
  assertEqual("encode.complete.frame", frames[0], {
    wireVersion: V4_WIRE_PROTOCOL_VERSION,
    kind: "complete",
    deliveryKind: "online",
    logicalFrameId: "lf-complete",
    logicalFrameOrdinal: 42,
    topic: TOPIC,
    subscriptionId: SUBSCRIPTION_ID,
    frame,
  });
}

// 分片：多字节载荷、CRC、片序、逐片 envelope ≤ limit、重组逐字节一致。
{
  const frame = goldenFrame(payloadOfByteLength(3002));
  const frames = encodeGolden(frame, { maxPhysicalFrameBytes: FRAGMENT_TEST_MAX_PHYSICAL });
  check("fragment.count", frames.length > 1, String(frames.length));
  const first = frames[0];
  const logical = encoder.encode(JSON.stringify(frame));
  check(
    "fragment.header",
    first !== undefined && first.kind === "fragment" && first.logicalBytes === logical.byteLength && first.checksum.value === crc32WireBytes(logical) && first.deliveryKind === "online",
    stableStringify(first ? { kind: first.kind, logicalBytes: first.kind === "fragment" ? first.logicalBytes : null } : null),
  );
  let ok = true;
  const chunks = [];
  frames.forEach((wire, index) => {
    if (wire.kind !== "fragment") { ok = false; return; }
    if (wire.fragmentIndex !== index || wire.fragmentCount !== frames.length) ok = false;
    if (measureTopicNotificationEnvelopeBytes(wire).maxBytes > FRAGMENT_TEST_MAX_PHYSICAL) ok = false;
    const decoded = decodeWireBase64(wire.dataBase64);
    if (decoded === null) { ok = false; return; }
    chunks.push(decoded);
  });
  check("fragment.invariants", ok, "invariants");
  const reassembled = new Uint8Array(logical.byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    reassembled.set(chunk, offset);
    offset += chunk.byteLength;
  }
  check(
    "fragment.reassemble",
    reassembled.length === logical.byteLength && reassembled.every((value, index) => value === logical[index]),
    "bytes",
  );
}

// encode→assemble：乱序 + 中途重复片，重组出 deepEqual 的逻辑帧。
{
  const frame = goldenFrame(payloadOfByteLength(8000));
  const frames = encodeGolden(frame, { maxPhysicalFrameBytes: FRAGMENT_TEST_MAX_PHYSICAL });
  const assembler = new TopicWireFrameAssembler(goldenFrameSchema, {
    maxPhysicalFrameBytes: FRAGMENT_TEST_MAX_PHYSICAL,
  });
  const produced = [];
  const shuffled = [...frames].reverse();
  shuffled.forEach((wire, index) => {
    produced.push(...assembler.accept(wire, 1000 + index));
    if (index === 1) produced.push(...assembler.accept(wire, 1000 + index));
  });
  const complete = produced.filter((item) => item.kind === "complete");
  check("assemble.dup.complete-once", complete.length === 1, String(complete.length));
  check(
    "assemble.dup.deepEqual",
    complete.length === 1 && complete[0].kind === "complete" && stableStringify(complete[0].frame) === stableStringify(frame),
    "frame",
  );
}

// fragmentCount 跨位：1500/1700/1900 → 9/10/11 片。
{
  for (const [payloadBytes, expectedCount] of [[1500, 9], [1700, 10], [1900, 11]]) {
    const frame = goldenFrame(payloadOfByteLength(payloadBytes));
    const frames = encodeGolden(frame, { maxPhysicalFrameBytes: FRAGMENT_TEST_MAX_PHYSICAL });
    check("fragmentCount." + payloadBytes, frames.length === expectedCount, "actual=" + frames.length);
    const assembler = new TopicWireFrameAssembler(goldenFrameSchema, {
      maxPhysicalFrameBytes: FRAGMENT_TEST_MAX_PHYSICAL,
    });
    const events = frames.flatMap((wire, index) => assembler.accept(wire, index));
    const complete = events.filter((item) => item.kind === "complete");
    check(
      "fragmentCount.assemble." + payloadBytes,
      complete.length === 1 && complete[0].kind === "complete" && stableStringify(complete[0].frame) === stableStringify(frame),
      String(complete.length),
    );
  }
}

// 闭式估算器差分：estimate(chars) 与真实 measure 逐字节相等。
{
  const skeleton = {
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
  };
  const estimate = createTopicNotificationEnvelopeEstimator(skeleton);
  for (const chars of [0, 1, 2, 3, 120, 130, 4095, 16300, 16500]) {
    const wire = { ...skeleton, dataBase64: "A".repeat(chars) };
    assertEqual(
      "estimator." + chars,
      estimate(chars),
      measureTopicNotificationEnvelopeBytes(wire).maxBytes,
    );
  }
}

// 双路径逐字节一致 + 闭式路径序列化计数（1 + fragmentCount）。
{
  const frame = goldenFrame(payloadOfByteLength(3002));
  const options = { maxPhysicalFrameBytes: FRAGMENT_TEST_MAX_PHYSICAL };
  const precise = encodeGolden(frame, options);
  let measureCalls = 0;
  const closed = encodeGolden(frame, {
    ...options,
    useClosedFormEnvelopeEstimate: true,
    measurePhysicalFrameBytes: (wire) => {
      measureCalls += 1;
      return measureTopicNotificationEnvelopeBytes(wire).maxBytes;
    },
  });
  check("closed.deepEqual", stableStringify(precise) === stableStringify(closed), "frames");
  check(
    "closed.measure-count",
    measureCalls === 1 + closed.length,
    "calls=" + measureCalls + " frames=" + closed.length,
  );
}

// fail-closed：envelope 装不下最小分片时抛 frameEnvelopeTooLarge。
{
  const hugeTopic = "t".repeat(4000);
  let thrown = null;
  try {
    encodeGolden(goldenFrame("hi"), { maxPhysicalFrameBytes: 1300, topic: hugeTopic, subscriptionId: SUBSCRIPTION_ID });
  } catch (error) {
    thrown = error;
  }
  check(
    "failclosed.envelope",
    thrown instanceof TopicWireFrameEncodingError && thrown.reasonCode === "proto.frameEnvelopeTooLarge",
    thrown ? String(thrown.reasonCode ?? thrown) : "no-throw",
  );
}

// utf8JsonByteLength 与 TextEncoder UTF-8 字节数一致（多字节 + 转义）。
{
  const samples = [
    goldenFrame('中文🚀"quoted"\\\\backslash\\nnnewline\\ttab'),
    goldenFrame(payloadOfByteLength(1024)),
    { nested: { array: ["你好", "🚀", 1, true, null] } },
  ];
  for (const [index, value] of samples.entries()) {
    assertEqual(
      "utf8." + index,
      utf8JsonByteLength(value),
      encoder.encode(JSON.stringify(value)).byteLength,
    );
  }
}

document.getElementById("result").textContent = JSON.stringify(results);
`;
}

test(
  "隔离 Chromium 运行 wire 编码同一黄金向量（spec wire-frame-encoding-budget 验收 6）",
  { timeout: 120_000 },
  async (t) => {
    const loaded = await loadChromium();
    if (!loaded) {
      t.skip("未找到独立 Chromium；可设置 ZCODE_TEST_CHROMIUM_PATH 后重跑 wire 浏览器向量");
      return;
    }
    const { chromium, executablePath } = loaded;
    const { build } = await import("esbuild");
    const directory = await mkdtemp(join(tmpdir(), "ycode-wire-browser-"));
    const errors: string[] = [];
    try {
      const entry = join(directory, "entry.ts");
      const bundle = join(directory, "fixture.js");
      await writeFile(entry, fixtureSource());
      await build({
        entryPoints: [entry],
        outfile: bundle,
        bundle: true,
        format: "iife",
        platform: "browser",
        target: ["chrome120"],
        logLevel: "silent",
        nodePaths: [join(uiRoot, "node_modules"), join(uiRoot, "..", "..", "node_modules")],
        plugins: [
          {
            name: "shared-source",
            setup(builder) {
              builder.onResolve({ filter: /\.js$/ }, async (args) => {
                if (!args.path.startsWith(".")) return undefined;
                const path = await resolveSource(resolve(args.resolveDir, args.path));
                return path ? { path } : undefined;
              });
            },
          },
        ],
      });

      const context = await chromium.launchPersistentContext(join(directory, "profile"), {
        executablePath,
        headless: true,
      });
      try {
        const page = await context.newPage();
        page.on("pageerror", (error) => errors.push(error.stack ?? error.message));
        await page.setContent(
          "<!doctype html><html><body><div id='result'>pending</div></body></html>",
        );
        await page.addScriptTag({ path: bundle });
        const raw = await page.waitForFunction(
          () => {
            const text = document.getElementById("result")?.textContent ?? "pending";
            return text !== "pending" ? text : false;
          },
          undefined,
          { timeout: 30_000 },
        );
        const results = JSON.parse((await raw.jsonValue()) as string) as {
          failures: string[];
          checks: number;
        };
        // 页面内 check 失败列表逐条带名字与详情，直接透出，不做二次包装。
        assert.deepEqual(results.failures, []);
        assert.ok(results.checks >= 40, `browser checks=${results.checks}`);
        assert.deepEqual(errors, [], `page errors: ${errors.join(" | ")}`);
      } finally {
        await context.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
