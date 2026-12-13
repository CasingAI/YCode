import { WorkspaceContextPath } from "@/WorkspaceHeaderSections/WorkspaceContextPath.js";
import { WorkspaceLastActivity } from "@/WorkspaceHeaderSections/WorkspaceLastActivity.js";
/* eslint-disable max-lines -- Header 标题区当前同时承载 task 菜单、路径上下文和 workspace 级状态提示，先保持单文件收口，避免菜单链路迁移时再引入回归。 */
import {
  TID_WORKSPACE_MORE_BUTTON,
  TID_WORKSPACE_PATH,
  TID_WORKSPACE_TITLE,
  type RemoteTarget,
  type ZCodeTaskMeta,
} from "@zcode/shared";
import { useMemo, useRef, useState } from "react";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Cloud, Ellipsis, Folder, GitBranch, LoaderIcon } from "lucide-react";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useConfirmDialogStore } from "@/store/confirmDialogStore.js";
import { archiveTaskWithRunningGate, resolveArchiveGatePlan } from "@/lib/archiveRunningGate.js";
import {
  resolveWorkspaceHeaderTitleClassName,
  resolveWorkspaceHeaderTitleSectionAppRegionClassName,
  resolveWorkspaceHeaderTitleSectionClassName,
} from "@/app-shell/workspaceShellResponsiveLayout.js";
import { useGlobalTaskList } from "@/hooks/useGlobalTaskList.js";
import { useFlatTaskGroupMenu } from "@/hooks/useFlatTaskGroupMenu.js";
import type { FlatTaskGroupMenuTask } from "@/hooks/useFlatTaskGroupMenu.js";
import { buildSessionsIndexScopes } from "@/lib/buildSessionsIndexScopes.js";
import { useWorkspaceSessionsIndexItems } from "@/v4/useWorkspaceSessionsIndexItems.js";
import {
  useBaseWorkspaceServices,
  useWorkspaceServicesResolution,
} from "@/hooks/useWorkspaceServices.js";
import { useTaskListItemContextActions } from "@/useTaskListItemContextActions.js";
import { useIsTaskTitleGenerating } from "@/hooks/useIsTaskTitleGenerating.js";
import { TitleGeneratingText } from "@/components/ui/title-generating.js";
import { TaskActionMenuContent } from "@/TaskActionMenuContent.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  formatRemoteWorkspaceDisplayLabel,
  formatRemoteWorkspaceHeaderHostLabel,
} from "@/lib/remoteWorkspaceHistory.js";
import { resolveWorkspaceHeaderProvider } from "@/lib/workspaceHeaderProvider.js";
import { toast } from "@/components/ui/toast.js";
import { useFeedbackStore } from "@/feedback/feedbackStore.js";
import { useModelTrajectoryStore } from "@/store/modelTrajectoryStore.js";
import { buildTaskFeedbackDescription } from "@/lib/taskFeedbackDraft.js";
import { logger } from "@/logger.js";
import { resolveGitBranchTriggerLabel } from "@/git-branch-switcher/display.js";
import type {
  WorkspaceHeaderState,
  WorkspaceHeaderTitleSectionProps,
} from "@/WorkspaceHeaderSections/shared.js";
import { applyTaskQueryCacheMutation } from "@/store/taskQueryCacheStore.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import { useRemotePinnedTaskStore } from "@/store/remotePinnedTaskStore.js";
import { useRemoteTimelineTaskStore } from "@/store/remoteTimelineTaskStore.js";
import { TaskRenameDialog } from "@/TaskRenameDialog.js";
import {
  RemoteSyncDialogs,
  RemoteSyncMenuItems,
  shouldShowRemoteSyncActions,
} from "@/settings/RemoteSyncActions.js";
import { invalidateDeferredDraftSessionForSkillChange } from "@/lib/zcodeDraftSkillInvalidation.js";
import { refreshSharedSkillStoreForWorkspace } from "@/lib/skillStoreRefresh.js";
import { refreshWorkspacePluginCapabilitiesAfterRemoteSync } from "@/lib/remotePluginSyncRefresh.js";
import { useMcpStore } from "@/store/mcpStore.js";

export type { WorkspaceHeaderState, WorkspaceHeaderTitleSectionProps };
export {
  WorkspaceHeaderActionSection,
  type WorkspaceHeaderActionSectionProps,
} from "@/WorkspaceHeaderSections/WorkspaceHeaderActionSection.js";

function shouldShowRemoteSkillSyncAction(params: {
  remoteSessionId?: string | null;
  remoteTarget?: RemoteTarget | null;
  clientMode?: "desktop-continuous" | "web-remote-replayable";
  hasLocalSourceService?: boolean;
}): boolean {
  return shouldShowRemoteSyncActions(params);
}

