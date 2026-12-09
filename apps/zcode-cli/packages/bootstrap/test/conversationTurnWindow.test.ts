import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationRow } from "@zcode/shared/zcode-protocol-v4";
import {
  createRangeByteCounter,
  resolveRowsRangeFrameBudgetBytes,
  rowByteSerializationCount,
  selectAroundTurnWindow,
  selectNewerTurnWindow,
  selectOlderTurnWindow,
  selectTailTurnWindow,
  turnEndAt,
  turnStartAt,
} from "../src/zcode-protocol-v4/conversation-turn-window.js";
import type { TurnWindowRange } from "../src/zcode-protocol-v4/conversation-turn-window.js";

// 整轮取窗（docs/specs/conversation-timeline-turn-window-fill.md）：
// 页 = 整轮集合；页预算 = 单帧体积；只有整轮自身超预算才允许按行切分。

function row(rowId: number, turnId: string, kind = "assistantText"): ConversationRow {
  return { rowId, turnId, kind } as unknown as ConversationRow;
}

function turnRows(turnId: string, rowCount: number, startRowId: number): ConversationRow[] {
  return Array.from({ length: rowCount }, (_, index) => row(startRowId + index, turnId));
}

function textRow(rowId: number, turnId: string, text: string): ConversationRow {
  return { rowId, turnId, kind: "assistantText", text } as unknown as ConversationRow;
}

const jsonByteLength = (item: ConversationRow) => Buffer.byteLength(JSON.stringify(item), "utf8");

/**
 * 切片是否在指定边上落在轮边界。
 *
 * 补页方向的游标一侧**允许**是接缝：向上补页时页尾那一轮的剩余行已经在客户端窗口里，
 * 页首才是真正的「更早」边界；向下补页反之。首窗与跳转换窗两端都必须是真边界。
 */
function assertEdgeAligned(
  rows: readonly ConversationRow[],
  slice: { start: number; end: number },
  edge: "start" | "end",
): void {
  if (edge === "start") {
    const turnId = rows[slice.start]?.turnId;
    if (turnId === undefined) return;
    let index = slice.start;
    while (index > 0 && rows[index - 1]?.turnId === turnId) index -= 1;
    assert.equal(index, slice.start, `切片起点切在轮中间：turnId=${turnId}`);
    return;
  }
  const turnId = rows[slice.end - 1]?.turnId;
  if (turnId === undefined) return;
  let end = slice.end;
  while (end < rows.length && rows[end]?.turnId === turnId) end += 1;
  assert.equal(end, slice.end, `切片终点切在轮中间：turnId=${turnId}`);
}

test("尾窗：按整轮取到至少 minRows，两端都落在轮边界", () => {
  const rows = [
    ...turnRows("t1", 3, 1),
    ...turnRows("t2", 4, 4),
    ...turnRows("t3", 2, 8),
    ...turnRows("t4", 5, 10),
  ];
  const slice = selectTailTurnWindow(rows, { minRows: 6, byteBudget: 1024 * 1024 });
  // minRows=6 → 覆盖最后 6 行的最小整轮集合：t3+t4（7 行）。
  assert.deepEqual(
    rows.slice(slice.start, slice.end).map((item) => item.turnId),
    ["t3", "t3", "t4", "t4", "t4", "t4", "t4"],
  );
  assert.equal(slice.frameCapSplitTurnId, undefined);
  assertEdgeAligned(rows, slice, "start");
  assertEdgeAligned(rows, slice, "end");
});

test("尾窗：预算不够时整轮丢弃，且从不切轮", () => {
  const rows = [...turnRows("t1", 3, 1), ...turnRows("t2", 4, 4), ...turnRows("t3", 2, 8)];
  const budget = jsonByteLength(rows[7]!) + jsonByteLength(rows[8]!) + 1;
  const slice = selectTailTurnWindow(rows, { minRows: 1, byteBudget: budget });
  assert.deepEqual(
    rows.slice(slice.start, slice.end).map((item) => item.turnId),
    ["t3", "t3"],
  );
  assert.equal(slice.frameCapSplitTurnId, undefined);
});

