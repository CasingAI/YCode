import assert from "node:assert/strict";
import test from "node:test";
import type {
  BackgroundWorkSummary,
  ToolCallRow,
  V4ConversationPlanEntry,
} from "@zcode/shared/zcode-protocol-v4";
import { resolvePlanDirectoryItemOverview } from "../src/app-shell/PlanDirectorySidePane.js";
import {
  buildConversationStatusPanelModel,
  buildSessionPlansModel,
  conversationHasSandboxToolEvidence,
  resolveSoleRunningWorkflowRunTarget,
  shouldCoverSandboxConsoleAsDead,
  shouldKeepConversationStatusPanel,
  shouldRenderSandboxSection,
} from "../src/v4/conversationStatusPanelModel.js";

/** 造一条目录项 = 一份计划文件。 */
function planEntry(input: {
  planId: string;
  markdown?: string;
  title?: string;
  overview?: string;
  createdAt?: string;
  toolCallId?: string;
}): V4ConversationPlanEntry {
  return {
    planId: input.planId,
    planFilePath: `/repo/.zcode/plans/sess_1/${input.planId}.md`,
    markdown: input.markdown ?? `# ${input.planId}`,
    ...(input.title === undefined ? {} : { title: input.title }),
    ...(input.overview === undefined ? {} : { overview: input.overview }),
    ...(input.createdAt === undefined ? {} : { createdAt: input.createdAt }),
    ...(input.toolCallId === undefined ? {} : { toolCallId: input.toolCallId }),
  };
}

test("会话计划目录模型只把 overview 作为摘要来源", () => {
  const model = buildSessionPlansModel([
    planEntry({
      planId: "a",
      title: "优化计划目录",
      overview: "让目录保持紧凑，不展示计划正文。",
      markdown: "# 优化计划目录\n\n这里是完整计划正文，包含实现步骤。",
    }),
  ]);
  const item = model?.items[0];
  assert.equal(item?.title, "优化计划目录");
  assert.equal(item?.overview, "让目录保持紧凑，不展示计划正文。");
  assert.match(item?.markdown ?? "", /完整计划正文/);
});

test("会话计划目录模型在 overview 缺失时不从 markdown 推导摘要", () => {
  const model = buildSessionPlansModel([
    planEntry({
      planId: "a",
      title: "历史计划",
      markdown: "# 历史计划\n\n这里只有正文，没有概述。",
    }),
  ]);
  const item = model?.items[0];
  assert.equal(item?.title, "历史计划");
  assert.equal(item?.overview, undefined);
});

test("计划目录项摘要只解析 overview，不回退 markdown 正文", () => {
  const itemWithOverview = {
    overview: "  短概述  ",
    markdown: "这里是完整计划正文",
  };
  const itemWithoutOverview = {
    markdown: "这里是完整计划正文",
  };
  assert.equal(resolvePlanDirectoryItemOverview(itemWithOverview), "短概述");
  assert.equal(resolvePlanDirectoryItemOverview(itemWithoutOverview), undefined);
});

test("会话计划目录模型：一条文件一条目录项，不筛选也不重排", () => {
  // 顺序就是协议给的顺序（CLI 已排好），这里原样透传——重排只会在两端制造分歧。
  const model = buildSessionPlansModel([
    planEntry({ planId: "c", title: "最新" }),
    planEntry({ planId: "a", title: "最旧" }),
    planEntry({ planId: "b", title: "居中" }),
  ]);
  assert.deepEqual(
    model?.items.map((item) => item.planId),
    ["c", "a", "b"],
  );
});

test("会话计划目录模型：空与缺席都返回 null，让状态面板分区整体不出现", () => {
  assert.equal(buildSessionPlansModel(undefined), null);
  assert.equal(buildSessionPlansModel([]), null);
});

test("会话计划目录模型：没有 toolCallId 的历史计划文件照常成项", () => {
  const model = buildSessionPlansModel([planEntry({ planId: "legacy", title: "历史计划" })]);
  const item = model?.items[0];
  assert.equal(item?.planId, "legacy");
  assert.equal(item?.toolCallId, undefined);
  assert.equal(item?.createdAt, undefined);
  assert.ok(item?.markdown);
});

