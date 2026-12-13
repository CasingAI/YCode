import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ResourceUsageProcess } from "@zcode/shared";
import { ZCodeIntlProvider } from "../src/i18n/IntlProvider.js";
import {
  ResourceManagerSessionsTab,
  type SessionStopHandlers,
} from "../src/resource-manager/ResourceManagerSessionsTab.js";
import { groupSessionUsage } from "../src/resource-manager/resourceManagerSessionView.js";

// 资源管理器会话页（specs/resource-manager-ui.md）：
// 终止入口只出现在快照标记为已核验受管执行的树成员上；批量按钮按点击时刻该组目标提交；
// 没有可终止目标的会话照样显示，只是没有按钮。

function processRow(overrides: Partial<ResourceUsageProcess>): ResourceUsageProcess {
  return {
    pid: 1,
    name: "node",
    category: "base",
    groupKey: "cli",
    groupLabel: "cli",
    cpuPercent: 0,
    memoryBytes: 0,
    sampled: true,
    ...overrides,
  };
}

function noopStop(overrides: Partial<SessionStopHandlers> = {}): SessionStopHandlers {
  return {
    canStop: true,
    pendingTargetKeys: new Set<string>(),
    onStopTargets: () => {},
    stopNotice: null,
    ...overrides,
  };
}

function render(processes: ResourceUsageProcess[], stop: SessionStopHandlers = noopStop()): string {
  return renderToStaticMarkup(
    createElement(
      ZCodeIntlProvider,
      { initialLocale: "zh-CN" },
      createElement(ResourceManagerSessionsTab, {
        sessions: groupSessionUsage(processes),
        snapshotReady: true,
        error: null,
        stop,
      }),
    ),
  );
}

test("会话页列出带会话归属的会话，标题与进程数可见", () => {
  const markup = render([
    processRow({ pid: 10, sessionId: "s1", sessionTitle: "修复弹窗" }),
    processRow({ pid: 11, sessionId: "s2", sessionTitle: "构建产物" }),
  ]);

  assert.match(markup, /修复弹窗/);
  assert.match(markup, /构建产物/);
  assert.equal(markup.match(/data-testid="resource-manager-session-group"/g)?.length, 2);
});

test("没有会话归属的进程不进会话页", () => {
  const markup = render([processRow({ pid: 10 })]);

  assert.match(markup, /data-testid="resource-manager-no-sessions"/);
});

test("可终止目标在单行与会话级都出现终止入口", () => {
  const markup = render([
    processRow({
      pid: 10,
      sessionId: "s1",
      sessionTitle: "修复弹窗",
      managedExecution: { workId: "w1", target: "i1" },
    }),
  ]);

  assert.match(markup, /data-testid="resource-manager-stop-managed-execution"/);
  assert.match(markup, /data-testid="resource-manager-stop-session-executions"/);
});

test("没有可终止目标的会话不显示任何终止按钮", () => {
  const markup = render([processRow({ pid: 10, sessionId: "s1", sessionTitle: "只读会话" })]);

  assert.equal(markup.includes("resource-manager-stop-managed-execution"), false);
  assert.equal(markup.includes("resource-manager-stop-session-executions"), false);
});

test("在途目标禁用对应按钮：单项与批量都按目标键判断", () => {
  const markup = render(
    [
      processRow({
        pid: 10,
        sessionId: "s1",
        managedExecution: { workId: "w1", target: "i1" },
      }),
    ],
    noopStop({ pendingTargetKeys: new Set(["s1\u0000w1"]) }),
  );

  // 只有一个目标，单项与批量同时处于在途：两个按钮都要禁用。
  const buttons = markup.match(
    /<button[^>]*data-testid="resource-manager-stop-(?:managed-execution|session-executions)"[^>]*>/g,
  );
  assert.ok(buttons && buttons.length === 2);
  for (const button of buttons) {
    assert.match(button, /disabled/);
  }
});

test("批量入口每个会话只有一个，且组内目标即点击时刻快照里的全部目标", () => {
  const processes = [
    processRow({
      pid: 10,
      sessionId: "s1",
      managedExecution: { workId: "w1", target: "i1" },
    }),
    processRow({
      pid: 11,
      sessionId: "s1",
      managedExecution: { workId: "w2", target: "i2" },
    }),
    processRow({ pid: 12, sessionId: "s1" }),
  ];
  const markup = render(processes);

  assert.equal(
    markup.match(/data-testid="resource-manager-stop-session-executions"/g)?.length,
    1,
    "批量按钮挂在会话级，不随行重复",
  );
  assert.equal(
    markup.match(/data-testid="resource-manager-stop-managed-execution"/g)?.length,
    2,
    "只有带目标的根行有单项入口",
  );
  assert.deepEqual(groupSessionUsage(processes)[0]?.targets, [
    { workId: "w1", target: "i1" },
    { workId: "w2", target: "i2" },
  ]);
});

test("操作反馈按 tone 渲染并带状态角色", () => {
  const markup = render(
    [processRow({ pid: 10, sessionId: "s1" })],
    noopStop({ stopNotice: { tone: "warn", text: "目标已退出或已不可终止" } }),
  );

  assert.match(markup, /data-testid="resource-manager-stop-notice"/);
  assert.match(markup, /目标已退出或已不可终止/);
  assert.match(markup, /role="status"/);
});

test("桌面已归档会话按任务树计数，只读行解释限制", () => {
  const tree = {
    sessionId: "s",
    sessionArchived: true,
    managedExecution: { workId: "w", target: "t" },
  };
  const markup = render(
    [processRow(tree), processRow({ ...tree, pid: 2 }), processRow({ pid: 3, sessionId: "s" })],
    noopStop({ canStop: true }),
  );
  assert.match(markup, /停止 1 个任务树/);
  assert.equal(markup.match(/停止任务树/g)?.length, 2);
  assert.match(markup, /无法确认可安全停止的任务树/);
});

test("只读客户端即使收到目标也不展示操作", () => {
  const markup = render(
    [processRow({ sessionId: "s", managedExecution: { workId: "w", target: "t" } })],
    noopStop({ canStop: false }),
  );
  assert.doesNotMatch(markup, /resource-manager-stop-|不可停止/);
});
