import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8").replace(/\r\n/g, "\n");

// docs/specs/composer-model-switch-continuity.md「模型选择与 workspace 目录水合彻底解耦」：
// 点选一律写草稿意图，不读 configOptions 状态、不走恢复链；草稿态目录水合失败
// 当下写入 workspace store 的 draftError，由 SessionPane 投影成输入区上方错误横幅，
// 提供真实原因与「重试」入口。ui 包测试为源码断言式（无组件渲染）。

test("工具条不再存在恢复拦截链：点选一律写草稿意图", () => {
  const toolbar = read("../src/v4/composer/V4ComposerToolbar.tsx");
  assert.doesNotMatch(toolbar, /onRecoverCustomModelSelection/);
  assert.doesNotMatch(toolbar, /recoveryPending/);
  assert.doesNotMatch(toolbar, /useToolbarConfigOptions/);
  assert.doesNotMatch(toolbar, /configOptionsError/);
  assert.doesNotMatch(toolbar, /isApiKeyAccess/);
  const composer = read("../src/v4/ConversationComposer.tsx");
  assert.doesNotMatch(composer, /onRecoverCustomModelSelection/);
  const pane = read("../src/v4/SessionPane.tsx");
  assert.doesNotMatch(pane, /handleRecoverCustomModelSelection/);
  // 点选绝不触发 prepare/进程操作：恢复链用的只读重新 prepare 已随链删除。
  assert.doesNotMatch(pane, /prepareWorkspaceWithZCodeSessionService/);
});

test("恢复链失败文案一并删除，成功提示保留", () => {
  assert.match(read("../src/i18n/locales/zh-CN.ts"), /"chat\.modelChangeNotice\.changed"/);
  assert.match(read("../src/i18n/locales/en-US.ts"), /"chat\.modelChangeNotice\.changed"/);
  assert.doesNotMatch(
    read("../src/i18n/locales/zh-CN.ts"),
    /chat\.modelChangeNotice\.recoveryFailed/,
  );
  assert.doesNotMatch(
    read("../src/i18n/locales/en-US.ts"),
    /chat\.modelChangeNotice\.recoveryFailed/,
  );
});

test("孤立恢复链数据源已删除", () => {
  assert.equal(
    existsSync(fileURLToPath(new URL("../src/hooks/useZCodeConfig.ts", import.meta.url))),
    false,
  );
});

test("草稿目录水合失败写入 draftError，provider_not_ready 分流 readiness 门禁", () => {
  const control = read("../src/v4/composer/useDraftConfigControl.ts");
  // 失败当下用 buildWorkspacePrepareUiError 保留真实 message 写 draftError（仅草稿态）。
  assert.match(control, /isProviderNotReadyError\(error\)/);
  assert.match(control, /markProviderNotReady\?\.\(\)/);
  assert.match(control, /buildWorkspacePrepareUiError\(/);
  assert.match(control, /setDraftError\(/);
  // 「重试」入口：重新触发同一单飞水合，不允许恢复链式 prepare 重试旁路。
  assert.match(control, /retryWorkspaceCatalogHydration: \(\) => void;/);
});

test("SessionPane 把草稿目录失败投影进 composerError 并提供横幅动作", () => {
  const pane = read("../src/v4/SessionPane.tsx");
  // 水合 runner 上报 provider_not_ready 走 readiness 门禁（唯一 owner）。
  assert.match(pane, /markProviderNotReady: markDraftProviderNotReady/);
  // 优先级：readiness 门禁 → 发送失败 → 草稿目录失败（仅草稿态）→ 会话 lastError 投影。
  assert.match(pane, /const draftCatalogError = isDraft \? workspaceDraftError : null;/);
  assert.match(
    pane,
    /draftModelReadinessError \?\?\s*\n\s*sendSubmissionError \?\?\s*\n\s*draftCatalogError \?\?/,
  );
  // 关闭横幅按当前最高优先级错误清除对应事实：草稿失败关闭即清 draftError。
  assert.match(
    pane,
    /useZCodeSessionStore\.getState\(\)\.setDraftError\(workspacePath, null, workspaceIdentity\)/,
  );
  // 动作判定收口在纯函数；「重试」入口接回同一单飞水合。
  assert.match(pane, /resolveComposerErrorBannerAction\(/);
  assert.match(pane, /retryDraftCatalogHydration/);
  assert.match(pane, /onRetryError=\{/);
  const composer = read("../src/v4/ConversationComposer.tsx");
  assert.match(composer, /onRetryError \?\? onContinueError/);
});
