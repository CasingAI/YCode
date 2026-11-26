import assert from "node:assert/strict";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import {
  CreatePlanInputJsonSchema,
  CreatePlanInputSchema,
  CreatePlanOutputSchema,
  ListPlansOutputSchema,
  LIST_PLANS_TOOL_NAME,
  parseToolResultDisplayPayload,
  SessionEventType,
  createFileSystemError,
  type FileSystemPort,
  type MessageWithParts,
  type PlanFileWrittenPayload,
  type SessionEvent,
} from "@zcode/contracts";
import {
  buildSessionPlanId,
  copySessionPlanFilesForFork,
  listSessionPlanEntries,
  listSessionPlanFiles,
  parseSessionPlanFile,
  readLatestPlanFilePathEntry,
  resolveSessionPlansDir,
  slugifyPlanTitle,
  writeSessionPlanFile,
} from "../src/runtime/helpers/plan-file-continuity.js";
import {
  listSessionPlanEntries as listSessionPlanEntriesMethod,
  listSessionPlanFileWrittenFacts,
} from "../src/runtime/methods/plan-files.js";
import { createToolResultDisplay } from "../src/tool/executor/result-display.js";
import { toolOutputSchema } from "@zcode/shared/zcode-protocol-v4";
import {
  CREATE_PLAN_PLAN_MODE_ONLY_ERROR_CODE,
  ENTER_PLAN_MODE_ALREADY_IN_PLAN_ERROR_CODE,
  createPlanToolEntry,
  enterPlanModeToolEntry,
} from "../src/tool/handlers/plan-mode.js";
import { askUserQuestionToolEntry } from "../src/tool/handlers/ask-user-question.js";
import { listPlansToolEntry } from "../src/tool/handlers/list-plans.js";
import type { ToolExecutionContext } from "../src/tool/types.js";
import { executeToolCall } from "../src/tool/executor/call-runner.js";
import { BackgroundTaskTracker } from "../src/tool/executor/background-tasks.js";
import { createToolRegistry } from "../src/tool/registry.js";
import { PermissionService, defaultPermissionConfig } from "../src/permission/service.js";
import type { ToolExecutorDeps } from "../src/tool/executor/types.js";
import type { PermissionBrokerPort } from "@zcode/contracts";

const WORKSPACE = "/workspace";
const SESSION_ID = "sess_test-123";
const EARLIER = new Date("2026-01-02T03:04:05.678Z");
const LATER = new Date("2026-01-02T03:04:06.678Z");

// ------------------------------------------------------------
// 内存版 fileSystemPort：只实现计划连续性用到的三个方法。
// ------------------------------------------------------------

class MemoryFileSystem {
  readonly files = new Map<string, string>();
  readonly directories = new Set<string>();

  port(): FileSystemPort {
    return {
      writeTextFile: async (request, options) => {
        if (options?.signal?.aborted) {
          // 与真实端口同语义：abort 后写操作以 cancelled 失败
          throw createFileSystemError({
            code: "cancelled",
            message: "write cancelled",
            path: request.path,
          });
        }
        this.registerParents(request.path);
        this.files.set(request.path, request.content);
        return {} as never;
      },
      readTextFile: async (request) => {
        const content = this.files.get(request.path);
        if (content === undefined) {
          throw createFileSystemError({
            code: "not_found",
            message: "missing",
            path: request.path,
          });
        }
        return { content } as never;
      },
      listDirectory: async (request) => {
        if (!this.directories.has(request.path)) {
          throw createFileSystemError({
            code: "not_found",
            message: "missing directory",
            path: request.path,
          });
        }
        const entries = [...this.files.keys()]
          .filter((path) => dirname(path) === request.path)
          .map((path) => ({ kind: "file" as const, name: basename(path), path }));
        return {
          entries,
          numEntries: entries.length,
          path: request.path,
          durationMs: 0,
        } as never;
      },
    } as unknown as FileSystemPort;
  }

  planPath(planId: string): string {
    return join(
      resolveSessionPlansDir({ sessionId: SESSION_ID, workspaceRoot: WORKSPACE }),
      `${planId}.md`,
    );
  }

  private registerParents(path: string): void {
    // 运行时使用平台路径；测试替身不能假设分隔符总是 `/`。
    for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent)) {
      this.directories.add(parent);
    }
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function forkMessage(toolCallIds: readonly string[]): MessageWithParts {
  return {
    info: { id: "msg_fork", sessionID: SESSION_ID, role: "assistant" },
    parts: toolCallIds.map((callID) => ({
      id: `part_${callID}`,
      sessionID: SESSION_ID,
      messageID: "msg_fork",
      type: "tool",
      callID,
      tool: "CreatePlan",
      state: {
        status: "completed",
        input: {},
        output: "",
        title: "",
        metadata: {},
        time: { start: 0, end: 1 },
      },
    })),
  } as MessageWithParts;
}

async function seedPlan(
  port: FileSystemPort,
  toolCallId: string,
  content: string,
  now: Date,
  meta: { overview?: string; title?: string } = {},
): Promise<string> {
  const entry = await writeSessionPlanFile({
    fileSystemPort: port,
    now,
    overview: meta.overview,
    plan: content,
    sessionId: SESSION_ID,
    title: meta.title,
    toolCallId,
    workspaceRoot: WORKSPACE,
  });
  return entry.path;
}

function handlerContext(
  memory: MemoryFileSystem,
  overrides: Partial<ToolExecutionContext> = {},
): ToolExecutionContext {
  return {
    abortSignal: new AbortController().signal,
    fileSystemPort: memory.port(),
    sessionId: SESSION_ID,
    toolCallId: "toolu_aaa",
    traceId: "trace-test",
    workspaceRoot: WORKSPACE,
    workingDirectory: WORKSPACE,
    ...overrides,
  } as unknown as ToolExecutionContext;
}

function toolContext(port: FileSystemPort): ToolExecutionContext {
  return {
    abortSignal: new AbortController().signal,
    fileSystemPort: port,
    sessionId: SESSION_ID,
    toolCallId: "call_1",
    workspaceRoot: WORKSPACE,
  } as unknown as ToolExecutionContext;
}

/** 让指定路径的读取按真实端口的语义失败，其余路径照常读内存内容。 */
function failReadForPort(inner: FileSystemPort, failingPath: string): FileSystemPort {
  return {
    ...inner,
    readTextFile: async (request, options) => {
      if (request.path !== failingPath) return inner.readTextFile(request, options);
      throw createFileSystemError({
        code: "unsupported",
        message: "Unsupported or binary text encoding",
        path: request.path,
      });
    },
  } as unknown as FileSystemPort;
}

// ------------------------------------------------------------
// planId 与路径规则
// ------------------------------------------------------------

