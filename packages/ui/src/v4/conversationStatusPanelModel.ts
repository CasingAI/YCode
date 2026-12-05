import { normalizeZCodeToolName, type GitRepositorySummary } from "@zcode/shared";
import type {
  BackgroundWorkSummary,
  ConversationRow,
  GoalState,
  PlanState,
  RunningSubagentSummary,
  ToolCallRow,
  V4ConversationPlanEntry,
  WorkflowRunState,
} from "@zcode/shared/zcode-protocol-v4";
import { workflowRunStepCounts } from "@/v4/workflowRunCardJoin.js";

export interface ConversationStatusPanelGitModel {
  branchName: string | null;
  headRefType: GitRepositorySummary["headRefType"];
  dirtyFileCount: number;
  added: number;
  removed: number;
  ahead: number;
  behind: number;
  isClean: boolean;
}

export interface ConversationStatusPanelPlanModel {
  items: PlanState["items"];
  displayItems: PlanState["items"];
  completedCount: number;
  waitingCount: number;
  totalCount: number;
}

/**
 * 一条目录项 = 一份计划文件（协议条目，形状由 `v4ConversationPlanEntrySchema` 定）。
 * 数组已由 CLI 按创建时间降序排好，UI 不重排：排序只有一处实现，两端不可能给出不同顺序。
 */
export type ConversationStatusPanelSessionPlanItem = V4ConversationPlanEntry;

export interface ConversationStatusPanelSessionPlansModel {
  items: ConversationStatusPanelSessionPlanItem[];
}

export interface ConversationStatusPanelRunningSubagent extends RunningSubagentSummary {
  controlWorkId?: string;
  cancellable?: boolean;
}

/**
 * Workflows 分区的一行。
 *
 * 字段成三簇，因为三种事实各自可以缺席：`status` / `nodesSettled` / `nodesTotal` 来自
 * `workflowRuns` 投影；`title` / `startedAt` 是后台任务的静态元数据；`workId` /
 * `cancellable` 是 Stop 的前提，只在后台任务仍 running 时出现。**缺席用字段不存在表达，
 * 而不是 0 或空串**——渲染层据此决定这行有没有状态词/步数、有没有时长、能不能停，一个假
 * 的 0/0 会显示成「一步都没跑」。分簇的理由见 `buildRunningWorkflowRuns`。
 */
export interface ConversationStatusPanelWorkflowRun {
  /** 身份与 React key；偏斜降级行用 workId 顶替（两者本就 ≡）。 */
  runId: string;
  /** 缺席即该行不可点（没有可开的详情页 tab），与投影里 run 无 toolCallId 同义。 */
  toolCallId?: string;
  /** 有 run 支撑才有状态词；降级行没有。 */
  status?: "pending" | "running";
  nodesSettled?: number;
  nodesTotal?: number;
  /**
   * 展示名。**`title ≡ workId` 即「未命名」**，渲染层据此换成 i18n 兜底名：core 的
   * `workflowTaskSubject` 兜底链最终落到 taskId（≡ runId ≡ workId），而投影把非空
   * description 原样抄进 title——所以「题名恰好等于 id」是唯一可靠的未命名信号。
   * 模型不做这个替换（i18n 不属于模型层），只保证 title 原样透出。
   */
  title?: string;
  startedAt?: number;
  /** 停止按钮要的控制句柄；只在 work 仍 running 时出现（已结束的 work 没有可取消的东西）。 */
  workId?: string;
  cancellable?: boolean;
}

/**
 * 「打开哪个 run 的详情页」的意图。会话与 workspace 身份由宿主补齐，面板不感知 scope
 * （与工具卡走同一个 handler，不存在第二条打开路径）。
 *
 * 住在模型文件而不是组件里：composer 徽标的直达判定（`resolveSoleRunningWorkflowRunTarget`）
 * 与面板行产出同一形状，组件层从模型取类型，不反向依赖。
 */
export interface ConversationStatusPanelWorkflowRunTarget {
  runId: string;
  toolCallId: string;
  workflowName?: string;
}

/**
 * 面板行 → 打开意图。无 `toolCallId` 即 null（没有可开的详情页 tab）。名字只在真有时带上：
 * `title ≡ runId` 是未命名 run 的兜底样子（core 的 workflowTaskSubject 落到 taskId），把 runId
 * 冻进 tab 标签比通用兜底名更糟。面板行与 composer 徽标直达共用这一处换算。
 */
