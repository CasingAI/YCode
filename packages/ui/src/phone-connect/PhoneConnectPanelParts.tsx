import { Button } from "@/components/ui/button.js";
import type { PhoneConnectView } from "@/hooks/usePhoneConnect.js";
import {
  TID_PHONE_CONNECT_ERROR,
  TID_PHONE_CONNECT_NAV_BACK,
  TID_PHONE_CONNECT_NAV_HOME,
  TID_PHONE_CONNECT_RETRY,
  TID_PHONE_CONNECT_RETRY_DEVICE,
} from "@zcode/shared";

/** errorCode → 人话主文案；技术详情（daemon/code 等）只作次要行。 */
export function errorHeadlineId(errorCode: string | undefined): string {
  if (errorCode === "binary-missing") return "phoneConnect.error.binaryMissing";
  if (errorCode === "command-failed") return "phoneConnect.error.commandFailed";
  if (errorCode === "busy") return "phoneConnect.error.busy";
  return "phoneConnect.error.daemonFailed";
}

export function streamingStatusText(
  intl: { formatMessage: (descriptor: { id: string }) => string },
  streaming: boolean,
): string {
  return intl.formatMessage({
    id: streaming ? "phoneConnect.status.streaming" : "phoneConnect.status.idle",
  });
}

/** 错误的主文案与次要详情行：整卡与横幅两种形态共用同一结构。 */
function ErrorDetail({ headline, detail }: { headline: string | null; detail?: string | null }) {
  return (
    <div data-testid={TID_PHONE_CONNECT_ERROR} role="alert" className="flex flex-col gap-1">
      {headline ? (
        <p className="text-ui-sm font-medium text-destructive">{headline}</p>
      ) : null}
      {detail ? <p className="text-ui-xs break-words text-foreground-subtlest">{detail}</p> : null}
    </div>
  );
}

/** 引导页/连接阶段的失败整卡（spec「面板交互」）：重试 = 重新连接（重搜设备）。 */
export function PhoneConnectErrorCard({
  headline,
  detail,
  retryLabel,
  onRetry,
}: {
  headline: string | null;
  detail?: string | null;
  retryLabel: string;
  onRetry: () => void;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-5">
      <ErrorDetail headline={headline} detail={detail} />
      <Button
        type="button"
        variant="outline"
        data-testid={TID_PHONE_CONNECT_RETRY}
        onClick={onRetry}
      >
        {retryLabel}
      </Button>
    </div>
  );
}

/** 设备列表页内 mirror-start 失败横幅：列表保留、可换设备，重试 = 重连上次选中的设备。 */
export function PhoneConnectErrorBanner({
  headline,
  detail,
  retryLabel,
  onRetry,
  disabled = false,
}: {
  headline: string | null;
  detail?: string | null;
  /** 缺省（无上次选中设备）时不渲染重试按钮。 */
  retryLabel?: string;
  onRetry?: () => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex flex-col gap-2 rounded-xl border border-border bg-surface px-3 py-2.5">
      <ErrorDetail headline={headline} detail={detail} />
      {retryLabel && onRetry ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid={TID_PHONE_CONNECT_RETRY_DEVICE}
          disabled={disabled}
          onClick={onRetry}
        >
          {retryLabel}
        </Button>
      ) : null}
    </div>
  );
}

export function NavButton({
  testId,
  label,
  view,
  disabled = false,
}: {
  testId: string;
  label: string;
  view: PhoneConnectView;
  disabled?: boolean;
}) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      data-testid={testId}
      disabled={view.pending || disabled}
      onClick={() => void view.input({ kind: "nav", nav: navKeyFor(testId) })}
    >
      {label}
    </Button>
  );
}

function navKeyFor(testId: string): "home" | "back" | "recents" {
  if (testId === TID_PHONE_CONNECT_NAV_HOME) return "home";
  if (testId === TID_PHONE_CONNECT_NAV_BACK) return "back";
  return "recents";
}