test("尾窗：单轮自身超预算才拆轮，并带出 frameCapSplitTurnId", () => {
  // rowId 用三位数起点：行 JSON 里 rowId 位数不同字节就不同，预算按单行字节乘数才准确。
  const rows = turnRows("huge", 50, 101);
  const slice = selectTailTurnWindow(rows, {
    minRows: 50,
    byteBudget: jsonByteLength(rows[0]!) * 3,
  });
  assert.equal(slice.end, rows.length, "拆轮必须保留最新行");
  // 拆轮必须取预算内**最大**后缀（spec：切在预算允许的最大行数处），
  // 而不是退化成单行——单行页会让补齐循环对巨轮逐行磨页（生产实测 331 次单行请求）。
  assert.equal(slice.end - slice.start, 3);
  assert.equal(rows[slice.start]?.turnId, "huge");
  assert.equal(slice.frameCapSplitTurnId, "huge");
});

test("向上补页：游标所在轮带上前缀，再按整轮向上", () => {
  const rows = [...turnRows("t1", 3, 1), ...turnRows("t2", 4, 4), ...turnRows("t3", 6, 8)];
  const slice = selectOlderTurnWindow(rows, { beforeRowId: 10, byteBudget: 1024 * 1024 });
  // 游标 10 落在 t3 中段（rowId 8..13）：页 = t3 前缀 + t2 + t1 整轮；页尾接缝留给客户端窗口。
  assert.deepEqual(
    rows.slice(slice.start, slice.end).map((item) => item.rowId),
    [1, 2, 3, 4, 5, 6, 7, 8, 9],
  );
  assert.equal(slice.frameCapSplitTurnId, undefined);
  assertEdgeAligned(rows, slice, "start");
});

test("向上补页：预算只够一轮时停在该轮，不切轮", () => {
  const rows = [...turnRows("t1", 3, 1), ...turnRows("t2", 4, 4), ...turnRows("t3", 6, 8)];
  const budget = turnRows("t3", 6, 8).reduce((sum, item) => sum + jsonByteLength(item), 0);
  const slice = selectOlderTurnWindow(rows, { beforeRowId: 14, byteBudget: budget });
  assert.deepEqual(
    rows.slice(slice.start, slice.end).map((item) => item.turnId),
    ["t3", "t3", "t3", "t3", "t3", "t3"],
  );
  assert.equal(slice.frameCapSplitTurnId, undefined);
});

test("向上补页：游标所在轮超预算时拆轮，取预算内最大后缀", () => {
  // 生产回归（sess_3cdb9e16 补页 331 次单行请求）：goal 模式巨轮（数百行、超单帧预算）
  // 拆轮时曾因 fitRowSuffixWithinBudget 从 1 行后缀起步且只缩不涨，恒返回 1 行——
  // 补齐循环被迫逐行磨完整轮。spec 规定「切在预算允许的最大行数处」。
  const rows = turnRows("huge", 50, 101);
  const slice = selectOlderTurnWindow(rows, {
    beforeRowId: 130,
    byteBudget: jsonByteLength(rows[0]!) * 3,
  });
  assert.deepEqual(
    rows.slice(slice.start, slice.end).map((item) => item.rowId),
    [127, 128, 129],
    "拆轮必须返回游标侧预算内最大后缀，而不是 1 行",
  );
  assert.equal(slice.frameCapSplitTurnId, "huge");
});

test("向上补页：单行自身就超预算时至少返回一行（保进度契约）", () => {
  const rows = turnRows("huge", 3, 101);
  const slice = selectOlderTurnWindow(rows, {
    beforeRowId: 104,
    byteBudget: jsonByteLength(rows[0]!) - 1,
  });
  assert.equal(slice.end - slice.start, 1, "没有任何后缀装得下也必须保底一行");
  assert.equal(rows[slice.end - 1]?.rowId, 103, "保底行必须是最新行，游标才能推进");
  assert.equal(slice.frameCapSplitTurnId, "huge");
});

test("向上补页：游标之前没有行时返回空切片", () => {
  const rows = turnRows("t1", 3, 1);
  const slice = selectOlderTurnWindow(rows, { beforeRowId: 1, byteBudget: 1024 });
  assert.equal(slice.end - slice.start, 0);
});

test("向下补页：游标所在轮带上后缀，再按整轮向下", () => {
  const rows = [...turnRows("t1", 3, 1), ...turnRows("t2", 4, 4), ...turnRows("t3", 2, 8)];
  const slice = selectNewerTurnWindow(rows, { afterRowId: 5, byteBudget: 1024 * 1024 });
  // 游标 5 落在 t2 中段（rowId 4..7）：页 = t2 后半截 + t3 整轮；页首是接缝。
  assert.deepEqual(
    rows.slice(slice.start, slice.end).map((item) => item.rowId),
    [6, 7, 8, 9],
  );
  assert.equal(slice.frameCapSplitTurnId, undefined);
  assertEdgeAligned(rows, slice, "end");
});

