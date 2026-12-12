// 独立进程真实 stdio 冷打开对照基准（docs/specs/long-conversation-performance.md 验收第 1、9、12 项）：
// 每样本新起一个子进程（源码入口 tsx 形态，等 storageState ready 后才计时），
// 冷订阅大会话期间并发验证旁路面（他会话 read、list、对账、存储用量、unsubscribe、EOF 退出）。
// 当前版与基线版交替采样，报告墙钟与协议内 openTiming 双口径中位数/改善率。
//
// 运行（在仓库根目录）：
//   mise exec -- node --import tsx apps/zcode-cli/packages/bootstrap/scripts/stdio-cold-open.bench.mjs \
//     [--profile 120] [--samples 7] [--baseline <基线工作树根目录>] [--only current|baseline] [--json-out <path>]
// 基线参数指向 `git worktree` 检出的 c6efef4b 工作树；基线包 dist 须在工作树内预先构建
// （见 spec 第 12 项），harness 对基线使用与当前版相同的隔离口径与请求面。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url)); // .../packages/bootstrap/scripts
const bootstrapPkg = resolve(scriptDir, "..");
const cliWorkspaceRoot = resolve(bootstrapPkg, "../.."); // apps/zcode-cli
const currentRoot = resolve(cliWorkspaceRoot, "../.."); // 仓库根

