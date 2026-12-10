# Spec: 编辑撤销确认走通用确认框

## 目标

中间轮 / 末轮编辑提交前的「撤销并重发」确认不再使用定制弹窗，改走全局通用确认框（`ConfirmDialogHost` + `useConfirmDialogStore`）。有可恢复文件时不再渲染文件清单，只在描述里提示文件数量，并用通用框自带的 `checkbox` 副选项表达「是否同时恢复文件」。顺带继承通用框的键盘手势（`Enter` 确认 / `Esc` 关闭）与按钮上的 `esc` / `⏎` 提示。

## 现状与根因

定制弹窗 `EditTruncateConfirmDialog`（`packages/ui/src/v4/ConversationRowView.tsx`）直接套底层 Radix `Dialog`，无 `onKeyDown`、无 `autoFocus`、按钮无快捷键提示，所以 `Enter` 无反应。它之所以存在，是因为它多做了两件通用框表达不了的事：逐行渲染 `preview.safeFiles` 文件清单，以及底部三按钮（取消 / 不动文件 / 含文件恢复）。通用框只有标题 + 纯文本描述 + 取消 / 确认两按钮，但自带 `checkbox` 副选项（`ConfirmDialogRequest.checkbox`，已有推荐模型开关在用），足以把「是否恢复文件」从平级第三按钮降级为 Checkbox，于是定制弹窗的存在理由消失。

## 产品规则

三态分流只消费 runtime 已过滤的文件集合：`.zcodeignore` 匹配路径不进入 preview 清单，不计入恢复数量，不触发冲突弹窗；只有此类文件时按纯对话确认处理。具体边界见 [`conversation-file-rewind-ignore-boundary.md`](conversation-file-rewind-ignore-boundary.md)。`ignoredFiles` 仍表示 `bash_ignored`，其冲突语义不变。

1. 提交先做 `previewFileRewind` 三态分流（`resolveEditFileRewindDialogDecision` 不变）：`conversationOnly` → 纯对话确认；`withFiles` → 带 Checkbox 的确认；`conflict` → 原冲突弹窗 `ConversationFileRewindDialog`，三选语义不变。
2. 无文件：`requestConfirmation({ title: 撤销并重发, description: 中间轮 N 轮文案 / 末轮重生成文案, confirmLabel: 撤销并重发, confirmVariant: "destructive", testId: TID_V4_EDIT_UNDO_CONFIRM_DIALOG })`。`true` 才提交（`preserve`），`false` 则清掉暂存不提交。
3. 有可恢复文件（`safeFiles.length = N`）：`requestChoice({ ...同上, description: 对话后果 + 文件数量提示, checkbox: { label: 同时恢复 N 个文件 } })`。`confirm` 且勾选 → `workspaceMode: "rewind"`；`confirm` 未勾选 → `"preserve"`；`cancel` / `dismiss`（含单例占位被直接 resolve）一律清掉 `pendingSubmit / pendingFileRewind / fileRewindPreview`，不提交。
4. Checkbox 默认不勾选（通用框无默认勾选能力，不为此改通用组件）。即默认语义为「不动文件」，与之前主按钮默认「含文件恢复」相反——这是收敛的明确代价，opt-in 更保守。
5. `preview` 不可用（无 `entityId` / 接口缺失）或 `preview` 失败：降级为规则 2 的纯对话确认，不阻塞编辑。
6. 键盘手势继承通用框：`Enter` 确认（Checkbox 聚焦时保留焦点语义，不劫持）、`Esc` / 点遮罩关闭。`Undo & Send` 确认按钮 `autoFocus`，按钮带 `esc` / `⏎` 提示。
7. `Checkbox → workspaceMode` 映射由纯函数 `resolveUndoWorkspaceMode(restoreChecked: boolean): "rewind" | "preserve"` 承载（`conversationEditFileRewindDialog.ts`），便于单测。
8. **草稿在确认在途期间不丢**（2026-10-19 增补）：编辑提交是延迟提交——弹窗确认前编辑卡保持打开，编辑器内容一字不动。提交入口按「延迟/拒绝」语义返回（`ChatPromptEditor.onSubmit` 返回 `false`），Lexical 不自行 reset 编辑器；编辑器只在提交成功时清空，而成功路径会 `setEditing(false)` 卸载编辑卡。取消 / 点遮罩 / 按 Esc 关闭时只清确认相关的暂存（`pendingSubmit` / `pendingFileRewind` / `fileRewindPreview`），**不动编辑卡里的文本与附件**：用户改完的字要能留在框里再发。确认在途期间禁掉第二次提交（`pendingSubmit` 非空即禁用发送键与 Enter），避免同一份草稿走两条写入路径。
9. **等待反馈与尝试代际**（2026-12-10 增补）：点击 ↑ / Enter 后必须立即展示本次提交尝试的等待状态；预览尚未返回时发送键显示加载指示，不得只表现为 disabled。每次提交形成唯一 `attemptId`，同一尝试的预览、确认与提交状态以该代次为准；再次提交只能发生在当前尝试已经失效之后。显式取消、编辑关闭、切换编辑目标或组件卸载先使当前尝试失效，再清理该尝试的暂存。失效尝试的预览与确认结果只能结算，不得弹窗、提交、打开冲突框或清理新尝试；其 `catch` / `finally` 同样不得改变新尝试状态。当前尝试的预览仍在途时允许显式取消编辑卡；已进入通用确认时只允许关闭本次尝试拥有的确认句柄，不得通过全局结算关闭其他业务弹窗。取消策略只改变异步结果是否仍可生效，不中止已发出的 CLI 计算，也不改变按钮在进入 `handleSubmitEdit` 后既有的 submitting / Esc 语义。
10. **提交后阶段仍归 CLI 执行裁决**（2026-12-10 增补）：进入 `handleSubmitEdit` 后恢复既有 `submitting` 语义；命令结果仍可能 blocked / rejected，并由既有行内错误或冲突兜底呈现。attemptId 只保证 UI 发起与结果配对，不替代命令层版本、目标和文件状态复检。