export function workflowRunOpenTarget(
  run: ConversationStatusPanelWorkflowRun,
): ConversationStatusPanelWorkflowRunTarget | null {
  if (!run.toolCallId) return null;
  return {
    runId: run.runId,
    toolCallId: run.toolCallId,
    ...(run.title && run.title !== run.runId ? { workflowName: run.title } : {}),
  };
}

/**
 * 沙盒分区门控（docs/specs/sandbox-projection-push.md）：会话上下文 + 会话投影的
 * 活实例存在性（三态）。与 ConversationStatusPanel 的 canRenderSandbox 同规则抽纯，
 * 方便单测钉死：parentSessionId 缺席（目录/选择态等无会话上下文）不开门。
 * 投影已确认活着（alive=true）→ 开门。投影已确认死亡（alive=false）→ 关门，
 * 聊天卡留着也不开（卡是历史，重置/回收/进程退出后堆已经没了）。
 * 投影未观测（alive=null：新 CLI 初始态、旧 CLI 快照缺席键、或已确认死亡被
 * 模型工具成功撤销后）时，才拿时间线里的 Sandbox 卡临时顶住——null 绝不能
 * 被读成死亡，否则模型工具路径创建的实例会被误关门（回归见 spec）。
 */
export function shouldRenderSandboxSection(input: {
  parentSessionId?: string | null;
  hasOpenHandler: boolean;
  sandboxAlive?: boolean | null;
  sandboxToolEvidence?: boolean;
}): boolean {
  if (!input.parentSessionId || !input.hasOpenHandler) return false;
  if (input.sandboxAlive === true) return true;
  if (input.sandboxAlive === false) return false;
  // null / undefined 均为未观测：回退工具卡证据旧语义，绝不能读成死亡。
  return Boolean(input.sandboxToolEvidence);
}

/** 时间线里出现过 Sandbox 工具卡，作为存在性查询未判定时的入口证据。 */
export function conversationHasSandboxToolEvidence(
  rows: readonly { kind: string; toolName?: string }[] | undefined,
): boolean {
  return Boolean(
    rows?.some((row) => row.kind === "toolCall" && normalizeZCodeToolName(row.toolName) === "JSVM"),
  );
}

/**
 * 状态面板卸载闸门。`hasContent` 只认 Git / Goal / Todo / 后台任务，活沙盒
 * 与已结束工作流都不在模型里。任一为真就必须留下整块面板（含收起胶囊），
 * 否则入口没有落点——沙盒刚跑完且还活着、工作区又干净时，正是用户去右上角找入口的时刻。
 */
export function shouldKeepConversationStatusPanel(input: {
  hasContent: boolean;
  canRenderEndedWorkflows: boolean;
  canRenderSandbox: boolean;
}): boolean {
  return input.hasContent || input.canRenderEndedWorkflows || input.canRenderSandbox;
}

/**
 * 控制台死亡覆盖判定（docs/specs/sandbox-projection-push.md）：会话投影已确认
 * 死亡（alive=false）即覆盖；投影未观测（alive=null：首帧未到、新 CLI 初始态、
 * 旧 CLI 快照缺席键）前不盖——null 绝不能被读成死亡，否则模型工具路径创建的
 * 存活实例会被整页盖「已死亡」（回归见 spec）。
 * 内容快照自身的 alive:false 保留为兜底（双通道一致指向死亡才盖，任一活着都不盖）。
 * 与 SandboxConsoleSidePane 的 dead 同规则抽纯，方便单测钉死。
 */
export function shouldCoverSandboxConsoleAsDead(input: {
  projectionAlive?: boolean | null;
  snapshotAlive?: boolean | null;
}): boolean {
  // false=已确认死亡才盖；null/undefined=未观测一律不盖，绝不能读成死亡。
  if (input.projectionAlive === false) return true;
  return input.snapshotAlive === false;
}

export interface ConversationStatusPanelModel {
  hasContent: boolean;
  git: ConversationStatusPanelGitModel | null;
  goal: GoalState | null;
  sessionPlans: ConversationStatusPanelSessionPlansModel | null;
  plan: ConversationStatusPanelPlanModel | null;
  runningBashWorks: ConversationStatusPanelTerminalWork[];
  runningSubagentWorks: ConversationStatusPanelRunningSubagent[];
  runningWorkflowRuns: ConversationStatusPanelWorkflowRun[];
}

