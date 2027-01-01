// wire 编码正式基准（阶段 8 交付）：旧实现按 ecd9d24f^ 的源码内联复刻作基线，
// 新实现走当前生产入口。正确性由 packages/shared/test/wireFrameEncodingGolden.test.ts
// 的黄金向量钉死（含 zlib/Buffer oracle），本脚本只负责数值验收：P50/P95 与
// ≥40% 下降目标对比。wall-clock 含 GC/JIT 噪声，结论以倍数级差异为准。
//
// 判定口径（历史报告曾把 speedup 1.4 当 40% 结项，此处钉死）：
// - 耗时下降比例 = 1 - newP50/oldP50；40% 目标等价 speedup ≥ 1.6667；
// - speedup 1.4 只等于下降 28.6%，只能作参考值，不得作为达标判定；
// - 双方相同预热、相同样本数、交替顺序取样；encode 端到端按 40% 判定，
//   其余分组分场景披露但不设硬目标（spec §验证）。
//
// 运行：mise exec -- node --import tsx packages/shared/scripts/bench-wire-encoding.mjs
import os from "node:os";
import { V4_WIRE_PROTOCOL_VERSION } from "../src/zcode-protocol-v4/core.js";
import {
  crc32WireBytes as newCrc32,
  decodeWireBase64 as newDecode,
  encodeWireBytesBase64 as newEncode,
} from "../src/zcode-protocol-v4/wire-binary.js";
import {
  encodeTopicWireFrames as newEncodeFrames,
  measureTopicNotificationEnvelopeBytes as newMeasure,
} from "../src/zcode-protocol-v4/wire-codec.js";

// ── 旧实现复刻（ecd9d24f^ 逐字节同源）──────────────────────────────────
import {
  oldCrc32,
  oldDecode,
  oldEncode,
  oldEncodeFrames,
  oldMeasure,
} from "./bench-wire-encoding-old.mjs";

// ── 基准骨架 ─────────────────────────────────────────────────────────

/** 每单元 "你🚀" 7 字节，ASCII 补齐——与 golden 同一构造。 */
function payloadOfByteLength(byteLength) {
  const units = Math.floor(byteLength / 7);
  return "你🚀".repeat(units) + "a".repeat(byteLength - units * 7);
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function summarizeDurations(durations) {
  durations.sort((left, right) => left - right);
  const pick = (ratio) =>
    durations[Math.min(durations.length - 1, Math.floor(durations.length * ratio))];
  return { p50: pick(0.5), p95: pick(0.95), min: durations[0], samples: durations.length };
}

function timeCall(fn) {
  const start = process.hrtime.bigint();
  fn();
  return Number(process.hrtime.bigint() - start) / 1e6;
}

/**
 * 双方相同预热、相同样本数、交替顺序取样（docs/specs/wire-frame-encoding-budget.md
 * §验证的口径要求）：偶数轮旧先新后、奇数轮新先旧后，消除 JIT/GC 的顺序漂移。
 */
function benchPair({ warmup, samples }, oldFn, newFn) {
  for (let index = 0; index < warmup; index += 1) {
    oldFn();
    newFn();
  }
  const oldDurations = [];
  const newDurations = [];
  for (let index = 0; index < samples; index += 1) {
    if (index % 2 === 0) {
      oldDurations.push(timeCall(oldFn));
      newDurations.push(timeCall(newFn));
    } else {
      newDurations.push(timeCall(newFn));
      oldDurations.push(timeCall(oldFn));
    }
  }
  return [summarizeDurations(oldDurations), summarizeDurations(newDurations)];
}

const rows = [];
function compare(group, scenario, bytesPerOp, oldResult, newResult, hardTarget) {
  const speedupP50 = oldResult.p50 / newResult.p50;
  // 判定口径：耗时下降比例 = 1 - new/old。spec 条目 5 的「改善 ≥ 40%」指下降比例，
  // speedup 1.4 只等于下降 28.6%，不得用 speedup 冒充 40% 结项。
  const reductionP50 = 1 - newResult.p50 / oldResult.p50;
  rows.push({
    group,
    scenario,
    bytesPerOp,
    oldP50: oldResult.p50,
    oldP95: oldResult.p95,
    newP50: newResult.p50,
    newP95: newResult.p95,
    speedupP50,
    reductionP50,
    samples: `${oldResult.samples}/${newResult.samples}`,
    verdict: hardTarget
      ? reductionP50 >= 0.4
        ? "下降 ≥40% 达标"
        : `未达 40%（下降 ${(reductionP50 * 100).toFixed(1)}%）`
      : "记录（不设目标）",
  });
}

const LCG_SEED = 0x9e3779b9;
function deterministicBytes(byteLength) {
  let seed = LCG_SEED;
  return Uint8Array.from({ length: byteLength }, () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return (seed >>> 16) & 0xff;
  });
}

