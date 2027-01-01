# Spec: 小米手机互联插件（phone-connect）

## 目标

让 YCode（桌面与远端浏览器）能控制一台已登录同一小米账号的 HyperOS 手机：看到手机画面（截图与实时流）、注入触控/文本/按键、启动应用。面向所有用户分发。

实现复用仓库内 `crates/` Rust workspace（mi-connect-lite 源码化，见 M4「插件形态」）的 `mcl mirror-serve` 常驻服务：daemon 负责小米 Lyra/miexpress 私有协议握手、WFD 投屏会话与输入注入；YCode 负责插件封装、daemon 生命周期、AU 流消费与 UI。产品全貌与分期见 mi-connect-lite 上游 PRD（v0.2，未随源码搬入）。

## 用户已确认的画面分辨率与压缩决策（2026-12-31）

> **以下四条为用户明确要求，修改任一条须先与用户单独确认，不得在实现或重构中顺手改动。**
> 来源会话：
> - `sess_a3034237-f63d-4319-8104-bed76faf7c50`（2026-12-29）：AI 必须看到原始未压缩画面，串流/视频编码不应影响 AI 操作；默认预览分辨率取较低档（300 多宽），帧率最低要能调到 1 帧。
> - `sess_88eb8374-e1a5-4a86-8cb2-e4587daf7220`（2026-12-31，第 132、136 条消息）：AI 看到的画面必须是原始分辨率，压缩只在 Web 端发生；PC 端用户看画面也不压缩；并要求把这些决策连同会话 ID、用户明确要求标注写入规范，以后要改必须与用户单独确认。

1. **WFD 投屏流（小米妙享）**：始终按手机当前原始显示分辨率协商和编码，不设固定默认分辨率（不默认 1080×2400，也不在会话启动时下发尺寸提示），不跟预览/Web 串流参数走。
2. **AI 截图**：从 WFD 投屏流按原始分辨率解码为 PNG，坐标按原始分辨率计算；串流参数与预览压缩不影响 AI 截图。
3. **桌面 PC 端预览**：直接显示 WFD 原始分辨率画面，不压缩、不缩小、不做视频编码；解码原始流后画布每秒最多更新 6 次（按最新解码帧刷新，桌面手机面板与 AI 只读侧边预览一致）。
4. **Web 端**：唯一允许压缩的地方。分辨率、码率、帧率、编码等串流参数只作用于 Web 端视频通道（默认低分辨率 360×800、码率自动、编码自动、帧率 6；帧率范围 1～60，最低可调到 1 帧）；只有在 Web 端观看画面时才压缩，绝不影响 AI 与桌面 PC 预览。压缩设置调整面板只出现在 Web 端手机互联预览界面，桌面客户端任何界面都不显示该面板。

## 用户已确认的流码率与传输决策（2026-12-31）

> 以下为用户在「AI 沙盒调流参数」会话中明确确认的决策；上方四条分辨率/压缩决策**保持不变**（分辨率档位经确认不引入，AI 画面仍始终是手机当前原始显示分辨率，WFD 会话依旧不下发任何尺寸提示）。

1. **WFD 码率上限**：默认 4 Mbps（参考抖音等网络流媒体量级，自 8 Mbps 下调）；AI 可在 1～8 Mbps 内调整（整数，越界拒绝）。码率是手机编码器的预算上限（VBR 语义），只影响动态画面清晰度与带宽，不改变分辨率、AI 截图分辨率与坐标语义。
2. **生效与恢复**：码率上限在 WFD 握手（M3 `wfd_video_bitrate`）时协商，修改需重连视频流生效（互联会话不掉，断流 1～2 秒后出新关键帧；GOP 环清空、截图解码器按流变化重建属既有路径）。码率覆盖挂在控制权租约上：租约离开 `sandbox-*` client（`lease-release`、实例销毁、被夺权、TTL 过期、`mirror-stop`、会话 `Stopped`）时 daemon 恢复默认 4 Mbps 并重连。
3. **传输方式**：WFD 默认 UDP 单播优先，SETUP 461 或 UDP 静默（PLAY 后 5 秒无任何视频字节）自动回退 TCP interleaved；传输方式是 daemon 内部决策，不开放给 AI 选择。
4. **关键帧请求**：AI 可主动请求 IDR（经沙盒 `Phone.requestKeyframe()` 与 `request-idr` 命令），与内部恢复路径共用 500ms 节流，防 IDR 请求风暴。

## 已决事项（与 PRD 一致）

- 传输：手机与 daemon 之间的 WFD 投屏/控制直接走小米互联协议（RTSP/RTP + 输入注入）；手机配套软件只在独立 TCP 端口提供保活、设置/通知、拉起应用与唤醒，不参与画面链路。桌面本地窗口的画面与控制经本地进程内通道，远端浏览器经既有远控鉴权后从独立视频通道取 Web 压缩画面、从控制通道收发控制与状态（见 [`phone-connect-video-channel.md`](./phone-connect-video-channel.md)）。
- 编码支持 H.264 与 HEVC（手机实际协商哪个都可用）；daemon 转发 WFD 视频编码流时零解码零重编码：手机编码的 H.264/HEVC Annex-B AU 原样转发，桌面预览与浏览器 WebCodecs 解码。Web 端压缩流由桌面渲染进程用 WebCodecs 再编码，支持 AV1、HEVC 与 H.264（不使用 VP8 等其它编码）；`auto` 按 AV1、HEVC、H.264 的顺序选择当前环境可用的编码，显式指定编码不可用时明确报错，不静默改编码。
- **原始画面来源唯一（WFD）**：小米互联投屏会话（WFD，H.264/HEVC）的原始分辨率画面是 AI 截图、桌面预览与 Web 压缩流（作为其输入源）的唯一来源；只有 Web 端观看会产生一份独立的压缩编码流。配套软件「YCode 互联」**不采集屏幕、不持有 MediaProjection、不请求录屏授权**（2026-12-31 用户决策：绝不允许我们自己做录屏，画面必须来自小米妙享的投屏通道，操作问题一律从自身代码修复）。AI 截图从投屏流当前 GOP 按原始分辨率解码，「真新帧」屏障基于流 PTS 偏移窗口。解码能力随平台：H.264 走 Windows Media Foundation，HEVC 走内置纯 Rust 解码器；PNG 解码目前仅 Windows 提供，其他平台明确报错并支持导出 `.h264/.hevc` 调试。
- 弱网三层策略：丢 GOP（停转发 + 主动 IDR）→ 降分辨率 → 掐断重连（新连接从最新 IDR + 降级配置起步）。细节后置到流传输调优里程碑。
- 投屏会话与预览显隐分离：手机投屏/控制会话由 AI 或其他消费者驱动，不随预览显隐启停；预览画面这一路只在用户实际可见时订阅，隐藏即断开并停止向界面推送画面。
- 并发：单会话独占，其他会话无法接管；已接受的 busy/running 输入沿用 `CommandInbox` 串行 admission。
- 锁屏解锁不做（手机端配套软件负责保活、充电闲置屏保与显式唤醒，不解除锁屏密码/手势，也不在息屏后自动点亮）；公网画面加密（另做）、App 行为风控（R6）、敏感操作确认：均不做。
- OCR 解析层挪第二期；一期只交付画面与控制原语。

## 手机端配套软件（`apps/phonekeeper`）

- 允许在小米手机安装配套 APK（包名 `com.ycode.phonekeeper`，名称「YCode 互联」），用于和桌面客户端互联、保持可发现与可唤醒，并提供可由 AI 通过沙盒读写、用户在手机图形界面调整的设置与 AI 接管时的自动降亮度/静音（见 [`phone-connect-ai-takeover.md`](./phone-connect-ai-takeover.md)）。首次安装不再依赖 ADB：电脑沙盒宿主按需启动局域网安装服务（路由统一挂在 `/phonekeeper/` 前缀下），AI 在已建立投屏与输入注入的前提下用手机浏览器打开安装页，下载并安装 APK，再点页面上的配对深链（`ycode-phonekeeper://pair?key=<64位hex>`）完成配对；配对密钥只出现在页面链接中，不进入 AI 上下文（接口契约见 [`sandbox-phone-control.md`](./sandbox-phone-control.md)）。
- 画面能力与配套软件无关：手机经 mDNS 发现、建立系统投屏并注入触控/文本/按键后，`status.display`、坐标校验与 `capture`/`screenshot` 全部以投屏协商尺寸与投屏流 GOP 解码为基准（PNG 解码目前仅 Windows 提供；非 Windows 保持导出 `.h264` 的明确报错）。配套软件只解锁互联增强能力：设置读写、通知读取与清除、受控启动应用与显式唤醒；配对与否不改变画面链路。
- 只针对小米 HyperOS 系统；其他 Android 系统不承诺。
- 受控启动应用：保活服务在局域网监听 TCP 45879，只接受经 HMAC-SHA256 挑战应答认证的 `LAUNCH <package>` 请求；密钥由桌面端账号身份证书包文件内容派生，首次安装后用一次 ADB 把密钥写入配套 APK，之后无需 ADB。服务调用系统启动入口在主画面打开指定应用，并等待界面切换完成后回复；未配对、包名非法、未安装或无启动入口时拒绝并返回明确错误码，不提供 shell 或任意命令执行。
- 显式唤醒：同一 TCP 45879 与配对密钥同时接受签名 `WAKE <mac>` 请求（签名域 `YCODE1\n{clientNonce}\n{serverNonce}\nwake`）。服务只退出屏保、刷新用户活动计时，仅在屏幕熄灭时获取一次短暂亮屏锁，不启动或切换任何应用界面；成功回复 `OK`，未配对/签名不符/系统拒绝分别回复 `ERR unpaired`/`ERR denied`/`ERR wake_failed`，旧版配套软件不认识该命令时回复 `ERR invalid`。唤醒只由用户或 AI 明确发起投屏连接时触发；查询设备列表、后台可达性探测、预览轮询都不得触发唤醒。
- 界面为主页加子页：主页显示运行状态与四个入口（权限、AI 接管、屏保、配对）；权限子页自动检测权限（通知、悬浮窗/后台亮屏、电池优化白名单、小米自启动、后台弹出界面、锁屏显示、修改系统设置），每个未开启项显示状态与「去开启」按钮并跳转到对应系统/MIUI 页面，返回后每 1.5 秒自动刷新，全部开启显示「权限已齐全，电源键正常息屏，插电闲置超时显示屏保」。未开启「修改系统设置」时 AI 接管只跳过亮度调整，静音仍生效。
- 保活行为：前台服务常驻（持 PARTIAL_WAKE_LOCK 与高性能 WIFI 锁）、`BOOT_COMPLETED` 后自启服务、任务移除后重启服务；不解除锁屏、不申请设备管理员、不启动解锁页面。屏幕亮灭遵循系统规则：按电源键息屏后保持熄灭，不自动点亮，不伪造唤醒锁；未插电息屏也不自动点亮。
- 充电屏保：HyperOS 关闭了系统屏保的自动触发（2026-12-31 真机复核：系统屏保设置页可打开、屏保可手动预览，但闲置超时后系统只进入息屏显示，不自动触发系统屏保），因此由配套软件自己提供屏保。屏保行为由屏保设置控制（设置键见 [`phone-connect-ai-takeover.md`](./phone-connect-ai-takeover.md)，手机是唯一所有者）：`screensaver.enabled` 关闭时闲置不再进入屏保、按系统默认规则息屏。总开关开启（默认）时，仅在插着电源、达到系统屏幕超时设置且确认无操作（通过全局触控观察，且设备未处于锁屏状态）时，保活服务拉起全屏「YCode 屏保」并保持屏幕常亮（保持设备可被互联服务发现，不进入锁屏）；屏保以纯黑为底，亮度取 `screensaver.brightnessPercent`（默认 6%，可调 0～100%）；`screensaver.showHint` 开启（默认）时，屏保在纯黑底上以浅灰显示一句「现在处在屏保模式」，文字位置每 5 秒随机换一次（便于远程截图识别屏保状态，也避免小区域长期静止）；关闭提示文字时完全纯黑（OLED 黑色像素不发光，耗电最低）；轻触任意位置退出屏保，回到进入屏保前的界面，不弹出锁屏或解锁页。手动按电源键息屏时闲置时间未到系统超时，不拉起屏保，屏幕保持熄灭；屏幕点亮期间无操作达到系统超时（包括 HyperOS 协同/挂起状态阻止系统自动息屏的情况）也会拉起屏保，避免 OLED 长期停留在静态画面。屏保期间按电源键立即息屏并关闭屏保，之后保持熄灭；屏保期间拔电自动退出；设备已锁屏时不拉起屏保。投屏/协同会话不再改变上述规则，不在息屏后自动点亮或常亮当前应用；远程打开投屏或受控启动应用时显式唤醒；截图与预览直接呈现当前画面，不单独退出屏保，屏保状态靠提示文字识别、轻触即退。未授予悬浮窗（全局触控观察）权限时屏保不自动触发，优先保证电源键息屏不被干扰。屏保设置页提供「立即预览」直接打开屏保界面。
- 串流参数（**只作用于 Web 端压缩流**，用户明确要求，见上方决策）：目标参数由桌面 Host 持有（默认 360×800、码率自动、编码自动、帧率 6），只在 Web 端观看时下发给桌面渲染进程的 WebCodecs 编码器；手机 WFD 会话始终使用原始显示分辨率，AI 截图与桌面 PC 预览不受这些参数影响（桌面 PC 预览只解码原始流并以 6fps 上限更新画布，不做视频编码）。运行中修改目标参数只重配 Web 编码器（进行中短暂重算），不重连手机投屏、不改变 AI 坐标与画面；`resetStreamConfig()` 恢复默认 360×800 与帧率 6。帧率校验范围 1～60。分辨率宽高需同时自定义或同时留空（留空 `0×0` 表示 Web 压缩流保持手机原始分辨率，可仅自定义码率/编码/帧率）；码率 0 为自动，非 0 范围 200～20000 kbps；宽度 240～2400、高度 240～3200、偶数、像素总数不超过 400 万；编码只允许 `auto`、`av1`、`hevc`、`h264`（`auto` 按 AV1、HEVC、H.264 顺序尝试当前环境支持且实际配置成功的编码，不使用 VP8；WebCodecs 能力以 Chromium 当前活跃 GPU 为准，多显卡不单独指定适配器）。目标只保存在运行中的桌面 Host 内存里，不写配置文件。
- 源码与构建：`apps/phonekeeper/`（AndroidManifest、Java 源文件、`build.sh`），产物由 `bash apps/phonekeeper/build.sh` 生成。验收：真机安装后七项权限全部可检测/开启；按电源键息屏后保持熄灭且不会被自动点亮或拉起界面（锁屏关闭时保持黑屏休眠）；屏保设置页的总开关、亮度、提示文字可修改持久化，「立即预览」直接打开屏保；插电且无触控达到系统屏幕超时后进入「YCode 屏保」（纯黑底、提示文字每 5 秒随机换位），轻触退出到原界面且不显示锁屏；关闭屏保总开关后闲置按系统规则息屏；屏保期间按电源键立即息屏并保持熄灭，拔电后退出屏保并正常休眠；未插电息屏不自动点亮；投屏/协同期间不常亮当前应用，远程打开投屏或受控启动应用能显式唤醒，mcl `devices` 能发现手机并建立投屏流；重启后服务自动恢复。设置文件、AI 接管效果、配对命令与恢复时序见 [`phone-connect-ai-takeover.md`](./phone-connect-ai-takeover.md)。