export function WorkspaceHeaderTitleSection({
  variant,
  readOnlyReason,
  workspaceAbsPath,
  remoteSessionId,
  workspaceIdentity,
  remoteTarget,
  localWorkspacePath,
  projectName,
  activeTaskTitle,
  activeTaskChangeSummary: _activeTaskChangeSummary,
  activeTaskId,
  activeTraceId: _activeTraceId,
  activeSessionId,
  activeTaskProvider,
  resolvedActiveTaskMeta,
  gitSummary,
  gitDirtyFileCount: _gitDirtyFileCount,
  sessionLogPath: _sessionLogPath,
  nativeSessionLogProvider: _nativeSessionLogProvider,
  nativeSessionLogPath: _nativeSessionLogPath,
  nativeSessionLogExists: _nativeSessionLogExists,
  nativeSessionLogLoading: _nativeSessionLogLoading,
  reloadSessionPending,
  workspaceHeaderState,
  onRefreshGit: _onRefreshGit,
  isMacDesktop: _isMacDesktop,
  isMacFullscreen: _isMacFullscreen,
  isWindowsDesktop: _isWindowsDesktop,
  isDesktop,
  selectedEditor: _selectedEditor,
  simplifyForNarrowRemote = false,
  compact = false,
}: WorkspaceHeaderTitleSectionProps) {
  const { intl } = useZCodeIntl();
  const openFeedbackSubmit = useFeedbackStore((state) => state.openSubmit);
  const confirmDialog = useConfirmDialog();
  const {
    services,
    remoteSessionId: resolvedRemoteSessionId,
    targetReady,
  } = useWorkspaceServicesResolution(workspaceAbsPath, remoteSessionId, workspaceIdentity);
  const baseServices = useBaseWorkspaceServices();
  const removeTaskState = useZCodeSessionStore((state) => state.removeTaskState);
  const upsertOptimisticTaskListItem = useZCodeSessionStore(
    (state) => state.upsertOptimisticTaskListItem,
  );
  const removeOptimisticTaskListItem = useZCodeSessionStore(
    (state) => state.removeOptimisticTaskListItem,
  );
  const setTaskUnreadIndicator = useZCodeSessionStore((state) => state.setTaskUnreadIndicator);
  const [taskMenuOpen, setTaskMenuOpen] = useState(false);
  const [workspaceContextOpen, setWorkspaceContextOpen] = useState(false);
  const [renamingTaskId, setRenamingTaskId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [remoteSkillSyncOpen, setRemoteSkillSyncOpen] = useState(false);
  const [remoteMcpSyncOpen, setRemoteMcpSyncOpen] = useState(false);
  const [remotePluginSyncOpen, setRemotePluginSyncOpen] = useState(false);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const headerWorkspaceTabs = useMemo(
    () => [
      {
        id: `header-${workspaceIdentity?.trim() || workspaceAbsPath}`,
        kind: "workspace" as const,
        workspacePath: workspaceAbsPath,
        label: projectName,
        remoteSessionId,
        workspaceIdentity,
      },
    ],
    [projectName, remoteSessionId, workspaceAbsPath, workspaceIdentity],
  );
  // 标题元数据会复用旧引用，不一定有最新活动字段；菜单复用该工作区的实时索引。
  const archiveScopes = useMemo(
    () =>
      buildSessionsIndexScopes({
        workspacePath: workspaceAbsPath,
        workspaceIdentity,
        resolvedRemoteSessionId,
        targetReady: taskMenuOpen && targetReady,
        agentService: services.zcodeAgentService,
      }),
    [
      workspaceAbsPath,
      workspaceIdentity,
      resolvedRemoteSessionId,
      taskMenuOpen,
      targetReady,
      services.zcodeAgentService,
    ],
  );
  const { items: archiveRows } = useWorkspaceSessionsIndexItems(archiveScopes);
  const headerPinnedTaskList = useGlobalTaskList({
    kind: "pinned",
    // Header 常驻渲染，以前为了菜单里的 pin/unpin 文案会在启动时额外拉一份
    // pinned task 列表。只有打开更多菜单时才需要这个成员状态，延迟查询可以减少首屏
    // listTaskList 数量，并通过 useGlobalTaskList 的共享订阅复用 workspace 事件源。
    workspaceTabs: taskMenuOpen && activeTaskId ? headerWorkspaceTabs : [],
    sortBy: "updated",
    searchQuery: "",
    expanded: true,
    collapsedLimit: 20,
  });
  const pinnedTasks = headerPinnedTaskList.items;
  const headerArchivedTaskList = useGlobalTaskList({
    kind: "archived",
    // 归档态的取值口径与上面 pinned 完全同构，同样只在菜单打开时才查。
    // expanded: true 让 limit 缺省，taskIndexRepo 的 normalizeLimit 对 undefined 返回 null，
    // SQL 不带 LIMIT，返回该 workspace 全部归档行——所以下面的 some() 是全量精确判定，
    // 不受分页影响。若这条查询将来改成分页加载，这里必须同步换成按 taskId 的成员关系查询。
    workspaceTabs: taskMenuOpen && activeTaskId ? headerWorkspaceTabs : [],
    sortBy: "updated",
    searchQuery: "",
    expanded: true,
    collapsedLimit: 20,
  });
  const archivedTasks = headerArchivedTaskList.items;
  const activeTaskMeta = resolvedActiveTaskMeta ?? null;
  const platform = useOptionalPlatform();
  const isPinned = Boolean(
    activeTaskId && pinnedTasks.some((task) => task.taskId === activeTaskId),
  );
  // 归档任务结构性不在 timeline 列表里（matchesTaskListMembershipKind 的
  // timeline = !pinned && !archived），Header 又不常驻订阅 archived 列表，
  // 所以归档态只能在这里按需查出来。没有它，菜单里的归档行会对已归档任务
  // 继续显示「归档任务」，点下去只是把 archived 重写成同一个值。
  const isArchived = Boolean(
    activeTaskId && archivedTasks.some((task) => task.taskId === activeTaskId),
  );
  const resolvedTaskActionTaskId = activeTaskMeta?.taskId ?? activeTaskId;
  // 标题栏下拉的「移动到分组」：只有菜单打开且有可操作 task 时才拉分组结构，
  // 与 pinned/archived 懒查询同口径。hook 只需要 taskId/workspacePath/workspaceIdentity
  // 三个字段；activeTaskMeta 是多源合并结果可能落空（如仅快照兜底标题的会话），
  // 此时用 activeTaskId 合成最小目标，否则整条子菜单会静默消失
  // （用户实测：同一会话侧栏有、Header 没有）。
  // pinned 与分组正交：置顶中的活动会话照常出现子菜单。
  const headerGroupMenuTask: FlatTaskGroupMenuTask | undefined =
    activeTaskMeta ??
    (activeTaskId
      ? {
          taskId: activeTaskId,
          workspacePath: workspaceAbsPath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
        }
      : undefined);
  const headerGroupMenu = useFlatTaskGroupMenu({
    task: headerGroupMenuTask,
    remoteSessionId,
    isArchived,
    enabled: taskMenuOpen && Boolean(headerGroupMenuTask && resolvedTaskActionTaskId),
  });
  // 新建任务在第一次写入数据库前没有稳定 taskId。
  // 之前 Header 更多菜单虽然点击后会被回调里的空 id guard 拦住，但 UI 仍显示为可点，
  // 用户会感知成“菜单无响应”；这里只禁用依赖已落库 task 的动作，保留 workspace 级入口。
  const disableTaskTargetActions = !resolvedTaskActionTaskId;
  const taskMenuMembershipLoading =
    taskMenuOpen &&
    Boolean(resolvedTaskActionTaskId) &&
    (headerPinnedTaskList.loading || headerArchivedTaskList.loading);
  const workspaceHeaderProvider = resolveWorkspaceHeaderProvider(
    activeTaskProvider,
    workspaceHeaderState.selectedProvider,
  );
  const menuTaskProvider = activeTaskProvider ?? workspaceHeaderProvider;
  const {
    taskSessionFile,
    taskNativeSessionLogFile,
    fileManagerLabel,
    handleCopyText,
    handleOpenTaskPathInFileManager,
    handleRegenerateTaskTitle,
  } = useTaskListItemContextActions({
    workspacePath: workspaceAbsPath,
    remoteSessionId,
    workspaceIdentity,
    taskId: activeTaskId ?? "",
    // 任务日志查询与 Header 当前展示态使用同一个 provider。
    provider: menuTaskProvider,
    intl,
  });
  // 「重新生成标题」进行中：Header 与侧栏行共用同一个 store 标志位，两处同时切占位符。
  const activeTaskTitleGenerating = useIsTaskTitleGenerating(
    workspaceAbsPath,
    workspaceIdentity,
    activeTaskId,
  );
  const remoteWorkspaceHostLabel = remoteTarget
    ? formatRemoteWorkspaceHeaderHostLabel(remoteTarget)
    : null;
  const workspaceDisplayLabel = formatRemoteWorkspaceDisplayLabel(projectName, remoteTarget);
  const showRemoteWorkspaceHostLabel = Boolean(
    remoteWorkspaceHostLabel && workspaceDisplayLabel === projectName,
  );
  const workspaceContextLabel = showRemoteWorkspaceHostLabel
    ? `${workspaceDisplayLabel} @ ${remoteWorkspaceHostLabel}`
    : workspaceDisplayLabel;
  const workspaceBranchLabel = gitSummary.isRepository
    ? resolveGitBranchTriggerLabel({
        headRefType: gitSummary.headRefType,
        currentBranchName: gitSummary.branchName,
        detachedLabel: intl.formatMessage({ id: "git.head.detached" }),
        fallbackLabel: intl.formatMessage({ id: "git.branchSwitcher.label" }),
      })
    : null;
  const isRemoteWorkspace = Boolean(
    remoteWorkspaceHostLabel || workspaceIdentity?.trim() || remoteSessionId,
  );
  const showRemoteSkillSyncAction = shouldShowRemoteSkillSyncAction({
    remoteSessionId,
    remoteTarget,
    clientMode: "desktop-continuous" as const,
    hasLocalSourceService: Boolean(
      baseServices.skillSyncService &&
      baseServices.mcpSyncService &&
      baseServices.pluginSyncService,
    ),
  });
  const workspaceActionLoading = reloadSessionPending;
  const workspaceActionLoadingTitle = intl.formatMessage({
    id: "appHeader.workspaceSessionActionLoading",
  });
  // 新任务草稿还没有稳定 task 作用域，header 再展示 workspace/分支会和空态主文案重复抢焦点。
  // 草稿态继续隐藏上下文入口；已有 task 将工作区与分支收进名称前的图标提示。
  const isDraftNewTask = variant ? variant === "draft" : activeTaskId === null;

  const handleOpenTaskFeedback = async () => {
    const taskTitle =
      activeTaskTitle ||
      intl.formatMessage({
        id: activeTaskMeta?.forkedFromTaskId ? "taskList.forkedUntitled" : "taskList.untitled",
      });
    // Header 更多菜单缺少当前任务的反馈入口，用户只能复制日志再手动新建反馈。
    // 这里打开反馈表单时预填任务标题、路径和日志线索，截图和诊断日志由用户主动选择。
    openFeedbackSubmit({
      title: intl
        .formatMessage(
          { id: "feedback.submit.template.section.taskFeedbackTitle" },
          { title: taskTitle },
        )
        .slice(0, 80),
      type: "bug",
      module: "Agent任务执行失败",
      severity: "P2-中",
      includeLogs: false,
      description: buildTaskFeedbackDescription({
        taskTitle,
        taskId: resolvedTaskActionTaskId ?? undefined,
        workspacePath: workspaceAbsPath,
        taskSessionPath: taskSessionFile.path,
        taskLogPath: taskNativeSessionLogFile.path,
        formatMessage: (id: string, values?: Record<string, string>) =>
          intl.formatMessage({ id }, values),
      }),
      screenshots: [],
    });
    toast(intl.formatMessage({ id: "taskList.feedbackOpened" }));
  };

  const handleStartRenameTask = () => {
    if (!resolvedTaskActionTaskId) {
      return;
    }
    setRenamingTaskId(resolvedTaskActionTaskId);
    setRenameDraft(activeTaskMeta?.title ?? activeTaskTitle ?? "");
  };

  const handleCancelRenameTask = () => {
    setRenamingTaskId(null);
    setRenameDraft("");
  };

  const buildHeaderTaskSnapshot = (
    fallbackTask: ZCodeTaskMeta,
    overrides?: Partial<ZCodeTaskMeta>,
  ): ZCodeTaskMeta => {
    if (activeTaskMeta) {
      return {
        ...activeTaskMeta,
        ...overrides,
      };
    }

    return {
      ...fallbackTask,
      title: activeTaskTitle ?? fallbackTask.title,
      ...overrides,
    };
  };

  const handleSubmitRenameTask = async () => {
    if (!renamingTaskId) {
      return;
    }

    const normalizedTitle = renameDraft.trim();
    const currentTitle = activeTaskMeta?.title ?? activeTaskTitle ?? "";
    if (normalizedTitle === currentTitle.trim()) {
      handleCancelRenameTask();
      return;
    }

    try {
      const renamedTask = await services.zcodeTaskService.renameTask({
        taskId: renamingTaskId,
        workspacePath: workspaceAbsPath,
        title: normalizedTitle,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
      });
      upsertOptimisticTaskListItem(workspaceAbsPath, renamedTask, workspaceIdentity);
      if (workspaceIdentity) {
        if (isPinned) {
          useRemotePinnedTaskStore.getState().upsertTask(renamedTask);
        } else {
          useRemoteTimelineTaskStore.getState().upsertTask(renamedTask);
        }
      }
      applyTaskQueryCacheMutation({
        previousTask: buildHeaderTaskSnapshot(renamedTask, {
          title: currentTitle,
        }),
        nextTask: renamedTask,
        previousState: { pinned: isPinned, archived: isArchived },
        nextState: { pinned: isPinned, archived: isArchived },
      });
      handleCancelRenameTask();
    } catch {
      toast(intl.formatMessage({ id: "taskList.renameFailed" }));
    }
  };

  const handleArchiveTask = async () => {
    if (!resolvedTaskActionTaskId) {
      return;
    }

    // Header 更多菜单之前点击“归档任务”会直接执行，
    // 和 Sidebar 的二次确认心智不一致，用户容易在查看菜单时误触归档。
    // 这里沿用通用确认兜底不活跃会话；活跃会话改走归档闸门（archive-running-session-gate.md），
    // 给「停止并归档 / 归档并保留运行」的知情选项。
    const taskTitle =
      activeTaskMeta?.title?.trim() ||
      activeTaskTitle?.trim() ||
      intl.formatMessage({ id: "taskList.untitled" });
    const performArchive = async () => {
      handleCancelRenameTask();
      const meta = await services.zcodeTaskService.archiveTask({
        taskId: resolvedTaskActionTaskId,
        workspacePath: workspaceAbsPath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
      });
      // Header 更多菜单不能只依赖 zcodeTaskMetaMerge：归档后只有旧列表状态被更新。
      // 这里改成和 Sidebar 一样同步清理运行态与 sqlite cache，避免 Header 操作后列表不刷新。
      removeTaskState(workspaceAbsPath, resolvedTaskActionTaskId, workspaceIdentity);
      if (workspaceIdentity) {
        useRemotePinnedTaskStore
          .getState()
          .removeTask(workspaceAbsPath, resolvedTaskActionTaskId, workspaceIdentity);
        useRemoteTimelineTaskStore
          .getState()
          .removeTask(workspaceAbsPath, resolvedTaskActionTaskId, workspaceIdentity);
      }
      applyTaskQueryCacheMutation({
        previousTask: buildHeaderTaskSnapshot(meta),
        nextTask: meta,
        previousState: { pinned: isPinned, archived: false },
        nextState: { pinned: false, archived: true },
      });
    };

    const gateTask =
      archiveRows.find((row) => row.taskId === resolvedTaskActionTaskId) ??
      (activeTaskMeta?.taskId === resolvedTaskActionTaskId ? activeTaskMeta : null);
    if (!gateTask || resolveArchiveGatePlan(gateTask).kind === "archive-direct") {
      const confirmed = await confirmDialog({
        title: intl.formatMessage({ id: "confirmDialog.taskArchiveTitle" }),
        description: intl.formatMessage(
          { id: "confirmDialog.taskArchiveDescription" },
          { taskTitle },
        ),
        confirmLabel: intl.formatMessage({ id: "taskList.archive" }),
      });
      if (!confirmed) {
        return;
      }
      await performArchive();
      return;
    }

    await archiveTaskWithRunningGate({
      task: gateTask,
      taskTitle,
      formatMessage: intl.formatMessage,
      requestChoice: useConfirmDialogStore.getState().requestChoice,
      onStopFailed: toast,
      platform,
      archiveTask: performArchive,
      services,
      remoteSessionId: resolvedRemoteSessionId,
    });
  };

  const handleUnarchiveTask = () => {
    if (!resolvedTaskActionTaskId) {
      return;
    }

    // 取消归档是撤销动作，不走 ConfirmDialog——和 Sidebar 归档区的 Undo2 按钮一致。
    // 也不调 removeTaskState：那个 action 会把 activeTaskId 置空，连用户正在看的
    // 对话一起关掉；任务回到时间线区后对话应当原地留着。
    void services.zcodeTaskService
      .unarchiveTask({
        taskId: resolvedTaskActionTaskId,
        workspacePath: workspaceAbsPath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
      })
      .then((meta) => {
        applyTaskQueryCacheMutation({
          // 归档任务不在 query cache 里，activeTaskMeta 往往是 null；
          // buildHeaderTaskSnapshot 内部已经处理过这个分支，直接用它即可。
          previousTask: buildHeaderTaskSnapshot(meta),
          nextTask: meta,
          previousState: { pinned: isPinned, archived: true },
          nextState: { pinned: isPinned, archived: false },
        });
      })
      .catch((error) => {
        logger.error("[WorkspaceHeaderSections] 取消归档 task 失败:", error);
      });
  };

  return (
    <div
      className={cn(
        // 标题区默认必须按内容占宽，不能 flex-1 铺满整条 header。
        // 父级 header 是 drag 区域；如果 no-drag 的标题区铺满剩余空间，mac/Windows 标题栏空白处会无法拖动窗口。
        // 窄视口下容器 flex-1 吸收富余宽度；桌面窄窗口同时把 no-drag 从容器下移到
        // 内部的按钮与标题文本（下方各元素），容器空白继续跟随父级当拖拽区。
        // 网页版 app-region 无效，子元素上的 no-drag 恒写不做条件分支。
        "flex min-w-0 items-center gap-2 overflow-hidden",
        simplifyForNarrowRemote && "max-md:gap-1",
        resolveWorkspaceHeaderTitleSectionClassName({
          isNarrowViewport: simplifyForNarrowRemote,
          isDesktop: Boolean(isDesktop),
        }),
        resolveWorkspaceHeaderTitleSectionAppRegionClassName({
          isNarrowViewport: simplifyForNarrowRemote,
          isDesktop: Boolean(isDesktop),
        }),
      )}
    >
      <TaskRenameDialog
        open={!isDraftNewTask && renamingTaskId !== null}
        value={renameDraft}
        inputRef={renameInputRef}
        intl={intl}
        onOpenChange={(open) => {
          if (!open) {
            handleCancelRenameTask();
          }
        }}
        onChange={setRenameDraft}
        onCancel={handleCancelRenameTask}
        onConfirm={() => {
          void handleSubmitRenameTask();
        }}
      />
      {/* 窄屏下隐藏工作区上下文图标：左侧 104px 空槽加右侧动作区已把标题挤成几个字，
          文件夹/云图标纯属占位，上下文入口仍可经「…」菜单到达。桌面与宽屏不受影响。 */}
      {!isDraftNewTask && !simplifyForNarrowRemote ? (
        <ControlHintTooltip
          open={workspaceContextOpen}
          onOpenChange={setWorkspaceContextOpen}
          side="bottom"
          align="start"
          className="w-72 items-start border-popover-border bg-popover p-3 text-popover-foreground shadow-md [&>span:first-child]:min-w-0 [&>span:first-child]:flex-1 [&>span:first-child]:text-ui-base [&>span:first-child]:text-popover-foreground"
          title={
            <span
              data-workspace-header-context-info=""
              className="flex w-full min-w-0 flex-col gap-3 text-left"
            >
              <span className="flex min-w-0 items-start gap-2">
                {isRemoteWorkspace ? (
                  <Cloud className="size-4 shrink-0" />
                ) : (
                  <Folder className="size-4 shrink-0" />
                )}
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                    {workspaceContextLabel}
                  </span>
                  {workspaceContextOpen ? (
                    <WorkspaceContextPath
                      workspacePath={workspaceAbsPath}
                      workspaceIdentity={workspaceIdentity}
                      remoteSessionId={remoteSessionId}
                    />
                  ) : null}
                </span>
              </span>
              {workspaceContextOpen ? (
                <WorkspaceLastActivity
                  task={activeTaskMeta?.taskId === activeTaskId ? activeTaskMeta : null}
                />
              ) : null}
              {workspaceBranchLabel ? (
                <span className="flex min-w-0 items-center gap-2 border-t border-border/50 pt-3 font-normal">
                  <GitBranch className="size-4 shrink-0" />
                  <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                    {workspaceBranchLabel}
                  </span>
                </span>
              ) : null}
            </span>
          }
        >
          <Button
            type="button"
            variant="ghost"
            size={compact ? "icon-sm" : "icon-md"}
            className="[app-region:no-drag]"
            data-testid={TID_WORKSPACE_PATH}
            aria-label={[workspaceContextLabel, workspaceBranchLabel].filter(Boolean).join(" · ")}
            onClick={() => setWorkspaceContextOpen(true)}
          >
            {isRemoteWorkspace ? (
              <Cloud className="size-4 text-foreground-subtle" />
            ) : (
              <Folder className="size-4 text-foreground-subtle" />
            )}
          </Button>
        </ControlHintTooltip>
      ) : null}
      <h1
        data-testid={TID_WORKSPACE_TITLE}
        className={cn(
          // 宽度分配全部交给 resolveWorkspaceHeaderTitleClassName 按形态决定：
          // 窄视口网页版改为 flex-1 吸收富余宽度；桌面窄窗口与宽视口按内容占宽、
          // 靠这条收缩链路撑满容器内可用空间（容器 flex-1 且空白保持可拖，标题 grow 会
          // 把短标题之外的富余全盖成 no-drag）。不再设任何 vw / rem 宽度上限：
          // 宽视口下被侧栏与 Side Pane 挤窄的会话列同样会命中容器查询，上限会把标题
          // 压成几个字；防溢出只靠这条链路，标题顶到按钮组才出省略号。
          // 防溢出靠的是 min-w-0 + truncate + 祖先 overflow-hidden 这条链路，flex
          // 自己会收缩。min-w-12 保留：标题的可见下限，也是桌面拖拽区的兜底。
          // no-drag 钉在标题文本盒上：桌面窄窗口下标题区容器整体已转回可拖。
          "flex min-w-12 shrink items-center gap-2 truncate font-semibold text-foreground [app-region:no-drag]",
          resolveWorkspaceHeaderTitleClassName({
            isNarrowViewport: simplifyForNarrowRemote,
            isDesktop: Boolean(isDesktop),
          }),
          compact ? "text-[0.92rem]" : "text-ui-base",
        )}
        title={activeTaskTitle}
      >
        {activeTaskTitleGenerating ? (
          // 占位符必须走在 activeTaskTitle 的兜底之前才有效——那条链会把空标题
          // 填成「新建任务」，一旦先兜底，占位符就永远轮不到显示。
          <TitleGeneratingText className="min-w-0 truncate" />
        ) : (
          <span className="min-w-0 truncate">{activeTaskTitle}</span>
        )}
        {/* {activeTaskChangeSummary ? (
          <>
            {activeTaskChangeSummary.added > 0 ? (
              <span className="text-diff-added">
                +{activeTaskChangeSummary.added}
              </span>
            ) : null}
            {activeTaskChangeSummary.removed > 0 ? (
              <span className="text-diff-removed">
                -{activeTaskChangeSummary.removed}
              </span>
            ) : null}
          </>
        ) : null} */}
      </h1>
      {/* 更多按钮组整体 no-drag：桌面窄窗口下标题区容器的空白转成了拖拽区，
          组内按钮必须各自排除，否则点「…」会变成拖窗口。 */}
      <div className="flex min-w-0 shrink-0 items-center gap-1 [app-region:no-drag]">
        {!isDraftNewTask ? (
          <DropdownMenu open={taskMenuOpen} onOpenChange={setTaskMenuOpen}>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size={compact ? "icon-sm" : "icon-md"}
                data-testid={TID_WORKSPACE_MORE_BUTTON}
                aria-label={intl.formatMessage({ id: "common.more" })}
              >
                <Ellipsis className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-48">
              {showRemoteSkillSyncAction && remoteTarget ? (
                <>
                  <RemoteSyncMenuItems
                    canSyncSkills
                    canSyncMcp
                    canSyncPlugins
                    onOpenSkillSync={() => setRemoteSkillSyncOpen(true)}
                    onOpenMcpSync={() => setRemoteMcpSyncOpen(true)}
                    onOpenPluginSync={() => setRemotePluginSyncOpen(true)}
                  />
                  <DropdownMenuSeparator />
                </>
              ) : null}
              <TaskActionMenuContent
                intl={intl}
                isPinned={isPinned}
                isArchived={isArchived}
                fileManagerLabel={fileManagerLabel}
                taskSessionFile={taskSessionFile}
                activeSessionId={activeSessionId}
                taskNativeSessionLogFile={taskNativeSessionLogFile}
                disableTaskTargetActions={disableTaskTargetActions || taskMenuMembershipLoading}
                disableTaskActions={Boolean(readOnlyReason)}
                disabledReason={readOnlyReason}
                disablePinTaskAction={taskMenuMembershipLoading}
                hideMobileUnsupportedActions={simplifyForNarrowRemote}
                groupMenu={headerGroupMenu ?? undefined}
                Item={DropdownMenuItem}
                Separator={DropdownMenuSeparator}
                Sub={DropdownMenuSub}
                SubTrigger={DropdownMenuSubTrigger}
                SubContent={DropdownMenuSubContent}
                onTogglePinTask={() => {
                  if (!resolvedTaskActionTaskId) {
                    return;
                  }
                  const optimisticTask = activeTaskMeta ?? null;
                  if (optimisticTask) {
                    // Header 里切换 pin 以前只等 RPC 成功后更新列表缓存，
                    // pinned 区会在请求期间被旧查询结果覆盖。先乐观切换，失败再回滚。
                    if (workspaceIdentity && !isPinned) {
                      useRemotePinnedTaskStore.getState().upsertTask(optimisticTask);
                      useRemoteTimelineTaskStore
                        .getState()
                        .removeTask(workspaceAbsPath, resolvedTaskActionTaskId, workspaceIdentity);
                    }
                    if (workspaceIdentity && isPinned) {
                      useRemotePinnedTaskStore
                        .getState()
                        .removeTask(workspaceAbsPath, resolvedTaskActionTaskId, workspaceIdentity);
                      useRemoteTimelineTaskStore.getState().upsertTask(optimisticTask);
                    }
                    applyTaskQueryCacheMutation({
                      previousTask: optimisticTask,
                      nextTask: optimisticTask,
                      previousState: { pinned: isPinned, archived: isArchived },
                      nextState: { pinned: !isPinned, archived: isArchived },
                    });
                  }
                  void services.zcodeTaskService
                    .setTaskPinned({
                      taskId: resolvedTaskActionTaskId,
                      workspacePath: workspaceAbsPath,
                      pinned: !isPinned,
                      ...(workspaceIdentity ? { workspaceIdentity } : {}),
                    })
                    .then((meta) => {
                      removeOptimisticTaskListItem(
                        workspaceAbsPath,
                        resolvedTaskActionTaskId,
                        workspaceIdentity,
                      );
                      if (workspaceIdentity && !isPinned) {
                        useRemotePinnedTaskStore.getState().upsertTask(meta);
                        useRemoteTimelineTaskStore
                          .getState()
                          .removeTask(
                            workspaceAbsPath,
                            resolvedTaskActionTaskId,
                            workspaceIdentity,
                          );
                      }
                      if (workspaceIdentity && isPinned) {
                        useRemotePinnedTaskStore
                          .getState()
                          .removeTask(
                            workspaceAbsPath,
                            resolvedTaskActionTaskId,
                            workspaceIdentity,
                          );
                        useRemoteTimelineTaskStore.getState().upsertTask(meta);
                      }
                      applyTaskQueryCacheMutation({
                        previousTask: buildHeaderTaskSnapshot(meta),
                        nextTask: meta,
                        previousState: { pinned: !isPinned, archived: isArchived },
                        nextState: { pinned: !isPinned, archived: isArchived },
                      });
                    })
                    .catch(() => {
                      if (optimisticTask) {
                        if (workspaceIdentity && !isPinned) {
                          useRemotePinnedTaskStore
                            .getState()
                            .removeTask(
                              workspaceAbsPath,
                              resolvedTaskActionTaskId,
                              workspaceIdentity,
                            );
                          useRemoteTimelineTaskStore.getState().upsertTask(optimisticTask);
                        }
                        if (workspaceIdentity && isPinned) {
                          useRemotePinnedTaskStore.getState().upsertTask(optimisticTask);
                          useRemoteTimelineTaskStore
                            .getState()
                            .removeTask(
                              workspaceAbsPath,
                              resolvedTaskActionTaskId,
                              workspaceIdentity,
                            );
                        }
                        applyTaskQueryCacheMutation({
                          previousTask: optimisticTask,
                          nextTask: optimisticTask,
                          previousState: { pinned: !isPinned, archived: isArchived },
                          nextState: { pinned: isPinned, archived: isArchived },
                        });
                      }
                      toast(intl.formatMessage({ id: "taskList.pinFailed" }));
                    });
                }}
                onStartRenameTask={handleStartRenameTask}
                onRegenerateTaskTitle={
                  activeTaskId ? () => void handleRegenerateTaskTitle() : undefined
                }
                onArchiveTask={() => {
                  void handleArchiveTask();
                }}
                onUnarchiveTask={() => {
                  handleUnarchiveTask();
                }}
                onMarkTaskAsUnread={() => {
                  if (!resolvedTaskActionTaskId) {
                    return;
                  }
                  void services.zcodeTaskService
                    .setTaskUnread({
                      taskId: resolvedTaskActionTaskId,
                      workspacePath: workspaceAbsPath,
                      unread: true,
                      ...(workspaceIdentity ? { workspaceIdentity } : {}),
                    })
                    .then((meta) => {
                      setTaskUnreadIndicator(
                        workspaceAbsPath,
                        resolvedTaskActionTaskId,
                        true,
                        workspaceIdentity,
                      );
                      upsertOptimisticTaskListItem(workspaceAbsPath, meta, workspaceIdentity);
                      if (workspaceIdentity) {
                        if (isPinned) {
                          useRemotePinnedTaskStore.getState().upsertTask(meta);
                        } else {
                          useRemoteTimelineTaskStore.getState().upsertTask(meta);
                        }
                      }
                      applyTaskQueryCacheMutation({
                        previousTask: buildHeaderTaskSnapshot(meta),
                        nextTask: meta,
                        previousState: { pinned: isPinned, archived: isArchived },
                        nextState: { pinned: isPinned, archived: isArchived },
                      });
                    });
                }}
                onOpenTaskFeedback={() => {
                  void handleOpenTaskFeedback();
                }}
                onOpenTaskPathInFileManager={() => {
                  void handleOpenTaskPathInFileManager();
                }}
                onCopyWorkspacePath={() => {
                  void handleCopyText(
                    intl.formatMessage({ id: "appHeader.copyPath" }),
                    workspaceAbsPath,
                  );
                }}
                onCopyTaskPath={() => {
                  void handleCopyText(
                    intl.formatMessage({ id: "appHeader.copyTaskPath" }),
                    taskSessionFile.path,
                  );
                }}
                onCopyTaskLogPath={() => {
                  void handleCopyText(
                    intl.formatMessage({ id: "appHeader.copyLogPath" }),
                    taskNativeSessionLogFile.path,
                  );
                }}
                onCopySessionId={() => {
                  void handleCopyText(
                    intl.formatMessage({ id: "appHeader.copySessionId" }),
                    activeSessionId,
                  );
                }}
                onViewModelTrajectory={
                  resolvedTaskActionTaskId
                    ? () => {
                        useModelTrajectoryStore.getState().requestOpen({
                          taskId: resolvedTaskActionTaskId,
                          workspaceKey: workspaceIdentity?.trim() || workspaceAbsPath,
                          title: activeTaskMeta?.title ?? null,
                        });
                      }
                    : undefined
                }
              />
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        <RemoteSyncDialogs
          canSyncSkills={showRemoteSkillSyncAction}
          canSyncMcp={showRemoteSkillSyncAction}
          canSyncPlugins={showRemoteSkillSyncAction}
          skillOpen={remoteSkillSyncOpen}
          mcpOpen={remoteMcpSyncOpen}
          pluginOpen={remotePluginSyncOpen}
          onSkillOpenChange={setRemoteSkillSyncOpen}
          onMcpOpenChange={setRemoteMcpSyncOpen}
          onPluginOpenChange={setRemotePluginSyncOpen}
          localSkillSyncService={baseServices.skillSyncService}
          remoteSkillSyncService={services.skillSyncService}
          localMcpSyncService={baseServices.mcpSyncService}
          remoteMcpSyncService={services.mcpSyncService}
          localPluginSyncService={baseServices.pluginSyncService}
          remotePluginSyncService={services.pluginSyncService}
          localZCodeAgentService={baseServices.zcodeAgentService}
          remoteZCodeAgentService={services.zcodeAgentService}
          remoteTarget={remoteTarget}
          skillWorkspacePath={workspaceAbsPath}
          mcpWorkspacePath={workspaceAbsPath}
          pluginWorkspacePath={workspaceAbsPath}
          pluginLocalWorkspacePath={localWorkspacePath}
          mcpLocalWorkspacePath={localWorkspacePath}
          workspaceIdentity={workspaceIdentity}
          onSkillsSynced={async () => {
            await invalidateDeferredDraftSessionForSkillChange({
              zcodeSessionService: services.zcodeSessionService,
              workspacePath: workspaceAbsPath,
              workspaceIdentity,
              reason: "header-remote-skill-sync",
            });
            await refreshSharedSkillStoreForWorkspace({
              workspacePath: workspaceAbsPath,
              workspaceIdentity,
              skillsService: services.skillsService,
            });
          }}
          onMcpSynced={async () => {
            await useMcpStore
              .getState()
              .ensureLoadedForWorkspace(
                workspaceAbsPath,
                services.mcpSyncService,
                workspaceIdentity,
              );
          }}
          onPluginsSynced={async () => {
            await refreshWorkspacePluginCapabilitiesAfterRemoteSync({
              commandsService: services.commandsService,
              mcpSyncService: services.mcpSyncService,
              reason: "header-remote-plugin-sync",
              skillsService: services.skillsService,
              workspaceIdentity,
              workspacePath: workspaceAbsPath,
              zcodeAgentService: services.zcodeAgentService,
              zcodeSessionService: services.zcodeSessionService,
            });
          }}
        />
        {!isDraftNewTask && workspaceActionLoading ? (
          <ControlHintTooltip
            title={workspaceActionLoadingTitle}
            side="bottom"
            align="start"
            className="max-w-84 items-start px-2 py-1.5"
          >
            <span
              role="img"
              aria-label={workspaceActionLoadingTitle}
              className={cn(
                "inline-flex items-center justify-center rounded-full text-foreground-subtle",
                compact ? "size-6" : "size-7",
              )}
            >
              <LoaderIcon className={cn("animate-spin", compact ? "size-3.5" : "size-4")} />
            </span>
          </ControlHintTooltip>
        ) : null}
      </div>
    </div>
  );
}
