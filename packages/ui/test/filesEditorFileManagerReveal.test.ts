import assert from "node:assert/strict";
import test from "node:test";
import { buildRemoteWorkspaceIdentity, type RemoteTarget } from "@zcode/shared";
import {
  createLargeTextFileBuffer,
  createPreviewBuffer,
  createTextFileBuffer,
} from "../src/files-workbench/filesEditorModel.js";
import {
  filesFileManagerEditorId,
  resolveFilesEditorFileManagerReveal,
} from "../src/files-workbench/filesEditorFileManagerReveal.js";
import type { FilesWorkspaceRef } from "../src/files-workbench/filesEditorTypes.js";
import type { WorkspaceTabState } from "../src/store/tabStore.js";

function remoteWorkspace(remoteTarget: RemoteTarget, remoteSessionId: string) {
  const workspacePath = "/workspace";
  const workspaceIdentity = buildRemoteWorkspaceIdentity(workspacePath, remoteTarget);
  const workspace: FilesWorkspaceRef = {
    workspacePath,
    workspaceIdentity,
    workspaceRemoteSessionId: remoteSessionId,
  };
  const tab: WorkspaceTabState = {
    kind: "workspace",
    id: remoteSessionId,
    label: "workspace",
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    remoteTarget,
  };
  const buffer = createTextFileBuffer({ workspace, path: "/workspace/report.csv", text: "" });
  return { buffer, tab };
}

const windowsWorkspace = { workspacePath: "C:/workspace" };
const windowsPath = "C:/workspace/product images.csv";
const windowsBuffer = createTextFileBuffer({
  workspace: windowsWorkspace,
  path: windowsPath,
  text: "",
});
const windowsTarget = { editorId: "explorer", path: windowsPath, options: { pathKind: "file" } };

test("仅 Windows 和 macOS 桌面提供系统文件定位", () => {
  assert.equal(filesFileManagerEditorId(true, false, true), "explorer");
  assert.equal(filesFileManagerEditorId(true, true, false), "finder");
  assert.equal(filesFileManagerEditorId(true, false, false), undefined);
  assert.equal(filesFileManagerEditorId(false, false, true), undefined);
  assert.equal(filesFileManagerEditorId(false, true, false), undefined);
});

test("本地桌面按标签的完整文件路径定位，文本、大文本和只读预览使用同一入口", () => {
  assert.deepEqual(
    resolveFilesEditorFileManagerReveal("explorer", windowsBuffer, []),
    windowsTarget,
  );
  assert.deepEqual(
    resolveFilesEditorFileManagerReveal(
      "explorer",
      createLargeTextFileBuffer({ workspace: windowsWorkspace, path: windowsPath }),
      [],
    ),
    windowsTarget,
  );
  const macPath = "/workspace/report.pdf";
  const preview = createPreviewBuffer({
    workspace: { workspacePath: "/workspace" },
    path: macPath,
  });
  assert.deepEqual(resolveFilesEditorFileManagerReveal("finder", preview, []), {
    editorId: "finder",
    path: macPath,
    options: { pathKind: "file" },
  });
});

test("WSL 按标签工作区身份和远程会话选择目标，不按相同的路径猜测", () => {
  const ubuntu = remoteWorkspace({ kind: "wsl", distro: "Ubuntu", user: " dev " }, "ubuntu");
  const debian = remoteWorkspace({ kind: "wsl", distro: "Debian" }, "debian");
  const earlierUbuntu = { ...ubuntu.tab, remoteSessionId: "old-ubuntu", remoteTarget: undefined };
  assert.deepEqual(
    resolveFilesEditorFileManagerReveal("explorer", ubuntu.buffer, [
      debian.tab,
      earlierUbuntu,
      ubuntu.tab,
    ]),
    {
      editorId: "explorer",
      path: ubuntu.buffer.path,
      options: {
        pathKind: "file",
        workspaceIdentity: ubuntu.tab.workspaceIdentity,
        remoteTarget: { kind: "wsl", distro: "Ubuntu", user: "dev" },
      },
    },
  );
  assert.equal(
    resolveFilesEditorFileManagerReveal("explorer", ubuntu.buffer, [debian.tab, earlierUbuntu]),
    undefined,
  );
  assert.equal(
    resolveFilesEditorFileManagerReveal("explorer", ubuntu.buffer, [ubuntu.tab, ubuntu.tab]),
    undefined,
  );
  assert.equal(
    resolveFilesEditorFileManagerReveal("finder", ubuntu.buffer, [ubuntu.tab]),
    undefined,
  );
  const localBuffer = createTextFileBuffer({
    workspace: { workspacePath: "/workspace" },
    path: "/workspace/report.csv",
    text: "",
  });
  assert.equal(
    resolveFilesEditorFileManagerReveal("finder", localBuffer, [ubuntu.tab])?.editorId,
    "finder",
  );
});

test("不定位无宿主能力、无路径、相对路径、已知删除或不能交给本机的远程文件", () => {
  assert.equal(resolveFilesEditorFileManagerReveal(undefined, windowsBuffer, []), undefined);
  assert.equal(
    resolveFilesEditorFileManagerReveal(
      "explorer",
      { ...windowsBuffer, path: undefined, untitled: true },
      [],
    ),
    undefined,
  );
  assert.equal(
    resolveFilesEditorFileManagerReveal("explorer", { ...windowsBuffer, path: "report.csv" }, []),
    undefined,
  );
  assert.equal(
    resolveFilesEditorFileManagerReveal(
      "explorer",
      { ...windowsBuffer, externalChange: { kind: "deleted" } },
      [],
    ),
    undefined,
  );
  for (const target of [
    { kind: "ssh", host: "example.test", username: "dev" },
    { kind: "docker", container: "demo" },
    { kind: "wsl" },
  ] satisfies RemoteTarget[]) {
    const { buffer, tab } = remoteWorkspace(target, "remote");
    assert.equal(resolveFilesEditorFileManagerReveal("explorer", buffer, [tab]), undefined);
    assert.equal(resolveFilesEditorFileManagerReveal("explorer", buffer, []), undefined);
  }
});
