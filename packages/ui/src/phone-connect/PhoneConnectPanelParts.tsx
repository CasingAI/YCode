import { Button } from "@/components/ui/button.js";
import type { PhoneConnectView } from "@/hooks/usePhoneConnect.js";
import { TID_PHONE_CONNECT_NAV_BACK, TID_PHONE_CONNECT_NAV_HOME } from "@zcode/shared";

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
