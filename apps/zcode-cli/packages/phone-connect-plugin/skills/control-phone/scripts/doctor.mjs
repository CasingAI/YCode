// phone-connect doctor: verifies the local mirror-serve installation is
// reachable and reports which capabilities are usable right now.
//
// Checks (in order):
//  1. control endpoint file exists (daemon installed / running at least once)
//  2. control endpoint answers `status`
//  3. a mirror session is attached (streaming or at least connected)

import { access, readFile } from "node:fs/promises";
import { connect } from "node:net";
import { homedir, platform } from "node:os";
import { join } from "node:path";

const CONTROL_TIMEOUT_MS = 15_000;

function endpointPath() {
  if (platform() === "win32") {
    const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
    return join(appData, "mcl", "mirror-serve", "control.json");
  }
  return join(homedir(), ".config", "mcl", "mirror-serve", "control.sock");
}

async function sendStatus(command) {
  const path = endpointPath();
  const isWindows = platform() === "win32";
  const endpoint = isWindows ? JSON.parse(await readFile(path, "utf8")) : undefined;
  return new Promise((resolve, reject) => {
    const client = isWindows
      ? connect({ host: "127.0.0.1", port: endpoint.port })
      : connect(path);
    let settled = false;
    let buffer = "";
    const finish = (error, reply) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      client.destroy();
      if (error) reject(error);
      else resolve(reply);
    };
    const timeout = setTimeout(() => {
      finish(new Error(`mirror-serve did not answer within ${CONTROL_TIMEOUT_MS}ms`));
    }, CONTROL_TIMEOUT_MS);
    client.on("error", (error) => {
      finish(new Error(`cannot reach mirror-serve (${path}): ${error.message}`));
    });
    client.on("connect", () => {
      const token = isWindows && endpoint ? `${endpoint.token}\n` : "";
      client.write(`${token}${JSON.stringify(command)}\n`);
    });
    client.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      try {
        finish(null, JSON.parse(buffer.slice(0, newline)));
      } catch (error) {
        finish(new Error(`mirror-serve sent invalid JSON: ${error.message}`));
      }
    });
  });
}

async function main() {
  const path = endpointPath();
  try {
    await access(path);
  } catch {
    console.log(`[phone-connect] 未找到 mirror-serve 端点文件：${path}`);
    console.log("  → 请先安装并启动 mcl mirror-serve（fork 产物），或运行 `mcl mirror-serve`。");
    process.exitCode = 1;
    return;
  }
  try {
    const reply = await sendStatus({ command: "status" });
    if (reply.ok !== true) {
      console.log(`[phone-connect] status 失败：${reply.error ?? "unknown error"}`);
      process.exitCode = 1;
      return;
    }
    const stream = reply.stream ?? {};
    console.log(`[phone-connect] daemon 在线：session=${reply.running ? "运行中" : "空闲"}`);
    console.log(
      `  流：${stream.codec ?? "?"} ${stream.width ?? 0}x${stream.height ?? 0}，缓冲 ${stream.frames ?? 0} 帧`,
    );
    if (!reply.running) {
      console.log("  → 尚未连接手机；先通过面板或 `mirror-start` 打开投屏会话。");
    }
  } catch (error) {
    console.log(`[phone-connect] 无法连接 control 端点：${error.message}`);
    process.exitCode = 1;
  }
}

await main();
