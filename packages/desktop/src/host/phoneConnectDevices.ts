/**
 * 手机互联设备列表的账号比对与排序 —— 纯函数，无进程与端点副作用。
 *
 * daemon `devices` 回复透传手机广播的 `account_hash`（4 位大写 hex，与本地
 * `mcl cert-status` 的 uid hash 同编码，见 mc-identity account.rs）；
 * 与本地登录账号的比对在这里完成，产出契约的 `sameAccount`。
 */
import type { PhoneConnectDevice } from "@zcode/services";
import type { DaemonDiscoveredDevice } from "@zcode/services/node";

/**
 * daemon 回复条目 → 契约设备：`sameAccount` 用本地账号哈希比对得出，
 * `status` 由 `online`/`discovered` 投影。
 * 本地未登录（无 uidHash）或广播缺失时一律 unknown——不猜测归属；
 * 旧版 daemon 缺这两个字段时按 online + discovered 兼容。
 */
export function toContractDevice(
  device: DaemonDiscoveredDevice,
  uidHash: string | undefined,
): PhoneConnectDevice {
  const sameAccount =
    uidHash && device.accountHash
      ? device.accountHash === uidHash
        ? ("yes" as const)
        : ("no" as const)
      : ("unknown" as const);
  const online = device.online !== false;
  const discovered = device.discovered !== false;
  const status = !online ? "offline" : discovered ? "online" : "standby";
  return {
    did: device.did,
    name: device.name,
    ip: device.ip,
    port: device.port,
    sameAccount,
    status,
  };
}

/** 排序权重：同账号排前、未知居中、明确的其他账号排后。 */
const SAME_ACCOUNT_RANK: Record<PhoneConnectDevice["sameAccount"], number> = {
  yes: 0,
  unknown: 1,
  no: 2,
};

/** 同账号组内的在线状态顺序：在线 → 熄屏待机 → 已离线。 */
const STATUS_RANK: Record<PhoneConnectDevice["status"], number> = {
  online: 0,
  standby: 1,
  offline: 2,
};

/**
 * 同账号优先、组内在线状态优先排序（稳定：同组同状态内保持 daemon 的
 * 发现顺序）。明确的其他账号不禁用点击——账号迁移等边角场景仍允许尝试，
 * 失败走错误横幅。
 */
export function sortDevicesBySameAccount(devices: PhoneConnectDevice[]): PhoneConnectDevice[] {
  return [...devices].sort(
    (a, b) =>
      SAME_ACCOUNT_RANK[a.sameAccount] - SAME_ACCOUNT_RANK[b.sameAccount] ||
      STATUS_RANK[a.status] - STATUS_RANK[b.status],
  );
}