test("planId：<slug>-<短hash>，同输入确定性、同标题不同调用不撞", () => {
  const first = buildSessionPlanId({ now: EARLIER, title: "测试计划", toolCallId: "toolu_aaa" });
  const same = buildSessionPlanId({ now: EARLIER, title: "测试计划", toolCallId: "toolu_aaa" });
  const otherCall = buildSessionPlanId({
    now: EARLIER,
    title: "测试计划",
    toolCallId: "toolu_bbb",
  });
  assert.equal(first, same);
  assert.notEqual(first, otherCall);
  assert.match(first, /^测试计划-[0-9a-f]{8}$/);
});

test("slugifyPlanTitle：Cursor 同款规则，小写化、只替换非法字符与控制字符与空白、中文保留", () => {
  assert.equal(
    slugifyPlanTitle("Add Hardware Tab to VM Settings"),
    "add_hardware_tab_to_vm_settings",
  );
  assert.equal(slugifyPlanTitle("缓存验收"), "缓存验收");
  assert.equal(slugifyPlanTitle("a/b:c  d"), "a_b_c_d");
  assert.equal(slugifyPlanTitle("  "), "plan");
  assert.ok(slugifyPlanTitle("x".repeat(200)).length <= 100);
  // 控制字符：NUL 会让 fs 写入失败、ESC 会静默进磁盘，两者都不能进文件名
  // ESC 开头的 slug 前导 `_` 被去首规则删掉；结尾 `[0m` 的 `_` 后还有字符故保留
  assert.equal(slugifyPlanTitle("修复\x00bug"), "修复_bug");
  assert.equal(slugifyPlanTitle("\x1b[31m修复bug\x1b[0m"), "[31m修复bug_[0m");
  assert.equal(slugifyPlanTitle("\x00\x1b\x07"), "plan");
});

test("writeSessionPlanFile：frontmatter 物化标题/概述/创建时间/调用，正文保持纯净", async () => {
  const memory = new MemoryFileSystem();
  const port = memory.port();

  const first = await seedPlan(port, "toolu_aaa", "# Plan A\n内容 A", EARLIER, {
    overview: "做 A 不做 B。",
    title: "自定义标题",
  });
  const second = await seedPlan(port, "toolu_bbb", "# Plan B\n内容 B", LATER);

  const dir = resolveSessionPlansDir({ sessionId: SESSION_ID, workspaceRoot: WORKSPACE });
  assert.equal(dirname(first), dir);
  assert.equal(dirname(second), dir);
  assert.match(basename(first), /^自定义标题-[0-9a-f]{8}\.md$/);
  assert.match(basename(second), /^plan_b-[0-9a-f]{8}\.md$/);
  assert.equal(memory.files.size, 2);

  // 显式 title/overview 进 frontmatter，created/toolCallId 由运行时写入，正文逐字节保留
  const parsedFirst = parseSessionPlanFile(memory.files.get(first)!);
  assert.equal(parsedFirst.title, "自定义标题");
  assert.equal(parsedFirst.overview, "做 A 不做 B。");
  assert.equal(parsedFirst.createdAt, "2026-01-02T03:04:05.678Z");
  assert.equal(parsedFirst.toolCallId, "toolu_aaa");
  assert.equal(parsedFirst.body, "# Plan A\n内容 A");
  // 键序固定 title → overview → created → toolCallId，围栏包裹正文
  const rawLines = memory.files.get(first)!.split("\n");
  assert.equal(rawLines[0], "---");
  assert.ok(rawLines[1]?.startsWith("title: "));
  assert.ok(rawLines[2]?.startsWith("overview: "));
  assert.ok(rawLines[3]?.startsWith("created: "));
  assert.ok(rawLines[4]?.startsWith("toolCallId: "));
  assert.equal(rawLines[5], "---");
  assert.equal(rawLines[6], "# Plan A");

  // 未提供 title/overview 时，frontmatter 物化正文提取出的标题，正文原样
  const parsedSecond = parseSessionPlanFile(memory.files.get(second)!);
  assert.equal(parsedSecond.title, "Plan B");
  assert.equal(parsedSecond.overview, undefined);
  assert.equal(parsedSecond.body, "# Plan B\n内容 B");
});

test("parseSessionPlanFile：frontmatter 损坏时正文可用、元数据为空；无 frontmatter 按原文", () => {
  const broken = parseSessionPlanFile("---\ntitle: [未闭合\n---\n# 正文");
  assert.equal(broken.title, undefined);
  assert.equal(broken.overview, undefined);
  assert.equal(broken.createdAt, undefined);
  assert.equal(broken.toolCallId, undefined);
  assert.equal(broken.body, "# 正文");

  const legacy = parseSessionPlanFile("# 旧计划\n直接正文");
  assert.equal(legacy.body, "# 旧计划\n直接正文");
  assert.equal(legacy.title, undefined);
  assert.equal(legacy.overview, undefined);
  assert.equal(legacy.createdAt, undefined);
  assert.equal(legacy.toolCallId, undefined);
});

test("listSessionPlanFiles：按 created 升序、无 created 的历史文件最旧、忽略非 md、目录不存在返回空", async () => {
  const memory = new MemoryFileSystem();
  const port = memory.port();
  await seedPlan(port, "toolu_bbb", "# B", LATER);
  await seedPlan(port, "toolu_aaa", "# A", EARLIER);
  memory.files.set(
    join(resolveSessionPlansDir({ sessionId: SESSION_ID, workspaceRoot: WORKSPACE }), "notes.txt"),
    "not a plan",
  );

  const files = await listSessionPlanFiles({
    fileSystemPort: port,
    sessionId: SESSION_ID,
    workspaceRoot: WORKSPACE,
  });
  // 按 created 升序：EARLIER 在前；同 created 时 planId 兜底保证稳定
  assert.equal(files.length, 2);
  assert.equal(files[0]?.createdAt, "2026-01-02T03:04:05.678Z");
  assert.equal(files[1]?.createdAt, "2026-01-02T03:04:06.678Z");
  assert.match(files[0]?.planId ?? "", /^[a-z0-9_-]+-[0-9a-f]{8}$/);

  const empty = await listSessionPlanFiles({
    fileSystemPort: port,
    sessionId: "sess_other",
    workspaceRoot: WORKSPACE,
  });
  assert.deepEqual(empty, []);
});

// ------------------------------------------------------------
// 压缩路径提示
// ------------------------------------------------------------