// 沙盒分区门控（三态点检的逻辑面）：投影 alive=true 开门 / false 关门 /
// null（未观测）回退工具卡证据。null 绝不能被读成死亡，否则模型工具路径
// 创建的实例会被误关门（回归）。
test("沙盒分区门控：三态——确认活开门，确认死关门，未观测看工具卡", () => {
  // 主路径：投影已确认活着 + 有会话 + 有打开入口 → 面板出现。
  assert.equal(
    shouldRenderSandboxSection({
      parentSessionId: "sess_1",
      hasOpenHandler: true,
      sandboxAlive: true,
    }),
    true,
  );
  // 投影已确认死亡、时间线也有 Sandbox 卡 → 关门。
  // 卡是历史，不能把已销毁的实例留在右上角。
  assert.equal(
    shouldRenderSandboxSection({
      parentSessionId: "sess_1",
      hasOpenHandler: true,
      sandboxAlive: false,
      sandboxToolEvidence: true,
    }),
    false,
  );
  // 无会话上下文（目录/选择态）→ 不开门，避免无身份查询。
  assert.equal(
    shouldRenderSandboxSection({
      parentSessionId: null,
      hasOpenHandler: true,
      sandboxAlive: true,
    }),
    false,
  );
  // 无打开入口 → 不开门。
  assert.equal(
    shouldRenderSandboxSection({
      parentSessionId: "sess_1",
      hasOpenHandler: false,
      sandboxAlive: true,
    }),
    false,
  );
  // 回归分支：新 CLI 投影存在但未观测（alive=null）+ 有工具卡证据
  // （模型 Sandbox 工具刚创建实例、投影尚未被已确认写入触碰）→ 仍开门。
  assert.equal(
    shouldRenderSandboxSection({
      parentSessionId: "sess_1",
      hasOpenHandler: true,
      sandboxAlive: null,
      sandboxToolEvidence: true,
    }),
    true,
  );
  // 未观测、但时间线也没有沙盒卡 → 不开门。
  assert.equal(
    shouldRenderSandboxSection({
      parentSessionId: "sess_1",
      hasOpenHandler: true,
      sandboxAlive: null,
      sandboxToolEvidence: false,
    }),
    false,
  );
  // 缺省（undefined 即未观测）+ 有工具卡证据 → 仍开门（旧调用兼容）。
  assert.equal(
    shouldRenderSandboxSection({
      parentSessionId: "sess_1",
      hasOpenHandler: true,
      sandboxToolEvidence: true,
    }),
    true,
  );
});

test("时间线现役或历史 Sandbox 工具卡都算入口证据", () => {
  assert.equal(conversationHasSandboxToolEvidence(undefined), false);
  assert.equal(conversationHasSandboxToolEvidence([]), false);
  assert.equal(conversationHasSandboxToolEvidence([{ kind: "toolCall", toolName: "Bash" }]), false);
  for (const toolName of ["Sandbox", "JSVM"]) {
    assert.equal(conversationHasSandboxToolEvidence([{ kind: "toolCall", toolName }]), true);
  }
});

// 卸载闸门：hasContent 不含沙盒。干净工作区里第一次 Sandbox 跑完，必须留下整块面板，
// 否则右上角入口没有落点。已结束 run 的同类洞沿用同一道门。
test("状态面板卸载闸门：只剩活沙盒或已结束工作流时仍留下面板", () => {
  assert.equal(
    shouldKeepConversationStatusPanel({
      hasContent: false,
      canRenderEndedWorkflows: false,
      canRenderSandbox: true,
    }),
    true,
  );
  assert.equal(
    shouldKeepConversationStatusPanel({
      hasContent: false,
      canRenderEndedWorkflows: true,
      canRenderSandbox: false,
    }),
    true,
  );
  assert.equal(
    shouldKeepConversationStatusPanel({
      hasContent: true,
      canRenderEndedWorkflows: false,
      canRenderSandbox: false,
    }),
    true,
  );
  assert.equal(
    shouldKeepConversationStatusPanel({
      hasContent: false,
      canRenderEndedWorkflows: false,
      canRenderSandbox: false,
    }),
    false,
  );
});