/**
 * 终端分区的一行（docs/specs/conversation-status-panel-terminals.md）：
 * 后台 bash work 原样，或前台运行中的 Bash 工具调用派生行。
 *
 * 前台派生行 `foreground: true`：workId 是 toolCallId 而非 taskId，没有后台任务
 * 侧栏可开，也没有独立 cancel 入口——所以 `cancellable` 恒为 false，渲染层据此
 * 不出停止按钮与打开入口。两源身份不同（taskId vs toolCallId），不做跨源去重。
 */
export interface ConversationStatusPanelTerminalWork extends BackgroundWorkSummary {
  foreground?: boolean;
}

interface BuildConversationStatusPanelModelInput {
  isOfficeMode?: boolean;
  gitSummary?: GitRepositorySummary | null;
  gitDirtyFileCount?: number;
  gitWorktreeChangeSummary?: { added: number; removed: number } | null;
  goal?: GoalState | null;
  sessionPlans?: readonly V4ConversationPlanEntry[];
  plan?: PlanState | null;
  backgroundWorks?: readonly BackgroundWorkSummary[];
  runningSubagents?: readonly RunningSubagentSummary[];
  workflowRuns?: readonly WorkflowRunState[];
  /** 会话行窗口（snapshot.rows.window）：前台运行中的 Bash 行从这里就地派生。 */
  conversationRows?: readonly ConversationRow[];
}

function buildGitModel({
  gitSummary,
  gitDirtyFileCount = 0,
  gitWorktreeChangeSummary,
}: Pick<
  BuildConversationStatusPanelModelInput,
  "gitSummary" | "gitDirtyFileCount" | "gitWorktreeChangeSummary"
>): ConversationStatusPanelGitModel | null {
  if (!gitSummary?.isGitAvailable || !gitSummary.isRepository) {
    return null;
  }
  const added = gitWorktreeChangeSummary?.added ?? 0;
  const removed = gitWorktreeChangeSummary?.removed ?? 0;
  // v4 之前只要是 Git repository 就创建 Git model，导致 clean repo
  // 也挂出右上角状态卡；旧 ChatView 只在 worktree 有行级变化时展示 Git Tools。
  if (added + removed <= 0) {
    return null;
  }
  const isClean =
    !gitSummary.isDirty &&
    gitDirtyFileCount === 0 &&
    added === 0 &&
    removed === 0 &&
    gitSummary.ahead === 0;

  return {
    branchName: gitSummary.branchName,
    headRefType: gitSummary.headRefType,
    dirtyFileCount: gitDirtyFileCount,
    added,
    removed,
    ahead: gitSummary.ahead,
    behind: gitSummary.behind,
    isClean,
  };
}

function buildPlanModel(plan: PlanState | null | undefined) {
  if (!plan || plan.items.length === 0) {
    return null;
  }
  const completed = plan.items.filter((item) => item.status === "completed");
  return {
    items: plan.items,
    // 按状态重新分组会让 Todo 完成时从原位置跳到列表末尾，破坏 TodoWrite
    // snapshot 的权威顺序。这里完整保留原数组，只由 renderer 负责滚动和状态样式。
    displayItems: plan.items,
    completedCount: completed.length,
    waitingCount: plan.items.length - completed.length,
    totalCount: plan.items.length,
  };
}

/**
 * Todo 完成百分比，供收起态胶囊的圆环读数与展开态面板的进度文案共用。
 *
 * 计数与 `buildPlanModel` 同源，所以胶囊与面板永远不会显示两个不同的进度。
 * `totalCount` 为 0 时返回 0 而不是 NaN：`buildPlanModel` 已经在空计划时返回 null，
 * 这里再挡一次是为了让调用方不必先判空就能算出可渲染的读数。
 */
export function planProgressPercent(plan: ConversationStatusPanelPlanModel | null): number {
  if (!plan || plan.totalCount <= 0) {
    return 0;
  }
  return (plan.completedCount / plan.totalCount) * 100;
}

/** 展开态面板「进程」一行的读数：完成百分比（取整）+ 剩余项数。 */
export interface ConversationStatusPanelPlanProgress {
  percent: number;
  remaining: number;
}

