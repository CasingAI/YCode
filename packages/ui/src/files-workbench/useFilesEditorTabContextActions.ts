import { useCallback, useMemo } from "react";
import { toast } from "@/components/ui/toast.js";
import { useFileContextActions } from "@/hooks/useFileContextActions.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import type { WorkspaceTabState } from "@/store/tabStore.js";
import {
  resolveFilesEditorFileManagerReveal,
  type FilesFileManagerEditorId,
} from "@/files-workbench/filesEditorFileManagerReveal.js";
import { getWorkspaceFileRelativePath } from "@/workspace-file-tree/model.js";
import { filesWorkspaceKey, isFilesBufferDirty } from "@/files-workbench/filesEditorModel.js";
import type { FilesEditorStore } from "@/files-workbench/filesEditorStore.js";
import type { FilesBuffer } from "@/files-workbench/filesEditorTypes.js";
import type { FilesExplorerWorkspaceOption } from "@/files-workbench/filesExplorerWorkspace.js";

export function useFilesEditorTabContextActions({
  store,
  openBuffers,
  explorerOptions,
  workspaceTabs,
  fileManagerEditorId,
  closeViewsToRight,
  closeSavedViews,
  closeAllViews,
}: {
  store: FilesEditorStore;
  openBuffers: readonly FilesBuffer[];
  explorerOptions: readonly FilesExplorerWorkspaceOption[];
  workspaceTabs: readonly WorkspaceTabState[];
  fileManagerEditorId?: FilesFileManagerEditorId;
  closeViewsToRight: (viewId: string, groupId: string) => void;
  closeSavedViews: () => void;
  closeAllViews: () => void;
}) {
  const { copyAbsolutePath, copyRelativePath } = useFileContextActions();
  const platform = usePlatform();
  const { intl } = useZCodeIntl();
  const getFileManagerTarget = useCallback(
    (buffer: FilesBuffer) =>
      resolveFilesEditorFileManagerReveal(fileManagerEditorId, buffer, workspaceTabs),
    [fileManagerEditorId, workspaceTabs],
  );
  const getFileManagerRevealEditorId = useCallback(
    (buffer: FilesBuffer) => getFileManagerTarget(buffer)?.editorId,
    [getFileManagerTarget],
  );
  const onRevealInFileManager = useCallback(
    async (buffer: FilesBuffer) => {
      const target = getFileManagerTarget(buffer);
      if (!target) return;

      try {
        const result = await platform.openInEditor(target.editorId, target.path, target.options);
        if (result.success) return;
        logger.warn("[FilesEditor] 系统文件定位失败", { error: result.error });
      } catch (error) {
        logger.warn("[FilesEditor] 系统文件定位失败", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      toast(intl.formatMessage({ id: "appHeader.openInFileManagerFailed" }));
    },
    [getFileManagerTarget, intl, platform],
  );
  const explorerWorkspaceKeys = useMemo(
    () => new Set(explorerOptions.map((option) => option.key)),
    [explorerOptions],
  );
  const hasSavedBuffers = openBuffers.some((buffer) => !isFilesBufferDirty(buffer));

  const onCloseToRight = useCallback(
    (viewId: string, groupId: string) => closeViewsToRight(viewId, groupId),
    [closeViewsToRight],
  );
  const onCloseSaved = useCallback(() => closeSavedViews(), [closeSavedViews]);
  const onCloseAll = useCallback(() => closeAllViews(), [closeAllViews]);
  const onCopyPath = useCallback(
    (buffer: FilesBuffer, kind: "absolute" | "relative") => {
      if (!buffer.path) return;
      if (kind === "relative") {
        void copyRelativePath({
          path: buffer.path,
          relativePath: getWorkspaceFileRelativePath(buffer.workspace.workspacePath, buffer.path),
        });
      } else {
        void copyAbsolutePath({ path: buffer.path });
      }
    },
    [copyAbsolutePath, copyRelativePath],
  );
  const canRevealInFileTree = useCallback(
    (buffer: FilesBuffer) =>
      Boolean(buffer.path && explorerWorkspaceKeys.has(filesWorkspaceKey(buffer.workspace))),
    [explorerWorkspaceKeys],
  );
  const onRevealInFileTree = useCallback(
    (buffer: FilesBuffer) => {
      if (!buffer.path) return;
      const workspaceKey = filesWorkspaceKey(buffer.workspace);
      if (!explorerWorkspaceKeys.has(workspaceKey)) return;
      store.getState().setExplorerWorkspaceKey(workspaceKey);
      store.getState().setRevealPath(buffer.path);
    },
    [explorerWorkspaceKeys, store],
  );

  return {
    hasSavedBuffers,
    onCloseToRight,
    onCloseSaved,
    onCloseAll,
    onCopyPath,
    canRevealInFileTree,
    onRevealInFileTree,
    getFileManagerRevealEditorId,
    onRevealInFileManager,
  };
}