// 控制台死亡覆盖判定（三态点检的逻辑面）：投影 alive=false（已确认死亡）
// 即覆盖；alive=null（未观测）一律不盖。null 绝不能被读成死亡，否则模型工具
// 路径创建的存活实例会被整页盖「已死亡」（回归）。
test("沙盒控制台死亡覆盖：确认死才盖，未观测不盖，快照兜底", () => {
  // 主路径：重置后投影已确认死亡 → 整页覆盖，只留关闭。
  assert.equal(
    shouldCoverSandboxConsoleAsDead({
      projectionAlive: false,
      snapshotAlive: null,
    }),
    true,
  );
  // 投影已确认活着 → 不盖。
  assert.equal(
    shouldCoverSandboxConsoleAsDead({
      projectionAlive: true,
      snapshotAlive: true,
    }),
    false,
  );
  // 回归分支：投影未观测（新 CLI 初始态 alive=null，实例实际存活）→ 不盖。
  assert.equal(
    shouldCoverSandboxConsoleAsDead({
      projectionAlive: null,
      snapshotAlive: null,
    }),
    false,
  );
  // 缺省（undefined 即未观测，旧 CLI 快照缺席键）→ 不盖。
  assert.equal(
    shouldCoverSandboxConsoleAsDead({
      projectionAlive: undefined,
      snapshotAlive: null,
    }),
    false,
  );
  // 快照兜底：内容快照 alive:false 即盖（投影抖动时仍能表达死亡）。
  assert.equal(
    shouldCoverSandboxConsoleAsDead({
      projectionAlive: true,
      snapshotAlive: false,
    }),
    true,
  );
});

// ── 终端分区 = 后台任务 + 前台运行中的 Bash 工具调用
// （docs/specs/conversation-status-panel-terminals.md）──

/** 造一条 Bash 工具行（schema 最小必填集）。 */
function bashRow(input: {
  rowId: number;
  toolCallId: string;
  command?: string;
  status?: ToolCallRow["status"];
  toolName?: string;
  backgrounded?: true;
  workId?: string;
  startedAt?: number;
}): ToolCallRow {
  const command = input.command ?? "pnpm typecheck";
  return {
    rowId: input.rowId,
    turnId: "turn_1",
    createdAt: 1_000,
    createdAtSeq: input.rowId,
    kind: "toolCall",
    toolCallId: input.toolCallId,
    toolName: input.toolName ?? "Bash",
    status: input.status ?? "running",
    inputText: JSON.stringify({ command }),
    input: { command },
    ...(input.backgrounded ? { backgrounded: true as const } : {}),
    ...(input.workId ? { workId: input.workId } : {}),
    ...(input.startedAt === undefined ? {} : { startedAt: input.startedAt }),
  };
}

function backgroundBashWork(input: { workId: string; startedAt: number }): BackgroundWorkSummary {
  return {
    workId: input.workId,
    kind: "bash",
    title: "启动本机预览服务",
    status: "running",
    startedAt: input.startedAt,
    anchorRowId: null,
  };
}

test("终端分区并入前台运行中的 Bash 行：题名取命令、不可停止、身份取 toolCallId", () => {
  const model = buildConversationStatusPanelModel({
    conversationRows: [
      bashRow({
        rowId: 7,
        toolCallId: "call_1",
        command: "pnpm verify:pre-push",
        startedAt: 5_000,
      }),
    ],
  });
  const work = model.runningBashWorks[0];
  assert.equal(work?.kind, "bash");
  assert.equal(work?.title, "pnpm verify:pre-push");
  assert.equal(work?.foreground, true);
  // 前台调用没有独立 cancel 入口，停止按钮必须缺席。
  assert.equal(work?.cancellable, false);
  assert.equal(work?.workId, "call_1");
  assert.equal(work?.anchorRowId, 7);
  assert.equal(work?.startedAt, 5_000);
  // 只有前台 Bash 在跑、其余全空时面板也必须留下（卸载闸门）。
  assert.equal(model.hasContent, true);
});

