import assert from "node:assert/strict";
import test from "node:test";
import { loadChromium, uiRoot } from "./helpers/chromiumFixture.js";

// 复现脚本（用户报告：手机 KeepBrowser 语音输入场景）。
//
//   问题 3：点发送后消息发出去了，输入框文字不消失。
//   问题 2：语音输入完文字经常消失。
//
// 用 CDP Input.imeSetComposition / Input.insertText 模拟手机中文语音输入法的组合
// 事件时序（compositionstart → 整段组合文本 → 提交 → 延迟 compositionend）。
// 与桌面的关键差异：Android 点按钮不让编辑器失焦，组合在点击发送后仍存活——
// 用 form.requestSubmit() 模拟「点击发送但编辑器不失焦」。
//
// 这两个用例当前断言的是【当前的错误行为】（特征化测试）：跑通即为 bug 复现。
// 修复后需要把断言翻转成正确行为，作为回归测试保留。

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
const services = {
  clientConfigService: { getSnapshot: async () => ({ pluginStoreOrder: null }) },
  subagentsService: { list: async () => ({ agents: [], capability: null }) },
  zcodeAgentService: {
    getSkillReferenceCatalog: async () => ({ skills: [], authority: null }),
    onAgentRuntimeRestarted: () => disposable,
  },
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
  "复现问题3+2：发送 ACK 时组合仍存活 → 文字不清空，排队 clear 吞掉下一段口述",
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
        // 当前错误行为：文字留在输入框。修复后应改为 editor === ""。
        assert.equal(
          afterAck.editor,
          MSG_A,
          "【问题3】发送成功后输入框文字没有消失",
        );
        assert.equal(afterAck.draft, "", "草稿已被 claim 清空，但可见编辑器仍是旧文字");
        // 下一段口述：组合文本被替换，然后 compositionend 提交
        await cdp.send("Input.imeSetComposition", {
          text: MSG_B,
          selectionStart: MSG_B.length,
          selectionEnd: MSG_B.length,
        });
        await waitEditorText(page, MSG_B, "下一段口述上屏");
        await cdp.send("Input.insertText", { text: MSG_B });
        await page.waitForTimeout(300);
        const afterNextDictation = await readEditor(page);
        // 当前错误行为：上一条消息遗留的排队 clear 在 compositionend 后回放，新口述被吞。
        // 修复后应改为 editor === MSG_B。
        assert.equal(
          afterNextDictation.editor,
          "",
          "【问题2】下一段口述提交后文字被上一条消息遗留的排队 clear 整段吞掉",
        );
        assert.equal(afterNextDictation.draft, "", "被吞的口述也同步清掉了草稿");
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
  "复现问题3变体：IME 收尾提交在发送之后到达 → 收尾提交被误判为用户改动，放弃清空",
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
        // 当前错误行为：IME 收尾提交推进内容版本号，收尾守卫误判「用户动过」而放弃清空。
        // 修复后应改为 editor === ""（或按产品语义保留，需在 spec 里定）。
        assert.equal(
          afterAck.editor,
          MSG_A_COMMIT,
          "【问题3变体】IME 收尾提交推进内容版本后，发送收尾放弃清空，文字留在输入框",
        );
        assert.equal(
          afterAck.draft,
          MSG_A_COMMIT,
          "【问题3连带】已发送文字被收尾提交重新写回草稿",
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
