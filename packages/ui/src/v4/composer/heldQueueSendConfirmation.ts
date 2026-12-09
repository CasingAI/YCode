// 暂停队列发送确认的 pane 级控制器（docs/specs/plan-card-execute.md 规则 61/64）。
//
// 确认弹窗状态全组件树只有一份：SessionPane 持有本 hook，Composer 与计划卡的
// 提交都经 `replace` 上报请求、经同一份弹窗确认/取消。请求携带冻结的继续闭包
// （Composer 的 submit / 计划卡的 handleSendText），确认后按 disposition 只继续
// 一次；取消则不发送、不丢草稿、不残留加载态。
import { useCallback, useMemo, useRef, useState } from "react";

export type HeldQueueDisposition = "clearQueueAndSend" | "keepQueueAndSend";

export interface HeldQueueSendConfirmationRequest {
  /** 弹窗打开时看到的暂停队列 ID（描述计数 + CLI 拦跨端竞态的冻结值）。 */
  queueItemIds: readonly string[];
  /**
   * 确认后按 disposition 继续该次冻结的提交。返回的 promise 落定表示本次
   * 继续动作结束（成功/失败/stale 重确认），控制器据此解除 settling。
   */
  continueWithDisposition: (disposition: HeldQueueDisposition) => Promise<void>;
  /** 取消/关闭：不发送、不丢草稿；telemetry 收尾由请求方闭包自带。 */
  cancel: () => void;
}

export interface HeldQueueSendConfirmationController {
  /** 当前打开的确认请求；null 表示弹窗关闭。 */
  request: HeldQueueSendConfirmationRequest | null;
  /** 继续动作进行中：弹窗按钮禁用 + spinner，与 composer 提交 pending 同窗口。 */
  settling: boolean;
  /** Composer / 计划卡上报：打开或替换（stale 重确认）；null 关闭并复位 settling。 */
  replace: (request: HeldQueueSendConfirmationRequest | null) => void;
  /** 弹窗确认按钮：重复点击在 settling 期间被吞，确认后只继续一次。 */
  settleWith: (disposition: HeldQueueDisposition) => void;
  /** 弹窗取消/关闭：调用请求自带的 cancel 收尾并关闭。settling 期间不可取消。 */
  cancelAndClose: () => void;
}

export function useHeldQueueSendConfirmation(): HeldQueueSendConfirmationController {
  const [request, setRequest] = useState<HeldQueueSendConfirmationRequest | null>(null);
  const [settling, setSettling] = useState(false);
  const settlingRef = useRef(false);

  const replace = useCallback((next: HeldQueueSendConfirmationRequest | null) => {
    // 新请求（stale 重确认）与关闭都代表上一轮继续动作已出结果或被取代。
    settlingRef.current = false;
    setSettling(false);
    setRequest(next);
  }, []);

  const settleWith = useCallback(
    (disposition: HeldQueueDisposition) => {
      if (!request || settlingRef.current) return;
      settlingRef.current = true;
      setSettling(true);
      void request
        .continueWithDisposition(disposition)
        .finally(() => {
          // 继续动作失败时弹窗保持打开供重试；成功路径由请求方上报 replace(null) 关闭。
          settlingRef.current = false;
          setSettling(false);
        })
        // finally 会透传 rejection；失败已由请求方自己呈现（横幅/弹窗保持打开），这里吞掉防未处理拒绝。
        .catch(() => undefined);
    },
    [request],
  );

  const cancelAndClose = useCallback(() => {
    if (!request || settlingRef.current) return;
    request.cancel();
    settlingRef.current = false;
    setSettling(false);
    setRequest(null);
  }, [request]);

  // 控制器对象按字段 memo：SessionPane 把它收进 useCallback 依赖（handleExecutePlan、
  // rowContext busy），逐帧新对象会让下游回调与 memo 全部失效。
  return useMemo(
    () => ({ request, settling, replace, settleWith, cancelAndClose }),
    [request, settling, replace, settleWith, cancelAndClose],
  );
}