## 状态所有权

- 确认框的打开 / 结算状态唯一 owner 是 `useConfirmDialogStore`（全局单例）。行组件不再持有 `undoConfirmOpen` 本地开关。
- `pendingSubmit`（待提交文本）、`pendingFileRewind` / `fileRewindPreview`（冲突路径用）仍归行组件所有；它们与预览加载态同属一次提交尝试，通用框关闭后由行组件按当前代次清理。通用确认 store 仍只拥有弹窗句柄与结算，不拥有会话或编辑业务状态；实现定向关闭时不得扩展为业务状态所有权。
- 编辑器内容（草稿正文）归编辑卡自身的 Lexical 实例所有；确认链路不得通过 reset 编辑器来「表达未提交」——「未提交」由 `pendingSubmit` 表达，「已提交」由编辑卡卸载表达。
- `ConversationProjectionStore` / 提交后 `blocked` 兜底链路不动。

## 事件顺序

```text
编辑卡 ↑ / Enter 提交（编辑器内容保持不变）
  → 分配 attemptId，置 pendingSubmit 与发送键等待反馈
  → previewFileRewind? 无 → 通用纯对话确认 → confirm? handleSubmitEdit(text, preserve) : 清理当前尝试（草稿仍在）
  → previewFileRewind? 有 → await preview（取消/关闭先失效尝试；迟到结果不再弹窗）
      → conversationOnly → 通用纯对话确认（同上）
      → withFiles → 通用 Checkbox 确认 → confirm? handleSubmitEdit(text, checked?rewind:preserve) : 清理当前尝试（草稿仍在）
      → conflict → 原冲突弹窗（pendingFileRewind/conflictPreview 置位，setConflictOpen(true)）
      → 当前尝试的 preview 失败 → 通用纯对话确认（同上）
提交后 blocked（preview 已变化）→ 原冲突兜底路径不变
```

