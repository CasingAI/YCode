// phone-connect control client: talks to a local `mcl mirror-serve` daemon
// over its loopback control endpoint (one JSON line in, one JSON line out).
//
// Endpoint discovery (mirrors the fork's mc_core::paths::config_dir()):
//   Windows: %APPDATA%\mcl\mirror-serve\control.json  { port, token }
//   Unix:    ~/.config/mcl/mirror-serve/control.sock
// On Windows the first line over TCP must be the raw token; Unix socket
// connections are trusted by filesystem permissions.

import { connect } from "node:net";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { readFile } from "node:fs/promises";

const CONTROL_TIMEOUT_MS = 15_000;

/** Resolves the control endpoint file path for the current platform. */
function endpointPath() {
  if (platform() === "win32") {
    const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
    return join(appData, "mcl", "mirror-serve", "control.json");
  }
  return join(homedir(), ".config", "mcl", "mirror-serve", "control.sock");
}

/**
 * Sends one command to the daemon and resolves its JSON reply.
 * @param {Record<string, unknown>} command
 * @returns {Promise<Record<string, unknown>>}
 */
export function sendCommand(command) {
  return new Promise((resolve, reject) => {
    const path = endpointPath();
    const timeout = setTimeout(() => {
      client.destroy();
      reject(new Error(`mirror-serve did not answer within ${CONTROL_TIMEOUT_MS}ms`));
    }, CONTROL_TIMEOUT_MS);

    const fail = (error) => {
      clearTimeout(timeout);
      reject(new Error(`cannot reach mirror-serve (${path}): ${error.message}`));
    };

    const client = platform() === "win32" ? connect({ port: 0, host: "127.0.0.1" }) : connect(path);
    client.on("error", fail);

    // The port/token pair is read before dialing on Windows.
    const setup = platform() === "win32"
      ? readFile(path, "utf8").then((text) => {
          const endpoint = JSON.parse(text);
          client.port = endpoint.port;
          client.host = "127.0.0.1";
          client.connect(client.port, client.host);
          return endpoint;
        })
      : Promise.resolve(null);

    let buffer = "";
    const onLine = (line) => {
      if (!line.trim()) return;
      try {
        const reply = JSON.parse(line);
        clearTimeout(timeout);
        client.destroy();
        resolve(reply);
      } catch (error) {
        clearTimeout(timeout);
        client.destroy();
        reject(new Error(`mirror-serve sent invalid JSON: ${error.message}`));
      }
    };

    client.on("connect", () => {
      setup
        .then((endpoint) => {
          const payload =
            (platform() === "win32" && endpoint ? `${endpoint.token}\n` : "") +
            `${JSON.stringify(command)}\n`;
          client.write(payload);
        })
        .catch(fail);
    });
    client.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline >= 0) onLine(buffer.slice(0, newline));
    });
  });
}

/** Daemon + session state (`status` command). */
export function status() {
  return sendCommand({ command: "status" });
}

/** Starts the mirror session against `peer` ("ip:port"). */
export function mirrorStart(peer) {
  return sendCommand({ command: "mirror-start", peer });
}

/** Stops the mirror session. */
export function mirrorStop() {
  return sendCommand({ command: "mirror-stop" });
}

/** One injected input action; coordinates are phone pixel coordinates. */
export function input(action) {
  return sendCommand({ command: "input", ...action });
}

export const tap = (x, y) => input({ kind: "tap", x, y });
export const swipe = (x1, y1, x2, y2, ms = 300) =>
  input({ kind: "swipe", x1, y1, x2, y2, ms });
export const longPress = (x, y, ms = 800) => input({ kind: "long-press", x, y, ms });
export const typeText = (text) => input({ kind: "text", text });
export const pressKey = (code) => input({ kind: "key", code });
export const nav = (which) => input({ kind: "nav", which });

/** Writes the newest decoded frame as PNG to `path` (or dumps the GOP as .h264). */
export function screenshot(path) {
  return sendCommand({ command: "screenshot", path });
}

/** Opens an app by package name on the phone's virtual display. */
export function startApp(packageName) {
  return sendCommand({ command: "start-app", package: packageName });
}

/** Lists the phone's recent apps (requires the Xiaomi account certificate). */
export function recentApps() {
  return sendCommand({ command: "recent-apps" });
}

/** Asks the phone for a fresh keyframe. */
export function requestIdr() {
  return sendCommand({ command: "request-idr" });
}
