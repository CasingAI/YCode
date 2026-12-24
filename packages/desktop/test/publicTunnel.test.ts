import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_PUBLIC_TUNNEL_PROVIDER,
  PUBLIC_TUNNEL_PROVIDERS,
  buildLocaltunnelOptions,
  buildNamedTunnelArgs,
  buildPublicAccessUrl,
  buildTunnelArgs,
  describeQuickTunnelFailure,
  findPublicTunnelProvider,
  generateLocaltunnelSubdomain,
  isExpectedLocaltunnelUrl,
  normalizeLocaltunnelSubdomain,
  normalizeNamedPublicUrl,
  parseQuickTunnelUrl,
  validateNamedPublicUrl,
  validatePublicTunnelParams,
  validateRemoteControlConfigPatch,
} from "@zcode/services";
import { startCloudflaredNamedTunnel, startCloudflaredTunnel } from "../src/host/publicTunnelCloudflared.js";
import { createFakeTunnelBinary, fakeTunnelSupported } from "./helpers/fakeTunnelBinary.js";

const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe("公网隧道 Provider 目录", () => {
  it("目录里有 Quick、localtunnel 与自建 named 三项，差异由数据表达", () => {
    assert.equal(PUBLIC_TUNNEL_PROVIDERS.length, 3);
    const quick = findPublicTunnelProvider("cloudflare-quick");
    assert.ok(quick);
    assert.equal(quick.requiresSubdomain, false);
    assert.equal(quick.stableDomain, false);
    assert.equal(quick.requiresToken, false);
    assert.equal(quick.userProvidesUrl, false);
    const localtunnel = findPublicTunnelProvider("localtunnel");
    assert.ok(localtunnel);
    assert.equal(localtunnel.requiresSubdomain, true);
    assert.equal(localtunnel.stableDomain, true);
    assert.equal(localtunnel.requiresToken, false);
    assert.equal(localtunnel.userProvidesUrl, false);
    const named = findPublicTunnelProvider("cloudflare-named");
    assert.ok(named);
    // named 的地址由用户在自己账号里配置：完全固定，凭据也必须先在设置里配好。
    assert.equal(named.requiresSubdomain, false);
    assert.equal(named.stableDomain, true);
    assert.equal(named.requiresToken, true);
    assert.equal(named.userProvidesUrl, true);
  });

  it("未知 Provider 返回 undefined，不静默兜底", () => {
    assert.equal(findPublicTunnelProvider("nope"), undefined);
  });

  it("默认 Provider 是免账号的临时隧道", () => {
    assert.equal(DEFAULT_PUBLIC_TUNNEL_PROVIDER, "cloudflare-quick");
  });
});

describe("validatePublicTunnelParams", () => {
  it("Quick 不需要子域名", () => {
    assert.equal(validatePublicTunnelParams({ provider: "cloudflare-quick" }), undefined);
  });

  it("localtunnel 的子域名留空是合法的：宿主会沿用已保存的或自动生成", () => {
    assert.equal(validatePublicTunnelParams({ provider: "localtunnel" }), undefined);
    assert.equal(
      validatePublicTunnelParams({ provider: "localtunnel", subdomain: "  " }),
      undefined,
    );
  });

  it("localtunnel 的子域名非法时给出可读原因", () => {
    assert.match(
      validatePublicTunnelParams({ provider: "localtunnel", subdomain: "Bad_Name" }) ?? "",
      /子域名/,
    );
    assert.match(
      validatePublicTunnelParams({ provider: "localtunnel", subdomain: "-lead" }) ?? "",
      /子域名/,
    );
    assert.equal(
      validatePublicTunnelParams({ provider: "localtunnel", subdomain: "my-fixed-name" }),
      undefined,
    );
  });

  it("未知 Provider 直接拒绝", () => {
    assert.match(validatePublicTunnelParams({ provider: "unknown" as never }) ?? "", /服务商/);
  });

  it("named 缺 token 或缺公网地址都拒绝，并引导去设置", () => {
    assert.match(
      validatePublicTunnelParams({ provider: "cloudflare-named" }) ?? "",
      /尚未配置/,
    );
    assert.match(
      validatePublicTunnelParams({ provider: "cloudflare-named", token: "tok" }) ?? "",
      /尚未配置/,
    );
    assert.match(
      validatePublicTunnelParams({
        provider: "cloudflare-named",
        token: "tok",
        publicUrl: "http://rme.example.com",
      }) ?? "",
      /公网地址必须是 https/,
    );
    assert.match(
      validatePublicTunnelParams({
        provider: "cloudflare-named",
        token: "tok",
        publicUrl: "not-a-url",
      }) ?? "",
      /公网地址格式不正确/,
    );
    assert.equal(
      validatePublicTunnelParams({
        provider: "cloudflare-named",
        token: "tok",
        publicUrl: "https://rme.example.com",
      }),
      undefined,
    );
  });
});

