# 手机互联视频独立通道

## 目标与范围

手机互联（phone-connect）的实时预览画面不再混在远控的控制与业务数据里：浏览器端通过独立视频通道取画面，WebSocket / WebRTC 的普通数据通道只承载控制、状态与业务调用。

视频有两种传输方式，按可用性选择：

1. **独立 HTTP 拉流**：桌面端远控服务提供一个受现有 Cookie 鉴权保护的长连接拉流入口，浏览器用单独的 HTTP 请求持续接收画面。
2. **WebRTC 视频专用数据通道**：浏览器与桌面端建立 WebRTC 直连时，使用一条与普通业务数据分开的可靠有序二进制数据通道承载画面；直连不可用、失败或断开时回退独立 HTTP 拉流。

桌面应用本地窗口的预览仍走本地进程内通道（原有 `onVideo` 事件），直接解码 WFD 原始分辨率画面（不压缩、不缩小、不做视频编码），并按每秒最多 6 次刷新画布，不绕到 HTTP；本规格约束的是远端浏览器（局域网或公网远控页面）与桌面 Host 之间的视频路径。

> **用户明确要求（2026-12-31）**：AI 与桌面 PC 看到的画面必须是手机原始分辨率、不压缩；**Web 端是唯一允许压缩的地方**，分辨率/码率/帧率/编码等串流参数只作用于 Web 端视频通道，绝不影响 AI 与桌面 PC 预览；桌面 PC 本地预览必须按 6 帧每秒显示（原始流解码后限制画布刷新频率，不做视频编码），压缩设置面板只在 Web 端手机预览界面提供。来源会话 `sess_a3034237-f63d-4319-8104-bed76faf7c50`（2026-12-29）与 `sess_88eb8374-e1a5-4a86-8cb2-e4587daf7220`（2026-12-31，第 132、136 条消息）；要改本条须先与用户单独确认。详见 [`phone-connect-mirror-plugin.md`](./phone-connect-mirror-plugin.md)「用户已确认的画面分辨率与压缩决策」。

手机与 daemon 之间仍是 WFD 原始编码流（固定由手机按当前原始显示分辨率编码，不改手机编码与关键帧策略、不引入媒体权限或媒体轨道）；Web 视频通道传输的是桌面渲染进程按 Web 目标参数再编码的压缩流（默认 360×800、码率自动、编码自动、帧率 6，帧率范围 1～60）。

> **2026-12-31 更新**：WFD 源流自身的**码率上限**现为 daemon 会话参数——默认 4 Mbps、AI 可调 1～8 Mbps、重连生效、租约离开沙盒 client 恢复默认（见 [`phone-connect-mirror-plugin.md`](./phone-connect-mirror-plugin.md)「用户已确认的流码率与传输决策」）。分辨率与关键帧策略语义不变，WFD 流始终原始分辨率；Web 压缩目标依旧独立，仅作用于 Web 编码器。

帧信封、流信息/控制帧格式、关键帧闸门与视频会话机制是通用设施：浏览器操控的画面预览流（`browser-use-preview-stream.md`）共用同一套实现，仅在目标选择与编码上不同。

## 产品规则

