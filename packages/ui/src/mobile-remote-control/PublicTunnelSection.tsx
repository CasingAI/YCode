import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Loader2 } from "lucide-react";
import {
  PUBLIC_TUNNEL_PROVIDERS,
  findPublicTunnelProvider,
  validatePublicTunnelParams,
  type PublicTunnelProviderId,
} from "@zcode/services";
import {
  TID_MOBILE_REMOTE_PUBLIC_CLOSE,
  TID_MOBILE_REMOTE_PUBLIC_COPY,
  TID_MOBILE_REMOTE_PUBLIC_CREATE,
  TID_MOBILE_REMOTE_PUBLIC_ERROR,
  TID_MOBILE_REMOTE_PUBLIC_PROVIDER,
  TID_MOBILE_REMOTE_PUBLIC_QR,
  TID_MOBILE_REMOTE_PUBLIC_RAW_LOG,
  TID_MOBILE_REMOTE_PUBLIC_SUBDOMAIN,
  TID_MOBILE_REMOTE_PUBLIC_URL,
} from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { MobileRemoteControlView } from "@/hooks/useMobileRemoteControl.js";
import { AccessCard } from "@/mobile-remote-control/AccessCard.js";

/**
 * 「公网」tab 的面板。
 *
 * 纯展示 + 表单：状态全部来自 `view.status.public`（Host 的唯一事实来源），
 * 这里只负责收集 Provider 与子域名、调用 `createPublicUrl` / `closePublicUrl`。
 *
 * Provider 目录读的是服务层的 `PUBLIC_TUNNEL_PROVIDERS`，UI 不维护第二份清单；
 * 子域名的合法性也用服务层同一套校验，不在 UI 里另写一份正则。
 *
 * 失败展示：Host 的 error 首行是人话摘要（含识别出的限流处置建议），
 * 其余是隧道进程原始输出，折叠在「查看原始日志」里，不再整段撑满弹窗。
 */