## 状态所有者与事件顺序

```
手机(HyperOS)
  └─ WFD RTSP/RTP + 输入注入 ─▶ MirrorController（会话唯一所有者）

mcl mirror-serve（crates/ daemon）
  ├─ MirrorController：会话生命周期、注入、open_window、query_recent、request_keyframe、WFD 码率上限设置
  ├─ AuRingBuffer：仅保留当前 GOP（IDR 清空前序、超限逐出最老）
  ├─ StreamShared：PTS 偏移窗口（最近 10 秒/240 帧）→「真新帧」屏障
  ├─ StreamServer：loopback TCP 出口，[kind u8][flags u8][seq u64 LE][len u32 BE][payload]
  │     kind 1=AU（flags bit0=keyframe）、2=meta JSON（codec/width/height）
  │     慢消费者只在自身 TCP backpressure 阻塞，落后即 resync 到最新 IDR
  ├─ WFD 会话：始终按手机原始显示分辨率协商与编码，不设尺寸提示
  ├─ control 端点：Windows loopback TCP + token（端点文件
  │     %APPDATA%\mcl\mirror-serve\control.json / stream.json）；一行 JSON 命令一行 JSON 回复
  │     mirror-serve.pid 记录当前 daemon PID（control 绑定成功后写入，正常退出删除），供确认卡死后校验进程名并强重启
  └─ screenshot / capture：投屏流当前 GOP 按原始分辨率解码为 PNG（叠指针可选）；
       display = 原始显示分辨率，是 AI 坐标唯一基准

YCode Host（desktop main / host）
  └─ PhoneConnectService：daemon 生命周期（spawn/健康检查/重启）、
       control 客户端（状态/启动/停止/注入/截图/IDR 转发）、
       AU 流消费（一条 watcher 连接 → 桌面本地 RPC 二进制通道 / 远控链路转发）、
       Web 压缩目标与 Web 编码协调（streamConfig 状态唯一所有者；向桌面渲染进程下发编码控制、
       接收编码后的 Web 视频帧并分发给远端视频会话）
       —— 不保存 WFD 原始流事实（透传 daemon status/meta）；只额外拥有 Web 压缩目标与编码协调状态

桌面 Renderer（PC 预览 / Web 编码器）
  ├─ PC 预览：WebCodecs VideoDecoder 直接解码 WFD 原始 AU，原始分辨率渲染，不压缩不缩小
  └─ Web 编码器（仅桌面渲染进程）：收到 Host 编码控制后订阅 WFD 原始 AU → 解码 →
      按 Web 目标参数缩放/限帧 → WebCodecs VideoEncoder 编码 → 回传 Host 供远端视频通道分发

远端浏览器（web-remote-replayable）
  └─ 经独立视频通道（WebRTC 视频数据通道 / HTTP 拉流）接收 Web 压缩流，WebCodecs 解码渲染；
     控制与状态仍走 RPC；触控坐标按手机原始像素坐标映射后经 Host 转发
```

- WFD 会话唯一所有者是 daemon：同一时刻一条手机投屏原始流，YCode Host 崩溃重启后通过 `status` 命令重新发现会话，不重建第无数条控制器路径。
- Host 不维护 WFD 原始分辨率/编码的第二份事实（以 `status` 回复与 stream meta 为准）；Host 只额外拥有 Web 压缩目标参数与 Web 编码协调状态（`streamConfig`）。AI 截图与 PC 预览恒为原始画面，不读取 Web 压缩参数。
- 前端不直接连 daemon（loopback 边界）：桌面 renderer 与远端浏览器统一走 Host 转发，远端场景天然复用既有远控鉴权链路。

```mermaid
sequenceDiagram
    participant Phone as 手机（WFD 原始画面）
    participant D as mcl mirror-serve（daemon）
    participant H as 桌面 Host（PhoneConnectService）
    participant R as 桌面渲染进程（Web 编码器）
    participant PC as 桌面 PC 预览
    participant W as 远端浏览器（Web 端）
    Phone->>D: WFD 按手机原始显示分辨率编码（H.264/HEVC AU）
    D-->>PC: watcher 原始 AU（onVideo，零解码零重编码）
    PC->>PC: WebCodecs 解码，原始分辨率渲染，不压缩不缩小
    D-->>D: AI 截图：当前 GOP 按原始分辨率解码 PNG（叠指针可选）
    W->>H: 视频会话 openStream（HTTP / WebRTC 视频通道）
    H->>R: onWebEncoderControl {running:true, target, source}
    R->>H: openStream("web-encoder") 订阅原始 AU
    D-->>R: 原始 AU
    R->>R: 解码 → 按 Web 目标缩放/限帧 → WebCodecs VideoEncoder 编码
    R->>H: submitWebVideoMeta + submitWebVideoChunk（Web 压缩流）
    H-->>W: 流信息 + Web 压缩 AU（独立视频通道）
    H->>H: 更新 streamConfig actual/measured
    W->>H: 关闭预览 / 断连 → 最后一个 Web 订阅释放
    H->>R: onWebEncoderControl {running:false}
    R->>H: closeStream("web-encoder") 并释放编解码器
    Note over D,PC: 修改 Web 串流参数只重配 R 的编码器；<br/>WFD 原始流、AI 截图与 PC 预览始终不变
```

## 控制协议（crates/ 已实现，YCode 消费）

`mcl mirror-serve` 子命令：`--to <did|name|ip:port>`（缺省则等 control 命令）、`--did/--name`。投屏分辨率始终由手机当前原始显示状态决定，不接受也不发送宽高提示；桌面 Host 与 JSVM 拉起 daemon 时都不传宽高参数。

命令（一行 JSON，回复一行 JSON）：

| command        | 参数                                                                                                                          | 说明                                                                                                                                                                                                                                                                                                   |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `status`       | —                                                                                                                             | 会话/流/ring 状态（含 stream codec/width/height/frames/bytes、独立 `display:{width,height}` 投屏协商尺寸、state 事件、`state_seq` 会话事件序号——每次状态事件递增）。手机端断开（`Stopped` 事件）后流 meta 清空（codec 空/尺寸 0），watcher 立即收到空 meta 帧。`mirror-start` 建新会话前清空旧 state 槽（上一会话遗留的 Stopped 不能算作本次结果） |
| `devices`      | —                                                                                                                             | 局域网设备列表：实时 mDNS 发现与 daemon 记住的历史设备按 did 去重合并。每项 `{did, hash, name, ip, port, account_hash, online, discovered, last_connected_ms}`；`discovered=true` 表示当前 mDNS 可见；`online=false` 仅在确认连不上配套端口或显式连接失败后出现；`last_connected_ms` 为最近一次显式连接成功的时间（epoch 毫秒，从未连接成功过为 `null`）；后台只做 TCP 可达性探测，绝不发送唤醒 |
| `mirror-start` | `peer`: `"ip:port"` 或 `"did:xxx"` / `"name:xxx"` / 裸目标名 | 打开投屏会话。查询目标先匹配实时 mDNS；未广播但记住的设备用上次地址经配套软件显式唤醒（只有此显式连接动作会唤醒手机）；两者都没有时最多等 4s 发现，仍无则报 `device not found: <target>`；记住的设备配套端口连不上报 `device offline: <target>`，唤醒被拒报 `wake failed: <reason>`。WFD 会话始终按手机当前原始显示分辨率协商，不携带也不下发任何尺寸提示。同一设备且会话仍存活时幂等复用：不停止控制器、不清空编码流；仅在换设备/显式停止/会话已断开时重建会话 |
| `mirror-stop`  | —                                                                                                                             | 关闭会话                                                                                                                                                                                                                                                                                               |
| `input`        | `kind: tap\|swipe\|long-press\|text\|key\|nav` + 坐标/文本/码                                                                 | 注入；坐标为手机像素坐标                                                                                                                                                                                                                                                                               |
| `screenshot`   | `out`                                                                                                                         | `.h264/.hevc/.264` dump GOP 调试；其余扩展名从投屏流当前 GOP 解码为 PNG（等待可解码 GOP，不依赖预览订阅）                                                                                                                                                           |
| `start-app`    | `package`                                                                                                                     | 经已配对配套 APK 在主画面启动应用；失败返回错误，成功后续截图/输入直接作用于该应用                                                                                                                                                                                                                     |
| `recent-apps`  | —                                                                                                                             | 最近应用（需账号证书包）；只返回 `[{name, package}]`（不下发 icon 字节）                                                                                                                                                                                                                               |
| `list-notifications` | `package?` / `app_name?` / `content?`                                                                                   | 拉取手机当前通知并按包名（精确）、应用显示名（忽略大小写精确）、内容（忽略大小写匹配标题或正文）组合筛选。回复 `{ok:true, notifications, total}`，`total` 为筛选前条数。不要求投屏会话或租约，不唤醒手机；详情见 [`phone-connect-notifications.md`](./phone-connect-notifications.md) |
| `clear-notifications` | `scope`: `"key"` / `"app"` / `"all"` + `key` / `package`                                                             | 清除单条（key 不在当前快照回复 `not_found`）、某应用全部可清除通知、全部可清除通知。回复 `{ok:true, cleared, skipped:[{key,package,reason}]}`；不可清除的只列入 `skipped`。不唤醒手机；存在投屏会话时必须由未过期租约 owner 发起，无会话时不校验租约 |
| `request-idr`  | —                                                                                                                             | 主动请求 IDR（弱网重同步入口）；500ms 节流（AI 调用与内部恢复共用）                                                                                                                                                                     |
| `get-stream-config` | —                                                                                                                        | 读取当前 WFD 流码率上限，回复 `{ok:true, config:{max_bitrate_bps}}`；需未过期租约 owner                                                                                                                                                                |
| `update-stream-config` | `max_bitrate_bps`: 1_000_000～8_000_000 整数                                                                       | 更新 WFD 流码率上限（默认 4_000_000）：存新值并重启 RTSP 流重握手生效，回复 `{ok:true, config:{max_bitrate_bps}}`；需未过期租约 owner；码率覆盖挂在租约上，租约离开该 client 自动恢复默认（见「用户已确认的流码率与传输决策」） |
| `shutdown`     | —                                                                                                                             | 停止 daemon                                                                                                                                                                                                                                                                                            |

