/**
 * 桌面远控「工作区文件下载」共享协议。
 *
 * 桌面 Host 经局域网 HTTP 服务的 `configureApp` 注册下载路由，手机/网页端同源调用：
 * 换票与下载都凭页面 Cookie 鉴权（见 docs/specs/web-lite-token-auth.md），
 * 下载 URL 不携带主 token。可见性规则与 ticket 生命周期见
 * docs/specs/mobile-remote-control.md 与 docs/specs/workspace-files.md。
 */

/** 换取下载凭证：仅网页端预览经聊天里 AI 发的文件链接打开时调用。 */
export const HOST_FILE_DOWNLOAD_TICKET_PATH = "/api/host-file/download-ticket";

/** 下载文件：`?ticket=` 或 `?workspacePath=&path=` 二选一（见下方构造函数）。 */
export const HOST_FILE_DOWNLOAD_PATH = "/api/host-file/download";

export interface HostFileDownloadTicketRequest {
  /** 文件在 Host 本机磁盘上的绝对路径。 */
  path: string;
  workspacePath?: string;
  workspaceIdentity?: string;
  /** 非空表示文件属于远程工作区（不在 Host 本机磁盘上），Host 一律拒绝。 */
  workspaceRemoteSessionId?: string;
}

export interface HostFileDownloadTicketGranted {
  ticketId: string;
  /** Host 净化后的建议文件名（已去除控制字符与路径分隔符）。 */
  name: string;
  sizeBytes: number;
  /** 凭证剩余有效期（毫秒）。 */
  expiresInMillis: number;
}

export type HostFileDownloadTicketErrorCode =
  /** 远程工作区等明确不支持的场景。 */
  | "not_supported"
  /** 路径缺失、不存在、或不是常规文件。 */
  | "invalid_path"
  /** Host 内部错误（读盘失败等）。 */
  | "internal_error";

export type HostFileDownloadTicketResult =
  | ({ ok: true } & HostFileDownloadTicketGranted)
  | { ok: false; errorCode: HostFileDownloadTicketErrorCode; message: string };

/** 下载 URL 一律是同源相对路径，浏览器自动携带 Cookie。 */
export function buildHostFileDownloadTicketUrl(ticketId: string): string {
  return `${HOST_FILE_DOWNLOAD_PATH}?${new URLSearchParams({ ticket: ticketId }).toString()}`;
}

/** 工作区模式：Host 校验 workspacePath 属于已注册工作区且文件包含于内。 */
export function buildHostFileWorkspaceDownloadUrl(workspacePath: string, path: string): string {
  return `${HOST_FILE_DOWNLOAD_PATH}?${new URLSearchParams({ workspacePath, path }).toString()}`;
}

/**
 * 判断文件路径是否落在工作区目录内（UI 可见性提示用）。
 * 两侧路径都来自同一台 Host，统一分隔符并忽略大小写后做前缀比较即可；
 * 授权边界以 Host 侧 resolve + realpath 校验为准，这里不是安全边界。
 */
export function isHostFilePathInsideWorkspace(filePath: string, workspacePath: string): boolean {
  const normalize = (value: string): string =>
    value.trim().replace(/[\\/]+$/u, "").replace(/[\\/]+/gu, "/").toLowerCase();
  const dir = normalize(workspacePath);
  const file = normalize(filePath);
  if (!dir || !file) return false;
  return file.startsWith(`${dir}/`);
}

/** 下载文件名净化：去除控制字符与路径分隔符，保留 Unicode 可读字符；空结果回退。 */
export function sanitizeHostFileDownloadName(name: string): string {
  // 按码点判断而非正则字符类：控制字符（含 CR/LF，防止伪造响应头）与路径分隔符统一置空格。
  const cleaned = Array.from(name)
    .map((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code <= 0x1f || code === 0x7f || ch === "\\" || ch === "/" ? " " : ch;
    })
    .join("")
    .replace(/\s+/gu, " ")
    .trim();
  return cleaned || "download";
}

/**
 * Content-Disposition 的 filename* 参数编码（RFC 5987）。
 * encodeURIComponent 不转义的 `'` `(` `)` `*` `!` 不属于 RFC 5987 的 attr-char，需补编码。
 */
export function encodeHostFileDownloadFilename(name: string): string {
  return encodeURIComponent(name).replace(
    /[!'()*]/gu,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}