test("readLatestPlanFilePathEntry：只注入最新计划的工作区相对路径", async () => {
  const memory = new MemoryFileSystem();
  const port = memory.port();
  await seedPlan(port, "toolu_aaa", "# Plan A\n旧计划", EARLIER);
  await seedPlan(port, "toolu_bbb", "# Plan B\n新计划", LATER, {
    overview: "最新一份带元数据。",
    title: "Plan B",
  });

  const entry = await readLatestPlanFilePathEntry({
    fileSystemPort: port,
    sessionId: SESSION_ID,
    workspaceRoot: WORKSPACE,
  });

  assert.ok(entry);
  assert.equal(entry.kind, "attachment");
  const metadata = entry.metadata as { source?: string };
  assert.equal(metadata.source, "plan_file_reference");
  assert.match(entry.content, /available at: \.zcode\/plans\//);
  assert.doesNotMatch(entry.content, /Plan B|新计划|旧计划/);
  assert.doesNotMatch(entry.content, new RegExp(WORKSPACE));
});

test("readLatestPlanFilePathEntry：没有计划时返回 undefined", async () => {
  const entry = await readLatestPlanFilePathEntry({
    fileSystemPort: new MemoryFileSystem().port(),
    sessionId: "sess_none",
    workspaceRoot: WORKSPACE,
  });
  assert.equal(entry, undefined);
});

// ------------------------------------------------------------
// CreatePlan 的 handler 内落盘
// ------------------------------------------------------------

// title/overview 是 CreatePlan 的 schema 必填字段；测试输入统一经这个构造，缺字段的提交
// 会在入参校验门被打回（见下方「缺必填字段」用例），到不了 handler。
function validCreatePlanInput(
  overrides: Partial<{ overview: string; plan: string; title: string }> = {},
): { overview: string; plan: string; title: string } {
  return {
    overview: "一步到位完成提交并落盘。",
    plan: "# Plan\n一步到位",
    title: "测试计划",
    ...overrides,
  };
}

test("handler：仅 Plan 档落盘，非 Plan 档返回可读错误不落盘", async () => {
  const memory = new MemoryFileSystem();
  const input = CreatePlanInputSchema.parse(validCreatePlanInput());
  const planContext = (toolCallId: string) =>
    handlerContext(memory, {
      toolCallId,
      sessionModePort: { getMode: () => "plan" as const },
    });
  await createPlanToolEntry.handler(input, planContext("toolu_a"));
  assert.equal(memory.files.size, 1);

  await createPlanToolEntry.handler(input, planContext("toolu_b"));
  assert.equal(memory.files.size, 2, "Plan 档调用落盘");

  // 非 Plan 档：返回可读错误，不落盘
  const yoloContext = (toolCallId: string) =>
    handlerContext(memory, {
      toolCallId,
      sessionModePort: { getMode: () => "yolo" as const },
    });
  const failure = (await createPlanToolEntry.handler(input, yoloContext("toolu_c"))) as {
    result: boolean;
    message: string;
  };
  assert.equal(failure.result, false);
  assert.match(failure.message, /EnterPlanMode/);
  assert.equal(memory.files.size, 2, "越界调用不落盘");
});

test("CreatePlanInputSchema：缺 title/overview 的提交在校验门被打回", () => {
  // 必填由校验闭环强制，不依赖模型自觉；缺失的错误会回给模型补齐重试
  assert.equal(CreatePlanInputSchema.safeParse({ plan: "# Plan" }).success, false);
  assert.equal(
    CreatePlanInputSchema.safeParse({ overview: "概述", plan: "# Plan" }).success,
    false,
  );
  assert.equal(CreatePlanInputSchema.safeParse({ plan: "# Plan", title: "标题" }).success, false);
  assert.equal(CreatePlanInputSchema.safeParse(validCreatePlanInput()).success, true);
});

test("CreatePlan 暴露给 provider 的 schema：title/overview 排在 plan 前面", () => {
  // 字段顺序是产品事实：toToolJsonSchema 按 shape 键序产出 properties，模型照这个顺序
  // 流式吐 JSON，UI 再从半截 JSON 里按字段名回收。plan 放到最前会让折叠计划卡在整段
  // 输出期都拿不到标题与概述，只能拿计划正文首行当标题。顺序被改回去时这条会红。
  const properties = CreatePlanInputJsonSchema.properties as Record<string, unknown>;
  assert.deepEqual(Object.keys(properties).slice(0, 3), ["title", "overview", "plan"]);
  assert.deepEqual((CreatePlanInputJsonSchema.required as string[]).slice(0, 3), [
    "title",
    "overview",
    "plan",
  ]);
});

test("CreatePlanOutputSchema：只含元数据，不接受 plan 正文字段", () => {
  // 正文的唯一事实是工具调用入参与已落盘文件；结果再回显一遍只会重复占用上下文。
  assert.deepEqual(Object.keys(CreatePlanOutputSchema.shape).sort(), [
    "approved",
    "mode",
    "planFile",
    "previousMode",
  ]);
  const metadataOnly = {
    approved: false,
    mode: "plan",
    planFile: null,
    previousMode: "plan",
  };
  assert.equal(CreatePlanOutputSchema.safeParse(metadataOnly).success, true);
  assert.equal(
    CreatePlanOutputSchema.safeParse({ ...metadataOnly, plan: "# 不应被接受" }).success,
    false,
    "strict schema 必须拒绝多出来的 plan 字段",
  );
});

test("EnterPlanMode 工具说明要求先在原档准备计划，切档后直接提交", () => {
  const description = enterPlanModeToolEntry.metadata.description;
  assert.match(description, /only when the implementation plan is ready to submit/);
  assert.match(
    description,
    /Stay in your current mode while you investigate, clarify requirements, and draft/,
  );
  assert.match(description, /Do not start implementation/);
  assert.match(description, /call CreatePlan next in the same turn/);
  assert.doesNotMatch(description, /before designing|LAST thing in your turn/);
});

test("CreatePlan 工具说明要求计划准备好后才切档，且禁止贴出计划全文", () => {
  const description = createPlanToolEntry.metadata.description;
  assert.match(description, /Plan-mode only/);
  assert.match(description, /Call EnterPlanMode only when the plan is ready to submit/);
  assert.match(description, /never paste the full plan into your reply/);
});

test("AskUserQuestion 工具说明允许在原档澄清计划需求", () => {
  const description = askUserQuestionToolEntry.metadata.description;
  assert.match(description, /use this tool in your current mode to clarify requirements/);
  assert.match(description, /Use CreatePlan to present the finished plan for approval/);
});

test("handler：title/overview 随输入进入 frontmatter", async () => {
  const memory = new MemoryFileSystem();
  const input = CreatePlanInputSchema.parse({
    overview: "收口缓存验收清单。",
    plan: "# 计划\n正文",
    title: "缓存验收",
  });
  await createPlanToolEntry.handler(
    input,
    handlerContext(memory, { sessionModePort: { getMode: () => "plan" as const } }),
  );

  const [file] = [...memory.files.values()];
  const parsed = parseSessionPlanFile(file!);
  assert.equal(parsed.title, "缓存验收");
  assert.equal(parsed.overview, "收口缓存验收清单。");
  assert.equal(parsed.body, "# 计划\n正文");
});

test("handler：无文件系统通道时明确返回未保存，不编造路径", async () => {
  const memory = new MemoryFileSystem();
  const output = await createPlanToolEntry.handler(
    CreatePlanInputSchema.parse(validCreatePlanInput()),
    handlerContext(memory, {
      fileSystemPort: undefined,
      sessionModePort: { getMode: () => "plan" as const },
    }),
  );
  assert.equal((output as { planFile: unknown }).planFile, null);
  assert.match(String(createPlanToolEntry.formatModelContent!(output)), /Plan file was not saved/);
  assert.equal(memory.files.size, 0);
});

test("handler：UI 事件发布失败仍返回已落盘文件路径", async () => {
  const memory = new MemoryFileSystem();
  const output = await createPlanToolEntry.handler(
    CreatePlanInputSchema.parse(validCreatePlanInput()),
    handlerContext(memory, {
      emitEvent: async () => { throw new Error("event unavailable"); },
      sessionModePort: { getMode: () => "plan" as const },
    }),
  );
  const file = (output as { planFile: { path: string } }).planFile;
  assert.equal(file.path, [...memory.files.keys()][0]);
  assert.ok(String(createPlanToolEntry.formatModelContent!(output)).includes(`Plan file: ${file.path}`));
});

test("handler：落盘失败不影响调用，取消才上抛", async () => {
  const input = CreatePlanInputSchema.parse(
    validCreatePlanInput({ plan: "# Plan", title: "落盘失败" }),
  );

  const deniedPort = {
    writeTextFile: async () => {
      throw createFileSystemError({ code: "permission_denied", message: "denied" });
    },
  } as unknown as FileSystemPort;
  // 落盘失败只吞掉：handler 照常返回成功结果
  const memory = new MemoryFileSystem();
  const ok = await createPlanToolEntry.handler(
    input,
    handlerContext(memory, {
      fileSystemPort: deniedPort,
      sessionModePort: { getMode: () => "plan" as const },
    }),
  );
  assert.equal((ok as { approved: boolean }).approved, false);
  assert.equal((ok as { planFile: unknown }).planFile, null);
  assert.match(String(createPlanToolEntry.formatModelContent!(ok)), /Plan file was not saved/);

  const abortController = new AbortController();
  abortController.abort();
  await assert.rejects(
    createPlanToolEntry.handler(
      input,
      handlerContext(memory, {
        abortSignal: abortController.signal,
        sessionModePort: { getMode: () => "plan" as const },
      }),
    ),
    /CreatePlan was cancelled/,
  );
});

test("handler：成功结果不回显计划正文，只保留确认与 Plan file 路径", async () => {
  const memory = new MemoryFileSystem();
  // 用独特正文，避免把路径里的标题误匹配成正文回显。
  const uniquePlan = "# 精简结果\nUNIQUE_PLAN_BODY_7f3a 不得回显";
  const input = CreatePlanInputSchema.parse(
    validCreatePlanInput({ plan: uniquePlan, title: "精简结果" }),
  );
  const output = await createPlanToolEntry.handler(
    input,
    handlerContext(memory, { sessionModePort: { getMode: () => "plan" as const } }),
  );

  assert.equal("plan" in (output as object), false);
  assert.deepEqual(Object.keys(output as object).sort(), [
    "approved",
    "mode",
    "planFile",
    "previousMode",
  ]);
  assert.equal(CreatePlanOutputSchema.safeParse(output).success, true);

  const modelContent = String(createPlanToolEntry.formatModelContent!(output));
  assert.doesNotMatch(modelContent, /UNIQUE_PLAN_BODY_7f3a/);
  assert.doesNotMatch(modelContent, /## Submitted Plan:/);
  assert.match(modelContent, /Waiting for user approval/);
  assert.match(modelContent, /Do not start implementing/);
  const planFile = (output as { planFile: { path: string } }).planFile;
  assert.ok(planFile.path, "保存成功必须返回真实路径");
  assert.match(modelContent, new RegExp(`Plan file: ${escapeRegExp(planFile.path)}`));

  const parsed = parseSessionPlanFile(memory.files.get(planFile.path)!);
  assert.equal(parsed.body, uniquePlan);
  assert.equal(parsed.title, "精简结果");
});

test("handler：无文件系统与落盘失败都不回显正文，也不声称正文在结果中", async () => {
  const uniquePlan = "# 未保存计划\nUNIQUE_UNSAVED_BODY_91c2 不得回显";
  const input = CreatePlanInputSchema.parse(
    validCreatePlanInput({ plan: uniquePlan, title: "未保存计划" }),
  );

  const noFsOutput = await createPlanToolEntry.handler(
    input,
    handlerContext(new MemoryFileSystem(), {
      fileSystemPort: undefined,
      sessionModePort: { getMode: () => "plan" as const },
    }),
  );
  assert.equal("plan" in (noFsOutput as object), false);
  assert.equal((noFsOutput as { planFile: unknown }).planFile, null);
  const noFsText = String(createPlanToolEntry.formatModelContent!(noFsOutput));
  assert.doesNotMatch(noFsText, /UNIQUE_UNSAVED_BODY_91c2/);
  assert.doesNotMatch(noFsText, /in this tool result/i, "不得再声称正文在结果中");
  assert.match(noFsText, /Plan file was not saved/);
  assert.match(noFsText, /Waiting for user approval/);
  assert.match(noFsText, /Do not start implementing/);

  const deniedPort = {
    writeTextFile: async () => {
      throw createFileSystemError({ code: "permission_denied", message: "denied" });
    },
  } as unknown as FileSystemPort;
  const failedOutput = await createPlanToolEntry.handler(
    input,
    handlerContext(new MemoryFileSystem(), {
      fileSystemPort: deniedPort,
      sessionModePort: { getMode: () => "plan" as const },
    }),
  );
  assert.equal("plan" in (failedOutput as object), false);
  assert.equal((failedOutput as { planFile: unknown }).planFile, null);
  const failedText = String(createPlanToolEntry.formatModelContent!(failedOutput));
  assert.doesNotMatch(failedText, /UNIQUE_UNSAVED_BODY_91c2/);
  assert.doesNotMatch(failedText, /in this tool result/i);
  assert.match(failedText, /Plan file was not saved/);
  assert.match(failedText, /Waiting for user approval/);
  assert.match(failedText, /Do not start implementing/);
});


// 冷恢复的第二来源：重启后内存事件已失、transcript 不记路径，只能从计划目录重推导。
// 这个读口在运行时上（workspaceRoot 与计划子目录是它的知识），所以单独锁住「无 FS 通道即空」。
test("listSessionPlanFileWrittenFacts：读运行时自有的计划目录，无文件系统通道返回空", async () => {
  const memory = new MemoryFileSystem();
  await seedPlan(memory.port(), "toolu_hydrate", "# 计划\n正文", EARLIER);

  const facts = await listSessionPlanFileWrittenFacts.call({
    fileSystemPort: memory.port(),
    sessionId: SESSION_ID,
    workspaceRoot: WORKSPACE,
  } as never);
  assert.equal(facts.length, 1);
  assert.equal(facts[0]?.toolCallId, "toolu_hydrate");
  assert.equal(facts[0]?.path, memory.planPath(facts[0]!.planId));

  assert.deepEqual(
    await listSessionPlanFileWrittenFacts.call({
      sessionId: SESSION_ID,
      workspaceRoot: WORKSPACE,
    } as never),
    [],
    "没有文件系统通道时没有这条来源，返回空而不是抛错",
  );
});

// ------------------------------------------------------------
// 计划目录条目（用户侧目录的数据源）
// ------------------------------------------------------------

test("listSessionPlanEntries：一条文件一条目录项，按 created 降序（最新在前）", async () => {
  const memory = new MemoryFileSystem();
  const port = memory.port();
  // 落盘顺序与时间故意相反：排序必须来自 frontmatter 的 created，不是目录列举顺序。
  await seedPlan(port, "toolu_aaa", "# 旧计划\n正文", EARLIER, { overview: "旧的概述" });
  await seedPlan(port, "toolu_bbb", "# 新计划\n正文", LATER);

  const entries = await listSessionPlanEntries({
    fileSystemPort: port,
    sessionId: SESSION_ID,
    workspaceRoot: WORKSPACE,
  });
  assert.equal(entries.length, 2);
  assert.deepEqual(
    entries.map((entry) => entry.title),
    ["新计划", "旧计划"],
  );
  assert.equal(entries[0]?.createdAt, LATER.toISOString());
  assert.equal(entries[0]?.toolCallId, "toolu_bbb");
  assert.equal(entries[0]?.overview, undefined);
  assert.equal(entries[1]?.overview, "旧的概述");
  // markdown 是剥掉 frontmatter 的正文，与 ListPlans 的 latest.content 同源。
  assert.equal(entries[0]?.markdown, "# 新计划\n正文");
  assert.ok(entries[0]?.planFilePath.endsWith(`${entries[0]?.planId}.md`));
});

test("listSessionPlanEntries：目录条数等于文件份数，与计划工具调用次数无关", async () => {
  const memory = new MemoryFileSystem();
  const port = memory.port();
  // 模型调了三次计划工具，只有一次落盘（另外两次正文为空 / 落盘失败，不写文件）。
  await seedPlan(port, "toolu_ok", "# 唯一一份\n正文", EARLIER);

  const entries = await listSessionPlanEntries({
    fileSystemPort: port,
    sessionId: SESSION_ID,
    workspaceRoot: WORKSPACE,
  });
  assert.equal(entries.length, 1, "只有落盘的文件才算一份计划");
  assert.equal(entries[0]?.toolCallId, "toolu_ok");
});

test("listSessionPlanEntries：created 相同按 planId 升序，缺 created 排最末", async () => {
  const memory = new MemoryFileSystem();
  const port = memory.port();
  await seedPlan(port, "toolu_bbb", "# 同时刻乙\n正文", LATER);
  await seedPlan(port, "toolu_aaa", "# 同时刻甲\n正文", LATER);
  // 历史无 frontmatter 的文件：没有 created，也没有 toolCallId，目录仍然列出它。
  await port.writeTextFile({
    content: "# 远古计划\n没有 frontmatter",
    path: memory.planPath("ancient-plan-00000000"),
  });

  const entries = await listSessionPlanEntries({
    fileSystemPort: port,
    sessionId: SESSION_ID,
    workspaceRoot: WORKSPACE,
  });
  // 同一 created 的两份按 planId 升序兜底（planId 含 toolCallId 派生的 hash，与标题无关），
  // 缺 created 的历史文件一律排最末。
  assert.equal(entries.length, 3);
  assert.ok((entries[0]?.planId ?? "") < (entries[1]?.planId ?? ""));
  assert.deepEqual(
    entries.slice(0, 2).map((entry) => entry.createdAt),
    [LATER.toISOString(), LATER.toISOString()],
  );
  assert.equal(entries[2]?.title, "远古计划");
  // 无 frontmatter 时标题走正文提取，仍然有内容可看，只是没有时间和调用对齐。
  assert.equal(entries[2]?.createdAt, undefined);
  assert.equal(entries[2]?.toolCallId, undefined);
  assert.equal(entries[2]?.markdown, "# 远古计划\n没有 frontmatter");
});

test("listSessionPlanEntries：单份读不出来只降级这一条，不失败整次列举", async () => {
  const memory = new MemoryFileSystem();
  const port = memory.port();
  await seedPlan(port, "toolu_ok", "# 好的\n正文", EARLIER);
  const brokenPath = memory.planPath("broken-plan-11111111");
  await port.writeTextFile({ content: "x", path: brokenPath });

  const failing = {
    ...port,
    readTextFile: async (request: { path: string }) => {
      if (request.path === brokenPath) {
        throw createFileSystemError({ code: "permission_denied", message: "读不了" });
      }
      return port.readTextFile(request as never);
    },
  } as unknown as FileSystemPort;

  const entries = await listSessionPlanEntries({
    fileSystemPort: failing,
    sessionId: SESSION_ID,
    workspaceRoot: WORKSPACE,
  });
  assert.equal(entries.length, 1, "只丢掉读不出来的那份");
  assert.equal(entries[0]?.title, "好的");
});

test("listSessionPlanEntries（运行时方法）：无文件系统通道返回空", async () => {
  assert.deepEqual(
    await listSessionPlanEntriesMethod.call({
      sessionId: SESSION_ID,
      workspaceRoot: WORKSPACE,
    } as never),
    [],
  );
});

// ------------------------------------------------------------
// ListPlans 工具
// ------------------------------------------------------------

test("ListPlans：无计划会话返回空清单", async () => {
  const output = await listPlansToolEntry.handler({}, toolContext(new MemoryFileSystem().port()));
  assert.deepEqual(output.plans, []);
  assert.equal((output as { latest: unknown }).latest, null);
  ListPlansOutputSchema.parse(output);
});

test("ListPlans：返回按 created 排序的清单与最新正文，createdAt 取文件头", async () => {
  const memory = new MemoryFileSystem();
  const port = memory.port();
  await seedPlan(port, "toolu_aaa", "## 草稿不算标题\n旧计划", EARLIER);
  await seedPlan(port, "toolu_bbb", "# Plan B\n新计划", LATER, {
    overview: "新计划的概述。",
  });

  const output = (await listPlansToolEntry.handler({}, toolContext(port))) as {
    plans: Array<{
      createdAt: string | null;
      overview: string | null;
      planId: string;
      title: string | null;
      isLatest: boolean;
    }>;
    latest: {
      content: string;
      overview: string | null;
      planId: string;
      title: string | null;
    } | null;
  };

  assert.equal(output.plans.length, 2);
  assert.equal(output.plans[0]?.isLatest, false);
  assert.equal(output.plans[1]?.isLatest, true);
  // 首个非空行是 `## 草稿不算标题`，按 UI 同一条规则应剥掉井号作为标题
  assert.equal(output.plans[0]?.title, "草稿不算标题");
  assert.equal(output.plans[0]?.overview, null);
  assert.equal(output.plans[1]?.title, "Plan B");
  assert.equal(output.plans[1]?.overview, "新计划的概述。");

  assert.ok(output.latest);
  assert.equal(output.latest.planId, output.plans[1]?.planId);
  assert.equal(output.plans[0]?.createdAt, "2026-01-02T03:04:05.678Z");
  assert.equal(output.plans[1]?.createdAt, "2026-01-02T03:04:06.678Z");
  // latest.content 只含剥掉 frontmatter 的正文
  assert.equal(output.latest.content, "# Plan B\n新计划");
  assert.equal(output.latest.overview, "新计划的概述。");
  ListPlansOutputSchema.parse(output);
});

test("ListPlans：单份计划读取失败只降级该条，不失败整个工具调用", async () => {
  const memory = new MemoryFileSystem();
  const port = memory.port();
  const brokenPath = await seedPlan(port, "toolu_aaa", "# 读不出来的计划\n正文", EARLIER, {
    overview: "这份读不出来。",
  });
  await seedPlan(port, "toolu_bbb", "# Plan B\n新计划", LATER, { overview: "新计划的概述。" });

  const output = (await listPlansToolEntry.handler(
    {},
    toolContext(failReadForPort(port, brokenPath)),
  )) as {
    plans: Array<{ overview: string | null; planId: string; title: string | null }>;
    latest: { content: string; planId: string } | null;
  };

  ListPlansOutputSchema.parse(output);
  assert.equal(output.plans.length, 2);
  // 读失败的那份：标题留空，原因写进 overview，模型能直接看到为什么读不了
  const broken = output.plans[0];
  assert.notEqual(broken?.planId, output.plans[1]?.planId);
  assert.equal(broken?.title, null);
  assert.match(broken?.overview ?? "", /^无法读取该计划文件：/);
  assert.match(broken?.overview ?? "", /binary/);
  // 其余计划与最新一份正文不受影响
  assert.equal(output.plans[1]?.title, "Plan B");
  assert.equal(output.plans[1]?.overview, "新计划的概述。");
  assert.ok(output.latest);
  assert.match(output.latest.content, /新计划/);
});

test("ListPlans：摘要 display 只投影计划数量并通过双侧 strict schema", async () => {
  const memory = new MemoryFileSystem();
  const port = memory.port();
  await seedPlan(port, "toolu_aaa", "# 计划一", EARLIER);
  await seedPlan(port, "toolu_bbb", "# 计划二", LATER);
  const output = await listPlansToolEntry.handler({}, toolContext(port));
  const display = createToolResultDisplay(LIST_PLANS_TOOL_NAME, output);
  assert.deepEqual(display, { kind: "list_plans", planCount: 2 });
  assert.deepEqual(parseToolResultDisplayPayload(JSON.parse(JSON.stringify(display))), display);
  assert.equal(
    parseToolResultDisplayPayload({ ...display, latest: output.latest }),
    undefined,
    "摘要 display 不得复制 plans/latest 内容",
  );
  assert.deepEqual(toolOutputSchema.parse({ text: "done", display }).display, display);
});

test("ListPlans：历史无 frontmatter 文件回退正文提取，排最旧、createdAt 为 null", async () => {
  const memory = new MemoryFileSystem();
  const port = memory.port();
  // 先经 seedPlan 建目录，再手工放一份历史格式（无 frontmatter、无 created）的文件：
  // 它按规则排在最旧，不抢 latest
  await seedPlan(port, "toolu_older", "# 更早的计划", EARLIER);
  memory.files.set(memory.planPath("legacy-plan"), "# 旧计划\n没有 frontmatter");

  const output = (await listPlansToolEntry.handler({}, toolContext(port))) as {
    plans: Array<{ createdAt: string | null; overview: string | null; title: string | null }>;
    latest: { content: string } | null;
  };

  assert.equal(output.plans.length, 2);
  assert.equal(output.plans[0]?.title, "旧计划");
  assert.equal(output.plans[0]?.createdAt, null);
  assert.equal(output.plans[0]?.overview, null);
  assert.equal(output.plans[1]?.title, "更早的计划");
  // 新文件：content = 剥 frontmatter 的正文
  assert.equal(output.latest?.content, "# 更早的计划");
});

test("Fork 计划复制：child ListPlans 使用 child 目录并重映射 toolCallId", async () => {
  const memory = new MemoryFileSystem();
  const port = memory.port();
  const parentSessionId = "sess_parent";
  const childSessionId = "sess_child";
  await writeSessionPlanFile({
    fileSystemPort: port,
    now: EARLIER,
    overview: "父会话计划概述。",
    plan: "# 父计划\n正文",
    sessionId: parentSessionId,
    title: "父计划",
    toolCallId: "call_parent",
    workspaceRoot: WORKSPACE,
  });
  const result = await copySessionPlanFilesForFork({
    fileSystemPort: port,
    messages: [forkMessage(["call_parent"])],
    parentSessionId,
    childSessionId,
    toolCallIdMap: new Map([["call_parent", "call_child"]]),
    workspaceRoot: WORKSPACE,
  });
  assert.equal(result.copied.length, 1);
  const childPath = result.copied[0]!.path;
  assert.match(
    childPath,
    new RegExp(
      escapeRegExp(resolveSessionPlansDir({ sessionId: childSessionId, workspaceRoot: WORKSPACE })),
    ),
  );
  assert.doesNotMatch(
    childPath,
    new RegExp(
      escapeRegExp(
        resolveSessionPlansDir({ sessionId: parentSessionId, workspaceRoot: WORKSPACE }),
      ),
    ),
  );
  assert.equal(parseSessionPlanFile(memory.files.get(childPath)!).toolCallId, "call_child");
  assert.equal(parseSessionPlanFile(memory.files.get(childPath)!).body, "# 父计划\n正文");
  assert.equal(memory.files.size, 2, "父计划不能被删除或移动");

  const childOutput = (await listPlansToolEntry.handler({}, {
    ...toolContext(port),
    sessionId: childSessionId,
  } as ToolExecutionContext)) as {
    plans: Array<{ path: string }>;
    latest: { path: string; content: string } | null;
  };
  assert.equal(childOutput.plans.length, 1);
  assert.equal(childOutput.plans[0]?.path, childPath);
  assert.equal(childOutput.latest?.path, childPath);
  assert.equal(childOutput.latest?.content, "# 父计划\n正文");

  const repeated = await copySessionPlanFilesForFork({
    fileSystemPort: port,
    messages: [forkMessage(["call_parent"])],
    parentSessionId,
    childSessionId,
    toolCallIdMap: new Map([["call_parent", "call_child"]]),
    workspaceRoot: WORKSPACE,
  });
  assert.equal(repeated.copied.length, 1);
  assert.deepEqual(repeated.paths, []);
  assert.equal(memory.files.size, 2);

  const retried = await copySessionPlanFilesForFork({
    fileSystemPort: port,
    messages: [forkMessage(["call_parent"])],
    parentSessionId,
    childSessionId,
    toolCallIdMap: new Map([["call_parent", "call_child_retry"]]),
    workspaceRoot: WORKSPACE,
  });
  assert.equal(retried.copied.length, 1);
  assert.deepEqual(retried.paths, [childPath]);
  assert.equal(parseSessionPlanFile(memory.files.get(childPath)!).toolCallId, "call_child_retry");
  assert.equal(memory.files.size, 2);
});

test("Fork 计划复制：读取完整计划文件而不是被普通读取上限截断", async () => {
  const memory = new MemoryFileSystem();
  const basePort = memory.port();
  const port = {
    ...basePort,
    readTextFile: async (
      request: Parameters<FileSystemPort["readTextFile"]>[0],
      options?: Parameters<FileSystemPort["readTextFile"]>[1],
    ) => {
      const read = await basePort.readTextFile(request, options);
      if (
        request.maxBytes === undefined ||
        Buffer.byteLength(read.content, "utf8") <= request.maxBytes
      )
        return read;
      return { ...read, content: read.content.slice(0, request.maxBytes), truncated: true };
    },
  } as FileSystemPort;
  const plan = "界".repeat(30_000);
  await writeSessionPlanFile({
    fileSystemPort: port,
    now: EARLIER,
    plan,
    sessionId: "sess_parent",
    toolCallId: "call_large",
    workspaceRoot: WORKSPACE,
  });
  const result = await copySessionPlanFilesForFork({
    fileSystemPort: port,
    messages: [forkMessage(["call_large"])],
    parentSessionId: "sess_parent",
    childSessionId: "sess_child",
    toolCallIdMap: new Map([["call_large", "call_child"]]),
    workspaceRoot: WORKSPACE,
  });
  assert.equal(parseSessionPlanFile(memory.files.get(result.copied[0]!.path)!).body, plan);
});

test("Fork 计划复制：只复制复制 transcript 中的计划", async () => {
  const memory = new MemoryFileSystem();
  const port = memory.port();
  await writeSessionPlanFile({
    fileSystemPort: port,
    now: EARLIER,
    plan: "# 前缀计划",
    sessionId: "sess_parent",
    toolCallId: "call_before",
    workspaceRoot: WORKSPACE,
  });
  await writeSessionPlanFile({
    fileSystemPort: port,
    now: LATER,
    plan: "# 边界后的计划",
    sessionId: "sess_parent",
    toolCallId: "call_after",
    workspaceRoot: WORKSPACE,
  });
  const result = await copySessionPlanFilesForFork({
    fileSystemPort: port,
    messages: [forkMessage(["call_before"])],
    parentSessionId: "sess_parent",
    childSessionId: "sess_child",
    toolCallIdMap: new Map([["call_before", "call_child_before"]]),
    workspaceRoot: WORKSPACE,
  });
  assert.equal(result.copied.length, 1);
  const childFiles = await listSessionPlanFiles({
    fileSystemPort: port,
    sessionId: "sess_child",
    workspaceRoot: WORKSPACE,
  });
  assert.equal(childFiles.length, 1);
  assert.equal(parseSessionPlanFile(memory.files.get(childFiles[0]!.path)!).body, "# 前缀计划");
});

// CreatePlan 无审批门：broker 不再参与，调用恒成功。onEvent 收集执行器发布的事件——
// 落盘路径由 handler 经 emitEvent 发出，call-runner 不再经 beforePermission 发布。
let planModeExecutorMode: "plan" | "readonly" | "yolo" = "plan";

function planModeExecutorDeps(
  memory: MemoryFileSystem,
  onEvent: (event: SessionEvent) => void = () => {},
): ToolExecutorDeps {
  const registry = createToolRegistry();
  registry.register(createPlanToolEntry);
  registry.register(enterPlanModeToolEntry);
  return {
    registry,
    // handler 经 sessionModePort 读档：测试里用 getMode 同源的 fake，
    // enterPlanMode 走内存切档（与 runtime 的 applyRuntimeExecutionState 同语义）。
    sessionModePort: {
      getMode: () => planModeExecutorMode,
      enterPlanMode: async () => {
        const previousMode = planModeExecutorMode;
        planModeExecutorMode = "plan";
        return { mode: "plan" as const, previousMode };
      },
    },
    permissionService: new PermissionService(defaultPermissionConfig),
    permissionBroker: {
      requestPermission: async () => ({ decision: "allow" }),
    } as unknown as PermissionBrokerPort,
    emitEvent: async (event: SessionEvent) => {
      onEvent(event);
    },
    sessionId: SESSION_ID,
    defaultTimeoutMs: 5_000,
    fileSystemPort: memory.port(),
    getWorkingDirectory: () => WORKSPACE,
    getWorkspaceRoot: () => WORKSPACE,
    getMode: () => planModeExecutorMode,
    maxConcurrency: 1,
    readFileState: new Map(),
  } as unknown as ToolExecutorDeps;
}

test("集成：Plan 档 CreatePlan 恒成功并以 plan_created 停轮，计划文件已落盘", async () => {
  planModeExecutorMode = "plan";
  const memory = new MemoryFileSystem();
  const deps = planModeExecutorDeps(memory);

  const result = await executeToolCall(deps, new BackgroundTaskTracker(deps), {
    id: "toolu_plan_1",
    name: "CreatePlan",
    input: {
      overview: "压缩后也要能找回完整计划。",
      plan: "# 集成计划\n集成正文不回显_5b21",
      title: "集成计划",
    },
  });

  assert.equal(result.success, true);
  assert.equal(result.turnControl?.reason, "plan_created");

  // 直接读内存端口而不是目录列举，避免 Windows 路径分隔符影响这条用例。
  assert.equal(memory.files.size, 1);
  const [planPath, planContent] = [...memory.files.entries()][0]!;
  const planId = basename(planPath, ".md");
  assert.equal(parseSessionPlanFile(planContent).body, "# 集成计划\n集成正文不回显_5b21");
  assert.equal(parseSessionPlanFile(planContent).toolCallId, "toolu_plan_1");
  assert.match(planId, /^集成计划-[0-9a-f]{8}$/);
  assert.deepEqual((result.output as { planFile: unknown }).planFile, {
    path: planPath,
    planId,
  });
  assert.equal("plan" in (result.output as object), false);
  assert.doesNotMatch(String(result.modelContent), /集成正文不回显_5b21/);
  assert.doesNotMatch(String(result.modelContent), /## Submitted Plan:/);
  assert.ok(String(result.modelContent).includes(`Plan file: ${planPath}`));

  const serializedContent = result.serialization?.content;
  assert.equal(serializedContent, result.modelContent);
  assert.doesNotMatch(String(serializedContent), /集成正文不回显_5b21/);
  assert.doesNotMatch(String(serializedContent), /## Submitted Plan:/);
});

// 落盘 → 事件这一段：工具成功，handler 经 emitEvent 发出 plan_file_written。
// 投影那一半由 bootstrap 的 planFileWrittenProjection 用例覆盖。
test("集成：落盘事实以 plan_file_written 事件发布，键是原始 toolCallId", async () => {
  planModeExecutorMode = "plan";
  const memory = new MemoryFileSystem();
  const events: SessionEvent[] = [];
  const deps = planModeExecutorDeps(memory, (event) => events.push(event));

  const result = await executeToolCall(deps, new BackgroundTaskTracker(deps), {
    id: "toolu_plan_2",
    name: "CreatePlan",
    input: { overview: "路径要进 UI。", plan: "# 集成计划\n路径要进 UI", title: "路径事件" },
  });
  assert.equal(result.success, true);

  const planEvents = events.filter((event) => event.type === SessionEventType.PlanFileWritten);
  assert.equal(planEvents.length, 1, "落盘一次只发一条，拒绝路径上没有其它事件");
  const payload = planEvents[0]!.payload as PlanFileWrittenPayload;
  // 键是原始 toolCallId（UI 工具行按它匹配），路径是运行时自有的落盘位置
  assert.equal(payload.toolCallId, "toolu_plan_2");
  assert.equal(payload.planFilePath, [...memory.files.keys()][0]);
  assert.match(payload.planId, /^路径事件-[0-9a-f]{8}$/);
});

test("集成：Agent 档直接调 CreatePlan 返回可读错误、不落盘", async () => {
  // CreatePlan 已收归 Plan 专属：越界调用走 handler 返回值失败（非抛错），
  // 不进 permissionDenial、不贴 failed 徽标，模型按下文重试。
  planModeExecutorMode = "yolo";
  const memory = new MemoryFileSystem();
  const deps = planModeExecutorDeps(memory);

  const result = await executeToolCall(deps, new BackgroundTaskTracker(deps), {
    id: "toolu_plan_3",
    name: "CreatePlan",
    input: {
      overview: "越界，不落盘。",
      plan: "# 越界计划\n应被指引重试",
      title: "越界计划",
    },
  });

  assert.equal(result.success, false);
  assert.equal(result.permissionDenial, undefined);
  assert.equal(result.error?.type, "tool_execution_failed");
  assert.match(String(result.error?.message ?? ""), /EnterPlanMode/);
  assert.match(
    String(result.modelContent ?? ""),
    /Call EnterPlanMode only when the plan is ready to submit/,
  );

  const files = await listSessionPlanFiles({
    fileSystemPort: memory.port(),
    sessionId: SESSION_ID,
    workspaceRoot: WORKSPACE,
  });
  assert.equal(files.length, 0);
});

test("集成：Ask 档直接调 CreatePlan 同样返回可读错误、不落盘", async () => {
  planModeExecutorMode = "readonly";
  const memory = new MemoryFileSystem();
  const deps = planModeExecutorDeps(memory);

  const result = await executeToolCall(deps, new BackgroundTaskTracker(deps), {
    id: "toolu_plan_4",
    name: "CreatePlan",
    input: {
      overview: "越界，不落盘。",
      plan: "# 越界计划\n应被指引重试",
      title: "越界计划",
    },
  });

  assert.equal(result.success, false);
  assert.equal(result.permissionDenial, undefined);
  assert.match(String(result.error?.message ?? ""), /EnterPlanMode/);

  const files = await listSessionPlanFiles({
    fileSystemPort: memory.port(),
    sessionId: SESSION_ID,
    workspaceRoot: WORKSPACE,
  });
  assert.equal(files.length, 0);
});

test("集成：Agent 档调 EnterPlanMode 切进 Plan，随后 CreatePlan 成功落盘停轮", async () => {
  planModeExecutorMode = "yolo";
  const memory = new MemoryFileSystem();
  const deps = planModeExecutorDeps(memory);

  const entered = await executeToolCall(deps, new BackgroundTaskTracker(deps), {
    id: "toolu_enter_1",
    name: "EnterPlanMode",
    input: {},
  });
  assert.equal(entered.success, true);
  assert.equal(planModeExecutorMode, "plan");
  assert.equal(entered.turnControl, undefined);
  assert.match(String(entered.modelContent ?? ""), /Call CreatePlan next in this turn/);

  const result = await executeToolCall(deps, new BackgroundTaskTracker(deps), {
    id: "toolu_plan_5",
    name: "CreatePlan",
    input: {
      overview: "切档后提交。",
      plan: "# 切档计划\n先切后交",
      title: "切档计划",
    },
  });
  assert.equal(result.success, true);
  assert.equal(result.turnControl?.reason, "plan_created");

  const files = await listSessionPlanFiles({
    fileSystemPort: memory.port(),
    sessionId: SESSION_ID,
    workspaceRoot: WORKSPACE,
  });
  assert.equal(files.length, 1);
});

test("集成：Plan 档内再调 EnterPlanMode 返回可读错误，不切档", async () => {
  planModeExecutorMode = "plan";
  const memory = new MemoryFileSystem();
  const deps = planModeExecutorDeps(memory);

  const result = await executeToolCall(deps, new BackgroundTaskTracker(deps), {
    id: "toolu_enter_2",
    name: "EnterPlanMode",
    input: {},
  });

  assert.equal(result.success, false);
  assert.equal(result.permissionDenial, undefined);
  assert.match(String(result.error?.message ?? ""), /CreatePlan/);
  assert.equal(planModeExecutorMode, "plan");
});
