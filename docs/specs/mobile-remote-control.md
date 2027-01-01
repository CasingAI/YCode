# Spec: 桌面端远程控制（Host 局域网直连）

## 目标

让手机或电脑上的浏览器通过局域网直连桌面 App，看到**与桌面同一个工作区、同一个会话**，不依赖任何官方 relay、配对码或隧道。

实现方式是复用仓库既有的"换一种 transport 暴露同一套服务"能力：桌面 Host 已经在用 `MessagePortProtocol` 把服务暴露给 renderer（`packages/desktop/src/host/index.ts` 的 `exposeServicesOnMessagePort`），本次在 Host 进程内再起一个局域网 HTTP + WebSocket 前端，用 `SocketProtocol` 把**同一份** `activeServices` 暴露给手机或电脑上的浏览器，`clientMode` 取 `web-remote-replayable`。

范围限定为**窗口级**：一个桌面窗口一个远控服务，随窗口销毁而停止。不做"桌面关闭后仍可远控"，不做多窗口共享。

局域网 HTTP 与公网 HTTPS 入口都支持机会性 WebRTC DataChannel 直连：先由现有 WebSocket 完成鉴权并提供可用服务，再尝试加密直连；失败或断开回退同一条 WebSocket，不创建另一套 Agent 或会话。信令、代次、关闭与验收规则见 `mobile-remote-webrtc.md`。手机互联的预览画面走独立视频通道（WebRTC 直连可用时走视频专用数据通道，否则走独立 HTTP 拉流），不混入普通业务通道，规则见 [`phone-connect-video-channel.md`](./phone-connect-video-channel.md)；浏览器操控的画面预览走同一机制的独立入口，规则见 [`browser-use-preview-stream.md`](./browser-use-preview-stream.md)。

## 产品规则

- 入口位于工作区左栏底栏「更多」菜单的第一项；仅在当前 attachment 提供 `mobileRemoteControlService` 时渲染，因此 Web 端与远程 workspace 上不出现这一项（「更多」格子仍在）。细则见 `workspace-shell-chrome-more.md`。
- 「更多」触发器表达"已启用"：`status.enabled` 为 true 时变橙色。这是侧边栏里唯一的远控状态信号，不再使用独立手机图标。
- 浏览器 / Web 端必须能收起并重新展开侧栏：侧栏切换入口在所有环境存在。桌面与网页都由顶部浮层承担（Windows/Linux 桌面用 logo 代替图标）。网页版（`isDesktop=false`）**收起时也不把入口搬进各视图顶栏**——入口换家会换坐标系，展开时整组从指针底下挪走。收起时浮层留在左上，顶栏只留等宽空槽。入口落点与窗口宽度无关；侧栏**用什么形态呈现**才是宽度相关的（窄视口是覆盖式抽屉、宽视口是内联列），细则见 `workspace-shell-responsive-layout.md`。侧栏自身不带折叠控件，这个入口是唯一的折叠/展开开关；窄视口下浮层压在抽屉之上，按钮因此始终可点。
- 侧栏切换、新建任务、更新状态三个入口共用同一份按钮实现（`app-shell/DesktopTopBarActions.tsx`），只由顶部浮层渲染，不在 Header / 面包屑再做第二份。不再渲染任务前进/后退按钮：远端浏览器窗口窄，这两个按钮与主操作拥挤，任务切换由侧栏任务列表和快捷键承担。
- 网页版侧栏收起时入口的落点仍与各视图既有 header 对齐，不另立新 header；顶栏左侧留空槽，标题被推开，不和浮层按钮叠在一起。侧栏切换按钮的屏幕坐标不随显隐变化（行高 48px、左边距 12px、垂直居中），细则见 `workspace-shell-responsive-layout.md`：
  - Chat 视图渲染 `WorkspaceHeader`，收起时主行左侧留空槽（已有任务的视图本来就有这条 header；网页版草稿态本身没有 header，只在这个状态下才补上它来对齐落点，侧栏展开时保持"无 header"的原观感）；
  - automations / plugin-store 参考桌面客户端的 `h-12` 面包屑带（`AutomationsMainBreadcrumbFrame`），网页版也常驻同一条带子，并在左侧固定预留入口落点（按入口组最大宽度算：三个 28px 图标 + 两个 4px 间距）；收起、展开槽位都在，带子宽度一致。
  - 同一时刻只有一份可点入口：真实按钮只在浮层。
  - 桌面 Electron 的浮层与窗口 chrome 不受影响。
- 状态分两根轴：
  - `state` 是运行时状态，只有 `stopped` → `starting` → `running`，任意态可因失败进入 `error`；
  - `enabled` 是**用户意图**（落盘）。自动恢复失败时 `enabled` 仍为 true，失败原因由 `errorCode`/`error` 表达。
- 用户点击"开启"写入 `enabled: true`，只有点击"停止"才写回 `enabled: false`。窗口关闭不改变用户意图。
- App 重启后自动恢复：Host 初始化完成即调用 `resumeIfEnabled()`，沿用落盘的端口与 token 重新监听，远端链接因此不变。
- **端口固定**：首次开启选定并落盘，之后不再变化。固定端口被占用时（另一个 YCode 窗口、或别的程序）本次临时让位到空闲端口，但**不覆盖落盘值**——占用者释放后下次启动仍回到原端口。绑定失败且不是 `EADDRINUSE`（权限、地址不可用等）则如实报 `start-failed`。
- **Token 固定**：只有 `resetToken()` 会换 token。运行中换 token 必须按同端口重建监听（token 在建立监听时就绑定了），因此旧链接、旧 cookie 立即失效，已连接的设备被断开；未运行时只落盘，下次开启生效。
- 鉴权复用服务端既有的 lite token + cookie 机制：`?token=<token>` 首次访问种 cookie，其后 `/api/*` 与 `/ws` 走 cookie/查询参数校验；无 token 访问返回 401。Cookie 按共享 Web 鉴权规格保存一年，关闭浏览器后同一 origin 可继续使用；清除站点数据、Cookie 过期或重置 Token 仍需重新打开有效链接。共享规则见 `web-lite-token-auth.md`。手机互联视频拉流入口 `/api/phone-connect/stream` 与浏览器画面拉流入口 `/api/browser-use/stream` 同样受 `/api/*` 的 Cookie 鉴权保护，不要求 URL 携带主 token。
- 远控首屏链接只表达「连到哪个 Host」，不表达「打开哪个页面」：链接固定是 `/?token=<token>`，会话深链等页面路由见 `web-url-routing.md`。手机与电脑浏览器共用同一套 `packages/web` 页面路由，不按设备分叉。
- 远控通道自身不对远端暴露（否则远端可以关掉自己所在的开关）。
- 未构建 web 产物（`ZCODE_MOBILE_WEB_ROOT` 指向的目录不存在或缺少 `index.html`）时，`start()` 返回明确的构建提示错误，不崩溃、不监听端口。
- 弹窗 UI 采用「状态条 + 单一入口面板 + 固定操作区」结构（2026-12 改版，取代旧的"标题/滚动内容/操作区三行 + 重置 Token 与开启停止同行"布局）：
  - 标题行带状态条：运行态绿点 + 「已开启 · N 台设备」，starting 显示「开启中…」，其余显示「未开启」；悬停状态条可见「端口与 Token 已固定，链接可收藏」说明。
  - 未开启（`stopped` / `error`）时只渲染一张入口卡：一句话价值说明 + 唯一主按钮「开启远程控制」（失败态变「重试」）+ 弱化的令牌提示；不渲染二维码、链接或公网表单。
  - 运行态用「局域网 / 公网」两个 tab 切换，同一时刻只渲染一个入口面板；两个面板共用同一套「二维码（左）+ 链接行（右）」布局，不再同屏出现两个二维码。公网链接创建成功时自动切到公网 tab，公网链接关闭时自动切回局域网 tab。
  - 主链接默认单行省略显示，复制按钮始终复制完整地址，另有「展开完整链接」开关查看含 token 的完整链接；「其他可用地址」折叠为次级列表（显示数量），展开后逐条完整展示并配独立复制按钮——备选地址必须完整这条规则不变。
  - 底部操作区仅在 `enabled` 时渲染：左侧「更多 ⋯」菜单收纳「重置 Token」（点击后弹确认框，"旧链接立即失效"的后果说明写在确认框里，不再常驻弹窗底部），右侧是「停止远程控制」。
  - 运行态在入口面板下方渲染「浏览器观看画面设置」折叠区（仅当当前 attachment 提供手机互联服务时）：只调整远端浏览器观看时的压缩画面参数，不影响 AI 截图与电脑端本地预览；参数归桌面手机互联服务所有，规则见 [`phone-connect-mirror-plugin.md`](./phone-connect-mirror-plugin.md) 与 [`phone-connect-video-channel.md`](./phone-connect-video-channel.md)。
