/**
 * 公网子域名的候选决策 —— 桌面 Host 侧。
 *
 * 子域名就是公网地址本身：用户收藏的是这条链接，下次还得是同一个地址，
 * 因此创建成功之后必须落盘，与端口/token 存在同一份状态里（唯一状态所有者）。
 *
 * 这里只决定本次候选，不写盘：创建失败（非法、被占用、超时）不能污染落盘值，
 * 由 `mobileRemoteControlService.ts` 在隧道真正建立并核对地址后再落盘。
 *
 * 优先级：用户这次填的 > 上次落盘的 > 自动生成一个。
 */
import { randomBytes } from "node:crypto";
import {
  generateLocaltunnelSubdomain,
  normalizeLocaltunnelSubdomain,
  type MobileRemoteControlPersistedState,
} from "@zcode/services";

interface ResolvePublicSubdomainParams {
  /** 用户这次填的子域名；空表示沿用落盘值或自动生成。 */
  requested?: string | undefined;
  /** 当前落盘状态。 */
  persisted: MobileRemoteControlPersistedState;
}

/**
 * 决定这次用哪个公网子域名；不写盘。
 *
 * 调用方需先校验子域名合法性；自动生成每次调用都会给出新的候选，
 * 因此自动子域名创建失败后重试不会反复撞同一个失败值。
 */
export function resolvePublicSubdomain(params: ResolvePublicSubdomainParams): string {
  const explicit = params.requested?.trim();
  if (explicit) return normalizeLocaltunnelSubdomain(explicit);
  if (params.persisted.publicSubdomain) return params.persisted.publicSubdomain;
  return generateLocaltunnelSubdomain(randomBytes(8));
}