## 失败语义

- 通用框单例被占用（已有 pending 请求）：`requestChoice` 直接 resolve `dismiss`，按规则 3 的 dismiss 处理——仅清理当前尝试的暂存、不提交，不抛错；不得把新尝试的回滚式清理扩大到旧尝试已经拥有的确认框，后来的请求不能借 dismiss 误关既有弹窗。
- 组件在等待预览或确认期间被卸载 / 编辑卡显式取消、被动关闭或目标切换：先使当前 attempt 失效。迟到的预览、确认、冲突与异常结果均不得弹窗、自动提交或清理新尝试；编辑卡已经关闭时不得为了结算旧尝试重新打开其局部冲突弹窗。当前尝试拥有的通用确认若仍显示，只按其请求句柄定向关闭并结算为 dismiss；不得调用全局 settle 误关其他业务弹窗。
- 预览请求仍在途不属于上述确认结果：本地尝试失效只丢弃其返回结果，不宣称 CLI 计算已经取消；服务端既有 CAS 与提交复检仍是最终裁决。

## 负面边界

- `ConversationFileRewindDialog` 冲突三选（unsafe / ignored、`external_modified` 覆盖）不碰。
- 不为本项给通用确认框加默认勾选、第三按钮或自定义内容插槽；store 仅允许新增按请求句柄定向关闭既有弹窗的最小能力，不改变其单例、焦点与结算语义。
- `preview` 获取链路、`resolveEditFileRewindDialogDecision`、提交后 `blocked` 兜底不动；`PermissionDialog` / `ElicitationDialog` 等其他弹窗不动。
- 不再展示逐文件清单（路径 + 操作数）；文件数量只进描述与 Checkbox 文案。

## 迁移边界

- 删除 `EditTruncateConfirmDialog` 组件及其 `undoConfirmOpen` 状态；删除文案 `filesTitle / confirmWithFiles / confirmKeepFiles`（中英）；删除 `TID_V4_EDIT_UNDO_CONFIRM` / `TID_V4_EDIT_UNDO_CONFIRM_KEEP_FILES`，`TID_V4_EDIT_UNDO_CONFIRM_DIALOG` 改为通用请求的 `testId` 继续使用。
- 新增文案 `chat.edit.undoConfirm.descriptionWithFiles`（文件数量后缀）与 `chat.edit.undoConfirm.restoreFiles`（Checkbox 标签），中英各一条。
- `conversationEditFileRewindDialog.test.ts` 不变（决策函数没动）；新增 `resolveUndoWorkspaceMode` 单测。

## 验收标准

1. 中间轮无文件：通用确认框标题「撤销并重发」，描述含 N 轮、无 Checkbox；`Enter` 提交重发，`Esc` / 取消 / 点遮罩关闭且不提交；取消按钮有 `esc`、确认按钮有 `⏎` 且自动聚焦。
2. 有可恢复文件：描述提示文件数量、不列清单，有「同时恢复 N 个文件」Checkbox 默认不勾选；直接确认 → 对话重发且文件不动；勾选后确认 → 含文件恢复。
3. 冲突文件：行为不变，仍弹原冲突弹窗。
4. `preview` 失败：降级为纯对话确认，不阻塞编辑。
5. **草稿保留**：编辑卡内改完文字 → 提交 → 弹窗点遮罩 / `Esc` / 取消关闭 → 编辑卡仍打开，文字与附件原样保留，发送键可再次点击；确认提交后编辑卡关闭、消息按新内容重发。
6. **等待与代际**：预览被挂起时发送键的首个渲染帧显示加载指示且不可再次提交；显式取消、关闭、切换目标或卸载后，迟到预览/确认不弹窗、不提交、不清理新尝试，同 tick 的 Enter＋点击只形成一次尝试；通用确认的定向关闭不能影响共享同一 store 的其他业务弹窗。
7. `pnpm typecheck`、`pnpm lint` 通过；`packages/ui` 相关单测与独立 Chromium fixture 通过。
