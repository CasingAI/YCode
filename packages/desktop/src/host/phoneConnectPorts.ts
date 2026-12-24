/**
 * phone-connect daemon 端口（loopback TCP / 子进程）：生产实现落在
 * `@zcode/services/node`，测试注入内存替身。与 runtime 拆开以控制文件长度。
 */
import { connect } from "node:net";
import {
  commandDaemon,
  readControlEndpoint,
  readStreamPort,
  removeStaleEndpoints,
  runMclCommand,
  spawnLoginProcess,
  spawnMirrorServeDaemon,
  type ControlEndpoint,
  type ControlReply,
  type MclCommandResult,
  type MclLoginProcess,
  type MirrorServeDaemon,
} from "@zcode/services/node";

/** stream watcher 的最小 socket 面（node:net.Socket 天然满足，测试注入替身）。 */
export interface PhoneConnectStreamSocket {
  on(event: "data", listener: (chunk: Uint8Array) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  on(event: "error", listener: (cause: Error) => void): unknown;
  destroy(): void;
}

/**
 * daemonClient 的注入端口；生产实现走 `@zcode/services/node`，测试注入内存替身。
 */
export interface PhoneConnectDaemonPorts {
  readControlEndpoint(): Promise<ControlEndpoint | null>;
  readStreamPort(): Promise<number | null>;
  removeStaleEndpoints(): Promise<void>;
  sendCommand(commandLine: string, timeoutMs?: number): Promise<ControlReply>;
  spawnDaemon(binaryPath: string): MirrorServeDaemon;
  openStreamSocket(port: number): Promise<PhoneConnectStreamSocket>;
  /** 非交互 mcl 子命令（账号探测）；生产实现 spawn 真实进程，测试注入替身。 */
  runMclCommand(binaryPath: string, args: string[], timeoutMs?: number): Promise<MclCommandResult>;
  /** `mcl login` 扫码登录进程；生产实现 spawn 真实进程，测试注入替身。 */
  spawnLogin(binaryPath: string): MclLoginProcess;
}

/** 生产端口：全部落在 daemonClient（loopback TCP / Unix socket / 子进程）。 */
export function createNodeDaemonPorts(): PhoneConnectDaemonPorts {
  return {
    readControlEndpoint: () => readControlEndpoint(),
    readStreamPort: () => readStreamPort(),
    removeStaleEndpoints: () => removeStaleEndpoints(),
    // commandDaemon = 读端点文件 + 一连接一命令；端点缺失时它报"daemon 未运行"。
    sendCommand: (commandLine, timeoutMs) => commandDaemon(commandLine, timeoutMs),
    spawnDaemon: (binaryPath) => spawnMirrorServeDaemon(binaryPath),
    runMclCommand: (binaryPath, args, timeoutMs) => runMclCommand(binaryPath, args, timeoutMs),
    spawnLogin: (binaryPath) => spawnLoginProcess(binaryPath),
    openStreamSocket: (port) =>
      new Promise((resolve, reject) => {
        const socket = connect({ host: "127.0.0.1", port });
        socket.once("connect", () => resolve(socket));
        socket.once("error", reject);
      }),
  };
}
