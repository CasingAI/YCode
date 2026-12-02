# Spec: 工作区外壳的窄视口布局（单列 + 覆盖式面板）

## 目标

窄视口下把工作区外壳从「侧栏内联列 + 会话列」的双栏结构改成单列：会话列始终占满宽度，侧栏与右侧 Side Pane 改为覆盖层，由用户按需展开、随时关闭。宽视口（≥768px）的双栏观感逐像素不变。

这条规范同时消除一个此前的设计缺口：外壳原本只有「侧栏显隐」一个布尔状态，没有「呈现形态」这一层，于是「是否显示」被迫兼任布局模式。实现上是靠 `workspace resize` 的副作用去收紧侧栏，而手机首屏不触发 resize，导致窄屏首屏直接铺开双栏、会话列被压到约屏宽一半。

## 产品规则

### 设置导航挂载点

- 工作区侧栏内嵌的设置导航使用稳定的 React ref 回调，将 DOM 挂载点状态交给 `WorkspaceShellLayout`，由设置页读取并创建 portal。
- ref 只在挂载点实际挂载或卸载时更新状态；渲染期间不得创建新回调，否则 React 提交阶段 detach 旧回调会触发重复状态更新并导致侧栏崩溃。

### 形态判定

- **断点 768px**，与仓库既有的 `max-md:` 用法（`WorkspaceHeaderSections`、`markdown-table`）对齐。判定口径是 `(max-width: 767.98px)`：768px 整宽按宽视口处理。
- **判定只决定形态，不决定显隐。** 两根轴各自独立：
  - `isSidebarVisible`（用户意图，唯一状态源）决定侧栏内容是否显示；
  - 视口宽度决定它「内联占位」还是「覆盖浮层」。
- 窄视口下侧栏初始为收起。之后跟随用户操作，**不在用户切换断点时自动改写用户的显隐意图**——旋转屏幕不应该顶掉用户刚做的选择。
- 桌面 Electron 的窄窗口与 Web 同等生效，不按平台分支。

### 桌面面板 chrome：四角圆角统一

- **桌面面板的圆角必须四角一致，不按系统原生圆角能力收直某一侧。** 会话列 / 终端 / Side Pane 都是坐在窗口里的内嵌卡片，四周各留 4px 外壳底色，并不与窗口外沿重合。Windows 10 没有原生圆角窗口，因此曾经把面板右侧收成直角（`rounded-l-[5px]`），结果是同一张卡片左边上下是圆角、右边上下是直角，外框不再统一；开合 Side Pane 时同一张卡片的右角还会在直角与圆角之间来回跳变。面板自带 4px 留白就不该替系统窗口描边，四角一律用面板自己的圆角（Windows 5px、macOS 6px / 12px、Linux 12px）。判定见 `resolveWorkspaceShellWindowChromeClass()`。
- **平台不再向渲染层提供「系统是否原生圆角窗口」这个能力。** 面板圆角与系统窗口形状无关之后，它没有消费方，随判定一并删除（`DesktopWindowChromeState.supportsNativeRoundedCorners` 与桌面端对 Windows build 号的判定）。

### 窄视口：侧栏抽屉

- 侧栏从左侧滑入，覆盖在会话列之上，宽度 `min(85vw, 320px)`。
- **抽屉形态下还多一条打开路径：任务会话阅读面里的大幅右滑。** 手势与浮层里的切换按钮并存，浮层按钮始终是唯一可点的开关。文件主视图（含 Monaco、文件树、空态）、设置、自动化与插件商店不启用手势。判定、让位规则与提交时机见 `workspace-shell-swipe-gesture.md`。
- 展开/收起由 `translate-x` 表达，**抽屉宽度不随显隐变化**；宽度若同时归零，展开就变成挤压动画。
- **过渡属性必须与实际位移属性同源。** 抽屉用 `translate-x-0` / `-translate-x-full` 位移，也就是 CSS `transform`，因此过渡必须落在 `transition-transform` 上。`left` 被 `left-0` 钉死、整条生命周期从不变化，`transition-[left]` 过渡的是一个不动的属性——抽屉照样瞬移，现象是「手机上抽屉进出场没有动画」。过渡类因此与位移类收在同一个判定函数里（对照 Side Pane：`transition-[right]` 与 `right-*` 同函数），避免两处分头改就对不上。
- **遮罩在抽屉形态下常驻挂载，显隐由透明度过渡表达。** 判定 `shouldRenderWorkspaceSidebarBackdrop()` 只看形态，不读显隐；`resolveWorkspaceOverlayBackdropClassName()` 给出 200ms ease-out 的 `transition-opacity`（与抽屉的 translate 滑动同参数），展开态 `opacity-100`、收起态 `pointer-events-none opacity-0`，组件上再叠 `inert` 收掉焦点。遮罩若按显隐挂卸，抽屉在滑、遮罩却瞬切，覆盖层的进出会显得「很硬」。隐藏态必须惰性：`opacity-0` 不参与命中测试豁免，全屏透明按钮会吃掉整片内容区的点击。点击遮罩即收起侧栏。
- 抽屉自带不透明表面（`bg-background` + 右边框 + 投影）。内联列铺在外壳背景上、不需要底色；抽屉浮在会话之上，缺底色会让两层文字互相叠印。
- **层级不变式：遮罩(z-10) < 抽屉(z-19) < 顶部浮层（`DesktopTopOverlay`，z-20）。** 抽屉刻意压在浮层之下，因此浮层里的侧栏切换按钮在抽屉展开时仍然可点，点它直接收起抽屉。侧栏自身不长出折叠控件，浮层里的入口始终是唯一的折叠/展开开关——这与 `mobile-remote-control.md` 的入口规则一致。
- **会话列内部的定位层必须被内容区关住。** 会话列自带输入区停靠层（z-10）与建议行（z-20），它们本是列内局部层级，但若不建立层叠上下文就会逃逸到根层叠上下文：遮罩(z-10)会因 DOM 顺序落后而被输入区盖住、点不到，抽屉(z-19)也会被 z-20 的建议行压过。因此窄视口给主内容区加 `isolate`，把列内层级关在里面。
- 宽度拖拽手柄在窄视口不渲染：覆盖层没有可拖拽的相邻边界。
- **抽屉里的导航动作完成后收起抽屉。** 抽屉是浮在内容之上的模态覆盖层，它盖住的目标正是用户刚刚要去看的页面，所以动作完成即收起：命令面板、自动化、插件市场、新建任务、选中一条任务、选中一个设置分区、以及在文件树中打开一个文件，都在执行后关闭抽屉。判定只依赖「当前是抽屉形态且抽屉可见」，内联列不收起——内联侧栏切视图后仍要留在原处。
- **切外壳主视图（任务 / 文件 / 设置）不收起抽屉。** 底导航只换左栏列表，用户还在挑要看的那一项；见 `workspace-shell-primary-tabs.md`。文件树里点开一个文件除外，那是导航完成，见 `workspace-files.md`。
- 收起动作跟在导航动作之后，不替代它：导航仍然只写主视图/当前任务，抽屉显隐仍是 `isSidebarVisible` 这根轴，两者不合并成一个状态。