const TOPIC = "conversation/bench";
const SUBSCRIPTION_ID = "sub-bench";

// ── 场景 ────────────────────────────────────────────────────────────

for (const byteLength of [4_096, 65_537, 1_048_576]) {
  const bytes = deterministicBytes(byteLength);
  const [oldResult, newResult] = benchPair(
    { warmup: 3, samples: 15 },
    () => oldCrc32(bytes),
    () => newCrc32(bytes),
  );
  compare("CRC32", `${byteLength} B`, byteLength, oldResult, newResult, false);
}

for (const byteLength of [16_384, 262_144, 1_048_576]) {
  const bytes = deterministicBytes(byteLength);
  const [oldResult, newResult] = benchPair(
    { warmup: 2, samples: 12 },
    () => oldEncode(bytes),
    () => newEncode(bytes),
  );
  compare("Base64 编码", `${byteLength} B`, byteLength, oldResult, newResult, false);
}

for (const byteLength of [16_384, 262_144]) {
  const encoded = newEncode(deterministicBytes(byteLength));
  const [oldResult, newResult] = benchPair(
    { warmup: 2, samples: 12 },
    () => oldDecode(encoded),
    () => newDecode(encoded),
  );
  compare("Base64 解码", `${byteLength} B`, byteLength, oldResult, newResult, false);
}

// measure：分片 envelope（dataBase64 20000 字符）单次全量测量。
{
  const wire = {
    wireVersion: V4_WIRE_PROTOCOL_VERSION,
    kind: "fragment",
    deliveryKind: "online",
    logicalFrameId: "lf-bench",
    logicalFrameOrdinal: 1,
    topic: TOPIC,
    subscriptionId: SUBSCRIPTION_ID,
    fragmentIndex: 0,
    fragmentCount: 2,
    logicalBytes: 40_000,
    checksum: { algorithm: "crc32", value: "deadbeef" },
    dataBase64: "A".repeat(20_000),
  };
  const [oldMeasureResult, newMeasureResult] = benchPair(
    { warmup: 20, samples: 200 },
    () => oldMeasure(wire),
    () => newMeasure(wire),
  );
  compare("envelope 测量", "20000 chars", 20_000, oldMeasureResult, newMeasureResult, false);
}