- 公网创建失败的展示规则：错误文本首行是完整的人话摘要（Host 拼入退出码或超时秒数与可识别归因，未识别归因时附最后一行进程输出作为原因），其余行是隧道进程原始输出。UI 按首个换行拆分，摘要直接显示，原始日志默认折叠在「查看原始日志」里，不再整段撑满弹窗；摘要绝不以冒号结尾把真实原因藏进折叠区。错误卡只对「失败时使用的 Provider」展示——切换 Provider 后旧错误自动隐藏，切回仍可见。摘要下方提供「重试」，以及除当前 Provider 外所有可用的替代 Provider 按钮（「改用 <Provider 名称>」，未配置完整凭据的 named 不出现）。创建中提供独立的「取消」按钮，经 `closePublicUrl` 立即作废在途创建。局域网 tab 不受公网失败影响，照常可用。
- **设置分区承载高级配置（2026-12）**：「设置 → 网络」分区底部追加「远程控制」分组，承载四项高级配置：固定端口、首选网卡地址、默认隧道服务商、自建 Cloudflare Tunnel 凭据。配置经 `updateConfig(patch)` 单一命令入口落到远控服务并写入 `mobile-remote-control.json`，**不进全局 settings.json**——named tunnel 的 token 与远控 token 同属"可直接访问桌面 Host 的凭据"，不跟着会导出/迁移的通用配置走。该分组只在当前 attachment 提供远控服务时渲染（Web 端不出现）。运行中修改固定端口按同 token 重建监听（与重置 Token 共用同一条重建路径，确认框说明"已连接设备会断开，当前公网链接也会关闭，需要重新创建"）；未运行时保存后下次开启生效。首选网卡地址填本机某网卡的 IPv4：开启时命中候选就排到主链接首位，未命中静默退回默认路由探测；留空恢复自动探测。named tunnel 的 token 只写不读：只有 token 与公网地址都保存时设置里才显示"已配置"标记，不回显原文；保存成功后清空 token 输入框，并单独提供「清除配置」同时清除 token 与公网地址。
- **地址选择按默认路由优先**：候选地址不再按字符串排序取第一个——那会把虚拟网卡（WSL/Hyper-V/Docker 的内部交换机，字符串 `172.*` 恰好排在 `192.168.*` 之前）顶成主链接，手机永远连不上。规则：通过本机路由表探测默认路由实际走哪个地址（UDP connect 探测的本机源地址，不发包），把该地址排到候选首位作为主链接；探测失败（离线、无默认路由）退回原有排序。VPN 场景下默认路由可能落在 VPN 虚拟网卡上，此时主链接未必是手机可达的地址，由用户从备选完整链接里自行选择——因此备选必须完整。
- **备选地址必须是完整链接**：「其他可用地址」里每一条都是可直接打开的 `http://<IP>:<端口>/?token=<token>`，并带独立的复制按钮；不允许展示让用户手工拼令牌的半截 origin。token 在同一份状态里已经随主链接暴露，备选补上它不增加新的暴露面。
- **工作区文件下载（2026-12）**：手机/网页端预览提供「下载」，浏览器原生下载、流式发送，不在网页里攒大文件。下载入口只在网页端出现（桌面端文件在本机，已有打开方式）。可见性按打开来源判定，由预览层表达、Host 校验兜底：
  - 工作区内的文件是白名单：从文件树/文件视图打开（路径属于已注册工作区）即直接可下载；
  - 工作区外的文件：仅当预览是点击聊天里 AI 发的文件链接打开时才可下载——打开动作即时向 Host 换取一张绑定该路径的下载凭证（ticket），凭证规则见接口节；
  - 远程工作区（文件在另一台机器，`workspaceRemoteSessionId` 非空）暂不支持下载，不显示入口；
  - 下载请求凭页面 Cookie 鉴权（与其它 `/api/*` 一致），**下载 URL 不携带主 token**；UI 的可见性判定只是提示，不是授权边界。

## 状态所有者与事件顺序

```
UI（底栏「更多」菜单项 / MobileRemoteControlDialog）
  └─ useMobileRemoteControl()  ── RPC ──▶ IMobileRemoteControlService (Host)
                                              │ 运行时状态的唯一所有者
                                              │ 落盘状态的唯一所有者（mobile-remote-control.json）
                                              ├─ 启动时 resumeIfEnabled(): enabled → start(窗口初始 workspace)
                                              ├─ start(): ensurePersistedLoaded
                                              │           → token = 落盘值 ?? 新建
                                              │           → 先试落盘端口，EADDRINUSE 才让位
                                              │           → createLanHttpServer(staticRoot=ZCODE_MOBILE_WEB_ROOT)
                                              │           → persist{enabled:true, port, token}
                                              ├─ onWebSocket(socket)
                                              │     → SocketProtocol + ChannelServer
                                              │     → exposeOnChannelServer(活跃服务, overrides,
                                              │           excludeChannelNames=[MobileRemoteControl])
                                              │     → connectedClients++ , 广播
                                              ├─ resetToken(): 换 token 落盘
                                              │     → 运行中：closeListener() + start(同端口)
                                              ├─ stop(): closeListener() + persist{enabled:false}（保留 port/token）
                                              └─ suspend(): closeListener()（保留 enabled，窗口销毁用）
```

- `IMobileRemoteControlService` 是运行时状态的**唯一状态所有者**，只在 Host 进程内注册一次；`mobile-remote-control.json` 是用户意图与固定端口/token 的**唯一持久化所有者**。
- UI 不持有状态：dialog 只渲染 hook 返回的快照，所有变更都必须经 `start`/`stop`/`resetToken` RPC 落到 Host。
- Host 侧窗口销毁走 `runtime.suspend()`，不走 `service.stop()`：后者会把用户意图写成关闭，App 下次启动就没有东西可恢复。
- 远端看到的状态由 Host 的 `activeServices` 决定，不由桌面 renderer 决定；两端共享同一份服务，因此任务列表、会话内容天然一致。
- **客户端构建标记随握手上报（仅日志）**：web 页面用 `window.__ZCODE_WEB_BUILD__.builtAt` 作为 `build` 查询参数附加到 `/ws` 连接 URL（`/ws?build=...`）；Host 在接入日志记录 `clientBuild=<值>`（缺失或不符合 `[0-9A-Za-z._:-]{1,40}` 时记 `unknown`，不得原样写入日志）。该参数只用于核实产物是否送达设备，不参与鉴权、状态或路由；缺失时行为与改动前一致。

## 接口

