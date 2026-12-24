# Spec: 小米手机互联插件（phone-connect）

## 目标

让 YCode（桌面与远端浏览器）能控制一台已登录同一小米账号的 HyperOS 手机：看到手机画面（截图与实时流）、注入触控/文本/按键、启动应用。面向所有用户分发。

实现复用 mi-connect-lite fork（`C:/Users/MPC/projects/phone-control/mi-connect-lite`，分支 `phone-connect`）的 `mcl mirror-serve` 常驻服务：fork 负责小米 Lyra/miexpress 私有协议握手、WFD 投屏会话与输入注入（这部分无法在 YCode 仓库内实现）；YCode 负责插件封装、daemon 生命周期、AU 流消费与 UI。产品全貌与分期见 `C:/Users/MPC/projects/phone-control/PRD.md`（v0.2）。

## 已决事项（与 PRD 一致）

- 传输纯 TCP：公网链路（Cloudflare tunnel/localtunnel）不支持 UDP，画面与控制全部走既有远控链路（TLS + 配对 token）。
- 编码固定 H.264 先行（HEVC 能协商则兼容），AV1 后置（无硬编需求）。
- daemon 全程零解码零重编码：手机编码的 H.264 Annex-B AU 原样转发，前端 WebCodecs 解码。
- 弱网三层策略：丢 GOP（停转发 + 主动 IDR）→ 降分辨率 → 掐断重连（新连接从最新 IDR + 降级配置起步）。细节后置到流传输调优里程碑。
- 投屏会话与面板显隐解耦：面板显隐是纯前端状态，后端会话由消费者（截图/面板）驱动启停。
- 并发：单会话独占，其他会话无法接管；已接受的 busy/running 输入沿用 `CommandInbox` 串行 admission。
- 锁屏/息屏、公网画面加密（另做）、App 行为风控（R6）、敏感操作确认：均不做。
- OCR 解析层挪第二期；一期只交付画面与控制原语。

## 状态所有者与事件顺序

```
手机(HyperOS/WFD)
  └─ RTSP/RTP(TCP interleaved) ─▶ mcl mirror-serve（fork daemon，唯一会话所有者）
       ├─ MirrorController：会话生命周期、注入、open_window、query_recent、request_keyframe
       ├─ AuRingBuffer：仅保留当前 GOP（IDR 清空前序、超限逐出最老）
       ├─ StreamServer：loopback TCP 出口，[kind u8][flags u8][seq u64 LE][len u32 BE][payload]
       │     kind 1=AU（flags bit0=keyframe）、2=meta JSON（codec/width/height）
       │     慢消费者只在自身 TCP backpressure 阻塞，落后即 resync 到最新 IDR
       ├─ control 端点：Windows loopback TCP + token（端点文件
       │     %APPDATA%\mcl\mirror-serve\control.json / stream.json）；一行 JSON 命令一行 JSON 回复
       └─ screenshot：dump GOP(.h264) 或 软件 MFT 解码最新帧 → PNG

YCode Host（desktop main / host）
  └─ PhoneConnectService：daemon 生命周期（spawn/健康检查/重启）、
       control 客户端（状态/启动/停止/注入/截图/IDR 转发）、
       AU 流消费（一条 watcher 连接 → RPC 二进制通道 / 远控链路转发）
       —— 不保存投屏业务状态，只做转发与生命周期

Renderer（桌面）/ 远端浏览器（web-remote-replayable）
  └─ WebCodecs VideoDecoder（avc.format:"annexb"）解码渲染；
     面板显隐纯前端状态；触控坐标按手机像素坐标映射后经 Host 转发
```

- 会话唯一所有者是 daemon：同一时刻一条手机投屏流，YCode Host 崩溃重启后通过 `status` 命令重新发现会话，不重建第无数条控制器路径。
- Host 不在 daemon 之外维护镜像分辨率/编码参数等事实；一切以 `status` 回复与 stream meta 为准。
- 前端不直接连 daemon（loopback 边界）：桌面 renderer 与远端浏览器统一走 Host 转发，远端场景天然复用既有远控鉴权链路。

## 控制协议（fork 已实现，YCode 消费）

`mcl mirror-serve` 子命令：`--to <did|name|ip:port>`（缺省则等 control 命令）、`--did/--name/--width/--height`。

命令（一行 JSON，回复一行 JSON）：

| command | 参数 | 说明 |
| --- | --- | --- |
| `status` | — | 会话/流/ring 状态（含 stream codec/width/height/frames/bytes、state 事件） |
| `mirror-start` | `peer: "ip:port"` | 打开投屏会话 |
| `mirror-stop` | — | 关闭会话 |
| `input` | `kind: tap\|swipe\|long-press\|text\|key\|nav` + 坐标/文本/码 | 注入；坐标为手机像素坐标 |
| `screenshot` | `path` | `.h264/.hevc/.264` dump GOP；其余扩展名解码最新帧为 PNG |
| `start-app` | `package` | 按包名在手机虚拟屏启动应用 |
| `recent-apps` | — | 最近应用（需账号证书包） |
| `request-idr` | — | 主动请求 IDR（弱网重同步入口） |
| `shutdown` | — | 停止 daemon |

## 插件形态（M4）

- 插件包：`apps/zcode-cli/packages/phone-connect-plugin/`，对齐 `browser-use-plugin` 的结构（`.zcode-plugin/plugin.json` + `SKILL.md` + doctor）。
- doctor 检查项：fork 产物（`mcl`）存在与版本、`mirror-serve` 端点文件可读、control ping 通、小米账号证书包存在（`recent-apps`/通知同步需要）。
- fork 产物分发：一期随 YCode 桌面安装包内置 `mcl.exe`（Windows）；构建脚本从 fork `cargo build --release -p mc-daemon` 取产物。

## 验收场景

一期（无真机可验部分已完成；真机项待用户安排）：

1. fork：`cargo check --workspace` 清零、`cargo test -p mc-daemon` 全过、clippy 全绿（已达成）。
2. 真机 M1 验证清单（等真机）：
   - AU 流实际参数（GOP 长度/码率/自适应行为）；
   - 能否协商固定 H.264（排除 HEVC 分支）；
   - 投屏帧分辨率与注入坐标系一致性；
   - `open_window` 后主屏表现（PRD 开放问题 2）；
   - `preferred_video_size` RTSP 协商实际效果；
   - `screenshot` PNG 输出正确性（色彩/分辨率）。
3. YCode 集成（M3）：
   - Host 能 spawn daemon、control ping、消费 AU 流并经 RPC 到 renderer 出画面；
   - 远端浏览器（既有远控链路）看到同一画面并可注入；
   - 面板关闭不停止后端会话（解耦验证）；
   - 断流重连后画面从最新 IDR 恢复，控制不中断。

## 边界

- 不修改既有远控（mobile-remote-control）链路的任何语义；phone-connect 只是其上的一个消费者。
- 不为手机另起 Agent、Local Host 或远程会话（复用仓库既有 attachment 规则）。
- daemon 属于外部进程：YCode 只管理自己 spawn 的实例，不接管用户手工启动的 `mcl mirror-serve`（端点文件已被占用时报错并提示）。
