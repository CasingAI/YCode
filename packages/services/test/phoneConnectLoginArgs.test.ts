import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MCL_LOGIN_ARGS } from "../src/phone-connect/mclProcess.js";

// `mcl login` 的 spawn 参数是账号切换正确性的硬前置：换账号扫码时 mcl 会覆盖
// 账号材料，但检测到证书包已存在就跳过重办——不带 --force 的重扫留下旧账号
// 设备证书，UI 误报「已登录」而 mirror 握手必失败（spec「小米账号管理」）。
// spawnLoginProcess 以此常量为唯一参数来源，这里钉住它防回归。

describe("mcl login 参数", () => {
  it("spawn login 子命令并强制重办证书（--force），不带 --open", () => {
    assert.equal(MCL_LOGIN_ARGS[0], "login");
    assert.ok(MCL_LOGIN_ARGS.includes("--force"), "换账号/重扫必须强制重办设备证书");
    assert.ok(!MCL_LOGIN_ARGS.includes("--open"), "--open 在 Windows 上静默失败，禁止携带");
  });
});
