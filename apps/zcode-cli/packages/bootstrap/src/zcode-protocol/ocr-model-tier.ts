import { zcodeWorkspaceUpdateOcrModelTierParamsSchema } from "@zcode/shared";
import { parseParams, type ZCodeProtocolAgentServerContext } from "./server-types.js";

/**
 * 离线 OCR 模型档位（docs/specs/sandbox-tiny-image.md）。
 * 判定权在 Host：Host 读取 AppSettings.ocrModelTier 并通过协议显式同步，CLI 只保存结论。
 * 已开始的识别按发起时档位完成；后续新发起的识别读取最新档位。
 */
export async function updateOcrModelTier(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
) {
  const params = parseParams(zcodeWorkspaceUpdateOcrModelTierParamsSchema, rawParams);
  context.appRuntimePreferences.ocrModelTier = params.tier;
  return {
    workspace: params.workspace,
    tier: params.tier,
  };
}
