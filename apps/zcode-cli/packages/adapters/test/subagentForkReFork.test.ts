import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMessageId,
  createPartId,
  createProjectId,
  createSessionId,
  type CreateSessionInput,
  type SubagentIdentityBinding,
} from "@zcode/contracts";
import { createSqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";

async function withStore(
  run: (store: ReturnType<typeof createSqliteSessionStore>, dbPath: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "zcode-subagent-refork-"));
  const dbPath = join(dir, "session.db");
  const store = createSqliteSessionStore({ dbPath });
  try {
    await run(store, dbPath);
  } finally {
    store.close?.();
    await rm(dir, { recursive: true, force: true });
  }
}

function childInput(overrides: Partial<CreateSessionInput> = {}): CreateSessionInput {
  return {
    id: createSessionId(),
    projectID: createProjectId(),
    taskType: "subagent_child",
    slug: "subagent",
    directory: "/workspace/demo",
    path: "/workspace/demo",
    title: "child",
    version: "0.0.0-test",
    ...overrides,
  };
}

function binding(
  agentId: string,
  childSessionId: string,
): SubagentIdentityBinding {
  return {
    agentId,
    childSessionId,
    agentType: "general-purpose",
    profile: { name: "demo", description: "d", systemPrompt: "p", source: "built-in" },
    workspaceRoot: "/workspace/demo",
    contextResetGeneration: 0,
  };
}

async function createSession(
  store: ReturnType<typeof createSqliteSessionStore>,
  title: string,
): Promise<string> {
  const session = await store.createSession({
    id: createSessionId(),
    projectID: createProjectId(),
    slug: title,
    directory: "/workspace/demo",
    title,
    version: "0.0.0-test",
  });
  return String(session.id);
}

async function saveUserMessage(
  store: ReturnType<typeof createSqliteSessionStore>,
  input: {
    sessionID: string;
    id: string;
    created: number;
    text: string;
    anchor?: { origin: string; sourceCommandId: string };
  },
): Promise<void> {
  await store.saveMessage({
    id: input.id,
    sessionID: input.sessionID,
    role: "user",
    time: { created: input.created },
    text: input.text,
    semantics: {
      origin: input.anchor ? "real_user" : "system",
      kind: "user_prompt",
      uiVisibility: "visible",
      providerVisibility: "visible",
      transcriptVisibility: "visible",
    },
    ...(input.anchor ? { anchor: input.anchor } : {}),
  } as never);
  await store.savePart({
    id: createPartId(),
    sessionID: input.sessionID,
    messageID: input.id,
    type: "text",
    text: input.text,
  } as never);
}

