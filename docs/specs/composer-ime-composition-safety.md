# Spec: Composer 组合输入期间的程序化写入与可编辑态让渡

## 目标

语音输入法（手机听写、桌面语音输入法）在 contenteditable 里通常不是「一个词一次提交」，而是**把整段口述作为一个长组合串持续上屏**，中途不断修正，最后才 `compositionend`。这段时间里编辑器 DOM 里的文字属于浏览器的组合态，Lexical 的 state 只是跟随。

Web 端 composer 有两类动作会在组合进行中**打断浏览器组合**，导致整段已识别文字被丢弃，只剩打断之后重新开始组合的那一小段：

1. **程序化写入编辑器。** 草稿恢复（`restorePersistedComposerDraftIntoInput`）、外部文本预填（`applyExternalTextInsertRequestToComposer`）、队列撤回（`applyComposerRestoreRequestToComposer`）、发送收尾 `clear()`、mention/命令预填，最终都落到 `setText` / `setEditorStateJson` / `setTextWithMentions` / `setMention` / `clear`。这些实现都是 `root.clear()` 后整树重建（或 `editor.setEditorState`）再 `selectEnd()`，正在组合的文本节点被直接删除。
2. **可编辑态翻转。** `EditablePlugin` 每次 `disabled` 变化都同步 `editor.setEditable(!disabled)`，把 `contentEditable` 从 `true` 改成 `false`。`disabled` 由远端快照驱动（`connecting` / `errored` / `draftRuntimeRebuilding` / `queueEditActiveForCurrentComposer` / `quotaBanner.state.blocksSubmit`），会在用户口述期间自行翻转；`draftRuntimeRebuilding` 更是 agent runtime 被回收（CUA helper 就绪、liveness 恢复）时**无人操作也会发生**。

本 spec 规定：composer 的组合态是程序化写入的**排他区**。组合期间不写树、不切可编辑态、不做会切分文本节点的装饰重算；这些动作排队到 `compositionend` 之后执行，且同一目标只应用最后一次请求。

## 产品规则

### 一、组合期间不写树

- 判定口径：**组合态** = 编辑器 root 上 `compositionstart` 之后、`compositionend` 之前，或 `editor.isComposing()` 为真。两者取「或」，不单独依赖任一方：`editor.isComposing()` 在部分浏览器/时序下不可靠，组合事件是明确信号；反过来 `editor.isComposing()` 覆盖嵌套/程序化组合。
- 受约束的写入（全部经 `LexicalChatInput` 的 `editorApiRef` 对外暴露）：`clear`、`setText`、`setTextWithPluginMentions`、`setTextWithMentions`、`setEditorStateJson`、`setMention`、`setSkillMention`、`setSlashCommandMention`、`insertMention`、`prependMentionIfMissing`、`appendText`、`appendFileMention`。
- 排队语义：每个写入按**目标键**登记（文本类共用一个键，`clear` 单独一个键）。组合期间同一键只有最后一次请求有效——草稿恢复连发两次不会被回放两次，也不会先恢复旧值再恢复新值。
- 执行时机：`compositionend` 处理（Lexical 自身组合收尾之后、同一事件内）按登记顺序执行。执行时不再二次判断组合态，否则排队项会被永久丢弃。
- **读不受影响**：`getMarkdown` / `getEditorState` / `getText` 与 `snapshotDraftOfEditor` 照常返回当前值。组合期间 DOM 是事实源，`onChange` 已经把组合文本同步进草稿；读取不做推迟，避免发送门禁、字数显示与草稿落盘拿到过期文本。

### 二、组合期间不切可编辑态

- `EditablePlugin` 收到新的 `editable` 值时先判断组合态：不在组合 → 立即 `setEditable`；在组合 → 只记录目标值，`compositionend` 后应用。
- 多次翻转只保留最后一次（`disabled` 抖动不该在组合结束后留下错误状态）。
- 组件卸载不补应用：卸载后编辑器实例不再被渲染，避免对已卸载 root 写属性。

### 三、组合期间不做会切分节点的装饰重算

- `GoalScopeDecorationPlugin` 的 `normalizeGoalScopeDecoration` 会在 token 处 `splitText`。组合期间跳过，`compositionend` 之后由下一次 TextNode transform 补算（与 `TopLevelCommandPlacementPlugin` 既有的组合态门控同一口径：组合期不动树，结束后补）。
- 装饰是纯视觉，跳过期间只是少一次高亮刷新，不改变 canonical 序列化与发送内容。

