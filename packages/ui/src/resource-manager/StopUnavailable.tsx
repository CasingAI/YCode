import { useZCodeIntl } from "@/i18n/index.js";

export function StopUnavailable() {
  const { intl } = useZCodeIntl();
  const reason = intl.formatMessage({ id: "resourceManager.cannotStopReason" });
  return (
    <span
      className="shrink-0 cursor-help text-ui-xs text-foreground-subtle"
      aria-disabled="true"
      aria-label={reason}
      title={reason}
    >
      {intl.formatMessage({ id: "resourceManager.cannotStop" })}
    </span>
  );
}
