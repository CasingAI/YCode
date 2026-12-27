/**
 * 手机远控「工作区文件下载」路由。
 *
 * 经 createLanHttpServer 的 configureApp 注册两个路由（token 中间件之后、静态
 * fallback 之前，Cookie 鉴权与其它 /api/* 一致，见 docs/specs/web-lite-token-auth.md）：
 * - POST /api/host-file/download-ticket：网页端预览经聊天里 AI 发的文件链接打开时换取
 *   一张绑定路径的短时效下载凭证；
 * - GET  /api/host-file/download：ticket 模式或 workspace 模式（路径在已注册工作区内）
 *   流式发送文件。
 *
 * 凭证表存活于监听闭包内：stop() / resetToken() / 端口重建监听时随之作废。
 * 规则与验收见 docs/specs/mobile-remote-control.md（接口节、下载验收场景）。
 */
import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, isAbsolute, sep } from "node:path";
import { Readable } from "node:stream";
import type {
  HostFileDownloadTicketRequest,
  HostFileDownloadTicketResult,
} from "@zcode/shared";
import {
  HOST_FILE_DOWNLOAD_PATH,
  HOST_FILE_DOWNLOAD_TICKET_PATH,
  encodeHostFileDownloadFilename,
  sanitizeHostFileDownloadName,
} from "@zcode/shared";
import type { LanHttpConfigureApp } from "@zcode/server";

/** 与 mobileRemoteControlService 注入的 logger 结构兼容；独立声明避免相互依赖。 */
interface FileDownloadLogger {
  info(message: string, details?: Record<string, unknown>): void;
  warn(message: string, details?: Record<string, unknown>): void;
}

export interface HostFileDownloadDeps {
  /**
   * 当前允许按 workspace 模式下载的工作区根（Host 上已注册的本机工作区）。
   * 每次请求实时读取，workspace 切换后无需重建监听。
   */
  getWorkspaceRoots: () => string[];
  logger: FileDownloadLogger;
}

/** ticket 有效期；与 localMediaPreviewProtocol 的授权表同款保守值。 */
const TICKET_TTL_MS = 30 * 60 * 1000;
/** ticket 表上限：预览打开次数有限，防止异常客户端把内存表撑大。 */
const TICKET_MAX_ENTRIES = 64;

interface FileDownloadTicket {
  /** 换票时 realpath 锁定的路径；下载只发这个路径的当前内容。 */
  readonly filePath: string;
  readonly name: string;
  readonly sizeBytes: number;
  readonly expiresAt: number;
}

/**
 * ticket 内存表：TTL + LRU，签发与取用时清理过期。
 * 与 localMediaPreviewProtocol 的授权表同款结构（精确路径 + 过期 + 容量上限）。
 */
export function createHostFileDownloadTicketStore() {
  const tickets = new Map<string, FileDownloadTicket>();

  const purgeExpired = (now: number): void => {
    for (const [id, ticket] of tickets) {
      if (ticket.expiresAt <= now) tickets.delete(id);
    }
  };

  return {
    issue(filePath: string, name: string, sizeBytes: number): string {
      const now = Date.now();
      purgeExpired(now);
      // LRU：Map 迭代序即插入序，超出上限先淘汰最早的一条（含刷新过的旧条目）。
      while (tickets.size >= TICKET_MAX_ENTRIES) {
        const oldest = tickets.keys().next();
        if (oldest.done) break;
        tickets.delete(oldest.value);
      }
      const ticketId = randomUUID();
      tickets.set(ticketId, {
        filePath,
        name,
        sizeBytes,
        expiresAt: now + TICKET_TTL_MS,
      });
      return ticketId;
    },
    /** 取用并刷新 LRU 顺序；过期或未知返回 undefined，调用方区分 404 与 410。 */
    consume(ticketId: string): FileDownloadTicket | undefined {
      const ticket = tickets.get(ticketId);
      if (!ticket) return undefined;
      if (ticket.expiresAt <= Date.now()) {
        tickets.delete(ticketId);
        return undefined;
      }
      // 刷新最近使用：同一预览反复下载不挤掉其它活跃 ticket。
      tickets.delete(ticketId);
      tickets.set(ticketId, ticket);
      return ticket;
    },
  };
}

