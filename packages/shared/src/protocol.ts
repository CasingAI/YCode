import type { RemoteAssetInstallMode } from "./remoteAssetInstallMode.js";
import type { RemoteResourcePackageSelection } from "./remoteResourcePackages.js";
import type { ProviderFamilyDomain } from "./model-provider-family.js";
import type { ProviderFamilyConnectionSelectionSettings } from "./provider-family-connection-selection.js";
import type { ZCodeProvider } from "./zcode-task-types-core.js";
import type { WorkspacePurpose } from "./workspacePurpose.js";
import type { EmbeddedBrowserViewportPreference } from "./browser-use/command-metadata.js";

// ── Domain types ──

export interface FileEntry {
  name: string;
  path: string;
  type: "file" | "directory";
  /** 旧远端服务端可能不返回；调用方应按 false 处理。 */
  isSymbolicLink?: boolean;
}

export interface FileStat {
  path: string;
  type: "file" | "directory";
  /** 文件字节数；旧远端服务端可能不返回，调用方需按 undefined 处理。 */
  size?: number;
  /** 文件最后修改时间；分享分块读取用它检测读取期间的并发改写。 */
  mtimeMs?: number;
}

/** 文件系统变更事件（目录级粒度） */
export interface FileWatchEvent {
  /** 发生变更的目录路径 */
  dirPath: string;
  /**
   * 能由底层 watcher 确认时返回发生变化的完整路径。
   * 旧 Host、平台未返回 filename 或同一防抖窗口包含多个路径时省略，调用方应保守刷新。
   */
  changedPath?: string;
}

export interface FileTextSlice {
  path: string;
  content: string;
  offset: number;
  bytesRead: number;
  totalBytes: number;
  truncated: boolean;
  isBinary: boolean;
}

/**
 * 单次按需文本窗口的最大原始字节数。
 *
 * 文件工作台对完整正文读取与非法 UTF-8 的固定块视图都复用它；服务端必须硬夹紧，
 * 调用方也不能通过超大 length 让一次 RPC 拉回整份文件。
 */
export const FILE_TEXT_WINDOW_MAX_BYTES = 256 * 1024;

/** 参数非法（NaN / Infinity / 负数 / 非安全整数 / length 小于 4）。 */
export const FILE_TEXT_WINDOW_INVALID_RANGE_CODE = "FILE_TEXT_WINDOW_INVALID_RANGE" as const;
/** 目标路径不是普通文件（目录、设备等）。 */
export const FILE_TEXT_WINDOW_NOT_FILE_CODE = "FILE_TEXT_WINDOW_NOT_FILE" as const;
/**
 * 文件在读取期间发生变化，或 expectedVersion 与当前磁盘版本不一致。
 * UI 应保留旧窗口并提示用户手动刷新，不得拼接两个版本的内容。
 */
export const FILE_TEXT_WINDOW_CHANGED_CODE = "FILE_TEXT_WINDOW_CHANGED" as const;

export type FileTextWindowErrorCode =
  | typeof FILE_TEXT_WINDOW_INVALID_RANGE_CODE
  | typeof FILE_TEXT_WINDOW_NOT_FILE_CODE
  | typeof FILE_TEXT_WINDOW_CHANGED_CODE;

/**
 * `IFileService.readTextFileWindow` 的单窗结果。
 *
 * - `offset` 是实际起点；仅当请求 offset 位于合法 UTF-8 码点内部时向前回退到码点起始。
 *   请求 offset 落在非法 continuation 串中时保持请求值，作为确定的窗口边界。
 * - `nextOffset` 是下一窗口的精确字节位置，位于完整码点之后；顺序拼接不丢不重。
 * - `version` 是不透明版本 token，由服务从文件 stat identity 生成；跨窗口可传给
 *   `expectedVersion` 拒绝混合版本读取。
 * - `content` 只包含完整 UTF-8 码点；二进制时为 ""。
 * - `hasDecodingErrors` 表示本次窗口的原始字节存在非法 UTF-8 序列（不是文件中真实的
 *   U+FFFD 字符）。为 true 时调用方应降级为只读，禁止保存回写。
 * - `eof` 为 true 表示 `nextOffset >= totalBytes`。
 */