test("向下补页：游标之后没有行时返回空切片", () => {
  const rows = turnRows("t1", 3, 1);
  const slice = selectNewerTurnWindow(rows, { afterRowId: 3, byteBudget: 1024 });
  assert.equal(slice.end - slice.start, 0);
});

test("向下补页：游标所在轮超预算时拆轮，取预算内最大前缀", () => {
  // 与向上补页拆轮同源的镜像 bug：fitRowPrefixWithinBudget 曾从 1 行前缀起步只涨不缩。
  const rows = turnRows("huge", 40, 101);
  const slice = selectNewerTurnWindow(rows, {
    afterRowId: 110,
    byteBudget: jsonByteLength(rows[0]!) * 3,
  });
  assert.deepEqual(
    rows.slice(slice.start, slice.end).map((item) => item.rowId),
    [111, 112, 113],
    "拆轮必须返回预算内最大前缀，而不是 1 行",
  );
  assert.equal(slice.frameCapSplitTurnId, "huge");
});

test("跳转换窗：目标轮整轮在内，且两端都是真轮边界", () => {
  const rows = [
    ...turnRows("t1", 3, 1),
    ...turnRows("t2", 4, 4),
    ...turnRows("t3", 2, 8),
    ...turnRows("t4", 5, 10),
  ];
  const slice = selectAroundTurnWindow(rows, { aroundRowId: 9, byteBudget: 1024 * 1024 });
  assert.notEqual(slice, null);
  const picked = rows.slice(slice!.start, slice!.end).map((item) => item.rowId);
  assert.ok(picked.includes(8), "目标轮必须完整（turnHeader 行 8 在内）");
  assert.ok(picked.includes(9));
  assert.ok(picked.includes(10));
  assertEdgeAligned(rows, slice!, "start");
  assertEdgeAligned(rows, slice!, "end");
});

test("跳转换窗：目标行不在投影内返回 null（不猜位置）", () => {
  const rows = turnRows("t1", 3, 1);
  assert.equal(selectAroundTurnWindow(rows, { aroundRowId: 999, byteBudget: 1024 }), null);
});

test("跳转换窗：目标轮超预算时按行切，且区间仍包含目标行", () => {
  const rows = turnRows("huge", 40, 101);
  const slice = selectAroundTurnWindow(rows, {
    aroundRowId: 120,
    byteBudget: jsonByteLength(rows[0]!) * 4,
  });
  assert.notEqual(slice, null);
  const picked = rows.slice(slice!.start, slice!.end).map((item) => item.rowId);
  assert.ok(picked.includes(120), "目标行必须落在切出的区间内");
  assert.equal(picked.length, 4);
  assert.equal(slice!.frameCapSplitTurnId, "huge");
});

test("页预算来自单帧上限减去信封预留", () => {
  const budget = resolveRowsRangeFrameBudgetBytes();
  assert.ok(budget > 0);
  assert.ok(budget < 1024 * 1024, "预算必须为信封留出余量，不能等于整帧上限");
});

// ---------------------------------------------------------------------------
// 局部字节测量（spec 规则 2b）：测量只覆盖实际候选区间、行字节缓存以行对象身份为键，
// 返回内容与「从 0 起点的全量测量」逐字节一致。以下用独立 oracle（直接求和，不共享
// 产品实现的任何前缀/缓存逻辑）做随机差分，钉住这一契约。
// ---------------------------------------------------------------------------

/** 确定性伪随机（LCG）：随机差分必须可复现，不能引入 flaky。 */
function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

const TEXT_SAMPLES = [
  "普通 ASCII 文本",
  "中文与 English 混排，还要有标点：「引号」、顿号。",
  "emoji 😀🚀🌈 组合 👨‍👩‍👧‍👦 与 ZWJ 序列",
  '转义字符 " \\\\ \n \t 与 </script>',
  "",
  "x".repeat(300),
];