- 远端浏览器不再从远控的普通业务通道接收视频帧：Host 对远端 attachment 隐藏手机互联的 `onVideo` 事件订阅；桌面本地 attachment 保持原有 `onVideo`。控制方法、状态快照与 `requestIdr` 仍走原 RPC 通道。
- HTTP 拉流入口为 `GET /api/phone-connect/stream`，位于既有 `/api/*` 鉴权中间件之后，凭页面 Cookie 访问；不要求 URL 携带主 token，不新增凭据、配置项或开关。
- 视频帧格式统一为二进制信封：`[kind u8][flags u8][seq u64 LE][len u32 BE][payload]`，长度最多 4 GiB；帧类型 `kind=1` 为视频 AU（`flags bit0` 表示关键帧），`kind=2` 为流信息 JSON（`{codec,width,height}`），`kind=3` 为控制 JSON（仅 WebRTC 视频通道的浏览器到桌面端方向，`{op:"subscribe"}` / `{op:"unsubscribe"}`），`kind=4` 为事件 JSON（仅 daemon → 桌面 Host watcher 方向，AI 指针与注入动作广播，见 [`phone-connect-mirror-plugin.md`](./phone-connect-mirror-plugin.md)「指针与叠层」）。HTTP 拉流响应体只包含 `kind=2` 与 `kind=1`。
- kind=4 事件帧是瞬时广播，不进任何 Web 视频通道：daemon 在注入动作与指针移动时向事件队列写一条 JSON（有界、满丢最旧），watcher 每轮排空后逐条写出；事件不重放（新连接/重连从未来事件开始），会话结束随流状态一并清空。桌面 Host 解析后经手机互联服务的 `onPointerEvent` RPC 事件下发（远端浏览器同走 RPC 事件，不从 HTTP 拉流 / WebRTC 视频数据通道接收），解析失败的帧静默忽略。
- Web 压缩来源：远端视频会话只消费桌面 Host 持有的 **Web 压缩流**（由桌面渲染进程 WebCodecs 编码后回传 Host 分发），不直接消费手机 WFD 原始 AU。仅在存在远端 Web 视频会话订阅且 WFD 原始流就绪时，Host 通过 `onWebEncoderControl` 通知桌面渲染进程启动 Web 编码（`running:true`，携带目标参数与原始流信息）；订阅归零或原始流停止时通知停止（`running:false`）。编码目标参数归桌面 Host 所有（默认 360×800、码率自动、编码自动、帧率 6；分辨率 `0×0` 表示保持原始分辨率；帧率 1～60），本次观看期间修改目标只重配编码器并重新发流信息/等关键帧，不影响 WFD 原始流、AI 截图与桌面 PC 预览。Web 编码器运行期间，桌面渲染进程通过平台通道通知桌面主进程临时关闭该窗口的后台节流，避免窗口最小化或失焦时节流拖慢远端观看；编码器停止、窗口关闭、渲染进程退出或主帧导航时立即恢复，无远端观看时不保持唤醒。
- 每条观看连接（一次 HTTP 请求或一条 WebRTC 视频通道会话）是独立的视频会话：
  - 会话在开始接收（HTTP 请求建立 / WebRTC 收到 `subscribe`）时向桌面手机互联服务登记一条独立订阅，并在结束（HTTP 请求断开/取消、WebRTC 收到 `unsubscribe`、视频通道关闭、WebRTC 连接回收、远控停止、令牌轮换、监听关闭）时释放该订阅；释放幂等。
  - 多个观看会话共享同一路 Web 压缩流：桌面 Host 按 Web 视频订阅计数管理与桌面渲染进程的编码控制，最后一个订阅释放后通知编码器停止并释放原始 watcher 订阅（桌面本地面板或 AI 的原始流订阅不受影响）。
  - 视频会话不缓存手机状态：流信息来自 Host 的 Web 压缩流状态投影；每个会话只在自身内存里维护关键帧闸门与背压状态。
- 帧顺序与关键帧闸门（每个视频会话独立执行）：
  - 流信息确定后才发送画面帧；流信息到达或变化时先发送一帧新的流信息，再丢弃画面帧直到下一个关键帧。
  - 新会话、参数变化或背压恢复后，只发送与当前流信息匹配的关键帧及其后续 delta 帧；中途加入的观看者不会收到旧 GOP 的残帧。
  - 会话开始、流信息变化、需要重同步以及背压回落后，主动向手机请求新关键帧；请求失败不抛错、不阻塞会话，并做节流避免请求风暴。
- 背压与过载：
  - HTTP 响应的写缓冲达到高水位时不再继续排队：丢弃当前帧并回到“等待关键帧”，待写缓冲回落到低水位后再请求关键帧。
  - WebRTC 视频通道按可靠有序二进制流发送，单帧按保守大小分片；通道缓冲达到高水位时同样丢弃当前帧并回到等待关键帧，不部分发送一帧，也不无限堆积队列。
  - 溢出或写入失败时结束该视频会话（HTTP 结束响应 / WebRTC 关闭视频通道并清理），由浏览器端改走或重连另一条视频通道；不得静默丢帧后继续按原 GOP 发送。
- WebRTC 视频专用数据通道：
  - 浏览器在首次 offer 前同时创建两条可靠有序、协议为空、无部分重传/生存期限制的二进制数据通道：`zcode-rpc` 走控制与业务调用，`zcode-phone-video` 专走手机画面。桌面端各只接受一条，重复或其它 label/协议/不可靠通道按既有规则延后关闭并拒绝。
  - 视频通道断开、出错或被拒绝只影响视频路径，不得触发 `zcode-rpc` 通道或整条 WebRTC 连接失败；RPC 继续可用，画面回退 HTTP 拉流。
  - 视频通道在浏览器发送 `subscribe` 后才订阅手机画面；`unsubscribe`、通道关闭或 peer 关闭时立即释放。桌面端不因视频通道打开而增加 `connectedClients` 或创建新 attachment。
  - 不使用 `getUserMedia`、媒体轨道或外部 STUN/TURN；不要求媒体权限。