> daemon 不再提供 `apply-stream-config` / `reset-stream-config`，`status` 也不再返回 `stream_config`：串流目标参数只作用于 Web 端压缩流，由桌面 Host 持有并协调（见「服务契约」与 [`phone-connect-video-channel.md`](./phone-connect-video-channel.md)）。

## AI 控制协议（M2，crates/ 已实现）

在既有控制协议之上为 AI/CLI 宿主新增控制权租约、基于 PTS 的「真新帧」屏障、`capture` 内联 PNG、指针叠层与设备哈希。全部命令仍是一行 JSON 进、一行 JSON 出；任意命令可额外携带可选 `client` 字符串标识调用方（缺省视为 `"default"`）。

### 租约规则

- 租约由 `mirror-start` 隐式获取（含 `auto_start`，client 为 `"default"`）；`mirror-start` 遇到**未过期的他人租约**时不再静默抢占，回复 `{ok:false, error:"busy", owner:{client, last_seen_ms}}`。
- 租约 TTL 30 秒；owner 的任意命令（带同一 `client`）刷新 `last_seen`。
- `input` / `capture` / `pointer-move` / `start-app` / `recent-apps` / `request-idr` / `get-stream-config` / `update-stream-config` 必须由未过期且匹配的 owner 发起：无租约、已过期或 `client` 不匹配都回复 `{ok:false, error:"busy", owner}`。
- `status` 回复不包含 `stream_config`（daemon 没有串流参数状态）；桌面服务层对外 `PhoneConnectStatus.streamConfig` 由 Host 合成，`source` 恒为 `"web"`（见「服务契约」）。
- 修改 Web 压缩目标（`applyStreamConfig` / `resetStreamConfig`）是桌面 Host 的服务方法，不是 daemon 命令、不做 owner 校验：Web 端手机互联面板运行态的「浏览器观看画面设置」可在 AI 持有控制权时调整 Web 端压缩参数；只重配 Web 编码器，不重连手机 WFD 会话、不改变租约、不改变 AI 坐标或原始画面。
- `mirror-stop` 与 `lease-release` 释放租约并清除指针；`lease-release` 仅 owner（或无租约时）可调用，不匹配同样 `busy`；原有租约释放后恢复默认码率不得阻塞控制面，`lease-release` 与任意控制命令都不得在持有控制状态锁时再次获取同一锁（AI 侧卡死强重启与失败口径见 [`sandbox-phone-control.md`](./sandbox-phone-control.md)「daemon 自动拉起」）。`mirror-stop` / `shutdown`、`status` / `devices` / `screenshot` 不做 owner 校验（owner 调用时顺带刷新 `last_seen`）。
- 会话结束（`Stopped` 回调）、`mirror-stop`、`mirror-start` 均无条件清除租约、指针、流 meta 与 GOP ring（含偏移窗口）：上一会话的帧不会泄漏到新会话或新 watcher。
- `status` 回复新增 `control`（`null` 或 `{client,last_seen_ms}`）与 `locked`（最近一次 `TrustStatus` 投影的锁屏布尔值，会在会话重启时重置为 false）。Host 投影 `controlOwner` 区分三种状态：缺省 = 旧版 daemon 未返回字段（UI 兼容不做 owner 限制）；`null` = 新版 daemon 当前无活跃租约（本窗口没有控制权）；字符串 = 当前 owner。
- 流 watcher（`stream.json` 端口）不受租约影响；租约只约束控制面命令。
- 控制面并发：control 连接并行处理；`status` 与 `devices` 由连接线程直接读取共享状态，不排队等待 `capture` / `input` / 调参 / 启动应用等耗时命令，因此长截屏或手势不会让心跳/状态探测超时。耗时命令仍在主循环串行裁定，保持会话与租约变更顺序；`capture` 在等待投屏流屏障/解码期间不持有会话锁。
- `list-notifications` 不校验租约（有会话或他人持租约时都可读取）；`clear-notifications` 仅在存在投屏会话时要求未过期租约 owner（否则回复 `busy`），没有投屏会话时不经租约直接清除。两者都按「会话手机地址 → 实时发现快照 → 记住设备可达性探测（不发唤醒）」定位手机。

### 投屏流画面语义与状态所有者

- 唯一所有者：daemon 的 WFD 投屏流（`AuRingBuffer` GOP + 流 meta）是原始画面（AI 截图、桌面预览、Web 压缩流的输入）的唯一事实源；`display`（原始显示分辨率）是 AI 坐标唯一基准。Web 压缩目标参数与 Web 编码协调状态唯一归桌面 Host；Web 编码执行者是桌面渲染进程（WebCodecs）。配套软件不参与画面链路。
- 事件顺序：`mirror-start` → 手机按原始显示分辨率建立 WFD `Streaming{width,height,codec}` → `status.display`/流 meta 就绪 → `input` 注入完成后按流 PTS 偏移窗口生成屏障 → `capture {barrier_90k}` 从当前 GOP 按原始分辨率解码到屏障帧。流失败只让该次截图/操作报明确原因（如”无可解码 GOP，等待下一个 IDR”），不伪装成其他错误。

### `input` 与「真新帧」屏障

- `AuFrame` 透传 `VideoAccessUnit.pts_90khz` 和接收时刻 `recv_mono_ms`；daemon 会话维护最近 10 秒或 240 帧的偏移窗口 `offset_ms = recv_mono_ms - pts_90khz / 90`（`pts_90khz` 缺失的帧不进窗口），暴露 `min_offset_ms()`（最小值 = 最少排队样本；拥塞时随窗口滚动淘汰）。
- `input` 成功回复在存在 PTS 样本时附带 `fresh_barrier_90k = (输入完成时刻 mono_ms + settle_margin_ms - min_offset_ms) * 90`；屏障在 daemon 同步执行完手势/输入注入（含长按与滑动耗时）之后计算，确保等待的是手势结束后的画面。`settle_margin_ms` 默认 250ms，常量可配，待真机标定。
- `input` 的 `ms` 必须落在 `0..=2000`（0 或省略用默认 300/600）；越界在解码层拒绝，避免同步 sleep 阻塞 control 主循环。tap/swipe/long-press 坐标必须落在当前投屏协商尺寸内（分辨率未就绪时不校验）。
- `capture {barrier_90k?, timeout_ms?=2000, pointer?}`：等待（条件变量）ring 出现 `pts_90khz >= barrier_90k` 的帧；取 ring 中最新的达标帧，从当前 GOP 的 IDR 起解码到该帧为止，`pts < barrier` 的积压帧不作为返回画面。若 ring 头部因超限逐出已不是关键帧（无可解码 GOP），继续等下一个 IDR 重建 GOP，不返回无法解码的 delta 头。超时则返回当前最新可解码帧并标 `fresh:false`；无任何缓冲帧或仅剩无关键帧的 GOP 时报错。
- 未传 `barrier_90k` 时立即返回当前最新可解码帧并标 `fresh:true`。
- `capture` 回复内联 base64 PNG：`{ok, png_b64, width, height, pts_90k, fresh}`；`width`/`height` 为解码图像尺寸，`pts_90k` 为返回帧 PTS（无则 `null`）。
- 坐标与分辨率：`status` 的 `display`、输入校验、指针与触控换算统一使用投屏协商尺寸；投屏协商尺寸变化使旧指针失效；`lease-release`、`mirror-stop`、新设备 `mirror-start` 时清除指针。同一设备存活会话再次 `mirror-start` 复用会话，不清指针。

### 指针与叠层

- `pointer-move {x, y}`（owner 限定）：校验坐标落在投屏协商尺寸 `[0,width) × [0,height)` 内，存入租约的 `pointer`；回复 `{ok:true, pointer:{x,y}}`。
- `capture {pointer:true}` 在 PNG 编码前把指针画到解码画面上（按投屏协商尺寸定位）：macOS 风格箭头（黑色填充 + 白色描边，大小约屏高 1/12，纯 Rust 多边形扫描线填充，不引入新依赖）。
- `screenshot` 的 PNG 路径保持不叠指针；`capture` 缺省 `pointer=false`。

### 指针与注入动作的实时广播（预览 AI 指针）

**产品规则（用户要求，2026-12-31）**：AI 操作手机时，用户要能在「正在操作手机」侧边 Tab 与手机互联面板的预览画面上**实时看见 AI 的指针**：指针移动即时跟随，点击/长按处播放点击反馈，滑动沿轨迹移动。截图里画进 PNG 的静态指针保持不变，本节新增的是预览的实时指针。

- 事实源是 daemon：租约 `pointer`（`pointer-move` 写入）与每条注入动作的坐标 daemon 手上就有，广播不需要任何新状态。事件 JSON 两种：
  - `{"type":"pointer","x":<u32>,"y":<u32>,"client":<id>,"mono_ms":<u64>}` —— `pointer-move` 成功后发出；
  - `{"type":"input","kind":"tap|long-press|swipe|text|key|nav","x"?,"y"?,"x1"?,"y1"?,"x2"?,"y2"?,"ms"?,"client":<id>,"mono_ms":<u64>}` —— 每条通过校验的 `input` 动作一条，**在注入开始前**发出（滑动/长按注入同步耗时最长 2 秒，先发事件预览才能即时反馈）；tap/long-press 带 `x,y`，swipe 带 `x1,y1,x2,y2,ms`，text/key/nav 不带坐标字段（事件不携带文本内容与键值，避免把用户输入内容广播到预览链路）。
- 事件经 `StreamShared` 的有界队列（容量 64，满丢最旧）分发给所有 stream watcher，以视频帧同款信封 `kind=4` 写出（见 [`phone-connect-video-channel.md`](./phone-connect-video-channel.md)）；写入失败与视频帧一致按断开处理。事件是瞬时广播：不重放（新连接/重连从未来事件开始），投屏会话结束/`mirror-stop` 清流状态时一并清空队列。注入路径只做一次入队 + 唤醒，不加重控制主循环的同步耗时。
- 桌面 Host watcher 解析 kind=4（严格校验，损坏忽略），经 `IPhoneConnectService.onPointerEvent` RPC 事件下发给渲染进程；远端浏览器经远控 RPC 事件透传同样收到（不走视频压缩通道，也不进 HTTP 拉流/WebRTC 视频数据通道）。
- UI 覆盖层只在 `controlOwner` 为 `sandbox-<sessionId>`（AI 持控制权）时渲染：指针画成与截图一致的 macOS 风格箭头，`input` 事件同时驱动光标位置与点击反馈（`clickPointer` 编排不先 `pointer-move`，点击事件自身必须移动光标）；swipe 从起点动画到终点（时长取动作 `ms`，夹取 80–300ms）并在起终点播放反馈；坐标以 `status.display`（手机原始显示分辨率）为基准，覆盖层状态只保存手机坐标，渲染时按画布/容器**当前**矩形的尺寸换算成百分比（left/top）定位，并由尺寸监听在窗口或面板拉伸时立即重算——指针始终贴在画面里的同一手机位置，不冻结事件发生时的像素值；侧边栏按 cover（居中裁剪）参照容器、手机互联面板按 contain 参照画布矩形及相对容器偏移；桌面/Web 两端同构。桌面用户自己注入（`desktop-host`）不画——用户有真实光标。

### 设备哈希与最近应用

- `devices` 回复每台设备新增 `hash`：`SHA-256(did 的 UTF-8 字节)` 前 8 字节的小写十六进制（16 个 hex 字符）；`did` 仍保留，客户端可用 `hash` 做稳定匿名标识。
- `devices` 回复每项还带 `online: bool` 与 `discovered: bool`：`discovered=true, online=true` 为当前 mDNS 可见（正常在线）；`discovered=false, online=true` 为记住但当前未广播、后台确认仍可连接（熄屏待机，可显式唤醒）；`online=false` 为记住且探测/连接确认连不上（离线）。发现快照与记忆都为空时 `devices=[]`。
- `devices` 回复每项还带 `last_connected_ms`：daemon 记忆中该手机最近一次显式连接成功的时间（epoch 毫秒）；只被发现、从未连接成功过的手机为 `null`。合并实时发现与记忆时以记忆中的值为准，重启 daemon 后仍保留。
- `recent-apps` 回复去掉 icon 字节，只返回 `[{name, package}]`。