function generateRandomRows(random: () => number): ConversationRow[] {
  const turnCount = 1 + Math.floor(random() * 8);
  const rows: ConversationRow[] = [];
  let rowId = 1 + Math.floor(random() * 5);
  for (let turn = 0; turn < turnCount; turn += 1) {
    const turnId = `turn-${turn}`;
    // 偶发巨轮（行数远超其它轮）与巨型工具行（单行自身就可能超预算）。
    const rowCount =
      random() < 0.15 ? 20 + Math.floor(random() * 30) : 1 + Math.floor(random() * 12);
    for (let index = 0; index < rowCount; index += 1) {
      const kind = index === 0 ? "turnHeader" : random() < 0.25 ? "toolCall" : "assistantText";
      const sample = TEXT_SAMPLES[Math.floor(random() * TEXT_SAMPLES.length)]!;
      const text = kind === "turnHeader" ? undefined : sample.repeat(1 + Math.floor(random() * 4));
      rows.push({ rowId, turnId, kind, text } as unknown as ConversationRow);
      rowId += 1 + Math.floor(random() * 3); // rowId 偶发空洞，覆盖游标落在空洞上的场景
    }
  }
  return rows;
}

function referenceBytesOf(rows: readonly ConversationRow[], start: number, end: number): number {
  let total = 0;
  for (let index = start; index < end; index += 1) total += jsonByteLength(rows[index]!);
  return total;
}

function referenceFitSuffix(
  rows: readonly ConversationRow[],
  start: number,
  end: number,
  byteBudget: number,
): number {
  let candidate = start;
  while (candidate < end - 1 && referenceBytesOf(rows, candidate, end) > byteBudget) candidate += 1;
  return candidate;
}

function referenceFitPrefix(
  rows: readonly ConversationRow[],
  start: number,
  end: number,
  byteBudget: number,
): number {
  let candidate = end;
  while (candidate > start + 1 && referenceBytesOf(rows, start, candidate) > byteBudget) {
    candidate -= 1;
  }
  return candidate;
}