async function saveAssistantMessage(
  store: ReturnType<typeof createSqliteSessionStore>,
  input: {
    sessionID: string;
    id: string;
    created: number;
    completed?: number;
  },
): Promise<void> {
  await store.saveMessage({
    id: input.id,
    sessionID: input.sessionID,
    role: "assistant",
    time: { created: input.created, completed: input.completed ?? input.created },
    parentID: input.id,
    mode: "readonly",
    agent: "zcode-agent",
    path: { cwd: "/workspace/demo", root: "/workspace/demo" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    finish: "completed",
    semantics: {
      origin: "system",
      kind: "timeline_event",
      uiVisibility: "visible",
      providerVisibility: "hidden",
      transcriptVisibility: "visible",
    },
  } as never);
}

test("分叉产物会话（child 检查点带别名行）可以再次解析分叉图", async () => {
  await withStore(async (store, dbPath) => {
    // 源会话 A：一轮真实输入 + 派发的 child，解析出回填检查点。
    const source = await createSession(store, "source");
    const sourcePromptId = createMessageId();
    await saveUserMessage(store, {
      sessionID: String(source),
      id: String(sourcePromptId),
      created: 100,
      text: "start",
      anchor: { origin: "realUser", sourceCommandId: "source-input" },
    });
    const sourceChildId = createSessionId();
    await store.createSubagentChildSession(
      childInput({ id: sourceChildId, parentID: source, time: { created: 150, updated: 150 } }),
      binding("agent_source", String(sourceChildId)),
    );
    await saveAssistantMessage(store, {
      sessionID: String(sourceChildId),
      id: String(createMessageId()),
      created: 151,
    });
    await saveUserMessage(store, {
      sessionID: String(sourceChildId),
      id: String(createMessageId()),
      created: 152,
      text: "delegated task",
      anchor: { origin: "realUser", sourceCommandId: "spawn" },
    });
    const sourceBoundaryId = createMessageId();
    await saveAssistantMessage(store, {
      sessionID: String(source),
      id: String(sourceBoundaryId),
      created: 200,
      completed: 250,
    });
    const sourceGraph = await store.resolveSubagentForkCheckpointGraph({
      parentSessionId: String(source),
      boundaryMessageId: String(sourceBoundaryId),
    });
    assert.deepEqual(
      sourceGraph.children.map((node) => node.checkpoint.agentId),
      ["agent_source"],
    );

    // 模拟 Fork 提交产物 A→B：B 持有重映射后的 child 检查点和分支别名。
    const forked = await createSession(store, "Fork of source");
    const forkedPromptId = createMessageId();
    await saveUserMessage(store, {
      sessionID: String(forked),
      id: String(forkedPromptId),
      created: 300,
      text: "start (fork)",
      anchor: { origin: "realUser", sourceCommandId: "fork-input" },
    });
    const forkedChildId = createSessionId();
    await store.createSubagentChildSession(
      childInput({ id: forkedChildId, parentID: forked, time: { created: 350, updated: 350 } }),
      binding("agent_forked", String(forkedChildId)),
    );
    await saveAssistantMessage(store, {
      sessionID: String(forkedChildId),
      id: String(createMessageId()),
      created: 351,
    });
    const forkedChildPromptId = createMessageId();
    await saveUserMessage(store, {
      sessionID: String(forkedChildId),
      id: String(forkedChildPromptId),
      created: 352,
      text: "delegated task (fork)",
      anchor: { origin: "realUser", sourceCommandId: "spawn" },
    });
    const forkedHistory = await store.messages({ sessionID: forkedChildId });
    await store.saveSubagentForkCheckpoint({
      checkpointId: "forked-checkpoint",
      parentSessionId: String(forked),
      agentId: "agent_forked",
      childSessionId: String(forkedChildId),
      parentToolCallId: "agent_forked",
      boundaryMessageId: String(forkedPromptId),
      history: forkedHistory,
      entries: [],
      profile: { name: "demo" },
      agentType: "general-purpose",
    });
    const aliasDb = new DatabaseSync(dbPath);
    try {
      aliasDb
        .prepare(
          "insert into subagent_fork_alias(parent_session_id,historical_agent_id,physical_agent_id,child_session_id,source_checkpoint_id) values (?,?,?,?,?)",
        )
        .run(String(forked), "agent_source", "agent_forked", String(forkedChildId), "forked-checkpoint");
    } finally {
      aliasDb.close();
    }

    // 再次分叉 B：child 检查点携带别名行不得被判成环。
    const forkedBoundaryId = createMessageId();
    await saveAssistantMessage(store, {
      sessionID: String(forked),
      id: String(forkedBoundaryId),
      created: 400,
      completed: 450,
    });
    const graph = await store.resolveSubagentForkCheckpointGraph({
      parentSessionId: String(forked),
      boundaryMessageId: String(forkedBoundaryId),
    });
    assert.deepEqual(
      graph.children.map((node) => node.checkpoint.agentId),
      ["agent_forked"],
    );
    const alias = await store.resolveSubagentForkAlias(String(forked), "agent_source");
    assert.equal(alias?.childSessionId, String(forkedChildId));
    assert.equal(alias?.physicalAgentId, "agent_forked");

    // 第二代分叉 B→D：B 的检查点载荷携带祖先别名，D 把两代历史身份都合并到新物理身份。
    const gen2 = await createSession(store, "Fork of Fork of source");
    const gen2PromptId = createMessageId();
    await saveUserMessage(store, {
      sessionID: String(gen2),
      id: String(gen2PromptId),
      created: 500,
      text: "start (fork 2)",
      anchor: { origin: "realUser", sourceCommandId: "fork-input-2" },
    });
    const gen2ChildId = createSessionId();
    await store.createSubagentChildSession(
      childInput({ id: gen2ChildId, parentID: gen2, time: { created: 550, updated: 550 } }),
      binding("agent_gen2", String(gen2ChildId)),
    );
    await saveAssistantMessage(store, {
      sessionID: String(gen2ChildId),
      id: String(createMessageId()),
      created: 551,
    });
    const gen2ChildPromptId = createMessageId();
    await saveUserMessage(store, {
      sessionID: String(gen2ChildId),
      id: String(gen2ChildPromptId),
      created: 552,
      text: "delegated task (fork 2)",
      anchor: { origin: "realUser", sourceCommandId: "spawn" },
    });
    const gen2History = await store.messages({ sessionID: gen2ChildId });
    await store.saveSubagentForkCheckpoint({
      checkpointId: "gen2-checkpoint",
      parentSessionId: String(gen2),
      agentId: "agent_gen2",
      childSessionId: String(gen2ChildId),
      parentToolCallId: "agent_gen2",
      boundaryMessageId: String(gen2PromptId),
      history: gen2History,
      entries: [],
      profile: { name: "demo" },
      agentType: "general-purpose",
      aliases: ["agent_source", "agent_forked"],
    });
    const gen2AliasDb = new DatabaseSync(dbPath);
    try {
      const insertAlias = gen2AliasDb.prepare(
        "insert into subagent_fork_alias(parent_session_id,historical_agent_id,physical_agent_id,child_session_id,source_checkpoint_id) values (?,?,?,?,?)",
      );
      insertAlias.run(String(gen2), "agent_source", "agent_gen2", String(gen2ChildId), "gen2-checkpoint");
      insertAlias.run(String(gen2), "agent_forked", "agent_gen2", String(gen2ChildId), "gen2-checkpoint");
    } finally {
      gen2AliasDb.close();
    }
    const gen2BoundaryId = createMessageId();
    await saveAssistantMessage(store, {
      sessionID: String(gen2),
      id: String(gen2BoundaryId),
      created: 600,
      completed: 650,
    });
    const gen2Graph = await store.resolveSubagentForkCheckpointGraph({
      parentSessionId: String(gen2),
      boundaryMessageId: String(gen2BoundaryId),
    });
    assert.deepEqual(
      gen2Graph.children.map((node) => node.checkpoint.agentId),
      ["agent_gen2"],
    );
    // D 分支上，第一代与第二代的历史 agentId 都解析到同一个新物理身份。
    for (const historical of ["agent_source", "agent_forked"]) {
      const resolution = await store.resolveSubagentForkAlias(String(gen2), historical);
      assert.equal(resolution?.childSessionId, String(gen2ChildId));
      assert.equal(resolution?.physicalAgentId, "agent_gen2");
    }
    // 上一分支的别名事实不受影响。
    const previousAlias = await store.resolveSubagentForkAlias(String(forked), "agent_source");
    assert.equal(previousAlias?.physicalAgentId, "agent_forked");
  });
});

test("检查点父子归属真实成环仍被拒绝", async () => {
  await withStore(async (store, dbPath) => {
    const parent = await createSession(store, "cyclic");
    const promptId = createMessageId();
    await saveUserMessage(store, {
      sessionID: String(parent),
      id: String(promptId),
      created: 100,
      text: "start",
      anchor: { origin: "realUser", sourceCommandId: "cyclic-input" },
    });
    const boundaryId = createMessageId();
    await saveAssistantMessage(store, {
      sessionID: String(parent),
      id: String(boundaryId),
      created: 200,
      completed: 250,
    });
    // P → C → X → P 的检查点回边无法经 saveCheckpoint 构造（所有权校验会拒绝），
    // 这里直接写入三行检查点模拟归属环，只验证 assertAcyclic 本身。
    const childId = createSessionId();
    const grandChildId = createSessionId();
    await store.createSubagentChildSession(
      childInput({ id: childId, parentID: parent, time: { created: 150, updated: 150 } }),
      binding("agent_child", String(childId)),
    );
    await store.createSubagentChildSession(
      childInput({ id: grandChildId, parentID: childId, time: { created: 155, updated: 155 } }),
      binding("agent_grandchild", String(grandChildId)),
    );
    const payload = JSON.stringify({
      agentType: "general-purpose",
      profile: {},
      entries: [],
      aliases: [],
      history: [{ info: { id: "m1" } }],
    });
    const rows: [string, string, string, string][] = [
      ["cp-parent-child", String(parent), "agent_child", String(childId)],
      ["cp-child-grandchild", String(childId), "agent_grandchild", String(grandChildId)],
      ["cp-grandchild-child", String(grandChildId), "agent_child", String(childId)],
    ];
    const rawDb = new DatabaseSync(dbPath);
    try {
      for (const [checkpointId, parentSessionId, agentId, childSessionId] of rows) {
        rawDb
          .prepare(
            "insert into subagent_fork_checkpoint(checkpoint_id,parent_session_id,agent_id,child_session_id,parent_tool_call_id,boundary_message_id,payload_json,message_ids_json,time_created) values (?,?,?,?,?,?,?,?,?)",
          )
          .run(checkpointId, parentSessionId, agentId, childSessionId, agentId, String(promptId), payload, JSON.stringify(["m1"]), 1000);
      }
    } finally {
      rawDb.close();
    }

    await assert.rejects(
      store.resolveSubagentForkCheckpointGraph({
        parentSessionId: String(parent),
        boundaryMessageId: String(boundaryId),
      }),
      /Subagent checkpoint graph contains a cycle/,
    );
  });
});
