import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  fetchCliProxyCredentialModels,
  fetchCliProxyModels,
  fetchCliProxyQuota,
  getCliProxyAuthUrl,
  pollCliProxyAuthStatus,
  readCliProxyCredentialPrefix,
  setCliProxyCredentialPrefix,
} from "../src/cli-proxy/cliProxyAccount.js";
import { resolveCliProxyLayout } from "../src/cli-proxy/cliProxyVersions.js";

// 账号面（docs/specs/plugin-cli-proxy-binary.md）：
// OAuth 三步单步、模型清单拉取+缓存回退、额度读取+空态——全部用可控替身 fetch。

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function setupLayout(): Promise<{
  root: string;
  layout: ReturnType<typeof resolveCliProxyLayout>;
}> {
  const root = await mkdtemp(join(tmpdir(), "cliproxy-account-"));
  const layout = resolveCliProxyLayout(root);
  await mkdir(root, { recursive: true });
  await writeFile(layout.managementKeyFile, "mgmt-key\n", { mode: 0o600 });
  await writeFile(layout.dataKeyFile, "data-key\n", { mode: 0o600 });
  return { root, layout };
}

test("auth-url 返回 url+state", async () => {
  const { root, layout } = await setupLayout();
  try {
    const result = await getCliProxyAuthUrl(
      {
        layout,
        port: 18317,
        fetchImpl: (async (url: string | URL | Request) => {
          assert.match(String(url), /oauth\/auth-url\?provider=codex/);
          return jsonResponse({ url: "https://auth.example/authorize", state: "s123" });
        }) as typeof fetch,
      },
      "codex",
    );
    assert.equal(result.url, "https://auth.example/authorize");
    assert.equal(result.state, "s123");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("auth-url 必须带 is_webui=true，否则服务端不监听 1455 回调", async () => {
  // 回归依据（真机复现 2026-10-14）：不带 is_webui 时代理不为本次登录起 1455 转发器，
  // 浏览器回跳 http://localhost:1455/auth/callback 被拒（ERR_CONNECTION_REFUSED），
  // OpenAI 侧报 invalid_auth_step。带该参数后代理会起转发器并 302 到 /codex/callback。
  const { root, layout } = await setupLayout();
  try {
    let requestedUrl = "";
    await getCliProxyAuthUrl(
      {
        layout,
        port: 18317,
        fetchImpl: (async (url: string | URL | Request) => {
          requestedUrl = String(url);
          return jsonResponse({ url: "https://auth.example/authorize", state: "s123" });
        }) as typeof fetch,
      },
      "claude",
    );
    assert.match(requestedUrl, /[?&]is_webui=true(&|$)/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("status 轮询：wait 继续、ok 完成、error 抛错", async () => {
  const { root, layout } = await setupLayout();
  try {
    const wait = await pollCliProxyAuthStatus(
      {
        layout,
        port: 18317,
        fetchImpl: (async () => jsonResponse({ status: "wait" })) as typeof fetch,
      },
      "s123",
    );
    assert.equal(wait, "wait");
    const ok = await pollCliProxyAuthStatus(
      {
        layout,
        port: 18317,
        fetchImpl: (async () => jsonResponse({ status: "ok" })) as typeof fetch,
      },
      "s123",
    );
    assert.equal(ok, "ok");
    await assert.rejects(() =>
      pollCliProxyAuthStatus(
        {
          layout,
          port: 18317,
          fetchImpl: (async () => jsonResponse({ status: "error" })) as typeof fetch,
        },
        "s123",
      ),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("模型清单：拉取成功存缓存，失败回退上次结果", async () => {
  const { root, layout } = await setupLayout();
  try {
    const fresh = await fetchCliProxyModels({
      layout,
      port: 18317,
      fetchImpl: (async () =>
        jsonResponse({
          data: [{ id: "gpt-5.6" }, { id: "gpt-6" }],
          object: "list",
        })) as typeof fetch,
    });
    assert.equal(fresh.stale, false);
    assert.deepEqual(
      fresh.models.map((m) => m.id),
      ["gpt-5.6", "gpt-6"],
    );
    const fallback = await fetchCliProxyModels({
      layout,
      port: 18317,
      fetchImpl: (async () => {
        throw new Error("network down");
      }) as typeof fetch,
    });
    assert.equal(fallback.stale, true);
    assert.deepEqual(
      fallback.models.map((m) => m.id),
      ["gpt-5.6", "gpt-6"],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("模型清单：代理未启动返回 proxy-stopped 空态", async () => {
  const { root, layout } = await setupLayout();
  try {
    const snapshot = await fetchCliProxyModels({ layout, port: null });
    assert.equal(snapshot.error, "proxy-stopped");
    assert.equal(snapshot.stale, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("额度：未登录（无 codex 文件）返回 not-logged-in", async () => {
  const { root, layout } = await setupLayout();
  try {
    const snapshot = await fetchCliProxyQuota(
      {
        layout,
        port: 18317,
        fetchImpl: (async () =>
          jsonResponse({ files: [], observed_at: "2026-10-13T09:00:00Z" })) as typeof fetch,
      },
      "p1",
      "codex",
    );
    assert.equal(snapshot.error, "not-logged-in");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("额度：有观测解析窗口，无观测返回 no-observation", async () => {
  const { root, layout } = await setupLayout();
  try {
    const observed = await fetchCliProxyQuota(
      {
        layout,
        port: 18317,
        fetchImpl: (async () =>
          jsonResponse({
            files: [
              {
                provider: "codex",
                quota: {
                  observed_at: "2026-10-13T09:00:00.000Z",
                  signals: {
                    "primary-used-percent": 10,
                    "primary-window-minutes": 300,
                    "primary-reset-after-seconds": 3600,
                  },
                },
              },
            ],
            observed_at: "2026-10-13T09:00:00Z",
          })) as typeof fetch,
      },
      "p1",
      "codex",
    );
    assert.equal(observed.error, null);
    assert.equal(observed.windows.length, 1);
    // model_quotas 缺席按可选处理：不影响顶层 signals 解析。
    // 无观测回落"最后一次观测"缓存是独立行为，用全新 layout 验证（上面的调用已落盘）。
    const fresh = await setupLayout();
    try {
      const empty = await fetchCliProxyQuota(
        {
          layout: fresh.layout,
          port: 18317,
          fetchImpl: (async () =>
            jsonResponse({
              files: [{ provider: "codex", quota: { signals: {} } }],
              observed_at: "2026-10-13T09:00:00Z",
            })) as typeof fetch,
        },
        "p1",
        "codex",
      );
      assert.equal(empty.error, "no-observation");
    } finally {
      await rm(fresh.root, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("额度：代理未启动返回 proxy-stopped", async () => {
  const { root, layout } = await setupLayout();
  try {
    const snapshot = await fetchCliProxyQuota({ layout, port: null }, "p1");
    assert.equal(snapshot.error, "proxy-stopped");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// 额度"最后一次观测"缓存（用户要求：打开软件立刻可见，不要求先发请求）。
// 代理重启会清内存快照（实测定案），Host 侧在成功观测后落盘 0600，live 无窗口时回落。

const REAL_SHAPE_SIGNALS = {
  "X-Codex-Plan-Type": "pro",
  "X-Codex-Primary-Used-Percent": "0",
  "X-Codex-Primary-Window-Minutes": "10080",
  "X-Codex-Primary-Reset-After-Seconds": "604800",
};

test("额度缓存：成功观测后写 quota-snapshot.json（0600）", async () => {
  const { root, layout } = await setupLayout();
  try {
    await fetchCliProxyQuota(
      {
        layout,
        port: 18317,
        fetchImpl: (async () =>
          jsonResponse({
            files: [
              {
                provider: "codex",
                email: "user@example.com",
                quota: { observed_at: "2026-10-14T08:00:00.000Z", signals: REAL_SHAPE_SIGNALS },
              },
            ],
          })) as typeof fetch,
      },
      "cliproxy-codex",
      "codex",
    );
    const { readFile: readFileFs, stat } = await import("node:fs/promises");
    const raw = JSON.parse(await readFileFs(join(root, "quota-snapshot.json"), "utf8"));
    assert.deepEqual(raw.channels.codex.accounts, ["user@example.com"]);
    assert.equal(raw.channels.codex.planType, "pro");
    assert.equal(raw.channels.codex.windows.length, 1);
    // Windows 的 mode 不是 POSIX 权限位（438≠0o600），0600 仅在非 Windows 断言。
    if (process.platform !== "win32") {
      const mode = (await stat(join(root, "quota-snapshot.json"))).mode & 0o777;
      assert.equal(mode, 0o600);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("额度缓存：live 无观测时回落最后一次观测（error 清空，observedAt 为旧值）", async () => {
  const { root, layout } = await setupLayout();
  try {
    // 第一次：成功观测并落盘。
    await fetchCliProxyQuota(
      {
        layout,
        port: 18317,
        fetchImpl: (async () =>
          jsonResponse({
            files: [
              {
                provider: "codex",
                quota: { observed_at: "2026-10-14T08:00:00.000Z", signals: REAL_SHAPE_SIGNALS },
              },
            ],
          })) as typeof fetch,
      },
      "cliproxy-codex",
      "codex",
    );
    // 第二次：代理重启后 live 无观测（files 为空 → not-logged-in）。
    const second = await fetchCliProxyQuota(
      {
        layout,
        port: 18317,
        fetchImpl: (async () => jsonResponse({ files: [] })) as typeof fetch,
      },
      "cliproxy-codex",
      "codex",
    );
    assert.equal(second.error, null);
    assert.equal(second.windows.length, 1);
    assert.equal(second.windows[0]?.key, "weekly");
    assert.equal(second.observedAt, "2026-10-14T08:00:00.000Z");
    assert.equal(second.planType, "pro");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("额度缓存：代理未启动（port null）同样回落缓存", async () => {
  const { root, layout } = await setupLayout();
  try {
    await fetchCliProxyQuota(
      {
        layout,
        port: 18317,
        fetchImpl: (async () =>
          jsonResponse({
            files: [
              {
                provider: "codex",
                quota: { observed_at: "2026-10-14T08:00:00.000Z", signals: REAL_SHAPE_SIGNALS },
              },
            ],
          })) as typeof fetch,
      },
      "cliproxy-codex",
      "codex",
    );
    const stopped = await fetchCliProxyQuota({ layout, port: null }, "cliproxy-codex", "codex");
    assert.equal(stopped.error, null);
    assert.equal(stopped.windows.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("额度缓存：损坏的缓存文件不抛错，回落 live 结果", async () => {
  const { root, layout } = await setupLayout();
  try {
    await writeFile(join(root, "quota-snapshot.json"), "{broken", { mode: 0o600 });
    const result = await fetchCliProxyQuota({ layout, port: null }, "cliproxy-codex", "codex");
    assert.equal(result.error, "proxy-stopped");
    assert.equal(result.windows.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// 账号粒度（2026-11-18）：前缀写入、凭据文件读取、按账号模型清单与额度。

test("前缀写入：PATCH credentials/fields，体为 {name, prefix}", async () => {
  const { root, layout } = await setupLayout();
  try {
    let requestedUrl = "";
    let requestedInit: RequestInit | undefined;
    await setCliProxyCredentialPrefix(
      {
        layout,
        port: 18317,
        fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
          requestedUrl = String(url);
          requestedInit = init;
          return jsonResponse({ status: "ok" });
        }) as typeof fetch,
      },
      "codex-77bf18ea-a@example.com.json",
      "codex-77bf18ea",
    );
    assert.match(requestedUrl, /\/v8\/management\/credentials\/fields$/);
    assert.equal(requestedInit?.method, "PATCH");
    assert.deepEqual(JSON.parse(String(requestedInit?.body)), {
      name: "codex-77bf18ea-a@example.com.json",
      prefix: "codex-77bf18ea",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("前缀读取：以凭据文件为准；缺失/损坏返回 null", async () => {
  const { root, layout } = await setupLayout();
  try {
    await mkdir(layout.authDir, { recursive: true });
    await writeFile(
      join(layout.authDir, "codex-77bf18ea-a@example.com.json"),
      JSON.stringify({ type: "codex", prefix: "codex-77bf18ea" }),
    );
    assert.equal(
      await readCliProxyCredentialPrefix(layout, "codex-77bf18ea-a@example.com.json"),
      "codex-77bf18ea",
    );
    await writeFile(join(layout.authDir, "codex-abcdef-b@example.com.json"), JSON.stringify({}));
    assert.equal(
      await readCliProxyCredentialPrefix(layout, "codex-abcdef-b@example.com.json"),
      null,
    );
    assert.equal(await readCliProxyCredentialPrefix(layout, "missing.json"), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("按账号模型清单：只保留该前缀的模型，能力按精确 id 关联", async () => {
  const { root, layout } = await setupLayout();
  try {
    const snapshot = await fetchCliProxyCredentialModels(
      {
        layout,
        port: 18317,
        fetchImpl: (async (url: string | URL | Request) => {
          const target = String(url);
          if (target.includes("/v8/management/credentials/models")) {
            assert.match(target, /name=codex-77bf18ea-a%40example\.com\.json/);
            return jsonResponse({
              models: [
                { id: "codex-77bf18ea/gpt-5-codex" },
                { id: "codex-77bf18ea/vendor/model" },
                { id: "codex-77bf18ea/" },
                { id: "codex-abcdef/gpt-5-codex" },
                { id: "gpt-5-codex" },
              ],
            });
          }
          if (target.includes("client_version")) {
            return jsonResponse({
              data: [{ slug: "codex-77bf18ea/gpt-5-codex", context_window: 200000 }],
            });
          }
          return jsonResponse({}, 404);
        }) as typeof fetch,
      },
      "codex-77bf18ea-a@example.com.json",
      "codex-77bf18ea",
    );
    assert.equal(snapshot.stale, false);
    assert.deepEqual(
      snapshot.models.map((model) => model.id),
      ["codex-77bf18ea/gpt-5-codex", "codex-77bf18ea/vendor/model"],
    );
    assert.deepEqual(
      snapshot.models.map((model) => model.displayName),
      ["gpt-5-codex", "vendor/model"],
    );
    assert.equal(snapshot.models[0]?.capabilities?.contextWindow, 200000);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("按账号模型清单：前缀尚未生效（空清单）按失败处理，不写空名单", async () => {
  const { root, layout } = await setupLayout();
  try {
    const snapshot = await fetchCliProxyCredentialModels(
      {
        layout,
        port: 18317,
        fetchImpl: (async () => jsonResponse({ models: [{ id: "gpt-5-codex" }] })) as typeof fetch,
      },
      "codex-77bf18ea-a@example.com.json",
      "codex-77bf18ea",
    );
    assert.equal(snapshot.stale, true);
    assert.match(snapshot.error ?? "", /前缀尚未生效/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("额度按账号：只取绑定凭据，不与同渠道其它账号合并", async () => {
  const { root, layout } = await setupLayout();
  try {
    const snapshot = await fetchCliProxyQuota(
      {
        layout,
        port: 18317,
        fetchImpl: (async () =>
          jsonResponse({
            files: [
              {
                name: "codex-77bf18ea-a@example.com.json",
                provider: "codex",
                email: "a@example.com",
                quota: {
                  observed_at: "2026-11-18T08:00:00.000Z",
                  signals: {
                    "X-Codex-Primary-Used-Percent": "20",
                    "X-Codex-Primary-Window-Minutes": "300",
                    "X-Codex-Primary-Reset-After-Seconds": "3600",
                  },
                },
              },
              {
                name: "codex-abcdef-b@example.com.json",
                provider: "codex",
                email: "b@example.com",
                quota: {
                  observed_at: "2026-11-18T09:00:00.000Z",
                  signals: {
                    "X-Codex-Primary-Used-Percent": "80",
                    "X-Codex-Primary-Window-Minutes": "300",
                    "X-Codex-Primary-Reset-After-Seconds": "3600",
                  },
                },
              },
            ],
          })) as typeof fetch,
      },
      "cliproxy-codex-77bf18ea",
      "codex",
      { accountKey: "codex:77bf18ea", credentialName: "codex-77bf18ea-a@example.com.json" },
    );
    assert.equal(snapshot.error, null);
    assert.deepEqual(snapshot.accounts, ["a@example.com"]);
    assert.equal(snapshot.observedAt, "2026-11-18T08:00:00.000Z");
    assert.equal(snapshot.windows.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("额度同身份并发：同账号与同渠道各只打一次管理面，不同身份互不合并", async () => {
  const { root, layout } = await setupLayout();
  try {
    let calls = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchImpl = (async () => {
      calls += 1;
      await gate;
      return jsonResponse({ files: [] });
    }) as typeof fetch;
    const account = {
      accountKey: "codex:77bf18ea",
      credentialName: "codex-77bf18ea-a@example.com.json",
    };
    const context = { layout, port: 18317, fetchImpl };
    const firstAccount = fetchCliProxyQuota(context, "p-account", "codex", account);
    const secondAccount = fetchCliProxyQuota(context, "p-account", "codex", account);
    const firstChannel = fetchCliProxyQuota(context, "p-channel", "codex");
    const secondChannel = fetchCliProxyQuota(context, "p-channel", "codex");
    // 两次合并需等身份键登记完成后再释放闸门；提前释放会让第二次调用错过合并窗口。
    for (let i = 0; i < 10; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    assert.equal(calls, 2, "同账号与同渠道应各只发一次管理面请求");
    release();
    const [snapshotAccountA, snapshotAccountB, snapshotChannelA, snapshotChannelB] =
      await Promise.all([firstAccount, secondAccount, firstChannel, secondChannel]);
    assert.equal(snapshotAccountA.error, "not-logged-in");
    assert.deepEqual(snapshotAccountB, snapshotAccountA);
    assert.deepEqual(snapshotChannelB, snapshotChannelA);
    assert.equal(calls, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
