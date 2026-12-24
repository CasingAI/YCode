import { useEffect, useState, type ReactNode } from "react";
import { Check, ChevronDown, ChevronRight, Copy } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { writeTextToClipboard } from "@/lib/clipboard.js";
import { useQrDataUrl } from "./useQrDataUrl.js";

/**
 * 复制按钮：自带「已复制」对勾与失败 toast，主链接与备选地址共用一份实现。
 */
export function CopyLinkButton({
  text,
  testId,
  ariaLabelId,
}: {
  text: string;
  testId?: string;
  ariaLabelId?: string;
}) {
  const { intl } = useZCodeIntl();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const handleCopy = () => {
    void writeTextToClipboard(text).then(
      () => setCopied(true),
      (error: unknown) => {
        toast(
          intl.formatMessage(
            { id: "clipboard.copyFailed" },
            { error: error instanceof Error ? error.message : String(error) },
          ),
          { variant: "warning" },
        );
      },
    );
  };

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      data-testid={testId}
      aria-label={intl.formatMessage({ id: ariaLabelId ?? "mobileRemote.copy" })}
      onClick={handleCopy}
    >
      {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
    </Button>
  );
}

/**
 * 「二维码 + 链接行」入口卡：局域网与公网共用同一套布局，
 * 保证同一时刻只出现一个二维码、链接行只有一组复制/展开控件。
 *
 * 链接默认单行省略——token 是访问凭据，完整内容靠「展开完整链接」查看，
 * 复制按钮始终复制完整地址。
 */
export function AccessCard({
  url,
  qrAlt,
  qrTestId,
  linkTestId,
  copyTestId,
  expandTestId,
  header,
  children,
}: {
  url: string;
  qrAlt: string;
  qrTestId?: string;
  linkTestId?: string;
  copyTestId?: string;
  expandTestId?: string;
  /** 链接行上方的附加行（如公网徽标）。 */
  header?: ReactNode;
  children?: ReactNode;
}) {
  const { intl } = useZCodeIntl();
  const qrDataUrl = useQrDataUrl(url);
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="flex items-start gap-4">
      {qrDataUrl ? (
        <img
          data-testid={qrTestId}
          src={qrDataUrl}
          alt={qrAlt}
          className="aspect-square w-40 shrink-0 rounded-lg bg-white p-2"
        />
      ) : null}
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        {header}
        <div className="flex min-w-0 items-start gap-0.5 rounded-lg border border-border bg-surface py-1 pr-1 pl-2">
          <code
            data-testid={linkTestId}
            className={cn(
              "min-w-0 flex-1 font-mono text-ui-sm text-foreground",
              expanded ? "break-all whitespace-pre-wrap" : "truncate",
            )}
          >
            {url}
          </code>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid={expandTestId}
            aria-expanded={expanded}
            aria-label={intl.formatMessage({
              id: expanded ? "mobileRemote.link.collapse" : "mobileRemote.link.expand",
            })}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
          </Button>
          <CopyLinkButton text={url} testId={copyTestId} />
        </div>
        {children}
      </div>
    </div>
  );
}

/**
 * 「其他网卡地址」折叠列表：默认只显示数量，展开后逐条完整展示（含 token）
 * 并配独立复制按钮——备选地址必须是可直接打开的完整链接，这条规则不变。
 */
export function OtherAddressList({ urls, testId }: { urls: string[]; testId?: string }) {
  const { intl } = useZCodeIntl();
  const [open, setOpen] = useState(false);
  if (urls.length === 0) return null;

  return (
    <div>
      <button
        type="button"
        data-testid={testId}
        aria-expanded={open}
        className="inline-flex items-center gap-1 text-ui-sm text-foreground-subtle hover:text-foreground"
        onClick={() => setOpen((value) => !value)}
      >
        {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        {intl.formatMessage({ id: "mobileRemote.otherAddresses" }, { count: urls.length })}
      </button>
      {open ? (
        <ul className="mt-1.5 flex flex-col gap-1.5">
          {urls.map((url) => (
            <li
              key={url}
              className="flex min-w-0 items-center gap-0.5 rounded-md border border-border bg-surface py-0.5 pr-0.5 pl-2"
            >
              <code className="min-w-0 flex-1 font-mono text-ui-xs break-all text-foreground-subtle">
                {url}
              </code>
              <CopyLinkButton text={url} />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
