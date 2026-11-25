import assert from "node:assert/strict";
import test from "node:test";
import { loadChromium, uiRoot } from "./helpers/chromiumFixture.js";

const ordinary = {
  providerId: "fixture",
  modelId: "ordinary",
  options: { reasoningLevel: "high" },
};
const compact = {
  providerId: "fixture",
  modelId: "compact",
  options: { reasoningLevel: "low" },
};
const group = { groupId: "model-group:ordinary", groupNameSnapshot: "普通组" };

const fixture = `
import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { LexicalChatInput } from "./src/LexicalChatInput.tsx";
import { PlatformProvider } from "./src/hooks/usePlatform.tsx";
import { ServiceProvider } from "./src/hooks/useServices.tsx";
import { ZCodeIntlProvider } from "./src/i18n/IntlProvider.tsx";
import { TabStoreProvider } from "./src/store/TabStoreProvider.tsx";
import { useZCodeSessionStore } from "./src/store/zcodeSessionStore.ts";
import { resolveCommandMentionPaint } from "./src/v4/composer/commandBindingPaint.ts";
import { createComposerSubmissionConfig } from "./src/v4/composer/composerSubmissionConfig.ts";
import { persistV4ComposerDraft } from "./src/v4/composer/composerDraftStore.ts";
import { useDraftConfigControl } from "./src/v4/composer/useDraftConfigControl.ts";
import { parseV4VisibleSlashCommand } from "./src/v4/slashCommands.ts";

const workspacePath = "/fixture";
const sessionId = "fixture-session";
const ordinary = ${JSON.stringify(ordinary)};
const compact = ${JSON.stringify(compact)};
const group = ${JSON.stringify(group)};
const commandCatalog = [{ name: "compact", description: "Compress", modelSelectionOverride: compact }];
const view = {
  revision: 1,
  providers: [{
    providerId: "fixture",
    models: [ordinary, compact].map(({ modelId }) => ({
      modelId,
      config: { optionSpecs: { reasoningLevel: { values: ["low", "high"] } } },
    })),
  }],
};
const disposable = { dispose() {} };
const modelSelectionService = {
  getView: async ({ selection }) => ({ ...view, effectiveSelection: selection }),
  onDidChange: () => disposable,
};
const services = {
  subagentsService: { list: async () => ({ agents: [], capability: null }) },
  zcodeAgentService: {
    getSkillReferenceCatalog: async () => ({ skills: [], authority: null }),
    onAgentRuntimeRestarted: () => disposable,
  },
};
const platform = {};
const scenarios = {
  model: { modelSelection: ordinary },
  group: { modelGroupIntent: group },
  empty: {},
};
const initial = scenarios[location.pathname.slice(1)];
persistV4ComposerDraft(workspacePath, undefined, sessionId, {
  ...initial, text: "", mode: "yolo", updatedAt: 1,
});
useZCodeSessionStore.getState().setSlashCommands(workspacePath, commandCatalog);

function Fixture() {
  const [container, setContainer] = useState(null);
  const [submissions, setSubmissions] = useState([]);
  const [ackPending, setAckPending] = useState(false);
  const editor = useRef(null);
  const control = useDraftConfigControl({
    workspacePath, sessionId, modelSelectionService, agentStartupAllowed: false,
  });
  const modelSelectionView = control.modelSelectionRead.state.view ?? null;
  const config = control.draftConfig;
  return <>
    <div ref={setContainer} />
    <LexicalChatInput
      workspacePath={workspacePath} taskId={sessionId} triggerPanelContainer={container}
      inputTestId="composer" editorApiRef={editor} enableMentionPanel={false}
      onCommandMentionChange={(commandName) => {
        const decision = resolveCommandMentionPaint({
          commandName, slashCommands: commandCatalog,
          draft: control.composerDraftRef.current, modelSelectionView,
        });
        if (decision.kind === "paint" || decision.kind === "restore") {
          control.setCommandBindingPaint(
            decision.kind === "paint" ? decision.paint : undefined,
            decision.selection, decision.mode, decision.groupIntent,
          );
        }
      }}
      onSubmit={(text) => {
        const command = parseV4VisibleSlashCommand(text);
        const submission = createComposerSubmissionConfig(control.draftConfigRef.current, modelSelectionView);
        setSubmissions((previous) => [...previous, { text: text.trim(), submission }]);
        if (command?.kind === "compact") {
          setAckPending(true);
          return false;
        }
        return true;
      }}
    />
    <output data-testid="model">{JSON.stringify(config.modelGroupIntent ?? config.modelSelection ?? null)}</output>
    <output data-testid="submissions">{JSON.stringify(submissions)}</output>
    <button disabled={!ackPending} onClick={() => {
      control.clearCommandBinding();
      editor.current.clear();
      setAckPending(false);
    }}>接纳压缩命令</button>
  </>;
}

createRoot(document.getElementById("root")).render(
  <ZCodeIntlProvider initialLocale="zh-CN"><ServiceProvider services={services}>
    <PlatformProvider platform={platform}><TabStoreProvider><Fixture /></TabStoreProvider></PlatformProvider>
  </ServiceProvider></ZCodeIntlProvider>,
);
`;

