import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * 假的 cloudflared 可执行文件。
 *
 * 真机上的隧道要连 Cloudflare，测试里连不上；这里用一段 shell 脚本顶替：
 * 打印出与真 cloudflared 一样的关键日志，然后常驻直到被终止。
 *
 * 只在 POSIX 上可用（Windows 的 .cmd 不能被 spawn 直接执行），因此调用方
 * 需要在 win32 上跳过相关用例。
 */

/** Quick Tunnel：打印临时域名。 */
const QUICK_SCRIPT = `#!/bin/sh
echo "Your quick Tunnel has been created!  Visit it at https://fake.trycloudflare.com"
exec sleep 300
`;

/** 静默隧道：什么都不打印，只是一直活着（用来测"启动途中被取消"）。 */
const SILENT_SCRIPT = `#!/bin/sh
exec sleep 300
`;

/**
 * 启动即失败：往 stderr 打一行真实复现的限流报错后立刻退出 1。
 *
 * 文案来自 2026-11-30 真机实测（Cloudflare 对 Quick Tunnel 申请按来源地址限流），
 * 用来验证"启动阶段退出时错误信息要带上进程输出与归因"。
 */
const FAIL_FAST_SCRIPT = `#!/bin/sh
echo "quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed" >&2
exit 1
`;

/** Named tunnel：打印连接注册日志（真 cloudflared 的就绪标志）后常驻。 */
const NAMED_SCRIPT = `#!/bin/sh
echo "2026-01-01T00:00:00Z INF Registered tunnel connection connIndex=0"
exec sleep 300
`;

/** Named tunnel 启动即失败：token 无效类报错后退出（非零）。 */
const NAMED_FAIL_FAST_SCRIPT = `#!/bin/sh
echo "Cannot reach the provided Tunnel ID: tunnel not found" >&2
exit 1
`;

/**
 * 创建一个假的 cloudflared，返回其绝对路径。
 *
 * `quick` 会打印出临时域名；`silent` 只保持进程存活，用来复现"隧道一直没就绪"；
 * `fail-fast` 打一行限流报错后立刻退出，用来复现"启动阶段进程自行退出"；
 * `named` 打印 named 模式的就绪日志后常驻；`named-fail-fast` 打一行隧道缺失报错后退出。
 */
export async function createFakeTunnelBinary(
  variant:
    | "quick"
    | "silent"
    | "fail-fast"
    | "named"
    | "named-fail-fast" = "quick",
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "zcode-fake-tunnel-"));
  const file = join(dir, "cloudflared");
  const script =
    variant === "silent"
      ? SILENT_SCRIPT
      : variant === "fail-fast"
        ? FAIL_FAST_SCRIPT
        : variant === "named"
          ? NAMED_SCRIPT
          : variant === "named-fail-fast"
            ? NAMED_FAIL_FAST_SCRIPT
            : QUICK_SCRIPT;
  await writeFile(file, script, "utf8");
  await chmod(file, 0o755);
  return file;
}

/** 假二进制只在 POSIX 上可用。 */
export const fakeTunnelSupported = process.platform !== "win32";