- 服务：`packages/services/src/mobile-remote-control/mobileRemoteControl.ts` 定义 `MobileRemoteControlStatus`（含 `enabled`）、`MobileRemoteControlPersistedState` 与 `IMobileRemoteControlService`（`getStatus` / `start` / `stop` / `resetToken` / `onDidChangeStatus`），`createServiceDescriptor` 同名合并。
- 频道：`packages/shared/src/channels.ts` 的 `ServiceChannels.MobileRemoteControl`。
- 纯逻辑：`packages/services/src/mobile-remote-control/lanAccess.ts` 导出 `createAccessToken()`、`pickFreePort()`、`listLanAddresses()`、`detectEgressAddress()`（默认路由探测，UDP connect 不发包）、`rankAddresses()`（把探测到的地址排到首位）、`listLanAddressesPrioritized()`（枚举 + 探测 + 排序的组合入口，可注入接口表与探测结果测试）、`buildAccessUrl()`、`buildLanAccessView()`，与 RPC、Electron 无关，可直接 `node:test` 覆盖。`lanUrls` 语义：**全部候选的完整链接（含 token），按连通概率排序**，第一项与 `accessUrl` 同地址。
- 落盘：`packages/services/src/mobile-remote-control/mobileRemoteControlStateStore.ts`，默认文件 `{dataBaseDir}/.zcode/v2/mobile-remote-control.json`，内容 `{ version: 3, enabled, port?, token?, publicEnabled?, publicProvider?, publicSubdomain?, preferredAddress?, defaultPublicProvider?, cloudflareNamedToken?, cloudflarePublicUrl? }`（读取兼容 v1/v2，缺省字段等价于尚未配置；写入统一 v3）；文件缺失或损坏等价于"从未开启"，写盘串行化 + 原子写。单独一个文件而不是塞进 `setting.json`：token、named connector token 都是可直接访问桌面 Host 的凭据，不该跟着会导出/迁移的通用配置走。
- 浏览器凭据：共享 HTTP 鉴权在首次验证时设置一年期 `zcode_lite_token` HttpOnly Cookie；Cookie 不是 Host 状态，也不进入 `mobile-remote-control.json`，具体期限、撤销和负面边界见 `web-lite-token-auth.md`。
- 复用点：`packages/services/src/collection.ts` 的 `exposeOnChannelServer` 新增 `excludeChannelNames` 选项；`packages/server/src/http.ts` 抽出 `createLanHttpServer`，`createHttpServer` 基于它实现，保证静态服务与鉴权只有一条实现路径。
- 产物根：Host 环境变量 `ZCODE_MOBILE_WEB_ROOT`，由 main 进程在启动 Host 时注入。解析顺序（`desktopRuntimeEnv.ts` 的 `resolveBundledMobileWebRoot`，命中即止）：打包态 `resources/mobile-web`；开发态按产物位置定位的 `<repo>/packages/web/dist`；cwd 兜底 `<cwd>/packages/web/dist` 与 `<cwd>/../web/dist`。都要求目录内有 `index.html`，否则不注入该变量，Host 在 `start()` 时报「未找到远程控制页面的 Web 产物」。开发态因此需要先执行一次 `pnpm --filter @zcode/web build`，且该变量在 main 启动时求值，构建后要重启 dev 才会生效。
- 工作区文件下载路由（2026-12）：`packages/desktop/src/host/mobileRemoteFileDownload.ts` 经 `createLanHttpServer` 的 `configureApp`（桌面端首次使用该钩子，位于 token 中间件之后、静态 fallback 之前）注册 `POST /api/host-file/download-ticket` 与 `GET /api/host-file/download`；路径常量与请求/响应类型统一定义在 `packages/shared/src/hostFileDownload.ts`，桌面端与网页端共用，不手写格式。
  - **ticket 内存表**：`ticketId → { realpath, name, sizeBytes, expiresAt }`，TTL 30 分钟，LRU 上限 64，签发与取用时清理过期；换票时即 `stat` + `realpath` 锁定路径，下载只发锁定路径的当前内容。表存活于监听闭包内：`stop()`、`resetToken()` 或端口重建监听时随之作废。
  - **换票**：仅接受网页端预览打开（聊天链接来源）的请求；拒绝携带 `workspaceRemoteSessionId` 的请求（远程工作区文件不在本机，明确报不支持）；请求凭 Cookie 鉴权，与其它 `/api/*` 一致。
  - **下载**：ticket 模式查表校验过期；workspace 模式校验 `workspacePath` 属于本机已注册工作区（防止传 `/` 等任意目录绕过）且文件 `realpath` 包含于工作区内（resolve + realpath 防穿越）。流式发送（`Readable.toWeb(createReadStream(...))`），响应头固定 `Content-Type: application/octet-stream`、`Content-Disposition: attachment`（RFC 5987 `filename*` 转义并去除文件名中的控制字符）、`X-Content-Type-Options: nosniff`、`Cache-Control: no-store` 与 stat 得到的 `Content-Length`；v1 不做 Range/断点续传。
  - **日志**：换票与下载经 Host 注入 logger 记 info（事件、字节数、结果），不落完整路径与文件内容。
- 手机互联视频拉流路由（2026-12）：`packages/desktop/src/host/phoneConnectVideoHttp.ts` 经同一个 `configureApp` 注册 `GET /api/phone-connect/stream`（token 中间件之后、静态 fallback 之前），凭页面 Cookie 鉴权；响应为独立长连接的二进制帧流（流信息 + 画面 AU 帧，格式见 [`phone-connect-video-channel.md`](./phone-connect-video-channel.md)）。路由为每个请求创建独立视频会话并登记一条手机画面订阅；请求取消/断开、远控停止、令牌轮换或监听重建时结束活动响应并释放订阅。活动会话表存活于监听闭包内，随监听重建作废；无可用手机互联服务时返回 404。WebRTC 直连成功时浏览器改走视频专用数据通道，本路由作为回退通道。
- 浏览器画面拉流路由（2026-12）：同一 `configureApp` 注册 `GET /api/browser-use/stream?target=<标签标识>`，鉴权、响应头、会话与回收语义与手机拉流路由一致；目标标签缺省时由桌面端选最近被 AI 操作的标签，目标不存在返回 404。帧格式与会话机制共用，规则见 [`browser-use-preview-stream.md`](./browser-use-preview-stream.md)。

## 已知限制

本检出**没有 E2E 基建**（没有 playwright/vitest 配置，也没有 E2E 目录），交互部分不承诺 E2E 覆盖，改由下面的手动验收场景覆盖；`packages/ui`、`packages/desktop` 现有的 `test` 脚本基于 `node:test`，单测只覆盖可脱离 Electron 运行的纯逻辑、落盘状态机、HTTP/WS 行为与源码结构断言。

## 验收场景

