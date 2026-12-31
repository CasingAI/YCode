// ============================================================
// 局域网安装服务测试：路由白名单、配对密钥派生、安装包下载、
// 并发复用与缺失安装包错误（见 docs/specs/sandbox-phone-control.md）
// ============================================================

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { NetworkInterfaceInfo } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  closePhoneInstallServer,
  resolvePhoneIdentityPath,
  startPhoneInstallServer,
} from "../src/sandbox/phone-install-server.js";

function fakeInterfaces(): NodeJS.Dict<NetworkInterfaceInfo[]> {
  const entry: NetworkInterfaceInfo = {
    address: "192.168.1.10",
    netmask: "255.255.255.0",
    family: "IPv4",
    mac: "00:00:00:00:00:00",
    internal: false,
    cidr: "192.168.1.10/24",
  };
  return { eth0: [entry] };
}

test("局域网安装服务：安装页、下载、路由白名单与并发复用", async () => {
  const dir = await mkdtemp(join(tmpdir(), "phone-install-"));
  try {
    const identityPath = join(dir, "identity.json");
    const apkPath = join(dir, "phonekeeper.apk");
    const identityBytes = Buffer.from('{"identity":"test-bytes"}');
    const apkBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
    await writeFile(identityPath, identityBytes);
    await writeFile(apkPath, apkBytes);
    const expectedKey = createHash("sha256").update(identityBytes).digest("hex");

    const [first, second] = await Promise.all([
      startPhoneInstallServer({ identityPath, apkPath, interfaces: fakeInterfaces() }),
      startPhoneInstallServer({ identityPath, apkPath, interfaces: fakeInterfaces() }),
    ]);
    assert.equal(first.url, second.url);
    const parsed = new URL(first.url);
    assert.equal(parsed.protocol, "http:");
    assert.equal(parsed.hostname, "192.168.1.10");
    assert.equal(parsed.pathname, "/phonekeeper/");
    assert.ok(Number(parsed.port) > 0);

    const origin = `http://127.0.0.1:${parsed.port}`;
    const pageResponse = await fetch(`${origin}/phonekeeper/`);
    assert.equal(pageResponse.status, 200);
    assert.match(pageResponse.headers.get("content-type") ?? "", /text\/html/);
    const html = await pageResponse.text();
    assert.match(html, /\/phonekeeper\/download\/phonekeeper\.apk/);
    assert.match(html, new RegExp(`ycode-phonekeeper://pair\\?key=${expectedKey}`));

    const apkResponse = await fetch(`${origin}/phonekeeper/download/phonekeeper.apk`);
    assert.equal(apkResponse.status, 200);
    assert.equal(
      apkResponse.headers.get("content-type"),
      "application/vnd.android.package-archive",
    );
    assert.deepEqual(Buffer.from(await apkResponse.arrayBuffer()), apkBytes);

    for (const path of [
      "/",
      "/phonekeeper",
      "/phonekeeper/download/../x",
      "/phonekeeper/download/phonekeeper.apk/extra",
      "/phonekeeper/other",
    ]) {
      const response = await fetch(`${origin}${path}`);
      assert.equal(response.status, 404, `expected 404 for ${path}`);
    }
    const postResponse = await fetch(`${origin}/phonekeeper/`, { method: "POST" });
    assert.equal(postResponse.status, 404);
  } finally {
    await closePhoneInstallServer();
    await rm(dir, { recursive: true, force: true });
  }
});

test("局域网安装服务：安装包或身份文件缺失时返回明确错误", async () => {
  const dir = await mkdtemp(join(tmpdir(), "phone-install-missing-"));
  try {
    const identityPath = join(dir, "identity.json");
    await writeFile(identityPath, "identity");
    await assert.rejects(
      startPhoneInstallServer({
        identityPath,
        apkPath: join(dir, "missing.apk"),
        interfaces: fakeInterfaces(),
      }),
      /bash apps\/phonekeeper\/build\.sh/,
    );
    await closePhoneInstallServer();
    const apkPath = join(dir, "phonekeeper.apk");
    await writeFile(apkPath, "apk");
    await assert.rejects(
      startPhoneInstallServer({
        identityPath: join(dir, "missing-identity.json"),
        apkPath,
        interfaces: fakeInterfaces(),
      }),
      /无法读取账号身份文件/,
    );
  } finally {
    await closePhoneInstallServer();
    await rm(dir, { recursive: true, force: true });
  }
});

test("局域网安装服务：身份文件路径按平台配置目录解析", () => {
  if (process.platform === "win32") {
    const path = resolvePhoneIdentityPath({
      APPDATA: "C:\\Users\\tester\\AppData\\Roaming",
    });
    assert.equal(path, join("C:\\Users\\tester\\AppData\\Roaming", "mcl", "identity.json"));
  } else {
    const path = resolvePhoneIdentityPath({ HOME: "/home/tester" });
    assert.equal(path, "/home/tester/.config/mcl/identity.json");
  }
});
