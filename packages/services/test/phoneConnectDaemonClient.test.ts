import assert from "node:assert/strict";
import test from "node:test";
import {
  decodeDevicesReply,
  encodeInputCommand,
  PHONE_CONNECT_INPUT_MAX_DURATION_MS,
} from "../src/phone-connect/daemonClient.js";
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

test("decodeDevicesReply：解析在线与发现标记，非布尔值忽略", () => {
  const reply: ControlReply = {
    ok: true,
    devices: [
      {
        did: "ab12cd34",
        name: "Xiaomi 15",
        ip: "192.168.1.23",
        port: 49253,
        online: false,
        discovered: false,
      },
      {
        did: "cd34ef56",
        name: "Xiaomi 14",
        ip: "192.168.1.24",
        port: 49254,
        online: true,
        discovered: false,
      },
      {
        did: "ef56gh78",
        name: "Redmi K80",
        ip: "192.168.1.25",
        port: 49255,
        online: "yes",
        discovered: 1,
      },
    ],
  };
  assert.deepEqual(decodeDevicesReply(reply), [
    {
      did: "ab12cd34",
      name: "Xiaomi 15",
      ip: "192.168.1.23",
      port: 49253,
      online: false,
      discovered: false,
    },
    {
      did: "cd34ef56",
      name: "Xiaomi 14",
      ip: "192.168.1.24",
      port: 49254,
      online: true,
      discovered: false,
    },
    { did: "ef56gh78", name: "Redmi K80", ip: "192.168.1.25", port: 49255 },
  ]);
});

test("decodeDevicesReply：devices 缺失或非数组时返回空列表", () => {
  assert.deepEqual(decodeDevicesReply({ ok: true }), []);
  assert.deepEqual(decodeDevicesReply({ ok: true, devices: "nope" }), []);
});

test("encodeInputCommand：ms 只在 0..=2000 整数范围内编码，缺省省略", () => {
  assert.equal(PHONE_CONNECT_INPUT_MAX_DURATION_MS, 2_000);
  assert.deepEqual(
    JSON.parse(encodeInputCommand({ kind: "swipe", x1: 0, y1: 0, x2: 100, y2: 200 }, "client")),
    { command: "input", kind: "swipe", client: "client", x1: 0, y1: 0, x2: 100, y2: 200 },
  );
  assert.deepEqual(JSON.parse(encodeInputCommand({ kind: "long-press", x: 1, y: 2, ms: 0 })), {
    command: "input",
    kind: "long-press",
    x: 1,
    y: 2,
    ms: 0,
  });
  assert.deepEqual(JSON.parse(encodeInputCommand({ kind: "long-press", x: 1, y: 2, ms: 2_000 })), {
    command: "input",
    kind: "long-press",
    x: 1,
    y: 2,
    ms: 2_000,
  });
  for (const invalid of [2_001, -1, 1.5, Number.NaN]) {
    assert.throws(
      () => encodeInputCommand({ kind: "long-press", x: 1, y: 2, ms: invalid }),
      /0\.\.=2000/,
    );
    assert.throws(
      () => encodeInputCommand({ kind: "swipe", x1: 0, y1: 0, x2: 1, y2: 1, ms: invalid }),
      /0\.\.=2000/,
    );
  }
});
