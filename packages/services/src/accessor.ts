import type { IChatGPTPlanService } from "./chatgpt-plan/contract.js";
import { IOffPeakTaskService } from "./session/offPeakTask.js";
import type { IFileService } from "./file/file.js";
import type { IStorageService } from "./storage/contract.js";
import type { IResourceUsageService } from "./process/resourceUsage/resourceUsage.js";
import type { IMediaPreviewService } from "./media-preview/mediaPreview.js";
import type { IGitService } from "./git/git.js";
import type { IGitCheckpointService } from "./git/gitCheckpoint.js";
import type { ISystemService } from "./system/system.js";
import type { ITerminalService } from "./terminal/terminal.js";
import type { ISettingService } from "./setting/setting.js";
import type { ICredentialService } from "./credential/credential.js";
import type { IBroadcastService } from "./broadcast/broadcast.js";
import type { IZCodeTaskService } from "./session/zcodeTaskService.js";
import type { IZCodeAgentService } from "./zcode-agent/zcodeAgent.js";
import type { IZCodeSessionService } from "./zcode-session/zcodeSession.js";
import type { ICuaPermissionService } from "./cua-permission-broker/cuaPermissionService.js";
import type { IFileWatcherService } from "./fileWatcher/fileWatcher.js";
import type { IOAuthService } from "./oauth/oauth.js";
import type {
  IModelSelectionService,
  IProviderSettingsService,
} from "./model-provider/providerFacadeServices.js";
import type { IUsageStatsService } from "./usage-stats/usageStats.js";
import type { IOpenCodeUsageService } from "./model-provider/opencodeUsageService.js";
import type { IDeepSeekBalanceService } from "./model-provider/deepseekBalanceService.js";
import type { IMiniMaxQuotaService } from "./model-provider/minimaxQuotaService.js";
import type { ICommandCodeQuotaService } from "./model-provider/commandCodeQuotaService.js";
import type { IOpenRouterBalanceService } from "./model-provider/openrouterBalanceService.js";
import type { ICodingPlanSubscriptionService } from "./coding-plan-subscription/codingPlanSubscription.js";
import type { IClientConfigService } from "./client-config/clientConfig.js";
import type { IClientScenesService } from "./client-scenes/clientScenes.js";
import type { ISkillsService } from "./skills/skills.js";
import type { ISkillSyncService } from "./skill-sync/skillSync.js";
import type { IMcpSyncService } from "./mcp-sync/mcpSync.js";
import type { IPluginSyncService } from "./plugin-sync/pluginSync.js";
import type { IPluginsService } from "./plugins/plugins.js";
import type { IPluginManagementService } from "./plugins/pluginManagement.js";
import type { ISubagentsService } from "./subagents/subagents.js";
import type { ICommandsService } from "./commands/commands.js";
import type { IHooksService } from "./hooks/hooks.js";
import type { IMemoryService } from "./memory/memory.js";
import type { ISettingsSyncService } from "./settings-sync/settingsSync.js";
import type { IFeedbackService } from "./feedback/feedback.js";
import type { IPromptAttachmentTransferService } from "./prompt-attachment-transfer/promptAttachmentTransfer.js";
import type { IWindowControllerService } from "./window-controller/windowController.js";
import type { IMobileRemoteControlService } from "./mobile-remote-control/mobileRemoteControl.js";
import type { IPhoneConnectService } from "./phone-connect/phoneConnect.js";
import type { IBrowserPreviewService } from "./browser-preview/browserPreview.js";
import type { ICliProxyQuotaService, ICliProxyService } from "./cli-proxy/cliProxy.js";
import type { IConversationShareService } from "./conversation-share/conversationShare.js";

