import { memo, useCallback, useEffect, useState } from "react";
import { BotIcon, GlobeIcon } from "lucide-react";
import type { IBrowserPreviewService } from "@zcode/services";
import {
  BROWSER_PREVIEW_ERROR_BRIDGE,
  type BrowserPreviewStatus,
  type BrowserPreviewTabInfo,
} from "@zcode/shared";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import {
  resolveAlivePinnedTabId,
  resolveWatchedTab,
} from "@/browser-preview/browserPreviewView.js";
import { BrowserPreviewStreamDebugPanel } from "@/browser-preview/BrowserPreviewStreamDebugPanel.js";
import { ReadOnlyScreenOverlay } from "@/phone-connect/ReadOnlyScreenOverlay.js";
import { usePhoneStreamDecoder } from "@/phone-connect/usePhoneStreamDecoder.js";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";

/**
 * 远端浏览器预览投影在原服务之上追加的本地观看入口（通道选择管理器包装后生效）。
 * 原服务只有标签事实；画面订阅、目标切换、流信息与错误桥都由本地投影提供。
 */
export interface BrowserPreviewViewService extends IBrowserPreviewService {
  openStream(subscriptionId?: string): Promise<void>;
  closeStream(subscriptionId?: string): Promise<void>;
  /** 切换观看目标；null = 跟随 AI 正在操作的标签。 */
  setVideoTarget(target: string | null): void;
  onVideo(listener: (chunk: [number, boolean, Uint8Array]) => void): { dispose(): void };
  /** 流内流信息帧（mjpeg/分辨率）；浏览器画面不走状态广播，分辨率只在这里。 */
  onStreamMeta(listener: (meta: { codec: string; width: number; height: number }) => void): {
    dispose(): void;
  };
}

/**
 * Web 端「正在操作浏览器」侧边 Tab 的内容（只观看）。
 *
 * Tab 由浏览器预览状态投影（useAppPanels：有可看标签才存在）；画面只在侧栏
 * 展开、当前选中此 Tab 且页面可见时订阅，隐藏即断流并清空画布。默认跟随 AI
 * 正在操作的标签，点其他标签固定观看，再点「跟随 AI」回到跟随；整条链路
 * 没有输入入口：canvas 不挂 pointer 处理且禁用指针事件。
 */
