/* path 规则集中维护：旧 task 快照与 provider 配置路径仍在这里收口。 */
import { cp, lstat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, join, relative, resolve, win32 } from "node:path";
import { homedir } from "node:os";
import { DATA_BASE_DIR_FORBIDDEN_WINDOWS_INSTALL_DIR_ERROR_CODE } from "@zcode/shared";

let _dataBaseDir: string | null = null;
const AUTOMATION_DATABASE_FILENAME = "automations.sqlite";
export const ZCODE_WINDOWS_APP_INSTALL_DIR_ENV = "ZCODE_WINDOWS_APP_INSTALL_DIR";
const envDataBaseDir = process.env.ZCODE_DATA_BASE_DIR?.trim() || null;
// 真实主目录一律用 os.homedir()：Windows 的 HOME 常是 MSYS 风格（/c/Users/<name>），
// 直接拼路径会落到 C:\c\Users\<name> 这种错位目录（POSIX 上 os.homedir() 即 $HOME，
// 行为不变）。CLI 侧展开 "~" 用的也是 homedir()，两边必须同源。
const defaultDataBaseDir = homedir();

interface DataBaseDirTargetValidationOptions {
  platform?: NodeJS.Platform | string;
  env?: Record<string, string | undefined>;
  appInstallDir?: string | null;
}

type DataBaseDirTargetValidationResult =
  | { ok: true }
  | {
      ok: false;
      code: typeof DATA_BASE_DIR_FORBIDDEN_WINDOWS_INSTALL_DIR_ERROR_CODE;
      forbiddenDir: string;
    };

/** Set the base directory for app data (replaces homedir() prefix). */
export function setDataBaseDir(dir: string | null): void {
  _dataBaseDir = dir?.trim() || null;
}

/** Get the current base directory. Priority: setDataBaseDir() > env ZCODE_DATA_BASE_DIR > homedir(). */
export function getDataBaseDir(): string {
  if (_dataBaseDir) return _dataBaseDir;
  if (envDataBaseDir) return envDataBaseDir;
  // 服务实例会启动后台刷新任务；若每次调用都动态读取 HOME，
  // 测试或宿主切换环境变量后，旧实例可能把数据写到新实例目录。
  return defaultDataBaseDir;
}

/**
 * Y Code 私有数据根：{dataBaseDir}/.ycode。
 *
 * 与官方 ZCode 之间仅共享聊天记录库（~/.zcode/cli/db/db.sqlite），其余全部私有数据
 * 都落在这里（docs/specs/ycode-official-data-isolation.md）。{dataBaseDir}/.zcode 下
 * 不再有任何 Y Code 私有写入。
 */
export function getYCodeDataRootDir(): string {
  return join(getDataBaseDir(), ".ycode");
}

/** {dataBaseDir}/.ycode/v2 */
export function getYCodeAppConfigDir(): string {
  return join(getYCodeDataRootDir(), "v2");
}

/** {dataBaseDir}/.ycode/v2/provider_config.json：Provider 个人配置唯一写入目标。 */
export function getPersonalProviderConfigPath(): string {
  return join(getYCodeAppConfigDir(), "provider_config.json");
}

/** 调度库跟随 Y Code 数据根，不随会话数据库模式切换。 */
export function getAutomationDatabasePath(): string {
  return join(getYCodeAppConfigDir(), AUTOMATION_DATABASE_FILENAME);
}

/** 任务索引库固定在 {dataBaseDir}/.ycode/v2/tasks-index.sqlite：索引是 Y Code 私有投影，不与官方共享。 */
export function getYCodeTasksIndexDatabasePath(): string {
  return join(getYCodeAppConfigDir(), "tasks-index.sqlite");
}

/**
 * 非项目对话共享的真实工作目录：{dataBaseDir}/.ycode/workspace/default。
 *
 * 隔离后新会话以该目录为寻址键；共享聊天库中旧默认工作区谱系（真实主目录
 * ~/.zcode/workspace/default）仅作历史归属匹配，不再执行命令或创建文件。
 */
export function getConversationWorkspaceDir(): string {
  return join(getYCodeDataRootDir(), "workspace", "default");
}

/**
 * {dataBaseDir}/.ycode/v2：应用配置根（凭据、证书、遥测、会话快照等）。
 *
 * 隔离改造并入 .ycode：与 getYCodeAppConfigDir 同目录，文件名集合不相交
 * （docs/specs/ycode-official-data-isolation.md）。
 */
export function getAppConfigDir(): string {
  return getYCodeAppConfigDir();
}