test("终端分区混排：后台任务与前台 Bash 行同时在场", () => {
  const model = buildConversationStatusPanelModel({
    backgroundWorks: [backgroundBashWork({ workId: "task_1", startedAt: 1_000 })],
    conversationRows: [bashRow({ rowId: 7, toolCallId: "call_1", startedAt: 2_000 })],
  });
  assert.deepEqual(
    model.runningBashWorks.map((work) => work.workId),
    ["task_1", "call_1"],
  );
});

test("转后台的行与已结束的行都不产生前台派生行", () => {
  const model = buildConversationStatusPanelModel({
    backgroundWorks: [backgroundBashWork({ workId: "task_1", startedAt: 3_000 })],
    conversationRows: [
      // 转后台：行带 backgrounded + workId，后台条目单独表达它。
      bashRow({ rowId: 8, toolCallId: "call_2", backgrounded: true, workId: "task_1" }),
      // 已结束：status 离开 running。
      bashRow({ rowId: 9, toolCallId: "call_3", status: "success" }),
      // 非运行中工具：不进终端分区。
      bashRow({ rowId: 10, toolCallId: "call_4", toolName: "Read", command: "README.md" }),
      // 真正的前台运行中命令。
      bashRow({ rowId: 11, toolCallId: "call_5", command: "pnpm lint" }),
    ],
  });
  assert.deepEqual(
    model.runningBashWorks.map((work) => work.workId),
    ["task_1", "call_5"],
  );
});

test("前台 Bash 缺 startedAt 的旧行取哨兵值沉底，不编造假起点", () => {
  const model = buildConversationStatusPanelModel({
    conversationRows: [bashRow({ rowId: 12, toolCallId: "call_6" })],
  });
  assert.equal(model.runningBashWorks[0]?.startedAt, Number.MAX_SAFE_INTEGER);
});

test("前台 Bash 题名优先使用与聊天一致的描述，不显示命令", () => {
  const row = bashRow({ rowId: 13, toolCallId: "call_7" });
  row.input = { description: "  检查工作区类型  ", command: "pnpm typecheck" };
  const model = buildConversationStatusPanelModel({ conversationRows: [row] });
  assert.equal(model.runningBashWorks[0]?.title, "检查工作区类型");
});

test("前台 Bash 题名兼容仅有序列化输入的旧快照", () => {
  const row = bashRow({ rowId: 13, toolCallId: "call_7" });
  row.input = undefined;
  row.inputText = JSON.stringify({ description: "运行类型检查", command: "pnpm typecheck" });
  assert.equal(
    buildConversationStatusPanelModel({ conversationRows: [row] }).runningBashWorks[0]?.title,
    "运行类型检查",
  );
});

test("前台 Bash 题名缺少有效描述时依次回退命令、原始输入与工具名", () => {
  const row = bashRow({ rowId: 13, toolCallId: "call_7" });
  for (const key of ["command", "cmd", "script"]) {
    row.input = { description: "  ", [key]: " pnpm lint " };
    assert.equal(
      buildConversationStatusPanelModel({ conversationRows: [row] }).runningBashWorks[0]?.title,
      "pnpm lint",
    );
  }
  row.input = {};
  row.inputText = "原始输入";
  assert.equal(
    buildConversationStatusPanelModel({ conversationRows: [row] }).runningBashWorks[0]?.title,
    "原始输入",
  );
  row.inputText = " ";
  assert.equal(
    buildConversationStatusPanelModel({ conversationRows: [row] }).runningBashWorks[0]?.title,
    "Bash",
  );
});

test("composer 徽标直达被前台运行中的 Bash 挡住：终端在场时 workflow 不得直达", () => {
  const model = buildConversationStatusPanelModel({
    conversationRows: [bashRow({ rowId: 14, toolCallId: "call_8" })],
  });
  assert.equal(
    resolveSoleRunningWorkflowRunTarget({
      runningBashWorks: model.runningBashWorks,
      runningSubagentWorks: model.runningSubagentWorks,
      runningWorkflowRuns: model.runningWorkflowRuns,
    }),
    null,
  );
});