describe("localtunnel 子域名", () => {
  it("归一化去掉空白并转小写", () => {
    assert.equal(normalizeLocaltunnelSubdomain("  My-Name  "), "my-name");
  });

  it("自动生成 ycode- 前缀加 8 位字符，只含不易认错的字符", () => {
    const generated = generateLocaltunnelSubdomain(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]));
    assert.match(generated, /^ycode-[a-z0-9]{8}$/);
    // 只查随机段：前缀 "ycode-" 本身含有 o。
    const suffix = generated.slice("ycode-".length);
    assert.equal(suffix.includes("i"), false);
    assert.equal(suffix.includes("l"), false);
    assert.equal(suffix.includes("o"), false);
    assert.equal(suffix.includes("0"), false);
    assert.equal(suffix.includes("1"), false);
  });

  it("同样的随机字节生成同样的子域名", () => {
    const bytes = new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9]);
    assert.equal(
      generateLocaltunnelSubdomain(bytes),
      generateLocaltunnelSubdomain(new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9])),
    );
  });

  it("客户端入参带上端口、子域名与服务地址", () => {
    assert.deepEqual(
      buildLocaltunnelOptions({ port: 53211, subdomain: "my-name", host: "https://loca.lt" }),
      { port: 53211, subdomain: "my-name", host: "https://loca.lt" },
    );
  });
});

describe("isExpectedLocaltunnelUrl", () => {
  it("首段主机名与请求的子域名一致才算命中", () => {
    assert.equal(isExpectedLocaltunnelUrl("https://my-name.loca.lt", "my-name"), true);
    assert.equal(isExpectedLocaltunnelUrl("https://other-name.loca.lt", "my-name"), false);
    assert.equal(isExpectedLocaltunnelUrl("https://my-name.localtunnel.me", "my-name"), true);
  });

  it("地址不合法或子域名为空时不算命中", () => {
    assert.equal(isExpectedLocaltunnelUrl("not-a-url", "my-name"), false);
    assert.equal(isExpectedLocaltunnelUrl("https://my-name.loca.lt", ""), false);
  });
});

describe("cloudflared 输出解析", () => {
  it("识别不出已知失败时返回 undefined，不硬套解释", () => {
    assert.equal(describeQuickTunnelFailure(["INF Requesting new quick Tunnel..."]), undefined);
    assert.equal(describeQuickTunnelFailure([]), undefined);
  });

  it("限流 429 给出稍后再试的处置建议", () => {
    const attribution = describeQuickTunnelFailure([
      "INF Requesting new quick Tunnel on trycloudflare.com...",
      "quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed",
    ]);
    assert.match(attribution ?? "", /限流/);
    assert.match(attribution ?? "", /稍后再试/);
  });

  it("Quick 从输出里解析临时域名", () => {
    assert.equal(
      parseQuickTunnelUrl(
        "2026-01-01T00:00:00Z INF Your quick Tunnel has been created!  Visit it at https://abc-def.trycloudflare.com",
      ),
      "https://abc-def.trycloudflare.com",
    );
    assert.equal(parseQuickTunnelUrl("nothing here"), undefined);
  });
});

describe("buildTunnelArgs", () => {
  it("Quick 用 --url 指向本地目标", () => {
    assert.deepEqual(buildTunnelArgs("http://127.0.0.1:1"), [
      "tunnel",
      "--url",
      "http://127.0.0.1:1",
      "--no-autoupdate",
      "--metrics",
      "127.0.0.1:0",
    ]);
  });
});