export interface FileTextWindow {
  path: string;
  content: string;
  offset: number;
  bytesRead: number;
  nextOffset: number;
  totalBytes: number;
  version: string;
  isBinary: boolean;
  eof: boolean;
  /** 本次窗口原始字节存在非法 UTF-8；二进制与空窗口为 false。 */
  hasDecodingErrors?: boolean;
  /** 窗口未到 EOF 时为 true，等价于 `!eof`；供 UI 直接判断是否需要继续加载。 */
  truncated?: boolean;
}

/** 基于原文件字节坐标的单块补丁；`offset` 相对 `expectedVersion` 的源文件。 */
export interface FileTextPatch {
  offset: number;
  deleteBytes: number;
  text: string;
}

export type FileTextWrite =
  | { kind: "full"; text: string }
  | { kind: "patches"; patches: FileTextPatch[] };

/**
 * `IFileService.commitTextFile` 参数。
 *
 * - 无 `sourcePath` 时，`expectedVersion` 描述 `path`；字符串要求存在且版本一致，
 *   `null` 要求不存在且只允许 `full`。
 * - 有 `sourcePath` 时，`expectedVersion` 必须是字符串并匹配源；`expectedTargetVersion`
 *   描述目标（省略按 `null`）。源与目标 canonical 相同时归一为普通保存。
 */
export interface CommitTextFileParams {
  path: string;
  /** 另存为源；与 `path` 相同时不得设置，按普通保存处理。 */
  sourcePath?: string;
  /** 源 / 目标当前版本。null 表示必须不存在，且只允许 full。 */
  expectedVersion: string | null;
  /** 另存为目标版本：null = 必须不存在，string = 必须匹配；省略按 null。 */
  expectedTargetVersion?: string | null;
  write: FileTextWrite;
}

export interface CommitTextFileResult {
  path: string;
  version: string;
  totalBytes: number;
}

/** 字符串版本不匹配、期望存在的文件被删除、null 时目标已存在或提交期间版本变化。 */
export const FILE_TEXT_COMMIT_CONFLICT_CODE = "FILE_TEXT_COMMIT_CONFLICT" as const;
/** 补丁参数非法、越界、重叠、重复，或 sourcePath / expectedTargetVersion 组合非法。 */
export const FILE_TEXT_INVALID_PATCH_CODE = "FILE_TEXT_INVALID_PATCH" as const;
/** 源或目标存在但不是普通文件（目录、设备、悬空符号链接等）。 */
export const FILE_TEXT_NOT_FILE_CODE = "FILE_TEXT_NOT_FILE" as const;

export type FileTextCommitErrorCode =
  | typeof FILE_TEXT_COMMIT_CONFLICT_CODE
  | typeof FILE_TEXT_INVALID_PATCH_CODE
  | typeof FILE_TEXT_NOT_FILE_CODE;

export interface FileMediaPreview {
  path: string;
  mediaType: string;
  dataBase64: string;
  totalBytes: number;
}

export interface FileBinaryPreview {
  path: string;
  dataBase64: string;
  totalBytes: number;
}

export interface WorkspaceFileEntry {
  name: string;
  path: string;
  relativePath: string;
  type: "file" | "directory";
}

export interface SystemInfo {
  homedir: string;
  platform: string;
}

/** 支持的语言 */
export type Locale = "zh-CN" | "en-US";

/** 界面语言偏好；system 表示跟随当前运行端系统语言。 */
export type LocalePreference = "system" | Locale;

/** ZCode 运行中继续输入时的交互行为 */
export type ZCodeInteractionBehavior = "queue" | "guide";

/** 离线 OCR 模型档位：tiny 更快，small 更准；默认 small。 */
export type OcrModelTier = "tiny" | "small";

/** 桌面端 Electron 自动更新发布通道。 */
export type ElectronReleaseChannel = "stable" | "preview";

/** Windows Bash 工具可使用的集成终端 shell 方言。 */
export type IntegratedTerminalShellDialect = "cmd" | "git-bash";