### 记住设备、在线判定与显式唤醒

- 唯一所有者：daemon 保存已连接/发现过的手机记忆，写在与 control 端点同目录的 `known-devices.json`；内容仅为非敏感元数据（did/name/ip/port/account_hash/last_seen/last_connected 时间戳），不保存配对密钥、token 或账号凭据。最多保留 32 台，按 did 去重，按最近使用排序；文件损坏或条目字段非法时忽略坏条目并正常启动；写入采用先写临时文件再替换的原子方式，失败不中断服务。只在首次发现、元数据变化或显式连接成功后落盘，mDNS 每轮刷新和后台探测结果不反复写盘。
- 记住时机：mDNS 发现到设备时合并进记忆；用户或 AI 发起 `mirror-start` 成功后更新该设备的名称/地址/最近使用时间，并记录最近一次连接成功时间（`last_connected_ms`）。重启 daemon 后先加载记忆，不等 mDNS 广播就能列出上次的手机。
- 合并与探测：`devices` 将实时 mDNS 设备与记忆按 did 合并，mDNS 数据优先并刷新地址与名称。对「记住但当前未广播」的设备，后台线程周期性（每 2 秒一轮，短超时约 500ms）只建立到配套端口 45879 的 TCP 连接后立刻关闭，用能否连上判定 `online`；不发任何字节、不进入认证协议、不点亮屏幕，也不阻塞 `status`/`devices` 快路径。每个地址/端口首次探测结果出来前保持 `online=true`，只有探测或显式连接确认连不上才变为 `online=false`；探测成功或手机重新出现在 mDNS 中立即恢复 `online=true`。
- 显式连接与唤醒：`mirror-start` 的查询目标先查实时 mDNS，命中则直接启动投屏（不唤醒）；未命中再查记忆，若目标是记忆设备则先做租约校验（他人持有未过期租约直接返回 `busy`，不唤醒手机），再调用配套软件签名 `WAKE`（只唤醒熄屏/屏保，不切换应用），成功后等待约 400ms 让屏幕稳定再启动投屏。配套端口连接失败/超时返回 `device offline`；配套软件明确拒绝返回 `wake failed`；旧版配套软件回复 `ERR invalid` 时兼容为按记忆地址直接尝试投屏。既未发现也无记忆时保留原有最长 4s 的发现等待，超时返回 `device not found`。查询设备列表、后台探测、预览轮询、`status` 心跳永远不触发唤醒。
- 错误分类：`mirror-start` 对记忆设备连接不上时返回 `device offline: <target>`；对已发现或记住的设备唤醒被拒时返回 `wake failed: <原因>`；完全找不到目标仍是 `device not found: <target>`。只有确认连不上（探测失败或显式连接失败）才允许 `online=false`，不能用列表为空推断手机离线。
- 客户端映射：桌面 Host 将 `online/discovered` 投影为设备状态 `status: "online" | "standby" | "offline"`（`online && discovered` → online；`online && !discovered` → standby；`!online` → offline），并按同账号优先、组内 online → standby → offline 稳定排序；旧版 daemon 缺这两个字段时按 `online=true, discovered=true` 兼容。JSVM `devices()` 同样返回 `status`，并把 `last_connected_ms` 投影为 `lastConnectedMs`（`null` 或旧版 daemon 缺字段时不带该键）。

### 截图与捕获解码

- AI 的 `screenshot`（PNG 扩展名）与 `capture` 主路径从投屏流当前 GOP 按原始分辨率解码：按屏障（或立即）取最新达标帧，从当前 GOP 的 IDR 起解码为 RGBA 后编码 PNG，指针叠层在同一解码输出上完成；PNG 的 width/height 与坐标基准均为 WFD 原始显示分辨率（用户明确要求，见顶部决策）。解码能力随平台：H.264 走 Windows Media Foundation，HEVC 走内置纯 Rust 解码器（不依赖 Windows「HEVC 视频扩展」），统一输出 BGRA / BT.709 limited-range，失败返回明确原因；PNG 编码目前仅 Windows 提供，其他平台明确报错并保留 `.h264/.hevc/.264` dump 调试路径。
- 验收：预览隐藏/重连、watcher 断开期间，真机 AI `capture`/`screenshot` 仍从投屏流拿到当前画面 PNG 且坐标正确（daemon 侧 AU ring 独立于 watcher 订阅）；`capture {pointer:true}` 叠层正常；投屏会话不存在或无可解码 GOP 时返回明确原因，不伪装成其他错误；`cargo test -p mc-daemon` 覆盖 PTS 偏移窗口、屏障等待与失败分支。

### 桌面 Host 适配（`phoneConnectService.ts`）

- 桌面 Host 的所有 daemon control 命令固定携带 `client: "desktop-host"`（含 `encodeInputCommand` 产出的 `input`）。
- 桌面 Host 在 daemon 存续期间每 10 秒发送 `status` 心跳（带 client）刷新租约 `last_seen`，静置超过 30 秒不会丢控制权；心跳不 publish 状态事件，避免冲掉错误横幅或触发解码器重配。
- 桌面 Host 暴露 `releaseControl()`：只发送 `lease-release`（不断开投屏流），供面板「释放控制权」按钮把控制权让给 JSVM/其他客户端。
- daemon 的 `busy` 回复投影为新的 `PhoneConnectErrorCode: "busy"`，locale 增加 `phoneConnect.error.busy` 文案；设备列表上方横幅可见（行为变更：原先 `mirror-start` 静默抢占，现在被其他客户端占用时报错并保留原因）。`busy` 错误横幅展示期间与 `command-failed` 一样暂停设备列表轮询，避免状态刷新把错误静默冲掉。
- watcher 连接后先收到当前 meta 快照（首个连接即使 generation 为 0 也先发 meta），再收到从当前 GOP 头（keyframe）开始的 AU；behind 重同步若 ring 头部已被逐出到非 keyframe，则跳过至下一个 IDR。meta 变化发送的是加锁时读到的快照 generation，发送期间再次变化会触发下一轮重发。
- Web 压缩目标与编码桥接（Host 侧）：
  - Host 持有 `streamConfig` 目标（默认 360×800、码率自动、编码自动、帧率 6）与 Web 编码协调状态：`actual`（当前 Web 编码器实际输出的分辨率/编码）、`measured`（最近约 3 秒编码 chunks 实测帧率/码率）、`applying`/`error`/`effective`；`effective` 在 Web 编码器实际输出满足目标（宽高 `0×0` 匹配任意原始尺寸；编码 `auto` 匹配任意输出编码）且无错误时为 true；未在 Web 观看（无 Web 视频订阅、未启动编码器）时为 true（没有应生效的压缩流）。
  - Web 编码控制走服务事件/方法：Host 在存在远端 Web 视频会话订阅且原始 WFD 流就绪时通过 `onWebEncoderControl` 下发 `{running:true, target, source, requestKeyframeId}`；订阅归零或原始流停止时下发 `running:false`；`requestIdr()` 对 Web 编码器递增 `requestKeyframeId` 强制下一帧关键帧。桌面渲染进程（仅桌面实例挂载）由 `usePhoneWebEncoder` 监听该事件：`running:true` 时调用 `openStream("web-encoder")` 订阅原始 AU、用 `PhoneScreenDecoder` 解码、缩放到目标分辨率（`0×0` 保持原始尺寸）并按目标帧率限帧、用 WebCodecs `VideoEncoder` 编码（支持 AV1、HEVC Annex-B 与 H.264 Annex-B；`auto` 按 AV1、HEVC、H.264 顺序逐个查询支持并实际配置，查询不支持或配置失败继续下一个候选，H.264 先 High 再 Baseline，显式指定编码只尝试该编码、不可用或配置失败明确报错且不改用其他编码，不使用 VP8；多显卡由 Chromium 使用当前活跃 GPU，硬件不可用时可由 WebCodecs 使用软件编码），编码后通过 `submitWebVideoMeta`（编码配置就绪/清空）、`submitWebVideoChunk`（`[seq, keyframe, data]`）、`reportWebEncoderError` 回传 Host。`running:false` 或卸载时关闭原始订阅并释放解码器/编码器、清空 Web meta。
  - 远端视频会话（HTTP 拉流 / WebRTC 视频数据通道）只订阅 Host 的 Web 压缩源，不直接消费 WFD 原始 `onVideo`；桌面本地 PC 预览仍消费 `onVideo` 原始流并直接解码渲染，不经过 Web 编码器。

### 验收场景（M2）

1. 租约：不同 `client` 的 `mirror-start` 回复 `busy` 并带 `owner`；受限命令在无租约/过期/他人租约下回复 `busy`；`lease-release`/`mirror-stop` 释放；超 30s 未活动视为过期；owner 任意命令刷新活动时间。
2. 屏障与截图：`input` 成功回复附带基于流 PTS 偏移窗口的 `fresh_barrier_90k`；`capture` 有屏障时等待投屏流出现达标帧并从 GOP IDR 起解码，超时返回最新可解码帧并 `fresh:false`，无屏障立即返回当前帧；无可解码 GOP 时继续等下一个 IDR，超时报明确错误；预览订阅断开/重连不影响 `capture` 与 `screenshot`。
3. 指针与坐标：`pointer-move` 按投屏协商尺寸校验、越界被拒；`capture {pointer:true}` 输出像素含黑填充与白描边、画面其余区域不变；投屏协商尺寸变化/释放/换设备时指针清除，同一设备存活会话再次 `mirror-start` 不清指针。
4. 设备哈希：`devices` 每项含 16 位 hex `hash` 且等于 SHA-256(did) 前缀；`recent-apps` 不含 `icon` 字段。
5. 串流默认与范围（Web 压缩参数）：默认目标 360×800、码率自动、编码自动、帧率 6；帧率 1 与 60 合法，0/61 拒绝；分辨率宽高需同时自定义或同时留空（留空语义为保持原始分辨率）；宽高/码率/编码/像素上限校验与 UI `parseStreamDraft` 一致；修改目标只重配 Web 编码器，不改变 WFD 原始分辨率、AI 截图/坐标与桌面预览；`resetStreamConfig()` 恢复默认；同设备存活会话再次 `mirror-start` 不重建控制器、不清空流、不重置 Web 目标；编码选择同时验证 WebCodecs 支持查询与实际配置，首选候选查询支持但配置抛错时 `auto` 继续下一候选并关闭失败编码器，显式编码失败直接报错不回退其他编码。
6. 命令编解码往返覆盖 `capture`、`pointer-move`、`lease-release` 与 `client` 字段；`cargo test -p mc-daemon` 通过。
6a. 流码率命令：`get-stream-config` / `update-stream-config` 编解码往返；非法码率（非整数、越界）拒绝；非 owner 回复 `busy`；`update-stream-config` 成功后 WFD 流以新码率上限重握手（RTSP worker 重建），`status` 与截图在重连后恢复正常；租约离开 `sandbox-*` client（释放、被夺权、TTL 过期、`mirror-stop`、会话 `Stopped`）后码率恢复默认 4_000_000；`request-idr` 500ms 节流（风暴被抑制）。
7. 真机验证（投屏流截图在预览隐藏/重连时可用、PTS 屏障等待、默认 Web 压缩目标 360×800 与改目标只重配 Web 编码器、租约抢占与释放）见 [`sandbox-phone-control.md`](./sandbox-phone-control.md) 的「真机验收清单」。
8. 记住设备与重启恢复：mDNS 发现过或显式连接成功过的手机写入记忆（按 did 去重、上限 32、损坏文件忽略坏条目、原子写盘、不存密钥/token）；daemon 重启且手机熄屏不广播 mDNS 时，`devices` 仍返回该手机且 `discovered=false, online=true`，不误报离线，也不发送唤醒数据。显式连接成功记录 `last_connected_ms`，mDNS 发现/元数据变化不改动它，重启后保留；从未连接成功过的手机该字段为 `null`。
9. 在线状态与显式唤醒：`devices`/`status`/预览轮询和后台探测不唤醒、不改变手机亮灭；探测或显式连接确认配套端口不可达后 `online=false`（`status=offline`），恢复可达自动回到 `online=true`；`mirror-start` 命中实时 mDNS 不唤醒，命中记忆但未广播时发送签名 `WAKE` 成功后再建立投屏；他人持有租约返回 `busy` 且不唤醒；记忆设备不可达返回 `device offline: <target>`，唤醒被拒返回 `wake failed: <原因>`，既未发现也无记忆才返回 `device not found: <target>`。
10. 端到端同步：桌面设备列表显示「熄屏待机」「已离线」状态且离线行禁用、待机行点击可连接唤醒；沙盒 `devices()` 与技能说明同步 `status`、唤醒行为与 `lastConnectedMs`；配套 APK 的 `WAKE` 握手、签名校验与旧版兼容路径有测试覆盖；列表轮询和后台探测期间真机保持熄屏。
11. 指针与注入广播：`pointer-move` 成功后与每条通过校验的 `input` 动作（注入开始前）各产生一条事件，watcher 以 `kind=4` 帧收到与本节格式一致的 JSON；队列有界（满丢最旧）、不重放、`mirror-stop`/会话结束清空；Host 严格解析后经 `onPointerEvent` 透传，损坏帧静默忽略；UI 只在 `controlOwner` 为 `sandbox-*` 时渲染覆盖层，桌面用户自注入（`desktop-host`）不画；覆盖层存储手机坐标、按当前画布/容器尺寸百分比定位，窗口或面板尺寸变化后指针仍落在画面的对应位置（不偏离）；真机上预览能看到 AI 指针移动与点击/滑动反馈（依赖真机项）。

