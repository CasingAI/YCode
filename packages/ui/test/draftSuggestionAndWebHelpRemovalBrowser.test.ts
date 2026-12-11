// 独立生产态浏览器回归（计划「删除新任务推荐和 Web 远控的旧帮助请求」第 4 节）：
// 以 Web 平台桩（无 openFeedback/openCommunity/canOpenCommunity）挂载真实
// WorkspaceHelpMenuButton、CommandCenterDialog 与 LexicalChatInput，验证窄屏/
// 宽屏、语言切换后旧入口不可见、浏览器不发送帮助配置请求，自动化模板仍可由
// 本地场景服务加载，新任务手动输入可提交。只启动测试自己的 Chromium 与本地
// fixture，不连接、不操作正在运行的 YCode。
import assert from "node:assert/strict";
import test from "node:test";
import { loadChromium, uiRoot } from "./helpers/chromiumFixture.js";

const fixture = `
import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { LexicalChatInput } from "./src/LexicalChatInput.tsx";
import { CommandCenterDialog } from "./src/command-center/CommandCenterDialog.tsx";
import { WorkspaceHelpMenuButton } from "./src/WorkspaceHelpMenuButton.tsx";
import { TooltipProvider } from "./src/components/ui/tooltip.tsx";
import { PlatformProvider } from "./src/hooks/usePlatform.tsx";
import { ServiceProvider } from "./src/hooks/useServices.tsx";
import { ZCodeIntlProvider, useZCodeIntl } from "./src/i18n/IntlProvider.tsx";
import { createQuickPickCommands } from "./src/quickpick/quickPickCommands.ts";
import { TabStoreProvider } from "./src/store/TabStoreProvider.tsx";
import { useZCodeSessionStore } from "./src/store/zcodeSessionStore.ts";
import { useAutomationTemplates } from "./src/settings/useAutomationTemplates.ts";
import { persistV4ComposerDraft } from "./src/v4/composer/composerDraftStore.ts";
import { useDraftConfigControl } from "./src/v4/composer/useDraftConfigControl.ts";

const workspacePath = "/fixture";
const sessionId = "fixture-session";
const disposable = { dispose() {} };
const ordinarySelection = {
  providerId: "fixture",
  modelId: "ordinary",
  options: { reasoningLevel: "high" },
};
const modelView = {
  revision: 1,
  providers: [{
    providerId: "fixture",
    models: [{
      modelId: "ordinary",
      config: { optionSpecs: { reasoningLevel: { values: ["low", "high"] } } },
    }],
  }],
};
const modelSelectionService = {
  getView: async ({ selection } = {}) => ({
    ...modelView,
    effectiveSelection: selection ?? ordinarySelection,
    preferredSelection: ordinarySelection,
  }),
  onDidChange: () => disposable,
};
let scenesListCalls = 0;
const scenes = [
  {
    namespace: "fixture",
    scene: "scheduled-task",
    options: {
      prompts: {
        items: [{
          id: "morning-brief",
          type: "prompt",
          contents: { cn: "生成今日简报", en: "Generate today's brief" },
          labels: { cn: "晨间简报", en: "Morning brief" },
          defaults: { cronExpr: ["cron-morning"] },
        }],
      },
      cronExpr: {
        items: [{
          id: "cron-morning",
          type: "cron",
          contents: { cn: "0 9 * * *", en: "0 9 * * *" },
          labels: { cn: "每天 9 点", en: "Daily 9 AM" },
        }],
      },
    },
  },
  {
    namespace: "fixture",
    scene: "off-peak-task",
    options: {
      prompts: {
        items: [{
          id: "follow-up-check",
          type: "prompt",
          contents: { cn: "检查跟进事项", en: "Check follow-ups" },
          labels: { cn: "跟进检查", en: "Follow-up check" },
        }],
      },
    },
  },
];
const clientScenesService = {
  list: async () => {
    scenesListCalls += 1;
    return { code: 0, msg: "ok", data: scenes };
  },
};
const services = {
  fileService: {
    listWorkspaceFilesLength: async () => 0,
    listWorkspaceFilesRange: async () => "",
  },
  subagentsService: { list: async () => ({ agents: [], capability: null }) },
  zcodeAgentService: {
    getSkillReferenceCatalog: async () => ({ skills: [], authority: null }),
    onAgentRuntimeRestarted: () => disposable,
  },
  modelSelectionService,
};
// Web 远控平台形态：不提供 openFeedback/openCommunity/canOpenCommunity。
const platform = {
  openExternal: () => {},
  executeDesktopCommand: () => {},
};
persistV4ComposerDraft(workspacePath, undefined, sessionId, {
  text: "", mode: "yolo", updatedAt: 1,
});
useZCodeSessionStore.getState().setSlashCommands(workspacePath, []);

function Fixture() {
  const { locale, setLocale } = useZCodeIntl();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [submissions, setSubmissions] = useState([]);
  const [container, setContainer] = useState(null);
  const editor = useRef(null);
  useDraftConfigControl({
    workspacePath, sessionId, modelSelectionService, agentStartupAllowed: false,
  });
  const catalog = useAutomationTemplates(clientScenesService);
  // 与 App.tsx 的 Web 路径一致：平台无帮助能力时不把反馈/社群注册为命令。
  const commands = createQuickPickCommands({
    allowOpenWorkspace: false,
    canOpenCommunity: false,
    isSidebarVisible: true,
    isLoggedIn: false,
    themeTarget: "dark",
    shortcuts: { newTask: "", openWorkspace: "", toggleSidebar: "", toggleTerminal: "" },
    handlers: {
      createTask: () => {},
      openWorkspace: () => {},
      openSettings: () => {},
      openSkillsSettings: () => {},
      openMcpSettings: () => {},
      switchTheme: () => {},
      openProductDocs: () => { platform.openExternal("https://example.invalid/docs"); },
      toggleSidebar: () => {},
      toggleTerminal: () => {},
      togglePreview: () => {},
      openTerminalTab: () => {},
      openBrowserTab: () => {},
      openReviewTab: () => {},
    },
  });
  return <>
    <button type="button" data-testid="open-command-center" onClick={() => setDialogOpen(true)}>
      打开命令中心
    </button>
    <button type="button" data-testid="switch-english" onClick={() => setLocale("en-US")}>
      Switch to English
    </button>
    <output data-testid="locale">{locale}</output>
    <WorkspaceHelpMenuButton />
    <CommandCenterDialog
      open={dialogOpen}
      commands={commands}
      workspaceAbsPath={workspacePath}
      workspaceTabs={[]}
      onOpenChange={setDialogOpen}
      onSelectTask={() => {}}
      onOpenCodeViewer={() => {}}
    />
    <output data-testid="templates">{JSON.stringify({
      loading: catalog.loading,
      scheduled: catalog.scheduled.map((template) => template.title),
      offPeak: catalog.offPeak.map((template) => template.title),
      rejected: catalog.rejectedScheduledTemplateIds,
    })}</output>
    <output data-testid="scenes-calls">{String(scenesListCalls)}</output>
    <div ref={setContainer} />
    <LexicalChatInput
      workspacePath={workspacePath} taskId={sessionId} triggerPanelContainer={container}
      inputTestId="composer" editorApiRef={editor} enableMentionPanel={false}
      onSubmit={(text) => {
        setSubmissions((previous) => [...previous, text.trim()]);
        return true;
      }}
    />
    <output data-testid="submissions">{JSON.stringify(submissions)}</output>
  </>;
}

createRoot(document.getElementById("root")).render(
  <ZCodeIntlProvider initialLocale="zh-CN"><ServiceProvider services={services}>
    <PlatformProvider platform={platform}><TabStoreProvider><TooltipProvider>
      <Fixture />
    </TooltipProvider></TabStoreProvider></PlatformProvider>
  </ServiceProvider></ZCodeIntlProvider>,
);
`;

