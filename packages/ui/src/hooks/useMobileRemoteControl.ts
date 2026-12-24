import { useCallback, useEffect, useRef, useState } from "react";
import type {
  MobileRemoteControlConfigPatch,
  MobileRemoteControlStartParams,
  MobileRemoteControlStatus,
  PublicTunnelCreateParams,
} from "@zcode/services";
import { logger } from "../logger.js";
import { useOptionalServices } from "./useServices.js";

const INITIAL_STATUS: MobileRemoteControlStatus = {
  state: "stopped",
  enabled: false,
  lanUrls: [],
  connectedClients: 0,
  // config 是必填快照：Host 发布的每份状态都带；这里的默认值对应"从未配置过"。
  config: { defaultPublicProvider: "cloudflare-quick", cloudflareNamedTokenSet: false },
};

export interface MobileRemoteControlView {
  /** 当前 attachment 是否提供远控服务；false 表示本平台不该出现入口。 */
  available: boolean;
  status: MobileRemoteControlStatus;
  /** start/stop/重置等短请求进行中；创建公网链接是长操作，由 public.state 自己驱动。 */
  pending: boolean;
  start: (params?: MobileRemoteControlStartParams) => Promise<void>;
  stop: () => Promise<void>;
  /** 维护动作：换 token 并立即生效（运行中会按同端口重建监听）。 */
  resetToken: () => Promise<void>;
  /** 创建公网临时链接；参数与失败原因都交给 Host，UI 不自己判断。 */
  createPublicUrl: (params: PublicTunnelCreateParams) => Promise<void>;
  /** 关闭公网链接：终止隧道进程，公网地址立即失效。 */
  closePublicUrl: () => Promise<void>;
  /** 更新高级配置（设置 → 网络 → 远程控制）；参数非法时 Host 抛带可读文案的 Error。 */
  updateConfig: (patch: MobileRemoteControlConfigPatch) => Promise<void>;
}

/**
 * 订阅窗口 Host 的远控状态。
 *
 * UI 不持有状态：这里只把 Host 的快照与事件转成 React 状态，所有变更一律回落 Host。
 */
export function useMobileRemoteControl(): MobileRemoteControlView {
  const services = useOptionalServices();
  const service = services?.mobileRemoteControlService;
  const [status, setStatus] = useState<MobileRemoteControlStatus>(INITIAL_STATUS);
  const [pending, setPending] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    if (!service) {
      setStatus(INITIAL_STATUS);
      return;
    }
    // onDidChangeStatus 是事件属性（Event 函数），不是 RPC 方法：直接调用即订阅。
    const subscription = service.onDidChangeStatus((next) => {
      if (mountedRef.current) setStatus(next);
    });
    void service.getStatus().then(
      (next) => {
        if (mountedRef.current) setStatus(next);
      },
      (cause: unknown) => {
        logger.warn("[mobile-remote] 读取远控状态失败", { error: cause });
      },
    );
    return () => {
      mountedRef.current = false;
      subscription.dispose();
    };
  }, [service]);

  const run = useCallback(
    async (
      action:
        | "start"
        | "stop"
        | "resetToken"
        | "createPublicUrl"
        | "closePublicUrl"
        | "updateConfig",
      params?:
        | MobileRemoteControlStartParams
        | PublicTunnelCreateParams
        | MobileRemoteControlConfigPatch,
    ) => {
      if (!service) return;
      if (action !== "createPublicUrl") setPending(true);
      try {
        const next =
          action === "start"
            ? await service.start(params as MobileRemoteControlStartParams | undefined)
            : action === "stop"
              ? await service.stop()
              : action === "resetToken"
                ? await service.resetToken()
                : action === "createPublicUrl"
                  ? await service.createPublicUrl(params as PublicTunnelCreateParams)
                  : action === "updateConfig"
                    ? await service.updateConfig(params as MobileRemoteControlConfigPatch)
                    : await service.closePublicUrl();
        if (mountedRef.current) setStatus(next);
      } catch (cause: unknown) {
        // 失败原因由 Host 通过状态事件广播；这里只记日志，不另造一份错误态。
        // 唯一例外是 updateConfig：参数校验错误 Host 抛可读文案，设置页要拿它展示。
        logger.warn(`[mobile-remote] 远控 ${action} 失败`, { error: cause });
        if (action === "updateConfig") {
          throw cause;
        }
      } finally {
        // 创建隧道可能等待 30–60 秒：不能把停止、取消一起锁住，状态由 public.state 驱动。
        if (action !== "createPublicUrl" && mountedRef.current) setPending(false);
      }
    },
    [service],
  );

  return {
    available: Boolean(service),
    status,
    pending,
    start: useCallback((params?: MobileRemoteControlStartParams) => run("start", params), [run]),
    stop: useCallback(() => run("stop"), [run]),
    resetToken: useCallback(() => run("resetToken"), [run]),
    createPublicUrl: useCallback(
      (params: PublicTunnelCreateParams) => run("createPublicUrl", params),
      [run],
    ),
    closePublicUrl: useCallback(() => run("closePublicUrl"), [run]),
    // 校验错误要冒泡给设置页展示，所以 updateConfig 不吞异常。
    updateConfig: useCallback(
      (patch: MobileRemoteControlConfigPatch) => run("updateConfig", patch),
      [run],
    ),
  };
}
