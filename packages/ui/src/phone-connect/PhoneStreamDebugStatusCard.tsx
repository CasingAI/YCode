import type { PhoneConnectStreamConfigStatus } from "@zcode/services";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { formatMeasured } from "@/phone-connect/phoneStreamDebugModel.js";

/** 调试区里的目标、实际与实测摘要，手机未接受目标参数时明确标注未生效。 */
export function PhoneStreamDebugStatusCard({
  configStatus,
  target,
  ineffective,
}: {
  configStatus: PhoneConnectStreamConfigStatus | undefined;
  target: PhoneConnectStreamConfigStatus["target"];
  ineffective: boolean;
}) {
  const { intl } = useZCodeIntl();
  const codecLabel = (codec: string): string => {
    const normalized = codec.toLowerCase();
    if (normalized === "auto") return intl.formatMessage({ id: "phoneStreamDebug.codec.auto" });
    if (normalized === "h264") return "H.264";
    if (normalized === "hevc") return "HEVC";
    if (normalized === "av1") return "AV1";
    return codec;
  };
  const targetBitrate =
    target.bitrateKbps > 0
      ? `${target.bitrateKbps} kbps`
      : intl.formatMessage({ id: "phoneStreamDebug.codec.auto" });
  const actual = configStatus?.actual;
  const measured = configStatus?.measured;
  const targetText =
    target.width === 0 && target.height === 0
      ? intl.formatMessage(
          { id: "phoneStreamDebug.targetOriginal" },
          {
            codec: codecLabel(target.codec),
            fps: target.fps,
            bitrate: targetBitrate,
          },
        )
      : intl.formatMessage(
          { id: "phoneStreamDebug.targetValue" },
          {
            width: target.width,
            height: target.height,
            codec: codecLabel(target.codec),
            fps: target.fps,
            bitrate: targetBitrate,
          },
        );
  const actualText = actual
    ? intl.formatMessage(
        { id: "phoneStreamDebug.actualValue" },
        {
          width: actual.width,
          height: actual.height,
          codec: codecLabel(actual.codec),
        },
      )
    : intl.formatMessage({ id: "phoneStreamDebug.empty" });
  const measuredText = measured
    ? intl.formatMessage(
        { id: "phoneStreamDebug.measuredValue" },
        {
          fps: formatMeasured(measured.fps),
          bitrate: formatMeasured(measured.bitrateKbps),
        },
      )
    : intl.formatMessage({ id: "phoneStreamDebug.empty" });

  return (
    <div className="flex flex-col gap-1 rounded-md border border-border bg-background/40 p-2 text-ui-xs">
      <div className="flex items-start gap-2">
        <span className="w-14 shrink-0 text-foreground-subtlest">
          {intl.formatMessage({ id: "phoneStreamDebug.targetLabel" })}
        </span>
        <span className="min-w-0 break-words text-foreground">{targetText}</span>
      </div>
      <div className="flex items-start gap-2">
        <span className="w-14 shrink-0 text-foreground-subtlest">
          {intl.formatMessage({ id: "phoneStreamDebug.actualLabel" })}
        </span>
        <span className="flex min-w-0 flex-wrap items-center gap-1.5 break-words text-foreground">
          <span>{actualText}</span>
          {ineffective ? (
            <span className="rounded bg-warning/15 px-1.5 py-0.5 font-medium text-warning">
              {intl.formatMessage({ id: "phoneStreamDebug.ineffective" })}
            </span>
          ) : null}
        </span>
      </div>
      <div className="flex items-start gap-2">
        <span className="w-14 shrink-0 text-foreground-subtlest">
          {intl.formatMessage({ id: "phoneStreamDebug.measuredLabel" })}
        </span>
        <span className="min-w-0 break-words text-foreground">{measuredText}</span>
      </div>
    </div>
  );
}
