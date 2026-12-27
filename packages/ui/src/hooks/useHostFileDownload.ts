"use client";

/**
 * useHostFileDownload —— 手机/网页端「工作区文件下载」入口。
 *
 * 只负责与桌面 Host 局域网 HTTP 服务的同源交互（见 docs/specs/workspace-files.md
 * 「预览与文件工作台的下载入口」与 docs/specs/mobile-remote-control.md 接口节）：
 * - ticket 模式：预览经聊天链接打开时预换一张绑定路径的下载凭证；
 *   缓存票只认同一个请求且临近过期就换新，保证点击时手里的票必然有效。
 * - workspace 模式：路径在已注册工作区内，直接拼工作区下载 URL。
 *
 * 请求同源发出，Cookie（zcode_lite_token）自动携带；下载 URL 不携带主 token。
 * 授权边界在 Host：这里的可见性判定只是提示。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  HostFileDownloadTicketRequest,
  HostFileDownloadTicketResult,
} from "@zcode/shared";
import {
  HOST_FILE_DOWNLOAD_TICKET_PATH,
  buildHostFileDownloadTicketUrl,
  buildHostFileWorkspaceDownloadUrl,
} from "@zcode/shared";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";

/** 宿主按打开来源计算的下载模式；由 PreviewPane 统一做平台/远程门控。 */
export type HostFileDownloadMode =
  | { kind: "ticket"; request: HostFileDownloadTicketRequest }
  | { kind: "workspace"; workspacePath: string; path: string };

/** 服务端 ticket 有效期 30 分钟；客户端用到一半就换新，保证点击时必然未过期。 */
const TICKET_REFRESH_AFTER_MS = 15 * 60 * 1000;

interface CachedTicket {
  requestKey: string;
  ticketId: string;
  issuedAt: number;
}

/** 同源 fetch 的 JSON 解析；非 2xx 或响应不是合法 JSON 都归一为 null。 */
async function fetchJson(url: string, init?: RequestInit): Promise<unknown | null> {
  try {
    const response = await fetch(url, init);
    if (!response.ok) return null;
    return (await response.json()) as unknown;
  } catch (error) {
    logger.debug("host file download ticket request failed", { url, error });
    return null;
  }
}

function isTicketGranted(
  result: unknown,
): result is Extract<HostFileDownloadTicketResult, { ok: true }> {
  return (
    typeof result === "object" &&
    result !== null &&
    (result as { ok?: unknown }).ok === true &&
    typeof (result as { ticketId?: unknown }).ticketId === "string"
  );
}

function ticketRequestKey(request: HostFileDownloadTicketRequest): string {
  return JSON.stringify([
    request.path,
    request.workspacePath ?? "",
    request.workspaceIdentity ?? "",
    request.workspaceRemoteSessionId ?? "",
  ]);
}

/** 用 <a download> 触发浏览器原生下载；服务端 Content-Disposition 兜底命名。 */
export function startHostFileDownload(url: string): void {
  const link = document.createElement("a");
  link.href = url;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export function useHostFileDownload(mode: HostFileDownloadMode | null): {
  /** 仅网页端可用：桌面端文件在本机，走既有打开方式。 */
  available: boolean;
  /** 触发下载；ticket 缺失或临近过期时自动换新，失败弹统一错误提示。 */
  download: () => Promise<void>;
} {
  const platform = useOptionalPlatform();
  const { intl } = useZCodeIntl();
  // 桌面桥提供 saveFile（走原生保存对话框）；网页端没有，下载走 Host HTTP 通道。
  const available = useMemo(() => Boolean(mode) && !platform?.saveFile, [mode, platform]);
  const [isDownloading, setIsDownloading] = useState(false);
  // 缓存票只认同一个换票请求：切换预览文件后旧票不能串用。
  const ticketRef = useRef<CachedTicket | null>(null);

  const requestTicket = useCallback(
    async (request: HostFileDownloadTicketRequest): Promise<string | null> => {
      const result = await fetchJson(HOST_FILE_DOWNLOAD_TICKET_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
      });
      if (!isTicketGranted(result)) return null;
      ticketRef.current = {
        requestKey: ticketRequestKey(request),
        ticketId: result.ticketId,
        issuedAt: Date.now(),
      };
      return result.ticketId;
    },
    [],
  );

  const cachedFreshTicket = useCallback((request: HostFileDownloadTicketRequest): string | null => {
    const cached = ticketRef.current;
    if (!cached) return null;
    const sameRequest = cached.requestKey === ticketRequestKey(request);
    const stillFresh = Date.now() - cached.issuedAt < TICKET_REFRESH_AFTER_MS;
    return sameRequest && stillFresh ? cached.ticketId : null;
  }, []);

  // 预览打开时预换一张票（ticket 模式）：点击时通常已就绪；静默失败，点击时再补。
  useEffect(() => {
    if (!available || mode?.kind !== "ticket") return;
    if (cachedFreshTicket(mode.request)) return;
    void requestTicket(mode.request);
  }, [available, cachedFreshTicket, mode, requestTicket]);

  const download = useCallback(async () => {
    if (!mode || isDownloading) return;
    setIsDownloading(true);
    try {
      let url: string;
      if (mode.kind === "workspace") {
        url = buildHostFileWorkspaceDownloadUrl(mode.workspacePath, mode.path);
      } else {
        const ticketId =
          cachedFreshTicket(mode.request) ?? (await requestTicket(mode.request));
        if (!ticketId) {
          toast(intl.formatMessage({ id: "codeViewer.downloadFailed" }));
          return;
        }
        url = buildHostFileDownloadTicketUrl(ticketId);
      }
      startHostFileDownload(url);
    } finally {
      setIsDownloading(false);
    }
  }, [cachedFreshTicket, intl, isDownloading, mode, requestTicket]);

  return { available, download };
}