1. 桌面 App 左栏底栏点「更多」：菜单第一项为远程控制；进入 Web 端或远程 workspace 时该项不出现，「更多」格子仍在。
2. 点击该项 → 弹窗未开启态只有一张入口卡与「开启远程控制」按钮；开启后标题行出现「已开启 · 0 台设备」状态条，局域网 tab 展示二维码与主链接（默认单行省略、可展开完整 token），复制按钮能复制完整地址；此后「更多」触发器变为橙色。
3. 远端设备（手机或电脑）与桌面同一 Wi-Fi/局域网，扫码或直接打开链接：页面正常加载，展示与桌面相同的工作区与任务列表；在桌面新建/切换任务，远端可见；远端发一条消息，桌面能看到"另一台设备正在发送消息"。
4. 不扫码、直接访问无 token 的 `http://<IP>:<端口>/ws` 或 `/api/server-info` → 401；访问 `http://<IP>:<端口>/?token=<token>` 后 cookie 生效，后续请求正常。
5. 开启状态下关闭窗口再重新打开 App：远控自动恢复监听，端口与 token 与关闭前一致（原链接直接可用，无需重新扫码），入口图标直接是橙色。
6. 点"停止"：链接立即失效（原端口不再可达），远端刷新连不上；再次"开启"仍是同一个端口与同一个 token（同一个链接）。
7. 点「更多 ⋯」→「重置 Token…」：先弹确认框说明"旧链接立即失效"，确认后运行中时新链接与新二维码立即生效，旧链接返回 401、需要重新扫码；未运行时重置后下次开启使用新 token。
8. 未构建 web 产物时开启远控（含重启自动恢复）：弹窗显示明确的构建提示，App 不崩溃，入口仍表示"已启用"以便重试。
9. 网页版顶部入口跟随侧栏状态：**侧栏展开时（无论窗口多宽）**入口留在左上浮层原位、与桌面观感一致，Chat 不出现第二层带子；点浮层里的切换按钮收起侧栏后，入口移到当前视图自己的顶部区域（Chat 是与标题同行的左侧、automations/plugin-store 是与客户端同款 h-12 面包屑带左侧预留的槽位），按钮之间及与标题之间留有正常间距、不叠放，浮层同时消失；再次点该按钮可在原位置重新展开侧栏并恢复浮层——切换按钮的屏幕坐标在两次点击之间不跳。automations / plugin-store 的带子在网页版常驻（与客户端一致），收起/展开只改变槽位里有没有入口，内容与面包屑的位置不发生变化。窄视口下侧栏初始收起，入口直接落在当前视图的顶部区域；点它展开的是覆盖式抽屉，浮层同时回到原位以便再次点按，规则与上面一致。
10. 窄视口（≤768px）的侧栏与 Side Pane 形态：竖屏打开网页版，首屏是单列、会话列占满宽度、看不到侧栏；点浮层切换按钮后侧栏从左滑入覆盖并带遮罩，点遮罩收起；打开 Side Pane 时从右侧覆盖滑入、会话列宽度不变。跨 767px/769px 反复缩放时浏览器 guest 不重载。完整场景见 `workspace-shell-responsive-layout.md`。
11. `pnpm typecheck` 与 `pnpm lint` 通过；新增的 `node --test` 用例通过。
12. 首次扫码或打开带 token 的链接后关闭全部浏览器窗口，再访问同一 Host 的 `/`（不带 token）：无需重新扫码或重新打开链接，页面正常加载并建立 WebSocket；清除站点数据或点击"重置 Token"后按 `web-lite-token-auth.md` 的边界恢复。

# 附录：公网临时链接（隧道 Provider 可选）

## 目标

在既有局域网远控之上，增加一条**用户主动创建**的公网入口：用户点「创建公网链接」→ 选一个隧道 Provider → 桌面端把**同一个**远控服务端口暴露成公网 https 地址。

不依赖官方 relay、不做账号体系、不做配对码。隧道只做端口转发：token、鉴权、会话、附件调度全部复用既有远控服务，隧道不持有任何业务状态。

## 产品规则

### Provider 目录

用户创建公网链接时选择 Provider。Provider 是**并列的三项**，共享同一个服务接口与同一套生命周期语义（起、停、与远控同生共死）；差别在于"怎么把端口暴露出去"与"公网地址从哪来"。

| Provider id        | 名称                     | 用户要准备什么                                         | 域名                                                | 定 位              |
| ------------------ | ------------------------ | ------------------------------------------------------ | --------------------------------------------------- | ------------------ |
| `cloudflare-quick` | Cloudflare 临时隧道      | 什么都不用                                             | 随机 `*.trycloudflare.com`，**每次重建都变**        | 临时应急通道       |
| `localtunnel`      | localtunnel 固定域名隧道 | 什么都不用（可填一个子域名）                           | `https://<子域名>.loca.lt`，**固定不变**            | 长期收藏的入口     |
| `cloudflare-named` | Cloudflare 自建隧道      | 自己的 Cloudflare 账号 + Dashboard 创建的 Tunnel token | 用户在面板 Public Hostname 配置的地址，**完全固定** | 自有域名的长期入口 |

- Provider 目录是**数据**（`PUBLIC_TUNNEL_PROVIDERS`），UI 直接读它渲染下拉；新增 Provider 只改这张表 + 加一个 launcher，不动主流程。
- Provider 差异由目录里的 `requiresSubdomain`（是否需要子域名）、`stableDomain`（域名是否固定）、`requiresToken`（是否需要用户先配置凭据）、`userProvidesUrl`（公网地址是否由用户提供）表达，UI 据此决定表单形态与说明文案。
- `cloudflare-quick` 与 `localtunnel` **不要账号、不要 token、不要本机装任何东西**，取舍是域名能不能固定、链路快不快。`cloudflare-named` 需要用户自己的 Cloudflare 账号，换来的是自有域名与完全固定的公网地址。

### cloudflare-named：用户自己的 Cloudflare Tunnel

`cloudflare-named` 走 Cloudflare Dashboard「Tunnel → 创建隧道」给出的 connector token：桌面端用内置 cloudflared 执行 `cloudflared tunnel run --token <token>`，公网流量从用户自己的隧道进来。公网地址由用户在面板 Public Hostname 里配置（服务指向 `http://127.0.0.1:<远控端口>`），YCode 无法从 stdout 解析它，因此用户必须在设置里同时填写公网地址。

- token 与公网地址都落盘在 `mobile-remote-control.json`（schema v3），不进 settings.json、不进日志。
- 创建公网链接时不需要再填参数：凭据从落盘配置取；未配置完整时 Host 直接报「请先在设置 → 网络里配置」。弹窗公网 tab 在凭据未配齐时不渲染禁用态的「创建公网链接」，而是在一句说明下方给出唯一主按钮「去设置配置」：点击即关闭弹窗并把设置打开到「网络」分区（经设置分区意图直达，不要求用户自己找路径）。Provider 说明只解释隧道本身，不再重复设置路径；弹窗内的未配置提示也只保留一份。设置徽标与弹窗共用同一份"已配置"判定：**token 已保存且公网地址非空**；只保存其中一项仍视为未配置。
- 公网地址只接受 https origin（`https://域名[:端口]`）：必须带域名、协议为 https，且不能包含用户名/密码、路径、查询参数或片段；非法输入在保存时当场报可读错误。从 Cloudflare 面板复制的 Public Hostname 通常是裸域名（如 `ycode.example.com`），未显式写协议时按 `https://` 补齐再校验，显式写了 `http://` 等非 https 协议仍拒绝。归一化去空白、去尾部斜杠并统一为规范 origin。
- **Public Hostname 绑定固定端口**：Cloudflare 面板的 Public Hostname 只能指向一个确定的本地端口，即用户配置的远控固定端口。若固定端口被别的程序占用、本次远控临时让位到其它空闲端口，则不能创建 named 隧道——Host 在启动前报包含「当前端口 / 固定端口」的可读错误，UI 在公网 tab 标明端口漂移并禁用创建。凭据摘要同时显示 Public Hostname 应指向的 `http://127.0.0.1:<固定端口>`。
- 设置里保存新的 token/公网地址或清除凭据、导致 named 凭据发生变化时，若当前公网状态属于 `cloudflare-named`（running / starting / error），Host 立即关闭并清空该状态，避免旧隧道继续以旧配置运行或展示过期错误；其它 Provider 的运行状态不受影响。
- 就绪判定：named 模式连接建立后 cloudflared 会输出 `Registered tunnel connection`（内置二进制版本由 prepare-cloudflared.mjs 固定，输出格式风险可控）；启动阶段进程退出按失败处理（带退出码、原因与最后输出），公网地址不做任何解析。
- **就绪后校验公网地址确实回到本机**：named 连接建立后、发布 running 之前，桌面端从公网地址无 token 请求 `/api/server-info`，必须命中原生远控固定返回的 401 JSON 指纹 `{"error":"Unauthorized"}`。返回其它内容（例如域名已被既有网站/Cloudflare Pages 占用而返回 200 HTML）时立即终止隧道、公网状态置为 error，文案说明返回的不是本机 YCode 并提示到 Cloudflare 面板该 Tunnel 的 Public Hostname 把该域名绑定到本隧道、服务指向 `http://127.0.0.1:<固定端口>`；探测不可达（网络错误或 5xx，重试后仍失败）同样终止隧道并报带检查指引的错误。探测不携带远控 token，避免配置错域名时把凭据交给第三方站点。校验期间用户关闭创建按生命周期代次作废，不发布 running。

