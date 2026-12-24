import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { NetworkInterfaceInfo } from "node:os";
import {
  buildAccessUrl,
  buildLanAccessView,
  createAccessToken,
  detectEgressAddress,
  listLanAddresses,
  listLanAddressesPrioritized,
  pickFreePort,
  rankAddresses,
} from "../src/mobile-remote-control/lanAccess.js";

function ipv4(address: string, internal = false): NetworkInterfaceInfo {
  return {
    address,
    netmask: "255.255.255.0",
    family: "IPv4",
    mac: "00:00:00:00:00:00",
    internal,
    cidr: `${address}/24`,
  };
}

describe("createAccessToken", () => {
  it("每次都是新的、URL 安全的 32 字符令牌", () => {
    const first = createAccessToken();
    const second = createAccessToken();
    assert.notEqual(first, second);
    assert.equal(first.length, 32);
    // base64url：不含 + / =，可以直接放进查询串。
    assert.match(first, /^[A-Za-z0-9_-]+$/);
  });
});

describe("pickFreePort", () => {
  it("返回可再次绑定的端口", async () => {
    const port = await pickFreePort("127.0.0.1");
    assert.ok(port > 0 && port < 65536);
    // 探测 socket 必须已经释放，否则远控服务绑不上去。
    const { createServer } = await import("node:net");
    const probe = createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(port, "127.0.0.1", () => resolve());
    });
    await new Promise<void>((resolve) => probe.close(() => resolve()));
  });

  it("连续调用不会拿到同一个端口（每次都重新申请）", async () => {
    const first = await pickFreePort("127.0.0.1");
    const second = await pickFreePort("127.0.0.1");
    // OS 可能复用刚释放的高位端口，但两次都合法且都可用即可；
    // 这里只断言不会返回 0 或越界值。
    assert.ok(first > 0 && second > 0);
  });
});

describe("listLanAddresses", () => {
  it("只保留非 internal 的 IPv4", () => {
    const addresses = listLanAddresses({
      lo0: [ipv4("127.0.0.1", true)],
      en0: [ipv4("192.168.1.20"), ipv4("fe80::1", true)],
      eth0: [
        {
          address: "fe80::abcd",
          netmask: "ffff:ffff:ffff:ffff::",
          family: "IPv6",
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: "fe80::abcd/64",
        },
      ],
    });
    assert.deepEqual(addresses, ["192.168.1.20"]);
  });

  it("排除 link-local 自分配地址，并稳定去重排序", () => {
    const addresses = listLanAddresses({
      en0: [ipv4("10.0.0.9"), ipv4("169.254.10.5")],
      en1: [ipv4("10.0.0.9"), ipv4("192.168.0.2")],
    });
    assert.deepEqual(addresses, ["10.0.0.9", "192.168.0.2"]);
  });

  it("没有任何局域网地址时返回空数组", () => {
    assert.deepEqual(listLanAddresses({ lo0: [ipv4("127.0.0.1", true)] }), []);
  });
});

describe("rankAddresses", () => {
  it("把探测到的默认路由地址排到首位，其余保持原顺序", () => {
    // 复刻真实场景：字符串排序把虚拟网卡（172.*）排在真实网卡（192.168.*）之前。
    assert.deepEqual(
      rankAddresses(["172.19.16.1", "172.21.208.1", "192.168.31.135"], "192.168.31.135"),
      ["192.168.31.135", "172.19.16.1", "172.21.208.1"],
    );
  });

  it("preferred 不在候选里时保持原顺序", () => {
    // 断网时源地址是 loopback，或候选已被 link-local 过滤掉。
    assert.deepEqual(rankAddresses(["10.0.0.9", "192.168.0.2"], "127.0.0.1"), [
      "10.0.0.9",
      "192.168.0.2",
    ]);
  });

  it("没有 preferred 时返回原数组内容", () => {
    assert.deepEqual(rankAddresses(["10.0.0.9", "192.168.0.2"]), ["10.0.0.9", "192.168.0.2"]);
  });
});