type TicketStore = ReturnType<typeof createHostFileDownloadTicketStore>;

/**
 * 注册下载路由。app 类型取自 server 公开契约的 configureApp 形状，
 * desktop 不直接依赖 hono。
 */
export function registerHostFileDownloadRoutes(
  app: Parameters<LanHttpConfigureApp>[0],
  deps: HostFileDownloadDeps,
): void {
  const tickets: TicketStore = createHostFileDownloadTicketStore();
  {
    app.post(HOST_FILE_DOWNLOAD_TICKET_PATH, async (c) => {
      let body: Partial<HostFileDownloadTicketRequest> | undefined;
      try {
        body = await c.req.json<Partial<HostFileDownloadTicketRequest>>();
      } catch {
        body = undefined;
      }
      const requestedPath = body?.path?.trim();
      if (!requestedPath) {
        return c.json({ ok: false, errorCode: "invalid_path", message: "missing path" } satisfies HostFileDownloadTicketResult, 400);
      }
      // 远程工作区文件不在本机磁盘上，HTTP 直读通道送不到，明确拒绝而不是静默失败。
      if (body?.workspaceRemoteSessionId?.trim()) {
        return c.json(
          {
            ok: false,
            errorCode: "not_supported",
            message: "remote workspace files cannot be downloaded from this host",
          } satisfies HostFileDownloadTicketResult,
          400,
        );
      }
      if (!isAbsolute(requestedPath)) {
        return c.json({ ok: false, errorCode: "invalid_path", message: "path must be absolute" } satisfies HostFileDownloadTicketResult, 400);
      }
      try {
        // realpath 锁定真实路径：换票后文件被改名/替换时，下载仍以锁定路径为准。
        const realPath = await realpath(requestedPath);
        const fileStat = await stat(realPath);
        if (!fileStat.isFile()) {
          return c.json({ ok: false, errorCode: "invalid_path", message: "not a regular file" } satisfies HostFileDownloadTicketResult, 400);
        }
        const name = sanitizeHostFileDownloadName(basename(realPath));
        const ticketId = tickets.issue(realPath, name, fileStat.size);
        deps.logger.info("host file download ticket issued", {
          sizeBytes: fileStat.size,
        });
        return c.json(
          {
            ok: true,
            ticketId,
            name,
            sizeBytes: fileStat.size,
            expiresInMillis: TICKET_TTL_MS,
          } satisfies HostFileDownloadTicketResult,
          200,
        );
      } catch {
        return c.json(
          { ok: false, errorCode: "invalid_path", message: "file not found" } satisfies HostFileDownloadTicketResult,
          404,
        );
      }
    });

    app.get(HOST_FILE_DOWNLOAD_PATH, async (c) => {
      const ticketId = c.req.query("ticket");
      const workspaceParam = c.req.query("workspacePath");
      const pathParam = c.req.query("path");

      let target: { filePath: string; name: string; sizeBytes: number };
      if (ticketId) {
        const ticket = tickets.consume(ticketId);
        if (!ticket) {
          // 未知与过期统一 404：UI 侧失败后补发一次新票重试，不依赖具体错误码。
          return c.json({ error: "ticket not found or expired" }, 404);
        }
        target = {
          filePath: ticket.filePath,
          name: ticket.name,
          sizeBytes: ticket.sizeBytes,
        };
      } else if (workspaceParam && pathParam) {
        const resolved = await resolveWorkspaceDownload(
          workspaceParam,
          pathParam,
          deps.getWorkspaceRoots(),
        );
        if (!resolved.ok) {
          deps.logger.warn("workspace file download rejected", {
            reason: resolved.notFound ? "file not found" : "outside workspaces",
          });
          // 区分 404（文件不存在/非常规文件）与 403（越界）：前者可能是文件刚被删。
          return resolved.notFound
            ? c.json({ error: "file not found" }, 404)
            : c.json({ error: "path is outside registered workspaces" }, 403);
        }
        target = {
          filePath: resolved.filePath,
          name: resolved.name,
          sizeBytes: resolved.sizeBytes,
        };
      } else {
        return c.json({ error: "ticket or workspace path required" }, 400);
      }

      try {
        const fileStat = await stat(target.filePath);
        if (!fileStat.isFile()) {
          return c.json({ error: "not a regular file" }, 404);
        }
        const stream = Readable.toWeb(createReadStream(target.filePath));
        return new Response(stream as unknown as ReadableStream, {
          headers: buildDownloadHeaders(target.name, fileStat.size),
        });
      } catch (error) {
        deps.logger.warn("host file download failed", {
          reason: error instanceof Error ? error.message : "unknown",
        });
        return c.json({ error: "failed to read file" }, 500);
      }
    });
  }
}