## YCode 集成（M3）

### JSVM 手机控制（`apps/zcode-cli/packages/core`）

`JSVM` 活实例通过每会话 `SandboxPhoneHost` 复用 daemon 的 AI 控制协议：固定 `client = sandbox-<sessionId>`、租约心跳、指针句柄（TTL 60s、分辨率绑定）与 `input → barrier → capture` 编排；guest 暴露 `devices()` 与 `Phone`。daemon 未运行时 JSVM 宿主用随包 mcl 二进制自行拉起（对桌面端而言与用户手工启动的外部实例同语义：面板复用、`stopDaemon` 拒绝、登录后的重启逻辑不适用），不经桌面 `PhoneConnectService`。guest API、宿主状态、自动拉起规则与验收见 [`sandbox-phone-control.md`](./sandbox-phone-control.md)。

### 服务契约（`packages/services/src/phone-connect/`）

`IPhoneConnectService`（channel `phone-connect`，经 `createServiceDescriptor` 注册，与 mobile-remote-control 同款窗口级服务）：

| 成员                                                         | 说明                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getStatus()`                                                | 快照：`state`（daemon 进程轴 stopped/starting/running/error）+ `streaming` + `stream?`（daemon meta 透传：codec/width/height）                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `ensureDaemon()`                                             | 幂等：端点文件可 ping 通则复用（含用户手工启动的实例，不接管），否则 spawn                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `listDevices()`                                              | 转发 `devices` 命令，返回实时发现与 daemon 记忆合并后的设备（空表 = 从未发现且没有记忆，UI 给排查清单）；每项带 `status: "online"\|"standby"\|"offline"`；Host 用本地账号哈希比对每台设备的广播 `account_hash`，标注 `sameAccount: "yes"\|"no"\|"unknown"`（未登录或广播缺失 → unknown）                                                                                                                                                                                                                                                                                                                                            |
| `startMirror(target)` / `stopMirror()`                       | 转发 mirror-start（`did:xxx` / `name:xxx` / `ip:port`，daemon 内解析）/ mirror-stop，返回刷新后的 status                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `stopDaemon()`                                               | 只对**自己 spawn** 的 daemon 发 shutdown；复用的外部实例拒绝并报错                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `input(action)`                                              | 注入转发（tap/swipe/long-press/text/key/nav，手机像素坐标）。**高频路径**：不 `ensureDaemon`（投屏中 daemon 必然在跑）、成功后**不刷新 status**——注入不改变会话/流事实，而每次刷新会 publish 新状态并推动 UI 解码器 reconfigure（丢 delta 帧直到下一个 IDR），表现为每点一下画面冻结/跳变。失败不改写持久状态投影，只抛给调用方（UI 用临时错误横幅呈现原因，下一次成功输入或错误解除时清除）；进程/会话真的没了由 daemon 退出回调与 `Stopped` 事件归零流投影                                                                                       |
| `releaseControl()`                                           | 只发 `lease-release`（带 desktop-host），释放控制权但不断开投屏流；之后 `status.controlOwner` 变化，面板禁用输入直到重新连接/获取控制权                                                                                                                                                                                                                                                                                                                                                                                                            |
| `revokeSandboxControl(sessionId)`                            | 「正在操作手机」侧边 Tab 的关闭动作（见「AI 操作手机侧边 Tab」）：校验当前 `controlOwner` 确为 `sandbox-<sessionId>` 后，以该会话名义发 `lease-release`（daemon 客户端身份即自报字符串，无需 daemon 改动），随后刷新状态；归属不符（已被释放/被他人接管）视为已夺权成功，不报错。投屏流不断，面板不受影响                                                                                                                                                                                                                                          |
| `requestIdr()`                                               | 转发 `request-idr`（带 desktop-host）；解码器重同步/重开面板时请求新 IDR。失败不抛错也不改写状态（如当前 owner 不是桌面端时静默忽略）；daemon 内部 watcher 也可在自身缺少关键帧时自主请求新 IDR，不需要 UI 持有控制权                                                                                                                                                                                                                                                                                                                              |
| `applyStreamConfig(config)` / `resetStreamConfig()`          | 更新/恢复默认的 Web 端压缩目标（分辨率、码率、编码、帧率），只保存在运行中的桌面 Host 内存里，不写配置文件；校验失败直接报原因（中文原因与 UI `parseStreamDraft` 同一套规则），成功立即返回带新 `streamConfig` 的状态。只重配 Web 编码器：不重连手机 WFD 会话、不改变现有控制权归属（AI 持租约时保留）、不改变 AI 截图/坐标与桌面 PC 原始预览。`resetStreamConfig()` 恢复默认 360×800/码率自动/编码自动/帧率 6。`streamConfig.source` 恒为 `"web"`；`actual` 是 Web 编码器当前输出，`measured` 是最近约 3 秒实测值，`error` 为编码器/参数生效失败原因                                                                                                                                                                                                                                                                                                         |
| `openStream(subscriptionId)` / `closeStream(subscriptionId)` | 每次可见预览用自己的订阅标识登记/释放（重复打开同一标识幂等；同一连接内多个可见预览共用一条 watcher，最后一个订阅释放即断开 watcher TCP 并取消自动重连）。连接断开/页面崩溃时 Host 自动释放该连接的全部订阅。`openStream` 失败不抛错、不回滚订阅（daemon 后起属于标准时序，watcher 由 Host 状态刷新按需补连）。桌面本地 PC 预览与渲染进程 Web 编码器（`web-encoder` 订阅）消费原始 WFD 流；远端浏览器视频会话不消费原始 `onVideo`，只消费 Host 分发的 Web 压缩流 |
| `getAccount()`                                               | 本地小米账号状态：`mcl account`（退出码 0 = 已登录）+ `mcl cert-status`（退出码 0 = 设备证书包在，并从 `uid hash` 行解析账号哈希缓存于 Host 供设备比对）；二进制缺失时返回未登录，不抛错。**「已登录」≠「可用」**：账号在、证书包缺失（`--no-enroll` 登录过或 enroll 失败过）时 `loggedIn=true, certOk=false`，UI 显示证书缺失态                                                                                                                                                                                                                   |
| `startLogin()` / `cancelLogin()`                             | 扫码登录：spawn `mcl login --force`（**不带 `--open`**——它用 macOS 的 `open` 命令，Windows 上静默失败），Host 解析 stdout 的 `Login URL: <url>` 行（二维码内容本体）与 `expires in <N>s` 行（过期时长）；扫码成功后 mcl 就地 cert-enroll。**`--force` 硬要求**：mcl 换账号时覆盖账号材料但检测到证书包已存在就跳过重办，不带 `--force` 的重扫会留下旧账号证书、UI 误报「已登录」而 mirror 握手必失败；首次登录（无证书包）`--force` 无行为差异，同账号重扫 = 重办证书（与证书缺失修复语义一致）。cancel 杀进程。同一时刻只允许一个登录流程                                                                                                                                                                                                                                                                        |
| `onVideo`                                                    | 桌面本地窗口经本地通道消费的 AU 帧事件，payload 是 tuple `[seq, keyframe, Uint8Array]`——**必须用数组**：RPC 序列化对顶层元素逐个编码，Uint8Array 元素走零拷贝 Buffer 标签；对象字段会被 JSON fallback 编成 base64（+33% 体积且多两次编解码）。远端 attachment 隐藏该事件，浏览器端改从独立视频通道取画面（见 [`phone-connect-video-channel.md`](./phone-connect-video-channel.md)）                                                                                                                                                          |
| `onDidChangeStatus`                                          | 状态事件（Event 属性，ProxyChannel `on*` 约定）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `onPointerEvent`                                             | AI 指针/注入动作实时事件（Event 属性）：daemon stream watcher 的 `kind=4` 事件帧透传（`{type:"pointer"\|"input", …}`，见「指针与注入动作的实时广播」）；瞬时广播不重放、不缓存快照，UI 覆盖层据此在预览上画 AI 指针与点击反馈。远端 attachment 不隐藏该事件（浏览器经 RPC 事件透传同样收到，与 `onVideo` 走独立视频通道不同）                                                                                                                                                                             |
| `onWebEncoderControl`                                        | Host → 桌面渲染进程的 Web 编码控制事件（Event 属性）：`{running, target, source:{codec,width,height}|null, requestKeyframeId}`；仅在存在远端 Web 视频订阅且 WFD 原始流就绪时 `running:true`，订阅归零/原始流停止时 `running:false`；`requestKeyframeId` 递增触发强制关键帧。没有桌面渲染进程挂载编码器时 Web 端无画面，但 AI 截图与 PC 预览不受影响                                                                                                                                                                                                                                                                                                                                                             |
| `getWebEncoderControl()`                                     | 返回当前 Web 编码控制快照（渲染进程挂载/重连后先取快照再监听事件，避免错过早期控制）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `submitWebVideoMeta(meta)`                                   | 桌面渲染进程向 Host 提交 Web 编码器实际输出流信息 `{codec,width,height}`（`null` 表示编码器停止/清空）；Host 以此更新远端视频会话流信息与 `streamConfig.actual`                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `submitWebVideoChunk(chunk)`                                 | 桌面渲染进程提交编码后的 Web 视频帧 `[seq, keyframe, Uint8Array]`（tuple 约定同 `onVideo`）；Host 分发给所有远端视频会话并计入 `measured`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `reportWebEncoderError(error)`                               | 桌面渲染进程上报 Web 编码器错误（如浏览器不支持所选编码）；`null` 清除错误；错误写入 `streamConfig.error` 且 `effective:false`，不影响 WFD 原始流、AI 与 PC 预览                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `onDidChangeLogin`                                           | 登录流程事件：`{phase: idle\|waiting\|enrolling\|success\|failed, qrUrl?, expiresAt?, errorCode?, error?}`；`waiting` 携带登录链接（`Login URL:` 行，即二维码内容本体）与 `expiresAt`（解析 `expires in Ns` 行，收到行时刻 + N 秒），UI 在**设置页账号管理卡内**自绘二维码并显示剩余时长，不跳外部浏览器；`failed` 携带人话分类 `errorCode`（`qr-expired`/`cancelled`/`generic`），原始输出降级为 `error` 技术详情；`success` 后 Host 会停掉自己 spawn 且未在投屏的 daemon，**在投屏则置 `pendingDaemonRestart`，停止投屏后再重启**（避免复用旧身份的 daemon） |

### 状态所有者与事件序

```
UI hook(usePhoneConnect) ── RPC ──▶ IPhoneConnectService (Host runtime)
                                       │ daemon 进程轴的唯一所有者（spawn/退出监听/清理）
                                       │ 不保存投屏业务状态：会话/流事实一律透传 daemon status
  预览可见性（前端）                    │ stream watcher：可见预览订阅驱动，归零断开；连接断开自动回收订阅
                                       │ 远端浏览器经独立视频通道（HTTP 拉流 / WebRTC 视频数据通道）登记与释放订阅
                                       ▼
                     mcl mirror-serve（daemon，会话唯一所有者）
