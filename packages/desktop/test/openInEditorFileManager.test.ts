import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openInEditor } from "../src/main/openInEditor.js";
import { shell } from "./helpers/electronStub.mjs";

const editorId = process.platform === "win32" ? "explorer" : "finder";

test(
  "系统文件管理器选中文件，不把已消失或换成目录的文件当成打开请求",
  {
    skip: process.platform !== "win32" && process.platform !== "darwin",
  },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "zcode-show-file-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = join(directory, "product images.csv");
    await writeFile(file, "example");
    const reveal = t.mock.method(shell, "showItemInFolder", () => {});
    const openPath = t.mock.method(shell, "openPath", async () => "");

    assert.deepEqual(await openInEditor(editorId, file, { pathKind: "file" }), { success: true });
    assert.deepEqual(
      reveal.mock.calls.map((call) => call.arguments),
      [[file]],
    );

    assert.equal(
      (await openInEditor(editorId, join(directory, "missing.csv"), { pathKind: "file" })).success,
      false,
    );
    assert.equal((await openInEditor(editorId, directory, { pathKind: "file" })).success, false);
    assert.equal(reveal.mock.callCount(), 1);
    assert.equal(openPath.mock.callCount(), 0);

    assert.deepEqual(await openInEditor(editorId, directory, { pathKind: "directory" }), {
      success: true,
    });
    assert.deepEqual(
      openPath.mock.calls.map((call) => call.arguments),
      [[directory]],
    );
  },
);