### 窄视口：Side Pane

- Side Pane 从右侧滑入，宽度 `min(92vw, 420px)`，同样带点击关闭的遮罩。
- **覆盖层从窗口顶满高覆盖（`inset-y-0`），与左侧侧栏抽屉同一套形态。** 面板底色铺满 Header 区域，**不**在面板上方留出裸露的 Header。面板内部顶部让出 48px（`resolveWorkspaceSidePanePanelTopInsetClassName`），与左侧侧栏顶部的 `<div className="h-12 [app-region:drag]">` 对齐；标签栏 / 空态的关闭按钮行从这条留白下面开始，不再和窗口控件挤在同一行。48px 即 Header 高度（h-12），两处必须同步改。遮罩保持 `absolute inset-0` 全屏（与左侧侧栏遮罩一致）：点被遮罩盖住的内容区即关面板，维持模态语义。
  - **这条留白是「桌面原生窗控让位」，判据必须带平台维度。** 它存在的唯一理由是内容要退到桌面窗控下面；Web 没有窗控，同为 `drawer` 形态也不该留白。因此判据是 `presentation === "drawer" && isDesktop`。
- **遮罩与左侧抽屉同一条规则**：`shouldRenderWorkspaceSidePaneBackdrop()` 只看形态、常驻挂载，显隐走 `resolveWorkspaceOverlayBackdropClassName()` 的 200ms ease-out 透明度过渡，与包裹层的 right 滑动同节奏；「面板打开且处于会话视图」只决定可见态。淡出过程遮罩立即 `pointer-events-none`，不得拦截会话列的指针与触摸事件。
- **开合是 200ms ease-out 的横向滑动，与左侧抽屉同参数。** 滑动必须由包裹层的水平位置（`right`）表达，不能只做淡入：面板盒子的尺寸由包裹层显式给定、与收展状态无关，单靠 opacity 过渡会让面板看起来是"凭空出现"。滑动过程中面板不接受指针事件，与收起态的 `pointer-events-none` 同一条链路。
- **覆盖层的表面与左侧抽屉一致**：同样是浮在被覆盖内容之上的不透明卡片（`bg-background` + 边框 + 投影）。左右两侧的覆盖层是同一类东西，观感必须一致；缺底色或投影会让右侧面板看起来像内容区的一部分，或者透出下面的会话。
- **覆盖层形态下面板必须真正占满包裹层**：宽度铺满包裹层，高度满高。分栏形态下面板的尺寸由 `react-resizable-panels` 的 flex 上下文给出；一旦父级换成一个普通块盒，面板自带的 `flex-basis` 就失效、`height` 退回 `auto`，高度随内容塌缩。
- **覆盖层形态下不渲染宽度拖拽手柄**：覆盖层没有可拖拽的相邻边界；而且手柄本身是块级流内元素（带 `h-full`），在块级包裹层里会变成一块整高的占位，把面板整个顶到视口之外——面板渲染了但看不见。
- **面板打开时必须同时可见内容与关闭入口。** 空面板不算打开：没有可见内容、也没有可点的关闭入口，用户就只能看到一个盖住会话的遮罩，无处可退。
- Side Pane 用包裹层实现形态切换，**不改变它在 DOM 中的位置**：宽视口下包裹层不渲染（手柄与面板直接作为 `ResizablePanelGroup` 的子节点挂载），窄视口才渲染覆盖层包裹。原因是 Browser Guest Host 一旦卸载就会销毁远端浏览器 guest，跨断点缩放不应该让它重载。
- **宽屏下手柄与面板必须是分栏组的直接子节点。** `react-resizable-panels` 的拖拽命中区（`Je()`）只枚举 `Group` 根元素的 `children`（`Array.from(t.children)` 再按 `data-panel` / `data-separator` 配对 `separatorToPanels`）：中间隔一层 `display: contents` 的 `div`，手柄渲染了也算不出命中区，表现为「右边栏拖不动」。`display: contents` 只对布局透明，不改变 DOM 父子关系。窄屏覆盖层才允许包裹层存在（那时本来就没有手柄）。
- **Side Pane 的层级不能复用侧栏那一组。** 它渲染在主内容区内部，与会话列同处一个层叠上下文，而会话列自带 z-10/z-20，所以遮罩取 z-30、面板包裹层取 z-31，整体压过列内层级；侧栏抽屉在主内容区之外，仍走 shell 级层级。
- Side Pane 用包裹层实现形态切换，**不改变它在 DOM 中的位置**：宽视口下包裹层不渲染（手柄与面板直接作为 `ResizablePanelGroup` 的子节点挂载），窄视口才渲染覆盖层包裹。原因是 Browser Guest Host 一旦卸载就会销毁远端浏览器 guest，跨断点缩放不应该让它重载。
- **宽屏下手柄与面板必须是分栏组的直接子节点。** `react-resizable-panels` 的拖拽命中区（`Je()`）只枚举 `Group` 根元素的 `children`（`Array.from(t.children)` 再按 `data-panel` / `data-separator` 配对 `separatorToPanels`）：中间隔一层 `display: contents` 的 `div`，手柄渲染了也算不出命中区，表现为「右边栏拖不动」。`display: contents` 只对布局透明，不改变 DOM 父子关系。窄屏覆盖层才允许包裹层存在（那时本来就没有手柄）。
- **包裹层在面板收起时必须是惰性的（`pointer-events-none`）。** 包裹层靠自身盒子的显式宽度与 `inset-y-0` 取得尺寸，与内部面板的收起状态无关：面板塌成 0 宽，包裹层仍是满高、`min(92vw,420px)` 宽的透明盒。透明盒照样是命中目标，于是它会在收起状态下吃掉会话列的指针与触摸事件，消息列表划不动、输入区点不到。这和侧栏抽屉收起时带 `pointer-events-none -translate-x-full` 是同一条不变式。
  实现上用**包裹层的 `right` 偏移**表达收起（滑到视口右侧之外），并额外加 `pointer-events-none`：不用 `translate-*`，因为它会让包裹层成为其内部 `position: fixed` 承载层（browser-use 截图 surface）的包含块，把承载层从视口原点拽走；也不用 `visibility`/`display`，因为截图 surface 会在 Side Pane 收起时仍要求面板渲染，藏掉会打断自动化截图。`right` 是布局属性，不改包含块，且滑动期间盒子宽度不变、内部不重排。