/** 设置页中 Windows Bash shell 的用户选择。 */
export type IntegratedTerminalShellSelection =
  | { mode: "auto" }
  | {
      mode: "shell";
      dialect: IntegratedTerminalShellDialect;
      id: string;
      label: string;
      path: string;
    };

/** 当前 host 可识别的 Windows shell 选项。 */
export interface IntegratedTerminalShellOption {
  dialect: IntegratedTerminalShellDialect;
  id: string;
  label: string;
  path: string;
  source: "system" | "path";
}

/** 默认语言 */
export const DEFAULT_LOCALE: Locale = "zh-CN";

// ── Workspace / Tab ──

/** 标签页唯一标识 */
export type TabId = string;

/** 单个标签页的状态 */
export interface TabState {
  id: TabId;
  /** workspace 绝对路径 */
  workspacePath: string;
  /** 显示名称，通常为路径最后一段 */
  label: string;
}

export interface SSHRemoteTargetSnapshot {
  kind: "ssh";
  host: string;
  port?: number;
  username: string;
  /** 用户建立连接时选择的 SSH config Host alias，仅用于 UI 展示。 */
  sshConfigAlias?: string;
  privateKeyPath?: string;
  assetInstallMode?: RemoteAssetInstallMode;
  resourcePackages?: RemoteResourcePackageSelection;
  /**
   * SSH 密码不会写入 setting.json。
   * 这里只保存 credentialService 的键名，恢复时再去安全存储读取真实密码。
   */
  passwordCredentialKey?: string;
  /**
   * 私钥口令不会写入 setting.json。
   * 这里只保存 credentialService 的键名，恢复时再去安全存储读取真实口令。
   */
  privateKeyPassphraseCredentialKey?: string;
}

export interface WSLRemoteTargetSnapshot {
  kind: "wsl";
  distro?: string;
  user?: string;
}

export interface DockerRemoteTargetSnapshot {
  kind: "docker";
  container: string;
}

export type RemoteTargetSnapshot =
  | SSHRemoteTargetSnapshot
  | WSLRemoteTargetSnapshot
  | DockerRemoteTargetSnapshot;

export interface RemoteWorkspaceSessionSnapshot {
  /** 远程 workspace 的真实绝对路径 */
  workspacePath: string;
  /** 发起远程连接时的本机 workspace 路径，仅用于 MCP filesystem 路径改写。 */
  localWorkspacePath?: string;
  /** 远程 workspace 的稳定身份键（authority + canonicalPath）。 */
  workspaceIdentity?: string;
  /** 远程连接目标的可恢复快照 */
  target: RemoteTargetSnapshot;
  /** 最近一次成功打开该 workspace 的时间戳 */
  lastOpenedAt: number;
  /** 最近一次恢复/重连结果 */
  lastConnectionStatus: "connected" | "failed";
  /** 最近一次失败原因；成功后清空 */
  lastConnectionError?: string;
}

export interface LocalWorkspaceSessionEntry {
  kind: "local";
  workspacePath: string;
  /** 项目展示分类；旧数据缺省为 project，conversation 仍使用真实 workspacePath 作为 cwd/key。 */
  workspacePurpose?: WorkspacePurpose;
  /** 最近一次成为激活 workspace 的时间戳；旧设置缺省表示从未激活。 */
  lastActivatedAt?: number;
}

export interface RemoteWorkspaceSessionEntry extends RemoteWorkspaceSessionSnapshot {
  kind: "remote";
  /** 最近一次成为激活 workspace 的时间戳；旧设置缺省表示从未激活。 */
  lastActivatedAt?: number;
}

export type PersistedWorkspaceSessionEntry =
  | LocalWorkspaceSessionEntry
  | RemoteWorkspaceSessionEntry;

// ── Process Monitor ──

/** 资源管理器分类：基础服务 / 内置插件 / 社区插件 */
export type ResourceUsageCategory = "base" | "builtin-plugin" | "community-plugin";

/** 基础服务分组键；插件分组键为插件名或 MCP server name */
export type ResourceUsageBaseGroupKey = "main" | "gpu" | "renderer" | "host" | "cli" | "utility";

