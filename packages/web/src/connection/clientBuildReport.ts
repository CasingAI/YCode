/**
 * 客户端构建标记上报（docs/specs/mobile-remote-control.md）。
 *
 * web 页面握手时把 index.html 注入的 `window.__ZCODE_WEB_BUILD__.builtAt` 作为
 * `build` 查询参数带到 `/ws` 连接上；Host 接入日志记录该值，用于核实
 * 「构建产物是否真的送达手机」，不参与鉴权、状态与路由。
 */
export function appendClientBuildParam(wsUrl: string, builtAt: string | undefined): string {
  const stamp = builtAt?.trim();
  if (!stamp) return wsUrl;
  try {
    const url = new URL(wsUrl);
    url.searchParams.set("build", stamp);
    return url.toString();
  } catch {
    return wsUrl;
  }
}

declare global {
  interface Window {
    __ZCODE_WEB_BUILD__?: {
      version?: string;
      commit?: string;
      builtAt?: string;
    };
  }
}

/** 读取页面注入的构建标记；未注入（测试壳或旧产物）时返回 undefined。 */
export function readClientBuildStamp(): string | undefined {
  const win = (globalThis as { window?: Window }).window;
  const builtAt = win?.__ZCODE_WEB_BUILD__?.builtAt;
  return typeof builtAt === "string" && builtAt.trim().length > 0 ? builtAt.trim() : undefined;
}