- 底部 Terminal 保持内联纵向分栏，窄视口下不改形态。

### 窄视口：会话列

- 会话列占满视口宽度，主内容区的最小宽度从 `320px` 放宽为 `min-w-0`。
  保留 320px 下限会让「侧栏 + 内容」在窄视口下超出可视宽度，再被外壳的 `overflow-hidden` 裁掉——表现为右侧内容被切断。
- **桌面端卡片四周的 4px 外沿留白在窄视口必须原样保留。** 桌面会话列带 1px 描边和圆角，靠的是「四周各留 4px 外壳底色」才像一张内嵌卡片；网页没有这套 chrome，不留白。窄视口不因此豁免：抽屉形态下侧栏是绝对定位覆盖层、不再占布局宽度，左侧那份留白随之消失，卡片描边会直接贴到窗口左沿，而顶、右、下三边仍各留 4px——收窄后边框明显不统一。
  留白由谁提供按形态分：
  - **内联形态**：左侧留白由折叠态侧栏的 4px 占位提供（`collapsedSidebarWidthPx = 4`），主内容区自己不留左边距（`pl-0`）；侧栏展开时那一份留白换成侧栏本身。
  - **抽屉形态**：侧栏不占位，主内容区必须自己补上这 4px（左侧内边距 4px）。
    判定见 `resolveWorkspaceContentPaddingClassName()`。
- **会话列内的浮层必须走纵向。** 状态面板（`ConversationStatusPanel`）在窄视口下是覆盖在会话之上的 `w-80` 右侧卡片，它左侧只剩 `100vw - 336px` 的空隙。面板内部的分支弹层若仍按宽视口往左弹，会被面板自己盖住：Radix 的 `shift` 只会把浮层拉回视口内，不会把它挪到面板上方，于是屏幕左缘只剩一条点不到的残片。窄视口下该弹层改为向下弹，宽视口维持向左，判定见 `resolveConversationStatusPanelPopoverSide()`。
- **折叠 Todo 分组在窄视口就地展开，不做浮层。** `已完成 N 项` / `待处理 N 项` 的预览在宽视口是 hover 浮层，但窄视口不存在可用的悬浮落点：面板贴着视口上沿，浮层向下会被视口下沿顶掉而向上翻转，整块糊在屏幕顶端、盖住应用头部（向右则被面板盖住）。触发行本来就有 `aria-expanded` 的披露语义，因此窄视口改为点击就地展开，内容落进分区已有的滚动区，位置始终贴着用户点的那一行。判定见 `resolveConversationTodoGroupPresentation()`。
- **折叠行的箭头随呈现方式与展开状态变化。** 悬浮形态恒为左箭头，指向浮层真正弹出的方向；就地展开形态与分区标题同用「收起 › / 展开 ⌄」，箭头指向条目铺开的方向（下方），展开后图标必须变形，否则看不出这一组是开着的。图标之外的样式（尺寸、字色、hover）不随展开变化——分区标题两种状态都是同一个 `foreground-subtle`，折叠行跟着它走。判定见 `resolveTodoPreviewChevron()`。
- **窄视口下分区不再各自限高，内容汇进卡片唯一的滚动容器。** 卡片本身已由 `max-h-[min(64dvh,32rem)]` 与内部 `flex-1 overflow-y-auto` 兜住，永远不出屏；分区若再各自套一层限高，最多会切出六个嵌套滚动区，列表在窄的子视口里被拦腰截断，而触摸设备的滚动条只在滚动中浮现——表现就是「显示不下、又没地方可滚」。因此窄视口下解除全部分区的限高，宽视口维持原样（`plan` 为 `max-h-80`，其余为 `max-h-48`，`environment` 从不限高）。判定见 `resolveStatusSectionScrollViewportClassName()`。
- 这三条判定读**视口宽度**而不是会话容器宽度：浮层 portal 到 body、位置相对面板内的触发行，真正决定「面板左侧还有没有落点空间」的是面板左边缘在视口中的坐标。容器窄但窗口宽时（桌面窄分栏）面板左侧仍有空间，向左弹才是对的。

