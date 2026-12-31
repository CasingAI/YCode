// ============================================================
// JSVM 手机控制主线程宿主（每会话一份）
// ============================================================
// 职责：固定 client = sandbox-<sessionId>，向 daemon 获取/释放控制权租约、
// 租约心跳、把 pointer 坐标托管为不透明句柄（TTL + 分辨率绑定），并把
// guest 动作编排成 daemon 命令序列（input → 真新帧屏障 capture）。
// 租约/指针坐标/分辨率的唯一权威仍是 daemon；本文件不持有投屏流。

import { randomBytes } from "node:crypto";
import type { SessionId } from "@zcode/contracts";
import { SandboxHostError, sandboxHostErrorInfo } from "./host-args.js";
import type {
  EnsurePhoneDaemonResult,
  PhoneControlReply,
  PhoneDaemonEnsurer,
} from "./phone-daemon-client.js";
import {
  PhoneDaemonClientError,
  ensurePhoneDaemonRunning,
  sendPhoneCommand,
} from "./phone-daemon-client.js";
import { startPhoneInstallServer } from "./phone-install-server.js";

const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;
const DEFAULT_POINTER_TTL_MS = 60_000;
const DEFAULT_RESOLUTION_TIMEOUT_MS = 5_000;
const DEFAULT_RESOLUTION_POLL_MS = 100;
const POINTER_TOKEN_HEX_BYTES = 16;
const PHONE_INPUT_MAX_DURATION_MS = 2_000;
// WFD 流码率上限可调范围（与 daemon 侧 STREAM_MAX_BITRATE_BPS_RANGE 同口径）。
const STREAM_MAX_BITRATE_MIN_BPS = 1_000_000;
const STREAM_MAX_BITRATE_MAX_BPS = 8_000_000;
// 卡死强重启后本地租约失效的分类文本：与手机侧投屏断开同属可自动重取口径。
const DAEMON_RESTART_LEASE_DETAIL = "手机互联服务卡死后已自动重启，原控制权已失效";

const KEY_CODES: Record<string, number> = {
  enter: 66,
  backspace: 67,
  delete: 112,
  "dpad-up": 19,
  "dpad-down": 20,
  "dpad-left": 21,
  "dpad-right": 22,
  "dpad-center": 23,
};

const NAV_MAP: Record<string, string> = {
  home: "home",
  back: "back",
  recents: "menu",
};

export type SandboxPhoneFreshness = boolean;

export interface SandboxPhoneImage {
  png_b64: string;
  width: number;
  height: number;
}

export interface SandboxPhoneActionImageResult {
  image: SandboxPhoneImage;
  fresh: SandboxPhoneFreshness;
}

export interface SandboxPhoneMoveResult {
  image: SandboxPhoneImage;
  position: string;
}

export interface SandboxPhoneNotification {
  package: string;
  app_name: string;
  key: string;
  id: number;
  title: string;
  text: string;
  sub_text: string;
  big_text: string;
  post_time: number;
  when: number;
  clearable: boolean;
}

export interface SandboxPhoneNotificationsResult {
  notifications: SandboxPhoneNotification[];
  total: number;
}

export interface SandboxPhoneNotificationSkipped {
  key: string;
  package: string;
  reason: string;
}

export interface SandboxPhoneClearNotificationsResult {
  cleared: number;
  skipped: SandboxPhoneNotificationSkipped[];
}

export interface SandboxPhoneDevice {
  hash: string;
  name: string;
  status: SandboxPhoneDeviceStatus;
  /** daemon 记忆中最近一次显式连接成功的时间（epoch ms）；从未连接过时缺省。 */
  lastConnectedMs?: number;
}

export interface SandboxPhoneHost {
  devices(): Promise<SandboxPhoneDevice[]>;
  open(hash: string): Promise<{ token: string; hash: string; name: string }>;
  action(token: string, method: string, args: unknown[]): Promise<Record<string, unknown>>;
  stop(token?: string): Promise<void>;
  listNotifications(options?: unknown): Promise<SandboxPhoneNotificationsResult>;
  clearNotifications(options: unknown): Promise<SandboxPhoneClearNotificationsResult>;
  installServer(): Promise<{ url: string }>;
  dispose(): void;
}

export type PhoneDaemonCommandSender = (
  command: Record<string, unknown>,
) => Promise<PhoneControlReply>;

export interface CreateSandboxPhoneHostOptions {
  sessionId: SessionId;
  /** 测试注入：替换 daemon 控制面调用（命令已带 client）。 */
  sendCommand?: PhoneDaemonCommandSender;
  /** 测试注入：替换 daemon 自动拉起（默认 ensurePhoneDaemonRunning）。 */
  ensureDaemon?: PhoneDaemonEnsurer;
  /** 测试注入：替换局域网安装服务启动（默认 startPhoneInstallServer）。 */
  installServer?: () => Promise<{ url: string }>;
  now?: () => number;
  heartbeatIntervalMs?: number;
  pointerTtlMs?: number;
  resolutionTimeoutMs?: number;
  resolutionPollMs?: number;
}

export type SandboxPhoneDeviceStatus = "online" | "standby" | "offline";

interface DeviceInfo {
  hash: string;
  did: string;
  name: string;
  status: SandboxPhoneDeviceStatus;
  lastConnectedMs?: number;
}

interface Resolution {
  width: number;
  height: number;
}

interface ActiveLease {
  token: string;
  hash: string;
  name: string;
}

interface PointerHandle {
  deviceHash: string;
  width: number;
  height: number;
  x: number;
  y: number;
  expiresAt: number;
}

type NormalizedClearOptions =
  | { scope: "key"; key: string }
  | { scope: "app"; package: string }
  | { scope: "all" };