function readEnvValue(env: Record<string, string | undefined>, key: string): string | undefined {
  const direct = env[key]?.trim();
  if (direct) {
    return direct;
  }

  const lowerKey = key.toLowerCase();
  for (const [candidateKey, value] of Object.entries(env)) {
    if (candidateKey.toLowerCase() !== lowerKey) {
      continue;
    }
    const trimmed = value?.trim();
    if (trimmed) {
      return trimmed;
    }
  }

  return undefined;
}

function normalizeWindowsComparablePath(pathValue: string): string | null {
  const trimmed = pathValue.trim();
  if (!trimmed) {
    return null;
  }

  const normalized = win32.normalize(trimmed).replace(/[\\/]+$/, "");
  if (!normalized) {
    return null;
  }

  return win32
    .resolve(normalized)
    .replace(/[\\/]+$/, "")
    .toLowerCase();
}

function isWindowsPathEqualOrInside(pathValue: string, rootValue: string): boolean {
  const normalizedPath = normalizeWindowsComparablePath(pathValue);
  const normalizedRoot = normalizeWindowsComparablePath(rootValue);
  if (!normalizedPath || !normalizedRoot) {
    return false;
  }

  return normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}\\`);
}

function collectWindowsForbiddenAppInstallDirs(
  options: Required<Pick<DataBaseDirTargetValidationOptions, "env">> &
    Pick<DataBaseDirTargetValidationOptions, "appInstallDir">,
): string[] {
  const env = options.env;
  const programFiles = readEnvValue(env, "ProgramFiles");
  const programFilesX86 = readEnvValue(env, "ProgramFiles(x86)");
  const programW6432 = readEnvValue(env, "ProgramW6432");
  const localAppData = readEnvValue(env, "LOCALAPPDATA");
  const candidates = [
    options.appInstallDir,
    readEnvValue(env, ZCODE_WINDOWS_APP_INSTALL_DIR_ENV),
    programFiles ? win32.join(programFiles, "ZCode") : null,
    programFilesX86 ? win32.join(programFilesX86, "ZCode") : null,
    programW6432 ? win32.join(programW6432, "ZCode") : null,
    localAppData ? win32.join(localAppData, "Programs", "ZCode") : null,
  ];
  const seen = new Set<string>();
  const result: string[] = [];

  for (const candidate of candidates) {
    const normalized =
      typeof candidate === "string" ? normalizeWindowsComparablePath(candidate) : null;
    if (!candidate || !normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    result.push(candidate);
  }

  return result;
}

export function validateDataBaseDirTarget(
  targetBaseDir: string,
  options: DataBaseDirTargetValidationOptions = {},
): DataBaseDirTargetValidationResult {
  if ((options.platform ?? process.platform) !== "win32") {
    return { ok: true };
  }

  for (const forbiddenDir of collectWindowsForbiddenAppInstallDirs({
    env: options.env ?? process.env,
    appInstallDir: options.appInstallDir ?? null,
  })) {
    if (isWindowsPathEqualOrInside(targetBaseDir, forbiddenDir)) {
      return {
        ok: false,
        code: DATA_BASE_DIR_FORBIDDEN_WINDOWS_INSTALL_DIR_ERROR_CODE,
        forbiddenDir,
      };
    }
  }

  return { ok: true };
}

export function getExportLogStageDir(): string {
  return join(getYCodeDataRootDir(), "export-log-stage");
}

export function getExportLogDir(): string {
  return join(getYCodeDataRootDir(), "export-log");
}

export function getFeedbackRootDir(): string {
  return join(getYCodeDataRootDir(), "feedback");
}

export function getFeedbackAttachmentDir(): string {
  return join(getFeedbackRootDir(), "attachments");
}

export function getFeedbackLogArchiveDir(): string {
  return join(getFeedbackRootDir(), "logs");
}

export function getGitCheckpointIndexRootDir(): string {
  return join(getYCodeDataRootDir(), "git-checkpoint-index");
}

/**
 * 任务索引库路径。
 *
 * 始终位于 <dataBaseDir>/.ycode/v2/tasks-index.sqlite，跟随 Y Code 私有数据根，
 * 不再读取真实主目录 ~/.zcode/v2 的共享索引（docs/specs/desktop-database-channel-sharing.md）。
 * 侧边栏历史经启动枚举从共享聊天库回填。
 */
export function getTasksIndexDatabasePath(): string {
  return getYCodeTasksIndexDatabasePath();
}

/** workspace 级身份键：远程优先使用 workspaceIdentity，本地回退 workspacePath。 */
function getWorkspaceKey(workspacePath: string, workspaceIdentity?: string): string {
  return workspaceIdentity?.trim() || workspacePath;
}

/** 与 ZCode session 持久化一致：使用 workspaceKey 的 SHA-256 前 12 位 */
export function getWorkspaceHash(workspacePath: string, workspaceIdentity?: string): string {
  return createHash("sha256")
    .update(getWorkspaceKey(workspacePath, workspaceIdentity))
    .digest("hex")
    .slice(0, 12);
}

/**
 * {dataBaseDir}/.ycode/v2/sessions/{workspaceHash}
 *
 * 会话快照是派生数据，按数据根隔离规则留在应用配置根。
 */
function getTaskSessionDir(workspacePath: string, workspaceIdentity?: string): string {
  return join(getAppConfigDir(), "sessions", getWorkspaceHash(workspacePath, workspaceIdentity));
}

/** {dataBaseDir}/.ycode/v2/sessions/{workspaceHash}/{taskId}.json */
export function getLegacyTaskSessionSnapshotPath(
  workspacePath: string,
  taskId: string,
  workspaceIdentity?: string,
): string {
  return join(getTaskSessionDir(workspacePath, workspaceIdentity), `${taskId}.json`);
}

/** {dataBaseDir}/.ycode/v2/sessions/{workspaceHash}/{taskId}.deleted.json */
export function getLegacyDeletedTaskSessionSnapshotPath(
  workspacePath: string,
  taskId: string,
  workspaceIdentity?: string,
): string {
  return join(getTaskSessionDir(workspacePath, workspaceIdentity), `${taskId}.deleted.json`);
}

/**
 * Copy the .ycode/v2 data directory when the user changes the base dir.
 * Excludes setting.json and its transient atomic-write siblings — bootstrap
 * state must only live at the default homedir location.
 *
 * 旧根为真实主目录时，其 .zcode/v2 归属官方（历史共享写入），不迁移；
 * 旧根为 Y Code 专属目录（开发隔离根、自定义 dataBaseDir）时，其中的旧
 * .zcode/v2 属于 Y Code，可确认归属，一并复制。
 *
 * 复制目标一律是新根的 .ycode/v2（docs/specs/ycode-official-data-isolation.md）：
 * 任何情况下都不在 .zcode 下写入。两个源根合并迁往同一目标，同名文件冲突时
 * 保留目标现值（.ycode 源优先）并跳过源文件，迁移保持可重试。
 */
export async function copyDataDirectory(oldBaseDir: string, newBaseDir: string): Promise<void> {
  const roots = [".ycode"];
  if (resolve(oldBaseDir) !== homedir()) roots.push(".zcode");
  const targetDir = join(newBaseDir, ".ycode", "v2");
  for (const root of roots) {
    const oldDir = join(oldBaseDir, root, "v2");
    try {
      await lstat(oldDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    await cp(oldDir, targetDir, {
      recursive: true,
      force: false,
      filter: async (source) => {
        const sourceName = basename(source);
        if (sourceName === "setting.json" || sourceName.startsWith("setting.json.")) {
          // setting.json.lock 和 setting.json.*.tmp 由原子写入短暂创建/删除，
          // 复制过程中扫描到已消失的 lock 会触发 ENOENT，并让数据目录迁移失败。
          // 这些文件都属于 bootstrap 写入中间态，不能迁移到新数据根。
          return false;
        }
        if (
          sourceName === "tasks-index.sqlite" ||
          sourceName.startsWith("tasks-index.sqlite-") ||
          sourceName === AUTOMATION_DATABASE_FILENAME ||
          sourceName.startsWith(`${AUTOMATION_DATABASE_FILENAME}-`)
        ) {
          // 通用复制不能快照活动 SQLite；复制可执行队列也会让两处重复派发。
          return false;
        }
        // Windows 非提权环境下 fs.cp 无法复制符号链接（EPERM）。
        // 跳过符号链接可避免 Windows 非提权环境下 fs.cp 报 EPERM。
        try {
          if ((await lstat(source)).isSymbolicLink()) return false;
        } catch {
          // lstat 失败时放行，让 cp 自行处理
        }
        // .ycode 与 .zcode 两个源根合并迁往同一目标：目标已存在的文件保留现值，
        // 跳过而不是让 cp 抛 EEXIST；目录不冲突，照常递归合并。
        try {
          await lstat(join(targetDir, relative(oldDir, source)));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
          throw error;
        }
        return (await lstat(source)).isDirectory();
      },
    });
  }
}