### 窄视口：Header 标题区

- **标题宽度由 flex 分配，不由「按屏宽写死的上限」决定。** Header 的直接子级只有左区（`flex-1`）和右区（`shrink-0`），富余宽度全部堆在左区内部；而左区里的标题区按内容占宽，所以真正决定标题宽度的是标题自身的 `max-width`。此前窄视口下 `@max-[560px]:30vw`、`@max-[420px]:22vw`、`max-md:42vw` 三层上限同时命中，把标题压到 42vw；窗口下探到 380px 后，22vw 只剩约 84px，标题只能显示一两个字。
- 这套上限在窄视口下是**用「按屏宽写死」代替「让 flex 分配」**：防溢出本来就不需要它——标题链路上已有 `min-w-0` + `truncate` + 祖先 `overflow-hidden`，flex 自己会收缩。所以它既没解决问题，又制造了浪费。现改为窄视口下标题区恒取 `flex-1` 吸收富余宽度（桌面窄窗口与网页版一致）。
- **桌面窄窗口的拖拽区改为「no-drag 下移到交互子元素」来保留。** 标题区容器不再整体 `[app-region:no-drag]`：容器转成跟随父级可拖，`no-drag` 下移到容器内真正需要点击的元素上（文件夹按钮、标题 `h1`、更多按钮组）。于是标题 `h1` 在桌面窄窗口**不 `flex-1`（不 grow）**：标题按内容占宽、超长时靠既有 `min-w-12 shrink truncate` 收缩链路撑满容器内可用空间，短标题时富余宽度留在容器上、仍是可拖的标题栏空白。vw 上限已删除——它防的是溢出，窄窗口下富余宽度本来就少，收缩链路足够。
- **网页窄视口维持标题自身也 `flex-1`。** 网页没有原生标题栏，富余宽度没有拖拽用途，标题直接 grow 吃掉（`shouldFillWorkspaceHeaderTitle` 保持 `isNarrowViewport && !isDesktop`）。
- **vw 上限已删除，不再保留。** 原来的 `@max-[560px]:30vw` / `@max-[420px]:32vw` 是**容器查询**，判的是 header 自身宽度而不是视口宽度——宽视口下会话列被侧栏与 Side Pane 挤窄时同样命中，这正是侧栏下视图标题被压成几个字的直接原因。防溢出只靠 `min-w-0` + `truncate` + 祖先 `overflow-hidden` 的收缩链路：标题顶到按钮组才出省略号。宽视口下标题区仍按内容占宽（`shouldFillWorkspaceHeaderTitleSection` 不变），`h1` 的常驻 `max-w-100`（25rem）同步删除，超长标题由收缩链路兜住。
- **标题保留 `min-w-12` 下限。** 它同时是标题的可见下限与拖拽区的兜底：删掉之后超长标题会把富余宽度全部吃掉。防溢出靠收缩与截断，不靠「标题不许长大」。
- 文件夹入口不需要额外补 `shrink-0`：`buttonVariants` 的 base 已含 `shrink-0`，size variant 不覆盖它。

### 网页版：Header 的渲染与侧栏开关解耦

