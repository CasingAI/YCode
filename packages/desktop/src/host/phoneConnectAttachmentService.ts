/**
 * 每条 attachment 连接独享的 phone-connect 服务包装。
 *
 * Web 页面崩溃或连接异常关闭时，Web 端来不及调用 closeStream；Host 必须在
 * 连接销毁时一次性释放该连接登记的预览订阅，否则最后一个可见预览已经消失
 * 却仍保留 watcher 向无人连接转发画面。订阅标识按连接加前缀隔离，避免不同
 * 连接使用相同标识时互相误关。
 */
import { randomUUID } from "node:crypto";
import type { IPhoneConnectService } from "@zcode/services";
import { createServiceLogger } from "@zcode/services/node";

const logger = createServiceLogger("phone-connect");

export interface ScopedPhoneConnectService {
  service: IPhoneConnectService;
  dispose(): Promise<void>;
}

export function scopePhoneConnectServiceForAttachment(
  base: IPhoneConnectService,
): ScopedPhoneConnectService {
  const prefix = randomUUID();
  const subscriptions = new Set<string>();
  const anonymous: string[] = [];
  let autoSequence = 0;
  let disposed = false;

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
      return Reflect.get(target, property, receiver);
    },
  });

  return {
    service,
    async dispose() {
      if (disposed) return;
      disposed = true;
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
