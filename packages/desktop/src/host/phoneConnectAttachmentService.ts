/**
 * 每条 attachment 连接独享的 phone-connect 服务包装。
 *
 * Web 页面崩溃或连接异常关闭时，Web 端来不及调用 closeStream；Host 必须在
 * 连接销毁时一次性释放该连接登记的预览订阅，否则最后一个可见预览已经消失
 * 却仍保留 watcher 向无人连接转发画面。订阅标识按连接加前缀隔离，避免不同
 * 连接使用相同标识时互相误关。
 */
import { randomUUID } from "node:crypto";
import { Emitter } from "@zcode/rpc";
import type {
  IPhoneConnectService,
  PhoneConnectVideoChunk,
  PhoneConnectWebEncoderControl,
} from "@zcode/services";
import { createServiceLogger } from "@zcode/services/node";
import { DEFAULT_WEB_STREAM_TARGET } from "./phoneConnectWebVideo.js";

const logger = createServiceLogger("phone-connect");

export interface ScopedPhoneConnectService {
  service: IPhoneConnectService;
  dispose(): Promise<void>;
}

export interface ScopePhoneConnectServiceOptions {
  /**
   * 远端浏览器 attachment 不再从普通 RPC 通道收视频帧：画面改走独立视频通道，
   * 因此这里给 `onVideo` 挂一个永不触发的事件。桌面本地 attachment 保持原事件。
   */
  hideVideo?: boolean;
}

export function scopePhoneConnectServiceForAttachment(
  base: IPhoneConnectService,
  options: ScopePhoneConnectServiceOptions = {},
): ScopedPhoneConnectService {
  const prefix = randomUUID();
  const subscriptions = new Set<string>();
  const anonymous: string[] = [];
  let autoSequence = 0;
  let disposed = false;
  // 远端 attachment 只隐藏视频事件；事件函数本身仍存在，ProxyChannel 可正常注册 listen。
  const hiddenVideo = options.hideVideo ? new Emitter<PhoneConnectVideoChunk>() : undefined;
  // Web 编码器只由桌面本地渲染进程持有：远端 attachment 不接收编码控制事件，
  // 也不能提交编码结果或错误影响其他观看者。
  const hiddenEncoderControl = options.hideVideo
    ? new Emitter<PhoneConnectWebEncoderControl>()
    : undefined;
  const idleEncoderControl = (): PhoneConnectWebEncoderControl => ({
    running: false,
    target: { ...DEFAULT_WEB_STREAM_TARGET },
    source: null,
    requestKeyframeId: 0,
  });

  const globalId = (localId: string): string => `${prefix}:${localId}`;

  const handleOpen = async (subscriptionId?: string): Promise<void> => {
    if (disposed) return;
    const localId =
      typeof subscriptionId === "string" && subscriptionId.trim() !== ""
        ? subscriptionId.trim()
        : `auto-${autoSequence++}`;
    if (subscriptionId === undefined) anonymous.push(localId);
    const id = globalId(localId);
    subscriptions.add(id);
    await base.openStream(id);
  };

  const handleClose = async (subscriptionId?: string): Promise<void> => {
    let localId = subscriptionId?.trim();
    if (!localId) localId = anonymous.pop();
    if (!localId) return;
    const id = globalId(localId);
    if (!subscriptions.delete(id)) return;
    await base.closeStream(id);
  };

  const service = new Proxy(base, {
    get(target, property, receiver) {
      if (property === "openStream") return handleOpen;
      if (property === "closeStream") return handleClose;
      if (property === "onVideo" && hiddenVideo) return hiddenVideo.event;
      if (hiddenEncoderControl) {
        if (property === "onWebEncoderControl") return hiddenEncoderControl.event;
        if (property === "getWebEncoderControl") return async () => idleEncoderControl();
        if (
          property === "submitWebVideoMeta" ||
          property === "submitWebVideoChunk" ||
          property === "reportWebEncoderError"
        ) {
          return async () => undefined;
        }
      }
      return Reflect.get(target, property, receiver);
    },
  });

  return {
    service,
    async dispose() {
      if (disposed) return;
      disposed = true;
      hiddenVideo?.dispose();
      hiddenEncoderControl?.dispose();
      const ids = [...subscriptions];
      subscriptions.clear();
      anonymous.length = 0;
      await Promise.all(
        ids.map((id) =>
          base.closeStream(id).catch((error: unknown) => {
            logger.warn("释放断连页面的预览订阅失败", {
              message: error instanceof Error ? error.message : String(error),
            });
          }),
        ),
      );
    },
  };
}