- **Header 是否渲染只由主视图决定，不读侧栏显隐。** Header 在正文流里占 48px，它出现或消失会整体顶动正文，因此渲染与否必须是主视图（`automations` / `plugin-store` 走自己的面包屑带，其余走 `WorkspaceHeader`）的单一函数。
- 此前判据是 `isDesktop || activeTaskId !== null || !isSidebarVisible`：桌面恒真、任务态被 `activeTaskId !== null` 兜住，唯独**网页版「新建」草稿态**会让整个判据退化成 `!isSidebarVisible`。于是开关抽屉时 Header 整条出现/消失，正文被顶起或落回 48px。任务态不跳，所以现象只在草稿态暴露。
- 现改为恒定渲染，网页版草稿态与任务态行为一致：抽屉收起时侧栏切换/新建任务在 Header 左侧、浮层隐藏；抽屉展开时 Header 仍在，浮层照旧浮在抽屉上方提供同一组按钮。
- **全局入口只有一个家：顶部浮层。** 网页不再在收起时把入口搬进 Header / 面包屑、展开时再搬回浮层。换家就必然换坐标系（顶栏在会话列里、浮层贴着壳层原点；会话列还有描边和圆角），点开展开时整组会从指针底下挪走。收起时浮层照样留在左上，Header / 面包屑只留空槽把标题推开，避免叠在按钮上——空槽宽度按浮层实际按钮数计算（`resolveWebNavigationActionsSlotClassName`）：侧栏切换（28px）+ 新建任务（28px，`w-7` 收起时为 0）+ 更新入口（有更新时 24px、无更新时 0）+ 组内 `gap-1`（4px×实际间距数），无更新时约 60px、有更新时约 88px，不再固定 104px。同一时刻仍然只有一份可点入口。判定见 `shouldMoveWebNavigationActionsIntoViewHeader()`（恒为否）与 `shouldHideDesktopTopOverlay()`（网页收起也不再藏浮层）。
- **开关的屏幕坐标是结构不变量。** 侧栏切换按钮不随 `isSidebarVisible` 换 DOM、不换原点。收起时右侧允许长出「新建任务」图标，第一颗按钮不得被推走。落点标尺只有一套：行高 48px、左边距 12px、垂直居中（28px 按钮距顶 10px）。网页浮层因此用 48px 而不是桌面标题栏的 56px。Chat Header 在空槽入驻时左边距必须是 12px 而不是四周 8px。判定函数见 `resolveDesktopTopOverlayHeightClassName()`、`resolveDesktopTopOverlayWebInnerClassName()`、`resolveWorkspaceHeaderInnerRowClassName()`；macOS 全屏浮层的左边距也不得随显隐在 12px/20px 之间切换。
- **网页不要桌面那套内嵌卡片 chrome。** 桌面会话列 / 终端 / Side Pane 带四周圆角和描边，是因为它们坐在窗口里、外沿有 4px 留白，看起来像内嵌卡片。网页铺满视口：这套四周圆角会让外壳底色从四角漏出来；描边还会让收起态顶栏比展开态浮层多 1px 内缩，点开展开时整组入口往右跳。网页面板圆角为 0，分栏外框不画这套圆角和描边。桌面规则不变。判定见 `resolveWorkspaceShellPanelRadiusPx()` 与 `resolveWorkspaceShellWindowChromeClass()`。
- **网页缺省 `isDesktop` 必须当成网页，不能只认严格 `false`。** Web 入口以前不传这个字段（值为 `undefined`）。若 chrome 只判断 `isDesktop === false`，缺省会掉进「非 Windows」的 12px 圆角+描边，远控页看起来完全没改。工作区外壳传入前必须先收成布尔值；Root 缺省即 `false`。
- 抽屉展开时 Header 横跨整个内容区宽度，抽屉（窄视口下 `min(85vw, 320px)`、z-19）盖住它的左半截，**右半截会露出一条空带**（草稿态无标题，只有 Side Pane 开关）。这与任务态在抽屉展开时的既有观感一致。

### 网页版：文件工作台的 48px 顶带

- **Web 文件工作台只有一条 48px 顶带。** 「文件 / 编辑」菜单与既有 48px 全局左上操作组同处一行；顶带之后直接是 36px 文件 Tab 条。删除原先独立的 36px 页内菜单行及其纯空占位，顶部流内高度从 `48 + 36 + 36` 收为 `48 + 36`。空工作台（`FilesEmptyShell`）与有标签工作台同规则；Desktop 不渲染页内菜单，Tab 顶边与既有局部避让不变。
- **菜单组按实际 DOM 几何避让。** 起点读全局左上操作组 `[data-workspace-caption-actions]` 的实际右沿（包含平台 padding），加 8px 间距；不按固定槽宽或 `104px` 常量猜测。观察操作组及其承载 padding 的父层、顶带与文件工作台尺寸，在窗口缩放、抽屉开合、更新入口显隐、主视图切换后重算。只写派生 CSS 布局，不进入 Zustand 或持久化。
- **不换行、不遮住。** 顶带高度固定 48px；菜单组保持单行，不把「文件 / 编辑」折到第二行，也不用横向滚动藏入口。320px 下两个入口仍完整可见可点；430px 与 1280px 结构相同。右侧避让仍按实际控件；Web 没有窗控，Desktop 窗控只影响 Desktop 的 Tab 几何。
- **下拉仍在视口内。** 文件 / 编辑下拉沿用既有 DropdownMenu 定位；窄屏内部滚动，不向屏外展开嵌套子菜单。菜单 portal 只在实际文件主视图激活时挂载，隐藏保活层不保留可交互入口。

### 宽视口（≥768px）

- 双栏结构、侧栏 CSS 变量与 localStorage 宽度持久化、拖拽/键盘 resize、4px 桌面面板间距、圆角与窗控 chrome 全部保持改动前的行为。宽视口下标题区仍按内容占宽（`shouldFillWorkspaceHeaderTitleSection` 不读 Header 宽度、不做顺手放宽），标题栏拖拽区不受影响。
- `packages/ui/src/app-shell/workspaceShellResponsiveLayout.ts` 的 `resolveWorkspaceHeaderTitleSectionClassName()`、`resolveWorkspaceHeaderTitleClassName()` 与 `resolveWorkspaceHeaderTitleSectionAppRegionClassName()`：标题区要不要吸收富余宽度、标题自身要不要 grow、标题区容器的拖拽语义，与上面的外壳形态同源于 `useIsNarrowViewport()`；`isDesktop` 决定桌面窄窗口用「no-drag 下移 + 标题不 grow」的形态保住拖拽区。
- **窄 Electron 窗口下 Header 标题右侧的空白仍是拖拽区，但不再靠「限宽标题」实现。** 空白保留靠标题 `h1` 不 grow：短标题时富余宽度留在标题区容器上，容器的空白跟随父级 `[app-region:drag]` 可拖；`no-drag` 只盖住容器内的按钮与标题文本本身。超长标题 truncate 撑满时拖拽空隙收窄到按钮间距与内层行的 padding，这是「标题可见性优先」的明确取舍。
- **「Header 渲染与侧栏开关解耦」不受 768px 断点约束。** 它在网页版任意宽度下都成立：宽视口下侧栏是内联列，正文本来就会横向让位，但 Header 的增删仍然会额外造成 48px 的纵向跳动。窄视口验收时不要误以为只在手机上复现。