export const BrowserPreviewSidePaneContent = memo(function BrowserPreviewSidePaneContent({
  visible,
}: {
  visible: boolean;
}) {
  const { intl } = useZCodeIntl();
  const service = useOptionalServices()?.browserPreviewService as
    | BrowserPreviewViewService
    | undefined;
  const [tabs, setTabs] = useState<readonly BrowserPreviewTabInfo[]>([]);
  const [lastOperatedTabId, setLastOperatedTabId] = useState<string | null>(null);
  const [meta, setMeta] = useState<{ codec: string; width: number; height: number } | null>(null);
  /** 用户固定观看的标签；null = 跟随 AI 正在操作的标签。 */
  const [pinnedTabId, setPinnedTabId] = useState<string | null>(null);

  useEffect(() => {
    if (!service) return;
    let mounted = true;
    const applyStatus = (next: BrowserPreviewStatus): void => {
      setTabs(next.tabs);
      setLastOperatedTabId(next.lastOperatedTabId);
    };
    const statusSubscription = service.onDidChangeStatus((next) => {
      if (mounted) applyStatus(next);
    });
    void service.getStatus().then(
      (next) => {
        if (mounted) applyStatus(next);
      },
      () => {
        // 服务暂不可达：保持空列表，后续状态事件会补上。
      },
    );
    const metaSubscription = service.onStreamMeta((streamMeta) => {
      if (mounted) setMeta(streamMeta);
    });
    return () => {
      mounted = false;
      statusSubscription.dispose();
      metaSubscription.dispose();
    };
  }, [service]);

  const handleSelectTab = useCallback(
    (tabId: string) => {
      setPinnedTabId(tabId);
      service?.setVideoTarget(tabId);
    },
    [service],
  );

  const handleFollowAi = useCallback(() => {
    setPinnedTabId(null);
    service?.setVideoTarget(null);
  }, [service]);

  // 钉住的标签被桌面关闭后自动回跟随（spec）：解除钉住并让观看连接改订默认标签。
  useEffect(() => {
    if (pinnedTabId === null) return;
    if (resolveAlivePinnedTabId(pinnedTabId, tabs) !== null) return;
    setPinnedTabId(null);
    service?.setVideoTarget(null);
  }, [pinnedTabId, tabs, service]);

  // 当前观看的标签：固定优先，否则跟随 AI 最近操作的标签。
  const followedTabId = pinnedTabId ?? lastOperatedTabId;
  // 只读地址栏的显示目标：与观看连接的解析规则一致（钉住→最近操作→激活→第一个）。
  const watchedTab = resolveWatchedTab(tabs, pinnedTabId, lastOperatedTabId);

  const { canvasRef, hasFrame, decodeError } = usePhoneStreamDecoder({
    open: visible,
    service,
    errorBridgeSymbol: BROWSER_PREVIEW_ERROR_BRIDGE,
    codec: meta?.codec,
    width: meta?.width,
    height: meta?.height,
  });

  if (!service) return null;

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-3">
      {tabs.length === 0 ? (
        <div className="rounded-xl border border-border px-3 py-6 text-center text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "browserPreview.noTabs" })}
        </div>
      ) : (
        <div className="flex min-h-0 flex-col gap-1">
          {tabs.map((tab) => {
            const followed = tab.tabId === followedTabId;
            const pinned = tab.tabId === pinnedTabId;
            return (
              <button
                key={tab.tabId}
                type="button"
                aria-pressed={pinned}
                onClick={() => handleSelectTab(tab.tabId)}
                className={cn(
                  "flex min-w-0 items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left text-ui-sm",
                  pinned ? "border-border bg-surface" : "border-transparent hover:bg-surface",
                )}
              >
                {followed ? (
                  <BotIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
                ) : (
                  <GlobeIcon aria-hidden className="size-3.5 shrink-0 text-foreground-subtle" />
                )}
                <span className="flex min-w-0 flex-col">
                  <span className="truncate text-foreground">
                    {tab.title.trim() || tab.url || tab.tabId}
                  </span>
                  {followed ? (
                    <span className="truncate text-foreground-subtle">
                      {intl.formatMessage({ id: "browserPreview.operating" })}
                    </span>
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {pinnedTabId !== null ? (
        <Button variant="outline" size="sm" className="self-start" onClick={handleFollowAi}>
          {intl.formatMessage({ id: "browserPreview.followAi" })}
        </Button>
      ) : null}

      {watchedTab ? (
        // 只读地址栏：显示当前观看标签的地址与标题（无输入无导航，预览只读）。
        <div className="flex min-w-0 items-center gap-2 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-ui-sm">
          <GlobeIcon aria-hidden className="size-3.5 shrink-0 text-foreground-subtle" />
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-foreground">{watchedTab.url}</span>
            {watchedTab.title.trim() !== "" ? (
              <span className="truncate text-foreground-subtle">{watchedTab.title}</span>
            ) : null}
          </span>
        </div>
      ) : null}

      <div className="relative flex min-h-40 flex-1 items-center justify-center rounded-xl border border-border bg-black/80 p-2">
        <canvas
          ref={canvasRef}
          data-testid="browser-preview-screen"
          className="pointer-events-none max-h-full max-w-full touch-none select-none"
        />
        {decodeError ? (
          <div
            role="alert"
            className="absolute inset-x-2 top-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-ui-sm break-words text-foreground"
          >
            {decodeError}
          </div>
        ) : null}
        {!visible || !hasFrame ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-xl bg-black/60 text-ui-sm text-white/90">
            {intl.formatMessage({ id: "phoneConnect.waitingFrame" })}
          </div>
        ) : null}
        <ReadOnlyScreenOverlay label={intl.formatMessage({ id: "phoneConnect.readOnlyView" })} />
      </div>

      {/* 画面参数调试区（与手机画面调试区同构）：参数只存运行中的桌面内存。 */}
      <BrowserPreviewStreamDebugPanel service={service} />
    </div>
  );
});
