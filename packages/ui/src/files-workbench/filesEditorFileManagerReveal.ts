import type { OpenInEditorOptions } from "@zcode/shared";
import { resolveWorkspaceOpenInEditorTarget } from "@/hooks/useWorkspaceOpenInEditorTarget.js";
import { isAbsoluteFilePath } from "@/lib/path.js";
import type { FilesBuffer } from "@/files-workbench/filesEditorTypes.js";
import type { WorkspaceTabState } from "@/store/tabStore.js";

export type FilesFileManagerEditorId = "explorer" | "finder";

export function filesFileManagerEditorId(
  isDesktop: boolean,
  isMacDesktop: boolean,
  isWindowsDesktop: boolean,
): FilesFileManagerEditorId | undefined {
  if (!isDesktop) return undefined;
  if (isWindowsDesktop) return "explorer";
  if (isMacDesktop) return "finder";
  return undefined;
}

interface FilesFileManagerRevealTarget {
  editorId: FilesFileManagerEditorId;
  path: string;
  options: OpenInEditorOptions;
}

export function resolveFilesEditorFileManagerReveal(
  editorId: FilesFileManagerEditorId | undefined,
  buffer: FilesBuffer,
  workspaceTabs: readonly WorkspaceTabState[],
): FilesFileManagerRevealTarget | undefined {
  const { path, workspace } = buffer;
  if (!editorId || !path || !isAbsoluteFilePath(path)) return undefined;
  if (buffer.kind !== "preview" && buffer.externalChange?.kind === "deleted") return undefined;

  const workspaceIdentity = workspace.workspaceIdentity?.trim();
  const remoteSessionId = workspace.workspaceRemoteSessionId?.trim();
  if (!workspaceIdentity && !remoteSessionId) {
    return { editorId, path, options: { pathKind: "file" } };
  }

  if (editorId !== "explorer" || !workspaceIdentity || !remoteSessionId) return undefined;
  const { remoteTarget } = resolveWorkspaceOpenInEditorTarget(workspaceTabs, workspace);
  // 默认发行版可能已变化；只定位标签所属会话明确记录的发行版。
  if (remoteTarget?.kind !== "wsl" || !remoteTarget.distro?.trim()) return undefined;
  return { editorId, path, options: { pathKind: "file", workspaceIdentity, remoteTarget } };
}