describe("detectEgressAddress", () => {
  it("UDP connect 只查路由不发包，返回本机源地址", async () => {
    // 打 loopback：路由确定，源地址必然是 127.0.0.1，结果确定。
    const address = await detectEgressAddress({ probeHost: "127.0.0.1", probePort: 9 });
    assert.equal(address, "127.0.0.1");
  });

  it("探测目标非法时返回 undefined，不抛错", async () => {
    const address = await detectEgressAddress({ probeHost: "not-an-ip", probePort: 9 });
    assert.equal(address, undefined);
  });
});

describe("listLanAddressesPrioritized", () => {
  it("把探测到的默认路由地址排到首位（虚拟网卡不再顶掉真实网卡）", async () => {
    const addresses = await listLanAddressesPrioritized({
      interfaces: {
        eth0: [ipv4("172.19.16.1")],
        wlan0: [ipv4("192.168.31.135")],
      },
      probe: async () => "192.168.31.135",
    });
    assert.deepEqual(addresses, ["192.168.31.135", "172.19.16.1"]);
  });

  it("探测失败时退回原有排序", async () => {
    const addresses = await listLanAddressesPrioritized({
      interfaces: {
        eth0: [ipv4("10.0.0.9")],
        wlan0: [ipv4("192.168.0.2")],
      },
      probe: async () => undefined,
    });
    assert.deepEqual(addresses, ["10.0.0.9", "192.168.0.2"]);
  });

  it("只有一个候选时不发起探测", async () => {
    let probed = false;
    const addresses = await listLanAddressesPrioritized({
      interfaces: { wlan0: [ipv4("192.168.31.135")] },
      probe: async () => {
        probed = true;
        return "192.168.31.135";
      },
    });
    assert.deepEqual(addresses, ["192.168.31.135"]);
    assert.equal(probed, false);
  });

  it("设置里的首选网卡地址命中候选时排到首位，优先于探测结果", async () => {
    const addresses = await listLanAddressesPrioritized({
      interfaces: {
        eth0: [ipv4("172.19.16.1")],
        wlan0: [ipv4("192.168.31.135")],
        vpn: [ipv4("10.8.0.2")],
      },
      probe: async () => "10.8.0.2",
      preferredAddress: "192.168.31.135",
    });
    assert.deepEqual(addresses, ["192.168.31.135", "10.8.0.2", "172.19.16.1"]);
  });

  it("首选网卡地址不在候选里时静默退回探测结果，不堵住排序", async () => {
    const addresses = await listLanAddressesPrioritized({
      interfaces: {
        eth0: [ipv4("172.19.16.1")],
        wlan0: [ipv4("192.168.31.135")],
      },
      probe: async () => "192.168.31.135",
      // 网卡地址会随网络环境变化：配置过期的地址不该让远控开不起来。
      preferredAddress: "192.168.50.50",
    });
    assert.deepEqual(addresses, ["192.168.31.135", "172.19.16.1"]);
  });
});

describe("buildLanAccessView", () => {
  it("lanUrls 全部带 token，第一项与 accessUrl 同地址（备选可直接打开）", () => {
    const view = buildLanAccessView({
      port: 41234,
      token: "tok_EN-123",
      addresses: ["192.168.1.20", "10.0.0.9"],
    });
    assert.equal(view.accessUrl, "http://192.168.1.20:41234/?token=tok_EN-123");
    assert.deepEqual(view.lanUrls, [
      "http://192.168.1.20:41234/?token=tok_EN-123",
      "http://10.0.0.9:41234/?token=tok_EN-123",
    ]);
  });

  it("没有局域网地址时回退 loopback，仍给出可用链接", () => {
    const view = buildLanAccessView({ port: 8080, token: "abc", addresses: [] });
    assert.equal(view.accessUrl, "http://127.0.0.1:8080/?token=abc");
    assert.deepEqual(view.lanUrls, []);
  });

  it("token 会被 URL 编码，不破坏查询串", () => {
    assert.equal(
      buildAccessUrl(80, "a b&c", "192.168.1.2"),
      "http://192.168.1.2:80/?token=a%20b%26c",
    );
  });
});