/** 资源管理器中的一个进程行（CPU 为整机归一化百分比，内存为字节） */
export interface ResourceUsageProcess {
  pid: number;
  /** 进程显示名，如 ycode-main / ycode-agent-ycode-demo / node_repl */
  name: string;
  category: ResourceUsageCategory;
  groupKey: string;
  groupLabel: string;
  cpuPercent: number;
  memoryBytes: number;
  /** false 表示只知道拓扑，指标尚未采到（显示为 —） */
  sampled: boolean;
  /**
   * 发起该进程的会话 id；进程由某个会话独占时才存在。
   * 多会话共享的进程（如 workspace 隔离的 MCP 连接）不报，避免误导。
   */
  sessionId?: string;
  /** 会话标题；用于资源管理器进程行展示 */
  sessionTitle?: string;
  /**
   * 发起会话是否已归档（archive-running-session-gate.md）。
   * 归档不停止后台工作，已归档会话的独占进程正是资源管理器里要清理的残留；
   * 旧 Host 缺字段按 false 处理。
   */
  sessionArchived?: boolean;
  /**
   * 受管执行目标（docs/specs/resource-manager-process-session-attribution.md）。
   * 已核验的后台 Bash 根与归属该树的子孙共用，停止的是整次执行；
   * 不按行 PID 终止，不从会话或名称推断。`target` 不透明，
   * 只能原样回传给其原始 Host，调用方不得解析或拼装。
   */
  managedExecution?: {
    /** 后台工作 id（≡ CLI taskId） */
    workId: string;
    /** 不透明目标标识（根进程实例身份）；原样回传 */
    target: string;
  };
}

/** Host 侧采样得到的外部进程行（Agent / MCP / 终端等），由 main 合并进快照 */
export type HostResourceUsageProcess = Omit<ResourceUsageProcess, "sampled">;

/**
 * 一轮资源快照的采样完整度。
 * 缺省兼容旧宿主，按 complete 处理；pending/stale/failed 都不能当作完整的零用量。
 */
export type ResourceUsageSamplingStatus = "complete" | "pending" | "failed" | "stale";

/** Host 单轮回帖的采样结果；缺省兼容旧宿主，按 complete 处理 */
export type HostResourceUsageSamplingStatus = "complete" | "failed";

/** 资源管理器一次完整快照，由 main 进程合并 Electron 指标、系统总量与 Host 采样后返回 */
export interface ResourceUsageSnapshot {
  sampledAt: number;
  logicalCpuCount: number;
  system: {
    cpuPercent: number;
    memoryTotalBytes: number;
    memoryUsedBytes: number;
  };
  app: {
    cpuPercent: number;
    memoryBytes: number;
  };
  processes: ResourceUsageProcess[];
  /**
   * Host 采样完整度。旧宿主不返回该字段，客户端按 complete 兼容；
   * 只要为 pending/stale/failed，YCode 合计与趋势就不能把它当作真实完整结果。
   */
  samplingStatus?: ResourceUsageSamplingStatus;
}

/**
 * 逐项后台工作结算结果：cancelled = CLI ACK accepted；rejected = CLI 业务拒绝。
 * 这是通用 `cancelBackgroundWork` 命令链路的词表，与资源管理器的受管执行终止无关。
 */
export interface SessionBackgroundWorkCleanupOutcome {
  workId: string;
  outcome: "cancelled" | "rejected" | "failed";
  /** rejected 时携带 CLI 回传的 reasonCode（fault.command.backgroundWorkCancelRejected.*） */
  reasonCode?: string;
}

/**
 * 受管执行终止请求（资源管理器会话页，docs/specs/resource-manager-process-session-attribution.md）。
 *
 * 目标来自同一轮快照里已核验的 `ResourceUsageProcess.managedExecution`，原样回传：
 * `target` 是不透明的根进程实例身份，不是 PID，也不允许调用方拼装。请求体有界、非空，
 * 每一项都必须携带完整三元组。
 */