export function PublicTunnelSection({ view }: { view: MobileRemoteControlView }) {
  const { intl } = useZCodeIntl();
  const { status } = view;
  const publicStatus = status.public;
  // 下拉初始选中项来自设置的「默认隧道服务商」；设置变化时跟随。
  const [provider, setProvider] = useState<PublicTunnelProviderId>(
    status.config.defaultPublicProvider,
  );
  const [subdomain, setSubdomain] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [rawLogOpen, setRawLogOpen] = useState(false);
  /** 用户点了「改用固定域名隧道」后收起错误、回到表单；换一条错误会重新展开。 */
  const [errorDismissed, setErrorDismissed] = useState(false);

  useEffect(() => {
    setProvider(status.config.defaultPublicProvider);
  }, [status.config.defaultPublicProvider]);

  const remoteRunning = status.state === "running";
  const creating = publicStatus?.state === "starting";
  const publicUrl = publicStatus?.state === "running" ? publicStatus.url : undefined;
  const descriptor = findPublicTunnelProvider(provider);
  const needsSubdomain = descriptor?.requiresSubdomain ?? false;
  const needsCredential = descriptor?.requiresToken ?? false;
  // named 的凭据在设置里配置，弹窗创建时不收集参数：没配好就本地禁用创建并引导过去。
  const namedConfigured =
    status.config.cloudflareNamedTokenSet && Boolean(status.config.cloudflarePublicUrl);

  // 错误按首个换行拆成「摘要 + 原始日志」：首行是 Host 拼的可读原因，
  // 其余是进程输出。没有换行就只有摘要、没有日志区。
  const rawError = publicStatus?.state === "error" ? (publicStatus.error ?? "") : "";
  const newlineIndex = rawError.indexOf("\n");
  const errorSummary =
    rawError.length > 0
      ? intl.formatMessage(
          { id: "mobileRemote.public.error.failed" },
          { detail: newlineIndex === -1 ? rawError : rawError.slice(0, newlineIndex) },
        )
      : null;
  const errorLog = newlineIndex === -1 ? null : rawError.slice(newlineIndex + 1);

  useEffect(() => {
    setErrorDismissed(false);
    setRawLogOpen(false);
  }, [rawError]);

  const handleCreate = () => {
    if (!remoteRunning) return;
    setFormError(null);
    const trimmed = subdomain.trim();
    // 缺项在本地先拦一道：不让用户白等一次隧道启动失败。
    // 校验规则来自服务层契约，Host 侧用的是同一份。
    if (needsSubdomain && trimmed && validatePublicTunnelParams({ provider, subdomain: trimmed })) {
      setFormError(intl.formatMessage({ id: "mobileRemote.public.error.invalidSubdomain" }));
      return;
    }
    void view.createPublicUrl({
      provider,
      ...(needsSubdomain && trimmed ? { subdomain: trimmed } : {}),
    });
  };

  if (publicUrl) {
    return (
      <AccessCard
        url={publicUrl}
        qrAlt={intl.formatMessage({ id: "mobileRemote.public.qrAlt" })}
        qrTestId={TID_MOBILE_REMOTE_PUBLIC_QR}
        linkTestId={TID_MOBILE_REMOTE_PUBLIC_URL}
        copyTestId={TID_MOBILE_REMOTE_PUBLIC_COPY}
        header={
          <span className="inline-flex items-center gap-1.5 self-start rounded-md bg-accent px-1.5 py-0.5 text-ui-xs text-foreground-subtle">
            {intl.formatMessage({ id: "mobileRemote.public.badge" })}
          </span>
        }
      >
        <p className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "mobileRemote.public.qrHint" })}
        </p>
        <p className="text-ui-xs text-foreground-subtlest">
          {intl.formatMessage({ id: "mobileRemote.public.sensitiveHint" })}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="self-start"
          data-testid={TID_MOBILE_REMOTE_PUBLIC_CLOSE}
          disabled={view.pending}
          onClick={() => void view.closePublicUrl()}
        >
          {intl.formatMessage({ id: "mobileRemote.public.close" })}
        </Button>
      </AccessCard>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      {errorSummary && !errorDismissed ? (
        <div
          data-testid={TID_MOBILE_REMOTE_PUBLIC_ERROR}
          role="alert"
          className="flex flex-col gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2"
        >
          <p className="text-ui-sm break-words whitespace-pre-wrap text-destructive">
            {errorSummary}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={creating || view.pending}
              onClick={handleCreate}
            >
              {intl.formatMessage({ id: "mobileRemote.retry" })}
            </Button>
            {provider !== "localtunnel" ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setProvider("localtunnel");
                  setFormError(null);
                  setErrorDismissed(true);
                }}
              >
                {intl.formatMessage({ id: "mobileRemote.public.switchProvider" })}
              </Button>
            ) : null}
          </div>
          {errorLog ? (
            <div>
              <button
                type="button"
                data-testid={TID_MOBILE_REMOTE_PUBLIC_RAW_LOG}
                aria-expanded={rawLogOpen}
                className="inline-flex items-center gap-1 text-ui-xs text-foreground-subtle hover:text-foreground"
                onClick={() => setRawLogOpen((value) => !value)}
              >
                {rawLogOpen ? (
                  <ChevronDown className="size-3.5" />
                ) : (
                  <ChevronRight className="size-3.5" />
                )}
                {intl.formatMessage({ id: "mobileRemote.public.rawLog" })}
              </button>
              {rawLogOpen ? (
                <pre className="mt-1 max-h-32 overflow-y-auto rounded-md bg-surface p-2 font-mono text-ui-xs break-all whitespace-pre-wrap text-foreground-subtlest">
                  {errorLog}
                </pre>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="flex min-w-0 flex-col gap-2.5">
        <div className="flex flex-col gap-1">
          <Label htmlFor="mobile-remote-public-provider" className="text-ui-sm">
            {intl.formatMessage({ id: "mobileRemote.public.providerLabel" })}
          </Label>
          <Select
            value={provider}
            onValueChange={(next) => {
              setProvider(next as PublicTunnelProviderId);
              setFormError(null);
            }}
            disabled={creating || view.pending}
          >
            <SelectTrigger
              id="mobile-remote-public-provider"
              data-testid={TID_MOBILE_REMOTE_PUBLIC_PROVIDER}
              variant="input"
              className="w-full"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PUBLIC_TUNNEL_PROVIDERS.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {intl.formatMessage({ id: `mobileRemote.public.provider.${item.id}` })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-ui-xs text-foreground-subtlest">
            {intl.formatMessage({
              id: `mobileRemote.public.providerHint.${provider}`,
            })}
          </p>
        </div>

        {/* named 的凭据在设置里配置：这里只显示摘要或引导，创建参数由宿主从落盘配置取。 */}
        {needsCredential ? (
          <div className="rounded-lg bg-surface px-3 py-2">
            {namedConfigured ? (
              <p className="text-ui-xs break-all text-foreground-subtle">
                {intl.formatMessage({ id: "mobileRemote.public.named.summary" })}{" "}
                <span className="font-mono">{status.config.cloudflarePublicUrl}</span>
              </p>
            ) : (
              <p className="text-ui-xs text-foreground-subtlest">
                {intl.formatMessage({ id: "mobileRemote.public.named.needsConfig" })}
              </p>
            )}
          </div>
        ) : null}

        {needsSubdomain ? (
          <div className="flex flex-col gap-1">
            <Label htmlFor="mobile-remote-public-subdomain" className="text-ui-sm">
              {intl.formatMessage({ id: "mobileRemote.public.subdomainLabel" })}
            </Label>
            <Input
              id="mobile-remote-public-subdomain"
              data-testid={TID_MOBILE_REMOTE_PUBLIC_SUBDOMAIN}
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder={intl.formatMessage({
                id: "mobileRemote.public.subdomainPlaceholder",
              })}
              value={subdomain}
              disabled={creating || view.pending}
              onChange={(event) => {
                setSubdomain(event.target.value);
                setFormError(null);
              }}
            />
            <p className="text-ui-xs text-foreground-subtlest">
              {intl.formatMessage({ id: "mobileRemote.public.subdomainHint" })}
            </p>
          </div>
        ) : null}

        {formError ? <p className="text-ui-sm break-words text-destructive">{formError}</p> : null}

        <Button
          type="button"
          variant="default"
          className="w-full"
          data-testid={TID_MOBILE_REMOTE_PUBLIC_CREATE}
          disabled={
            !remoteRunning || creating || view.pending || (needsCredential && !namedConfigured)
          }
          onClick={handleCreate}
        >
          {creating ? (
            <Loader2 data-icon="inline-start" className="animate-spin" aria-hidden="true" />
          ) : null}
          {intl.formatMessage({
            id: creating ? "mobileRemote.public.creating" : "mobileRemote.public.create",
          })}
        </Button>
        {remoteRunning ? null : (
          <p className="text-ui-xs text-foreground-subtlest">
            {intl.formatMessage({ id: "mobileRemote.public.needsRunning" })}
          </p>
        )}
        <p className="text-ui-xs text-foreground-subtlest">
          {intl.formatMessage({ id: "mobileRemote.public.description" })}
        </p>
      </div>
    </div>
  );
}
