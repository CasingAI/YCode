import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ZCodeIntlProvider } from "../src/i18n/IntlProvider.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { McpToolCallBlock } from "../src/ToolCallBlocks/renderers/mcp.js";
import { NodeReplToolCallBlock } from "../src/ToolCallBlocks/renderers/node-repl.js";
import type { ToolCallBlockRenderContext } from "../src/ToolCallBlocks/shared.js";
import type { TaskChatToolCallTreeNode } from "../src/lib/toolCallTree.js";

function renderRenderer(
  Renderer: (context: ToolCallBlockRenderContext) => React.ReactElement,
  kind: "node_repl" | "mcp_tool",
  output: unknown,
  forceOpen: boolean,
): string {
  const toolCallNode: TaskChatToolCallTreeNode = {
    childToolCalls: [],
    toolCall: {
      toolId: `${kind}-json-tool`,
      toolName: kind,
      kind,
      title: "result",
      input: {},
      output,
      status: "completed",
      raw: {
        display: {
          kind: "mcp_tool",
          serverName: "test-server",
          toolName: "test-tool",
        },
      },
    },
  } as unknown as TaskChatToolCallTreeNode;
  const context = {
    toolCallNode,
    workspacePath: "/workspace",
    theme: "light",
    displayModel: {
      inlinePreview: { type: "none" },
      planResult: null,
      viewerSource: null,
      viewerLabelId: "codeViewer.viewCode",
      showSummaryFileLink: false,
      showInput: false,
      showOutput: false,
      showKind: true,
    },
    viewerSource: null,
    rawFileSummaries: [],
    isRunning: false,
    statusLabel: "已完成",
    childToolList: null,
    canToggle: true,
    forceOpen,
  } as unknown as ToolCallBlockRenderContext;

  return renderToStaticMarkup(
    createElement(
      ZCodeIntlProvider,
      { initialLocale: "zh-CN" },
      createElement(TooltipProvider, null, createElement(Renderer, context)),
    ),
  );
}

test("node_repl 展开态 JSON 结果按 JSON 展示，折叠态不包含结果", () => {
  const expanded = renderRenderer(NodeReplToolCallBlock, "node_repl", '{"a":1,"b":"项"}', true);
  assert.ok(expanded.includes("node-repl-expanded-content"));
  assert.match(expanded, /data-language="json"/);

  const collapsed = renderRenderer(NodeReplToolCallBlock, "node_repl", '{"a":1,"b":"项"}', false);
  assert.equal(collapsed.includes("node-repl-expanded-content"), false);
  assert.equal(collapsed.includes("data-language="), false);
});

test("MCP 展开态 JSON 结果按 JSON 展示，折叠态不包含结果", () => {
  const expanded = renderRenderer(McpToolCallBlock, "mcp_tool", '{"a":1,"b":"项"}', true);
  assert.ok(expanded.includes("mcp-expanded-content"));
  assert.match(expanded, /data-language="json"/);

  const collapsed = renderRenderer(McpToolCallBlock, "mcp_tool", '{"a":1,"b":"项"}', false);
  assert.equal(collapsed.includes("mcp-expanded-content"), false);
  assert.equal(collapsed.includes("data-language="), false);
});

test("node_repl 短 JSON 不被当成紧凑结果直接铺开", () => {
  const expanded = renderRenderer(NodeReplToolCallBlock, "node_repl", '{"a":1}', true);
  assert.match(expanded, /data-testid="node-repl-result-surface"/);
  assert.match(expanded, /data-language="json"/);
  assert.equal(expanded.includes('>{"a":1}<'), false);
});
