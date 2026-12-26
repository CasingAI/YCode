import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  PHONE_CONNECT_SOURCE_HASH_FILE,
  computePhoneConnectSourceHash,
  isBundledPhoneConnectFresh,
} from "../packages/desktop/scripts/phone-connect-release-plan.mjs";

function createWorkspace() {
  const root = mkdtempSync(join(tmpdir(), "zcode-phone-connect-source-"));
  mkdirSync(join(root, "crates", "mc-mirror", "src"), { recursive: true });
  mkdirSync(join(root, "crates", "target", "release"), { recursive: true });
  writeFileSync(join(root, "crates", "Cargo.toml"), "[workspace]\n", "utf8");
  writeFileSync(join(root, "crates", "mc-mirror", "src", "lib.rs"), "pub fn v() {}\n", "utf8");
  writeFileSync(join(root, "crates", "target", "release", "ignored.rs"), "ignored\n", "utf8");
  return root;
}

function createBundledArtifact(root, platformKey, sourceHash) {
  const bundledDir = join(root, "bundled", platformKey, "phone-connect");
  mkdirSync(bundledDir, { recursive: true });
  writeFileSync(
    join(bundledDir, platformKey.startsWith("win32") ? "mcl.exe" : "mcl"),
    "bin",
    "utf8",
  );
  if (sourceHash !== undefined) {
    writeFileSync(join(bundledDir, PHONE_CONNECT_SOURCE_HASH_FILE), `${sourceHash}\n`, "utf8");
  }
  return bundledDir;
}

test("源码指纹随 crates/ 源码变化，忽略 target/ 缓存", () => {
  const root = createWorkspace();
  try {
    const initial = computePhoneConnectSourceHash({ workspaceRoot: root });
    writeFileSync(join(root, "crates", "target", "release", "new.log"), "cache\n", "utf8");
    assert.equal(computePhoneConnectSourceHash({ workspaceRoot: root }), initial);

    writeFileSync(join(root, "crates", "mc-mirror", "src", "lib.rs"), "pub fn v() { 1 }\n", "utf8");
    assert.notEqual(computePhoneConnectSourceHash({ workspaceRoot: root }), initial);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("内置产物新鲜度要求二进制存在且 SOURCE_HASH 与当前源码一致", () => {
  const root = createWorkspace();
  try {
    const sourceHash = computePhoneConnectSourceHash({ workspaceRoot: root });
    const platformKey = "win32-x64";

    assert.equal(
      isBundledPhoneConnectFresh(platformKey, {
        workspaceRoot: root,
        bundledDir: join(root, "missing"),
      }),
      false,
    );
    const staleWithoutHash = createBundledArtifact(root, platformKey);
    assert.equal(
      isBundledPhoneConnectFresh(platformKey, {
        workspaceRoot: root,
        bundledDir: staleWithoutHash,
      }),
      false,
    );
    const wrongHash = createBundledArtifact(root, "win32-x64", "0".repeat(64));
    assert.equal(
      isBundledPhoneConnectFresh(platformKey, {
        workspaceRoot: root,
        bundledDir: wrongHash,
      }),
      false,
    );
    const fresh = createBundledArtifact(root, "win32-x64", sourceHash);
    assert.equal(
      isBundledPhoneConnectFresh(platformKey, {
        workspaceRoot: root,
        bundledDir: fresh,
      }),
      true,
    );

    writeFileSync(join(root, "crates", "mc-mirror", "src", "lib.rs"), "pub fn v() { 2 }\n", "utf8");
    assert.equal(
      isBundledPhoneConnectFresh(platformKey, {
        workspaceRoot: root,
        bundledDir: fresh,
      }),
      false,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
