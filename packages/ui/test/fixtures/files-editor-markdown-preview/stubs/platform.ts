import type { OpenInEditorOptions } from "@zcode/shared";

export function useOptionalPlatform() {
  return undefined;
}

export const fileManagerCalls: Array<{
  editorId: string;
  path: string;
  options?: OpenInEditorOptions;
}> = [];
const platform = {
  async openInEditor(editorId: string, path: string, options?: OpenInEditorOptions) {
    fileManagerCalls.push({ editorId, path, options });
    if (path.endsWith("/README.md")) throw new Error("platform unavailable");
    if (path.endsWith("/notes.txt")) return { success: false, error: "missing file" };
    return { success: true };
  },
};

export function usePlatform() {
  return platform;
}