### 四、跨组合的排队写入一律作废

- 排队写入针对的是「排队那一刻的编辑器内容」。组合结束后用户又开始新组合（连续口述、下一句听写）时，上一组合期间排下的写入已经失去目标——回放会毁掉新组合的文字。实测复现（KeepBrowser 手机语音）：发送 ACK 在组合存活时到达 → `clear()` 排队 → 用户开始下一段口述 → 旧 `clear` 在新组合 `compositionend` 后回放 → 新口述整段被清。
- 规则：`compositionstart` 时清空 `pendingWrites`（同键覆盖语义只作用于同一组合内）。`pendingEditable` 不清：可编辑态目标值与内容无关，丢弃会让 `disabled` 状态卡住；它的回放窗口不因新组合作废。
- 作废是安全方向的失败：被作废的写入表现为「没生效」（如发送后的清空被跳过、mention 没插上），而不是「毁掉用户正在输入的内容」。发送收尾的清空由第五节的代际守卫兜底，不依赖跨组合回放。

### 五、发送收尾判定：组合内的变化不算用户编辑

- 发送发起（submit）到 ACK 之间，编辑器里仍可能发生内容变化，它们分两类：
  1. **输入法组合态内的变化**：语音听写收尾提交（如提交时补标点）、组合文本被 IME 替换重上屏。这是已发送正文的收尾产物，不是新草稿。
  2. **组合态外的用户编辑**：等待期间用户手敲新内容。当前正文是更新的事实，不能被这次发送的收尾清掉。
- `contentRevisionRef` 单一计数无法区分两类（都走 onChange），也区分不了「提交时仍在进行的那一段口述」与「等待期新开始的下一段口述」。因此登记**组合代际**（`compositionEpoch`，每次 `compositionstart` 递增）并在提交发起时随 `cleanupRevision` 一起冻结。收尾守卫按三路判定，满足任一路且期间**没有开始新组合**（代际未变）才视为「正文未被用户改动」，允许清空：
  1. `contentRevisionRef.current === cleanupRevision` 且代际未变：等待期无任何变化（快路径）。
  2. 同一组合仍存活（提交发起时组合已存活、代际未变且此刻仍在组合中）：此刻编辑器内容归输入法所有，`clear()` 经门控排队，本次 compositionend 后回放清空。
  3. 变化全部落在组合内且代际未变：组合结束（compositionend 微任务收尾后）快照一次 `contentRevisionRef`；收尾时当前 revision 等于该快照，说明提交时存活的那个组合结束后没有新编辑。
- 代际变化一律按用户新草稿保护：等待期开始下一段口述时，ACK 即使在新组合存活期间到达（或新组合已结束且 revision 恰等于收尾快照），也不得排队清空——否则新口述会在自己的 `compositionend` 上被回放清空，复现问题 2「语音输入完文字消失」。
- 组合态快照由 ConversationComposer 本地登记（`onCompositionStateChange` 从 `ComposerCompositionGatePlugin` 上报），不经过草稿 store，不触发重渲染。
- 已知边界（安全方向偏置）：compositionend 同一轮里门控回放排队写入造成的 revision 推进发生在快照之后，会被第 3 路误判为用户编辑而放弃清空——表现为文字多留一会儿，不会吞字。输入法在组合外直接 commitText（不产生组合事件）的输入按用户编辑处理。

### 六、发送按钮提交前收尾存活组合

- **触屏点发送键不会让编辑器失焦**：桌面上鼠标点击按钮会把焦点转给按钮，编辑器 blur 时浏览器收尾当前组合；Android WebView 触屏点按钮不转移焦点，语音听写的组合在点发送后仍存活。此时 ACK 到达的 `clear()` 只能按第一节排队等 `compositionend`，而手机上组合可能在用户再次操作前一直不结束（或在下一次口述 `compositionstart` 时按第四节作废），表现为「消息已经发出去，输入框里的文字还留在原地」。
- 规则：提交由**发送按钮**触发且发起时组合仍存活 → submit 在冻结发送快照前显式调用编辑器 `blur()` 收尾当前组合（输入法提交组合文本、触发 `compositionend` 与既有 blur 兜底监听）；组合收尾后的正文与 `contentRevisionRef` 才是本次发送的快照，ACK 到达走第五节第 1 路快路径立即清空。
- 非组合态发送不调用 `blur()`：不改变软键盘与焦点行为。桌面点击按钮本就会失焦，此规则只补齐触屏路径，使两端时序一致。
- 提交发起之后才开始的新组合（等待期用户开始下一段口述）仍按第四节作废与第五节守卫保护，不在此规则范围。