### 预览内容：窗口 resize 期间不卸载

适用于 `code-viewer` tab 的 `PreviewPane`（文本、图片、PDF、Office 等）。

- **窗口 resize 只影响可见性，不影响挂载。** `window` / `visualViewport` 的 resize 期间（含桌面拖窗口、拖分栏，以及网页版双指缩放），`PreviewPane` 的内容子树保持挂载，仅在正文的承载容器上加 `display: none`，让它不参与布局；尺寸停止变化 220ms 后移除。不得用条件渲染换成占位内容。
- **挂载与否只由三个输入决定**：Side Pane 可见、tab 是活动 tab、面板在视口内的可见宽度达到下限。`isResizeSettling` 不再是 `shouldRenderPreviewPaneHeavyContent()` 的入参，媒体类型也不再参与该判定。
- **状态所有者不变，但作用域必须覆盖 resize 全程**：页码、缩放、选中元素、未提交草稿等由各内容组件持有；resize 期间组件不重建，这些状态原地保留。滚动位置的保存与恢复只服务于真正的卸载（切 tab、收起面板），resize 期间不触发。
- **内容组件必须容忍容器尺寸短暂为 0。** `display: none` 下 `clientWidth` / `clientHeight` 与 `ResizeObserver` 回调都是 0，与「元素尚未挂载」不是同一种输入；按容器尺寸换算缩放前要先判 0。
- **事件顺序**：resize 事件 → `isWindowResizeSettling=true`（每次事件重置 220ms 定时器）→ 正文容器 `display: none` → 220ms 内无新事件 → 定时器到期 → `display: none` 移除，内容以新尺寸重新布局一次。
- 覆盖层（drawer）形态下，面板收起时内容仍然卸载；本节只约束 resize。

## 状态所有者与事件顺序

状态所有者是唯一的，宽度不写状态：

| 状态               | 所有者                                                        | 说明                                                                     |
| ------------------ | ------------------------------------------------------------- | ------------------------------------------------------------------------ |
| 侧栏显隐           | `packages/ui/src/hooks/useAppPanels.ts` 的 `isSidebarVisible` | 用户意图，纯内存态。只有初始值读视口                                     |
| 侧栏呈现形态       | 从视口派生，不落状态                                          | `resolveWorkspaceSidebarPresentation()`                                  |
| 侧栏内联宽度       | `WorkspaceShellLayout` 的 `workspaceSidebarPanelWidthPx`      | localStorage 持久化，仅宽视口可写；设置主视图共用此轴                    |
| 任务还是设置       | `tabStore` 的设置 tab 激活态                                  | 外壳投影为主视图，不再解释成覆盖层；见 `workspace-shell-primary-tabs.md` |
| Side Pane 开合     | `App.tsx` 的 `isSidePaneOpen`（`!isSidePaneCollapsed`）       | 本次不改                                                                 |
| Browser Guest 挂载 | React 树位置                                                  | 跨断点不改变其 DOM 位置                                                  |

```
视口宽度变化
  └─ useIsNarrowViewport()（matchMedia change → useSyncExternalStore）
       └─ resolveWorkspaceSidebarPresentation({ isNarrowViewport })
            ├─ inline → 内联列 + 拖拽手柄 + 内容 min-w-[320px]
            └─ drawer → absolute 覆盖层 + 遮罩 + 内容 min-w-0
```

- 形态变化只重算 className / CSS 变量，不写入 `isSidebarVisible`，因此宽度变化永远不会和用户意图互相覆盖。
- 本轮保留 `WorkspaceShellLayout` 既有的 conversation 宽度自动收起策略（360px / 480px）不动。它在窄视口下天然成为空操作：抽屉与 Side Pane 都是绝对定位的覆盖层，不占布局宽度，conversation 的实测宽度不再被挤窄。

## 接口

- `packages/ui/src/lib/narrowViewport.ts`：`NARROW_VIEWPORT_MAX_WIDTH_PX`、`NARROW_VIEWPORT_MEDIA_QUERY`、`readNarrowViewportSnapshot()`、`subscribeNarrowViewport()`。
- `packages/ui/src/hooks/useIsNarrowViewport.ts`：`useSyncExternalStore` 包装，无 window 环境返回 `false`。
- `packages/ui/src/app-shell/workspaceShellResponsiveLayout.ts`：形态与 class 判定的纯函数，不含 DOM 读取。左右覆盖层遮罩的常驻挂载判定（`shouldRenderWorkspaceSidebarBackdrop()` / `shouldRenderWorkspaceSidePaneBackdrop()`）与共用显隐 class（`resolveWorkspaceOverlayBackdropClassName()`）也在这里。网页全局入口的落点标尺（浮层高度、浮层内层、Chat Header 内行、macOS 全屏浮层内边距、是否换家、是否藏浮层、顶栏空槽）同样收在这个文件，调用方不得各自写一套 padding/height。
- `packages/ui/src/app-shell/workspaceShellWindowChrome.ts`：桌面面板圆角、描边与分栏外框 class。网页必须走 `isDesktop === false` 分支（圆角 0、无卡片描边），不得再掉进「非 Windows 即按 macOS/Linux 给 12px 圆角」的旧默认。
- `packages/ui/src/v4/conversationLayout.ts` 的 `resolveConversationStatusPanelPopoverSide()`、`resolveConversationTodoGroupPresentation()`、`resolveStatusSectionScrollViewportClassName()` 与 `resolveTodoPreviewChevron()`：面板内浮层的弹出方向、折叠分组的展开方式、分区要不要自带滚动视口、折叠行的箭头方向，四者与上面的外壳形态同源于 `useIsNarrowViewport()`。面板此前把前者写死成常量 `useVerticalFloatingPanels = false`、后三者根本没有分支，配套的 `isMobileViewport` prop 只声明不解构、从未被任何调用方赋值，因此手机上点「已完成 N 项」时预览会先弹到屏幕左缘外面，而长 Todo 列表被切在分区自己的窄视口里、触发行上的箭头还固定指向一个手机上从不出现的浮层落点。
- `packages/ui/src/WorkspaceHeader.tsx` 的 `simplifyForNarrowRemote`：本次接上真实判定。它此前带默认值 `false` 却没有任何调用方赋值，配套的 `max-md:` 收窄与 `hideMobileUnsupportedActions` 因此从未生效。
- Web 文件工作台 48px 顶带的几何投影：读取 `[data-workspace-caption-actions]` 的实际矩形，只向顶带节点写派生 CSS；可与 `packages/ui/src/files-workbench/useFilesWorkbenchTabChrome.ts` 共用观察器实现，但不得改变 Desktop Tab 的避让结果，也不新增 Zustand 字段或持久化。

