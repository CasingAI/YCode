import { MD_PATH, TXT_PATH } from "./constants.mjs";
import {
  clickCandidate,
  editorIsInert,
  isPreviewShown,
  isSourceShown,
  pickMode,
  poll,
  readSourceEditorNodeState,
  scanModeControls,
  waitForMode,
} from "./probes.mjs";

/**
 * 带行号定位到达（⌘P `a.md:12` / 编辑器内跳转）时的预览切换验证。
 *
 * 预览层会挡住源码编辑器，定位必须先切回源码才发生在看得见的地方；
 * 生产 GroupPane 内置这一规则，本场景只通过 revealAt 探针触发、
 * 用 clearReveal 模拟「定位意图被消费后清除」，不在夹具里重写切换逻辑。
 */
export async function runRevealScenario({ page, check, shot, mount, snapshot }) {
  await mount("reveal-preview");
  let state = await snapshot();
  const revealGroup = state.groups[0].id;
  await waitForMode(page, revealGroup, "source");
  // stub 源码编辑器按 buffer.id 缓存正文，可能带回上一场景的草稿；
  // 「切换不动正文」以进入预览后的快照为基准，不假设是磁盘内容。
  const textInPreview = state.buffers[0]?.text;
  const revealControls = await scanModeControls(page, revealGroup);
  const revealPreviewControl = pickMode(revealControls.candidates, "preview");
  check("reveal: 预览前存在切换控件", Boolean(revealPreviewControl), revealControls.candidates);
  if (!revealPreviewControl) {
    return;
  }

  await clickCandidate(page, revealGroup, revealPreviewControl);
  await waitForMode(page, revealGroup, "preview");
  check("reveal: 进入预览", await isPreviewShown(page, revealGroup));
  check("reveal: 预览时编辑器被 inert 隔离", await editorIsInert(page, revealGroup));
  await page.evaluate(
    ({ targetPath, line }) => window.__filesE2E.revealAt(targetPath, line),
    { targetPath: MD_PATH, line: 2 },
  );
  await poll(async () => (await isSourceShown(page, revealGroup)) === true);
  check("reveal: 带行号定位把预览切回源码", await isSourceShown(page, revealGroup));
  const revealNode = await readSourceEditorNodeState(page, revealGroup);
  check("reveal: 切回源码后编辑器解除 inert", revealNode.inert === false, revealNode);
  state = await snapshot();
  check(
    "reveal: 定位切换不动正文与基准",
    state.buffers[0]?.text === textInPreview && state.buffers[0]?.dirty === false,
    state.buffers[0],
  );

  // 定位指向其它文件时不切换本组视图。生产里定位意图被编辑器消费后即清除，
  // 夹具用 clearReveal 模拟这一步；控件索引随扫描写进 DOM，
  // 模式切换后必须重扫，不能复用旧索引。
  await page.evaluate(() => window.__filesE2E.clearReveal());
  const rePreviewControl = pickMode(
    (await scanModeControls(page, revealGroup)).candidates,
    "preview",
  );
  await clickCandidate(page, revealGroup, rePreviewControl);
  await waitForMode(page, revealGroup, "preview");
  await page.evaluate(
    ({ targetPath, line }) => window.__filesE2E.revealAt(targetPath, line),
    { targetPath: TXT_PATH, line: 2 },
  );
  await new Promise((resolveWait) => setTimeout(resolveWait, 300));
  check("reveal: 定位指向其它文件时保持预览", await isPreviewShown(page, revealGroup));
  await shot(page, "06-reveal-switches-to-source");
}
