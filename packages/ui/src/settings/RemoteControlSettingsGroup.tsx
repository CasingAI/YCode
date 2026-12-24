import { useEffect, useState } from "react";
import {
  PUBLIC_TUNNEL_PROVIDERS,
  isNamedPublicTunnelConfigured,
  validateRemoteControlConfigPatch,
  type MobileRemoteControlConfigPatch,
  type PublicTunnelProviderId,
} from "@zcode/services";
import { Button } from "@/components/ui/button.js";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useMobileRemoteControl } from "@/hooks/useMobileRemoteControl.js";
import { SettingsBadge, SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

/**
 * 「设置 → 网络 → 远程控制」分组：远控高级配置的唯一 UI 入口。
 *
 * 只在当前 attachment 提供远控服务时渲染（Web 端没有这个服务，返回 null）。
 * 读写全部走 `useMobileRemoteControl` 的 RPC（Host 是唯一状态所有者），**不走**
 * 全局 settings patch——named tunnel 的 token 是凭据，不能进 settings.json 的读写链路。
 */
export function RemoteControlSettingsGroup() {
  const { intl } = useZCodeIntl();
  const view = useMobileRemoteControl();
  const { status } = view;
  const config = status.config;
  const running = status.state === "running" || status.state === "starting";

  // 每行独立本地草稿（对齐 NetworkSettingsSection 的「填写 + 保存」模式）；
  // Host 的 config 事件回流后草稿被重置，UI 不缓存第二份事实。
  const [localPort, setLocalPort] = useState(config.port === undefined ? "" : String(config.port));
  const [localPreferredAddress, setLocalPreferredAddress] = useState(config.preferredAddress ?? "");
  const [localNamedToken, setLocalNamedToken] = useState("");
  const [localNamedPublicUrl, setLocalNamedPublicUrl] = useState(config.cloudflarePublicUrl ?? "");
  const [actionError, setActionError] = useState<string | null>(null);
  const [restartConfirmOpen, setRestartConfirmOpen] = useState(false);

  useEffect(() => {
    setLocalPort(config.port === undefined ? "" : String(config.port));
  }, [config.port]);

  useEffect(() => {
    setLocalPreferredAddress(config.preferredAddress ?? "");
  }, [config.preferredAddress]);

  useEffect(() => {
    setLocalNamedPublicUrl(config.cloudflarePublicUrl ?? "");
  }, [config.cloudflarePublicUrl]);

  /** 统一的提交出口：契约校验 → RPC → 失败把 Host 的可读文案显示在分组底部。 */
  const applyPatch = async (patch: MobileRemoteControlConfigPatch): Promise<boolean> => {
    setActionError(null);
    const invalid = validateRemoteControlConfigPatch(patch);
    if (invalid) {
      setActionError(invalid);
      return false;
    }
    try {
      await view.updateConfig(patch);
      return true;
    } catch (cause: unknown) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
      return false;
    }
  };

  const portText = localPort.trim();
  const savedPort = config.port === undefined ? "" : String(config.port);
  const isPortDirty = portText !== savedPort;
  const parsedPort = Number(portText);
  const isPortRestart =
    running && portText !== "" && config.port !== undefined && parsedPort !== config.port;

  const handlePortSave = (): void => {
    const patch: MobileRemoteControlConfigPatch = { port: portText === "" ? null : parsedPort };
    if (isPortRestart) {
      // 运行中改端口会重建监听、断开已连接设备：先弹确认框，确认后再提交。
      setRestartConfirmOpen(true);
      return;
    }
    void applyPatch(patch);
  };

  const savedPreferred = config.preferredAddress ?? "";
  const isPreferredDirty = localPreferredAddress.trim() !== savedPreferred;
  const handlePreferredSave = (): void => {
    const address = localPreferredAddress.trim();
    void applyPatch({ preferredAddress: address === "" ? null : address });
  };

  const savedNamedUrl = config.cloudflarePublicUrl ?? "";
  const namedConfigured = isNamedPublicTunnelConfigured(config);
  const hasNamedConfig = config.cloudflareNamedTokenSet || Boolean(config.cloudflarePublicUrl);
  const isNamedDirty =
    localNamedToken.trim() !== "" || localNamedPublicUrl.trim() !== savedNamedUrl;
  const handleNamedSave = (): void => {
    // token 只写不读：输入框永远为空（placeholder 提示"粘贴新 token 即替换"），
    // 所以这里只提交非空的 token；公网地址非凭据，清空 = 撤销。
    const patch: MobileRemoteControlConfigPatch = {};
    const token = localNamedToken.trim();
    if (token) patch.cloudflareNamedToken = token;
    const url = localNamedPublicUrl.trim();
    if (url !== savedNamedUrl) {
      patch.cloudflarePublicUrl = url === "" ? null : url;
    }
    if (patch.cloudflareNamedToken === undefined && patch.cloudflarePublicUrl === undefined) {
      return;
    }
    void applyPatch(patch).then((saved) => {
      // 保存成功后不在渲染层滞留刚粘贴的凭据。
      if (saved) setLocalNamedToken("");
    });
  };
  const handleNamedClear = (): void => {
    void applyPatch({ cloudflareNamedToken: null, cloudflarePublicUrl: null }).then((saved) => {
      if (!saved) return;
      setLocalNamedToken("");
      setLocalNamedPublicUrl("");
    });
  };

  if (!view.available) {
    return null;
  }

  return (
    <section className="space-y-3" data-testid="settings-remote-control">
      <div>
        <h3 className="text-ui-lg font-semibold text-foreground">
          {intl.formatMessage({ id: "settings.remoteControl.title" })}
        </h3>
        <p className="mt-1 text-ui-base leading-6 text-foreground-subtle">
          {intl.formatMessage({ id: "settings.remoteControl.description" })}
        </p>
      </div>
      <SettingsGroupCard>
        <SettingsRow
          label={intl.formatMessage({ id: "settings.remoteControl.port.label" })}
          description={intl.formatMessage({ id: "settings.remoteControl.port.description" })}
          control={
            <Button
              type="button"
              size="lg"
              disabled={!isPortDirty || view.pending}
              onClick={handlePortSave}
            >
              {intl.formatMessage({ id: "settings.dataBaseDirSave" })}
            </Button>
          }
          detail={
            <Input
              size="lg"
              inputMode="numeric"
              value={localPort}
              placeholder={intl.formatMessage({ id: "settings.remoteControl.port.placeholder" })}
              onChange={(event) => {
                setLocalPort(event.currentTarget.value);
                setActionError(null);
              }}
              className="max-w-[520px] font-mono"
            />
          }
        />
        <SettingsRow
          label={intl.formatMessage({ id: "settings.remoteControl.preferredAddress.label" })}
          description={intl.formatMessage({
            id: "settings.remoteControl.preferredAddress.description",
          })}
          control={
            <Button
              type="button"
              size="lg"
              disabled={!isPreferredDirty || view.pending}
              onClick={handlePreferredSave}
            >
              {intl.formatMessage({ id: "settings.dataBaseDirSave" })}
            </Button>
          }
          detail={
            <Input
              size="lg"
              value={localPreferredAddress}
              placeholder={intl.formatMessage({
                id: "settings.remoteControl.preferredAddress.placeholder",
              })}
              onChange={(event) => {
                setLocalPreferredAddress(event.currentTarget.value);
                setActionError(null);
              }}
              className="max-w-[520px] font-mono"
            />
          }
        />
        <SettingsRow
          label={intl.formatMessage({ id: "settings.remoteControl.defaultProvider.label" })}
          description={intl.formatMessage({
            id: "settings.remoteControl.defaultProvider.description",
          })}
          control={
            <Select
              value={config.defaultPublicProvider}
              onValueChange={(next) =>
                void applyPatch({ defaultPublicProvider: next as PublicTunnelProviderId })
              }
              disabled={view.pending}
            >
              <SelectTrigger size="lg" className="w-64 min-w-0 justify-between">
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
          }
        />
        <SettingsRow
          label={
            <span className="inline-flex items-center gap-2">
              {intl.formatMessage({ id: "settings.remoteControl.named.title" })}
              <SettingsBadge>
                {intl.formatMessage({
                  id: namedConfigured
                    ? "settings.remoteControl.named.configured"
                    : "settings.remoteControl.named.notConfigured",
                })}
              </SettingsBadge>
            </span>
          }
          description={intl.formatMessage({ id: "settings.remoteControl.named.description" })}
          control={
            <Button
              type="button"
              size="lg"
              disabled={!isNamedDirty || view.pending}
              onClick={handleNamedSave}
            >
              {intl.formatMessage({ id: "settings.dataBaseDirSave" })}
            </Button>
          }
          detail={
            <div className="flex w-full max-w-[520px] flex-col gap-2">
              <Input
                size="lg"
                type="password"
                autoComplete="new-password"
                value={localNamedToken}
                placeholder={intl.formatMessage({
                  id: "settings.remoteControl.named.tokenPlaceholder",
                })}
                onChange={(event) => {
                  setLocalNamedToken(event.currentTarget.value);
                  setActionError(null);
                }}
                className="font-mono"
              />
              <Input
                size="lg"
                value={localNamedPublicUrl}
                placeholder={intl.formatMessage({
                  id: "settings.remoteControl.named.publicUrlPlaceholder",
                })}
                onChange={(event) => {
                  setLocalNamedPublicUrl(event.currentTarget.value);
                  setActionError(null);
                }}
                className="font-mono"
              />
              {config.port !== undefined ? (
                <p className="text-ui-xs text-foreground-subtlest">
                  {intl.formatMessage(
                    { id: "settings.remoteControl.named.target" },
                    { port: config.port },
                  )}
                </p>
              ) : null}
              {hasNamedConfig ? (
                <div className="flex justify-end">
                  <Button
                    type="button"
                    variant="outline"
                    size="lg"
                    disabled={view.pending}
                    onClick={handleNamedClear}
                  >
                    {intl.formatMessage({ id: "settings.remoteControl.named.clear" })}
                  </Button>
                </div>
              ) : null}
            </div>
          }
        />
      </SettingsGroupCard>
      {actionError ? (
        <p role="alert" className="text-ui-sm break-words text-destructive">
          {actionError}
        </p>
      ) : null}

      <AlertDialog open={restartConfirmOpen} onOpenChange={setRestartConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {intl.formatMessage({ id: "settings.remoteControl.portRestart.title" })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {intl.formatMessage({ id: "settings.remoteControl.portRestart.body" })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              {intl.formatMessage({ id: "settings.remoteControl.portRestart.cancel" })}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={view.pending}
              onClick={() => {
                // 确认即按新端口重建；失败原因由 Host 经状态事件回流。
                void applyPatch({ port: parsedPort });
              }}
            >
              {intl.formatMessage({ id: "settings.remoteControl.portRestart.confirm" })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
