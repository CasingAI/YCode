import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationRow } from "@zcode/shared/zcode-protocol-v4";
import { ConversationShareService } from "../src/conversation-share/conversationShareService.js";
import { ConversationShareServiceError } from "../src/conversation-share/conversationShare.js";

// loadAllRows 是分享服务内部的分页读取入口：这里直接验证“只有选中轮次的行被保留”，
// 以及 rowAnchors 先解析锚点再按轮次过滤的两遍分页语义。

type RowRangeParams = {
  beforeRowId?: number;
  limit: number;
};

type RowRangeResult = {
  rows: ConversationRow[];
  atSeq: number;
  atRevision: number;
  atLogEpoch: string;
  hasMore: boolean;
};

function createRow(
  rowId: number,
  productTurnId: string | undefined,
  kind: "turnHeader" | "userInput" | "assistantText" = "assistantText",
): ConversationRow {
  return {
    kind,
    rowId,
    turnId: `turn-${productTurnId ?? "unknown"}`,
    ...(productTurnId === undefined ? {} : { productTurnId }),
    createdAt: rowId,
    createdAtSeq: rowId,
    ...(kind === "userInput"
      ? { text: `user-${rowId}`, origin: "realUser" }
      : kind === "assistantText"
        ? { text: `assistant-${rowId}`, state: "completed" }
        : {
            origin: "userInput",
            executionKind: "agent",
            state: "completed",
            startedAt: rowId,
            endedAt: rowId,
          }),
  } as ConversationRow;
}

function turnRows(headerRowId: number, productTurnId: string): ConversationRow[] {
  return [
    createRow(headerRowId, productTurnId, "turnHeader"),
    createRow(headerRowId + 1, productTurnId, "userInput"),
    createRow(headerRowId + 2, productTurnId),
    createRow(headerRowId + 3, productTurnId),
  ];
}

// 3 个轮次、12 行、3 页（pageSize=4）。pages 从尾部向前：rowId 9-12 / 5-8 / 1-4。
const ROWS: ConversationRow[] = [...turnRows(1, "p1"), ...turnRows(5, "p2"), ...turnRows(9, "p3")];

function createFakeAgent(rows: ConversationRow[], pageSize = 4) {
  const requests: RowRangeParams[] = [];
  return {
    requests,
    async conversationRowsRangeV4(params: RowRangeParams): Promise<RowRangeResult> {
      requests.push({ ...params });
      const eligible =
        params.beforeRowId === undefined
          ? rows
          : rows.filter((row) => row.rowId < params.beforeRowId!);
      const page = eligible.slice(-Math.min(pageSize, params.limit));
      return {
        rows: page,
        atSeq: page.length,
        atRevision: 7,
        atLogEpoch: "epoch-1",
        hasMore: eligible.length > page.length,
      };
    },
  };
}

type LoadAllRowsAccess = {
  loadAllRows(
    input: { workspacePath: string; sessionId: string },
    agentService: unknown,
    selection?: unknown,
  ): Promise<{ rows: ConversationRow[]; revision: number; logEpoch: string }>;
};

function createServiceAgent(agent: unknown): LoadAllRowsAccess {
  const service = new ConversationShareService({
    zcodeAgentService: agent as never,
    client: {} as never,
    artifactSource: {} as never,
  });
  return service as unknown as LoadAllRowsAccess;
}

const INPUT = { workspacePath: "/tmp/share-workspace", sessionId: "session-1" };

test("productTurns 选择在分页过程中只保留选中轮次的行与全部 turnHeader", async () => {
  const agent = createFakeAgent(ROWS);
  const service = createServiceAgent(agent);

  const read = await service.loadAllRows(INPUT, agent, {
    kind: "productTurns",
    productTurnIds: ["p2"],
  });

  // 选中 p2 的 5-8 行 + 全部 turnHeader（1/5/9，轮次序号需要）。
  assert.deepEqual(
    read.rows.map((row) => row.rowId),
    [1, 5, 6, 7, 8, 9],
  );
  // 未选中轮次的正文行不驻留。
  for (const rowId of [2, 3, 4, 10, 11, 12]) {
    assert.equal(
      read.rows.some((row) => row.rowId === rowId),
      false,
      `rowId=${rowId} 不应被保留`,
    );
  }
  assert.equal(read.revision, 7);
  assert.equal(read.logEpoch, "epoch-1");
  // 分页仍需遍历全部页面（内存下推不减少读取页数）。
  assert.deepEqual(
    agent.requests.map((request) => request.beforeRowId),
    [undefined, 9, 5],
  );
});

test("rowAnchors 先解析锚点再第二遍只累积选中轮次", async () => {
  const agent = createFakeAgent(ROWS);
  const service = createServiceAgent(agent);

  const read = await service.loadAllRows(INPUT, agent, {
    kind: "rowAnchors",
    rowIds: [6],
  });

  // 锚点 6 属于 p2，与 productTurns 选择结果一致。
  assert.deepEqual(
    read.rows.map((row) => row.rowId),
    [1, 5, 6, 7, 8, 9],
  );
  // 第一遍解析锚点 + 第二遍累积选中行，共 6 次分页请求。
  assert.equal(agent.requests.length, 6);
});

test("rowAnchors 锚点不存在时保持 invalid_selection 语义", async () => {
  const agent = createFakeAgent(ROWS);
  const service = createServiceAgent(agent);

  await assert.rejects(
    service.loadAllRows(INPUT, agent, { kind: "rowAnchors", rowIds: [999] }),
    (error: unknown) => {
      assert.ok(error instanceof ConversationShareServiceError);
      assert.equal(error.kind, "invalid_selection");
      assert.match(error.message, /A selected row no longer exists/u);
      return true;
    },
  );
});

test("不传 selection 时保持返回全部行的原有行为", async () => {
  const agent = createFakeAgent(ROWS);
  const service = createServiceAgent(agent);

  const read = await service.loadAllRows(INPUT, agent);

  assert.deepEqual(
    read.rows.map((row) => row.rowId),
    ROWS.map((row) => row.rowId),
  );
  assert.equal(agent.requests.length, 3);
});

test("跨页 rowId 顺序被破坏时仍抛全局有序校验错误", async () => {
  const brokenRows: ConversationRow[] = [
    createRow(1, "p1"),
    createRow(4, "p1"),
    createRow(3, "p1"),
  ];
  const agent = createFakeAgent(brokenRows, 2);
  const service = createServiceAgent(agent);

  await assert.rejects(
    service.loadAllRows(INPUT, agent, { kind: "productTurns", productTurnIds: ["p1"] }),
    (error: unknown) => {
      assert.ok(error instanceof ConversationShareServiceError);
      assert.equal(error.kind, "invalid_contract");
      assert.match(error.message, /not globally ordered/u);
      return true;
    },
  );
});