- 浏览器端视频通道选择：
  - WebRTC 直连已生效且视频通道处于打开状态时，画面优先走视频专用数据通道；否则走独立 HTTP 拉流。
  - WebRTC 视频通道尚未打开时先用 HTTP 拉流；视频通道打开后切换到视频通道，通道关闭后切回 HTTP 拉流。每次切换都从关键帧重新开始，不重置已配置的解码器。
  - HTTP 拉流在订阅仍有效时遇到网络中断或流结束，按有界退避自动重连；收到 401/403/404 等明确拒绝时停止重连并把错误交给界面。关闭预览、页面隐藏或连接换代时立即中断拉流、停止重连并清理监听。
  - 视频通道的订阅由浏览器本地订阅标识映射到当前传输：关闭预览后不再自动切换或重连。
- 显示端首帧缓冲：解码器在流信息（编码/分辨率）尚未到达时保留最近一个关键帧，流信息就绪后立即用它配置并解码，避免首个关键帧先于流信息到达时画面一直不出现。
- 显示端流信息唯一来源：远端视频通道（手机互联与浏览器预览共用）的流信息以观看连接自己收到的流内 meta 帧为准，经流信息桥（`PHONE_CONNECT_VIDEO_META_BRIDGE`）同步交给解码器与画布，不经过 React 状态中转，保证 meta 帧与紧随其后的关键帧按到达顺序生效。状态广播里的 `stream` 是手机 WFD 原始流信息（本地桌面面板与 Web 编码器使用），其编码/分辨率与远端实际收到的 Web 压缩流可能不一致（例如手机 HEVC 原始流对应 Web H.264 压缩流），远端界面不得用它配置解码器。本地桌面 attachment 没有流信息桥，继续使用状态广播的 `stream`（与本地原始 AU 一致）。
- 日志只记录会话建立/释放、异常原因与字节数等摘要，不记录帧内容、完整 URL 查询参数或 token。

## 状态所有者与事件顺序

- 桌面远控服务是每条视频会话（HTTP 响应或 WebRTC 视频通道）及其订阅生命周期的唯一所有者；远控停止、令牌轮换、监听重建与 peer 回收都必须关闭对应会话并释放订阅。
- 桌面手机互联服务是 WFD 原始流订阅计数、watcher、Web 压缩目标参数与 Web 编码协调状态的唯一所有者，不保存第二份视频会话状态；桌面渲染进程是 Web 编码器（解码原始 WFD → 按 Web 目标缩放/限帧 → WebCodecs 编码）的持有者与执行者；手机与 daemon 是 WFD 原始画面唯一来源，AI 截图与桌面本地预览直接使用原始流；桌面本地预览只解码原始流、不做视频编码，并按 6fps 上限刷新画布（Web 压缩设置调整面板只在 Web 端手机预览界面出现）。桌面主进程只按渲染进程的编码器活动状态管理对应窗口的后台节流开关，不持有编码或视频会话状态。
- 浏览器端视频通道管理是本地预览订阅与当前传输选择（视频通道 / HTTP 拉流）的唯一所有者；界面只负责打开/关闭预览与消费帧。
- WebRTC 连接选择器只负责 peer 与两条数据通道的生命周期；视频通道失败不改变 RPC 服务代次，RTC 整体失败回退 WSS 时浏览器重建本地视频会话（改走 HTTP 拉流）。

```mermaid
sequenceDiagram
    participant P as 浏览器手机面板
    participant V as 浏览器视频通道管理
    participant D as 桌面远控视频会话
    participant S as 桌面手机互联服务（Host）
    participant R as 桌面渲染进程（Web 编码器）
    participant M as 小米投屏（WFD，原始画面）/daemon
    P->>V: 打开预览（本地订阅）
    alt WebRTC 视频通道已打开
        V->>D: 视频数据通道发送 subscribe
    else 无可用视频通道
        V->>D: 建立独立 HTTP 拉流
    end
    D->>S: openStream(会话独立订阅标识)
    S->>R: onWebEncoderControl {running:true, target, source}
    R->>S: openStream("web-encoder") 订阅原始 AU
    S->>M: 首个原始流订阅时连接 WFD 画面流
    M-->>S: WFD 原始流（手机当前显示分辨率/编码）
    S-->>R: 原始 AU（onVideo）
    R->>R: WebCodecs 解码 → 按 Web 目标缩放/限帧 → VideoEncoder 编码
    R->>S: submitWebVideoMeta + submitWebVideoChunk
    S-->>D: Web 压缩流状态与帧
    D-->>V: 流信息帧，随后仅从关键帧开始发送 Web 压缩 AU
    V-->>P: 解码并显示（Web 端压缩画面）
    P->>V: 隐藏/关闭预览
    V->>D: 中断 HTTP / 发送 unsubscribe
    D->>S: closeStream(会话订阅标识)
    S->>R: 最后一个 Web 订阅释放 → onWebEncoderControl {running:false}
    R->>S: closeStream("web-encoder") 并释放编解码器
    Note over V,D: 视频通道关闭时切回 HTTP 拉流并重新等待关键帧；<br/>直连恢复后再切回视频通道。桌面本地预览与 AI 截图<br/>始终消费 WFD 原始分辨率，不受 Web 目标参数影响
```

