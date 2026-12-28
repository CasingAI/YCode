/**
 * phone-connect 桌面 Host 的 service 命令方法：设备列表、会话开关、输入注入与
 * 租约控制。状态刷新、daemon 生命周期与登录仍由 `phoneConnectService` 持有。
 */
import {
  IPhoneConnectService,
  type PhoneConnectErrorCode,
  type PhoneConnectInputAction,
  type PhoneConnectStatus,
  type PhoneConnectStreamTargetConfig,
} from "@zcode/services";
import {
  PHONE_CONNECT_HOST_CLIENT,
  decodeDevicesReply,
  encodeInputCommand,
  type ControlReply,
} from "@zcode/services/node";
import { sortDevicesBySameAccount, toContractDevice } from "./phoneConnectDevices.js";
import type { PhoneConnectDaemonPorts } from "./phoneConnectPorts.js";

/** control 命令超时（daemon 侧同款上限）。 */
const COMMAND_TIMEOUT_MS = 15_000;
/** 应用画面参数可能包含新连接协商和回滚重试，给足等待时间。 */
const APPLY_STREAM_CONFIG_TIMEOUT_MS = 25_000;

/** 所有发往 daemon 的控制命令都带固定客户端 id（控制权租约归属桌面 Host）。 */
export function hostCommand(command: string, fields: Record<string, unknown> = {}): string {
  return JSON.stringify({ command, client: PHONE_CONNECT_HOST_CLIENT, ...fields });
}

/** daemon 拒绝命令时的错误码投影：租约被占（busy）独立成码，其余为命令失败。 */
export function replyErrorCode(reply: ControlReply): PhoneConnectErrorCode {
  return reply.error === "busy" ? "busy" : "command-failed";
}

export interface PhoneConnectServiceMethodsDeps {
  ports: PhoneConnectDaemonPorts;
  getStatus(): PhoneConnectStatus;
  ensureDaemon(): Promise<PhoneConnectStatus>;
  runCommand(commandLine: string): Promise<void>;
  refreshFromDaemon(): Promise<PhoneConnectStatus>;
  fail(code: PhoneConnectErrorCode, error: string): PhoneConnectStatus;
  bumpStateEpoch(): void;
  isDisposed(): boolean;
  getCachedUidHash(): string | undefined;
  stream: {
    open(subscriptionId?: string): Promise<void>;
    close(subscriptionId?: string): Promise<void>;
  };
}

export type PhoneConnectServiceMethods = Pick<
  IPhoneConnectService,
  | "getStatus"
  | "ensureDaemon"
  | "listDevices"
  | "startMirror"
  | "applyStreamConfig"
  | "resetStreamConfig"
  | "input"
  | "releaseControl"
  | "revokeSandboxControl"
  | "requestIdr"
  | "openStream"
  | "closeStream"
>;