describe("buildNamedTunnelArgs", () => {
  it("named 是显式 run 子命令 + dashboard token，地址不进参数", () => {
    assert.deepEqual(buildNamedTunnelArgs("cf-token"), [
      "tunnel",
      "--no-autoupdate",
      "run",
      "--token",
      "cf-token",
    ]);
  });
});

describe("named 公网地址", () => {
  it("归一化去空白与尾部斜杠", () => {
    assert.equal(normalizeNamedPublicUrl("  https://rme.example.com/  "), "https://rme.example.com");
  });

  it("validateNamedPublicUrl：空值、非 https、非法 URL 都给可读原因", () => {
    assert.match(validateNamedPublicUrl(undefined) ?? "", /尚未配置/);
    assert.match(validateNamedPublicUrl("  ") ?? "", /尚未配置/);
    assert.match(validateNamedPublicUrl("http://rme.example.com") ?? "", /https/);
    assert.match(validateNamedPublicUrl("not a url") ?? "", /格式不正确/);
    assert.equal(validateNamedPublicUrl("https://rme.example.com/"), undefined);
  });
});

describe("validateRemoteControlConfigPatch", () => {
  it("端口必须是 1–65535 的整数；null 表示清除，合法", () => {
    assert.match(validateRemoteControlConfigPatch({ port: 0 }) ?? "", /端口/);
    assert.match(validateRemoteControlConfigPatch({ port: 70000 }) ?? "", /端口/);
    assert.match(validateRemoteControlConfigPatch({ port: 1.5 }) ?? "", /端口/);
    assert.equal(validateRemoteControlConfigPatch({ port: null }), undefined);
    assert.equal(validateRemoteControlConfigPatch({ port: 53211 }), undefined);
  });

  it("首选网卡地址必须是 IPv4；空串与 null 都表示清除", () => {
    assert.match(
      validateRemoteControlConfigPatch({ preferredAddress: "192.168.1.999" }) ?? "",
      /IPv4/,
    );
    assert.match(
      validateRemoteControlConfigPatch({ preferredAddress: "not-an-ip" }) ?? "",
      /IPv4/,
    );
    assert.equal(validateRemoteControlConfigPatch({ preferredAddress: null }), undefined);
    assert.equal(validateRemoteControlConfigPatch({ preferredAddress: "" }), undefined);
    assert.equal(validateRemoteControlConfigPatch({ preferredAddress: "192.168.1.10" }), undefined);
  });

  it("未知隧道服务商拒绝；named 公网地址沿用同一套 https 校验", () => {
    assert.match(
      validateRemoteControlConfigPatch({ defaultPublicProvider: "nope" as never }) ?? "",
      /服务商/,
    );
    assert.equal(
      validateRemoteControlConfigPatch({ defaultPublicProvider: "cloudflare-named" }),
      undefined,
    );
    assert.match(
      validateRemoteControlConfigPatch({ cloudflarePublicUrl: "ftp://x.example.com" }) ?? "",
      /https/,
    );
    assert.equal(
      validateRemoteControlConfigPatch({ cloudflarePublicUrl: null }),
      undefined,
    );
  });
});

describe("buildPublicAccessUrl", () => {
  it("公网链接带同一个远控 token", () => {
    assert.equal(
      buildPublicAccessUrl("https://abc.trycloudflare.com", "tok en/1"),
      "https://abc.trycloudflare.com/?token=tok%20en%2F1",
    );
  });
});