```

- Host 不轮询 daemon 会话状态：命令回复带最新事实（status/input 后跟随查询）；daemon 意外退出由 spawn 的 child exit 事件回调感知并落 `error`。唯一的周期请求是 10 秒租约心跳 `status`：回复的 `control.client` 与当前投影不同时走既有 `refreshFromDaemon` 发布（这是「AI 操作手机侧边 Tab」的感知来源；JSVM 拉起的 daemon 无 spawn 句柄，只能靠心跳感知归属变化）。heartbeat 本身仍不发状态事件，事件一律由 refresh 的 epoch 机制发出，避免双路径。
- daemon 存在性守望：daemon 未由本 Host spawn（JSVM 自动拉起/卡死强重启或用户手工启动）时，Host 每 3 秒检查端点文件；出现即 ping，可达则转入 running 并按计数补连 stream watcher——这与面板 `ensureDaemon()` 复用外部实例是同一条规则，只是把触发从「打开面板」扩展为「常驻守望」。JSVM 侧确认控制面卡死时会校验 `mirror-serve.pid` 进程名后强杀 `mcl` 并拉起新实例；原实例被终止后由本守望链路发现新端点。
- watcher socket 与 daemon 时序解耦（订阅意愿归可见预览，连接建立归 Host）：`openStream(id)` 登记订阅并尝试连接，失败保留订阅；`refreshFromDaemon` 仅在 daemon 健康且仍有订阅时补连；socket 意外断开（`streamSocket === socket` 判定）清空引用，但只有订阅数 >0 才按退避自动重连。订阅归零立即断开 socket 并取消所有补连定时器；`openStreamSocket` 在 `await` 之后重检订阅计数与连接代次，快速释放不会残留 socket；旧 socket 的 data 回调按 `streamSocket === socket` 丢弃。每条 Web/桌面连接持有自己的订阅集合，连接异常关闭时由 Host 一次性释放，避免页面崩溃后继续转发流量。
- 首帧顺序屏障：watcher 每个新连接关闭视频闸门并丢弃任何非关键帧，直到收到与当前 meta 匹配的关键帧；收到 meta 帧后 Host 先同步 publish 含 stream meta 的 `running` 状态（值未变复用 stream 引用），再打开闸门仅在下一帧是关键帧时放行并进入正常转发，否则保持等待。空 meta 清空队列并投影 `streaming:false`。保证 UI 在收到任何 AU 前已拿到 codec/分辨率；重开预览或重连后也不会把旧 GOP 残帧或旧参数画面配着新 meta 发出去。
- daemon watcher 关键帧与 meta 一致性：每次新连接/重连从关键帧开始；当前 ring 没有可用关键帧时主动请求新 IDR 并等待，绝不向 watcher 发送缺少关键帧的 delta；meta（分辨率/编码）变化时作废旧 GOP 与旧转发进度，等待新参数下的新关键帧再恢复；watcher 断开（含静帧期间对端关闭）必须在下一次发送前及时感知并结束转发，不能在无订阅者或页面已断开时堆积。
- 调试参数生效规则（用户明确要求：串流参数只作用于 Web 端压缩流）：桌面 Host 是 Web 压缩目标参数、Web 编码协调状态与 `streamConfig` 状态的唯一所有者；daemon 不持有串流参数，WFD 原始流与 `status.display` 始终是手机当前原始显示分辨率。状态同时回报 Web 目标值（分辨率宽高、码率、编码、帧率）、Web 编码器实际值（实际分辨率/编码）与实测值（最近约 3 秒实测帧率与码率）；Web 编码参数未被满足或编码器报错时 `effective:false` 并保留原因。只有原始显示分辨率真实变化（手机横竖屏/显示尺寸切换）才更新触控坐标映射并令旧 AI 指针句柄失效；修改 Web 压缩目标不影响 AI 坐标、AI 截图与桌面 PC 预览。
- 状态刷新 epoch：`refreshFromDaemon` 捕获调用时的命令 epoch 与刷新序号；命令失败/停止/daemon 退出会推进 epoch，旧回复不得覆盖更新的状态；较早的并发刷新在更晚的刷新已发出时被丢弃。
- 多窗口生命周期：spawn 通过进程内串行锁并二次 ping，避免两个窗口同时删除端点/各起一个 daemon；窗口 `dispose()` 在 daemon 仍在投屏或控制权属于其他 client 时不关闭 daemon，只发 `lease-release` 并留待其他窗口/JSVM 继续使用。JSVM 侧拉起的外部实例同语义（复用、不接管）；JSVM 侧的拉起顺序与冷却规则见 [`sandbox-phone-control.md`](./sandbox-phone-control.md)「daemon 自动拉起」。
- 会话结束的投影归零（daemon → Host → UI 单链路）：手机端断开/锁屏/网络断时 daemon 的 `Stopped` 事件**清空流 meta**（codec 空 / 尺寸 0），watcher 立即收到空 meta 帧 → Host `refreshFromDaemon` → `streaming=false` → 面板退出画面回设备列表。不清 session（回调在 controller 线程内，不能自锁 drop），`running` 保持 true 但 Host 投影由 codec 决定；再次 `mirror-start` 时 daemon take 旧 controller 换新。
- 会话非正常结束投影为错误而不是静默归零：`Stopped` 的 `reason` 不是 `"stopped"`（手机拒绝投屏授权、握手失败、手机断开/断网）时，Host `sessionStopFailure` 投影为 `state:"error", errorCode:"command-failed", streaming:false`——设备列表上方横幅显示原因并可重连该设备，不再静默无反应。同一条 `Stopped` 由 `state_seq` 去重（`lastHandledStopSeq`：同一 seq 只报一次，后续状态刷新恢复 running 投影）；`state_seq` 回退（换了新 daemon、计数从 0 重来）或 `spawnDaemon` 时重置去重记录，避免新实例的序号撞号被当成已报过。
- 进程轴失败归零流投影：`daemon-failed`（daemon 崩溃/不可达）发布 `streaming:false` 且不带 `stream`——保留 streaming=true 会让面板把冻结画面当活流渲染（错误卡片只在非投屏视图，用户看不到提示）；其余错误（`command-failed`/`binary-missing`）保留 `MirrorController` 事实（streaming 由 daemon 投影决定）。
- 状态刷新投影不继承旧错误的 `errorCode/error`（只保留 `state/streaming/stream/errorCode/error` 的有效组合：错误字段只在 `state === "error"` 时存在）。
- 流参数投影引用稳定：`projectDaemonReply` 在 codec/width/height 值未变时复用旧 `stream` 对象引用——`refreshFromDaemon` 每次 publish 新状态对象，UI 解码器 effect 按值（codec/width/height 原语）判断 reconfigure，无谓换引用不会重置解码器，丢掉后续 delta 帧直到下一个 IDR。UI 侧 `PhoneScreenDecoder.onStreamMeta` 同样值相同幂等跳过（纵深防御）。`PhoneConnectStatus` 额外透传 `controlOwner?`（daemon `control.client`）与 `locked?`（daemon `locked`）。
- 流转发无 Host 侧缓存：watcher 连接的第一帧总是当前 GOP 的 IDR（crates/mc-mirror ring 的 `collect_after(0)` 语义），前端解码器随 meta 变化（分辨率/编码）reconfigure。补连后同样从 IDR 冷启动，无需 Host 侧重放。
- 过载控制（弱网三层策略）后置到流传输调优里程碑；一期接受 TCP 缓冲语义。远端浏览器视频通道在 HTTP 拉流与 WebRTC 视频数据通道各自执行有界背压：写不动时丢帧并回到等待关键帧，不无限堆积；规则见 [`phone-connect-video-channel.md`](./phone-connect-video-channel.md)。
- daemon 二进制经 `ZCODE_PHONE_CONNECT_BINARY` 环境变量下发（main 的 `buildHostProcessEnv` 同款模式）；未解析到时 `ensureDaemon()` 明确报 `binary-missing`，不崩溃。命令路径（`listDevices`/`runCommand`）在 daemon 未就绪时必须抛出该真实根因，不得继续 `sendCommand` 让"端点文件不存在"的第二个错误掩盖它。内置产物分发见 M4「daemon 源码仓库化 / 产物分发」。

### 投屏码流完整性（RTP / TS / PES）

`mc-mirror` 的 `TsDemuxer` 负责在把视频 AU 交给 daemon ring 之前消除分片与传输异常；坏帧不得进入 UI 解码器：

- 视频 AU 以 Annex-B NAL / slice 边界聚合，而不是直接把单个 PES 当作 AU：HEVC 以 `first_slice_segment_in_pic_flag == 1`（以及 AUD/VPS/SPS/PPS 在已有 VCL 之后）区分新图，H.264 以 `first_mb_in_slice == 0`（以及 AUD/SPS/PPS 在已有 VCL 之后）区分新图；无起始码的续段 PES 与后续 slice NAL 追加到当前 AU，参数集在尚无 VCL 时并入下一张图。大帧（如 >65535 字节的 HEVC IDR）拆成多个无长度 PES 时必须等到下一个 AU 边界或 `flush()` 才输出完整 AU，绝不把首个分片当作截断关键帧输出。
- 有界 PES（`PES_packet_length != 0`）若自身包含新图起点且已收齐声明长度，保持到达最后一个 TS 包即输出的低延迟行为（即使前面带有 SEI 等非图 NAL）；它若不从新图起点开始则按续段处理。
- 跟踪 RTP 16-bit sequence（含 65535→0 回绕）与 MPEG-TS 4-bit continuity counter。重复或窗口内的迟到/乱序 RTP 包忽略；前向序号跳变（覆盖 16 的整数倍 TS 丢包导致的 continuity 盲区）或大幅回退视为丢包。continuity 不连续同样视为丢包。
- 丢包立即丢弃在途 PES 缓冲与正在聚合的 AU，置 `video_gap`（触发 `wfd_rtsp` 既有的 500ms 节流 `request-idr`），并进入等待关键帧状态：在收到完整关键帧 AU 之前丢弃所有 delta AU，避免残缺 GOP 进入 `AuRingBuffer` / watcher。第一条恢复的关键帧完整输出后回到正常转发。
- 验收场景：多 PES 拼接的大 HEVC IDR 在下一个 AU 边界前不输出，恢复后完整输出且使用首 PES 的 PTS；RTP 序号跳变（含 16 个 TS 包丢失）时不输出截断 IDR、delta 被丢弃、下一完整关键帧恢复；RTP 序号回绕连续接受；带前缀 SEI 的有界 PES 仍在收齐时立即输出；现有有界 PES 即时输出、音频与 PAT/PMT 用例保持通过。

### WFD 传输选择（UDP 优先，失败回退 TCP，2026-12-31 用户决策）

- `mcl` 的主屏投屏 WFD 会话默认在 M3 声明 `wfd_client_rtp_ports: RTP/AVP/UDP;unicast <port> 0 mode=play` 并以 UDP unicast 建流（用户明确决策：默认走 UDP，换取更低延迟；传输不开放给 AI 选择）。UDP 路径继续执行 `TsDemuxer` 的 RTP 序号/TS continuity 丢包检测、等待关键帧与 500ms 节流 IDR 请求。
- 历史背景：曾因 Wi-Fi UDP 零散丢包触发 IDR 请求风暴（长时间只出数帧）而默认 TCP interleaved 优先；`TsDemuxer` 丢包恢复补齐后按用户决策改回 UDP 优先，TCP 保留为回退路径。真机验收时重点复核 Wi-Fi 丢包场景的画面连续性。
- 回退（双向，按首选传输取反）：手机对当前传输的 SETUP 返回 `461 Unsupported Transport` 时，客户端自动改用另一传输重发 SETUP；UDP 优先时另加静默看门狗——PLAY 成功后 5 秒无任何视频字节视为 UDP 被网络环境拦截，按 TCP 优先重连一次（防防火墙拦 UDP 造成静默黑屏）。回退不关闭任何完整性保护。
- 验收场景：UDP 优先时 M3 回复声明 UDP、SETUP 成功并持续输出帧；手机拒绝 UDP（461）时自动改用 TCP interleaved 完成 SETUP/PLAY；UDP 建流后 5 秒无视频字节时自动按 TCP 重连并恢复出帧；副屏（应用窗口流）同样 UDP 优先。

### 消费链路接入点

1. `packages/shared/src/channels.ts`：`ServiceChannels.PhoneConnect`。
2. `packages/services/src/index.ts` 导出契约；`packages/services/src/node.ts` 导出 daemonClient（control 客户端、AU 帧装配器、daemon spawn）。
3. `packages/services/src/accessor.ts`：`phoneConnectService?`（可选，缺失时入口隐藏）。
4. `packages/client/src/remoteServiceAccess.ts`：`options.phoneConnect` 条件 proxy；桌面 renderer（main.tsx）传 true；远控 WebSocket / WebRTC 连接传 true，但远端浏览器经独立视频通道（WebRTC 视频数据通道优先，否则独立 HTTP 拉流）取画面、控制与状态仍走 RPC，不从 RPC 订阅 `onVideo`；桌面本地窗口保持原 `onVideo` 事件。
5. `packages/desktop/src/host/`：runtime `phoneConnectService.ts` + `index.ts` 注册（`initializedServices.register`）；remote workspace attachment 的 `excludeChannelNames` 追加该 channel（桌面窗口级能力不进远程 workspace attachment）。
6. UI：`usePhoneConnect` hook + `PhoneConnectDialog`（WebCodecs `VideoDecoder`，`format:"annexb"`，H.264 codec string `avc1.640029`、HEVC `hev1.1.6.L93.B0`）+ **设置页 "Computer Use" 分类入口**（attachment 提供该服务时渲染）。分类名字面使用 "Computer Use"，不译作「电脑控制」。

### 设置页入口（"Computer Use" 一级分组）

- 设置侧边栏新增 **"Computer Use" 一级分组**（与「基础设置」「模型」平级，组标题字面使用 "Computer Use"，不译作「电脑控制」）；组下的分区条目是**「小米手机控制」**（`phoneConnect` 分区：**账号管理卡**（账号状态行 + 扫码登录/切换账号 + 二维码流程，见「小米账号管理」）+ 入口行（打开面板 + 状态徽章））。
- 手机控制条目只在 `phoneConnectService` 可用时渲染（Web 直连 server 端无此服务 → 分区与整组都不出现）；CUA（`computerUse`）条目继续留在隐藏清单（插件实体未开源，入口可见即报 Plugin not found），"Computer Use" 分组的可见性完全由手机控制条目驱动。
- chrome「更多」菜单保留一个**快捷入口**（主入口仍在设置页）：可用性同样由 `phoneConnectService` 决定，点击打开同一个面板。命名统一：面板标题 = 设置条目 = 商店展示名，均为「小米手机控制」（zh）/ "Phone connect"（en）。

### 面板交互

**连接优先（面板打开 ≠ 启动服务）**：打开面板只显示**引导页**，不 spawn daemon、不搜索设备——「打开一个面板」是最轻的动作，不该绑定「拉起常驻进程」这个最重的动作。引导页包含：小米账号状态行（含证书状态，**只读**）与**「去设置」**入口（登录/切换账号在设置页账号管理卡完成，面板不内嵌登录流程）、主按钮**「连接手机」**、前置条件提示（同账号 + 同一 Wi-Fi）。用户点「连接手机」才执行 `ensureDaemon` + `devices` 搜索，成功后进入设备列表页。

**登录/证书是连接的硬前置**：未登录或设备证书缺失时「连接手机」按钮**禁用**（无证书 mirror 握手必失败，禁用而不是放行后报错），禁用原因以按钮下方一行 subtle 文案说明并指向设置页。

**错误状态归一（单一通道）**：错误只来自 Host 的 status 快照（`state === "error"`），设备区不自建第二份错误状态。错误呈现按所在页面分两形态：引导页/连接阶段失败 = 整卡（人话主文案按 errorCode 映射 + 技术详情次要行 + **重试** = 重新连接）；设备列表页内 `mirror-start` 失败及会话非正常结束（手机拒绝授权/手机断开）= 列表**上方横幅**（列表保留、可换设备），横幅的重试 = **重连上次选中的设备**。引导页不显示历史错误（用户还没做任何动作），此时状态徽章也固定中性「未连接」，不读 status。**错误横幅展示期间设备列表轮询暂停**（`command-failed`）：轮询会走 `ensureDaemon`，而它探测到 daemon 可达就把状态恢复成 running，会把刚展示的失败原因（手机拒绝投屏/已断开）在 ≤2s 内静默冲掉；错误由用户下一次操作（重连该设备 / 点选设备 / 返回）清除。`daemon-failed` 不暂停轮询——它需要自动重试恢复。

**小米账号管理（登录与切换账号都在设置页，2026-12-31 用户决策）**：账号管理卡放在设置页「小米手机控制」分区的入口行上方，面板只读账号状态并引导去设置。账号状态查询时机 = 账号管理卡挂载 + 面板打开（`mcl account` + `mcl cert-status`；入口行本身仍不 spawn 进程，查询由账号卡显式触发）。卡内扫码登录覆盖三种场景，**流程完全相同**（Host spawn `mcl login --force`，见接口契约表）：未登录显示「扫码登录」；已登录且证书齐全显示「切换账号」；证书缺失显示「扫码登录」用于修复。登录链接由 Host 从 stdout 解析 → 事件下发 UI → UI 在**设置分区内**自绘二维码并显示剩余时长；到期仍在 waiting 时该块就地变为「二维码已过期」+「重新扫码」按钮——**不自动重启**（mcl 到期自行报错退出，自动重启会与退出回调竞态）。失败按 `errorCode` 人话化（qr-expired →「二维码已过期，请重新扫码」、cancelled →「已取消登录」、generic →「登录未完成，请重试」），原始输出降级为次要行；**证书重办失败（enroll 报错退出）同样按登录失败呈现**，不静默保留旧证书误导「已登录」。成功给显式确认态（「登录成功」），只在本次挂载期间观察到 `success` 事件时显示（Host 保留登录事件，设置分区切走再切回/面板重开已是 `success` 属于上一次登录的历史，不重复展示；下次 startLogin 清除），随后刷新账号状态（账号哈希缓存随 getAccount 更新）。登录快照归 Host，设置页与面板共享同一份 login 状态（扫码中途打开面板，面板的连接按钮照样禁用）。

**设备列表页**：点选设备即 `mirror-start`（传 `did:xxx`，daemon 内解析地址）——不要求手动输入 IP，设备行**不展示 ip:port**（地址由 daemon 解析，排查信息归错误详情）。设备行显示状态：`online` 不加班标；`standby` 显示「熄屏待机」并允许点击（连接时由 daemon 显式唤醒）；`offline` 显示「已离线」且禁用点击，探测恢复在线后自动恢复可点。同账号标记：广播 `account_hash` 与本地账号哈希一致的设备带「同一账号」标记并排前，不一致的标「其他账号」排后（**不禁用点击**，失败走错误横幅），广播缺失的不标记；排序按同账号优先，组内 online → standby → offline。列表页提供返回引导页入口。**发现是轮询驱动的**：列表页打开且未投屏时每 2 秒查询一次 daemon 设备列表（含记忆与在线状态；`command-failed` 错误横幅展示期间暂停）——mDNS 是渐进发现，daemon 刚启动时首查常为空表，不轮询就必须手动刷新才能看到设备；失败静默（保留旧列表，错误由状态横幅呈现）；投屏建立即停轮询，投屏结束 effect 重跑立即补查。**没有手动刷新按钮**（轮询下冗余）。空列表（从未发现且没有记忆）即「正在搜索设备…」+ 排查清单（同一 Wi-Fi／手机互联服务已开启／手机登录同一账号）——轮询确实仍在进行，不设独立的「未发现设备」终态。

其余：

- 面板是 Dialog（与远控弹窗同模式）；关闭面板只释放本次预览订阅，**不** `stopMirror()`——手机连接与会话不受预览显隐影响。主动停止投屏（「停止投屏」按钮 / 断开动作）后留在**设备列表**（换设备/重连都在这里；会话中重开面板时 phase 初始化回引导页，直接停屏落引导页不符合刚用完投屏的上下文）。
- 面板只在同时满足“面板打开 + 正在显示投屏画面 + 页面/窗口可见”时持有预览订阅；引导页、设备列表页、投屏错误页和隐藏窗口不建立流连接。重新可见时先显示等待画面并等待新关键帧，不复用旧画布。
- 画面 canvas 以流分辨率渲染（`drawImage(VideoFrame)`）；触控按 `canvas 显示尺寸 → status.display`（投屏协商尺寸，即流分辨率）线性映射并 clamp 到手机像素坐标；pointer 序列判 tap / swipe（按 canvas 显示像素位移超 10px）/ long-press（按压超 500ms）。meta 变化后的解码器 reconfigure 与 canvas 尺寸对齐按 `codec/width/height` 原语值驱动——status 经 RPC 每次都是新对象（引用比较不可靠），且 `canvas.width = x` 即便值相同也会清空画布位图（表现为状态刷新时闪黑），只在值变化时改尺寸。解码器创建 effect 在 meta effect 之前，并在创建时应用当前 stream meta，重开面板不会漏配。解码器 WebCodecs codec string 取覆盖 1440×3200 的高 level（H.264 `avc1.640034`，HEVC `hev1.1.6.L150.B0`）；异步解码错误回调重置解码器状态、等下一个 IDR，并调用 `requestIdr()` 触发新关键帧。首帧渲染前显示「等待画面…」占位；`status.locked` 为 true 时显示「手机已锁屏」覆盖提示。
- 导航键（Home/Back/Recents）走 `input(kind:"nav")`；投屏工具条增加「释放控制权」按钮（`TID_PHONE_CONNECT_RELEASE`）。`controlOwner` 既不是 `desktop-host` 也不是缺省（他人持有或 `null` 无租约）时输入与释放按钮禁用并显示原因：他人持有显示「控制权属于 {owner}」，无租约显示「当前窗口没有控制权，请重新连接以获取」；输入失败在投屏区顶部显示临时错误横幅。

### AI 操作手机侧边 Tab（phone-use）

AI 会话经 JSVM 持有手机控制权（`controlOwner = sandbox-<sessionId>`）时，桌面与 Web 的侧边面板出现会话级「正在操作手机」Tab（参照 browser-use Tab 的建模：挂会话、按会话可见）。产品规则（用户已确认）：

- **只出现，不展开**：Tab 出现在侧边面板 Tab 条，面板不自动展开；用户点开才显示画面。
- **只在可见时连接预览**：侧栏展开、当前正选中这个手机预览标签且页面/窗口可见时才订阅画面；收起侧栏、切换标签、切换对话、窗口最小化或页面进入后台时立即释放预览订阅、释放解码并清空旧画面。再次可见才建立新连接，先显示等待画面并等待新关键帧。隐藏期间 AI 与手机的控制连接保持原样，截图/点击/继续操作不受影响。
- **只观看**：Tab 内容是只读画面（与手动面板复用同一预览流订阅/解码），不注入输入、不抢控制权；想操作就关 Tab（夺权）或用手机互联面板。画面完整显示在预览区内：按预览区尺寸等比缩放，保持手机画面比例不变形，不裁切画面，放不满的区域留黑边（与手动面板内嵌小窗一致；用户已确认「铺满画面」不含裁切）。
- **AI 指针可视化**：画面上叠加实时 AI 指针（见「指针与注入动作的实时广播」）：`onPointerEvent` 事件驱动，macOS 风格箭头跟随 AI 指针位置平滑移动，点击/长按播放一次涟漪反馈、滑动沿起终点动画；覆盖层不拦截任何指针事件。手机互联面板在 AI 持控制权期间同样显示该覆盖层（画面照常渲染、输入被锁），桌面用户自己操作时不显示。
- **关 Tab 即夺权**：关闭 Tab 先调用 `revokeSandboxControl(sessionId)`（host 校验归属后以 `sandbox-<sessionId>` 名义发 `lease-release`，投屏流不断），成功后才删 Tab 壳——对齐 browser Tab「先授权后删壳」的关闭模式。AI 的下一个手机操作立即失败并按 [`sandbox-phone-control.md`](./sandbox-phone-control.md)「用户夺权与 AI 行为规则」先报告再问，不自动重抢。
- **生命周期由归属变化驱动**（单一事实源是 daemon 的 `control.client`，UI 不存第二份租约事实）：`controlOwner` 从空/其他值变为 `sandbox-<sid>` 且该会话已知 → 建 Tab；从 `sandbox-<sid>` 变出（AI 释放/会话结束/手机断开）→ 自动删 Tab，无需夺权命令。同一归属持续期间用户手动关掉的 Tab 不重建。
- **Tab 出现的感知链路（host 侧补两条既有缺口）**：① daemon 存在性守望——host 未感知 daemon 时每 3 秒检查端点文件，出现即 ping 转入 running（覆盖 JSVM 自动拉起/用户手工启动的实例）；② 心跳归属发布——daemon 心跳 `status` 回复的 `control.client` 与当前投影不同时走既有 `refreshFromDaemon` 发布（epoch 防串台），不新增轮询路径。Tab 最迟在 AI 拿到控制权后约一个心跳周期（10 秒）出现。
- **桌面与 Web 同构**：Tab 派生/关闭逻辑在共享 UI（`packages/ui`），手机互联服务在桌面 MessagePort 与远控 WS/WebRTC 链路上都已可用，Web 远控天然获得同一行为；夺权命令走手机互联服务（两端都有），不依赖桌面独有桥接；Web 端画面走独立视频通道，不从 RPC 事件取帧（见 [`phone-connect-video-channel.md`](./phone-connect-video-channel.md)）。
- **AI 接管效果**：控制权持有者为 `sandbox-<sessionId>` 且投屏会话存活期间，daemon 经配对签名通知手机进入 AI 接管；手机按设置自动降低屏幕亮度并把全部声音调到设定值（默认最低亮度与 0），结束/超时后自动恢复，不影响画面与声音采集；设置由手机侧唯一持有，AI 经沙盒接口读写（见 [`phone-connect-ai-takeover.md`](./phone-connect-ai-takeover.md)）。

## 插件形态（M4）

- 插件包：`apps/zcode-cli/packages/phone-connect-plugin/`，对齐 `browser-use-plugin` 的结构（`.zcode-plugin/plugin.json` + `SKILL.md` + doctor）。
- **注册链路（两处缺一不可，漏任一处插件商店都看不到该插件）**：
  1. `apps/zcode-cli/packages/bootstrap/src/app/official-plugin-definitions.ts`：官方插件定义（listing + requiredSeedPaths + rootCandidates）——Agent 首启 seed 与商店列表的数据源；
  2. `packages/desktop/scripts/stage-official-plugins.mjs` 的 `OFFICIAL_PLUGIN_STAGING_LIST`：桌面打包/开发暂存清单——把插件包拷进 `bundled-agents/<platform>/glm/packages/`。
- 本插件为纯内容型（manifest + skill 正文 + doctor 脚本，无 runtime 构建产物），对齐 `plugin-creator` / `sandbox` 模式，`defaultEnabled: true`。`control-phone` skill 只通过 JSVM 的 `devices()` / `Phone` 操作手机，不再携带独立客户端脚本；`doctor.mjs` 保留为独立诊断命令。
- doctor 检查项：内置产物（`mcl`）存在与版本、`mirror-serve` 端点文件可读、control ping 通、小米账号证书包存在（`recent-apps`/通知同步需要）。
- daemon 源码仓库化（已落地）：mi-connect-lite Rust workspace 整体搬入本仓库 `crates/`（10 个 crate；上游 GUI `apps/`、`mc-ffi`、CI、docs 不搬）。上游为 CakeAL/mi-connect-lite（MIT，基线 711aa3e），mirror-serve 扩展（AU 流出口、control 命令、devices 自动发现）为本仓库新增，托管登记见 `third-party/copied-components.json`。**commit 即版本，无版本钉**：daemon 与 YCode 侧协议改动（mcl 命令 ↔ `decodeDevicesReply` 等）在同一提交内原子完成；上游不再同步。
- 产物分发：`pnpm prepare:phone-connect` 在仓库内 `cargo build --release -p mc-daemon`（增量幂等，源码与产物已一致时跳过替换）拷入 `bundled-tools/<platform>/phone-connect/`，`VERSION` 记录 commit、`SOURCE_HASH` 记录 `crates/` 源码指纹（遍历 `crates/` 下除 `target/` 外全部文件，按相对路径排序后计算 SHA-256）；`phone-connect-release-plan.mjs` 三方对账（prepare/dev 自检/打包）。
  - **新鲜度是产物有效性的一部分**：`phone-connect-release-plan.mjs` 的 `isBundledPhoneConnectFresh` 要求二进制存在且 `SOURCE_HASH` 等于当前 `crates/` 的源码指纹；缺少 `SOURCE_HASH` 的旧产物一律视为过期。`ensure-local-runtime-assets` 的 `isReady` 与 electron-builder 的 afterPack 断言都按该新鲜度判定：源码变更后 dev 启动会自动重跑 `prepare:phone-connect`，打包时本机有产物但源码指纹不一致则阻断。`prepare-runtime-assets` 也纳入 `prepare:phone-connect`，避免生产构建打包上一轮遗留的旧二进制。预编译启动（`start-desktop-prebuilt`）在既有产物齐全但内置 mcl 过期时也触发一次构建，其余产物仍保持"存在即复用"。
  - **安全替换与占用失败**：prepare 不删除整个输出目录；先把二进制写到同目录临时文件（含 chmod / macOS ad-hoc codesign），再用原子 rename 替换目标二进制，最后写 `SOURCE_HASH` 与 `VERSION`。Windows 上旧 YCode 或残留 daemon 正在运行时会锁定 `mcl.exe`，rename 失败必须保留旧产物、清理临时文件，并报出包含"完全退出 YCode 后重试"的明确错误，不留下半成品目录。
  - **降级语义**：electron-builder 按产物存在性条件映射 extraResources（`resources/tools/phone-connect`）并在 afterPack 做存在与新鲜度断言；dev 自检（ensure-local-runtime-assets）标 optional——无 cargo 的机器不阻断 dev（警告 + rustup 指引），运行时报 `binary-missing` 并可 `ZCODE_PHONE_CONNECT_BINARY` 显式路径兜底；运行时解析优先随包产物（`resolveBundledPhoneConnectBinaryPath`）。打包机（内部 CI）需安装 Rust 工具链；macOS 产物需 chmod +x 与 ad-hoc codesign（prepare 脚本已处理）。

## 验收场景

一期（无真机可验部分已完成；真机项待用户安排）：

1. crates/：`cargo check --workspace` 清零、`cargo test -p mc-daemon` 全过、clippy 全绿（已达成）。
2. 真机 M1 验证清单（等真机）：
   - AU 流实际参数（GOP 长度/码率/自适应行为）；
   - 投屏编码实测为 HEVC 1080×2400：检查能否协商固定 H.264（非必需；HEVC 已由内置解码器支持截图/捕获）；
   - 投屏帧分辨率与注入坐标系一致性；
   - `open_window` 后主屏表现（PRD 开放问题 2）；
   - `preferred_video_size` RTSP 协商实际效果；
   - `screenshot` PNG 输出正确性（色彩/分辨率）。
3. YCode 集成（M3）：
   - Host 能 spawn daemon、control ping、消费 AU 流并经 RPC 到 renderer 出画面；
   - 黑屏回归：先打开面板（此时 daemon 未起）、再点「连接手机」完成投屏，画面必须出现——订阅在 daemon 未就绪时不丢失，状态刷新自动补连 watcher；
   - 会话结束回归：投屏中在手机端断开/锁屏/断网 → daemon 清空流 meta → 面板自动退出画面回到设备列表（不再永远停在「投屏中 + 冻结画面」）；再次点选设备可重新建会话；手机拒绝投屏授权/握手失败/断网导致会话非正常结束时，设备列表上方出现「手机未响应操作」错误横幅并展示原因，横幅重试重连上次选中的设备（不再静默无反应），横幅展示期间轮询暂停（不被 ensureDaemon 恢复静默冲掉）；
   - daemon 崩溃回归：投屏中 daemon 意外退出 → 流投影归零（streaming=false、无 stream）、面板退出画面回设备列表并显示「手机互联服务异常」错误（可重试重新拉起 daemon），不再停留在冻结画面；
   - 注入不扰动回归：投屏中连续点击/滑动时画面连续更新（每次注入不得重置解码器、不得 flash 黑屏或冻结；单次注入被 daemon 拒绝只记日志，不改写状态徽章）；
   - 远端浏览器经独立视频通道（WebRTC 视频数据通道优先，否则独立 HTTP 拉流）看到同一画面并可注入；控制通道不承载画面帧；
   - 面板关闭不停止后端会话（解耦验证）；
   - 断流重连后画面从最新 IDR 恢复，控制不中断；
   - 设置页 "Computer Use" 分类可见、小米手机控制入口可打开面板；chrome「更多」菜单快捷入口可打开同一面板；面板引导页账号行为只读状态 + 「去设置」，点击跳到设置页 phoneConnect 分区并关闭面板；
   - 打开面板只显示引导页（不 spawn daemon、不显示搜索转圈）；点「连接手机」才启动服务并搜索；设备列表随 mDNS 渐进发现**自动出现并持续刷新**（无需手动刷新，面板无刷新按钮），点选即建会话；
   - 未登录小米账号时「连接手机」按钮禁用并说明原因且指向设置页；设置页账号管理卡点「扫码登录」后二维码在设置分区内渲染并显示剩余时长，手机确认后显示登录成功且账号状态刷新；证书缺失时账号行显示证书缺失态并引导重新扫码；
   - 登录失败按 errorCode 人话化（二维码过期 →「二维码已过期，请重新扫码」+ 重新扫码入口），不直出 mcl 英文原文；登录成功后设置分区切走再切回/面板重开不重复显示「登录成功」；已登录且证书齐全时账号管理卡显示「切换账号」，重扫后账号切换且设备证书重办（mcl login 带 `--force`，换账号不留旧证书）；
   - 投屏中点击「停止投屏」后停留在设备列表（可直接换设备/重连），不落回引导页；
   - 服务启动失败时设备区不出现搜索转圈，错误卡片有人话主文案、技术详情与「重试」；设备列表页内点选投屏失败时列表保留（错误为上方横幅），横幅重试重连该设备；
   - 已登录账号的设备列表中，同账号设备带「同一账号」标记排前，其他账号设备标「其他账号」排后，设备行不展示 ip:port；
   - 插件商店能搜到 phone-connect（两处注册清单生效，Agent 可用 control-phone skill 操控手机）。
   - 「正在操作手机」侧边 Tab（与 [`sandbox-phone-control.md`](./sandbox-phone-control.md) 验收 10–13 联动）：AI 会话经 JSVM 拿到控制权后 ≤1 个心跳周期，桌面侧边 Tab 条出现「正在操作手机」Tab 且**面板不自动展开**；点开且可见时显示只读实时画面；关 Tab → 控制权回到无主，AI 下一步操作失败并按「先报告再问」规则提示，投屏流与面板不受影响；AI 主动释放/会话结束 → Tab 自动消失；同一归属持续期间手动关掉的 Tab 不重建；侧栏收起、切换标签/对话、窗口最小化或页面进后台时预览连接必须断开且清空旧画面，重新可见先等待再从新关键帧恢复，期间 AI 与手机连接保持、AI 操作继续；多个可见预览共用一个接收通道，关闭一个不影响另一个；最后一个预览关闭或 Web 连接异常断开后不再接收/推送画面流量；桌面与手机 Web 远控两侧行为一致。
   - Web 压缩调试参数：Web 端手机互联面板运行态的「浏览器观看画面设置」折叠区（桌面客户端手机面板、桌面「手机远控」弹窗、AI 只读侧边预览都不显示）可设置 Web 压缩流的分辨率（档位/自定义；默认 360×800；留空 `0×0` 表示保持原始分辨率）、码率、编码（自动/AV1/HEVC/H.264）、帧率（默认 6，范围 1～60）；Web 端修改同一份 Host 配置；非法输入给出明确原因；应用后保留当前控制权、现有画面与手机投屏会话，不改变 AI 截图/坐标与桌面 PC 原始预览；状态显示目标值、Web 编码器实际值（输出分辨率/编码）与实测帧率/码率，编码器未满足目标或报错时显示 `未生效` 与原因；目标只存于运行中的桌面 Host 内存，恢复默认（360×800、帧率 6）或 Host 重启后回到默认值；只有原始显示分辨率变化时旧 AI 指针句柄才失效。
   - 原始画面解耦：预览隐藏/重连、watcher 断开、修改 Web 压缩参数期间，真机 AI 截图和操作仍正常且画面为原始分辨率（全部来自 WFD 投屏流 GOP 解码）；桌面 PC 预览始终显示 WFD 原始分辨率、不压缩、不做视频编码，并以每秒最多 6 次（默认 6 帧）刷新画布（桌面手机面板与 AI 只读侧边预览一致）；同设备重新接管/打开手机不重置 Web 压缩目标；Web 端观看时才按目标参数压缩，且不影响 AI 与 PC；电脑端本地预览、侧边只读预览、手动投屏面板与桌面「手机远控」弹窗都不显示该设置区。

## 边界

- 不修改既有远控（mobile-remote-control）链路的任何语义；phone-connect 只是其上的一个消费者。
- 不为手机另起 Agent、Local Host 或远程会话（复用仓库既有 attachment 规则）。
- daemon 属于外部进程：YCode 只管理自己 spawn 的实例（桌面面板与 JSVM 自动拉起/卡死强重启各自 spawn 的实例各自负责生命周期，JSVM 拉起的 daemon 对桌面端按「外部实例」同语义复用），不接管用户手工启动的 `mcl mirror-serve`；JSVM 仅在确认控制面连续无响应且 PID 文件校验进程名为 `mcl` 时终止挂死实例，不读取或改写桌面状态。
