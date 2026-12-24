import { useCallback, useEffect, useRef, useState } from "react";
import type {
  PhoneConnectDevice,
  PhoneConnectInputAction,
  PhoneConnectStatus,
} from "@zcode/services";
import { logger } from "../logger.js";
import { useOptionalServices } from "./useServices.js";

const INITIAL_STATUS: PhoneConnectStatus = {
  state: "stopped",
  streaming: false,
};

export interface PhoneConnectView {
  /** 当前 attachment 是否提供手机互联服务；false 表示本平台不该出现入口。 */
  available: boolean;
  status: PhoneConnectStatus;
  /** 请求进行中，用于禁用按钮而不是自己维护状态机。 */
  pending: boolean;
  /** 幂等确保 daemon 在跑（复用或 spawn）。 */
  ensureDaemon: () => Promise<void>;
  /**
   * 列出局域网自动发现的手机（内部先 ensureDaemon）。
   * 失败直接抛错给调用方（面板自己渲染设备区的错误态），不走 pending。
   */
  listDevices: () => Promise<PhoneConnectDevice[]>;
  /** 打开投屏会话；`target` 是 `did:xxx` / `name:xxx` / `ip:port`。 */
  startMirror: (target: string) => Promise<void>;
  /** 关闭投屏会话（daemon 保留）。 */
  stopMirror: () => Promise<void>;
  /** 停止 daemon（只对自己 spawn 的实例生效）。 */
  stopDaemon: () => Promise<void>;
  /** 注入一次触控/文本/按键。 */
  input: (action: PhoneConnectInputAction) => Promise<void>;
}

/**
 * 订阅窗口 Host 的手机互联状态。
 *
 * UI 不持有状态：这里只把 Host 的快照与事件转成 React 状态，所有变更一律回落 Host。
 * AU 视频帧不走这里（60fps 不能 setState）：面板直接订阅 service.onVideo，
 * 经解码器渲染到 canvas。
 */
export function usePhoneConnect(): PhoneConnectView {
  const services = useOptionalServices();
  const service = services?.phoneConnectService;
  const [status, setStatus] = useState<PhoneConnectStatus>(INITIAL_STATUS);
  const [pending, setPending] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    if (!service) {
      setStatus(INITIAL_STATUS);
      return;
    }
    const subscription = service.onDidChangeStatus((next) => {
      if (mountedRef.current) setStatus(next);
    });
    void service.getStatus().then(
      (next) => {
        if (mountedRef.current) setStatus(next);
      },
      (cause: unknown) => {
        logger.warn("[phone-connect] 读取手机互联状态失败", { error: cause });
      },
    );
    return () => {
      mountedRef.current = false;
      subscription.dispose();
    };
  }, [service]);

  const run = useCallback(
    async (
      action: "ensureDaemon" | "startMirror" | "stopMirror" | "stopDaemon" | "input",
      params?: string | PhoneConnectInputAction,
    ) => {
      if (!service) return;
      setPending(true);
      try {
        if (action === "startMirror") {
          await service.startMirror(params as string);
        } else if (action === "input") {
          await service.input(params as PhoneConnectInputAction);
        } else if (action === "stopMirror") {
          await service.stopMirror();
        } else if (action === "stopDaemon") {
          await service.stopDaemon();
        } else {
          await service.ensureDaemon();
        }
        // 成功后的状态由 onDidChangeStatus 广播；这里补一次快照兜底事件合并窗口。
        if (mountedRef.current) setStatus(await service.getStatus());
      } catch (cause: unknown) {
        // 失败原因由 Host 通过状态事件广播；这里只记日志，不另造一份错误态。
        logger.warn(`[phone-connect] ${action} 失败`, { error: cause });
      } finally {
        if (mountedRef.current) setPending(false);
      }
    },
    [service],
  );

  return {
    available: Boolean(service),
    status,
    pending,
    ensureDaemon: useCallback(() => run("ensureDaemon"), [run]),
    listDevices: useCallback(async (): Promise<PhoneConnectDevice[]> => {
      if (!service) throw new Error("手机互联服务不可用");
      return service.listDevices();
    }, [service]),
    startMirror: useCallback((target: string) => run("startMirror", target), [run]),
    stopMirror: useCallback(() => run("stopMirror"), [run]),
    stopDaemon: useCallback(() => run("stopDaemon"), [run]),
    input: useCallback((action: PhoneConnectInputAction) => run("input", action), [run]),
  };
}