describe("startCloudflaredTunnel", () => {
  it("二进制不存在时给出可读错误", async () => {
    await assert.rejects(
      startCloudflaredTunnel({
        binaryPath: "/nonexistent/cloudflared",
        target: "http://127.0.0.1:1",
        logger: silentLogger,
      }),
      /隧道进程/,
    );
  });

  it("起来后拿到公网地址，stop 后进程退出", { skip: !fakeTunnelSupported }, async () => {
    const binaryPath = await createFakeTunnelBinary("quick");
    const handle = await startCloudflaredTunnel({
      binaryPath,
      target: "http://127.0.0.1:1",
      logger: silentLogger,
    });
    try {
      assert.equal(handle.url, "https://fake.trycloudflare.com");
    } finally {
      await handle.stop();
    }
  });

  it("信号已经取消时直接失败，不拉起子进程", async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      startCloudflaredTunnel({
        binaryPath: "/nonexistent/cloudflared",
        target: "http://127.0.0.1:1",
        logger: silentLogger,
        signal: controller.signal,
      }),
      /已取消/,
    );
  });

  it(
    "启动途中被取消时立刻失败，不等启动超时",
    { skip: !fakeTunnelSupported },
    async () => {
      const binaryPath = await createFakeTunnelBinary("silent");
      const controller = new AbortController();
      const starting = startCloudflaredTunnel({
        binaryPath,
        target: "http://127.0.0.1:1",
        logger: silentLogger,
        signal: controller.signal,
      });
      controller.abort();
      await assert.rejects(starting, /已取消/);
    },
  );

  it(
    "启动阶段自行退出时，错误信息带退出码、输出现场与限流归因",
    { skip: !fakeTunnelSupported },
    async () => {
      const binaryPath = await createFakeTunnelBinary("fail-fast");
      const warnings: unknown[] = [];
      const logger = {
        ...silentLogger,
        warn: (message: string, details?: Record<string, unknown>) => {
          warnings.push({ message, details });
        },
      };
      const error = await assert.rejects(
        startCloudflaredTunnel({
          binaryPath,
          target: "http://127.0.0.1:1",
          logger,
        }),
        (error: unknown) => error,
      ) as Error;
      // 退出码保留：未知失败仍能拿到最基础的证据。
      assert.match(error.message, /隧道进程已退出（code=1）/);
      // 可识别的失败带处置建议。
      assert.match(error.message, /限流/);
      // 原始输出原样在场：cloudflared 文案变化时用户依然看得到真实原因。
      assert.match(error.message, /provisioning failed with status 429/);
      // 现场同时进日志，生产环境查得到。
      assert.ok(
        warnings.some(
          ({ message, details }) =>
            message === "public tunnel startup output" &&
            JSON.stringify(details).includes("Tunnelstore request failed"),
        ),
      );
    },
  );
});

describe("startCloudflaredNamedTunnel", () => {
  it("二进制不存在时给出可读错误", async () => {
    await assert.rejects(
      startCloudflaredNamedTunnel({
        binaryPath: "/nonexistent/cloudflared",
        token: "cf-token",
        publicUrl: "https://rme.example.com",
        logger: silentLogger,
      }),
      /隧道进程/,
    );
  });

  it("连接注册后即就绪，句柄地址就是用户配置的公网地址", { skip: !fakeTunnelSupported }, async () => {
    const binaryPath = await createFakeTunnelBinary("named");
    const handle = await startCloudflaredNamedTunnel({
      binaryPath,
      token: "cf-token",
      publicUrl: "https://rme.example.com",
      logger: silentLogger,
    });
    try {
      // named 模式输出里没有地址可解析：句柄地址必须原样来自用户配置。
      assert.equal(handle.url, "https://rme.example.com");
    } finally {
      await handle.stop();
    }
  });

  it("信号已经取消时直接失败，不拉起子进程", async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      startCloudflaredNamedTunnel({
        binaryPath: "/nonexistent/cloudflared",
        token: "cf-token",
        publicUrl: "https://rme.example.com",
        logger: silentLogger,
        signal: controller.signal,
      }),
      /已取消/,
    );
  });

  it(
    "启动阶段自行退出时，错误信息带退出码与输出现场（token 不进错误信息）",
    { skip: !fakeTunnelSupported },
    async () => {
      const binaryPath = await createFakeTunnelBinary("named-fail-fast");
      const error = (await assert.rejects(
        startCloudflaredNamedTunnel({
          binaryPath,
          token: "cf-secret-token",
          publicUrl: "https://rme.example.com",
          logger: silentLogger,
        }),
        (error: unknown) => error,
      )) as Error;
      assert.match(error.message, /隧道进程已退出（code=1）/);
      // 原始输出在场，用户能看到真实原因。
      assert.match(error.message, /tunnel not found/);
      // 凭据不得随错误信息与日志泄露。
      assert.equal(error.message.includes("cf-secret-token"), false);
    },
  );
});