### localtunnel 的固定域名

`localtunnel` 是 MIT 开源、免注册的隧道服务：桌面端主动外连到它的服务器，服务器把公网流量原样转回本机端口（TCP 级中继），因此 HTTP 与 WebSocket 升级都天然透传。

- **子域名先到先得**：名字被别人占着时，服务端不会报错，而是**悄悄改分配一个随机名字**。因此桌面端拿到地址后必须比对，拿到的不是用户要的子域名就算失败并报错（"子域名已被占用"），不能把随机地址当固定域名交出去。
- **服务端长期保留名字**：隧道关闭后子域名仍可被再次占用（实测：客户端退出后约 1–2 分钟，同一子域名可重新拿回）。因此成功建立的子域名必须**落盘**（`mobile-remote-control.json` 的 `publicSubdomain`），否则用户收藏的链接下次就变了。
- **只在创建成功后才落盘**：创建前只决定本次候选子域名（用户这次填的 > 上次落盘的 > 自动生成 `ycode-` + 8 位随机字符，去掉 `i/l/o/0/1` 易错字符）。非法、被占用、超时等任何失败都不写落盘值；因此自动生成的重试会拿到新名字，用户显式填写的子域名由输入框保留、重试沿用同一输入。
- 服务端地址有 `https://loca.lt` 与 `https://localtunnel.me` 两个候选，按顺序尝试；只有"连不上"才换下一个，"子域名被占"直接报错。

### 创建与关闭

- 只有远控处于 `running` 时才允许创建公网链接；未开启时按钮禁用并给出提示。理由：隧道转发的目标就是远控服务，远控没开时隧道没有意义。
- **同一时刻最多一个隧道**。`createPublicUrl` 幂等：已有 `running` 隧道时直接返回当前状态，不换地址、不换 Provider。
- **公网开启意图落盘（2026-12）**：隧道进程本身不落盘，但「公网应处于开启状态」这个意图落盘（`publicEnabled` + 实际运行的 `publicProvider`），与局域网恢复构成同一个闭环：
  - 创建成功（`public.state === "running"`）即落盘意图，记录的是实际运行隧道的 Provider（并发去重时可能与请求参数不同）；意图值没变化时不重复写盘。
  - 显式关闭公网链接（`closePublicUrl`）与停止远控（`stop()`）都撤销意图——用户亲手关掉的东西，重启后不该悄悄回来。
  - 窗口销毁（suspend/dispose）与隧道意外退出**不改**意图：前者等下次启动恢复，后者远控还开着，弹窗里重试即可。
  - named 凭据变化（含清除）时，属于 `cloudflare-named` 的公网意图一并撤销：凭据变了需要用户重新创建，不能让下次启动用新凭据悄悄拉起一条用户没确认过的公网入口。
  - 重启自动恢复：监听自动恢复成功后按落盘意图自动重建公网链接（localtunnel 沿用落盘子域名、named 沿用落盘凭据、quick 重新申请临时域名）。token 轮换与端口修改的监听重建走同一条路径，隧道也随之自动重建（公网地址携带新 token）。恢复是异步的，结果经 `public` 增量字段广播；失败只进公网这一段状态（意图保留、局域网照常可用），与手动创建同一套语义。
- 创建过程经过 `starting`：UI 转圈，并在创建按钮旁提供独立的「取消」按钮（经 `closePublicUrl` 立即作废在途创建）；创建是用户可等待、可取消的长操作，不能把「停止远控」「取消」一起锁住。
- 关闭公网链接立即生效：终止隧道，公网地址随即不可达。**关闭远控、窗口销毁、App 退出都会连带终止隧道**——不能让用户关掉 App 后公网入口还活着。
- `cloudflared` 子进程意外退出（用户手动 kill、崩溃）时，公网状态回落为 `stopped`，由 Host 广播。localtunnel 没有子进程：它的客户端会自己重连（服务端掐空闲连接时触发），因此连接短暂中断不改变公网状态，只记录日志。
- **启动失败必须带原因**：cloudflared 启动阶段退出或超时时，错误文本固定为「首行摘要 + 换行 + 最后几行原始输出」。首行摘要包含退出码或超时秒数；识别到已知失败（如 Quick Tunnel 申请被 Cloudflare 限流 429）时把处置建议直接拼进首行；未识别归因时附进程最后一行输出，不能只留一个裸退出码或以冒号结尾把原因藏进折叠区。原始输出同时记入日志。localtunnel 与 named 的失败摘要同样必须给出可读原因（子域名被占、token/隧道不存在等）。

### 创建与关闭不能交叉

公网链接的控制器（`mobileRemoteControlPublicUrl.ts`）是这一段生命周期的**唯一所有者**：起隧道、停隧道、把状态报给宿主，三件事都在它里面，创建与关闭共用同一套规则。宿主（`mobileRemoteControlService.ts`）不自己判隧道状态。

**产品规则**

- **生命周期代次**：每次创建与每次关闭都推进一个代次计数。在途创建只认自己发起时的代次——代次一旦被关闭推进，它的回调就**失效**了：既不能发布 `running`，也不能把迟到的隧道句柄交给宿主，更不能把公网状态改回 `stopped`。
- **关闭先作废，再等待**：关闭的动作顺序固定为「推进代次 → 取消正在进行的隧道启动 → 等这次创建收尾 → 停掉已建立的隧道 → 清空公网状态」。**关闭返回之后不允许还有隧道活着**。
- **迟到的隧道就地回收**：创建过程中隧道才起来、而此时请求已被关闭作废的，句柄由创建方当场停止（终止进程），不交给宿主、不发布 `running`。用户看到的仍然是"没有公网链接"。
- **关闭要等创建收尾**：`stop()` / 窗口销毁都会先收隧道、再收监听。顺序不能反：监听先关、隧道后起，隧道就会转发到一个刚被释放的端口上（该端口随后可能被别的进程占用）。
- **取消要能落地**：关闭时正在进行的隧道启动会被取消（cloudflared 终止子进程、localtunnel 关闭客户端），不等它自己超时（30 秒）。取消后创建按失败收尾，但**不发布错误**——这次请求已经被关闭作废了，报错等于复活一条用户已经关掉的公网链接。
- **关闭过程中的新创建排在关闭之后**：不与关闭交叉。排到后面执行时读取的是**当时的**远控状态：远控已经停了就直接报「请先开启远程控制」，不去起一条指向死端口的隧道。
- **过期回调不碰当前隧道**：隧道进程意外退出的回调同样受代次约束。过期的回调不会把**当前**那条隧道的状态改成 `stopped`，也不会清掉当前句柄。

### 链接语义

- 公网链接 = `https://<公网域名>/?token=<现有远控 token>`，与局域网链接**共用同一个 token**。
- 因此 token 的作用域从"局域网"扩大到"公网"。UI 必须把它当敏感信息处理：复制按钮旁明确提示"等同于访问你电脑的凭据"。
- **Quick 的域名每次重建都会变**，UI 必须说明这一点，避免用户按"固定链接"的预期去收藏。
- **localtunnel 的子域名固定**，且会落盘：关掉再开远控、乃至重启 App，公网地址都还是同一个（前提是这个名字没被别人抢走）。

### 隧道目标

隧道一律指向 `http://127.0.0.1:<远控端口>`（localtunnel 是直接连本机端口），不指向 `0.0.0.0`。远控服务绑的是全部网卡，隧道只把本机这一份服务经 HTTPS 暴露出去。

### 与远控状态的关系