/** UI 层消费的统一服务接口 */
export interface IServiceAccessor {
  readonly fileService: IFileService;
  readonly storageService?: IStorageService;
  readonly mediaPreviewService?: IMediaPreviewService;
  readonly gitService: IGitService;
  readonly gitCheckpointService: IGitCheckpointService;
  readonly systemService: ISystemService;
  readonly terminalService: ITerminalService;
  readonly settingService: ISettingService;
  readonly chatGPTPlanService?: IChatGPTPlanService;
  readonly credentialService: ICredentialService;
  readonly broadcastService: IBroadcastService;
  readonly zcodeTaskService: IZCodeTaskService;
  /** 窗口 Host 聚合面；旧 server wire 或测试 double 可暂不提供。 */
  readonly windowControllerService?: IWindowControllerService;
  /**
   * 手机远控（桌面本地窗口 Host 能力）。
   *
   * 只在桌面本地 attachment 上存在：远程 workspace attachment 与独立 web server
   * 都不暴露该 channel，入口据此自动隐藏。
   */
  readonly mobileRemoteControlService?: IMobileRemoteControlService;
  /**
   * 小米手机互联（phone-connect，桌面本地窗口 Host 能力）。
   *
   * 与远控同款可选模式：只在桌面本地窗口 Host 与其远控链接上存在，
   * 远程 workspace attachment 不暴露，入口据此自动隐藏。
   */
  readonly phoneConnectService?: IPhoneConnectService;
  /**
   * 浏览器操控画面预览（远端观看入口）。
   *
   * 与手机互联同款可选模式：只在远端 attachment（WebSocket / WebRTC 数据通道）上
   * 注入，桌面本地窗口继续渲染真实网页、不注入；入口据此自动隐藏。
   */
  readonly browserPreviewService?: IBrowserPreviewService;
  /**
   * CLI Proxy 二进制插件运行时（桌面本地窗口 Host 能力）。
   *
   * 只在桌面本地 attachment 上存在：远程 workspace 与独立 web server 不暴露，
   * 入口据此自动隐藏。远控同款可选模式，避免连锁必填。
   */
  readonly cliProxyService?: ICliProxyService;
  /** 只读额度服务；手机远控可提供，Web Server 与远程 workspace 不提供。 */
  readonly cliProxyQuotaService?: ICliProxyQuotaService;
  readonly zcodeAgentService: IZCodeAgentService;
  readonly zcodeSessionService: IZCodeSessionService;
  // CUA 是 opt-in 内测特性：local macOS host 提供，远端 等 host 没有。可选避免连锁必填。
  readonly cuaPermissionService?: ICuaPermissionService;
  readonly conversationShareService: IConversationShareService;
  readonly fileWatcherService: IFileWatcherService;
  readonly oauthService: IOAuthService;
  /** 当前 Environment 的 Provider 配置与设置视图。 */
  readonly providerSettingsService: IProviderSettingsService;
  /** 当前 Environment Registry 发布的唯一模型选择 View。 */
  readonly modelSelectionService: IModelSelectionService;
  readonly usageStatsService: IUsageStatsService;
  readonly codingPlanSubscriptionService: ICodingPlanSubscriptionService;
  readonly clientConfigService: IClientConfigService;
  readonly clientScenesService: IClientScenesService;
  /** 闲时任务管理（独立服务面）。 */
  readonly offPeakTaskService: IOffPeakTaskService;
  readonly skillsService: ISkillsService;
  readonly skillSyncService: ISkillSyncService;
  readonly mcpSyncService: IMcpSyncService;
  readonly pluginSyncService: IPluginSyncService;
  readonly pluginsService: IPluginsService;
  /** 设置页插件管理（UI 不再直触 zcodeAgentService 的 plugins/* 面） */
  readonly pluginManagementService: IPluginManagementService;
  readonly subagentsService: ISubagentsService;
  readonly commandsService: ICommandsService;
  readonly hooksService: IHooksService;
  readonly memoryService: IMemoryService;
  readonly settingsSyncService: ISettingsSyncService;
  readonly feedbackService: IFeedbackService;
  readonly promptAttachmentTransferService: IPromptAttachmentTransferService;
  readonly opencodeUsageService: IOpenCodeUsageService;
  readonly deepSeekBalanceService: IDeepSeekBalanceService;
  readonly miniMaxQuotaService: IMiniMaxQuotaService;
  readonly commandCodeQuotaService: ICommandCodeQuotaService;
  readonly openRouterBalanceService: IOpenRouterBalanceService;
  /**
   * 宿主进程资源采样（资源管理器数据源）。
   *
   * 宿主注册了该服务才提供；旧 host 与测试 double 可以没有，
   * 入口据此决定是否渲染，而不是按客户端类型判断。
   */
  readonly resourceUsageService?: IResourceUsageService;
}
