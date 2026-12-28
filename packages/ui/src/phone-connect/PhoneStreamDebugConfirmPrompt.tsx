import { TID_PHONE_STREAM_DEBUG_CANCEL, TID_PHONE_STREAM_DEBUG_CONFIRM } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/** AI 正在操作手机时，应用画面参数前提醒可能短暂影响正在进行的动作。 */
export function PhoneStreamDebugConfirmPrompt({
  onCancel,
  onConfirm,
}: {
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { intl } = useZCodeIntl();
  return (
    <div
      role="alert"
      className="flex flex-col gap-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-ui-xs text-foreground"
    >
      <p className="break-words">{intl.formatMessage({ id: "phoneStreamDebug.aiWarning" })}</p>
      <div className="flex items-center justify-end gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid={TID_PHONE_STREAM_DEBUG_CANCEL}
          onClick={onCancel}
        >
          {intl.formatMessage({ id: "phoneStreamDebug.cancel" })}
        </Button>
        <Button
          type="button"
          variant="warning"
          size="sm"
          data-testid={TID_PHONE_STREAM_DEBUG_CONFIRM}
          onClick={onConfirm}
        >
          {intl.formatMessage({ id: "phoneStreamDebug.confirmContinue" })}
        </Button>
      </div>
    </div>
  );
}