test(
  "回车提交 /compact 后在接纳回执恢复输入框模型，不污染下一次提交",
  { timeout: 120_000 },
  async (t) => {
    const browser = await loadChromium();
    if (!browser) {
      t.skip("未找到独立 Chromium，可设置 ZCODE_TEST_CHROMIUM_PATH 后重跑");
      return;
    }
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
      loader: { ".svg": "dataurl", ".png": "dataurl", ".mp3": "dataurl", ".wav": "dataurl" },
    });
    const instance = await browser.chromium.launch({
      executablePath: browser.executablePath,
      headless: true,
    });
    try {
      for (const [scenario, original, next] of [
        ["model", ordinary, { mode: "yolo", modelSelection: ordinary }],
        ["group", group, { mode: "yolo", modelGroupIntent: group }],
        ["empty", null, null],
      ] as const) {
        const page = await instance.newPage();
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        try {
          const url = `http://127.0.0.1/${scenario}`;
          await page.route(url, (route) =>
            route.fulfill({
              contentType: "text/html",
              body: '<!doctype html><html><body><div id="root"></div></body></html>',
            }),
          );
          await page.goto(url);
          await page.addScriptTag({
            content: `globalThis.__name = value => value;\n${result.outputFiles[0].text}`,
          });
          const composer = page.getByTestId("composer");
          const model = page.getByTestId("model");
          const submissions = page.getByTestId("submissions");
          const accept = page.getByRole("button", { name: "接纳压缩命令" });
          await composer.waitFor({ timeout: 5_000 });
          assert.equal(await model.innerText(), JSON.stringify(original));
          await composer.pressSequentially("/compact");
          await page.getByRole("option", { name: /\/compact/ }).waitFor();
          await composer.press("Enter");
          await model.getByText(JSON.stringify(compact), { exact: true }).waitFor();
          assert.equal(await submissions.innerText(), "[]");
          await composer.press("Enter");
          await page.locator("button:enabled", { hasText: "接纳压缩命令" }).waitFor();
          const sent = { text: "/compact", submission: { mode: "yolo", modelSelection: compact } };
          assert.deepEqual(JSON.parse(await submissions.innerText()), [sent]);
          assert.equal(await model.innerText(), JSON.stringify(compact));
          await accept.click();
          assert.equal(await model.innerText(), JSON.stringify(original));
          if (next) {
            await composer.pressSequentially("next message");
            await composer.press("Enter");
            assert.deepEqual(JSON.parse(await submissions.innerText()), [
              sent,
              { text: "next message", submission: next },
            ]);
          }
          assert.deepEqual(errors, []);
        } catch (error) {
          throw new Error(`${scenario}: ${errors.join(" | ")}`, { cause: error });
        } finally {
          await page.close();
        }
      }
    } finally {
      await instance.close();
    }
  },
);
