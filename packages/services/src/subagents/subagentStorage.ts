import { readFile } from "node:fs/promises";
import { resolveYCodeHomeDir, resolveYCodeSubagentStatePath } from "@zcode/shared/node";
import { isAbsolute, join, resolve } from "node:path";

const HOME_PREFIX = "~/";

export interface SubagentStorageOptions {
  homeDir?: string;
}

export function resolveUserHomeDir(options?: SubagentStorageOptions): string {
  if (options?.homeDir && options.homeDir.trim().length > 0) {
    return options.homeDir;
  }
  return resolveYCodeHomeDir();
}

export async function resolveUserSubagentRoot(options?: SubagentStorageOptions): Promise<string> {
  return join(await resolveZCodeStorageRoot(options), "agents");
}

export function resolveWorkspaceSubagentRoot(workspacePath: string): string {
  return join(workspacePath, ".zcode", "agents");
}

export async function resolveSubagentStateFile(options?: SubagentStorageOptions): Promise<string> {
  // YCode 子代理状态独立存放，不读取旧文件。唯一写者仍是 subagentsService。
  return resolveYCodeSubagentStateFile(options);
}

/** 新位置：默认 storage 根时在 <home>/.ycode/v2，自定义根时在 <storageRoot>/.ycode/v2。 */
export async function resolveYCodeSubagentStateFile(
  options?: SubagentStorageOptions,
): Promise<string> {
  return resolveYCodeSubagentStatePath(
    await resolveZCodeStorageRoot(options),
    resolveUserHomeDir(options),
  );
}

export async function resolveZCodeStorageRoot(options?: SubagentStorageOptions): Promise<string> {
  const config = await readUserCliConfig(options);
  const storage = isObjectRecord(config.storage) ? config.storage : {};
  // 缺省存储根随 YCode 私有目录（~/.ycode）；官方 ZCode 的 ~/.zcode 不再作为回退。
  const storageDir =
    typeof storage.dir === "string" && storage.dir.trim().length > 0
      ? storage.dir.trim()
      : "~/.ycode";
  return resolveConfigPath(storageDir, options);
}

export function resolveConfigPath(path: string, options?: SubagentStorageOptions): string {
  const expanded = path.startsWith(HOME_PREFIX)
    ? join(resolveUserHomeDir(options), path.slice(HOME_PREFIX.length))
    : path;
  return isAbsolute(expanded) ? expanded : resolve(expanded);
}

async function readUserCliConfig(
  options?: SubagentStorageOptions,
): Promise<Record<string, unknown>> {
  try {
    // 用户级 CLI 配置随 YCode 私有根（~/.ycode/cli/config.json）。
    const raw = await readFile(
      join(resolveUserHomeDir(options), ".ycode", "cli", "config.json"),
      "utf8",
    );
    const parsed = JSON.parse(raw) as unknown;
    return isObjectRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
