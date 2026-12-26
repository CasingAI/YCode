import assert from "node:assert/strict";
import test from "node:test";
import { loadChromium, uiRoot } from "./helpers/chromiumFixture.js";

// 回归测试（用户报告：手机 KeepBrowser 语音输入场景）。
//
//   问题 3：点发送后消息发出去了，输入框文字不消失。
//   问题 2：语音输入完文字经常消失。
//
// 用 CDP Input.imeSetComposition / Input.insertText 模拟手机中文语音输入法的组合
// 事件时序（compositionstart → 整段组合文本 → 提交 → 延迟 compositionend）。
// 与桌面的关键差异：Android 点按钮不让编辑器失焦，组合在点击发送后仍存活——
// 用 form.requestSubmit() 模拟「点击发送但编辑器不失焦」。
//
// 修复依据 docs/specs/composer-ime-composition-safety.md 第四、五节：
// - 组合存活期间排队的 clear 不得跨组合回放（新组合开始即作废）；
// - 发送收尾判定：组合内的收尾变化（补标点、IME 重上屏）不算用户编辑。

const MSG_A = "帮我看看这个构建日志报了什么错误";
const MSG_A_COMMIT = "帮我看看这个构建日志报了什么错误。"; // 语音输入提交时常补标点
const MSG_B = "第二条口述的消息不要丢";

const fixture = `
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ConversationComposer } from "./src/v4/ConversationComposer.tsx";
import { TooltipProvider } from "./src/components/ui/tooltip.tsx";
import { PlatformProvider } from "./src/hooks/usePlatform.tsx";
import { ServiceProvider } from "./src/hooks/useServices.tsx";
import { ZCodeIntlProvider } from "./src/i18n/IntlProvider.tsx";
import { TabStoreProvider } from "./src/store/TabStoreProvider.tsx";
import { useDraftConfigControl } from "./src/v4/composer/useDraftConfigControl.ts";

const workspacePath = "/fixture";
const disposable = { dispose() {} };
const modelSelectionService = {
  getView: async ({ selection }) => ({
    revision: 1,
    providers: [{
      providerId: "fixture",
      models: [{ modelId: "ordinary", config: { optionSpecs: {} } }],
    }],
    effectiveSelection: selection,
  }),
  onDidChange: () => disposable,
};
// 「添加附件」入口位于动作菜单内，打开菜单会挂载完整的提及面板；面板会触碰多个可选服务。
// 用 Proxy 给未 stub 的服务方法兜底：事件订阅返回可 dispose，查询返回空结果。
const serviceProxy = (base) => new Proxy(base, {
  get(target, prop) {
    if (typeof prop !== "string") return target[prop];
    if (prop in target) return target[prop];
    if (prop.startsWith("on")) return () => {
      const stop = () => {};
      stop.dispose = () => {};
      return stop;
    };
    return async () => ({});
  },
});
const services = {
  clientConfigService: { getSnapshot: async () => ({ pluginStoreOrder: null }) },
  pluginManagementService: serviceProxy({
    getPluginReferenceCatalog: async () => ({ plugins: [], authority: null }),
  }),
  subagentsService: serviceProxy({ list: async () => ({ agents: [], capability: null }) }),
  zcodeAgentService: serviceProxy({
    getSkillReferenceCatalog: async () => ({ skills: [], authority: null }),
    onAgentRuntimeRestarted: () => disposable,
  }),
};
const platform = {};

let resolveAck = null;
const sentTexts = [];
let draftTextSnapshot = "";

function Fixture() {
  const [container, setContainer] = useState(null);
  const control = useDraftConfigControl({
    workspacePath,
    sessionId: null,
    modelSelectionService,
    agentStartupAllowed: false,
  });
  draftTextSnapshot = control.composerDraftRef.current.text;
  return <>
    <div ref={setContainer} />
    <ConversationComposer
      snapshot={null}
      sessionId={null}
      draftMode
      workspacePath={workspacePath}
      composerDraft={control.composerDraft}
      updateComposerContent={control.updateComposerContent}
      replaceComposerDraft={control.replaceComposerDraft}
      attachmentPut={async () => { throw new Error("复现脚本不应上传附件"); }}
      onSendText={(text) => {
        sentTexts.push(text);
        return new Promise((resolve) => { resolveAck = () => resolve("sent"); });
      }}
      onStop={() => {}}
      onSelectModel={() => {}}
      onSelectModelGroup={() => {}}
      onSelectThought={() => {}}
      onSwitchMode={() => {}}
    />
  </>;
}

createRoot(document.getElementById("root")).render(
  <ZCodeIntlProvider initialLocale="zh-CN"><ServiceProvider services={services}>
    <TooltipProvider><PlatformProvider platform={platform}><TabStoreProvider><Fixture /></TabStoreProvider></PlatformProvider></TooltipProvider>
  </ServiceProvider></ZCodeIntlProvider>,
);

window.__probe = () => ({
  sent: [...sentTexts],
  editor: (document.querySelector('[data-testid="v4-composer-input"]')?.textContent ?? "").replace(/\u200b/g, ""),
  draft: draftTextSnapshot,
});
window.__ack = () => {
  const resolve = resolveAck;
  resolveAck = null;
  resolve?.();
};
`;

