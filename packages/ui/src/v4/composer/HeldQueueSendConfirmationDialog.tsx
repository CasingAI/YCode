// 暂停队列二次确认弹窗（pane 唯一所有者，docs/specs/plan-card-execute.md 规则 61/64）。
// Composer 与计划卡的提交各自上报 HeldQueueSendConfirmationRequest，这里只负责渲染：
// settling 期间按钮禁用、弹窗不可关闭；失败时请求不变，按钮恢复供重试。
import { XIcon } from "lucide-react";
import {
  TID_V4_COMPOSER_CLEAR_QUEUE_SEND,
  TID_V4_COMPOSER_KEEP_QUEUE_SEND,
  TID_V4_PAUSED_QUEUE_SEND_DIALOG,
} from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Spinner } from "@/components/ui/spinner.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type {
  HeldQueueDisposition,
  HeldQueueSendConfirmationRequest,
} from "./heldQueueSendConfirmation.js";

interface HeldQueueSendConfirmationDialogProps {
  request: HeldQueueSendConfirmationRequest | null;
  /** 继续动作进行中：按钮禁用、弹窗不可关闭；与请求方提交的 pending 同窗口。 */
  settling: boolean;
  onSettle: (disposition: HeldQueueDisposition) => void;
  onCancel: () => void;
}

export function HeldQueueSendConfirmationDialog({
  request,
  settling,
  onSettle,
  onCancel,
}: HeldQueueSendConfirmationDialogProps) {
  const { intl } = useZCodeIntl();
  return (
    <Dialog
      open={request !== null}
      onOpenChange={(open) => {
        if (!open && !settling) onCancel();
      }}
    >
      <DialogContent
        data-testid={TID_V4_PAUSED_QUEUE_SEND_DIALOG}
        showCloseButton={false}
        className="max-w-xl gap-6 p-6 sm:p-8"
      >
        <DialogClose asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-md"
            disabled={settling}
            aria-label={intl.formatMessage({ id: "common.close" })}
            className="absolute top-4 right-4"
          >
            <XIcon className="size-5" />
          </Button>
        </DialogClose>
        <DialogHeader className="gap-3 pr-8">
          <DialogTitle className="text-xl font-semibold sm:text-2xl">
            {intl.formatMessage({ id: "chat.queue.sendConfirm.title" })}
          </DialogTitle>
          <DialogDescription className="text-ui-base sm:text-ui-lg">
            {intl.formatMessage(
              { id: "chat.queue.sendConfirm.description" },
              { count: String(request?.queueItemIds.length ?? 0) },
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="gap-3 sm:gap-3">
          <Button
            type="button"
            variant="destructive"
            size="lg"
            data-testid={TID_V4_COMPOSER_CLEAR_QUEUE_SEND}
            disabled={settling}
            className="min-w-32 rounded-full"
            onClick={() => onSettle("clearQueueAndSend")}
          >
            {intl.formatMessage({ id: "chat.queue.sendConfirm.clear" })}
          </Button>
          <Button
            type="button"
            size="lg"
            data-testid={TID_V4_COMPOSER_KEEP_QUEUE_SEND}
            disabled={settling}
            className="min-w-32 rounded-full"
            onClick={() => onSettle("keepQueueAndSend")}
          >
            {settling ? <Spinner className="size-4" /> : null}
            {intl.formatMessage({ id: "chat.queue.sendConfirm.keep" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