- `packages/ui/src/app-shell/animatedSidePanePanelModel.ts` 的 `shouldRenderPreviewPaneHeavyContent()`：预览内容挂载与否的纯函数，入参不含 resize 状态。resize 期间的隐藏由 `AnimatedSidePanePanel` 的 `useWindowResizeSettling()` 经 `PreviewPane` 的 `hideHeavyContent` 下发，只在内容已挂载时生效。

## 已知限制

本检出没有 React 渲染测试基建（无 vitest/playwright，也没有包定义 `test` script），交互部分不承诺 E2E 覆盖。形态判定被刻意抽成纯函数，用 `node --test` 覆盖；遮罩、动画、Guest 存活等交互仍靠手动验收。

- **视口宽度只在首帧决定侧栏初始显隐。** 之后宽度变化只切换形态，不写 `isSidebarVisible`。因此「先窄后宽」（窗口以窄尺寸打开再最大化，或视口在首帧之后才稳定）会保留收起状态，需要用户点一次浮层开关；这是「宽度不覆盖用户意图」的代价，换来旋转屏幕/拖拽窗口不会和用户操作打架。
- **会话输入区工具栏（`V4ComposerToolbar`）的窄屏排布仍是欠账。** 它的 `isMobileViewport` 本次刻意不接线（属于移动端交互增强，不是布局形态），窄视口下模型名与「管理模型」等标签仍会挤在一起。这不在本次范围内。
- **浮层方向不按指针类型判定。** 窄指针设备（手机）常与宽窗口同现，宽窗口下向左弹才是正确观感；反过来把桌面窗口拖到 768px 以下，即使是有精确指针的宽屏，也会复现同样的遮挡。取视口宽度而不是 `(hover: none)` 正是为此。
- **700~768px 之间取向下弹偏保守。** 该区间内 320px 的浮层其实仍能向左放进余量，但为浮层方向另立第二套断点会让窄视口出现两套口径，因此沿用 768px。
- 本检出没有可复现的浏览器 guest 环境，跨断点的 Guest 存活（场景 7）未在真实浏览器中验证。

## 验收场景

1. 手机竖屏（约 440px）打开网页版工作区：首屏是单列，会话列占满宽度，看不到侧栏。
2. 点左上浮层的切换按钮：侧栏从左侧滑入覆盖内容，半透明遮罩同步淡入（约 200ms，不瞬切）；点遮罩收起，遮罩随抽屉滑动同步淡出，会话恢复满宽，收起过程会话列立即可点可滚。
3. 抽屉展开状态下，浮层里的侧栏切换按钮仍在左上原位且可点，点它直接收起抽屉。点按展开/收起时该按钮的屏幕坐标不跳：指针仍落在同一颗按钮上，不会点空；收起后「新建任务」图标出现在它右侧，开关本身不横移。宽视口内联列与窄视口抽屉都成立。macOS 全屏桌面同样不因显隐改浮层左边距。
   3b. 网页版工作区（含远控页）会话列、终端、Side Pane 都是直角铺满，四角不漏出外壳底色；桌面窗口里的内嵌卡片圆角与 4px 留白不变。网页上点侧栏开关键，整组入口不因卡片描边多出的 1px 往右跳。
   3c. 桌面窗口（任意宽度，Windows 10 与 Windows 11 观感一致）：会话列、终端与 Side Pane 的四个角圆角一致——左边上下是圆角时，右边上下同样是圆角，不得出现「左圆右直」；开合 Side Pane 前后，同一张卡片的角形状不发生跳变。