type Probe = { sent: string[]; editor: string; draft: string };

function readEditor(page: import("playwright-core").Page) {
  return page.evaluate(() =>
    (window as unknown as { __probe: () => Probe }).__probe(),
  );
}

async function waitEditorText(
  page: import("playwright-core").Page,
  expected: string,
  step: string,
) {
  try {
    await page.waitForFunction(
      (expected) =>
        (document.querySelector('[data-testid="v4-composer-input"]')?.textContent ?? "").replace(
          /\u200b/g,
          "",
        ) === expected,
      expected,
      { timeout: 5_000 },
    );
  } catch (error) {
    const actual = await page
      .evaluate(() =>
        (document.querySelector('[data-testid="v4-composer-input"]')?.textContent ?? "").replace(
          /\u200b/g,
          "",
        ),
      )
      .catch((reason) => `读取失败: ${String(reason)}`);
    throw new Error(`${step} 超时，期望=${expected}，实际=${JSON.stringify(actual)}`, { cause: error });
  }
}

async function waitSentCount(page: import("playwright-core").Page, step: string) {
  try {
    await page.waitForFunction(
      () => (window as unknown as { __probe: () => Probe }).__probe().sent.length === 1,
      undefined,
      { timeout: 5_000 },
    );
  } catch (error) {
    const sent = await page
      .evaluate(() =>
        JSON.stringify((window as unknown as { __probe?: () => unknown }).__probe?.() ?? null),
      )
      .catch((reason) => `读取失败: ${String(reason)}`);
    throw new Error(`${step} 超时，探针=${sent}`, { cause: error });
  }
}