/**
 * 展开态面板「进程」一行的读数事实，供 i18n 拼文案。
 *
 * 全部完成时返回 `null` 而不是 `{percent: 100, remaining: 0}`：那一刻值得说的是
 * 「已完成」这个事实本身，而不是「剩 0 个」这句废话——把终态单独留出来，渲染层
 * 才有机会换色、换成词。
 *
 * 百分比取整到整数：面板这一行带 `tabular-nums`，`.5%` 这点精度没有信息量，
 * 多一位小数还会让这一行的宽度抖动。
 */
export function planProgressLabel(
  plan: ConversationStatusPanelPlanModel | null,
): ConversationStatusPanelPlanProgress | null {
  if (!plan || plan.totalCount <= 0) {
    return null;
  }
  if (plan.completedCount >= plan.totalCount) {
    return null;
  }
  return {
    percent: Math.round(planProgressPercent(plan)),
    remaining: plan.totalCount - plan.completedCount,
  };
}

/**
 * 计划目录条目数组（协议已按创建时间降序排好）。
 *
 * 这里**只做「空不空」的判断**，不筛选、不排序、不提取：一条计划文件就是一条目录项，
 * 没有任何需要在这里丢弃或改写的东西。`sessionPlans` 是 `undefined` 或空数组时返回
 * null，让状态面板的「会话计划」分区整体不出现。
 */
export function buildSessionPlansModel(
  entries: readonly V4ConversationPlanEntry[] | undefined,
): ConversationStatusPanelSessionPlansModel | null {
  if (!entries?.length) return null;
  return { items: [...entries] };
}

