import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NodeToolArtifactStore } from "../src/storage/index.js";

const trace = { traceId: "trace", spanId: "span" };

test("new writes use YCode root while each artifact URI reads its owning root", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "artifact-store-"));
  const zcodeRootDir = join(tempRoot, ".zcode", "cli", "artifacts");
  const ycodeRootDir = join(tempRoot, ".ycode", "cli", "artifacts");
  const store = new NodeToolArtifactStore({
    imageCacheRootDir: join(tempRoot, "cache", "images"),
    pdfCacheRootDir: join(tempRoot, "cache", "pdf"),
    rootDir: zcodeRootDir,
    ycodeRootDir,
    videoCacheRootDir: join(tempRoot, "cache", "videos"),
  });

  try {
    const legacy = await store.writeToolResultArtifact({
      content: "legacy content",
      contentType: "text/plain",
      retention: "session",
      sessionId: "session.with spaces%and-ü",
      toolCallId: "legacy-call",
      toolName: "test",
      trace,
      turnId: "turn",
    });
    assert.equal(legacy.uri.startsWith("ycode-artifact://"), true);
    assert.equal(legacy.path.startsWith(ycodeRootDir), true);
    await assert.rejects(readFile(legacy.path.replace(ycodeRootDir, zcodeRootDir)));

    const legacyUri = "zcode-artifact://session/tool-result-legacy";
    await mkdir(join(zcodeRootDir, "session"), { recursive: true });
    await writeFile(join(zcodeRootDir, "session", "call-tool-result-legacy.txt"), "old");
    const legacyRead = await store.readToolResultArtifact({ uri: legacyUri, trace });
    assert.equal(legacyRead.content, "old");

    const newRead = await store.readToolResultArtifact({ uri: legacy.uri, trace });
    assert.equal(newRead.content, "legacy content");
    const binary = await store.writeToolResultBinaryArtifact({
      content: new Uint8Array([0, 1, 2, 255]),
      contentType: "application/octet-stream",
      extension: ".bin",
      retention: "session",
      sessionId: "session",
      toolCallId: "binary-call",
      toolName: "test",
      trace,
    });
    assert.equal(binary.uri.startsWith("ycode-artifact://"), true);
    assert.ok(binary.path?.startsWith(ycodeRootDir));
    assert.deepEqual(
      [...(await store.readToolResultBinaryArtifact({ uri: binary.uri, trace })).bytes],
      [0, 1, 2, 255],
    );
    const stat = await store.statToolResultArtifact({ uri: legacy.uri, trace });
    assert.equal(stat.path, legacy.path);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

// 恢复读取作用域（docs/specs/cold-resume-material-dedup.md 产物定位目录索引）：
// 同一恢复作用域内按会话目录只枚举一次，read/stat 共用索引；exact miss 刷新
// 一次；作用域结束即释放。逐条 readdir 是超长会话冷恢复摘要聚合的主热点
// （约 900 条 checkpoint 时 0.78s → 单次索引 0.25s）。

interface CountingHarness {
  store: NodeToolArtifactStore;
  enumerationCount(): number;
  sessionDir: string;
  writeSessionFile(fileName: string, content: string): Promise<void>;
}

async function createCountingHarness(): Promise<CountingHarness> {
  const tempRoot = await mkdtemp(join(tmpdir(), "artifact-scope-"));
  const ycodeRootDir = join(tempRoot, ".ycode", "cli", "artifacts");
  const sessionDir = join(ycodeRootDir, "session");
  await mkdir(sessionDir, { recursive: true });
  let enumerationCount = 0;
  const store = new NodeToolArtifactStore({
    imageCacheRootDir: join(tempRoot, "cache", "images"),
    pdfCacheRootDir: join(tempRoot, "cache", "pdf"),
    rootDir: join(tempRoot, ".zcode", "cli", "artifacts"),
    ycodeRootDir,
    videoCacheRootDir: join(tempRoot, "cache", "videos"),
    listSessionDir: async (dir) => {
      enumerationCount += 1;
      return readdir(dir);
    },
  });
  return {
    store,
    enumerationCount: () => enumerationCount,
    sessionDir,
    writeSessionFile: async (fileName, content) => {
      await writeFile(join(sessionDir, fileName), content, "utf8");
    },
  };
}

async function disposeHarness(harness: CountingHarness): Promise<void> {
  await rm(harness.sessionDir, { recursive: true, force: true });
}

test("作用域内同目录多次读取只枚举一次，作用域外逐条枚举不变", async () => {
  const harness = await createCountingHarness();
  try {
    await harness.writeSessionFile("call-tool-result-alpha.txt", "alpha");
    await harness.writeSessionFile("call-tool-result-beta.txt", "beta");
    await harness.writeSessionFile("call-tool-result-gamma.txt", "gamma");

    const inside = await harness.store.runWithArtifactReadScope(async () => {
      const results = [];
      for (const artifactId of ["alpha", "beta", "gamma"]) {
        results.push(
          (
            await harness.store.readToolResultArtifact({
              uri: `ycode-artifact://session/tool-result-${artifactId}`,
            })
          ).content,
        );
      }
      return results;
    });

    assert.deepEqual(inside, ["alpha", "beta", "gamma"]);
    assert.equal(harness.enumerationCount(), 1, "作用域内 3 次读取共享一次目录枚举");

    const outside = await harness.store.readToolResultArtifact({
      uri: "ycode-artifact://session/tool-result-alpha",
    });
    assert.equal(outside.content, "alpha");
    assert.equal(harness.enumerationCount(), 2, "作用域外保持逐条枚举");
  } finally {
    await disposeHarness(harness);
  }
});

test("exact miss 刷新一次后可见恢复期间新写入的产物", async () => {
  const harness = await createCountingHarness();
  try {
    await harness.writeSessionFile("call-tool-result-alpha.txt", "alpha");

    const lateContent = await harness.store.runWithArtifactReadScope(async () => {
      await harness.store.readToolResultArtifact({
        uri: "ycode-artifact://session/tool-result-alpha",
      });
      // 模拟恢复期间新写入（不经 store，索引里没有）
      await harness.writeSessionFile("call-tool-result-late.txt", "late");
      const artifact = await harness.store.readToolResultArtifact({
        uri: "ycode-artifact://session/tool-result-late",
      });
      return artifact.content;
    });

    assert.equal(lateContent, "late");
    assert.equal(harness.enumerationCount(), 2, "exact miss 恰好刷新一次");
  } finally {
    await disposeHarness(harness);
  }
});

test("作用域内经 store 写入后立读不触发刷新", async () => {
  const harness = await createCountingHarness();
  try {
    const outcome = await harness.store.runWithArtifactReadScope(async () => {
      await harness.writeSessionFile("call-tool-result-alpha.txt", "alpha");
      await harness.store.readToolResultArtifact({
        uri: "ycode-artifact://session/tool-result-alpha",
      });
      const written = await harness.store.writeToolResultArtifact({
        content: "fresh",
        contentType: "text/plain",
        retention: "session",
        sessionId: "session",
        toolCallId: "fresh-call",
        toolName: "test",
      });
      const content = (await harness.store.readToolResultArtifact({ uri: written.uri })).content;
      return { content, count: harness.enumerationCount() };
    });

    assert.equal(outcome.content, "fresh");
    assert.equal(outcome.count, 1, "写入同步进索引，读不触发刷新");
  } finally {
    await disposeHarness(harness);
  }
});

test("索引命中但文件已删除：刷新后抛 not found 而非裸 ENOENT", async () => {
  const harness = await createCountingHarness();
  try {
    await harness.writeSessionFile("call-tool-result-alpha.txt", "alpha");
    const uri = "ycode-artifact://session/tool-result-alpha";

    await harness.store.runWithArtifactReadScope(async () => {
      await harness.store.readToolResultArtifact({ uri });
      await rm(join(harness.sessionDir, "call-tool-result-alpha.txt"));
      await assert.rejects(
        harness.store.readToolResultArtifact({ uri }),
        /Tool artifact not found/,
        "过期索引不得泄漏成 ENOENT",
      );
    });
  } finally {
    await disposeHarness(harness);
  }
});

test("并发 exact miss 共享同一次刷新", async () => {
  const harness = await createCountingHarness();
  try {
    await harness.writeSessionFile("call-tool-result-alpha.txt", "alpha");

    const contents = await harness.store.runWithArtifactReadScope(async () => {
      await harness.store.readToolResultArtifact({
        uri: "ycode-artifact://session/tool-result-alpha",
      });
      await harness.writeSessionFile("call-tool-result-beta.txt", "beta");
      await harness.writeSessionFile("call-tool-result-gamma.txt", "gamma");
      const [beta, gamma] = await Promise.all([
        harness.store
          .readToolResultArtifact({ uri: "ycode-artifact://session/tool-result-beta" })
          .then((artifact) => artifact.content),
        harness.store
          .readToolResultArtifact({ uri: "ycode-artifact://session/tool-result-gamma" })
          .then((artifact) => artifact.content),
      ]);
      return [beta, gamma];
    });

    assert.deepEqual([...contents].sort(), ["beta", "gamma"]);
    assert.equal(harness.enumerationCount(), 2, "并发 miss 单飞合一次刷新");
  } finally {
    await disposeHarness(harness);
  }
});

test("stat 与重复匹配语义和逐条枚举基线一致", async () => {
  const harness = await createCountingHarness();
  try {
    // 同 artifactId 两个文件：匹配语义取枚举序第一个（与 readdir 基线一致）。
    await harness.writeSessionFile("call-tool-result-dup.txt", "first");
    await harness.writeSessionFile("call-tool-result-duplicate.txt", "second");
    await harness.writeSessionFile("call-tool-result-stat.txt", "stat-me");

    const outcome = await harness.store.runWithArtifactReadScope(async () => {
      const first = await harness.store.readToolResultArtifact({
        uri: "ycode-artifact://session/tool-result-dup",
      });
      const artifactStat = await harness.store.statToolResultArtifact({
        uri: "ycode-artifact://session/tool-result-stat",
      });
      return { firstMatch: first.content, artifactStat, count: harness.enumerationCount() };
    });

    assert.equal(outcome.firstMatch, "first", "重复匹配取枚举序第一个");
    assert.equal(outcome.artifactStat.path, join(harness.sessionDir, "call-tool-result-stat.txt"));
    assert.equal(outcome.artifactStat.bytes, "stat-me".length);
    assert.equal(outcome.count, 1, "read 与 stat 共用同一份索引");
  } finally {
    await disposeHarness(harness);
  }
});

test("作用域结束索引释放，新作用域重新枚举", async () => {
  const harness = await createCountingHarness();
  try {
    await harness.writeSessionFile("call-tool-result-alpha.txt", "alpha");
    const uri = "ycode-artifact://session/tool-result-alpha";

    await harness.store.runWithArtifactReadScope(async () => {
      await harness.store.readToolResultArtifact({ uri });
    });
    // 作用域之间外部新写入：新作用域重新枚举必须看到，不能复用上一代索引。
    await harness.writeSessionFile("call-tool-result-next.txt", "next");

    const next = await harness.store.runWithArtifactReadScope(() =>
      harness.store.readToolResultArtifact({ uri: "ycode-artifact://session/tool-result-next" }),
    );
    assert.equal(next.content, "next");
    assert.equal(harness.enumerationCount(), 2, "每个作用域独立建索引");
  } finally {
    await disposeHarness(harness);
  }
});

test("作用域内批量读取与逐条枚举结果逐字节等价", async () => {
  const harness = await createCountingHarness();
  try {
    const fixture = [
      ["one", "first content"],
      ["two", '{"json":"content"}'],
      ["three", "third content"],
    ] as const;
    for (const [artifactId, content] of fixture) {
      await harness.writeSessionFile(`call-tool-result-${artifactId}.txt`, content);
    }
    const uris = fixture.map(
      ([artifactId]) => `ycode-artifact://session/tool-result-${artifactId}`,
    );

    const readOne = (uri: string) =>
      harness.store.readToolResultArtifact({ uri }).then((artifact) => ({
        content: artifact.content,
        contentType: artifact.contentType,
        bytes: artifact.bytes,
      }));

    const baseline = [];
    for (const uri of uris) baseline.push(await readOne(uri));
    const scoped = await harness.store.runWithArtifactReadScope(async () => {
      const results = [];
      for (const uri of uris) results.push(await readOne(uri));
      return results;
    });

    assert.deepEqual(scoped, baseline);
  } finally {
    await disposeHarness(harness);
  }
});
