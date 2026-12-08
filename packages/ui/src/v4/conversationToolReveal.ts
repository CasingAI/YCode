import { setToolLayoutOpen } from "@/store/toolLayoutOpenStore.js";
import { buildAssistantWorkRenderItems } from "@/v4/conversationAssistantWorkItems.js";
import { buildProcessPersistOpenKey } from "@/v4/conversationProcessOpenKey.js";
import type { ConversationRowRenderContext } from "@/v4/conversationRowContext.js";
import type { ConversationTurnRenderUnit } from "@/v4/conversationTurnRenderUnits.js";

export interface ConversationTimelineRowTarget {
  unitIndex?: number;
  rowId: number;
  turnId?: string;
  revealTool?: boolean;
}

export function revealConversationToolCall(
  unit: ConversationTurnRenderUnit,
  rowId: number,
  context: Pick<ConversationRowRenderContext, "sessionId" | "logEpoch">,
): boolean {
  const row = unit.assistantWorkRows.find((candidate) => candidate.rowId === rowId);
  if (row?.kind !== "toolCall") return false;

  // 过程组可能被手动收起，子卡尚未挂载；必须按真实 flow 边界展开，不能只定位 DOM。
  const flows = unit.workSegments?.map((segment) => segment.flowItems) ?? [unit.flowItems];
  for (const flow of flows) {
    for (const item of flow) {
      if (item.kind !== "assistantHistory" && item.kind !== "assistantWork") continue;
      if (!item.rows.some((candidate) => candidate.rowId === rowId)) continue;
      const process = buildAssistantWorkRenderItems(item.rows).find(
        (candidate) =>
          candidate.kind === "process" &&
          candidate.nodes.some((node) => node.kind === "row" && node.row.rowId === rowId),
      );
      if (process) {
        setToolLayoutOpen(
          buildProcessPersistOpenKey(context.sessionId, context.logEpoch, process.key),
          true,
        );
      }
    }
  }
  setToolLayoutOpen(row.toolCallId, true);
  return true;
}
