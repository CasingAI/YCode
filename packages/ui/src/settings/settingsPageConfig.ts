import {
  Monitor,
  Moon,
  Settings,
  Settings2,
  Package,
  Bot,
  Palette,
  Volume2,
  Sun,
  BarChart3,
  HardDrive,
  Terminal,
  AlarmClock,
  Anchor,
  Brain,
  Blocks,
  Globe2,
  Network,
  Layers,
  WandSparkles,
  Keyboard,
  FileSearch,
  FileCode2,
  FlaskConical,
  Search,
  Smartphone,
} from "lucide-react";
import { isSettingsSectionEnabled, type SettingsSectionId } from "@/lib/settingsNavigation.js";
import type { Theme } from "@/useTheme.js";

export const THEME_MODES: Array<{
  mode: Theme;
  icon: typeof Sun;
}> = [
  { mode: "system", icon: Monitor },
  { mode: "zai-dark", icon: Moon },
  { mode: "zai-light", icon: Sun },
];

type SettingsSectionGroupId =
  | "basics"
  | "computerUse"
  | "models"
  | "agentCapabilities"
  | "dataAndStats";

interface SettingsSectionDefinition {
  id: SettingsSectionId;
  icon: typeof Settings;
  titleId: string;
  contentTitleId?: string;
  titleBadgeId?: string;
  groupId: SettingsSectionGroupId;
}

const BASE_SETTINGS_SECTION_GROUPS: Array<{
  id: SettingsSectionGroupId;
  titleId: string;
}> = [
  { id: "basics", titleId: "settings.sidebar.group.basics" },
  // "Computer Use" 一级分组（docs/specs/phone-connect-mirror-plugin.md）：
  // 组标题字面使用 "Computer Use"，与「基础设置」「模型」平级，组下是「小米手机控制」条目。
  { id: "computerUse", titleId: "settings.computerUse.title" },
  {
    id: "models",
    titleId: "settings.sidebar.group.models",
  },
  {
    id: "agentCapabilities",
    titleId: "settings.sidebar.group.agentCapabilities",
  },
  { id: "dataAndStats", titleId: "settings.sidebar.group.dataAndStats" },
];