async function openReproPage(instance: import("playwright-core").Browser, bundle: string) {
  const page = await instance.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}\n${error.stack ?? ""}`));
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") {
      errors.push(`console.${message.type()}: ${message.text()}`);
    }
  });
  await page.route("http://127.0.0.1/repro", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<!doctype html><html><body><div id="root"></div></body></html>',
    }),
  );
  await page.goto("http://127.0.0.1/repro");
  await page.addScriptTag({
    content: `globalThis.__name = value => value;\n${bundle}`,
  });
  const input = page.locator('[data-testid="v4-composer-input"]');
  try {
    await input.waitFor({ timeout: 10_000 });
  } catch (error) {
    throw new Error(`composer 未渲染: ${errors.join(" | ")}`, { cause: error });
  }
  return { page, errors, input, cdp: await page.context().newCDPSession(page) };
}

async function buildReproBundle() {
  const { build } = await import("esbuild");
  const result = await build({
    absWorkingDir: uiRoot,
    stdin: { contents: fixture, loader: "tsx", resolveDir: uiRoot },
    bundle: true,
    write: false,
    format: "iife",
    jsx: "automatic",
    target: "chrome120",
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env": '{"PROD":true}' },
    loader: {
      ".svg": "dataurl",
      ".png": "dataurl",
      ".mp3": "dataurl",
      ".wav": "dataurl",
      ".css": "dataurl",
    },
    // pdf-viewer 里的 `?worker&url` 是 Vite 语义；复现脚本用不到 PDF，统一存根成空 URL。
    plugins: [
      {
        name: "repro-url-query-stub",
        setup(builder) {
          builder.onResolve({ filter: /\?worker&url$/ }, () => ({
            path: "worker-url-stub",
            namespace: "worker-url-stub",
          }));
          builder.onLoad({ filter: /.*/, namespace: "worker-url-stub" }, () => ({
            contents: "export default '';",
            loader: "js",
          }));
        },
      },
    ],
  });
  return result.outputFiles[0].text;
}

test(
  "回归问题3+2：发送 ACK 时组合仍存活 → 组合收尾即清空，下一段口述不被吞",
  { timeout: 120_000 },
  async (t) => {
    const browser = await loadChromium();
    if (!browser) {
      t.skip("未找到独立 Chromium，可设置 ZCODE_TEST_CHROMIUM_PATH 后重跑");
      return;
    }
    const bundle = await buildReproBundle();
    const instance = await browser.chromium.launch({
      executablePath: browser.executablePath,
      headless: true,
    });
    try {
      const { page, errors, input, cdp } = await openReproPage(instance, bundle);
      try {
        await input.click();
        await cdp.send("Input.imeSetComposition", {
          text: MSG_A,
          selectionStart: MSG_A.length,
          selectionEnd: MSG_A.length,
        });
        await waitEditorText(page, MSG_A, "首段口述上屏");
        // 模拟 Android 点发送：触发表单提交但不让编辑器失焦，组合保持存活
        await page.evaluate(() => document.querySelector("form")?.requestSubmit());
        await waitSentCount(page, "消息发出");
        // ACK 在组合仍存活时到达 → finalize 把 clear() 排进组合门控
        await page.evaluate(() => window.__ack());
        await page.waitForTimeout(200);
        const afterAck = await readEditor(page);
        assert.deepEqual(afterAck.sent, [MSG_A], "消息本身已发出（用户报告：消息确实发出去了）");
        // 组合态内的物理约束：编辑器内容归输入法，不可打断（否则整段口述被丢弃）。
        // 清空已排队，组合收尾那一刻兑现；草稿此刻必须已清空。
        assert.equal(
          afterAck.editor,
          MSG_A,
          "组合存活期间内容归输入法所有，程序化清空必须排队等待收尾",
        );
        assert.equal(afterAck.draft, "", "草稿已在 claim/finalize 清空，可见文字只是排队待清");
        // 语音输入法收尾：提交组合原文（内容不变）→ compositionend → 排队 clear 回放
        await cdp.send("Input.insertText", { text: MSG_A });
        await page.waitForFunction(
          () => (window as unknown as { __probe: () => Probe }).__probe().editor === "",
          undefined,
          { timeout: 5_000 },
        );
        const afterCompositionSettle = await readEditor(page);
        assert.equal(
          afterCompositionSettle.editor,
          "",
          "【问题3】组合收尾那一刻输入框文字必须消失",
        );
        // 下一段口述：新组合 → compositionend 提交。修复前上一条消息遗留的排队 clear
        // 会在此刻回放，把新口述整段吞掉。
        await cdp.send("Input.imeSetComposition", {
          text: MSG_B,
          selectionStart: MSG_B.length,
          selectionEnd: MSG_B.length,
        });
        await waitEditorText(page, MSG_B, "下一段口述上屏");
        await cdp.send("Input.insertText", { text: MSG_B });
        await page.waitForTimeout(300);
        const afterNextDictation = await readEditor(page);
        assert.equal(
          afterNextDictation.editor,
          MSG_B,
          "【问题2】下一段口述提交后必须完整保留，不得被遗留的排队 clear 吞掉",
        );
        assert.equal(afterNextDictation.draft, MSG_B, "新口述同步进草稿");
        assert.deepEqual(errors, []);
      } catch (error) {
        const detail = errors.join(" | ");
        const state = await readEditor(page).catch(() => null);
        throw new Error(
          `时序B: ${detail} :: ${error instanceof Error ? error.message : String(error)} :: 现场=${JSON.stringify(state)}`,
          { cause: error },
        );
      } finally {
        await page.close();
      }
    } finally {
      await instance.close();
    }
  },
);

test(
  "回归问题3真实按键路径：点发送按钮让编辑器失焦（组合在提交前收尾）→ ACK 后照常清空",
  { timeout: 120_000 },
  async (t) => {
    const browser = await loadChromium();
    if (!browser) {
      t.skip("未找到独立 Chromium，可设置 ZCODE_TEST_CHROMIUM_PATH 后重跑");
      return;
    }
    const bundle = await buildReproBundle();
    const instance = await browser.chromium.launch({
      executablePath: browser.executablePath,
      headless: true,
    });
    try {
      const { page, errors, input, cdp } = await openReproPage(instance, bundle);
      try {
        await input.click();
        await cdp.send("Input.imeSetComposition", {
          text: MSG_A,
          selectionStart: MSG_A.length,
          selectionEnd: MSG_A.length,
        });
        await waitEditorText(page, MSG_A, "口述上屏");
        // 真实鼠标点击发送按钮：mousedown 让编辑器失焦，浏览器在失焦时收尾当前组合
        await page.locator('[data-testid="v4-composer-send"]').click();
        await waitSentCount(page, "消息发出");
        await page.evaluate(() => window.__ack());
        await page.waitForFunction(
          () => (window as unknown as { __probe: () => Probe }).__probe().editor === "",
          undefined,
          { timeout: 5_000 },
        );
        const afterAck = await readEditor(page);
        assert.deepEqual(afterAck.sent, [MSG_A], "消息已发出");
        assert.equal(afterAck.editor, "", "【问题3】点发送按钮后输入框必须清空");
        assert.equal(afterAck.draft, "", "草稿一并清空");
        assert.deepEqual(errors, []);
      } catch (error) {
        const detail = errors.join(" | ");
        const state = await readEditor(page).catch(() => null);
        throw new Error(
          `真实点击路径: ${detail} :: ${error instanceof Error ? error.message : String(error)} :: 现场=${JSON.stringify(state)}`,
          { cause: error },
        );
      } finally {
        await page.close();
      }
    } finally {
      await instance.close();
    }
  },
);

test(
  "回归问题3触屏路径：点发送键不让编辑器失焦（组合仍存活）→ 提交前先收尾组合，ACK 后立即清空",
  { timeout: 120_000 },
  async (t) => {
    const browser = await loadChromium();
    if (!browser) {
      t.skip("未找到独立 Chromium，可设置 ZCODE_TEST_CHROMIUM_PATH 后重跑");
      return;
    }
    const bundle = await buildReproBundle();
    const instance = await browser.chromium.launch({
      executablePath: browser.executablePath,
      headless: true,
    });
    try {
      const { page, errors, input, cdp } = await openReproPage(instance, bundle);
      try {
        await input.click();
        await cdp.send("Input.imeSetComposition", {
          text: MSG_A,
          selectionStart: MSG_A.length,
          selectionEnd: MSG_A.length,
        });
        await waitEditorText(page, MSG_A, "口述上屏");
        // Android 触屏点按钮不会把焦点移给按钮：编辑器不失焦、组合继续存活。
        // 用程序化 click 触发发送键（不移动焦点），模拟这条真机路径。
        const focusedBefore = await page.evaluate(
          () => document.activeElement?.getAttribute("data-testid") ?? null,
        );
        assert.equal(focusedBefore, "v4-composer-input", "前置：焦点在编辑器上");
        await page.evaluate(() =>
          (document.querySelector('[data-testid="v4-composer-send"]') as HTMLElement).click(),
        );
        await waitSentCount(page, "消息发出");
        await page.evaluate(() => window.__ack());
        await page.waitForFunction(
          () => (window as unknown as { __probe: () => Probe }).__probe().editor === "",
          undefined,
          { timeout: 5_000 },
        );
        const afterAck = await readEditor(page);
        assert.deepEqual(afterAck.sent, [MSG_A], "消息已发出且正文完整（组合收尾不丢字、不重复）");
        assert.equal(afterAck.editor, "", "【问题3】触屏点发送后输入框必须清空，不等待组合结束");
        assert.equal(afterAck.draft, "", "草稿一并清空");
        assert.deepEqual(errors, []);
      } catch (error) {
        const detail = errors.join(" | ");
        const state = await readEditor(page).catch(() => null);
        throw new Error(
          `触屏点击路径: ${detail} :: ${error instanceof Error ? error.message : String(error)} :: 现场=${JSON.stringify(state)}`,
          { cause: error },
        );
      } finally {
        await page.close();
      }
    } finally {
      await instance.close();
    }
  },
);

test(
  "问题1：点击添加附件菜单项触发隐藏文件选择器（Web 侧入口链路）",
  { timeout: 120_000 },
  async (t) => {
    const browser = await loadChromium();
    if (!browser) {
      t.skip("未找到独立 Chromium，可设置 ZCODE_TEST_CHROMIUM_PATH 后重跑");
      return;
    }
    const bundle = await buildReproBundle();
    const instance = await browser.chromium.launch({
      executablePath: browser.executablePath,
      headless: true,
    });
    try {
      const { page, errors } = await openReproPage(instance, bundle);
      try {
        const fileInput = page.locator('input[type="file"]');
        await fileInput.waitFor({ state: "attached", timeout: 5_000 });
        assert.equal(
          await fileInput.getAttribute("multiple"),
          "",
          "附件 file input 必须声明 multiple",
        );
        await page.locator('[data-testid="chat-attachment-button"]').click();
        const item = page.locator('[data-testid="chat-attachment-menu-item"]');
        await item.waitFor({ state: "visible", timeout: 5_000 });
        const chooserPromise = page.waitForEvent("filechooser", { timeout: 5_000 });
        await item.click();
        const chooser = await chooserPromise;
        assert.equal(chooser.isMultiple(), true, "点击添加附件必须弹出可多选的文件选择器");
        assert.deepEqual(errors, []);
      } catch (error) {
        const detail = errors.join(" | ");
        throw new Error(
          `添加附件入口: ${detail} :: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      } finally {
        await page.close();
      }
    } finally {
      await instance.close();
    }
  },
);