## 接口契约

- 共享包提供视频帧信封常量、编码器与装配器（`AU_HEADER_SIZE=14`、`AU_KIND_VIDEO=1`、`AU_KIND_META=2`、`AU_KIND_CONTROL=3`、`AU_KIND_EVENT=4`、`PHONE_CONNECT_VIDEO_STREAM_PATH="/api/phone-connect/stream"`、`PHONE_CONNECT_VIDEO_CHANNEL_LABEL="zcode-phone-video"`），桌面 Host 与浏览器端共用，不手写帧布局；daemon 客户端沿用同一信封常量与装配器，并为 kind=4 提供严格校验的事件解析（损坏或字段不完整返回 null）。
- 桌面端视频会话接受一个字节流接收端（HTTP 响应或 WebRTC 视频数据通道）与手机互联服务，负责流信息帧、关键帧闸门、背压策略、订阅打开/关闭与清理；HTTP 与 WebRTC 共用同一份会话实现。
- HTTP 响应头固定 `Content-Type: application/octet-stream`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`；无可用手机互联服务时返回 404，鉴权失败由既有中间件返回 401。
- 远控的 `configureApp` 同时注册文件下载路由与手机视频拉流路由；视频路由的活动会话随监听关闭、`stop()`、`resetToken()` 一起结束，重建监听时重新创建会话表。
- 桌面端 `phoneConnectService` 的远端 attachment 包装隐藏 `onVideo`（订阅后不产生事件），本地桌面 attachment 保留原事件；`openStream`/`closeStream` 的按连接隔离逻辑保持不变。远端视频会话使用 Host 的 Web 压缩源（`streamConfig` 归 Host，`source:"web"`），不直接读取 daemon `stream_config`；daemon 已移除串流参数命令。
- Web 编码器桥接（`IPhoneConnectService` 成员）：`onWebEncoderControl` / `getWebEncoderControl()`（Host→渲染进程控制：`{running, target, source, requestKeyframeId}`）、`submitWebVideoMeta(meta|null)`、`submitWebVideoChunk([seq, keyframe, Uint8Array])`、`reportWebEncoderError(error|null)`（渲染进程→Host）。桌面渲染进程由 `usePhoneWebEncoder` 挂载（仅桌面实例）；Web 压缩流支持 AV1、HEVC 与 H.264（不使用 VP8），`auto` 按 AV1、HEVC、H.264 顺序选择当前环境可用编码；编码选择在运行时先查询 WebCodecs 支持，再实际创建并配置编码器，查询不支持、查询抛错或配置失败都继续尝试下一个候选（H.264 先 High 再 Baseline），只有配置成功才启用；显式指定编码只尝试该编码，不可用或配置失败时明确报错且不改用其他编码。多显卡环境不按显卡型号指定适配器，由 Chromium 使用当前活跃 GPU 的 WebCodecs 能力；当前活跃 GPU 不支持某编码硬件时由 WebCodecs 按配置使用软件编码。浏览器端 `PhoneScreenDecoder` 支持 `h264`/`hevc` Annex-B 与 `av1`，显式指定编码不可用时明确报错。
- 浏览器端视频通道投影在服务对象上以 Symbol `PHONE_CONNECT_VIDEO_META_BRIDGE = Symbol.for("ycode.phoneConnectVideoMetaBridge")` 暴露流信息桥 `{subscribe(listener): {dispose()}}`，监听流内 meta 帧（`{codec,width,height}`）；与错误桥同理挂在 Symbol 上，避免普通属性被 RPC 代理当作方法调用。流信息桥是界面消费远端视频流的唯一流信息来源。

## 验收与证据

先补对应自动化测试，再实现。测试入口以目标包 `package.json` 与既有 `node:test`/`tsx` 用例为准。

1. 共享帧信封：编码/装配往返正确，TCP/流式任意切片、半帧、连续多帧、非法长度与大 payload 均能恢复；meta 与控制帧载荷解析严格校验。
2. 桌面视频会话：无流信息不发画面；流信息后只从关键帧开始；参数变化重新发流信息并等待新关键帧；中途加入丢弃旧 GOP 残帧并请求关键帧；背压时丢帧、等待回落并请求关键帧，不部分发送；关闭/释放幂等且只释放自己的订阅。
3. HTTP 拉流：无 Cookie 401；有 Cookie 返回流式响应，帧顺序满足流信息在关键帧之前；请求取消/连接断开后订阅立即释放；远控停止、令牌轮换、监听关闭会结束活动响应并释放全部订阅；无服务返回 404；多观看会话共享 watcher，最后一个释放才断开手机流。
4. WebRTC 双通道：桌面端接受 `zcode-rpc` 与 `zcode-phone-video` 各一条，拒绝重复、未知 label、非可靠有序通道；视频通道关闭或出错不影响 `zcode-rpc` 与 RPC 服务；视频通道收到 `subscribe` 才打开手机订阅，`unsubscribe`/通道关闭/peer 关闭释放；真实 Node peer 完成双通道 offer-answer、大帧分片重组与双向控制帧。
5. 远端 attachment：RPC 上订阅手机互联 `onVideo` 不再收到任何视频帧；桌面本地 attachment 仍能收到原始 WFD 帧；`openStream`/`closeStream` 订阅隔离与断连释放保持通过；Web 视频会话收到的是 Host 的 Web 压缩流（默认目标 360×800、帧率 6，帧率范围 1～60，码率与编码可配），桌面 PC 预览与 AI 截图/坐标始终为 WFD 原始分辨率；桌面 PC 本地预览（手机面板与 AI 只读侧边预览）只解码原始流，不做视频编码，并限制画布刷新不超过 6fps；压缩设置调整面板只在 Web 端手机预览界面出现，桌面客户端界面不显示。
5a. Web 压缩编码器选择：`auto` 按 AV1、HEVC、H.264（H.264 先 High 再 Baseline）逐个查询支持并实际配置；某候选查询不支持、查询抛错或配置失败时继续下一个并关闭失败编码器；显式编码只尝试该编码，不支持或配置失败明确报错且不改用其他编码；所有候选失败报对应错误。
6. 浏览器端选择与回退：无 WebRTC 时走 HTTP 拉流；视频通道可用时优先视频通道；通道打开/关闭时自动切换并重新从关键帧开始；HTTP 断流自动重连，401/404 停止重连；关闭预览/页面隐藏/连接换代立即中断并清理；解码器在流信息晚于首个关键帧时仍能解码。
7. 远端流信息以流内 meta 为准：状态广播 `stream` 为手机原始 HEVC、流内 meta 为 Web 压缩 AV1/HEVC/H.264 时，Web 端手机互联面板（弹窗与「正在操作手机」只读预览）与浏览器预览均按流内 meta 配置解码器，不出现关键帧/编码校验错误；流内 meta 变化同步生效（新关键帧不会被按旧编码解码）；状态广播 `stream` 变化不重置已按流内 meta 配置的解码器；本地桌面无流信息桥时仍按状态广播配置。
8. 非安全上下文（局域网普通 HTTP）也会尝试 WebRTC；缺少 `randomUUID` 时用安全随机数生成合法临时标识；浏览器不支持 WebRTC 时只保留原 WebSocket 与 HTTP 视频拉流。
9. 真机/真实浏览器：局域网普通 HTTP 页面打开预览，确认 WebRTC 直连建立、画面走视频专用数据通道且控制通道没有画面数据；阻断直连后回退独立 HTTP 拉流；隐藏/关闭预览与断开连接后订阅释放；公网 HTTPS 入口与桌面本地窗口行为不变。没有真机或无法自动化浏览器时记录未执行，不操作、重启或关闭正在运行的 YCode，不使用 CDP/UI 自动化。
10. 执行根 `pnpm typecheck`、`pnpm lint`、`pnpm architecture:check --changed` 与相关包测试，区分本次改动与已有本地改动。

## 非目标

不改变手机 WFD 原始编码与 GOP，不向手机下发尺寸提示（码率上限提示按「用户已确认的流码率与传输决策」下发，不影响分辨率）；不把 Web 压缩参数作用于 AI 截图或桌面本地预览；不增加 TURN/STUN、媒体轨道、媒体权限或浏览器配置；不改变远控鉴权、Cookie 期限、会话所有权与命令队列；不修改桌面本地窗口的预览通道（仍为 WFD 原始分辨率解码直出，按 6fps 刷新画布，不引入视频编码）。