/** 组装下载响应头：附件语义 + RFC 5987 文件名 + 长度，禁止嗅探与缓存。 */
function buildDownloadHeaders(name: string, sizeBytes: number): Headers {
  const headers = new Headers();
  headers.set("Content-Type", "application/octet-stream");
  headers.set("Content-Length", String(sizeBytes));
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Cache-Control", "no-store");
  // ASCII 安全时补一个传统 filename 便于旧客户端显示；否则只给 filename*。
  const asciiName = /^[\x20-\x7e]+$/u.test(name)
    ? name.replaceAll('"', "'")
    : "download";
  headers.set(
    "Content-Disposition",
    `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeHostFileDownloadFilename(name)}`,
  );
  return headers;
}

/**
 * workspace 模式的授权校验：workspacePath 必须是本机已注册工作区，
 * 文件 realpath 必须包含于内。`notFound` 区分文件缺失（404）与越界（403）。
 */
type WorkspaceResolveResult =
  | { ok: true; filePath: string; name: string; sizeBytes: number }
  | { ok: false; notFound: boolean };

async function resolveWorkspaceDownload(
  workspacePath: string,
  filePath: string,
  workspaceRoots: string[],
): Promise<WorkspaceResolveResult> {
  const realRoots = await Promise.all(
    workspaceRoots.map(async (root) => {
      try {
        return await realpath(root);
      } catch {
        // 工作区根不存在（被移走/删除）时跳过，不放行任何路径。
        return null;
      }
    }),
  );
  const realFilePath = await realpath(filePath).catch(() => null);
  if (!realFilePath) {
    return { ok: false, notFound: true };
  }
  // 调用方声称的工作区根必须 realpath 后命中已注册根：防止传 `/` 等任意目录绕过白名单。
  const realWorkspace = await realpath(workspacePath).catch(() => null);
  const matchedRoot = realWorkspace
    ? realRoots.find((root) => root !== null && arePathsEqual(root, realWorkspace))
    : undefined;
  if (!matchedRoot) {
    return { ok: false, notFound: false };
  }
  if (!(arePathsEqual(matchedRoot, realFilePath) || isInsideDir(matchedRoot, realFilePath))) {
    return { ok: false, notFound: false };
  }
  const fileStat = await stat(realFilePath).catch(() => null);
  if (!fileStat?.isFile()) {
    return { ok: false, notFound: true };
  }
  return {
    ok: true,
    filePath: realFilePath,
    name: sanitizeHostFileDownloadName(basename(realFilePath)),
    sizeBytes: fileStat.size,
  };
}

function isInsideDir(dir: string, filePath: string): boolean {
  const prefix = dir.endsWith(sep) ? dir : `${dir}${sep}`;
  return filePath.startsWith(prefix);
}

function arePathsEqual(a: string, b: string): boolean {
  return a === b;
}