export interface ManagedExecutionStopTarget {
  workId: string;
  /** 不透明目标标识；由 Host 侧回传其原始来源 */
  target: string;
}

export interface ManagedExecutionStopRequest {
  sessionId: string;
  targets: ManagedExecutionStopTarget[];
}

/**
 * 逐项终止结论（与 CLI 的结算词表一一对应）：
 * - accepted：执行器已接受并停止该次执行（进程退出由下一轮采样体现）；
 * - stale：目标已退出或身份不再匹配，无需也不能再终止；
 * - failed：CLI 明确失败（原生终止失败等），携带 reasonCode；
 * - unsupported：该目标在当前 CLI 上不受支持（旧版本 / 非后台 Bash）。
 */
export interface ManagedExecutionStopOutcome {
  workId: string;
  outcome: "accepted" | "stale" | "failed" | "unsupported";
  reasonCode?: string;
}

/** 终止总体状态：done = 逐项 outcome 齐全；unsupported/unavailable/failed 为降级语义 */
export interface ManagedExecutionStopResult {
  status: "done" | "unsupported" | "unavailable" | "failed";
  error?: string;
  results?: ManagedExecutionStopOutcome[];
}

export interface AppSettings {
  /** 当前 App/Host 不再显示提交前体验套餐推荐；不改变任何入口的模型选择。 */
  startPlanRecommendationDismissed?: boolean;
  recentProjects: string[]; // 最近项目列表，最多保留 10 个
  locale: Locale; // 界面语言
  /**
   * 用户覆盖的快捷键绑定（命令 ID → 绑定串数组，格式见 shortcutCommands.ts）。
   * 只存用户覆盖：未覆盖的命令不落盘，读取时与 SHORTCUT_COMMANDS 默认绑定合并；
   * 覆盖语义为整组替换（如 openCommandCenter 的双默认绑定被覆盖时同时失效）。
   */
  shortcutBindings?: Record<string, string[]>;
  /**
   * 文件编辑器的语言关联：键是模式（`*.foo`）或路径（`/repo/src/app.foo`），
   * 值是 Monaco 语言 id。精确路径优先于模式匹配，同类取更长键。
   * 只影响本机文件工作台，不随账号同步。
   */
  fileLanguageAssociations?: Record<string, string>;
  /** 界面语言偏好；locale 保存偏好解析后的实际语言，供 main/menu/远控等非浏览器上下文使用。 */
  localePreference?: LocalePreference;
  /** 是否尽量继承系统终端 profile、shell 环境和字体 */
  terminalInheritSystemProfile?: boolean;
  /** 用户显式覆盖的终端字体；为空时从系统终端配置自动探测 */
  terminalFontFamily?: string;
  /** Windows 下 Bash 工具使用的本机 shell；未配置时自动选择。 */
  integratedTerminalShell?: IntegratedTerminalShellSelection;
  /** HTTP/HTTPS 出口代理，例如 http://127.0.0.1:7890；为空时直连。下次启动 app/agent 生效。 */
  httpProxy?: string;
  /**
   * 「为全局启用」总开关：只有为 true 时 httpProxy/httpProxyNoProxy 才实际生效，默认关闭。
   * 填写代理地址与启用代理是两个独立概念；关闭时各链路直连，内置浏览器跟随系统代理。
   * 自定义证书（httpProxyCaCertPath）与代理无关，不受此开关影响。渲染层切换即时生效，
   * agent 子进程 env 在 spawn 时注入，需新会话/重启后完全生效。
   */
  httpProxyEnabled?: boolean;
  /** 代理绕过规则，例如 localhost,127.0.0.1,.example.com；只在 httpProxy 存在时影响 renderer，agent/tool 仍按显式环境使用。 */
  httpProxyNoProxy?: string;
  /** 自定义 PEM 根证书路径；下次启动 app/agent 时用于 renderer 校验与 agent NODE_EXTRA_CA_CERTS。 */
  httpProxyCaCertPath?: string;
  /**
   * 内置浏览器忽略 HTTPS 证书校验错误（自签名、过期、域名不匹配等），用于访问内网测试站点。
   * 只影响内置浏览器出口，不影响 ZCode 自身对后端与模型 API 的请求。默认关闭，重启后生效。
   */
  embeddedBrowserAllowInsecureCertificates?: boolean;
  /**
   * 内置浏览器「代理标签页」出口代理，例如 http://127.0.0.1:7890；仅作用于 AI 创建时
   * 声明 proxy:true 的 tab（独立 partition persist:zcode-embedded-browser-proxy）。
   * 不受 httpProxyEnabled gate；留空时 AI 无法创建代理标签页（报 proxy_not_configured）。
   * 填写即生效（renderer session 级，即时通道重应用）。
   */
  embeddedBrowserProxy?: string;
  /** 人类用户主动打开 Browser tab 时的一次性显示偏好；Agent Browser Use 不读写。 */
  embeddedBrowserViewportPreference?: EmbeddedBrowserViewportPreference;
  /**
   * 用户已在设置页关闭输入框的「电脑操作」按钮（内部 hidden 态）。
   * 取 hidden 语义而非 visible：undefined 即默认显示，老用户无需数据迁移。
   * 关闭后按钮不再渲染，且不因重启或版本更新自愈，仅能在设置页重新开启。
   */
  computerUseComposerEntryHidden?: boolean;
  /** 自动归档已完成旧任务的总开关 */
  taskAutoArchiveEnabled?: boolean;
  /** 自动归档阈值；当任务最后更新时间早于该天数时允许被归档 */
  taskAutoArchiveOlderThanDays?: number;
  /**
   * 自动归档排除有组任务；缺省视为开启（RPC 传输可能丢 schema default，读取侧统一 `?? true`）。
   * 只约束自动归档候选，不影响手动归档与移除工作区时的批量归档。
   */
  taskAutoArchiveSkipGrouped?: boolean;
  /** Windows 桌面端关闭窗口时隐藏到托盘；其它平台忽略 */
  closeToTrayOnWindows?: boolean;
  /** 存在执行中的闲时任务时阻止系统闲置休眠（手动开关，防不了合盖）。 */
  keepAwakeWhileRunning?: boolean;
  /** Windows 关闭到托盘默认值是否已执行过一次性迁移；只用于设置迁移，不参与业务判断。 */
  closeToTrayOnWindowsMigrationInitialized?: boolean;
  /** 桌面端全局页面缩放档位；用于重启后恢复界面缩放，Web/手机端忽略。 */
  desktopZoomLevel?: number;
  /** 桌面主窗口最近一次非最大化宽高及最大化状态；Web/手机端忽略。 */
  desktopWindowSize?: {
    width: number;
    height: number;
    maximized: boolean;
  };
  /** 桌面端 Chromium 硬件加速开关；只在下次启动 main 进程早期生效，Web/手机端忽略。 */
  desktopChromiumHardwareAccelerationEnabled?: boolean;
  /** ZCode 运行中继续输入时，是排队到下一轮，还是引导到下一次工具调用后运行 */
  zcodeInteractionBehavior?: ZCodeInteractionBehavior;
  /** Agent 提问五分钟无人回答时是否允许自动继续；缺失按开启兼容旧配置。 */
  askUserQuestionAutoResolutionEnabled?: boolean;
  /** 是否记录新的 Model I/O 轨迹；缺省开启以兼容旧配置。 */
  modelIoRecordingEnabled?: boolean;
  /** 是否完整保留 Model I/O；开启后不轮转、不限额重置、不压缩或裁剪，鉴权信息仍会脱敏。 */
  modelIoFullRetentionEnabled?: boolean;
  /** 离线 OCR 模型档位；缺省 small（Tiny 与 Small 两档完整模型随客户端内置）。 */
  ocrModelTier?: OcrModelTier;
  /** 会话压缩/归档成功后是否自动清理可归属产物；默认关闭。 */
  sessionArtifactAutoCleanupEnabled?: boolean;
  /** 是否提示会话产物占用超预期；缺省开启以兼容旧配置。关闭后不再扫描也不再显示横幅。 */
  sessionStorageWarningEnabled?: boolean;
  /** 用户是否显式启用 Dynamic Workflow；默认关闭。 */
  dynamicWorkflowEnabled?: boolean;
  /** 用户是否显式启用定时任务（Cron）模型工具；默认关闭。 */
  automationEnabled?: boolean;
  /** 网络搜索 Provider 体系总开关（docs/specs/web-search-provider-capability.md）；缺省开启。 */
  webSearchEnabled?: boolean;
  /** 网络搜索候选的个人 provider id 有序列表；缺省按模板固定优先级派生。排第一的激活。 */
  webSearchProviderOrder?: string[];
  /** 是否将正常完成的长篇 Assistant 回答按 Markdown 章节分页阅读；默认关闭。 */
  assistantSectionReadingEnabled?: boolean;
  /**
   * 是否使用 YCode 独立数据库（<dataBaseDir>/.ycode/v2/tasks-index.sqlite，全新库不复制旧数据）。
   * 默认 false，与 ZCode 共享数据库；保存后需重启生效，进程内固定启动时的有效模式。
   */
  useIndependentDatabase?: boolean;
  /** 设置页中每个 Provider Family 当前唯一的结构化连接选择。 */
  providerFamilyConnectionSelections?: ProviderFamilyConnectionSelectionSettings;
  /** 用户通过 WelcomeScreen 成功连接后确认的 ZAI / BigModel provider family 运行域。 */
  providerFamilyDomain?: ProviderFamilyDomain;
  /** 最近一次设置或清空 providerFamilyDomain 的时间。 */
  providerFamilyDomainUpdatedAt?: number;
  /** 旧 oauth/provider 状态是否已经尝试迁移到 providerFamilyDomain。 */
  providerFamilyDomainMigrated?: boolean;
  /** 新建或冷恢复 Session 是否为 Bash 注入 bfs/ugrep 增强；默认启用。 */
  nativeSearchEnhancementsEnabled?: boolean;
  /** 新建或冷恢复 Session 是否启用 Memory；默认关闭。 */
  memoryEnabled?: boolean;
  onboardingOccupation?:
    | "office"
    | "developer"
    | "independent"
    | "infrastructure"
    | "product"
    | "design"
    | "student"
    | "creator"
    | "operations"
    | "marketing"
    | "finance"
    | "accounting"
    | "legal"
    | "other"
    | null;
  proactiveSuggestionsEnabled?: boolean;
  /** 上次关闭时的完整 workspace 会话（含本地与远端 workspace） */
  lastWorkspaceSession?: PersistedWorkspaceSessionEntry[];
  /** 上次关闭时激活的 tab 索引 */
  lastActiveTabIndex?: number;
  /** 每个 workspace 的最后活跃 taskId，下次打开自动恢复 */
  lastActiveTaskByWorkspace?: Record<string, string>;
  /** 数据目录的根路径（替代 homedir），默认为 os.homedir()；.zcode/v2 后缀不变 */
  dataBaseDir?: string;
  /** 自动更新安装完成后，等待首次启动展示的版本说明 */
  pendingPostUpdateReleaseNotes?: {
    version: string;
    title: string;
    markdown: string;
    releaseDate?: string;
    releaseNotesByLocale?: Partial<Record<Locale, { title: string; markdown: string }>>;
  };
  /** 设置页“接收 preview 自动更新”偏好；仅桌面端自动更新读取。 */
  receivePreviewUpdates?: boolean;
  /** 设置页/更新弹窗“以后自动下载并安装更新”偏好；仅桌面端自动更新读取。 */
  autoDownloadAndInstallUpdates?: boolean;
  /** 用户跳过的 Electron 自动更新版本；按通道隔离，避免 stable / preview 互相遮挡。 */
  skippedElectronUpdateVersions?: Partial<Record<ElectronReleaseChannel, string>>;
  /** 首次启动设置同步提示是否已消费；只表示弹窗不再出现，不代表导入成功。 */
  settingsSyncFirstRunPromptHandled?: boolean;
  /** 设置页里的临时 endpoint override；正式/测试默认 base url 由 ZCODE_BASE_URL env 管理。 */
  zcodeEndpointOrigin?: string;
}