const BASE_SETTINGS_SECTIONS: SettingsSectionDefinition[] = [
  {
    id: "general",
    icon: Settings2,
    titleId: "settings.systemTitle",
    groupId: "basics",
  },
  {
    id: "appearance",
    icon: Palette,
    titleId: "settings.appearanceTitle",
    groupId: "basics",
  },
  // 声音与提醒紧跟「外观」：同属基础感知配置，用户调完主题顺手配通知声音。
  {
    id: "sounds",
    icon: Volume2,
    titleId: "settings.sounds.title",
    groupId: "basics",
  },
  {
    id: "modelProvider",
    icon: Package,
    titleId: "settings.modelProviderTitle",
    groupId: "models",
  },
  // 模型组紧跟「供应商和模型」：同为模型分类的可编辑事实（docs/specs/model-group.md），
  // 组是供应商下具体模型的别名层，导航上放在模型分类第二位。
  {
    id: "modelGroups",
    icon: Layers,
    titleId: "settings.modelGroupsTitle",
    groupId: "models",
  },
  {
    id: "network",
    icon: Network,
    titleId: "settings.network.title",
    groupId: "basics",
  },
  {
    id: "memory",
    icon: Brain,
    titleId: "settings.memory",
    groupId: "agentCapabilities",
  },
  // 网络搜索紧跟「记忆」：同属 Agent 能力开关，管理搜索源候选与激活优先级
  // （docs/specs/web-search-provider-capability.md）。
  {
    id: "webSearch",
    icon: Search,
    titleId: "settings.webSearch.title",
    groupId: "agentCapabilities",
  },
  {
    id: "subagents",
    icon: Bot,
    titleId: "settings.subagents.title",
    groupId: "agentCapabilities",
  },
  {
    id: "plugin",
    icon: Blocks,
    titleId: "settings.plugins.title",
    groupId: "agentCapabilities",
  },
  // 插件能力导航收敛（docs/specs/plugin-capability-navigation.md）：
  // MCP 只保留插件页内页签，不再作为边栏独立分区出现。
  {
    id: "skill",
    icon: WandSparkles,
    titleId: "settings.skills.title",
    groupId: "agentCapabilities",
  },
  {
    id: "commands",
    icon: Terminal,
    titleId: "settings.commands.title",
    groupId: "agentCapabilities",
  },
  {
    id: "automations",
    icon: AlarmClock,
    titleId: "settings.automations.title",
    titleBadgeId: "settings.automations.betaBadge",
    groupId: "agentCapabilities",
  },
  {
    id: "hooks",
    icon: Anchor,
    titleId: "settings.hooks.title",
    groupId: "agentCapabilities",
  },
  {
    id: "browser",
    icon: Globe2,
    titleId: "settings.browser.title",
    groupId: "basics",
  },
  // Computer Use 分组：CUA（zcode-cua）设置条目当前在隐藏清单里（插件实体未开源），
  // 组下实际可见的是下面的「小米手机控制」条目。
  {
    id: "computerUse",
    icon: Monitor,
    titleId: "settings.computerUse.title",
    groupId: "computerUse",
  },
  // 「小米手机控制」是 "Computer Use" 一级分组下的条目（用户点进去看到手机控制入口）。
  // 可见性由 createSettingsPageConfig 的 phoneConnectAvailable 控制（attachment 未提供
  // 该服务时整组不出现，避免空分组）。
  {
    id: "phoneConnect",
    icon: Smartphone,
    titleId: "settings.phoneConnect.title",
    groupId: "computerUse",
  },
  // 键盘快捷键属于基础设置的效率配置，收纳在基础设置尾部。
  {
    id: "shortcuts",
    icon: Keyboard,
    titleId: "settings.shortcuts.title",
    groupId: "basics",
  },
  // 工作区搜索范围（.zcodeignore）：面向所有用户的基础工作区行为配置，收在基础设置末尾。
  {
    id: "workspaceFileSearch",
    icon: FileSearch,
    titleId: "settings.workspaceFileSearch.title",
    groupId: "basics",
  },
  // 文件语言关联：紧跟工作区搜索，两者都是「文件工作台怎么理解用户文件」的规则配置。
  {
    id: "filesEditor",
    icon: FileCode2,
    titleId: "settings.filesEditor.title",
    groupId: "basics",
  },
  // 实验特性收在基础设置最末：默认关闭、按需开启的开关集中放这里，
  // 避免与常规配置混排让用户误以为它们都是默认生效的行为。
  {
    id: "experimental",
    icon: FlaskConical,
    titleId: "settings.experimental.title",
    groupId: "basics",
  },
  {
    id: "usage",
    icon: BarChart3,
    titleId: "settings.usageTitle",
    groupId: "dataAndStats",
  },
  // 磁盘占用紧跟「使用统计」：两者都是本机数据体量的观测入口，
  // 但统计对象不同（账号用量 vs 本地文件），独立成项避免混在同一个分区里互相干扰。
  {
    id: "storage",
    icon: HardDrive,
    titleId: "settings.storageTitle",
    groupId: "dataAndStats",
  },
];

// 兼容既有只读消费者：默认配置代表不带桌面平台能力的 Web 视图；
// macOS/Windows/Linux 必须继续通过 createSettingsPageConfig 动态加入 Computer Use。
export const SETTINGS_SECTIONS = BASE_SETTINGS_SECTIONS.filter(
  (section) => section.id !== "computerUse" && isSettingsSectionEnabled(section.id),
);

interface SettingsPageConfigOptions {
  isDesktop?: boolean;
  isMacDesktop?: boolean;
  isWindowsDesktop?: boolean;
  // 手机互联服务可用（attachment 提供了 phoneConnectService）时才显示
  // "Computer Use" 分组与「小米手机控制」条目；Web 直连 server 无此服务，整组不出现。
  phoneConnectAvailable?: boolean;
}

export function createSettingsPageConfig({
  phoneConnectAvailable = false,
}: SettingsPageConfigOptions = {}) {
  const settingsSections = BASE_SETTINGS_SECTIONS.filter((section) => {
    if (section.id === "phoneConnect" && !phoneConnectAvailable) return false;
    return isSettingsSectionEnabled(section.id);
  });
  const settingsSectionGroups = BASE_SETTINGS_SECTION_GROUPS.map((group) => ({
    ...group,
    sections: settingsSections.filter((section) => section.groupId === group.id),
  })).filter((group) => group.sections.length > 0);

  return { settingsSectionGroups, settingsSections };
}

export function resolveSettingsSectionForPlatform(
  section: SettingsSectionId,
  visibleSections: ReadonlyArray<Pick<SettingsSectionDefinition, "id">>,
  fallbackSection: SettingsSectionId = "general",
): SettingsSectionId {
  if (visibleSections.some((candidate) => candidate.id === section)) return section;
  if (visibleSections.some((candidate) => candidate.id === fallbackSection)) {
    return fallbackSection;
  }
  return visibleSections[0]?.id ?? "general";
}

export type { SettingsSectionId };