function parseArgs(argv) {
  const out = { profile: 120, samples: 7, baseline: undefined, only: undefined, jsonOut: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--profile") out.profile = Number(argv[++i]);
    else if (a === "--samples") out.samples = Number(argv[++i]);
    else if (a === "--baseline") out.baseline = argv[++i];
    else if (a === "--only") out.only = argv[++i];
    else if (a === "--json-out") out.jsonOut = argv[++i];
    else if (a.startsWith("--profile=")) out.profile = Number(a.slice("--profile=".length));
    else if (a.startsWith("--samples=")) out.samples = Number(a.slice("--samples=".length));
    else if (a.startsWith("--baseline=")) out.baseline = a.slice("--baseline=".length);
    else if (a.startsWith("--only=")) out.only = a.slice("--only=".length);
    else if (a.startsWith("--json-out=")) out.jsonOut = a.slice("--json-out=".length);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
assert.ok([10, 120, 300].includes(args.profile), "--profile 只能是 10/120/300");
assert.ok(Number.isSafeInteger(args.samples) && args.samples > 0, "--samples 必须是正整数");
const tsxLoader = join(currentRoot, "node_modules/tsx/dist/loader.mjs");
assert.ok(existsSync(tsxLoader), "tsx 加载器不存在：" + tsxLoader);

const fixtureMod = await import(pathToFileURL(join(cliWorkspaceRoot, "packages/adapters/test/perf-huge-session/huge-session-fixture.ts")).href);
// fixture 建在隔离临时目录（真实会话数据只读，写入只发生在临时 fixture）
const fixture = await fixtureMod.buildHugeSessionFixture({ targetMiB: args.profile });
// 每样本复制一份库文件：冷打开的迁移与 page cache 冷热必须对两版同口径，
// 首进程对同一库文件的准备（迁移/缓存预热）不得传给后进程。
import { copyFileSync } from "node:fs";
async function freshDbCopy() {
  const dir = await mkdtemp(join(tmpdir(), "zcode-stdio-cold-db-"));
  const dbPath = join(dir, "session.db");
  copyFileSync(fixture.dbPath, dbPath);
  return { dir, dbPath };
}
const fixtureDir0 = dirname(fixture.dbPath);
void fixtureDir0;

const variants = [];
if (args.only !== "baseline") variants.push({ key: "current", root: currentRoot });
if (args.baseline && args.only !== "current") variants.push({ key: "baseline", root: resolve(args.baseline) });
assert.ok(variants.length > 0, "没有可测版本：请给出 --baseline 或去掉 --only");

const diagDir = await mkdtemp(join(tmpdir(), "zcode-stdio-cold-open-diag-"));
const diagLogPath = join(diagDir, "diag.log");
function diag(...parts) {
  const line = parts.join(" ");
  appendFileSync(diagLogPath, new Date().toISOString() + " " + line + "\n");
  console.error("[diag] " + line);
}
diag("harness start", JSON.stringify({ profile: args.profile, samples: args.samples, variants: variants.map((v) => v.key + "@" + v.root), fixtureDb: fixture.dbPath, payloadBytes: fixture.payloadBytes, messageCount: fixture.messageCount }));

let rssPeakGlobalBytes = 0;

async function runSample(variant, sampleIndex) {
  const home = await mkdtemp(join(tmpdir(), "zcode-stdio-cold-"));
  const { dir: dbDir, dbPath } = await freshDbCopy();
  const workspace = { workspacePath: dbDir, workspaceKey: dbDir };
  const logDir = join(home, "logs");
  const env = { ...process.env };
  delete env.NODE_ENV;
  env.ZCODE_DATA_BASE_DIR = home;
  env.ZCODE_DESKTOP_HOME_DIR = home;
  env.ZCODE_STORAGE_DIR = home;
  env.ZCODE_SESSION_DB_PATH = dbPath;
  env.ZCODE_SESSION_DB = dbPath;
  env.YCODE_INDEPENDENT_DATABASE = "false";
  env.ZCODE_RUNTIME_ENV = "development";
  env.ZCODE_LOG_DIR = logDir;
  env.ZCODE_LOG_CONSOLE = "1";

  // 内置/个人 Provider Config 必须钉进样本隔离目录：缺省解析会落在真实用户
  // 目录的 Active 缓存上，正式 CLI 的在线刷新（新协议类型）会让仓库解码器
  // 拒读、子进程启动必挂，formal3 前后环境也因此不可比。显式双路径走入口
  // 准备段的显式分支，不再触碰真实用户目录；两版各复制自己的仓库配置，
  // 与各自解码器保证同源兼容。
  const providerConfigDir = join(home, "provider-config");
  mkdirSync(providerConfigDir, { recursive: true });
  const variantBundledProviderConfig = join(variant.root, "config", "provider", "zcode-builtin.json");
  assert.ok(
    existsSync(variantBundledProviderConfig),
    "变体缺少内置 Provider Config：" + variantBundledProviderConfig,
  );
  const providerBuiltinPath = join(providerConfigDir, "zcode-builtin.json");
  copyFileSync(variantBundledProviderConfig, providerBuiltinPath);
  env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = providerBuiltinPath;
  env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = join(providerConfigDir, "provider_config.json");

  const entry = join(variant.root, "apps/zcode-cli/packages/cli/src/main.ts");
  const child = spawn(process.execPath, ["--import", pathToFileURL(tsxLoader).href, entry, "app-server", "--stdio"], {
    cwd: variant.root,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const tSpawn = performance.now();
  let childExit = null;
  child.on("exit", (code, signal) => { childExit = { code, signal, atMs: performance.now() - tSpawn }; });
  let stderrBuf = "";
  child.stderr.on("data", (chunk) => { stderrBuf = (stderrBuf + chunk.toString()).slice(-30000); });
  // 子进程启动失败退出后 stdin 写入会 EPIPE：吞掉写错误，让样本按退出码/超时
  // 判定失败，不能让基准进程本身崩溃（冒烟曾因此整轮报废）。
  child.stdin.on("error", () => {});

  const pending = new Map();
  const waiters = [];
  let buffer = "";
  let storageReadyAt = null;
  let storageReadySeen = false;
  let firstFrameAt = null; // 相对 tSub 发出的首帧到达（性能时间戳差值在收到时换算）
  let tSubWhenSent = null;
  let frameCount = 0;
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      // 反向请求应答（Host 本地权威三字段，schema 其余字段有默认值）
      if (msg.method && msg.id != null && msg.method === "session/requestRuntimePreferences") {
        child.stdin.write(JSON.stringify({
          id: msg.id,
          result: {
            nativeSearchEnhancementsEnabled: true,
            memoryEnabled: false,
            askUserQuestionAutoResolutionEnabled: true,
          },
        }) + "\n");
        continue;
      }
      if (msg.id != null && pending.has(msg.id)) {
        const settle = pending.get(msg.id);
        pending.delete(msg.id);
        settle(msg);
        continue;
      }
      if (msg.method === "startup/storageState" && msg.params?.phase === "ready" && !storageReadySeen) {
        storageReadySeen = true;
        storageReadyAt = performance.now();
      }
      if (msg.method === "v4/conversation/frame") {
        frameCount += 1;
        if (firstFrameAt === null && tSubWhenSent !== null) firstFrameAt = performance.now();
      }
      // 通知等待者（首帧等待）
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].predicate(msg)) {
          const w = waiters.splice(i, 1)[0];
          w.resolve(msg);
        }
      }
    }
  });

  function request(id, method, params, timeoutMs = 180000) {
    return new Promise((res, rej) => {
      const timer = setTimeout(() => { pending.delete(id); rej(new Error("request timeout " + method + " " + timeoutMs + "ms childExit=" + JSON.stringify(childExit))); }, timeoutMs);
      pending.set(id, (msg) => { clearTimeout(timer); res(msg); });
      child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    });
  }
  function waitFor(predicate, timeoutMs, label) {
    return new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error("waitFor timeout " + label)), timeoutMs);
      const w = { predicate, resolve: (m) => { clearTimeout(timer); res(m); } };
      waiters.push(w);
    });
  }

  // RSS 采样（父进程侧）：Linux 读 /proc，Windows 走 CIM 查询（采样间隔放宽到 50ms）
  let rssPeak = 0;
  let rssSamplingBusy = false;
  const sampler = setInterval(() => {
    if (rssSamplingBusy || !child.pid) return;
    rssSamplingBusy = true;
    readChildRssBytes(child.pid).then((bytes) => {
      if (bytes > 0) rssPeak = Math.max(rssPeak, bytes);
    }).catch(() => {}).finally(() => { rssSamplingBusy = false; });
  }, process.platform === "win32" ? 50 : 10);
  sampler.unref();
  function readChildRssBytes(pid) {
    if (process.platform === "win32") {
      return new Promise((resolvePromise) => {
        const q = spawn("powershell", ["-NoProfile", "-Command", "(Get-CimInstance Win32_Process -Filter \"ProcessId=" + pid + "\").WorkingSetSize"], { windowsHide: true });
        let out = "";
        q.stdout.on("data", (d) => { out += d; });
        q.on("error", () => resolvePromise(0));
        q.on("close", (code) => {
          const n = Number(String(out).trim());
          resolvePromise(code === 0 && Number.isFinite(n) && n > 0 ? n : 0);
        });
      });
    }
    try {
      const s = readFileSync("/proc/" + pid + "/status", "utf8");
      const m = /VmRSS:\s*(\d+)\s*kB/.exec(s);
      return Promise.resolve(m ? Number(m[1]) * 1024 : 0);
    } catch { return Promise.resolve(0); }
  }

  const result = { variant: variant.key, root: variant.root, sample: sampleIndex, ok: false };
  try {
    // 等 storageState ready（进程开始读 stdin 的前置；ready 后仍需启动资源完成，首请求会排队进管道）
    const tWait = performance.now();
    while (!storageReadySeen && !childExit && performance.now() - tWait < 120000) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(storageReadySeen, "未收到 storageState ready；childExit=" + JSON.stringify(childExit) + " stderr=" + stderrBuf.slice(-2000));
    result.storageReadyMs = Math.round(storageReadyAt - tSpawn);

    // list 确认库可读（不计入冷打开计时，但记录）
    const tList = performance.now();
    const list = await request("list", "session/list", {}, 120000);
    result.listMs = Math.round(performance.now() - tList);
    if (list.error) throw new Error("session/list 失败：" + JSON.stringify(list.error).slice(0, 400));
    result.listSessions = (list.result?.sessions ?? []).map((s) => s.info?.id ?? s.id).slice(0, 10);

    // 冷订阅 + 障碍面并发
    const tSubStart = performance.now();
    tSubWhenSent = tSubStart;
    const subP = request("sub", "v4/conversation/subscribe", {
      topic: "conversation/" + fixture.sessionID,
      connectionId: "bench-conn-1",
      clientMode: "desktop-continuous",
      workspace,
    }, 300000);
    // 障碍期旁路：他会话 read（冷读，独立会话）与 list、commands/query、storageUsage 在订阅返回前发出并计时
    const barrierStarted = performance.now();
    const otherReadP = request("other-read", "session/read", { sessionId: fixture.otherSessionID }, 120000);
    const list2P = request("list2", "session/list", {}, 120000).catch((e) => ({ error: { message: String(e) } }));
    const cqP = request("cq", "v4/commands/query", { commands: [{ sessionId: fixture.sessionID, commandId: "bench-cmd-1" }] }, 120000).catch((e) => ({ error: { message: String(e) } }));
    const suP = request("su", "v4/conversation/sessionStorageUsage", { sessionId: fixture.sessionID }, 120000).catch((e) => ({ error: { message: String(e) } }));

    // 障碍面 settle 时刻以各自响应的到达时间为准（在各自 promise 里打戳），不能以 Promise.all 的完成时刻冒充
    const timed = (p, label) => p.then((v) => ({ label, ok: true, atMs: Math.round(performance.now() - tSubStart), value: v })).catch((e) => ({ label, ok: false, atMs: Math.round(performance.now() - tSubStart), error: String(e).slice(0, 200) }));
    const othersP = Promise.all([timed(otherReadP, "otherRead"), timed(list2P, "list2"), timed(cqP, "commandsQuery"), timed(suP, "sessionStorageUsage")]);
    // 订阅墙钟必须以订阅 ACK 本身的到达时刻为准：先等 subP 再汇总旁路结果，
    // 否则旁路里最慢的 sessionStorageUsage 会被误记进 subscribeWallMs（formal3 口径错误）；屏障比较仍按各自打戳。
    const sub = await subP;
    result.subscribeWallMs = Math.round(performance.now() - tSubStart);
    const others = await othersP;
    result.barrierOthersMs = Math.round(performance.now() - barrierStarted);
    result.others = others.map((o) => ({ label: o.label, ok: o.ok, settleMsFromSubStart: o.atMs, error: o.error ?? (o.value?.error ? JSON.stringify(o.value.error).slice(0, 160) : null) }));
    // 屏障按各自 settle 时刻与订阅 ACK 时刻比较（othersMs 是四项全部完成时刻，订阅返回时刻另计）
    result.barrierDoneBeforeSub = others.every((o) => o.atMs <= result.subscribeWallMs);
    if (sub.error) throw new Error("冷订阅失败：" + JSON.stringify(sub.error).slice(0, 600));
    const ack = sub.result?.ack;
    if (!ack) throw new Error("subscribe 无 ack：" + JSON.stringify(sub.result).slice(0, 400));
    result.ack = ack;
    result.openTiming = ack.openTiming ?? null;

    // 首帧等待（post-response outbox 帧，通常在 ACK 之后到达；若在订阅等待期已到达则免等）
    if (firstFrameAt === null) {
      try {
        await waitFor((m) => m.method === "v4/conversation/frame", 60000, "first-frame");
      } catch { /* 首帧等待超时如实记 null */ }
    }
    result.firstFrameWallMs = firstFrameAt !== null ? Math.round(firstFrameAt - tSubStart) : null;
    result.frameCount = frameCount;

    // unsubscribe 有界释放 + EOF 正常退出
    const tUnsub = performance.now();
    try {
      const un = await request("unsub", "v4/conversation/unsubscribe", {
        topic: "conversation/" + fixture.sessionID,
        subscriptionId: ack.subscriptionId ?? "bench-sub",
        connectionId: "bench-conn-1",
      }, 60000);
      result.unsubscribeMs = Math.round(performance.now() - tUnsub);
      result.unsubscribeError = un.error ? JSON.stringify(un.error).slice(0, 300) : null;
    } catch (e) {
      result.unsubscribeMs = Math.round(performance.now() - tUnsub);
      result.unsubscribeError = String(e).slice(0, 300);
    }
    try { child.stdin.end(); } catch { /* ignore */ }
    const tExitWait = performance.now();
    while (!childExit && performance.now() - tExitWait < 30000) await new Promise((r) => setTimeout(r, 100));
    result.eofExit = childExit ? { code: childExit.code, signal: childExit.signal, waitMs: childExit.atMs != null ? Math.round(childExit.atMs - (tExitWait - tSpawn)) : null } : null;
    result.ok = true;
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    result.errorStack = error instanceof Error ? String(error.stack ?? "").slice(0, 2000) : null;
    result.stderrTail = stderrBuf.slice(-2000);
    try { child.kill("SIGKILL"); } catch { /* ignore */ }
  } finally {
    clearInterval(sampler);
    // 子进程 request_lane 日志（事件循环最长延迟代理）
    try {
      result.eventLoopDelayMaxMs = readEventLoopDelayMax(logDir, "v4/conversation/subscribe");
    } catch { result.eventLoopDelayMaxMs = null; }
    result.rssPeakBytes = rssPeak;
    if (child.pid) { /* peak 已采样 */ }
    rssPeakGlobalBytes = Math.max(rssPeakGlobalBytes, rssPeak);
    // 清理本样本 home 与库副本目录（日志已抽取要点后删除，避免堆积）
    await rm(home, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    await rm(dbDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    try { if (!childExit) child.kill("SIGKILL"); } catch { /* ignore */ }
  }
  return result;
}

function readEventLoopDelayMax(logDir, method) {
  try {
    const files = readdirSync(logDir).filter((f) => f.endsWith(".jsonl"));
    let maxVal = null;
    let laneRec = null;
    for (const f of files) {
      const lines = readFileSync(join(logDir, f), "utf8").split("\n");
      for (const line of lines) {
        if (!line.includes('"event":"zcode_protocol.request_lane"')) continue;
        try {
          const rec = JSON.parse(line);
          if (rec.context?.method === method) {
            laneRec = rec;
            if (typeof rec.context?.eventLoopDelayMaxMs === "number") {
              maxVal = Math.max(maxVal ?? 0, rec.context.eventLoopDelayMaxMs);
            }
          }
        } catch { /* ignore */ }
      }
    }
    // request_lane 只在慢请求 warn 时带 eventLoopDelayMaxMs；该字段缺失时如实记 null，不伪造
    return maxVal === null ? null : maxVal;
  } catch { return null; }
}

function summarizeVariant(samples) {
  const ok = samples.filter((s) => s.ok);
  const walls = ok.map((s) => s.subscribeWallMs).sort((a, b) => a - b);
  const firsts = ok.map((s) => s.firstFrameWallMs).filter((v) => typeof v === "number").sort((a, b) => a - b);
  const timings = ok.map((s) => s.openTiming?.cliSessionRestoreMs).filter((v) => typeof v === "number").sort((a, b) => a - b);
  const rss = ok.map((s) => s.rssPeakBytes || 0).sort((a, b) => a - b);
  const p50 = (arr) => arr.length ? arr[Math.floor(arr.length / 2)] : null;
  const p95 = (arr) => arr.length ? arr[Math.min(arr.length - 1, Math.ceil(arr.length * 0.95) - 1)] : null;
  const elMax = ok.map((s) => s.eventLoopDelayMaxMs).filter((v) => typeof v === "number");
  return {
    samples: samples.length,
    okSamples: ok.length,
    subscribeWallMs: { p50: p50(walls), p95: p95(walls), all: walls },
    firstFrameWallMs: { p50: p50(firsts), p95: p95(firsts), all: firsts },
    cliSessionRestoreMs: { p50: p50(timings), p95: p95(timings), all: timings },
    rssPeakMiB: { max: rss.length ? Math.round((rss[rss.length - 1] / 1048576) * 10) / 10 : null },
    eventLoopDelayMaxMs: elMax.length ? Math.max(...elMax) : null,
    barrier: ok.map((s) => ({ doneBeforeSub: s.barrierDoneBeforeSub, othersMs: s.barrierOthersMs, subMs: s.subscribeWallMs, others: s.others })),
    eofExitCodes: ok.map((s) => s.eofExit?.code),
  };
}

const all = { current: [], baseline: [] };
const startWall = performance.now();
// 预热各 1 次不计入正式样本（仅当两版都存在时预热基线也跑一次）
for (const v of variants) {
  const w = await runSample(v, -1);
    diag("warmup", v.key, JSON.stringify({ ok: w.ok, subMs: w.subscribeWallMs, error: w.error ? String(w.error).slice(0, 300) : null, errorStack: w.errorStack ? String(w.errorStack).slice(0, 1200) : null, stderr: w.stderrTail ? String(w.stderrTail).slice(-1200) : null }));
}
for (let round = 0; round < args.samples; round++) {
  const order = round % 2 === 0 ? variants : [...variants].reverse();
  for (const v of order) {
    const s = await runSample(v, round);
    all[v.key].push(s);
    diag("sample", v.key, "round=" + round, JSON.stringify({ ok: s.ok, subMs: s.subscribeWallMs, firstFrameMs: s.firstFrameWallMs, restoreMs: s.openTiming?.cliSessionRestoreMs, barrierBefore: s.barrierDoneBeforeSub, othersMs: s.barrierOthersMs, eof: s.eofExit?.code, error: s.error ? String(s.error).slice(0, 300) : null, errorStack: s.errorStack ? String(s.errorStack).slice(0, 1200) : null, stderr: s.stderrTail ? String(s.stderrTail).slice(-1200) : null }));
  }
}

const summary = {
  harness: "stdio-cold-open.bench.mjs",
  spec: "docs/specs/long-conversation-performance.md 验收第 1/9/12 项",
  node: process.version,
  profileMiB: args.profile,
  payloadBytes: fixture.payloadBytes,
  fileBytes: fixture.fileBytes,
  messageCount: fixture.messageCount,
  contentDigest: fixture.contentDigest,
  variants: {},
  improvement: {},
};
for (const v of variants) summary.variants[v.key] = summarizeVariant(all[v.key]);
function improvementRate(cur, base) {
  if (typeof cur !== "number" || typeof base !== "number" || base === 0) return null;
  return Math.round((1 - cur / base) * 1000) / 10;
}
if (summary.variants.current && summary.variants.baseline) {
  const imp = {
    subscribeWallP50Pct: improvementRate(summary.variants.current.subscribeWallMs.p50, summary.variants.baseline.subscribeWallMs.p50),
    firstFrameWallP50Pct: improvementRate(summary.variants.current.firstFrameWallMs.p50, summary.variants.baseline.firstFrameWallMs.p50),
    cliSessionRestoreP50Pct: improvementRate(summary.variants.current.cliSessionRestoreMs.p50, summary.variants.baseline.cliSessionRestoreMs.p50),
    thresholdPct: 35,
  };
  imp.passWallP50 = (imp.subscribeWallP50Pct ?? -Infinity) >= 35;
  summary.improvement = imp;
}
summary.elapsedSec = Math.round((performance.now() - startWall) / 1000);
summary.diagLog = diagLogPath;
console.log(JSON.stringify(summary, null, 2));
if (args.jsonOut) {
  try { mkdirSync(dirname(resolve(args.jsonOut)), { recursive: true }); writeFileSync(resolve(args.jsonOut), JSON.stringify(summary, null, 2)); } catch (e) { diag("jsonOut failed", String(e)); }
}
await fixture.cleanup().catch(() => {});
// 样本失败如实以非零退出（数值本身已打印）
const anyFail = variants.some((v) => all[v.key].some((s) => !s.ok));
process.exit(anyFail ? 1 : 0);