export function createSandboxPhoneHost(options: CreateSandboxPhoneHostOptions): SandboxPhoneHost {
  const client = `sandbox-${String(options.sessionId)}`;
  const sendRaw: PhoneDaemonCommandSender =
    options.sendCommand ?? ((command) => sendPhoneCommand(command));
  const ensureDaemon: PhoneDaemonEnsurer =
    options.ensureDaemon ?? (() => ensurePhoneDaemonRunning());
  const startInstallServer = options.installServer ?? (() => startPhoneInstallServer());
  const now = options.now ?? Date.now;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const pointerTtlMs = options.pointerTtlMs ?? DEFAULT_POINTER_TTL_MS;
  const resolutionTimeoutMs = options.resolutionTimeoutMs ?? DEFAULT_RESOLUTION_TIMEOUT_MS;
  const resolutionPollMs = options.resolutionPollMs ?? DEFAULT_RESOLUTION_POLL_MS;

  let disposed = false;
  let lease: ActiveLease | undefined;
  // 租约丢失分类：非 undefined 表示本 client 的租约上次是因投屏会话停止被清
  // （值为手机侧给的原因文本），后续动作报 PHONE_MIRROR_DROPPED 允许自动重取；
  // undefined 表示夺权/释放/过期等，报 PHONE_NO_LEASE（规格：投屏会话断开区分报错）。
  let leaseLostMirrorDetail: string | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let lastResolution: Resolution | undefined;
  const handles = new Map<string, PointerHandle>();
  // open 串行化：新 open 立即推进 attempt 让旧的失效，但等旧 open 完成清理后
  // 再操作 daemon，避免两个 mirror-start/lease-release 交错释放新租约。
  let openAttempt = 0;
  let openTail: Promise<void> = Promise.resolve();
  // 租约代际：任何清空/重建租约都递增它，旧心跳回调据此放弃过期回复，
  // 避免卡死强重启恢复期间旧 status 回复误清刚恢复的租约。
  let leaseGeneration = 0;
  let leaseRecovery: Promise<void> | null = null;

  function hostError(code: string, message: string): SandboxHostError {
    return new SandboxHostError(code, message);
  }

  function ensureUsable(): void {
    if (disposed) {
      throw hostError("PHONE_HOST_DISPOSED", "手机控制宿主已销毁，请重新运行 JSVM 后重试。");
    }
  }

  /** 直接调用 daemon 控制面：错误归一但不触发自动拉起/重启。 */
  async function sendRawCommand(command: Record<string, unknown>): Promise<PhoneControlReply> {
    try {
      return await sendRaw({ ...command, client });
    } catch (error) {
      if (error instanceof SandboxHostError) throw error;
      const info = sandboxHostErrorInfo(error);
      if (info.code === "PHONE_DAEMON_UNAVAILABLE" || info.code === "PHONE_DAEMON_PROTOCOL") {
        throw new SandboxHostError(info.code, info.message, info.name);
      }
      throw hostError("PHONE_DAEMON_UNAVAILABLE", `手机互联通信失败：${info.message}`);
    }
  }

  function daemonRestartDroppedError(reason: string): SandboxHostError {
    return hostError(
      "PHONE_MIRROR_DROPPED",
      `手机互联服务卡死后已自动重启，但${reason}；原控制权已失效。这不是用户操作导致的：请重新获取控制权（重新运行 new Phone(设备哈希)）后继续任务，无需向用户确认；若反复失败，再向用户说明。`,
    );
  }

  /**
   * 确认卡死强重启后的整套恢复：清旧句柄/分辨率，用同一 client 重新获取
   * 同一手机的控制权，成功后保持原 guest token 并重启心跳；失败按
   * PHONE_MIRROR_DROPPED 收口（可重新 new Phone）。
   */
  function recoverLeaseAfterDaemonRestart(): Promise<void> {
    if (leaseRecovery) return leaseRecovery;
    const active = lease;
    if (!active) return Promise.resolve();
    const run = (async (): Promise<void> => {
      // 先作废旧心跳回调并清掉旧指针句柄/分辨率；旧 token 仍由 active 保留。
      leaseGeneration += 1;
      clearHeartbeat();
      handles.clear();
      lastResolution = undefined;
      const fail = (reason: string): never => {
        if (disposed || lease !== active) throw attemptInvalidatedError();
        clearLocalLease(DAEMON_RESTART_LEASE_DETAIL);
        throw daemonRestartDroppedError(reason);
      };
      try {
        const devicesReply = await sendRawCommand({ command: "devices" });
        if (disposed || lease !== active) throw attemptInvalidatedError();
        if (!devicesReply.ok) {
          return fail(`查询设备列表失败（${describeReplyFailure(devicesReply)}）`);
        }
        const device = parseDevicesReply(devicesReply).find((item) => item.hash === active.hash);
        if (!device) return fail("找不到原来的手机");
        if (device.status === "offline") return fail("原来的手机已离线");
        const reply = await sendRawCommand({
          command: "mirror-start",
          peer: `did:${device.did}`,
        });
        if (disposed || lease !== active) {
          if (reply.ok) {
            clearLocalLease();
            try {
              await sendRawCommand({ command: "lease-release" });
            } catch {
              // 释放失败由 daemon 的 TTL 收口。
            }
          }
          throw attemptInvalidatedError();
        }
        if (!reply.ok) {
          if (reply.error === "busy") {
            const owner = asRecord(reply.owner);
            const ownerClient = typeof owner?.client === "string" ? owner.client : undefined;
            if (ownerClient && ownerClient !== client) {
              clearLocalLease(DAEMON_RESTART_LEASE_DETAIL);
              throw hostError(
                "PHONE_BUSY",
                `手机正被其他客户端控制（${busyOwnerLabel(reply)}），请先在桌面端手机互联面板释放控制权或稍后再试。`,
              );
            }
            return fail("重新获取控制权时被占用");
          }
          return fail(`重新获取控制权失败（${describeReplyFailure(reply)}）`);
        }
        // 恢复成功：沿用原 guest token，重启心跳并清除上一次的租约丢失分类。
        leaseGeneration += 1;
        lease = { token: active.token, hash: active.hash, name: device.name };
        leaseLostMirrorDetail = undefined;
        startHeartbeat();
      } catch (error) {
        if (
          error instanceof SandboxHostError &&
          (error.code === "PHONE_MIRROR_DROPPED" ||
            error.code === "PHONE_BUSY" ||
            error.code === "PHONE_HOST_DISPOSED")
        ) {
          throw error;
        }
        if (disposed || lease !== active) throw attemptInvalidatedError();
        clearLocalLease(DAEMON_RESTART_LEASE_DETAIL);
        const info = sandboxHostErrorInfo(error);
        throw daemonRestartDroppedError(`重新获取控制权失败（${info.message}）`);
      }
    })();
    leaseRecovery = run.finally(() => {
      leaseRecovery = null;
    });
    return leaseRecovery;
  }

  /** guest 动作路径：服务未运行时先自动拉起/重启，再把原命令重试一次（规格「daemon 自动拉起」）。 */
  async function send(
    command: Record<string, unknown>,
    sendOptions: { allowLeaseReset?: boolean } = {},
  ): Promise<PhoneControlReply> {
    const attempt = (): Promise<PhoneControlReply> => sendRawCommand(command);
    try {
      return await attempt();
    } catch (error) {
      // PROTOCOL 说明 daemon 已应答但回复异常，重启解决不了，原样上抛。
      if (!(error instanceof SandboxHostError) || error.code !== "PHONE_DAEMON_UNAVAILABLE") {
        throw error;
      }
      let ensured: EnsurePhoneDaemonResult;
      try {
        ensured = await ensureDaemon();
      } catch (ensureError) {
        if (
          ensureError instanceof PhoneDaemonClientError &&
          ensureError.daemonTerminated &&
          lease !== undefined
        ) {
          // 旧 daemon 已被强重启流程终止但新实例未就绪：旧租约已随进程消失，
          // 清本地状态并按投屏断开口径报告，允许模型重新 new Phone 获取控制权。
          clearLocalLease(DAEMON_RESTART_LEASE_DETAIL);
          const info = sandboxHostErrorInfo(ensureError);
          throw daemonRestartDroppedError(`新服务未能就绪（${info.message}）`);
        }
        const info = sandboxHostErrorInfo(ensureError);
        throw new SandboxHostError("PHONE_DAEMON_UNAVAILABLE", info.message, info.name);
      }
      if (ensured === "restarted") {
        // 卡死强重启属于故障自愈，不属于用户夺权：持有租约时自动恢复同一手机
        // 的控制权并重试原命令；无租约（如 devices 查询）直接重试。
        if (lease !== undefined) {
          await recoverLeaseAfterDaemonRestart();
        } else if (leaseRecovery) {
          await leaseRecovery;
        }
        return await attempt();
      }
      // 其他并发动作正在执行重启恢复时等待其完成，避免抢在恢复前触达新 daemon。
      if (leaseRecovery) await leaseRecovery;
      if (ensured === "spawned" && lease !== undefined) {
        // daemon 被重新拉起：旧租约在新 daemon 里必然不存在，按控制权被释放
        // 收口（规格：夺权后不自动重抢，由模型先向用户说明并确认）。
        clearLocalLease();
        // 通知读写本就不依赖租约；重启服务只清掉失效的本地租约，不阻断本次调用。
        if (!sendOptions.allowLeaseReset) {
          throw hostError(
            "PHONE_NO_LEASE",
            "手机互联服务被重新启动，原控制权已失效。不要自动重新获取控制权；请先向用户说明情况，经确认后再继续操作手机。",
          );
        }
      }
      return await attempt();
    }
  }

  function busyOwnerLabel(reply: PhoneControlReply): string {
    const owner = asRecord(reply.owner);
    const ownerClient = typeof owner?.client === "string" ? owner.client : undefined;
    if (!ownerClient || ownerClient.length === 0) return "其他客户端";
    // 其他 AI 会话的 client 形如 sandbox-<sessionId>：写成会话引用链接，用户点击可跳到占用会话。
    // 桌面端等其他控制方保留原 client 标识，不生成无法定位的链接。
    const sandboxPrefix = "sandbox-";
    if (ownerClient.startsWith(sandboxPrefix)) {
      const ownerSessionId = ownerClient.slice(sandboxPrefix.length);
      if (/^sess_[^\s/?#]+$/.test(ownerSessionId)) {
        return `[${ownerSessionId}](ycode://session/open?sessionId=${encodeURIComponent(ownerSessionId)})`;
      }
    }
    return ownerClient;
  }

  /** daemon 在租约被清时下发的 `released` 记录：属于本 client 的投屏停止 → 返回原因文本。 */
  function releasedMirrorDetail(reply: PhoneControlReply): string | undefined {
    const released = asRecord(reply.released);
    const ownerClient = typeof released?.client === "string" ? released.client : undefined;
    if (ownerClient !== client || released?.reason !== "mirror_stopped") return undefined;
    return typeof released.detail === "string" ? released.detail : "";
  }

  function mirrorDroppedError(detail: string): SandboxHostError {
    const cause = detail.length > 0 ? `（原因：${detail}）` : "";
    return hostError(
      "PHONE_MIRROR_DROPPED",
      `手机投屏会话已断开${cause}，控制权随之失效。这不是用户操作导致的：请重新获取控制权（重新运行 new Phone(设备哈希)）后继续任务，无需向用户确认；若反复断开或重新获取失败，再向用户说明。`,
    );
  }

  function describeReplyFailure(reply: PhoneControlReply): string {
    return typeof reply.error === "string"
      ? reply.error
      : typeof reply.message === "string"
        ? reply.message
        : "unknown error";
  }

  function replyError(reply: PhoneControlReply, command: string): SandboxHostError {
    if (reply.error === "busy") {
      const owner = asRecord(reply.owner);
      const ownerClient = typeof owner?.client === "string" ? owner.client : undefined;
      if (ownerClient && ownerClient !== client) {
        return hostError(
          "PHONE_BUSY",
          `手机正被其他客户端控制（${busyOwnerLabel(reply)}），请先在桌面端手机互联面板释放控制权或稍后再试。`,
        );
      }
      const mirrorDetail = releasedMirrorDetail(reply);
      if (mirrorDetail !== undefined) {
        return mirrorDroppedError(mirrorDetail);
      }
      return hostError(
        "PHONE_NO_LEASE",
        "手机控制权已失效（可能已过期或被释放，也可能是用户夺回了控制权）。不要自动重新获取控制权；请先向用户说明并经确认后再继续操作手机。",
      );
    }
    const detail = describeReplyFailure(reply);
    if (command === "mirror-start" && /device not found/i.test(detail)) {
      return deviceNotFoundError();
    }
    if (command === "mirror-start" && /device offline/i.test(detail)) {
      return deviceOfflineError();
    }
    if (command === "mirror-start" && /wake failed/i.test(detail)) {
      return wakeFailedError(detail);
    }
    return hostError("PHONE_COMMAND_FAILED", `手机互联命令 ${command} 失败：${detail}`);
  }

  function deviceNotFoundError(): SandboxHostError {
    return hostError("PHONE_DEVICE_NOT_FOUND", "未找到手机（设备哈希不存在且没有连接记录）。");
  }

  function deviceOfflineError(): SandboxHostError {
    return hostError(
      "PHONE_DEVICE_OFFLINE",
      "手机已离线，无法连接。请确认手机已开机、连接同一 Wi-Fi 并保持配套软件可用；不要自动重试唤醒。",
    );
  }

  function wakeFailedError(detail: string): SandboxHostError {
    return hostError(
      "PHONE_WAKE_FAILED",
      `唤醒手机失败（${detail}）。请确认手机配套软件已开启并允许唤醒；不要自动反复重试。`,
    );
  }

  function resolutionChangedError(): SandboxHostError {
    return hostError(
      "PHONE_RESOLUTION_CHANGED",
      "手机画面分辨率已变化，旧指针句柄全部失效，请重新调用 movePointer(x, y)。",
    );
  }

  function invalidHandleError(): SandboxHostError {
    return hostError(
      "PHONE_INVALID_HANDLE",
      "指针句柄无效或已过期，请先调用 movePointer(x, y) 重新获取。",
    );
  }

  function invalidArgumentError(message: string): SandboxHostError {
    return hostError("PHONE_INVALID_ARGUMENT", message);
  }

  function clearHeartbeat(): void {
    if (heartbeat !== undefined) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
  }

  function clearLocalLease(mirrorLostDetail?: string): void {
    leaseGeneration += 1;
    lease = undefined;
    leaseLostMirrorDetail = mirrorLostDetail;
    clearHeartbeat();
    handles.clear();
    lastResolution = undefined;
  }

  function startHeartbeat(): void {
    clearHeartbeat();
    const generation = leaseGeneration;
    heartbeat = setInterval(() => {
      if (disposed || !lease || generation !== leaseGeneration) return;
      void sendRawCommand({ command: "status" })
        .then((reply) => {
          // 代际不匹配说明期间发生了清空/恢复：旧 status 回复不得再动新租约。
          if (!reply.ok || disposed || !lease || generation !== leaseGeneration) return;
          // 旧 daemon 没有 control 字段，不据此清租约；新 daemon 的 control
          // 为 null 或 owner 已换人才表示本会话租约已失效（Stopped/过期/被释放）。
          if (reply.control === undefined) return;
          const control = asRecord(reply.control);
          const ownerClient = typeof control?.client === "string" ? control.client : undefined;
          if (ownerClient === client) return;
          // 区分投屏会话断开与夺权/释放：daemon 在 Stopped 清租约时记录 released，
          // 属于本 client 的 mirror_stopped 记录 → 后续动作报 PHONE_MIRROR_DROPPED。
          clearLocalLease(releasedMirrorDetail(reply));
        })
        .catch(() => undefined);
    }, heartbeatIntervalMs);
    heartbeat.unref?.();
  }

  function noteResolution(width: number, height: number): boolean {
    const changed =
      lastResolution !== undefined &&
      (lastResolution.width !== width || lastResolution.height !== height);
    if (changed) handles.clear();
    lastResolution = { width, height };
    return changed;
  }

  async function queryResolution(): Promise<{ width: number; height: number; changed: boolean }> {
    const deadline = now() + resolutionTimeoutMs;
    let changed = false;
    for (;;) {
      const reply = await send({ command: "status" });
      if (!reply.ok) throw replyError(reply, "status");
      // 坐标与分辨率基准是手机原始显示分辨率，不是预览编码流分辨率。
      const display = asRecord(reply.display);
      const width = positiveInteger(display?.width);
      const height = positiveInteger(display?.height);
      if (width !== undefined && height !== undefined) {
        changed = noteResolution(width, height) || changed;
        return { width, height, changed };
      }
      const remaining = deadline - now();
      if (remaining <= 0) {
        throw hostError(
          "PHONE_STREAM_NOT_READY",
          "等待手机投屏就绪超时，请确认手机仍保持投屏连接。",
        );
      }
      await delay(Math.min(resolutionPollMs, remaining));
    }
  }

  function parseDevicesReply(reply: PhoneControlReply): DeviceInfo[] {
    const raw = Array.isArray(reply.devices) ? reply.devices : [];
    const devices: DeviceInfo[] = [];
    for (const item of raw) {
      const record = asRecord(item);
      if (!record) continue;
      const hash = record.hash;
      const did = record.did;
      const name = record.name;
      if (typeof hash !== "string" || !/^[0-9a-f]{16}$/.test(hash)) continue;
      if (typeof did !== "string" || did.length === 0) continue;
      // 旧版 daemon 没有 online/discovered 字段，按在线发现兼容。
      const online = record.online !== false;
      const discovered = record.discovered !== false;
      const status: SandboxPhoneDeviceStatus = !online
        ? "offline"
        : discovered
          ? "online"
          : "standby";
      // daemon 记忆里的最近连接时间原样透传给 AI；旧版 daemon 缺字段时缺省，
      // 不自造「从未连接」的假值。
      const lastConnectedMs = record.last_connected_ms;
      devices.push({
        hash,
        did,
        name: typeof name === "string" ? name : "",
        status,
        ...(typeof lastConnectedMs === "number" && Number.isFinite(lastConnectedMs)
          ? { lastConnectedMs }
          : {}),
      });
    }
    return devices;
  }

  async function queryDevices(): Promise<DeviceInfo[]> {
    const reply = await send({ command: "devices" });
    if (!reply.ok) throw replyError(reply, "devices");
    return parseDevicesReply(reply);
  }

  async function releaseLeaseBestEffort(): Promise<void> {
    const hadLease = lease !== undefined;
    clearLocalLease();
    if (!hadLease) return;
    try {
      await sendRawCommand({ command: "lease-release" });
    } catch {
      // 旧租约释放失败由 daemon 的 TTL 收口，不阻断新租约获取。
    }
  }

  function requireLease(token: unknown): ActiveLease {
    if (!lease || lease.token !== token) {
      if (leaseLostMirrorDetail !== undefined) {
        throw mirrorDroppedError(leaseLostMirrorDetail);
      }
      throw hostError(
        "PHONE_NO_LEASE",
        "手机控制权已释放或尚未获取。若控制权刚被用户夺回（例如关闭了「正在操作手机」的侧边栏），不要自动重新获取；请先向用户说明并经确认后再继续操作手机。",
      );
    }
    return lease;
  }

  function requireString(value: unknown, label: string): string {
    if (typeof value !== "string") {
      throw invalidArgumentError(`${label} 必须是字符串。`);
    }
    return value;
  }

  function requireNonEmptyString(value: unknown, label: string): string {
    const text = requireString(value, label);
    if (text.length === 0) throw invalidArgumentError(`${label} 不能为空。`);
    return text;
  }

  function requireNonNegativeInt(value: unknown, label: string): number {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      throw invalidArgumentError(`${label} 必须是非负整数。`);
    }
    return value;
  }

  function optionalDurationMs(value: unknown): number | undefined {
    if (value === undefined || value === null) return undefined;
    const ms = requireNonNegativeInt(value, "ms");
    if (ms > PHONE_INPUT_MAX_DURATION_MS) {
      throw invalidArgumentError(
        `ms 必须在 0 到 ${PHONE_INPUT_MAX_DURATION_MS} 之间（当前 ${ms}）。`,
      );
    }
    return ms;
  }

  function requirePositionToken(value: unknown): string {
    if (typeof value !== "string" || !/^[0-9a-f]{32}$/.test(value)) {
      throw invalidHandleError();
    }
    return value;
  }

  function resolvePointer(value: unknown, activeLease: ActiveLease): PointerHandle {
    const key = requirePositionToken(value);
    const handle = handles.get(key);
    if (!handle) throw invalidHandleError();
    if (handle.deviceHash !== activeLease.hash) {
      handles.delete(key);
      throw invalidHandleError();
    }
    if (now() >= handle.expiresAt) {
      handles.delete(key);
      throw hostError(
        "PHONE_INVALID_HANDLE",
        "指针句柄已过期（TTL 60 秒），请重新调用 movePointer(x, y)。",
      );
    }
    if (
      lastResolution !== undefined &&
      (lastResolution.width !== handle.width || lastResolution.height !== handle.height)
    ) {
      handles.clear();
      throw resolutionChangedError();
    }
    return handle;
  }

  function readCaptureImage(reply: PhoneControlReply): SandboxPhoneImage {
    const png = reply.png_b64;
    const width = positiveInteger(reply.width);
    const height = positiveInteger(reply.height);
    if (
      typeof png !== "string" ||
      png.length === 0 ||
      width === undefined ||
      height === undefined
    ) {
      throw hostError("PHONE_COMMAND_FAILED", "手机互联 capture 回复缺少有效画面数据。");
    }
    return { png_b64: png, width, height };
  }

  function normalizeFreshness(value: unknown): SandboxPhoneFreshness {
    return value === true;
  }

  async function capture(
    expected: Resolution | undefined,
    extra: Record<string, unknown> = {},
  ): Promise<SandboxPhoneActionImageResult> {
    const reply = await send({ command: "capture", pointer: true, ...extra });
    if (!reply.ok) throw replyError(reply, "capture");
    const image = readCaptureImage(reply);
    const changed = noteResolution(image.width, image.height);
    if (expected && changed) throw resolutionChangedError();
    return { image, fresh: normalizeFreshness(reply.fresh) };
  }

  async function sendInput(body: Record<string, unknown>): Promise<number | undefined> {
    const reply = await send({ command: "input", ...body });
    if (!reply.ok) throw replyError(reply, "input");
    return typeof reply.fresh_barrier_90k === "number" ? reply.fresh_barrier_90k : undefined;
  }

  async function captureAfterInput(
    barrier: number | undefined,
    resolution: Resolution,
  ): Promise<SandboxPhoneActionImageResult> {
    return capture(resolution, barrier === undefined ? {} : { barrier_90k: barrier });
  }

  async function inputAndCapture(
    body: Record<string, unknown>,
    resolution: Resolution,
  ): Promise<SandboxPhoneActionImageResult> {
    const barrier = await sendInput(body);
    return captureAfterInput(barrier, resolution);
  }

  function attemptInvalidated(attempt: number): boolean {
    return disposed || attempt !== openAttempt;
  }

  function attemptInvalidatedError(): SandboxHostError {
    return disposed
      ? hostError("PHONE_HOST_DISPOSED", "手机控制宿主已销毁，请重新运行 JSVM 后重试。")
      : hostError("PHONE_HOST_DISPOSED", "手机控制连接已被新的 Phone 实例取代，请重试。");
  }

  async function performOpen(
    hash: string,
    attempt: number,
  ): Promise<{ token: string; hash: string; name: string }> {
    const assertAttempt = (): void => {
      if (attemptInvalidated(attempt)) throw attemptInvalidatedError();
    };
    assertAttempt();
    const devices = await queryDevices();
    assertAttempt();
    const device = devices.find((item) => item.hash === hash);
    if (!device) throw deviceNotFoundError();
    // 已确认连不上的设备不进入 mirror-start，也不先释放当前控制权。
    if (device.status === "offline") throw deviceOfflineError();
    await releaseLeaseBestEffort();
    assertAttempt();
    const reply = await send({ command: "mirror-start", peer: `did:${device.did}` });
    if (attemptInvalidated(attempt)) {
      if (reply.ok) {
        // 本 attempt 的 mirror-start 可能已取得租约：先清本地状态并立即释放。
        clearLocalLease();
        try {
          await send({ command: "lease-release" });
        } catch {
          // 释放失败由 daemon 的 TTL 收口。
        }
      }
      throw attemptInvalidatedError();
    }
    if (!reply.ok) {
      if (reply.error === "busy") {
        throw hostError(
          "PHONE_BUSY",
          `手机正被其他客户端控制（${busyOwnerLabel(reply)}），请先在桌面端手机互联面板释放控制权或稍后再试。`,
        );
      }
      throw replyError(reply, "mirror-start");
    }
    const token = randomBytes(POINTER_TOKEN_HEX_BYTES).toString("hex");
    leaseGeneration += 1;
    lease = { token, hash: device.hash, name: device.name };
    // 新租约建立：清除上一次的投屏断开分类，恢复默认的 PHONE_NO_LEASE 口径。
    leaseLostMirrorDetail = undefined;
    startHeartbeat();
    return { token, hash: device.hash, name: device.name };
  }

  async function open(hash: unknown): Promise<{ token: string; hash: string; name: string }> {
    ensureUsable();
    if (typeof hash !== "string" || hash.length === 0) throw deviceNotFoundError();
    const attempt = ++openAttempt;
    const previous = openTail;
    let releaseTail!: () => void;
    openTail = new Promise<void>((resolve) => {
      releaseTail = resolve;
    });
    await previous;
    try {
      return await performOpen(hash, attempt);
    } finally {
      releaseTail();
    }
  }

  async function movePointer(token: unknown, args: unknown[]): Promise<Record<string, unknown>> {
    ensureUsable();
    const active = requireLease(token);
    // movePointer 是句柄重建入口：分辨率变化时先清掉旧句柄，再按新分辨率重建。
    const resolution = await queryResolution();
    const x = requireNonNegativeInt(args[0], "x");
    const y = requireNonNegativeInt(args[1], "y");
    if (x >= resolution.width || y >= resolution.height) {
      throw invalidArgumentError(
        `指针坐标 (${x}, ${y}) 超出手机画面范围 ${resolution.width}x${resolution.height}。`,
      );
    }
    const moved = await send({ command: "pointer-move", x, y });
    if (!moved.ok) throw replyError(moved, "pointer-move");
    const captured = await capture({ width: resolution.width, height: resolution.height });
    const position = randomBytes(POINTER_TOKEN_HEX_BYTES).toString("hex");
    handles.set(position, {
      deviceHash: active.hash,
      width: captured.image.width,
      height: captured.image.height,
      x,
      y,
      expiresAt: now() + pointerTtlMs,
    });
    return { image: captured.image, position };
  }

  async function pointerActionResolution(
    token: unknown,
    positions: unknown[],
  ): Promise<{ active: ActiveLease; resolution: Resolution; pointers: PointerHandle[] }> {
    ensureUsable();
    const active = requireLease(token);
    for (const position of positions) requirePositionToken(position);
    const resolution = await queryResolution();
    if (resolution.changed) throw resolutionChangedError();
    const pointers = positions.map((position) => resolvePointer(position, active));
    return { active, resolution, pointers };
  }

  async function clickPointer(token: unknown, args: unknown[]): Promise<Record<string, unknown>> {
    const { resolution, pointers } = await pointerActionResolution(token, [args[0]]);
    const pointer = pointers[0] as PointerHandle;
    const result = await inputAndCapture({ kind: "tap", x: pointer.x, y: pointer.y }, resolution);
    return { image: result.image, fresh: result.fresh };
  }

  async function longPressPointer(
    token: unknown,
    args: unknown[],
  ): Promise<Record<string, unknown>> {
    const { resolution, pointers } = await pointerActionResolution(token, [args[0]]);
    const pointer = pointers[0] as PointerHandle;
    const ms = optionalDurationMs(args[1]);
    const result = await inputAndCapture(
      {
        kind: "long-press",
        x: pointer.x,
        y: pointer.y,
        ...(ms === undefined ? {} : { ms }),
      },
      resolution,
    );
    return { image: result.image, fresh: result.fresh };
  }

  async function swipe(token: unknown, args: unknown[]): Promise<Record<string, unknown>> {
    const { resolution, pointers } = await pointerActionResolution(token, [args[0], args[1]]);
    const from = pointers[0] as PointerHandle;
    const to = pointers[1] as PointerHandle;
    if (from.width !== to.width || from.height !== to.height) {
      handles.clear();
      throw resolutionChangedError();
    }
    const ms = optionalDurationMs(args[2]);
    const barrier = await sendInput({
      kind: "swipe",
      x1: from.x,
      y1: from.y,
      x2: to.x,
      y2: to.y,
      ...(ms === undefined ? {} : { ms }),
    });
    const moved = await send({ command: "pointer-move", x: to.x, y: to.y });
    if (!moved.ok) throw replyError(moved, "pointer-move");
    const result = await captureAfterInput(barrier, resolution);
    return { image: result.image, fresh: result.fresh };
  }

  async function typeText(token: unknown, args: unknown[]): Promise<Record<string, unknown>> {
    ensureUsable();
    requireLease(token);
    const text = requireNonEmptyString(args[0], "text");
    const resolution = await queryResolution();
    const result = await inputAndCapture({ kind: "text", text }, resolution);
    return { image: result.image, fresh: result.fresh };
  }

  async function pressKey(token: unknown, args: unknown[]): Promise<Record<string, unknown>> {
    ensureUsable();
    requireLease(token);
    const key = requireString(args[0], "key");
    const code = KEY_CODES[key];
    if (code === undefined) {
      throw invalidArgumentError(
        `不支持的按键：${key}。支持 enter、backspace、delete、dpad-up、dpad-down、dpad-left、dpad-right、dpad-center。`,
      );
    }
    const resolution = await queryResolution();
    const result = await inputAndCapture({ kind: "key", code }, resolution);
    return { image: result.image, fresh: result.fresh };
  }

  async function nav(token: unknown, args: unknown[]): Promise<Record<string, unknown>> {
    ensureUsable();
    requireLease(token);
    const which = requireString(args[0], "which");
    const mapped = NAV_MAP[which];
    if (mapped === undefined) {
      throw invalidArgumentError(`不支持的导航键：${which}。支持 home、back、recents。`);
    }
    const resolution = await queryResolution();
    const result = await inputAndCapture({ kind: "nav", which: mapped }, resolution);
    return { image: result.image, fresh: result.fresh };
  }

  async function startApp(token: unknown, args: unknown[]): Promise<Record<string, unknown>> {
    ensureUsable();
    requireLease(token);
    const pkg = requireNonEmptyString(args[0], "package");
    const resolution = await queryResolution();
    const reply = await send({ command: "start-app", package: pkg });
    if (!reply.ok) throw replyError(reply, "start-app");
    // start-app 无输入时刻屏障：原始画面通道直接取当前帧（fresh: true），不等视频关键帧。
    const result = await capture(resolution);
    return { image: result.image, fresh: result.fresh };
  }

  async function recentApps(token: unknown): Promise<Record<string, unknown>> {
    ensureUsable();
    requireLease(token);
    const reply = await send({ command: "recent-apps" });
    if (!reply.ok) throw replyError(reply, "recent-apps");
    const raw = Array.isArray(reply.apps) ? reply.apps : [];
    const apps: Array<{ name: string; package: string }> = [];
    for (const item of raw) {
      const record = asRecord(item);
      if (!record) continue;
      if (typeof record.name !== "string" || typeof record.package !== "string") continue;
      apps.push({ name: record.name, package: record.package });
    }
    return { apps };
  }

  // 设置读写沿用 daemon 控制命令；手机返回的错误码映射成沙盒统一错误语义。
  function settingsReplyError(reply: PhoneControlReply, command: string): SandboxHostError {
    if (reply.error === "busy") return replyError(reply, command);
    const message =
      typeof reply.message === "string" && reply.message.length > 0
        ? reply.message
        : typeof reply.error === "string"
          ? reply.error
          : "unknown error";
    if (reply.error === "settings_invalid") {
      return invalidArgumentError(message);
    }
    if (reply.error === "settings_unsupported" || reply.error === "settings_failed") {
      return hostError("PHONE_COMMAND_FAILED", message);
    }
    return replyError(reply, command);
  }

  function validateSettings(value: unknown, malformedMessage: string): Record<string, unknown> {
    const settings = asRecord(value);
    if (!settings) throw hostError("PHONE_COMMAND_FAILED", malformedMessage);
    const keys = Object.keys(settings);
    const boolKeys = [
      "aiTakeover.dimScreen",
      "aiTakeover.silenceAllSounds",
      "screensaver.enabled",
      "screensaver.showHint",
    ] as const;
    const percentKeys = [
      "aiTakeover.screenBrightnessPercent",
      "aiTakeover.soundVolumePercent",
      "screensaver.brightnessPercent",
    ] as const;
    const expected = [...boolKeys, ...percentKeys];
    if (
      keys.length !== expected.length ||
      expected.some((key) => !Object.prototype.hasOwnProperty.call(settings, key))
    ) {
      throw hostError("PHONE_COMMAND_FAILED", malformedMessage);
    }
    for (const key of boolKeys) {
      if (typeof settings[key] !== "boolean") {
        throw hostError("PHONE_COMMAND_FAILED", malformedMessage);
      }
    }
    for (const key of percentKeys) {
      const percent = settings[key];
      if (
        typeof percent !== "number" ||
        !Number.isInteger(percent) ||
        percent < 0 ||
        percent > 100
      ) {
        throw hostError("PHONE_COMMAND_FAILED", malformedMessage);
      }
    }
    return settings;
  }

  function readSettingsReply(reply: PhoneControlReply): Record<string, unknown> {
    return validateSettings(reply.settings, "手机互联返回的设置格式不正确。");
  }

  async function getSettings(token: unknown): Promise<Record<string, unknown>> {
    ensureUsable();
    requireLease(token);
    const reply = await send({ command: "get-settings" });
    if (!reply.ok) throw settingsReplyError(reply, "get-settings");
    return { settings: readSettingsReply(reply) };
  }

  async function updateSettings(token: unknown, args: unknown[]): Promise<Record<string, unknown>> {
    ensureUsable();
    requireLease(token);
    const patch = args[0];
    if (!isPlainObject(patch)) {
      throw invalidArgumentError("设置 patch 必须是非 null、非数组的 JSON 对象。");
    }
    const reply = await send({ command: "update-settings", patch });
    if (!reply.ok) throw settingsReplyError(reply, "update-settings");
    return { settings: readSettingsReply(reply) };
  }

  // 流参数（WFD 码率上限）：分辨率不在可调范围，daemon 始终以手机原生分辨率出流。
  function validateStreamConfigPatch(value: unknown): number {
    if (!isPlainObject(value)) {
      throw invalidArgumentError("流参数 patch 必须是非 null、非数组的 JSON 对象。");
    }
    const keys = Object.keys(value);
    if (keys.length !== 1 || keys[0] !== "maxBitrateBps") {
      throw invalidArgumentError("流参数只支持 maxBitrateBps 字段。");
    }
    const bps = value.maxBitrateBps;
    if (typeof bps !== "number" || !Number.isInteger(bps)) {
      throw invalidArgumentError("maxBitrateBps 必须是整数。");
    }
    if (bps < STREAM_MAX_BITRATE_MIN_BPS || bps > STREAM_MAX_BITRATE_MAX_BPS) {
      throw invalidArgumentError(
        `maxBitrateBps 必须在 ${STREAM_MAX_BITRATE_MIN_BPS} 到 ${STREAM_MAX_BITRATE_MAX_BPS} 之间（当前 ${bps}）。`,
      );
    }
    return bps;
  }

  function readStreamConfigReply(reply: PhoneControlReply): number {
    const config = asRecord(reply.config);
    const bps = config === undefined ? undefined : positiveInteger(config.max_bitrate_bps);
    if (bps === undefined) {
      throw hostError("PHONE_COMMAND_FAILED", "手机互联返回的流参数格式不正确。");
    }
    return bps;
  }

  async function getStreamConfig(token: unknown): Promise<Record<string, unknown>> {
    ensureUsable();
    requireLease(token);
    const reply = await send({ command: "get-stream-config" });
    if (!reply.ok) throw replyError(reply, "get-stream-config");
    return { maxBitrateBps: readStreamConfigReply(reply) };
  }

  async function updateStreamConfig(
    token: unknown,
    args: unknown[],
  ): Promise<Record<string, unknown>> {
    ensureUsable();
    requireLease(token);
    // patch 先在宿主侧校验，非法参数直接拒绝且不发 daemon 请求（规格验收 13d）。
    const maxBitrateBps = validateStreamConfigPatch(args[0]);
    const reply = await send({
      command: "update-stream-config",
      max_bitrate_bps: maxBitrateBps,
    });
    if (!reply.ok) throw replyError(reply, "update-stream-config");
    return { maxBitrateBps: readStreamConfigReply(reply) };
  }

  async function requestKeyframe(token: unknown): Promise<Record<string, unknown>> {
    ensureUsable();
    requireLease(token);
    const reply = await send({ command: "request-idr" });
    if (!reply.ok) throw replyError(reply, "request-idr");
    return {};
  }

  // 通知读写：不依赖租约与投屏会话，不唤醒手机；参数与回复形状都在宿主侧复验。
  function notificationReplyError(reply: PhoneControlReply, command: string): SandboxHostError {
    if (reply.error === "busy") return replyError(reply, command);
    const message =
      typeof reply.message === "string" && reply.message.length > 0
        ? reply.message
        : typeof reply.error === "string"
          ? reply.error
          : "unknown error";
    switch (reply.error) {
      case "notif_no_listener":
        return hostError("PHONE_NOTIF_NO_LISTENER", message);
      case "notif_unsupported":
        return hostError("PHONE_NOTIF_UNSUPPORTED", message);
      case "offline":
        return hostError("PHONE_DEVICE_OFFLINE", message);
      case "not_found":
        return hostError("PHONE_NOTIF_NOT_FOUND", message);
      case "notif_denied":
      case "notif_failed":
        return hostError("PHONE_COMMAND_FAILED", message);
      default:
        return replyError(reply, command);
    }
  }

  function requireNotificationFilterString(value: unknown, label: string): string {
    if (typeof value !== "string" || value.length === 0) {
      throw invalidArgumentError(`${label} 必须是非空字符串。`);
    }
    return value;
  }

  function validateNotificationFilters(value: unknown): {
    package?: string;
    appName?: string;
    content?: string;
  } {
    if (value === undefined || value === null) return {};
    if (!isPlainObject(value)) {
      throw invalidArgumentError("通知筛选条件必须是非 null、非数组的 JSON 对象。");
    }
    const allowed = ["package", "appName", "content"] as const;
    for (const key of Object.keys(value)) {
      if (!(allowed as readonly string[]).includes(key)) {
        throw invalidArgumentError(
          `不支持的通知筛选字段：${key}。只允许 package、appName、content。`,
        );
      }
    }
    const filters: { package?: string; appName?: string; content?: string } = {};
    if (Object.prototype.hasOwnProperty.call(value, "package")) {
      filters.package = requireNotificationFilterString(value.package, "package");
    }
    if (Object.prototype.hasOwnProperty.call(value, "appName")) {
      filters.appName = requireNotificationFilterString(value.appName, "appName");
    }
    if (Object.prototype.hasOwnProperty.call(value, "content")) {
      filters.content = requireNotificationFilterString(value.content, "content");
    }
    return filters;
  }

  function validateClearNotificationOptions(value: unknown): NormalizedClearOptions {
    if (!isPlainObject(value)) {
      throw invalidArgumentError("clearNotifications 的 options 必须是非 null、非数组的 JSON 对象。");
    }
    const allowed = ["scope", "key", "package"] as const;
    for (const key of Object.keys(value)) {
      if (!(allowed as readonly string[]).includes(key)) {
        throw invalidArgumentError(
          `不支持的清除选项：${key}。只允许 scope、key、package。`,
        );
      }
    }
    const scope = value.scope;
    if (scope !== "key" && scope !== "app" && scope !== "all") {
      throw invalidArgumentError('scope 必须是 "key"、"app" 或 "all"。');
    }
    const hasKey = Object.prototype.hasOwnProperty.call(value, "key") && value.key !== undefined;
    const hasPackage =
      Object.prototype.hasOwnProperty.call(value, "package") && value.package !== undefined;
    if (scope === "key") {
      if (hasPackage) throw invalidArgumentError("scope 为 key 时不能同时提供 package。");
      if (typeof value.key !== "string" || value.key.length === 0) {
        throw invalidArgumentError("scope 为 key 时必须提供非空字符串 key。");
      }
      if (Buffer.byteLength(value.key, "utf8") > 512) {
        throw invalidArgumentError("key 的 UTF-8 长度不能超过 512 字节。");
      }
      return { scope: "key", key: value.key };
    }
    if (scope === "app") {
      if (hasKey) throw invalidArgumentError("scope 为 app 时不能同时提供 key。");
      if (
        typeof value.package !== "string" ||
        !/^[A-Za-z][A-Za-z0-9_.]{0,254}$/.test(value.package)
      ) {
        throw invalidArgumentError("scope 为 app 时必须提供合法包名。");
      }
      return { scope: "app", package: value.package };
    }
    if (hasKey || hasPackage) {
      throw invalidArgumentError("scope 为 all 时不能提供 key 或 package。");
    }
    return { scope: "all" };
  }

  function readNotificationListReply(reply: PhoneControlReply): SandboxPhoneNotificationsResult {
    const malformed = hostError("PHONE_COMMAND_FAILED", "手机互联返回的通知列表格式不正确。");
    const raw = reply.notifications;
    const total = reply.total;
    if (!Array.isArray(raw) || typeof total !== "number" || !Number.isInteger(total) || total < 0) {
      throw malformed;
    }
    const notifications: SandboxPhoneNotification[] = [];
    for (const item of raw) {
      const record = asRecord(item);
      if (!record) throw malformed;
      const id = record.id;
      const postTime = record.post_time;
      const when = record.when;
      if (
        typeof record.package !== "string" ||
        typeof record.app_name !== "string" ||
        typeof record.key !== "string" ||
        typeof id !== "number" ||
        !Number.isInteger(id) ||
        typeof record.title !== "string" ||
        typeof record.text !== "string" ||
        typeof record.sub_text !== "string" ||
        typeof record.big_text !== "string" ||
        typeof postTime !== "number" ||
        !Number.isInteger(postTime) ||
        typeof when !== "number" ||
        !Number.isInteger(when) ||
        typeof record.clearable !== "boolean"
      ) {
        throw malformed;
      }
      notifications.push({
        package: record.package,
        app_name: record.app_name,
        key: record.key,
        id,
        title: record.title,
        text: record.text,
        sub_text: record.sub_text,
        big_text: record.big_text,
        post_time: postTime,
        when,
        clearable: record.clearable,
      });
    }
    return { notifications, total };
  }

  function readNotificationClearReply(
    reply: PhoneControlReply,
  ): SandboxPhoneClearNotificationsResult {
    const malformed = hostError("PHONE_COMMAND_FAILED", "手机互联返回的通知清除结果格式不正确。");
    const cleared = reply.cleared;
    const raw = reply.skipped;
    if (
      typeof cleared !== "number" ||
      !Number.isInteger(cleared) ||
      cleared < 0 ||
      !Array.isArray(raw)
    ) {
      throw malformed;
    }
    const skipped: SandboxPhoneNotificationSkipped[] = [];
    for (const item of raw) {
      const record = asRecord(item);
      if (
        !record ||
        typeof record.key !== "string" ||
        typeof record.package !== "string" ||
        typeof record.reason !== "string"
      ) {
        throw malformed;
      }
      skipped.push({ key: record.key, package: record.package, reason: record.reason });
    }
    return { cleared, skipped };
  }

  async function listNotifications(options?: unknown): Promise<SandboxPhoneNotificationsResult> {
    ensureUsable();
    const filters = validateNotificationFilters(options);
    const command: Record<string, unknown> = { command: "list-notifications" };
    if (filters.package !== undefined) command.package = filters.package;
    if (filters.appName !== undefined) command.app_name = filters.appName;
    if (filters.content !== undefined) command.content = filters.content;
    const reply = await send(command, { allowLeaseReset: true });
    if (!reply.ok) throw notificationReplyError(reply, "list-notifications");
    return readNotificationListReply(reply);
  }

  async function clearNotifications(options: unknown): Promise<SandboxPhoneClearNotificationsResult> {
    ensureUsable();
    const parsed = validateClearNotificationOptions(options);
    const command: Record<string, unknown> = { command: "clear-notifications", scope: parsed.scope };
    if (parsed.scope === "key") command.key = parsed.key;
    if (parsed.scope === "app") command.package = parsed.package;
    const reply = await send(command, { allowLeaseReset: true });
    if (!reply.ok) throw notificationReplyError(reply, "clear-notifications");
    return readNotificationClearReply(reply);
  }

  async function installServer(): Promise<{ url: string }> {
    ensureUsable();
    try {
      const result = await startInstallServer();
      if (!result || typeof result.url !== "string" || result.url.length === 0) {
        throw new Error("安装服务未返回有效访问地址。");
      }
      return { url: result.url };
    } catch (error) {
      if (error instanceof SandboxHostError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw hostError("PHONE_INSTALL_SERVER_FAILED", `启动局域网安装服务失败：${message}`);
    }
  }

  async function screenshot(token: unknown): Promise<Record<string, unknown>> {
    ensureUsable();
    requireLease(token);
    // 先查 status 刷新分辨率并清理失效句柄；截图本身无屏障，不因分辨率变化拒绝。
    await queryResolution();
    const result = await capture(undefined);
    return { image: result.image, fresh: result.fresh };
  }

  async function action(
    token: unknown,
    method: unknown,
    args: unknown[],
  ): Promise<Record<string, unknown>> {
    if (typeof method !== "string") {
      throw invalidArgumentError("手机动作名必须是字符串。");
    }
    const safeArgs = Array.isArray(args) ? args : [];
    switch (method) {
      case "movePointer":
        return movePointer(token, safeArgs);
      case "clickPointer":
        return clickPointer(token, safeArgs);
      case "longPressPointer":
        return longPressPointer(token, safeArgs);
      case "swipe":
        return swipe(token, safeArgs);
      case "typeText":
        return typeText(token, safeArgs);
      case "pressKey":
        return pressKey(token, safeArgs);
      case "nav":
        return nav(token, safeArgs);
      case "startApp":
        return startApp(token, safeArgs);
      case "recentApps":
        return recentApps(token);
      case "getSettings":
        return getSettings(token);
      case "updateSettings":
        return updateSettings(token, safeArgs);
      case "getStreamConfig":
        return getStreamConfig(token);
      case "updateStreamConfig":
        return updateStreamConfig(token, safeArgs);
      case "requestKeyframe":
        return requestKeyframe(token);
      case "screenshot":
        return screenshot(token);
      default:
        throw invalidArgumentError(`不支持的手机动作：${method}。`);
    }
  }

  async function stop(token?: unknown): Promise<void> {
    if (!lease) return;
    if (token !== undefined && token !== lease.token) return;
    await releaseLeaseBestEffort();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    openAttempt += 1;
    const hadLease = lease !== undefined;
    clearLocalLease();
    if (hadLease) {
      void sendRawCommand({ command: "lease-release" }).catch(() => undefined);
    }
  }

  return {
    devices: async () => {
      ensureUsable();
      return (await queryDevices()).map((device) => ({
        hash: device.hash,
        name: device.name,
        status: device.status,
        // 只在确实有最近连接时间时挂键，避免 undefined 自有属性污染 deepEqual。
        ...(device.lastConnectedMs === undefined
          ? {}
          : { lastConnectedMs: device.lastConnectedMs }),
      }));
    },
    open: async (hash: string) => open(hash),
    action: async (token: string, method: string, args: unknown[]) => action(token, method, args),
    stop: async (token?: string) => stop(token),
    listNotifications: async (options?: unknown) => listNotifications(options),
    clearNotifications: async (options: unknown) => clearNotifications(options),
    installServer,
    dispose,
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms));
  });
}
