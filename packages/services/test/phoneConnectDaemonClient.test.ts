import assert from "node:assert/strict";
import test from "node:test";
import { decodeDevicesReply } from "../src/phone-connect/daemonClient.js";
import type { ControlReply } from "../src/phone-connect/daemonClient.js";

// `devices` 回复解析：daemon 侧逐条输出 mDNS 发现快照，坏条目只丢自己不丢整表。

test("decodeDevicesReply：解析完整条目，保留 did/name/ip/port", () => {
  const reply: ControlReply = {
    ok: true,
    devices: [{ did: "ab12cd34", name: "Xiaomi 15", ip: "192.168.1.23", port: 49253 }],
  };
  assert.deepEqual(decodeDevicesReply(reply), [
    { did: "ab12cd34", name: "Xiaomi 15", ip: "192.168.1.23", port: 49253 },
  ]);
});

test("decodeDevicesReply：坏条目逐条丢弃，好条目保留", () => {
  const reply: ControlReply = {
    ok: true,
    devices: [
      { did: "ab12cd34", name: "Xiaomi 15", ip: "192.168.1.23", port: 49253 },
      null,
      "garbage",
      { did: 123, name: "Xiaomi 15", ip: "192.168.1.23", port: 49253 },
      { did: "ef56gh78", name: "Redmi K80", ip: "192.168.1.24" },
      { did: "ij90kl12", name: "Xiaomi 14", ip: "192.168.1.25", port: "7000" },
    ],
  };
  assert.deepEqual(decodeDevicesReply(reply), [
    { did: "ab12cd34", name: "Xiaomi 15", ip: "192.168.1.23", port: 49253 },
  ]);
});

test("decodeDevicesReply：保留设备哈希，invalid 哈希忽略", () => {
  const reply: ControlReply = {
    ok: true,
    devices: [
      {
        did: "ab12cd34",
        name: "Xiaomi 15",
        ip: "192.168.1.23",
        port: 49253,
        hash: "0123456789abcdef",
      },
      {
        did: "ef56gh78",
        name: "Redmi K80",
        ip: "192.168.1.24",
        port: 49254,
        hash: "not-a-hash",
      },
    ],
  };
  const devices = decodeDevicesReply(reply);
  assert.equal(devices[0].hash, "0123456789abcdef");
  assert.equal(devices[1].hash, undefined);
});

test("decodeDevicesReply：devices 缺失或非数组时返回空列表", () => {
  assert.deepEqual(decodeDevicesReply({ ok: true }), []);
  assert.deepEqual(decodeDevicesReply({ ok: true, devices: "nope" }), []);
});