公网状态是 `MobileRemoteControlStatus` 上的**一个增量字段**，不是独立状态轴：`public.state === "running"` 只能出现在 `state === "running"`；远控停止、暂停、窗口销毁会清空 `public`。对 stopped 状态直接调用 `createPublicUrl` 只在该增量字段上报 error（不改变远控 `state`，下次启动前清空），因此不变式是单向的，不能写成 `public` 存在 ⟺ `state === "running"`。独立状态轴会产生"隧道 running 但服务 stopped"的非法组合。

## 状态所有者与事件顺序

```
UI（MobileRemoteControlDialog 的「公网链接」区块）
  └─ useMobileRemoteControl()  ── RPC ──▶ IMobileRemoteControlService (Host)
                                              │ 运行时状态的唯一所有者
                                              ├─ createPublicUrl({provider, subdomain?, token?, publicUrl?})
                                              │     1. 校验 state === "running"、provider 参数完整
                                              │     2. localtunnel：定候选子域名（用户填 > 落盘 > 生成），先不落盘
                                              │        cloudflare-named：凭据从落盘配置取（未配置完整 → error）；
                                              │        校验当前监听端口 === 固定端口（漂移 → error）
                                              │     3. publish(public = {provider, state:"starting"})
                                              │     4. cloudflare-quick：解析 cloudflared 路径（缺失 → public = error）
                                              │     5. cloudflare-quick：spawn cloudflared，解析 stdout + stderr 里的
                                              │        https://<词>.trycloudflare.com
                                              │        localtunnel：连客户端，等 'url' 事件，再比对子域名
                                              │     6. 成功 → 代次仍有效？localtunnel 且地址命中候选 → 落盘 publicSubdomain；
                                              │        publish(public = {provider, state:"running", url})
                                              │        → 落盘公网意图（publicEnabled + 实际 Provider）
                                              │        代次已作废 → 停止迟到的句柄，不发布、不落盘
                                              │        失败/超时 → 回收隧道 → publish(public = error)，不改落盘子域名
                                              ├─ closePublicUrl()
                                              │     1. 推进生命周期代次（在途创建立即失效）
                                              │     2. 取消正在进行的隧道启动，等这次创建收尾
                                              │     3. 终止隧道（cloudflared：SIGTERM → 宽限 → SIGKILL；
                                              │        localtunnel：关闭客户端，断开全部转发连接）
                                              │     4. publish(public = undefined)
                                              │     5. 撤销公网意图（publicEnabled = false）
                                              ├─ updateConfig(patch)
                                              │     1. 契约校验（端口范围、named 凭据配对、https origin）
                                              │     2. 落盘（v3）
                                              │     3. named 凭据实际变化且当前 public.provider === "cloudflare-named"
                                              │        → 关闭并清空该公网状态；公网意图属于 named 时一并撤销
                                              │     4. 端口变化且 running：closeListener() + start(同 token 同 workspace)
                                              │     5. publish 带 config 快照
                                              └─ stop() / suspend() / dispose()
                                                    → 经 closeListener() 连带终止隧道
                                              监听重建成功后（start/resume/重建共用 doStart 尾部）
                                                    → restorePublicUrlIfEnabled()：意图开启且无在途隧道时
                                                      按落盘 Provider 自动 createPublicUrl
```

- 不变式：`public.state === "running"` ⟹ 远控 `state === "running"`；同一时刻最多一个隧道；**关闭返回后没有隧道存活**；`public` 可能在远控 stopped 时保留一次创建调用产生的 error（下次启动前清空）；公网意图只有创建成功、显式关闭、停止远控、named 凭据变更四个变更入口，隧道意外退出与窗口销毁都不动它。
- UI 不持有公网状态：全部经 `onDidChangeStatus` 事件回流。

## 接口

- 契约：`packages/services/src/mobile-remote-control/publicTunnel.ts` 定义 `PublicTunnelProviderId`、`PUBLIC_TUNNEL_PROVIDERS`、`PublicTunnelCreateParams`、`PublicTunnelStatus`，以及纯函数 `parseQuickTunnelUrl()`、`buildTunnelArgs()`、`buildNamedTunnelArgs()`、`normalizeLocaltunnelSubdomain()`、`generateLocaltunnelSubdomain()`、`buildLocaltunnelOptions()`、`isExpectedLocaltunnelUrl()`、`validatePublicTunnelParams()`、`validatePublicTunnelPort()`（named 固定端口漂移校验）、`isNamedPublicTunnelConfigured()`（token 与公网地址完整性判定，设置徽标与弹窗共用）、`validateNamedPublicUrl()`、`describeQuickTunnelFailure()`。与 RPC、Electron 无关，可直接 `node:test` 覆盖。
- 服务：`IMobileRemoteControlService` 提供 `createPublicUrl(params)`、`closePublicUrl()` 与 `updateConfig(patch)`；`MobileRemoteControlStatus` 增加 `public?: PublicTunnelStatus` 与 `config` 快照（端口、首选地址、默认服务商、named 凭据是否已配置与公网地址——**token 原文不回流 UI**，只回 `cloudflareNamedTokenSet` 布尔）。`updateConfig` 是高级配置的唯一命令入口：UI 不走全局 settings patch，凭据因此不经过 settings.json 的读写链路。
- 落盘：`MobileRemoteControlPersistedState` 增加 `publicEnabled?`、`publicProvider?`、`publicSubdomain?`、`preferredAddress?`、`defaultPublicProvider?`、`cloudflareNamedToken?`、`cloudflarePublicUrl?`；`mobile-remote-control.json` 的 schema 升到 **version 3**（公网意图是 v3 内追加的可选字段），读时兼容 version 1/2（缺省字段等价于"还没配置过"），写时一律写 version 3。
- 桌面端：
  - `packages/desktop/src/host/publicTunnelTypes.ts`：`PublicTunnelHandle`、`PublicTunnelLogger`（两个 launcher 的公共形状）。
  - `packages/desktop/src/host/publicTunnelCloudflared.ts`：spawn cloudflared、解析输出、终止子进程；接受 `AbortSignal`，取消时终止子进程并让启动失败；失败文本按「首行摘要 + 换行 + 原始输出」组装。
  - `packages/desktop/src/host/publicTunnelLocaltunnel.ts`：起 localtunnel 客户端、等 `url` 事件、比对子域名、关闭客户端；接受 `AbortSignal`，取消时关闭客户端并让启动失败。
  - `packages/desktop/src/host/mobileRemoteControlPublicUrl.ts`：Provider 分派与生命周期（起、停、状态回报）；**生命周期代次、作废与排队都在这里**，宿主不另写一份判断；启动 named 前用 `validatePublicTunnelPort` 拦住端口漂移。
  - `packages/desktop/src/host/mobileRemoteControlService.ts`：子域名候选的决定与成功后的落盘（落盘状态的唯一所有者在这里）；公网意图的落盘与撤销也在这里；named 凭据变更时关闭当前 named 公网状态并撤销 named 公网意图；监听重建成功后按意图自动恢复公网链接。
