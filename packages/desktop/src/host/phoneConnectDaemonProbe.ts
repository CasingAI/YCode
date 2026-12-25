/** daemon 就绪探测：status ping 与等待端点就绪（轮询）。 */
import type { PhoneConnectDaemonPorts } from "./phoneConnectPorts.js";
import { hostCommand } from "./phoneConnectServiceMethods.js";

/** daemon 就绪等待：stream.json 出现且 status ping 通的上限。 */
const DAEMON_READY_TIMEOUT_MS = 15_000;
/** 轮询间隔。 */
const DAEMON_READY_POLL_MS = 100;

export async function pingPhoneConnectDaemon(
  ports: PhoneConnectDaemonPorts,
): Promise<boolean> {
  try {
    const reply = await ports.sendCommand(hostCommand("status"), 2_000);
    return reply.ok === true;
  } catch {
    return false;
  }
}

export async function waitForPhoneConnectDaemon(
  ports: PhoneConnectDaemonPorts,
  isDisposed: () => boolean,
): Promise<boolean> {
  const deadline = Date.now() + DAEMON_READY_TIMEOUT_MS;
  while (!isDisposed() && Date.now() < deadline) {
    if (await pingPhoneConnectDaemon(ports)) return true;
    await new Promise((resolve) => setTimeout(resolve, DAEMON_READY_POLL_MS));
  }
  return false;
}