test(
  "Web 形态窄屏/宽屏：帮助菜单与命令中心无社群/反馈入口，浏览器不请求帮助配置，自动化模板与手动输入可用",
  { timeout: 180_000 },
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
      loader: {
        ".svg": "dataurl",
        ".png": "dataurl",
        ".mp3": "dataurl",
        ".wav": "dataurl",
        ".css": "empty",
      },
    });
    const instance = await browser.chromium.launch({
      executablePath: browser.executablePath,
      headless: true,
    });
    try {
      const viewports = [
        { name: "narrow", width: 390, height: 844 },
        { name: "wide", width: 1280, height: 800 },
      ] as const;
      for (const viewport of viewports) {
        const page = await instance.newPage({ viewport });
        const errors: string[] = [];
        const requests: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        page.on("request", (request) => requests.push(request.url()));
        try {
          const url = `http://127.0.0.1/${viewport.name}`;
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
          await composer.waitFor({ timeout: 10_000 });
          // 自动化模板仍可加载：本地场景服务被调用且产出定时/闲时模板。
          await page
            .getByTestId("templates")
            .filter({ hasText: "晨间简报" })
            .waitFor({ timeout: 10_000 });
          const scenesCalls = Number(await page.getByTestId("scenes-calls").innerText());
          assert.ok(scenesCalls >= 1, `clientScenesService.list 应被调用，实际 ${scenesCalls} 次`);

          // 中文：帮助菜单保留文档/问题上报/产品建议，无社群入口。
          await page.getByTestId("workspace-help-menu-trigger").click();
          const menuZh = page.getByRole("menu");
          await menuZh.getByRole("menuitem", { name: "产品文档" }).waitFor({ timeout: 5_000 });
          assert.equal(await menuZh.getByRole("menuitem", { name: "问题上报" }).count(), 1);
          assert.equal(await menuZh.getByRole("menuitem", { name: "给产品提需求" }).count(), 1);
          assert.equal(await menuZh.getByRole("menuitem", { name: "用户社群" }).count(), 0);
          await page.keyboard.press("Escape");
          await page.getByRole("menu").waitFor({ state: "detached", timeout: 5_000 });

          // 中文：命令中心保留产品文档命令，无反馈/社群命令。
          await page.getByTestId("open-command-center").click();
          const dialogZh = page.getByRole("dialog");
          await dialogZh.getByText("产品文档", { exact: true }).waitFor({ timeout: 5_000 });
          assert.equal(await dialogZh.getByText("用户社群", { exact: true }).count(), 0);
          assert.equal(await dialogZh.getByText("问题上报", { exact: true }).count(), 0);
          await page.keyboard.press("Escape");
          await dialogZh.waitFor({ state: "detached", timeout: 5_000 });

          // 切英文：文案与模板标题随语言变化，旧入口仍不可见。
          await page.getByTestId("switch-english").click();
          await page.getByTestId("locale").filter({ hasText: "en-US" }).waitFor({ timeout: 5_000 });
          await page
            .getByTestId("templates")
            .filter({ hasText: "Morning brief" })
            .waitFor({ timeout: 5_000 });

          await page.getByTestId("workspace-help-menu-trigger").click();
          const menuEn = page.getByRole("menu");
          await menuEn.getByRole("menuitem", { name: "Product docs" }).waitFor({ timeout: 5_000 });
          assert.equal(await menuEn.getByRole("menuitem", { name: "Report an issue" }).count(), 1);
          assert.equal(await menuEn.getByRole("menuitem", { name: "User community" }).count(), 0);
          await page.keyboard.press("Escape");
          await page.getByRole("menu").waitFor({ state: "detached", timeout: 5_000 });

          await page.getByTestId("open-command-center").click();
          const dialogEn = page.getByRole("dialog");
          await dialogEn.getByText("Product docs", { exact: true }).waitFor({ timeout: 5_000 });
          assert.equal(await dialogEn.getByText("Community", { exact: true }).count(), 0);
          assert.equal(await dialogEn.getByText("Feedback", { exact: true }).count(), 0);
          await page.keyboard.press("Escape");
          await dialogEn.waitFor({ state: "detached", timeout: 5_000 });

          // 新任务手动输入可提交。
          const submission = "手动输入提交测试";
          await composer.pressSequentially(submission);
          await composer.press("Enter");
          await page
            .getByTestId("submissions")
            .filter({ hasText: submission })
            .waitFor({ timeout: 5_000 });

          // 全程浏览器不发送帮助配置请求（也不访问配置服务器）。
          const helpConfigRequests = requests.filter(
            (requestUrl) =>
              requestUrl.includes("/api/v1/client/configs") ||
              requestUrl.includes("zcode.z.ai"),
          );
          assert.deepEqual(helpConfigRequests, []);
          assert.deepEqual(errors, []);
        } catch (error) {
          throw new Error(`${viewport.name}: ${errors.join(" | ")}`, { cause: error });
        } finally {
          await page.close();
        }
      }
    } finally {
      await instance.close();
    }
  },
);