test(
  "回归问题2边界：发送等待期开始下一段口述（ACK 到达时新组合存活）→ 新口述不得被发送收尾清掉",
  { timeout: 120_000 },
  async (t) => {
    const browser = await loadChromium();
    if (!browser) {
      t.skip("未找到独立 Chromium，可设置 ZCODE_TEST_CHROMIUM_PATH 后重跑");
      return;
    }
    const bundle = await buildReproBundle();
    const instance = await browser.chromium.launch({
      executablePath: browser.executablePath,
      headless: true,
    });
    try {
      const { page, errors, input, cdp } = await openReproPage(instance, bundle);
      try {
        await input.click();
        await cdp.send("Input.imeSetComposition", {
          text: MSG_A,
          selectionStart: MSG_A.length,
          selectionEnd: MSG_A.length,
        });
        await waitEditorText(page, MSG_A, "首段口述上屏");
        await page.locator('[data-testid="v4-composer-send"]').click();
        await waitSentCount(page, "首条消息发出");
        // ACK 未到，用户已开始下一段口述：新组合在 ACK 之前存活
        await input.click();
        await cdp.send("Input.imeSetComposition", {
          text: MSG_B,
          selectionStart: MSG_B.length,
          selectionEnd: MSG_B.length,
        });
        await waitEditorText(page, MSG_A + MSG_B, "等待期新口述上屏");
        await page.evaluate(() => window.__ack());
        await page.waitForTimeout(200);
        // 新组合收尾提交
        await cdp.send("Input.insertText", { text: MSG_B });
        await page.waitForTimeout(300);
        const afterNextDictation = await readEditor(page);
        assert.deepEqual(afterNextDictation.sent, [MSG_A], "首条消息已发出");
        assert.equal(
          afterNextDictation.editor,
          MSG_A + MSG_B,
          "【问题2】等待期开始的新口述属于用户新草稿，发送收尾不得清掉",
        );
        assert.equal(afterNextDictation.draft, MSG_A + MSG_B, "新口述完整保留在草稿状态中");
        assert.deepEqual(errors, []);
      } catch (error) {
        const detail = errors.join(" | ");
        const state = await readEditor(page).catch(() => null);
        throw new Error(
          `等待期新口述: ${detail} :: ${error instanceof Error ? error.message : String(error)} :: 现场=${JSON.stringify(state)}`,
          { cause: error },
        );
      } finally {
        await page.close();
      }
    } finally {
      await instance.close();
    }
  },
);

