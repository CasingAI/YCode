import assert from "node:assert/strict";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { verifyNamedPublicUrlReachability } from "../src/host/mobileRemoteControlPublicReachability.js";

interface TestServer {
  url: string;
  close: () => Promise<void>;
}

function startServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<TestServer> {
  const server = createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise((closeResolve) => {
            server.close(() => closeResolve());
          }),
      });
    });
  });
}

const ycodeHandler = (_request: IncomingMessage, response: ServerResponse): void => {
  response.writeHead(401, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify({ error: "Unauthorized" }));
};

describe("verifyNamedPublicUrlReachability", () => {
  it("公网地址返回本机远控的 401 JSON 指纹时校验通过", async () => {
    const server = await startServer(ycodeHandler);
    try {
      assert.equal(
        await verifyNamedPublicUrlReachability({
          publicUrl: server.url,
          localPort: 58059,
          retryDelayMs: 5,
        }),
        undefined,
      );
    } finally {
      await server.close();
    }
  });

  it("公网地址返回别的网站（如 200 HTML）时立即报不是本机 YCode，并给出端口指引", async () => {
    const server = await startServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end("<!doctype html><title>YCode website</title>");
    });
    try {
      const error = await verifyNamedPublicUrlReachability({
        publicUrl: server.url,
        localPort: 58059,
        retryDelayMs: 5,
      });
      assert.match(error ?? "", /不是本机 YCode/);
      assert.match(error ?? "", /Public Hostname/);
      assert.match(error ?? "", /127\.0\.0\.1:58059/);
    } finally {
      await server.close();
    }
  });

  it("隧道刚注册时边缘 5xx 会重试，后续转回本机仍可校验通过", async () => {
    let attempts = 0;
    const server = await startServer((_request, response) => {
      attempts += 1;
      if (attempts < 3) {
        response.writeHead(530, { "content-type": "text/html" });
        response.end("error 1033");
        return;
      }
      response.writeHead(401, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: "Unauthorized" }));
    });
    try {
      assert.equal(
        await verifyNamedPublicUrlReachability({
          publicUrl: server.url,
          localPort: 58059,
          retryDelayMs: 5,
          maxAttempts: 3,
        }),
        undefined,
      );
      assert.equal(attempts, 3);
    } finally {
      await server.close();
    }
  });

  it("公网地址完全不可达时报无法访问并给出检查指引", async () => {
    const server = await startServer(ycodeHandler);
    const closedUrl = server.url;
    await server.close();
    const error = await verifyNamedPublicUrlReachability({
      publicUrl: closedUrl,
      localPort: 58059,
      retryDelayMs: 5,
      maxAttempts: 2,
    });
    assert.match(error ?? "", /无法通过公网地址/);
    assert.match(error ?? "", /Public Hostname/);
    assert.match(error ?? "", /127\.0\.0\.1:58059/);
  });

  it("已取消的信号不再发起探测", async () => {
    const server = await startServer(ycodeHandler);
    try {
      const abort = new AbortController();
      abort.abort();
      assert.equal(
        await verifyNamedPublicUrlReachability({
          publicUrl: server.url,
          localPort: 58059,
          signal: abort.signal,
        }),
        undefined,
      );
    } finally {
      await server.close();
    }
  });
});