// encodeTopicWireFrames 端到端：逻辑帧 64KB / 256KB，物理预算 16300。
// 三条路径：旧实现、新精确路径（预留的通用二分）、新闭式路径（生产授权）。
for (const payloadBytes of [64_000, 256_000]) {
  const frame = {
    topic: TOPIC,
    subscriptionId: SUBSCRIPTION_ID,
    payload: payloadOfByteLength(payloadBytes),
  };
  const encodeOptions = {
    deliveryKind: "online",
    topic: TOPIC,
    subscriptionId: SUBSCRIPTION_ID,
    logicalFrameId: "lf-bench-e2e",
    logicalFrameOrdinal: 1,
    maxPhysicalFrameBytes: 16_300,
  };
  const samples = payloadBytes >= 256_000 ? 9 : 15;
  const oldFrames = oldEncodeFrames(frame, {
    ...encodeOptions,
    measurePhysicalFrameBytes: (wire) => oldMeasure(wire).maxBytes,
  });
  const newPreciseFrames = newEncodeFrames(frame, {
    ...encodeOptions,
    measurePhysicalFrameBytes: (wire) => newMeasure(wire).maxBytes,
  });
  const newClosedFrames = newEncodeFrames(frame, {
    ...encodeOptions,
    useClosedFormEnvelopeEstimate: true,
    measurePhysicalFrameBytes: (wire) => newMeasure(wire).maxBytes,
  });
  // 三路径输出必须逐字节一致（golden 钉住，这里对当前负载再自证一次）。
  if (
    stableStringify(oldFrames) !== stableStringify(newPreciseFrames) ||
    stableStringify(oldFrames) !== stableStringify(newClosedFrames)
  ) {
    throw new Error(`encode 输出不一致 payloadBytes=${payloadBytes}`);
  }
  const label = `逻辑帧 ${payloadBytes} B（${oldFrames.length} 片）`;
  const [oldPrecise, newPrecise] = benchPair(
    { warmup: 1, samples },
    () =>
      oldEncodeFrames(frame, {
        ...encodeOptions,
        measurePhysicalFrameBytes: (wire) => oldMeasure(wire).maxBytes,
      }),
    () =>
      newEncodeFrames(frame, {
        ...encodeOptions,
        measurePhysicalFrameBytes: (wire) => newMeasure(wire).maxBytes,
      }),
  );
  compare("encode 端到端", `${label}｜旧 → 新精确`, payloadBytes, oldPrecise, newPrecise, true);
  const [oldClosed, newClosed] = benchPair(
    { warmup: 1, samples },
    () =>
      oldEncodeFrames(frame, {
        ...encodeOptions,
        measurePhysicalFrameBytes: (wire) => oldMeasure(wire).maxBytes,
      }),
    () =>
      newEncodeFrames(frame, {
        ...encodeOptions,
        useClosedFormEnvelopeEstimate: true,
        measurePhysicalFrameBytes: (wire) => newMeasure(wire).maxBytes,
      }),
  );
  compare(
    "encode 端到端",
    `${label}｜旧 → 新闭式（生产）`,
    payloadBytes,
    oldClosed,
    newClosed,
    true,
  );
}

// ── 报告 ────────────────────────────────────────────────────────────

const cpu = os.cpus()[0];
console.log("== wire 编码基准（旧实现复刻 vs 当前实现） ==");
console.log(
  `node ${process.version} | ${os.platform()} ${os.arch()} | ${cpu?.model ?? "unknown"} × ${os.cpus().length}`,
);
console.log(`时间单位 ms（P50/P95，wall-clock 含 GC/JIT 噪声；正确性由 golden 黄金向量保证）\n`);

const nameWidth = 34;
console.log(
  "场景".padEnd(nameWidth) +
    "旧 P50".padStart(10) +
    "旧 P95".padStart(10) +
    "新 P50".padStart(10) +
    "新 P95".padStart(10) +
    "加速 P50".padStart(10) +
    "下降 P50".padStart(10) +
    "样本".padStart(8) +
    "  结论",
);
for (const row of rows) {
  const label = `${row.group}｜${row.scenario}`;
  console.log(
    label.padEnd(nameWidth) +
      row.oldP50.toFixed(3).padStart(10) +
      row.oldP95.toFixed(3).padStart(10) +
      row.newP50.toFixed(3).padStart(10) +
      row.newP95.toFixed(3).padStart(10) +
      `${row.speedupP50.toFixed(2)}×`.padStart(10) +
      `${(row.reductionP50 * 100).toFixed(1)}%`.padStart(10) +
      row.samples.padStart(8) +
      "  " +
      row.verdict,
  );
}

const encodeRows = rows.filter((row) => row.group === "encode 端到端");
// 判定口径是下降比例（40% 要求 new/old ≤ 0.60）：speedup 1.4 只等于下降 28.6%，
// 用 speedup 冒充 40% 结项曾在历史报告发生过，这里钉死按 reduction 判定。
const allPass = encodeRows.every((row) => row.reductionP50 >= 0.4);
console.log(`\n端到端 ≥40% 下降目标：${allPass ? "全部达标" : "存在未达标项（见上表结论列）"}`);
console.log("口径：下降比例 = 1 - new/old；speedup 仅作参考。分场景披露未达标项，不只给汇总。");