/** 前台 Bash 行题名按这个顺序取工具输入的命令字段；都没有时回退 inputText。 */
const FOREGROUND_BASH_COMMAND_KEYS = ["command", "cmd", "script"] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveForegroundBashWorkTitle(row: ToolCallRow): string {
  // 行上的 input 是工具输入对象；旧快照可能只剩序列化后的 inputText。
  const record = isPlainRecord(row.input) ? row.input : parseRecord(row.inputText);
  for (const key of FOREGROUND_BASH_COMMAND_KEYS) {
    const value = record?.[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  const inputText = row.inputText.trim();
  return inputText.length > 0 ? inputText : row.toolName;
}

function parseRecord(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 从会话行窗口派生前台运行中的 Bash 工具调用（docs/specs/conversation-status-panel-terminals.md）。
 *
 * 判定四条：toolCall 行、status=running、归一化后是 Bash、未转后台。转后台的行由
 * `backgroundWorks` 表达——投影打 `backgrounded + workId` 标记与后台条目诞生是同一时刻，
 * 这里的排除条件保证同一命令在分区里始终只有一行。题名截断交给渲染层（line-clamp）。
 */
function buildForegroundBashWorks(
  rows: readonly ConversationRow[] | undefined,
): ConversationStatusPanelTerminalWork[] {
  const works: ConversationStatusPanelTerminalWork[] = [];
  for (const row of rows ?? []) {
    if (row.kind !== "toolCall" || row.status !== "running") continue;
    if (row.backgrounded || row.workId) continue;
    if (normalizeZCodeToolName(row.toolName) !== "Bash") continue;
    works.push({
      workId: row.toolCallId,
      kind: "bash",
      title: resolveForegroundBashWorkTitle(row),
      status: "running",
      // 缺 startedAt 的旧行没有可靠起点：哨兵值沉到排序末尾，
      // 时长读数经 Math.max(0, …) 自然为 0，不编造一个假起点。
      startedAt: row.startedAt ?? Number.MAX_SAFE_INTEGER,
      cancellable: false,
      anchorRowId: row.rowId,
      foreground: true,
    });
  }
  return works;
}

/**
 * Workflows 分区：活动 run 与 workflow 后台任务按 **workId ≡ runId** 联接。
 *
 * 这条等式不是猜的，是 schema 上写明的既有事实（`backgroundWorkSummarySchema` 的
 * kind 注释与 `backgroundResultOriginMetaSchema` 的 "workflow" 注释）；所以联接用主键
 * 直接对上，不需要 Agent 行那套「重复身份宁可不显示」的消歧。
 *
 * 两侧各自可以单方面缺席，缺席的处理按**字段含义**分簇，而不是按 work 的 status 一刀切：
 * - `title` / `startedAt` 是静态元数据，work 无论什么 status 都取。work 走到 resultPending
 *   时若一并丢掉它们，run 还在跑的那一行会当场闪成 i18n 兜底名并失去时长——纯视觉故障。
 * - `workId` / `cancellable` 是 Stop 的前提，**只在 work 仍 running 时给**：已结束的 work
 *   没有可取消的东西，留着按钮就是一个点了没反应的 Stop。
 * - run 有、work 全无：仍成行（状态词与步数是投影自己的事实），只是没有题名/时长/Stop。
 * - work 有、run 无：说明 CLI 老到不发 `workflowRuns` 投影键。降级成只有题名/时长/Stop
 *   的一行，**追加在 run 支撑的行之后**——它没有启动序上的位置，插进中间等于编造顺序。
 *   这条兜底的全部理由是：**cancel 入口在任何偏斜下都不许消失**；因此降级行只收 running
 *   的 work——既没有 run、work 也已结束的那条没有任何可操作的东西，显示它就是一条死行。
 */
function buildRunningWorkflowRuns(
  runs: readonly WorkflowRunState[] | undefined,
  workflowWorkByWorkId: ReadonlyMap<string, BackgroundWorkSummary>,
): ConversationStatusPanelWorkflowRun[] {
  const rows: ConversationStatusPanelWorkflowRun[] = [];
  const joinedWorkIds = new Set<string>();
  for (const run of runs ?? []) {
    // pending 也是活动态：run 已经起跑、只是还没派发第一个节点，藏起来等于让用户
    // 在「工作流启动了」和「面板出现它」之间看到一段空窗。
    if (run.status !== "pending" && run.status !== "running") continue;
    const work = workflowWorkByWorkId.get(run.runId);
    if (work) joinedWorkIds.add(run.runId);
    rows.push({
      runId: run.runId,
      ...(run.toolCallId ? { toolCallId: run.toolCallId } : {}),
      status: run.status,
      // 计数与聊天紧凑卡同源（唯一实现在 workflowRunCardJoin.ts）。
      ...workflowRunStepCounts(run),
      ...(work ? { title: work.title, startedAt: work.startedAt } : {}),
      ...(work?.status === "running"
        ? {
            workId: work.workId,
            // 缺省即可停，与 Agent 行同款 `!== false`：能停而不给按钮比反过来更糟。
            cancellable: work.cancellable !== false,
          }
        : {}),
    });
  }
  // 顺序 = 投影 runs 序 = 启动序，模型不排序；重排会让面板行在每次投影更新时跳位。
  for (const [workId, work] of workflowWorkByWorkId) {
    if (joinedWorkIds.has(workId) || work.status !== "running") continue;
    rows.push({
      runId: workId,
      workId,
      title: work.title,
      startedAt: work.startedAt,
      cancellable: work.cancellable !== false,
    });
  }
  return rows;
}

/**
 * composer 徽标直达：本会话的运行态**恰好**
 * 是一条可开详情页的 workflow run 时，返回它的打开意图；否则 null，徽标退回展开胶囊。
 *
 * 判定条件逐项都有理由：终端 / 子代理为零——徽标是它们唯一的入口，直达会把它们藏掉；
 * workflow 恰一条——两条以上选哪条是用户的事；带 `toolCallId`——降级行（work 有、run 无）与
 * 旧 CLI 的 run 没有可开的详情页，与面板行「不可点」同义，退回胶囊让 Stop 仍可达。
 * 输入就是 `buildConversationStatusPanelModel` 的产出：徽标与胶囊共用同一份运行态真值。
 */
export function resolveSoleRunningWorkflowRunTarget(
  model: Pick<
    ConversationStatusPanelModel,
    "runningBashWorks" | "runningSubagentWorks" | "runningWorkflowRuns"
  >,
): ConversationStatusPanelWorkflowRunTarget | null {
  if (model.runningBashWorks.length > 0 || model.runningSubagentWorks.length > 0) return null;
  if (model.runningWorkflowRuns.length !== 1) return null;
  return workflowRunOpenTarget(model.runningWorkflowRuns[0]!);
}

export function buildConversationStatusPanelModel(
  input: BuildConversationStatusPanelModelInput,
): ConversationStatusPanelModel {
  const git = input.isOfficeMode ? null : buildGitModel(input);
  const goal = input.goal ?? null;
  const sessionPlans = buildSessionPlansModel(input.sessionPlans);
  const plan = buildPlanModel(input.plan);
  const runningBashWorks: ConversationStatusPanelTerminalWork[] = [];
  const workflowWorkByWorkId = new Map<string, BackgroundWorkSummary>();
  const subagentControlByChildSessionId = new Map<string, BackgroundWorkSummary | null>();
  for (const work of input.backgroundWorks ?? []) {
    if (work.kind === "workflow") {
      // "workflow"（workflow run）曾与 bash 同列在 Terminals 下，那是保住停止入口的已记录错标；
      // 现在它有自己的 Workflows 分区，于是**只**按 workId ≡ runId 进 workflow 联接表。
      // 留在 runningBashWorks 里就是让同一个 run 在两个分区各出现一次。
      //
      // 这一支**收在 running 闸门之前**：题名与启动时刻对已结束的 work 依然有效（见
      // buildRunningWorkflowRuns 的分簇说明），status 的判断留到那里按字段做。workId 是
      // 主键，重复即上游损坏，不做消歧。
      workflowWorkByWorkId.set(work.workId, work);
      continue;
    }
    if (work.status !== "running") continue;
    if (work.kind === "bash") {
      runningBashWorks.push(work);
    } else if (work.kind === "subagent" && work.childSessionId) {
      // 目录投影接管 Agent 展示后，旧 backgroundWorks 的 workId/cancellable
      // 没有再关联回来，导致 Stop 入口消失。只接受唯一 childSessionId 精确匹配；重复或
      // 缺失身份时宁可不显示控制，也不能按标题、时间猜测并停止错误任务。
      const existing = subagentControlByChildSessionId.get(work.childSessionId);
      subagentControlByChildSessionId.set(
        work.childSessionId,
        existing === undefined ? work : null,
      );
    }
  }
  const runningSubagentWorks: ConversationStatusPanelRunningSubagent[] = (
    input.runningSubagents ?? []
  ).map((subagent) => {
    const controlWork = subagentControlByChildSessionId.get(subagent.childSessionId);
    if (!controlWork) return subagent;
    return {
      ...subagent,
      controlWorkId: controlWork.workId,
      cancellable: controlWork.cancellable !== false,
    };
  });
  const projectedChildSessionIds = new Set(
    runningSubagentWorks.map((subagent) => subagent.childSessionId),
  );
  for (const [childSessionId, controlWork] of subagentControlByChildSessionId) {
    if (!controlWork || projectedChildSessionIds.has(childSessionId)) continue;
    // backgroundWorks 已有精确 childSessionId 的 running 事实，但
    // subagents cold/live 投影交接的短窗口可能暂时缺行；旧模型会把 Agent 控制
    // 整条隐藏。这里只用唯一身份的权威 work 补齐同一控制，重复身份仍拒绝猜测。
    runningSubagentWorks.push({
      agentId: controlWork.workId,
      childSessionId,
      controlWorkId: controlWork.workId,
      subagentType: "subagent",
      title: controlWork.title,
      status: controlWork.blocked ? "blocked" : "running",
      startedAt: controlWork.startedAt,
      cancellable: controlWork.cancellable !== false,
    });
  }

  const runningWorkflowRuns = buildRunningWorkflowRuns(input.workflowRuns, workflowWorkByWorkId);
  // 前台运行中的 Bash 工具调用与后台任务同列一个分区（spec 见
  // docs/specs/conversation-status-panel-terminals.md）：分区名是「终端」，
  // 语义就是所有正在运行的终端任务。后台部分来自 backgroundWorks 投影，
  // 前台部分从行窗口就地派生——行是前台运行态的唯一事实，不另建状态。
  runningBashWorks.push(...buildForegroundBashWorks(input.conversationRows));

  return {
    git,
    goal,
    sessionPlans,
    plan,
    runningBashWorks,
    runningSubagentWorks,
    runningWorkflowRuns,
    hasContent: Boolean(
      git ||
      goal ||
      sessionPlans ||
      plan ||
      runningBashWorks.length > 0 ||
      runningSubagentWorks.length > 0 ||
      runningWorkflowRuns.length > 0,
    ),
  };
}