- 二进制：`packages/desktop/scripts/prepare-cloudflared.mjs` 沿用 `prepare-cli-proxy.mjs` 的下载 + sha256 校验 + 解压 + macOS ad-hoc 签名 + `VERSION` 标记范式，产物在 `bundled-tools/<platform-key>/cloudflared/`；`electron-builder.config.js` 的 `extraResources` 收录，打包期缺资产即失败；运行时由 `desktopRuntimeEnv.ts` 的 `resolveBundledRuntimeToolBinaryPath` 解析。localtunnel 不需要任何本地二进制。
- **下载策略（cloudflared 与 CLI Proxy 共用一套实现）**：由 `packages/desktop/scripts/release-download.mjs` 统一承担，两个准备脚本不再各写一份下载逻辑。
  - **代理来源（按优先级）**：显式代理环境变量（`http_proxy`/`https_proxy`/`HTTP_PROXY`/`HTTPS_PROXY`）→ 应用代理配置（`ZCODE_APP_HTTP_PROXY`/`ZCODE_SYSTEM_HTTP_PROXY`）→ 本机系统代理设置（Windows 注册表 `Internet Settings`、macOS `scutil --proxy`）→ 本机常见代理端口探测（`127.0.0.1` 上的 7890/7897/10809/1080/8888/8118/10808）。**使用者在系统里挂着代理客户端即可，构建期下载不需要额外配置任何环境变量**（本仓库不要求也不修改使用者的系统代理设置）。
  - **下载通道（按顺序）**：代理 curl（`--proxy`）→ 直连 curl（`--noproxy "*"` 屏蔽 curl 自读环境变量）→ 直连 Node `fetch`（带重试与退避）。任一通道成功即算完成；代理通道失败也继续试直连，避免"配了代理但代理没开"卡死构建。
  - **curl 参数**：`--retry-all-errors`/`--retry-delay`/`--connect-timeout` 按本机 curl 能力探测后再拼装，兼容精简版 curl。
  - **失败语义**：全部通道失败时**抛中文错误并中断构建**，错误信息写明用过的通道与"直连 GitHub 被拒时设置代理环境变量"的处置办法，**不得以未捕获异常堆栈的形式失败**。
  - **凭据不得进入日志（2026-10-22 修复）**：代理地址允许带 userinfo（`http://user:password@host:port`），构建失败时错误信息**不得原样打印代理地址**，否则凭据会随 CI / 共享构建机日志泄露。输出前统一去掉 userinfo（只保留协议与 host:port），拼装错误文案时还要把通道失败原因里出现的代理地址或 userinfo 片段一并擦除。代理**来源**与**失败原因**照旧保留，不改变代理选择、认证与下载行为。
  - 依据：GitHub 直连在部分网络环境会被重置（实测 `ECONNRESET`/`UND_ERR_CONNECT_TIMEOUT`），单次无重试的 fetch 不足以判定"下载不到"。
- 依赖：`packages/desktop` 依赖 `localtunnel@2.0.2`（MIT）。它上游的 `axios@0.21.4` 有已知 CVE，根 `pnpm.overrides` 统一顶到 `^1.13.6`（与该客户端的用法兼容，已实测）。
- 心跳：`packages/rpc` 的 `SocketProtocol.sendKeepAlive()` 发零负载 KeepAlive 帧；`packages/client` 的 WebSocket 连接在握手完成后每 20 秒发一次。对端 `SocketProtocol` 会丢弃非 Regular 帧，`PersistentProtocol` 已识别 KeepAlive，两端都不需要额外改动。

## 已知限制

- **Quick Tunnel 无 SLA**，且实测：网络中断 10–15 分钟后 Cloudflare 会删除该 quick tunnel 的服务端注册记录，域名**永久**失效，而 `cloudflared` 进程还在原地无限重试（"假在线"）。因此 Quick 只能定位成"临时应急通道"，不能承诺稳定。
- **Quick Tunnel 申请会被限流**（2026-11-30 实测）：向 trycloudflare.com 申请临时域名时，Cloudflare 按来源地址限流，返回 `quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed`，`cloudflared` 重试无果后自行退出（exit code 1）。同一出口地址短时间内反复创建/关闭公网链接、或共享出口上他人申请频繁时容易撞上；链路本身（QUIC/TCP/API 连通性预检）可以全部正常。属于偶发，稍后重试通常即可成功。
- **localtunnel 无 SLA**：公益服务，没有可用性承诺。
- **localtunnel 的子域名是抢占式的**：名字在保留期内被抢走时，本次创建会明确失败（不会悄悄换成随机域名）；抢走后旧链接会指向别人的隧道，需要换一个子域名。
- **localtunnel 链路慢**：实测单请求 ttfb 约 3–4 秒、TLS 握手 2–5 秒，且服务端限 `max_conn_count = 2`——页面资源会排队加载，手机端首屏可能明显慢于局域网直连；偶发 502。
- **约 120 秒的空闲断连**：隧道服务端会掐掉长时间没有流量的连接。应用层心跳（20 秒一次）已能覆盖手机端在线时的情形；但手机切后台、页面被浏览器冻结时定时器会被挂起，心跳停摆，连接仍可能被掐断，此时手机回到前台需要刷新页面。
- **公网可达性未验证**：两个 Provider 的公网域名在部分网络环境（含中国大陆）的可达性需要真机实测。这是本方案最大的不确定项。
- **Cookie 缺 `Secure` 属性**：`packages/server/src/http.ts` 的 `setLiteTokenCookie` 未设 `Secure`。走 HTTPS 公网隧道时该属性应当补上；本次不改鉴权实现，仅在此登记为待办。
- **静态首页匿名可访问**：`isTokenProtectedPath` 只保护 `/ws` 与 `/api/*`。局域网场景可接受，公网暴露前应收紧；本次不改，仅登记为待办。
- **视频拉流入口无独立凭证**：`/api/phone-connect/stream` 与 `/api/browser-use/stream` 复用远控 Cookie 鉴权，不再签发 ticket；与远控页面同 origin，不单独控制单条流的权限。

## 验收场景