### 七、边界与不做的事

- **不改草稿持久化时机**：正文仍在每次 onChange 同步进内存草稿，350ms 防抖补充 Lexical JSON。本 spec 只约束「写回编辑器」，不约束「写草稿」。
- **不改组合态下用户输入的既有行为**：`onChange`、`recordInputLag`、Enter/Backspace 的 `isComposing` 门控、mention/slash 面板重算的既有判定保持原样。
- **不引入 UA 判定**：不使用 `navigator.userAgent` 区分平台，组合事件与 `editor.isComposing()` 在所有平台语义一致。
- **不做「组合态禁止发送」之外的新门禁**：发送键的 `isComposing` 判断已由 `KeyboardPlugin` 与 `PromptHistoryPlugin` 覆盖，本 spec 不新增。

## 状态与事件顺序

```
用户口述（长组合）
  compositionstart（root 监听）
    ├─ compositionGate.active = true
    └─ pendingWrites.clear()（第四节：上一组合的排队写入作废）
  beforeinput(insertCompositionText) / input
    ├─ Lexical 把 DOM 文本同步进 state → TextContentPlugin → onChange → 草稿（照常）
    └─ 任意程序化写入请求（草稿恢复 / 外部预填 / clear / mention）
         └─ runWhenCompositionSettles(editor, key, action)
              active === true → pending[key] = action（同 key 覆盖，只留最后一次）
    └─ editable 变化（disabled 翻转）
         └─ pendingEditable = editable（只留最后一次）
  compositionend（Lexical 收尾后）
    ├─ active = false
    ├─ 若 pendingEditable !== null → editor.setEditable(pendingEditable)
    └─ 按登记顺序执行 pending，清空队列
  之后每次输入
    └─ 组合态为假 → 程序化写入与 setEditable 立即执行（与改动前完全一致）
```

## 验收场景

1. **长组合期间恢复草稿**：组合进行中触发 scope 恢复 → 编辑器内容在组合期间不变；`compositionend` 后只应用最后一次恢复请求，组合文本已随 `onChange` 进入旧 scope 草稿。
2. **组合期间发送收尾**：提交确认回调到达时仍在组合 → `clear()` 排队；组合结束后编辑器清空一次，不发生「先清后补」的闪烁。
3. **组合期间 `disabled` 抖动**：`errored → false → errored` 连续翻转 → 组合期间 `contentEditable` 不变；结束后只应用最后一次目标值。
4. **组合结束后连续写入**：连续两次 `setText` → 排队合并为最后一次，组合文本不被中途回放覆盖。
5. **非组合路径零变化**：`isComposing()` 为假且无组合事件时，所有写入与 `setEditable` 都是同步执行，时序与改动前逐字一致（行内编辑卡的 `initialValue` 回填、explicit 聚焦路径不受影响）。
6. **发送后开始新口述不吞字**：组合存活期间发送 ACK 到达 → `clear()` 排队；用户随后开始新组合 → 新组合 `compositionend` 后编辑器内容是新口述文字，旧 `clear` 已随 `compositionstart` 作废，不得回放。
7. **IME 收尾提交不阻断发送清空**：发送发起时组合存活、ACK 到达前组合结束且收尾提交改写了正文（如补句号）→ 当前 revision 等于组合结束快照 → 清空照常执行，已发送文字与其收尾产物一并清掉，不写回草稿。
8. **等待期手敲新内容仍受保护**：组合结束后用户手敲新内容（组合事件推进快照或直接无组合输入）→ revision 不再等于组合结束快照 → 收尾放弃清空，用户新正文保留。
9. **真实点击发送按钮（失焦先结束组合）**：点发送键时编辑器失焦，浏览器在提交前收尾当前组合（compositionend + 提交文本）→ submit 登记的 revision 已含提交文本 → ACK 到达走第 1 路快路径，照常清空。
10. **触屏点发送键（编辑器不失焦）**：组合存活时按钮提交发起（焦点仍留在编辑器，模拟 Android 触屏路径）→ submit 在冻结快照前 `blur()` 收尾组合，发送正文完整且不重复 → ACK 后输入框立即清空，不等待 `compositionend`。
11. **等待期开始下一段口述**：首条消息点发送后、ACK 到达前用户开始新组合并上屏 → ACK 到达时不排队清空（代际已变）；新组合 `compositionend` 后新口述完整保留在输入框与草稿中，不被首条发送的收尾清掉。