4. 440px 下会话里的长文本、文件卡片、改动统计（`+650` 一行）完整可见，右侧无截断。
5. 窄视口打开 Side Pane：从右侧覆盖滑入，与左侧抽屉同款不透明表面（底色 + 边框 + 投影）；遮罩覆盖整屏（含输入区与建议行，点它们不会穿透到会话），并与面板同步淡入。面板从窗口顶满高覆盖（与左侧侧栏一致），面板内部顶部留出 48px，标签栏不贴窗口顶端；点被遮罩盖住的内容区关闭面板。
6. 窄视口开合 Side Pane 时能看见约 200ms 的横向滑动（从右侧滑入、向右滑出），不是瞬时出现/消失；遮罩同步淡入淡出、不瞬切，收起时遮罩淡出期间会话列已可点可滚；全过程包裹层的 `transform` 为 `none`，页面不出现横向滚动条。
7. 窄视口下 Side Pane 面板占满屏高：没有标签页时显示「打开标签页」空态，有标签页时显示标签内容；面板内始终有一个可见可点的关闭入口。关闭后会话恢复满宽。
8. 窄视口下 Side Pane 收起时，会话列可正常上下滚动，输入区与消息内按钮可点击——收起的覆盖层不得吃掉指针与触摸事件。
9. 先打开一个浏览器 tab，把视口从 1280px 拖到 700px 再拖回 1280px：浏览器 guest 不重载（无白屏、无重新加载）。
10. 断点边界：767px 是抽屉、768px 是内联列，两个宽度下都能正常新建任务、切换任务、发消息。
11. 窄视口（约 430px 的手机）打开网页版工作区：标题吃掉右侧剩余宽度，不再被 vw 上限截断；左侧空槽按浮层实际按钮数收窄（无更新时约 60px、不再是 104px）；「…」按钮与右侧面板按钮都完整可见、不叠放，标题右侧没有空白段落。切到 320px：标题被 `truncate` 截断但保留 `min-w-12` 的可见下限，两个按钮仍可点，页面不横向滚动。
    11b. 380px 桌面窄窗口（下限宽度）：长标题在文件夹按钮与「…」按钮之间撑满可用空间后 truncate，不再被 vw 上限压成几个字；短标题时标题右侧的空白按住可以拖动窗口（`no-drag` 只在按钮与标题文本上），宽视口窗口行为不变。
    11c. 宽视口下会话列被侧栏与 Side Pane 挤窄（Header 本体 ≤560px，如侧栏下视图）：标题不再被容器查询 vw 上限压住，而是在顶到按钮组时才 `truncate` 出省略号；短标题左对齐，右侧动作区按钮不被挤出、不换行。
    11d. 桌面窄窗口（<768px，例如 430px 宽）：会话列卡片的 1px 描边与窗口左沿之间仍有 4px 外壳底色留白，与顶、右、下三边一致，描边不得贴住窗口左沿；从宽视口拖到窄视口再拖回来，四边留白宽度全程相等。
12. 1280px 视口：双栏观感与改动前一致；侧栏宽度可拖拽、刷新后宽度保持。右侧 Side Pane 同样可拖拽调整宽度（240px～65%）：手柄与面板是分栏组的直接子节点，中间没有任何包裹层；刷新后宽度保持；跨断点缩放到窄屏再回来，浏览器 guest 不重载。
13. 440px 抽屉展开时点「自动化」「插件市场」、或点一条任务：主视图/当前任务切换的同时抽屉收起，能完整看到新页面；同样的点击在 1280px 内联侧栏下不收起侧栏。
14. 窄视口（约 700px 的桌面窄窗口，或手机竖屏打开远控页）打开一条 Todo 超过 6 项的会话，展开状态面板后点「已完成 N 项」：分组**就地展开**在该行正下方，6 条全部可读，应用头部与屏幕顶端不被任何浮层遮挡，屏幕左缘也不出现被截断的卡片残片。触发行上的箭头收起时是 › 右箭头、展开时是 ⌄ 下箭头，始终指向条目铺开的方向。再点一次收起，箭头回到 ›。同一宽度下点状态面板里的分支行，分支弹层完整出现在屏幕内、可选中。
15. 窄视口下展开状态面板：卡片四角完整落在屏幕内（右侧留 16px、上方留 16px），高度不超过 `min(64dvh, 32rem)`；8 条以上的 Todo 列表不出现第二个滚动条——在卡片内任意位置滑动，整张卡片的内容一起滚，分区标题不各自独立滚动；列表末尾不会被某个分区的边界拦腰切断。
16. 1280px 下重复上一条：折叠分组仍是 hover 浮层、向左弹出，触发行仍是左箭头（浮层弹出与箭头指向一致），各分区限高原样（滚一个分区不带着其余分区一起动），观感与改动前一致；在 767px 与 769px 之间反复缩放，展开方式、弹出方向、箭头方向与分区限高随之切换，页面不横向滚动、不闪烁重载。
17. Web 文件工作台在 320px / 430px / 1280px：顶栏只有一条 48px 带，「文件 / 编辑」与全局侧栏切换、新建任务、更新入口同排且不重叠；没有独立 36px 菜单行或纯空占位；下一行直接是文件 Tab（空工作台同样）。窗口缩放、抽屉开合、更新入口显隐后菜单仍从操作组右沿之后开始，下拉完整落在视口内；Desktop 文件页仍无页内菜单，Tab 顶边与局部避让不变。
18. `pnpm typecheck`、`pnpm lint`、`pnpm verify:pre-push`、`pnpm architecture:check --changed` 通过；新增的 `node --test` 用例通过。
19. 预览内容在窗口 resize 期间不卸载：Side Pane 打开一张图片或 PPTX，PPTX 先翻到非首页并改缩放。拖动窗口边缘或分栏手柄期间内容不出现占位灰条（整块暂不绘制属预期），松手后原内容原样出现；PPTX 仍停在原来的页码与缩放，滚动位置不变。
20. 网页版手机双指缩放 Side Pane 里的图片预览：缩放全程不出现占位灰条，松手后图片无重载闪烁。

验收命令（沿用仓库既有约定，`.js` 说明符指向 `.ts` 源文件，需要 tsx 与 UI 包的路径别名）：

```
TSX_TSCONFIG_PATH=packages/ui/tsconfig.json node --import tsx --test packages/ui/test/workspaceShellResponsiveLayout.test.ts
```
