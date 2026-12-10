import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CLI_VERSION_SIDECAR_FILE_NAME, parseCliVersionSidecar } from "@zcode/shared";

export function readCliVersionSidecarAt(directory: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(directory, CLI_VERSION_SIDECAR_FILE_NAME), "utf8"),
    );
    return parseCliVersionSidecar(parsed);
  } catch {
    return undefined;
  }
}

export function readCliVersionSidecarForBundle(bundlePath: string): string | undefined {
  return readCliVersionSidecarAt(dirname(bundlePath));
}

/** 暂存 meta 的诊断字段（docs/specs/long-conversation-performance.md 产物来源记录）。 */
export interface AgentBundleStagedMeta {
  buildCommitId?: unknown;
  dirty?: unknown;
  entrySha256?: unknown;
  stagedAt?: unknown;
}

/**
 * 读取暂存 meta 的 provenance 字段（纯诊断）：旧产物无此字段或文件缺失时统一返回
 * "unknown"，不抛错、不影响 CLI 解析与绑定判定。
 */
export function readAgentBundleStagedMetaForBundle(bundlePath: string): {
  buildCommitId: string;
  dirty: string;
  entrySha256: string;
  stagedAt: string;
} {
  const pick = (value: unknown): string =>
    typeof value === "string" && value.length > 0 ? value : "unknown";
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(dirname(bundlePath), ".node-bundle-meta.json"), "utf8"),
    );
    const meta = (parsed && typeof parsed === "object" ? parsed : {}) as AgentBundleStagedMeta;
    return {
      buildCommitId: pick(meta.buildCommitId),
      dirty: pick(meta.dirty),
      entrySha256: pick(meta.entrySha256),
      stagedAt: pick(meta.stagedAt),
    };
  } catch {
    return {
      buildCommitId: "unknown",
      dirty: "unknown",
      entrySha256: "unknown",
      stagedAt: "unknown",
    };
  }
}