/** 首个 `rowId >= target` 的下标（与产品实现同构的二分）。 */
function referenceFirstIndexAtOrAfter(rows: readonly ConversationRow[], target: number): number {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((rows[mid]?.rowId ?? Number.POSITIVE_INFINITY) < target) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** 参考实现：逻辑与产品 select* 同构，唯一差别是字节计量每次直接求和（全量口径）。 */
function referenceTail(
  rows: readonly ConversationRow[],
  input: { minRows: number; byteBudget: number },
): TurnWindowRange {
  const length = rows.length;
  if (length === 0) return { start: 0, end: 0 };
  const end = length;
  let start = turnStartAt(rows, Math.max(0, length - Math.max(1, input.minRows)));
  while (start > 0 && referenceBytesOf(rows, start, end) > input.byteBudget) {
    const next = turnEndAt(rows, start);
    if (next >= end) break;
    start = next;
  }
  if (referenceBytesOf(rows, start, end) <= input.byteBudget) return { start, end };
  const splitStart = referenceFitSuffix(rows, start, end, input.byteBudget);
  return { start: splitStart, end, frameCapSplitTurnId: rows[splitStart]?.turnId };
}

function referenceOlder(
  rows: readonly ConversationRow[],
  input: { beforeRowId: number; byteBudget: number },
): TurnWindowRange {
  let end = referenceFirstIndexAtOrAfter(rows, input.beforeRowId);
  if (end <= 0) return { start: 0, end: 0 };
  end -= 1;
  const cursorIndex = end;
  end = cursorIndex + 1;
  let start = turnStartAt(rows, cursorIndex);
  while (start > 0) {
    const candidate = turnStartAt(rows, start - 1);
    if (referenceBytesOf(rows, candidate, end) > input.byteBudget) break;
    start = candidate;
  }
  if (referenceBytesOf(rows, start, end) <= input.byteBudget) return { start, end };
  const splitStart = referenceFitSuffix(rows, start, end, input.byteBudget);
  return { start: splitStart, end, frameCapSplitTurnId: rows[splitStart]?.turnId };
}

function referenceNewer(
  rows: readonly ConversationRow[],
  input: { afterRowId: number; byteBudget: number },
): TurnWindowRange {
  const length = rows.length;
  const start = referenceFirstIndexAtOrAfter(rows, input.afterRowId + 1);
  if (start >= length) return { start: length, end: length };
  let end = turnEndAt(rows, start);
  while (end < length) {
    const candidate = turnEndAt(rows, end);
    if (referenceBytesOf(rows, start, candidate) > input.byteBudget) break;
    end = candidate;
  }
  if (referenceBytesOf(rows, start, end) <= input.byteBudget) return { start, end };
  const splitEnd = referenceFitPrefix(rows, start, end, input.byteBudget);
  return { start, end: splitEnd, frameCapSplitTurnId: rows[start]?.turnId };
}

function referenceAround(
  rows: readonly ConversationRow[],
  input: { aroundRowId: number; byteBudget: number },
): TurnWindowRange | null {
  const length = rows.length;
  const targetIndex = rows.findIndex((row) => row.rowId === input.aroundRowId);
  if (targetIndex === -1) return null;
  let start = turnStartAt(rows, targetIndex);
  let end = turnEndAt(rows, targetIndex);
  if (referenceBytesOf(rows, start, end) > input.byteBudget) {
    let end2 = targetIndex + 1;
    while (end2 < length && referenceBytesOf(rows, targetIndex, end2 + 1) <= input.byteBudget) {
      end2 += 1;
    }
    let start2 = targetIndex;
    while (start2 > 0 && referenceBytesOf(rows, start2 - 1, end2) <= input.byteBudget) start2 -= 1;
    return { start: start2, end: end2, frameCapSplitTurnId: rows[start2]?.turnId };
  }
  while (true) {
    let grew = false;
    if (end < length) {
      const candidate = turnEndAt(rows, end);
      if (referenceBytesOf(rows, start, candidate) <= input.byteBudget) {
        end = candidate;
        grew = true;
      }
    }
    if (start > 0) {
      const candidate = turnStartAt(rows, start - 1);
      if (referenceBytesOf(rows, candidate, end) <= input.byteBudget) {
        start = candidate;
        grew = true;
      }
    }
    if (!grew) return { start, end };
  }
}

function pickByteBudget(random: () => number, rows: readonly ConversationRow[]): number {
  const roll = random();
  if (roll < 0.1) return 0; // 极端：什么都装不下，必走拆轮或空窗
  if (roll < 0.3) {
    const pivot = Math.floor(random() * rows.length);
    const single = jsonByteLength(rows[pivot] ?? { rowId: 0, turnId: "", kind: "assistantText" });
    return single * (1 + Math.floor(random() * 3)); // 紧预算：拆轮高发
  }
  if (roll < 0.4) return 1024 * 1024; // 松预算：整轮高发
  return Math.floor(random() * 4096);
}

test("随机差分：局部双向测量与从 0 全量测量在四方向上返回逐字节一致的内容", () => {
  const seeds = [1, 7, 42, 2026, 99991];
  let scenarioCount = 0;
  for (const seed of seeds) {
    const random = createRandom(seed);
    for (let scenario = 0; scenario < 40; scenario += 1) {
      const rows = generateRandomRows(random);
      const budget = pickByteBudget(random, rows);
      const label = `seed=${seed} scenario=${scenario} rows=${rows.length} budget=${budget}`;
      const lastRowId = rows[rows.length - 1]?.rowId ?? 0;
      // 游标覆盖：真实 rowId、边界外、rowId 空洞、0、负值。
      const cursorPool = [lastRowId + 1, lastRowId, 0, -1, Math.floor(random() * (lastRowId + 5))];
      const beforeRowId = cursorPool[Math.floor(random() * cursorPool.length)]!;
      const afterRowId = cursorPool[Math.floor(random() * cursorPool.length)]!;
      const aroundRowId = cursorPool[Math.floor(random() * cursorPool.length)]!;
      const minRows = 1 + Math.floor(random() * 10);

      const actualTail = selectTailTurnWindow(rows, { minRows, byteBudget: budget });
      assert.deepEqual(
        actualTail,
        referenceTail(rows, { minRows, byteBudget: budget }),
        `tail ${label}`,
      );
      const actualOlder = selectOlderTurnWindow(rows, { beforeRowId, byteBudget: budget });
      assert.deepEqual(
        actualOlder,
        referenceOlder(rows, { beforeRowId, byteBudget: budget }),
        `older ${label} beforeRowId=${beforeRowId}`,
      );
      const actualNewer = selectNewerTurnWindow(rows, { afterRowId, byteBudget: budget });
      assert.deepEqual(
        actualNewer,
        referenceNewer(rows, { afterRowId, byteBudget: budget }),
        `newer ${label} afterRowId=${afterRowId}`,
      );
      const actualAround = selectAroundTurnWindow(rows, { aroundRowId, byteBudget: budget });
      assert.deepEqual(
        actualAround,
        referenceAround(rows, { aroundRowId, byteBudget: budget }),
        `around ${label} aroundRowId=${aroundRowId}`,
      );
      scenarioCount += 1;
    }
  }
  assert.ok(scenarioCount >= 200, `随机场景过少：${scenarioCount}`);
});

test("随机差分：测量器任意查询序列与全量求和逐值一致", () => {
  const random = createRandom(314159);
  for (let round = 0; round < 50; round += 1) {
    const rows = generateRandomRows(random);
    const counter = createRangeByteCounter(rows);
    for (let query = 0; query < 60; query += 1) {
      const start = Math.floor(random() * (rows.length + 1));
      const end = start + Math.floor(random() * (rows.length + 1 - start));
      assert.equal(
        counter(start, end),
        referenceBytesOf(rows, start, end),
        `round=${round} query=${query} rows=${rows.length} [${start}, ${end})`,
      );
    }
  }
});

test("随机差分：空行集与单行集不退化", () => {
  const counter = createRangeByteCounter([]);
  assert.equal(counter(0, 0), 0);
  const single = [textRow(1, "t", "只有一行")];
  const singleCounter = createRangeByteCounter(single);
  assert.equal(singleCounter(0, 1), jsonByteLength(single[0]!));
  assert.equal(singleCounter(1, 1), 0);
  assert.deepEqual(selectTailTurnWindow([], { minRows: 6, byteBudget: 1024 }), {
    start: 0,
    end: 0,
  });
});

test("尾窗不再序列化无关前缀：无拆轮尾窗的测量集恰为候选区间", () => {
  // 前缀 900 行（与尾部完全同构的行形）+ 尾部两轮；窗口只覆盖尾部 ~8 行。
  // 旧实现首查把 [0, end) 全量序列化——这一断言在旧实现下会得到 908 而失败。
  const prefixRows = Array.from({ length: 900 }, (_, index) =>
    textRow(index + 1, `p${Math.floor(index / 100)}`, "前缀行"),
  );
  const rows = [...prefixRows, ...turnRows("tail1", 4, 901), ...turnRows("tail2", 4, 905)];
  const before = rowByteSerializationCount.value;
  const slice = selectTailTurnWindow(rows, { minRows: 6, byteBudget: 1024 * 1024 });
  const serialized = rowByteSerializationCount.value - before;
  assert.equal(
    serialized,
    rows.length - slice.start,
    "无拆轮尾窗只序列化候选区间，不得上溯 900 行无关前缀",
  );
});

test("行字节缓存：同一批行对象重复取窗零新增序列化", () => {
  const rows = [...turnRows("t1", 5, 1), ...turnRows("t2", 6, 6), ...turnRows("t3", 4, 12)];
  const lastRowId = rows[rows.length - 1]!.rowId;
  // 第一轮：四方向各跑一次（大预算让扩展覆盖整个行集，所有行对象恰好各测一遍）。
  const before = rowByteSerializationCount.value;
  selectTailTurnWindow(rows, { minRows: 6, byteBudget: 1024 * 1024 });
  selectOlderTurnWindow(rows, { beforeRowId: lastRowId + 1, byteBudget: 1024 * 1024 });
  selectAroundTurnWindow(rows, { aroundRowId: lastRowId, byteBudget: 1024 * 1024 });
  selectNewerTurnWindow(rows, { afterRowId: 0, byteBudget: 1024 * 1024 });
  const firstPass = rowByteSerializationCount.value - before;
  assert.equal(firstPass, rows.length, "首轮四方向恰好把整个行集各序列化一次");
  // 第二轮：完全相同的输入——行字节缓存以行对象身份命中，零新增序列化。
  selectTailTurnWindow(rows, { minRows: 6, byteBudget: 1024 * 1024 });
  selectOlderTurnWindow(rows, { beforeRowId: lastRowId + 1, byteBudget: 1024 * 1024 });
  selectAroundTurnWindow(rows, { aroundRowId: lastRowId, byteBudget: 1024 * 1024 });
  selectNewerTurnWindow(rows, { afterRowId: 0, byteBudget: 1024 * 1024 });
  assert.equal(
    rowByteSerializationCount.value - before - firstPass,
    0,
    "行字节缓存必须以行对象身份复用，同一行跨方向、跨取窗只序列化一次",
  );
});