test(
  "回归问题3边界：发送等待期用户手敲的新草稿不受影响（不得被这次发送的收尾清掉）",
  { timeout: 120_000 },
  async (t) => {
    const browser = await loadChromium();
    if (!browser) {
      t.skip("未找到独立 Chromium，可设置 ZCODE_TEST_CHROMIUM_PATH 后重跑");
      return;
    }
    const bundle = await buildReproBundle();
    const instance = await browser.chromium.launch({
      executablePath: browser.executablePath,
      headless: true,
    });
    try {
      const { page, errors, input } = await openReproPage(instance, bundle);
      try {
        await input.click();
        await page.keyboard.type(MSG_A);
        await waitEditorText(page, MSG_A, "手敲上屏");
        await page.evaluate(() => document.querySelector("form")?.requestSubmit());
        await waitSentCount(page, "消息发出");
        // ACK 未到，输入框还留着待清空的已发送文字，用户继续敲的新草稿追加在它后面
        await page.keyboard.type(MSG_B);
        await waitEditorText(page, MSG_A + MSG_B, "等待期新草稿上屏");
        await page.evaluate(() => window.__ack());
        await page.waitForTimeout(300);
        const afterAck = await readEditor(page);
        assert.deepEqual(afterAck.sent, [MSG_A], "消息已发出");
        assert.equal(
          afterAck.editor,
          MSG_A + MSG_B,
          "等待期手敲的新草稿属于用户编辑，不得被本次发送收尾清掉",
        );
        assert.equal(afterAck.draft, MSG_A + MSG_B, "当前正文完整保留在草稿状态中");
        assert.deepEqual(errors, []);
      } catch (error) {
        const detail = errors.join(" | ");
        const state = await readEditor(page).catch(() => null);
        throw new Error(
          `等待期手敲: ${detail} :: ${error instanceof Error ? error.message : String(error)} :: 现场=${JSON.stringify(state)}`,
          { cause: error },
        );
      } finally {
        await page.close();
      }
    } finally {
      await instance.close();
    }
  },
);