export function createPhoneConnectServiceMethods(
  deps: PhoneConnectServiceMethodsDeps,
): PhoneConnectServiceMethods {
  const { ports } = deps;
  return {
    getStatus: () => Promise.resolve(deps.getStatus()),
    ensureDaemon: () => deps.ensureDaemon(),
    async listDevices() {
      const ensured = await deps.ensureDaemon();
      // 同 runCommand：daemon 未就绪时抛真实根因，不让 sendCommand 的
      // "端点文件不存在"掩盖 binary-missing / 启动超时。
      if (ensured.state !== "running") {
        throw new Error(ensured.error ?? "mirror-serve daemon 未运行");
      }
      const reply = await ports.sendCommand(hostCommand("devices"), COMMAND_TIMEOUT_MS);
      if (reply.ok !== true) {
        const detail = typeof reply.error === "string" ? reply.error : "daemon 拒绝了命令";
        deps.fail(replyErrorCode(reply), detail);
        throw new Error(detail);
      }
      // sameAccount 比对 + 同账号优先排序（稳定：同组内保持发现顺序）。
      const uidHash = deps.getCachedUidHash();
      return sortDevicesBySameAccount(
        decodeDevicesReply(reply).map((device) => toContractDevice(device, uidHash)),
      );
    },
    async startMirror(target: string) {
      // target 透传给 daemon：did:/name: 由 daemon 在发现快照里解析，ip:port 直连。
      await deps.runCommand(hostCommand("mirror-start", { peer: target }));
      // 会话协商需要几百毫秒到数秒；立即刷新一次，后续 meta 事件继续推进 streaming。
      return deps.getStatus();
    },
    async applyStreamConfig(config: PhoneConnectStreamTargetConfig) {
      if (deps.isDisposed()) return deps.getStatus();
      const ensured = await deps.ensureDaemon();
      if (ensured.state !== "running") {
        throw new Error(ensured.error ?? "mirror-serve daemon 未运行");
      }
      deps.bumpStateEpoch();
      let reply: ControlReply;
      try {
        reply = await ports.sendCommand(
          hostCommand("apply-stream-config", {
            width: config.width,
            height: config.height,
            bitrate_kbps: config.bitrateKbps,
            codec: config.codec,
            fps: config.fps,
          }),
          APPLY_STREAM_CONFIG_TIMEOUT_MS,
        );
      } catch (cause: unknown) {
        await deps.refreshFromDaemon();
        throw new Error(cause instanceof Error ? cause.message : String(cause));
      }
      if (reply.ok !== true) {
        // 应用失败时 daemon 已恢复旧参数；先刷新让界面看到恢复后的状态，
        // 不把整个会话投影成错误态（投屏画面和 AI 控制都不应因调试参数失败中断）。
        const next = await deps.refreshFromDaemon();
        const restoredError = next.streamConfig?.error;
        throw new Error(
          restoredError && restoredError !== ""
            ? restoredError
            : typeof reply.error === "string" && reply.error !== ""
              ? reply.error
              : "daemon 拒绝了画面参数",
        );
      }
      return deps.refreshFromDaemon();
    },
    async resetStreamConfig() {
      if (deps.isDisposed()) return deps.getStatus();
      const ensured = await deps.ensureDaemon();
      if (ensured.state !== "running") {
        throw new Error(ensured.error ?? "mirror-serve daemon 未运行");
      }
      deps.bumpStateEpoch();
      let reply: ControlReply;
      try {
        reply = await ports.sendCommand(
          hostCommand("reset-stream-config"),
          APPLY_STREAM_CONFIG_TIMEOUT_MS,
        );
      } catch (cause: unknown) {
        await deps.refreshFromDaemon();
        throw new Error(cause instanceof Error ? cause.message : String(cause));
      }
      if (reply.ok !== true) {
        // 恢复默认失败同样不改写会话投影：投屏和 AI 控制不能被调试参数操作打断，
        // 先刷新获取 daemon 恢复后的状态，再把明确错误抛给调用方。
        const next = await deps.refreshFromDaemon();
        const detail = typeof reply.error === "string" ? reply.error : "";
        throw new Error(
          detail !== ""
            ? detail
            : next.streamConfig?.error !== undefined && next.streamConfig.error !== null
              ? next.streamConfig.error
              : "daemon 拒绝了恢复默认画面参数",
        );
      }
      return deps.refreshFromDaemon();
    },
    async input(action: PhoneConnectInputAction) {
      // 注入是高频操作（每次 tap/swipe 一条命令）：不 ensureDaemon（投屏中
      // daemon 必然在跑；未起时 sendCommand 自报「daemon 未运行」），也不
      // 刷新 status——注入不改变会话/流事实，而每次刷新 publish 都会推动
      // UI 解码器 reconfigure（丢 delta 帧直到下一个 IDR），表现为每点一下
      // 画面冻结/跳变。失败同样不改写状态投影：单次注入被拒不是会话事实
      // （改了 status 会把徽章翻成「异常」），只抛给调用方展示临时错误横幅；
      // 进程/会话真的没了由 daemon 退出回调与 Stopped 事件归零流投影。
      let reply: ControlReply;
      try {
        reply = await ports.sendCommand(
          encodeInputCommand(action, PHONE_CONNECT_HOST_CLIENT),
          COMMAND_TIMEOUT_MS,
        );
      } catch (cause: unknown) {
        throw new Error(cause instanceof Error ? cause.message : String(cause));
      }
      if (reply.ok !== true) {
        if (reply.error === "busy") {
          const owner = reply.owner;
          const ownerClient =
            typeof owner === "object" &&
            owner !== null &&
            typeof (owner as { client?: unknown }).client === "string"
              ? (owner as { client: string }).client
              : undefined;
          throw new Error(
            ownerClient !== undefined && ownerClient !== PHONE_CONNECT_HOST_CLIENT
              ? `控制权属于 ${ownerClient}（busy）`
              : "控制权不在本窗口（busy）",
          );
        }
        throw new Error(typeof reply.error === "string" ? reply.error : "daemon 拒绝了命令");
      }
    },
    async releaseControl() {
      if (deps.isDisposed()) return;
      deps.bumpStateEpoch();
      let reply: ControlReply;
      try {
        reply = await ports.sendCommand(hostCommand("lease-release"), COMMAND_TIMEOUT_MS);
      } catch (cause: unknown) {
        throw new Error(cause instanceof Error ? cause.message : String(cause));
      }
      if (reply.ok !== true) {
        if (reply.error === "busy") {
          throw new Error("控制权不在本窗口（busy）");
        }
        throw new Error(typeof reply.error === "string" ? reply.error : "daemon 拒绝了命令");
      }
      await deps.refreshFromDaemon();
    },
    async revokeSandboxControl(sessionId: string) {
      if (deps.isDisposed()) return;
      const ownerClient = `sandbox-${sessionId}`;
      // 归属不符（已被 AI 释放或被他人接管）时夺权目的已达成，直接返回；
      // 不发命令也不用报错——用户关 Tab 关心的是「AI 停手」，不是回执。
      if (deps.getStatus().controlOwner !== ownerClient) return;
      deps.bumpStateEpoch();
      let reply: ControlReply;
      try {
        // 以 AI 会话名义发 lease-release：daemon 的客户端身份是自报字符串
        // （规格「AI 操作手机侧边 Tab」），无需 daemon 改动即可夺回。
        reply = await ports.sendCommand(
          JSON.stringify({ command: "lease-release", client: ownerClient }),
          COMMAND_TIMEOUT_MS,
        );
      } catch (cause: unknown) {
        throw new Error(cause instanceof Error ? cause.message : String(cause));
      }
      if (reply.ok !== true && reply.error === "busy") {
        // 校验后到命令执行之间归属恰好易主（AI 自行释放/他人接管）：
        // 同样视为已达成，随后的刷新把真实归属发布给 UI。
      } else if (reply.ok !== true) {
        throw new Error(typeof reply.error === "string" ? reply.error : "daemon 拒绝了命令");
      }
      await deps.refreshFromDaemon();
    },
    async requestIdr() {
      if (deps.isDisposed()) return;
      try {
        await ports.sendCommand(hostCommand("request-idr"), COMMAND_TIMEOUT_MS);
      } catch {
        // 解码器重同步用的兜底请求：失败不抛错也不改写状态。
      }
    },
    openStream: (subscriptionId?: string) => deps.stream.open(subscriptionId),
    closeStream: (subscriptionId?: string) => deps.stream.close(subscriptionId),
  };
}
