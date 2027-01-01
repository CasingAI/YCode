import { useCallback, useSyncExternalStore } from "react";
import { LoaderCircleIcon, Volume2Icon } from "lucide-react";
import { MessageAction } from "@/components/ai-elements/message.js";
import { cn } from "@/components/lib/utils.js";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  getReadAloudSnapshot,
  ReadAloudError,
  subscribeReadAloud,
  toggleReadAloud,
} from "@/lib/readAloudPlayer.js";

/** 助手回复操作行的朗读按钮：点击开始朗读，再次点击或点击其他回复时停止当前播放。 */
export function AssistantReadAloudAction({ rowId, text }: { rowId: number; text: string }) {
  const { intl } = useZCodeIntl();
  const state = useSyncExternalStore(
    subscribeReadAloud,
    getReadAloudSnapshot,
    getReadAloudSnapshot,
  );
  const active = state.activeRowId === rowId && state.status !== "idle";
  const loading = active && state.status === "loading";
  const readLabel = intl.formatMessage({ id: "chat.message.readAloud" });
  const stopLabel = intl.formatMessage({ id: "chat.message.stopReading" });
  const label = active ? stopLabel : readLabel;

  const handleToggle = useCallback(() => {
    void toggleReadAloud(rowId, text).catch((error: unknown) => {
      const code = error instanceof ReadAloudError ? error.code : "failed";
      toast(
        intl.formatMessage({
          id: code === "empty" ? "chat.message.readAloud.empty" : "chat.message.readAloud.failed",
        }),
      );
    });
  }, [intl, rowId, text]);

  return (
    <MessageAction
      aria-label={label}
      aria-pressed={active}
      label={label}
      tooltip={label}
      data-testid={`v4-read-aloud-${rowId}`}
      onClick={handleToggle}
    >
      {loading ? (
        <LoaderCircleIcon className="size-3.5 animate-spin" />
      ) : (
        <Volume2Icon className={cn("size-3.5", active && "text-primary")} />
      )}
    </MessageAction>
  );
}