test(
  "回归问题3变体：IME 收尾提交在发送之后到达 → 组合内变化不算用户编辑，清空照常执行",
  { timeout: 120_000 },
  async (t) => {
    const browser = await loadChromium();
    if (!browser) {
      t.skip("未找到独立 Chromium，可设置 ZCODE_TEST_CHROMIUM_PATH 后重跑");
      return;
    }
    const bundle = await buildReproBundle();
    const instance = await browser.chromium.launch({
      executablePath: browser.executablePath,
      headless: true,
    });
    try {
      const { page, errors, input, cdp } = await openReproPage(instance, bundle);
      try {
        await input.click();
        await cdp.send("Input.imeSetComposition", {
          text: MSG_A,
          selectionStart: MSG_A.length,
          selectionEnd: MSG_A.length,
        });
        await waitEditorText(page, MSG_A, "首段口述上屏");
        await page.evaluate(() => document.querySelector("form")?.requestSubmit());
        await waitSentCount(page, "消息发出");
        // 语音输入在发送之后才完成提交，且补了一个句号（IME 收尾改写）
        await cdp.send("Input.insertText", { text: MSG_A_COMMIT });
        await page.waitForTimeout(200);
        await page.evaluate(() => window.__ack());
        await page.waitForTimeout(200);
        const afterAck = await readEditor(page);
        assert.deepEqual(afterAck.sent, [MSG_A], "消息已发出");
        assert.equal(
          afterAck.editor,
          "",
          "【问题3变体】IME 收尾提交属于组合内变化，不得被误判为用户改动而放弃清空",
        );
        assert.equal(
          afterAck.draft,
          "",
          "【问题3连带】已发送文字与其收尾产物一并清掉，不写回草稿",
        );
        assert.deepEqual(errors, []);
      } catch (error) {
        const detail = errors.join(" | ");
        const state = await readEditor(page).catch(() => null);
        throw new Error(
          `时序A: ${detail} :: ${error instanceof Error ? error.message : String(error)} :: 现场=${JSON.stringify(state)}`,
          { cause: error },
        );
      } finally {
        await page.close();
      }
    } finally {
      await instance.close();
    }
  },
);
