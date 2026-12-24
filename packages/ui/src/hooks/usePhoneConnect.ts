import { useCallback, useEffect, useRef, useState } from "react";
import type {
  PhoneConnectAccount,
  PhoneConnectDevice,
  PhoneConnectInputAction,
  PhoneConnectLoginState,
  PhoneConnectStatus,
} from "@zcode/services";
import { logger } from "../logger.js";
import { useOptionalServices } from "./useServices.js";

const INITIAL_STATUS: PhoneConnectStatus = {
  state: "stopped",
  streaming: false,
};

const INITIAL_LOGIN: PhoneConnectLoginState = { phase: "idle" };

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
  /**
   * 本地小米账号状态；null = 尚未查询（只在面板打开时查，避免入口挂载即 spawn 进程）。
   */
  account: PhoneConnectAccount | null;
  /** 查询本地账号状态（打开面板时调用）。 */
  refreshAccount: () => Promise<void>;
  /** 扫码登录流程快照（Host 事件驱动）。 */
  login: PhoneConnectLoginState;
  /** 开始扫码登录；前置条件不满足（二进制缺失/已有流程）时抛错给调用方。 */
  startLogin: () => Promise<void>;
  /** 取消进行中的扫码登录。 */
  cancelLogin: () => Promise<void>;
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
  const [account, setAccount] = useState<PhoneConnectAccount | null>(null);
  const [login, setLogin] = useState<PhoneConnectLoginState>(INITIAL_LOGIN);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    if (!service) {
      setStatus(INITIAL_STATUS);
      setAccount(null);
      setLogin(INITIAL_LOGIN);
      return;
    }
    const subscription = service.onDidChangeStatus((next) => {
      if (mountedRef.current) setStatus(next);
    });
    const loginSubscription = service.onDidChangeLogin((next) => {
      if (mountedRef.current) setLogin(next);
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
      loginSubscription.dispose();
    };
  }, [service]);

  const run = useCallback(
    async (
      action: "ensureDaemon" | "startMirror" | "stopMirror" | "stopDaemon",
      params?: string,
    ) => {
      if (!service) return;
      setPending(true);
      try {
        if (action === "startMirror") {
          await service.startMirror(params as string);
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

  /** 打开面板时查询账号状态；失败不阻塞面板（渲染为未登录态）。 */
  const refreshAccount = useCallback(async () => {
    if (!service) return;
    try {
      const next = await service.getAccount();
      if (mountedRef.current) setAccount(next);
    } catch (cause: unknown) {
      logger.warn("[phone-connect] 查询小米账号状态失败", { error: cause });
    }
  }, [service]);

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
    input: useCallback(
      async (action: PhoneConnectInputAction) => {
        if (!service) return;
        // 注入是高频路径（每次 tap/swipe 一条）：不碰 pending、不拉 getStatus
        // 快照——否则每次手势都会让按钮禁用态闪烁、整棵面板重渲染并多一次 RPC。
        // 单次失败不属于会话事实，Host 不改状态投影；这里只记日志。
        try {
          await service.input(action);
        } catch (cause: unknown) {
          logger.warn("[phone-connect] input 失败", { error: cause });
        }
      },
      [service],
    ),
    account,
    refreshAccount,
    login,
    startLogin: useCallback(async () => {
      if (!service) throw new Error("手机互联服务不可用");
      await service.startLogin();
    }, [service]),
    cancelLogin: useCallback(async () => {
      if (!service) return;
      await service.cancelLogin();
    }, [service]),
  };
}