13. 开启远控后，弹窗出现「局域网 / 公网」两个 tab；切到「公网」tab 显示 Provider 下拉（默认选中「Cloudflare 临时隧道」）与「创建公网链接」按钮。
14. 远控未开启时，「创建公网链接」按钮禁用并提示先开启远控。
15. 选 Quick 点创建：按钮转圈，几秒内自动切到公网运行视图，出现 `https://<随机词>.trycloudflare.com/?token=<token>` 与二维码；复制按钮能复制完整链接。
16. 下拉有三项：Cloudflare 临时隧道、localtunnel 固定域名隧道、Cloudflare 自建隧道；选 localtunnel 时展开「公网子域名」输入框，选自建隧道时不展开子域名、显示凭据摘要（已配置的公网地址，或"未配置"提示）。
17. 选 localtunnel、留空子域名点创建：出现 `https://ycode-<随机>.loca.lt/?token=<token>` 与二维码；子域名已落盘。
18. 选 localtunnel、填一个**已被占用**的子域名点创建：明确报错"子域名已被占用"，不给出随机地址。
19. 选 localtunnel、填非法子域名（如含大写或下划线）：本地直接拦下并提示，不发起创建。
20. 关掉公网链接再重新创建 localtunnel：子域名与链接与上次一致。
21. 点「关闭公网链接」：隧道终止，公网地址立即不可达，弹窗回到未创建状态。
22. 远控处于 running 时点「停止」：隧道一并终止，公网地址不可达。
23. 关闭窗口 / 退出 App：隧道一并终止（用 `ps` 确认无遗留 `cloudflared` 子进程）。
24. 隧道启动失败（cloudflared 缺失或参数错误）：公网 tab 显示完整人话摘要（不以冒号结尾把原因藏起来）、可折叠的原始日志、「重试」以及当前可用的替代 Provider 按钮（「改用 <Provider 名称>」）；**不影响**远控本身仍然 running，局域网 tab 照常可用。切换 Provider 后旧错误隐藏，切回仍可见。
25. 已 running 时重复点创建：不换地址、不起第二个隧道。
26. `pnpm typecheck` 与 `pnpm lint` 通过；新增的 `node --test` 用例通过。
27. 真机：手机用蜂窝网络（非同一 Wi-Fi）打开公网链接，页面正常加载、任务列表与桌面一致；关闭公网链接后同一链接不可达。
28. 隧道还在 `starting` 时点「停止」远控：停止**立即返回**（不等隧道启动超时），公网状态清空，隧道进程随之消失（用 `ps` 确认无遗留 `cloudflared` 子进程）；之后不会出现"停止后公网链接又活了"。
29. 隧道还在 `starting` 时关闭公网链接：同上——关闭返回后没有隧道存活，迟到到达的隧道启动结果被回收，不发布 `running`。
30. 关闭正在进行时再次点「创建公网链接」：这次创建排在关闭之后执行，不与关闭交叉；远控已停时它报「请先开启远程控制」，不会起一条指向死端口的隧道。
31. 隧道启动阶段进程自行退出（如 Cloudflare 限流 429）：错误首行摘要包含退出码与识别出的限流处置建议（「稍后再试」），原始输出折叠在「查看原始日志」里且已记入 Host 日志；不会被摘要截成只剩「隧道进程已退出（code=1）：」。
32. 多网卡机器（存在 WSL/Hyper-V/Docker 虚拟网卡）上开启远控：主链接与二维码使用承担默认路由的网卡地址（而不是字符串排序恰好靠前的 `172.*` 虚拟网卡）；「其他可用地址」不含主链接，且每条均为含 token 的完整链接、带独立复制按钮，复制后可直接打开，不需要用户手工拼令牌。
33. 运行态弹窗主链接默认单行省略；点「展开完整链接」能看到含 token 的完整地址，「其他网卡地址（N）」默认折叠、展开后逐条完整并独立复制。
34. 公网 Quick 被限流 429 时：首行摘要直接显示"Cloudflare 拒绝了本次临时域名申请…请稍后再试"级别的处置建议，原始日志收在「查看原始日志」折叠区里；点「重试」用相同参数重新创建；点「改用 localtunnel 固定域名隧道」切到 localtunnel 表单并隐藏 Quick 错误，切回 Quick 时 Quick 错误重新可见；若已配置完整 named 凭据，错误区同时提供「改用 Cloudflare 自建隧道」。Provider 已是 localtunnel 时不再提供「改用 localtunnel 固定域名隧道」。
35. 「设置 → 网络」分区底部出现「远程控制」分组（Web 端不渲染）：固定端口、首选网卡地址、默认隧道服务商、自建 Cloudflare Tunnel（token + 公网地址）四行；token 输入框为密码态且不回显已保存的原文；只有 token 与公网地址都保存时徽标才显示"已配置"，保存成功后 token 输入框立即清空；点击「清除配置」同时清除已保存的 token 与公网地址并回到"未配置"。
36. 运行中修改固定端口并保存：先弹确认框说明"重建监听、断开已连接设备并关闭当前公网链接"，确认后监听按同 token 在新端口重建，旧端口与旧公网链接均不可达；需要时在新端口上重新创建公网链接。未运行时保存后下次开启生效；清空固定端口后保存表示下次开启重新选定。
37. 设置里把首选网卡地址配成某块网卡的 IPv4 后开启远控：主链接与二维码用该地址（不依赖默认路由探测）；配一个不存在的地址时静默退回探测结果；清空保存后恢复自动探测。
38. 设置里填入 Cloudflare Dashboard 的 Tunnel token 与面板 Public Hostname 公网地址后，弹窗公网 tab 选「Cloudflare 自建隧道」点创建：隧道以 `tunnel run --token` 建立，公网地址就是用户填的那条（拼上 `?token=<远控token>`）；只填 token 或只填地址时弹窗视为未配置，主按钮为「去设置配置」（不出现禁用的创建按钮），点击后弹窗关闭并直接打开设置 → 网络分区；凭据摘要显示 Public Hostname 应指向的固定端口地址。
39. named tunnel 启动失败（token 撤销、隧道不存在等）：公网 tab 首行摘要带退出码与进程最后一行原因（如 tunnel not found），原始输出收在折叠区，远控本身不受影响，局域网照常可用；设置里修改 named 凭据或清除配置时，当前属于 `cloudflare-named` 的公网状态（running/starting/error）立即关闭并清空，其它 Provider 不受影响。
40. 创建公网链接期间（`starting`）：创建按钮转圈并出现独立「取消」按钮，点击取消经 `closePublicUrl` 立即作废在途创建并清空公网状态，不用等 30/60 秒超时；「停止远程控制」在创建期间同样可点并立即取消创建。
41. 固定端口被占用、远控本次临时使用其它端口时：在公网 tab 选「Cloudflare 自建隧道」会显示端口漂移提示（当前端口与固定端口不一致）并禁用创建；直接 RPC 调用也被 Host 以包含当前端口与固定端口的可读错误拦下，不起隧道；Cloudflare 临时隧道与 localtunnel 仍可正常创建。
42. localtunnel 子域名落盘时机：填一个已被占用的子域名创建失败后，落盘状态里不写入该子域名；留空自动生成创建失败同样不落盘，下一次重试自动生成新的候选；创建成功后才落盘，关闭再创建或重启后沿用成功落盘值。刷新重开弹窗不残留失败前的候选。
43. 设置里填写的 named 公网地址包含路径、查询参数、片段或用户名密码（如 `https://rme.example.com/path?x=1`、`https://user:pass@rme.example.com`）时当场报可读错误且不保存；只填 `https://rme.example.com/` 时归一化为 `https://rme.example.com` 并保存成功；直接粘贴面板的裸域名 `ycode.casing-ai.com`（或带端口的裸域名）时按 `https://` 补齐、校验通过并归一化为 `https://ycode.casing-ai.com` 保存；显式写 `http://ycode.casing-ai.com` 仍当场报必须是 https 的错误。
44. named 隧道就绪后公网地址访问 `/api/server-info` 返回的不是本机 YCode 的 401 JSON 指纹（例如域名已被既有网站占用返回 200 HTML）：创建失败、隧道被终止、公网状态为 error，错误文案明确说明「返回的不是本机 YCode」并给出 Cloudflare Public Hostname 绑定与 `http://127.0.0.1:<固定端口>` 指引；探测期间关闭创建则回收隧道且不发布 running；公网地址确实回到本机时照常 running。
45. 公网意图自动恢复闭环（2026-12）：创建公网链接成功 → 退出 App → 重新打开：远控自动恢复监听的同时公网链接也自动重建，localtunnel/named 的公网地址与退出前一致（子域名与凭据沿用落盘值），无需手动重新创建；点「关闭公网链接」或点「停止」远控后再重启 App：公网链接不再自动出现。
46. 公网自动恢复失败不影响局域网：named 凭据未配置（或配置被清）时重启 App，远控照常自动恢复、局域网 tab 可用，公网 tab 显示「尚未配置」的可读错误且提供「去设置配置」入口；落盘意图保留，凭据补齐并重启（或在弹窗重试）后公网链接恢复。
47. token 轮换或运行中修改固定端口导致监听重建时：公网隧道随之自动重建，公网地址携带新 token（localtunnel 子域名不变）；重建期间公网状态短暂清空后回到 running，不需要用户手动干预。

## 验收场景：工作区文件下载（2026-12）

手机/网页端需要真机；服务端行为已有 `node --test` 覆盖（`packages/desktop/test/mobileRemoteFileDownload.test.ts`）。

1. 手机打开远控页面，在聊天里点 AI 发的工作区内文件链接（如 APK）→ 预览打开且 "..." 菜单出现「下载」；点击后手机浏览器原生下载，文件名与磁盘一致，大文件流式不卡页面。
2. 点 AI 发的**工作区外**文件链接 → 同样可下载；用电脑浏览器或其他手段直接拼 `GET /api/host-file/download?workspacePath=<已注册工作区>&path=<工作区外路径>` → 被拒（越界）。
3. 伪造 ticket、过期 ticket、未知 ticket → 下载请求被拒；预览持票超过有效期一半后再点「下载」会自动换新票，正常下载。
4. 文件树里浏览工作区内的文件 → 文件视图预览可「下载」；浏览工作区外路径（经其它入口打开）→ 不出现「下载」。
5. 手动把带 `workspaceRemoteSessionId` 的预览（远程工作区文件）打开 → 无「下载」入口；直接调换票接口也被拒。
6. 「重置 Token」或停止远控后，旧 ticket 与旧下载 URL 立即失效；无 Cookie 的请求一律 401。
