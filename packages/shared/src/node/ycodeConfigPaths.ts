import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, resolve, win32 } from "node:path";

export const YCODE_INDEPENDENT_DATABASE_ENV = "YCODE_INDEPENDENT_DATABASE";

/** 官方 ZCode 数据目录冲突错误的统一 code，调用方据此给用户可辨认的报错。 */
export const OFFICIAL_ZCODE_DATA_DIR_CONFLICT_ERROR_CODE = "OFFICIAL_ZCODE_DATA_DIR_CONFLICT";

export function resolveYCodeHomeDir(env = process.env): string {
  return (
    env.ZCODE_DESKTOP_HOME_DIR?.trim() || env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
  );
}

/**
 * 判定路径是否等于或位于真实官方 ZCode 数据目录（<homeDir>/.zcode）内部。
 * 隔离守卫（docs/specs/ycode-official-data-isolation.md 规则 7）共用的比较口径：
 * 仅做路径归一化比较，不解析符号链接；`~/.zcode-beta` 等兄弟目录不属于官方数据目录。
 */
export function isInsideOfficialZCodeDataDir(candidate: string, homeDir: string): boolean {
  const officialRoot = resolve(homeDir, ".zcode");
  const resolved = resolve(candidate);
  // Windows 路径大小写不敏感，用 win32 语义比较；其余平台用 posix 语义。
  const comparable = process.platform === "win32" ? win32 : posix;
  const rel = comparable.relative(officialRoot, resolved);
  return rel === "" || (!rel.startsWith("..") && !comparable.isAbsolute(rel));
}

/** 守卫命中时抛出的统一错误：消息写明冲突路径，code 固定便于上层识别。 */
export function officialZCodeDataDirConflictError(candidate: string): Error {
  const error = new Error(
    `路径指向官方 ZCode 数据目录 ~/.zcode，YCode 不得在该目录读写（聊天记录库除外）：${resolve(candidate)}`,
  );
  (error as Error & { code: string }).code = OFFICIAL_ZCODE_DATA_DIR_CONFLICT_ERROR_CODE;
  return error;
}

export function resolveYCodeSettingsFile(homeDir = resolveYCodeHomeDir()): string {
  return join(homeDir, ".ycode", "v2", "setting.json");
}

export function resolveYCodeSubagentStatePath(
  storageRoot: string,
  homeDir = resolveYCodeHomeDir(),
): string {
  const root = resolve(storageRoot);
  // 缺省存储根（旧 ~/.zcode 与新 ~/.ycode）都折叠到 <home>/.ycode/v2，
  // 避免新默认根产生 ~/.ycode/.ycode/v2 嵌套；旧 ~/.zcode 是官方目录，不再落盘。
  return root === resolve(homeDir, ".zcode") || root === resolve(homeDir, ".ycode")
    ? join(homeDir, ".ycode", "v2", "agents-state.json")
    : join(root, ".ycode", "v2", "agents-state.json");
}

async function readYCodeStartupSettings(env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(
      await readFile(resolveYCodeSettingsFile(resolveYCodeHomeDir(env)), "utf8"),
    );
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT")
      throw error;
    return {};
  }
}

export async function resolveYCodeStartupDataBaseDir(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const explicit = env.ZCODE_DATA_BASE_DIR?.trim();
  if (explicit) return explicit;
  const settings = await readYCodeStartupSettings(env);
  return typeof settings.dataBaseDir === "string" && settings.dataBaseDir.trim()
    ? settings.dataBaseDir.trim()
    : resolveYCodeHomeDir(env);
}

/**
 * resolveYCodeStartupDataBaseDir 的同步版本：官方插件缓存目录需要在同步的插件
 * 解析路径（resolvePluginContext / discoverNodePluginsSync）中确定，不能等待异步
 * settings 读取。同步读 setting.json；失败时回退到 home，与异步版本语义一致。
 */
export function resolveYCodeDataBaseDirSync(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.ZCODE_DATA_BASE_DIR?.trim();
  if (explicit) return explicit;
  try {
    const raw = readFileSync(resolveYCodeSettingsFile(resolveYCodeHomeDir(env)), "utf8");
    const settings: unknown = JSON.parse(raw);
    if (settings !== null && typeof settings === "object" && !Array.isArray(settings)) {
      const dataBaseDir = (settings as Record<string, unknown>).dataBaseDir;
      if (typeof dataBaseDir === "string" && dataBaseDir.trim()) return dataBaseDir.trim();
    }
  } catch {
    // 设置文件缺失或损坏时回退到 home，与异步版本保持一致。
  }
  return resolveYCodeHomeDir(env);
}

/**
 * 官方插件缓存根：bundled seed 与官方市场安装共用，与第三方插件存储分离。
 * 用 official-plugins 独立子目录，避免默认配置（storage.dir=~/.ycode）下
 * 第三方插件根 ~/.ycode/cli/plugins 与官方根重合导致双重发现。
 */
export function resolveOfficialPluginStorageRoot(dataBaseDir: string): string {
  return join(dataBaseDir, ".ycode", "cli", "official-plugins");
}

let startupDatabaseMode: Promise<boolean> | undefined;
let independentDatabase = false;

export function initializeYCodeDatabaseMode(): Promise<boolean> {
  // 开关只在首次启动读取；后续 Agent 必须继承 Host 的有效模式，不能读取待重启偏好。
  startupDatabaseMode ??= (async () => {
    const inherited = process.env[YCODE_INDEPENDENT_DATABASE_ENV];
    if (inherited !== undefined) {
      if (inherited !== "true" && inherited !== "false")
        throw new Error("Invalid YCode database mode");
      independentDatabase = inherited === "true";
    } else {
      const settings = await readYCodeStartupSettings(process.env);
      independentDatabase = settings.useIndependentDatabase === true;
    }
    process.env[YCODE_INDEPENDENT_DATABASE_ENV] = String(independentDatabase);
    return independentDatabase;
  })();
  return startupDatabaseMode;
}

export function getYCodeIndependentDatabaseMode(): boolean {
  return independentDatabase;
}

export function resolveYCodeSessionDatabasePath(
  configured: string,
  homeDir = resolveYCodeHomeDir(),
): string {
  return independentDatabase && configured === "~/.zcode/cli/db/db.sqlite"
    ? join(homeDir, ".ycode", "cli", "db", "db.sqlite")
    : configured;
}
