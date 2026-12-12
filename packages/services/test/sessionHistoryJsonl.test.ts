import assert from "node:assert/strict";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  forEachJsonLineFile,
  readJsonLinesFile,
  readJsonLinesFileHead,
} from "../src/session/claude-native/sessionHistoryJsonl.js";
import { parseClaudeNativeSessionFile } from "../src/session/claude-native/claudeNativeSessionImportParser.js";

// 与 src/session/claude-native/sessionHistoryJsonl.ts 的上限常量保持一致。
const MAX_FILE_BYTES = 512 * 1024 * 1024;
const MAX_LINE_BYTES = 16 * 1024 * 1024;

async function withTempFile(
  run: (filePath: string) => Promise<void>,
  content?: string,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "zcode-jsonl-"));
  const filePath = join(dir, "session.jsonl");
  try {
    if (content !== undefined) {
      await writeFile(filePath, content, "utf8");
    }
    await run(filePath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("全量流式解析与 Head 版结果一致", async () => {
  const content = [
    JSON.stringify({ type: "user", message: "第一条" }),
    JSON.stringify({ type: "assistant", message: "第二条" }),
    JSON.stringify({ type: "user", message: "第三条" }),
    "",
  ].join("\n");
  await withTempFile(async (filePath) => {
    const all = await readJsonLinesFile(filePath);
    const head = await readJsonLinesFileHead(filePath, 100);
    assert.deepEqual(all, head);
    assert.equal(all.length, 3);
    assert.equal(all[2]?.message, "第三条");

    const firstTwo = await readJsonLinesFileHead(filePath, 2);
    assert.deepEqual(firstTwo, all.slice(0, 2));
  }, content);
});

test("空行与纯空白行被跳过", async () => {
  const content = [
    "",
    JSON.stringify({ index: 1 }),
    "   ",
    "",
    JSON.stringify({ index: 2 }),
    "",
  ].join("\n");
  await withTempFile(async (filePath) => {
    const rows = await readJsonLinesFile(filePath);
    assert.deepEqual(
      rows.map((row) => row.index),
      [1, 2],
    );
  }, content);
});

test("坏 JSON 的行号使用文件物理行号且错误格式不变", async () => {
  const content = [
    JSON.stringify({ index: 1 }),
    "",
    "{ 这不是合法 JSON",
    JSON.stringify({ index: 3 }),
  ].join("\n");
  await withTempFile(async (filePath) => {
    await assert.rejects(readJsonLinesFile(filePath), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(
        error.message.startsWith(`[claude-native] 解析 JSONL 失败 ${filePath}:3 `),
        `实际错误信息: ${error.message}`,
      );
      return true;
    });
  }, content);
});

test("文件总字节超过上限时在读取前拒绝", async () => {
  await withTempFile(async (filePath) => {
    // 用 truncate 扩展稀疏文件，避免真的写入 512 MiB 内容。
    const handle = await open(filePath, "w");
    try {
      await handle.truncate(MAX_FILE_BYTES + 1);
    } finally {
      await handle.close();
    }
    await assert.rejects(readJsonLinesFile(filePath), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /JSONL 文件超过大小上限/u);
      assert.ok(error.message.includes(filePath));
      assert.ok(error.message.includes(String(MAX_FILE_BYTES + 1)));
      return true;
    });
  });
});

test("单行字节超过上限时按行号拒绝且不解析内容", async () => {
  // 单行超过 16 MiB：值本身不是合法 JSON，但必须先被行大小守门拦截。
  const content = `${"x".repeat(MAX_LINE_BYTES + 1)}\n`;
  await withTempFile(async (filePath) => {
    await assert.rejects(readJsonLinesFile(filePath), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /JSONL 单行超过大小上限/u);
      assert.ok(error.message.includes(`${filePath}:1`));
      assert.ok(error.message.includes(String(MAX_LINE_BYTES + 1)));
      // 错误信息不能包含行内容。
      assert.equal(error.message.includes("x".repeat(64)), false);
      return true;
    });
  }, content);
});

test("Head 版 maxLines 为 0 时直接返回空数组", async () => {
  const missingPath = join(tmpdir(), `zcode-jsonl-missing-${process.pid}.jsonl`);
  assert.deepEqual(await readJsonLinesFileHead(missingPath, 0), []);
});

test("逐行回调读与整包读逐行一致且执行同一字节守门", async () => {
  const content = [
    JSON.stringify({ type: "user", message: { content: "问题一", timestamp: 1735689600000 } }),
    "",
    JSON.stringify({ type: "assistant", message: { content: "回答一", timestamp: 1735689601000 } }),
    JSON.stringify({ type: "user", message: { content: "问题二", timestamp: 1735689602000 } }),
    "",
  ].join("\n");
  await withTempFile(async (filePath) => {
    const whole = await readJsonLinesFile(filePath);
    const streamed: Awaited<ReturnType<typeof readJsonLinesFile>> = [];
    await forEachJsonLineFile(filePath, (record) => streamed.push(record));
    assert.deepEqual(streamed, whole);

    await assert.rejects(
      forEachJsonLineFile(join(tmpdir(), `zcode-jsonl-missing-${process.pid}.jsonl`), () => {}),
      (error: unknown) => error instanceof Error && /ENOENT/u.test(error.message),
    );
  }, content);
});

test("文件入口逐行归约与整包参考路径逐条一致", async () => {
  const content = [
    JSON.stringify({
      type: "user",
      cwd: "/example/workspace",
      timestamp: 1735689600000,
      message: { content: "你好，请介绍项目", timestamp: 1735689600000 },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: 1735689601000,
      model: "claude-test",
      message: { content: [{ type: "text", text: "这是" }], timestamp: 1735689601000 },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: 1735689601100,
      model: "claude-test",
      message: { content: [{ type: "text", text: "回答" }], timestamp: 1735689601100 },
    }),
    JSON.stringify({
      type: "user",
      timestamp: 1735689602000,
      message: { content: "继续", timestamp: 1735689602000 },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: 1735689603000,
      model: "claude-test",
      message: { content: [{ type: "text", text: "好的" }], timestamp: 1735689603000 },
    }),
    "",
  ].join("\n");
  await withTempFile(async (filePath) => {
    const source = await parseClaudeNativeSessionFile({
      filePath,
      workspacePath: "/fallback/workspace",
      sessionId: "session-streamed",
      fallbackCreatedAt: 1,
      fallbackUpdatedAt: 2,
    });
    assert.equal(source.workspacePath, "/example/workspace");
    assert.equal(source.createdAt, 1735689600000);
    assert.equal(source.updatedAt, 1735689603000);
    assert.equal(source.model, "claude-test");
    assert.deepEqual(
      source.messages.map((message) => [message.role, message.content, message.turnIndex]),
      [
        ["user", "你好，请介绍项目", 0],
        ["assistant", "这是回答", 0],
        ["user", "继续", 1],
        ["assistant", "好的", 1],
      ],
    );
  }, content);
});

test("文件入口无可见消息时仍按原口径抛错", async () => {
  const content = [JSON.stringify({ type: "system", content: "仅系统行" }), ""].join("\n");
  await withTempFile(async (filePath) => {
    await assert.rejects(
      parseClaudeNativeSessionFile({
        filePath,
        workspacePath: "/example/workspace",
        sessionId: "session-empty",
      }),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes("没有可导入的可见消息"),
    );
  }, content);
});
