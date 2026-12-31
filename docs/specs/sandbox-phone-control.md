# Spec: JSVM 手机控制（Phone / devices）

## 目标

`JSVM` 活实例可以列出局域网发现的小米/HyperOS 手机，并在租约约束下看画面、点按、滑动、输入文本、按键与启动应用。手机控制复用 `mcl mirror-serve` daemon（见 [`phone-connect-mirror-plugin.md`](./phone-connect-mirror-plugin.md) 的「AI 控制协议」），JSVM 不直连手机。daemon 通常由桌面端手机互联面板拉起；服务未运行时，JSVM 宿主可用随包分发的 mcl 二进制自行拉起（见「daemon 自动拉起」），拉起的实例对桌面端而言与用户手工启动的外部实例同语义。

- 手机侧控制权（owner 租约、真新帧屏障、`capture` PNG、指针叠层）由 daemon 唯一裁定。
- 每个 `JSVM` 会话对应一个固定 `client`（`sandbox-<sessionId>`）；主线程宿主维护租约心跳与不透明指针句柄。
- guest 只拿到设备哈希、不透明指针句柄与 `TinyImage` 图片对象；图片对象可直接交给 `emitImage(image)` 或 `image.ocr()`。

## 产品规则

### 手机端前提（配套 APK）

- 目标手机为小米 HyperOS，需登录与桌面相同的小米账号、开启互联/跨屏协作、与电脑同网。
- 允许在手机上安装配套 APK「YCode 互联」（源码 `apps/phonekeeper/`）：首次安装后打开 App 自动检测并引导开启权限；权限齐全后屏幕亮灭遵循系统规则：按电源键息屏后保持熄灭、未插电息屏不自动点亮；插电且无触控达到系统屏幕超时后进入纯黑屏保（轻触退出、不弹锁屏），屏保期间按电源键或拔电立即退出并保持熄灭；投屏/协同期间不自动点亮或常亮当前应用，用户或 AI 明确发起投屏连接时经受认证的唤醒命令显式唤醒，设备列表查询、后台探测和预览轮询不会点亮屏幕；重启后保活，后续不再需要 ADB 自动唤醒手机。配套 APK 同时提供受认证的拉起应用命令与显式唤醒命令（TCP 45879，密钥由桌面身份证书包派生并在首次安装时经 ADB 配对）：拉起应用用于在手机主画面启动任意已安装应用，未配对、未安装或无启动入口时拒绝；显式唤醒只退出屏保、刷新活动计时并仅在熄屏时短暂点亮屏幕，不启动或切换应用。
- AI 接管时配套 APK 按手机端设置自动降低屏幕亮度并把全部声音调到设定值，AI 接管结束、超时或服务销毁后恢复原值；手机端设置 JSON 由配套 APK 唯一持有，沙盒通过 `Phone.getSettings()` / `Phone.updateSettings(patch)` 读取与提交部分修改，daemon 校验控制权持有者后经配对签名命令转发且不缓存；详细规则见 [`phone-connect-ai-takeover.md`](./phone-connect-ai-takeover.md)。
- 配套 APK 还提供独立认证的原始画面服务（TCP 45881，同一配对密钥）：`SIZE` 返回手机原生显示分辨率，`CAPTURE` 从共享采集核心直接读取最新原始 RGBA 帧（可按手机时间戳等待屏障），传输时做 zlib 无损压缩、daemon 解压还原原始像素，不依赖视频编码连接、串流参数、关键帧或码流缓冲；未启动投屏/无预览时只要授权有效也能取原始画面。视频编码只是共享采集核心的可替换消费者，默认 360×800，帧率 1～60。
- 配套 APK 另提供独立认证的通知服务（TCP 45882，同一配对密钥，签名域 `notif`，持久多命令连接）：读取手机当前通知（包名、应用显示名、标题/正文/副标题/大文本、到达与展示时间、是否可清除）与清除通知，依赖系统「通知使用权」（权限清单第 8 项）；与小米互联锁屏通知同步无关，详情见 [`phone-connect-notifications.md`](./phone-connect-notifications.md)。
- 共享采集核心必须自检画面管线是否仍在更新。小米互联/协同会话结束（`synergy_mode` 由 1 变为 0）、采集显示被系统移除或失效、手机亮屏、启动应用，或带屏障请求在超时前一直收不到新帧时，配套软件要主动重建采集显示（在不结束当前屏幕录制授权的前提下优先复用现有授权），让系统重新建立镜像输出，不要求用户重新确认授权或人工重连。静屏本身没有新帧不属于故障；只有存在应产生新画面的活动却持续收不到新帧、或采集显示已失效时才判定管线失效并重建。系统移除虚拟显示后对象可能仍存在但已无输出，取帧前必须识别并排除其中的陈旧纹理。重建后仍收不到新帧时，后续取帧返回明确错误，不能把旧帧当作当前画面继续返回。
- 配套 APK 只负责保活、显式唤醒与插电闲置屏保，不解除锁屏；锁屏解锁不考虑。
- `devices()` 为空时提示用户检查网络/同账号/互联开关，并打开「YCode 互联」确认所有权限已开启；首次安装优先走局域网安装服务（AI 自安装），也仍允许使用一次 ADB。

### 局域网安装服务

- 所有者：沙盒宿主进程内单例（每进程一份，按需启动、复用，进程退出时自动关闭），监听 `0.0.0.0` 自动选空闲端口，不写配置文件、不持久化状态。
- 所有路由统一挂在 `/phonekeeper/` 前缀下，其余路径一律 404，不占用根目录：
  - `GET /phonekeeper/`：手机浏览器安装页（静态 HTML：标题、下载 APK 按钮、安装后「完成配对」深链按钮）；
  - `GET /phonekeeper/download/phonekeeper.apk`：仅返回指定安装包文件（固定路径，不拼接请求路径，禁止目录遍历）；
  - 其他方法与路径 404。
- 配对密钥与 daemon `companion::pairing_key()` 同源（电脑身份文件 `%APPDATA%\mcl\identity.json` 原始字节的 SHA-256，64 位小写十六进制），只在服务端生成安装页深链 `ycode-phonekeeper://pair?key=<64位hex>`；沙盒接口只返回访问地址 `{ url }`，不返回密钥，不把密钥写入日志或 AI 上下文。
- 安装包定位顺序：环境变量 `ZCODE_PHONEKEEPER_APK` → 桌面内置 `bundled-tools/<platform>/phone-connect/phonekeeper.apk`（随包位于 `resources/tools/phone-connect/phonekeeper.apk`）→ 开发态回退 `apps/phonekeeper/dist/phonekeeper.apk`；都找不到时返回明确错误并提示先执行 `bash apps/phonekeeper/build.sh`。
- 局域网地址探测复用与桌面远控一致的规则（非回环 IPv4、排除 169.254 链路本地地址、优先出口网卡地址）。
- 沙盒 API：`Phone.installServer()`（静态方法，不需要控制权租约、不唤醒手机、`stop()` 后仍可调用）→ `{ url }`，`url` 形如 `http://<局域网IP>:<端口>/phonekeeper/`；宿主操作 `phone.installServer`，失败映射为明确错误（`PHONE_INSTALL_SERVER_FAILED` 等）。AI 用已有投屏与输入注入在手机浏览器打开该地址，完成下载、安装、配对与权限开启。

### daemon 自动拉起（ensure）

- 触发：任意 daemon 命令失败且错误码为 `PHONE_DAEMON_UNAVAILABLE`（端点缺失或连接失败）时，宿主先尝试自动拉起，成功后把原命令重试一次；`PHONE_DAEMON_PROTOCOL`（daemon 已应答但回复异常）不触发拉起，直接上抛。
- 前置条件：环境变量 `ZCODE_PHONE_CONNECT_BINARY`（桌面 main → host → agent 逐层下发，指向随包分发的 mcl）。缺失时不尝试拉起，保持原提示（请先在桌面端打开手机互联面板）。
- 事件顺序（进程内串行锁，并发调用共用一次尝试）：
  1. 锁内先探测（短超时 `status`）：可达即复用现有实例（含桌面面板或用户手工启动的），不 spawn；
  2. 端点不存在或确认连接被拒绝（确无监听者）才继续；若端点能连上但状态回复超时/异常，按“服务正在运行但暂未响应”报错，不删除端点、不 spawn 第二个 daemon，也不清现有租约；
  3. 不预先删除端点文件，直接 detached spawn `mcl mirror-serve`（stdio ignore，`unref`，不带宽高参数，由 daemon 使用默认 360×800 预览参数）：daemon 是用户级常驻服务，不随 JSVM 会话或 CLI 进程退出而停止；新 daemon 绑定端点时仅在确认原端点无人监听时替换陈旧文件；
  4. 轮询探测直到端点就绪（默认 10 秒超时、200ms 间隔）。
- 失败语义：spawn 失败（含二进制缺失之外的 ENOENT）或等待超时，抛出带原因的中文错误（仍提示可在桌面端面板手动连接），并进入 30 秒冷却期；冷却期内的后续命令直接报错，不再尝试 spawn，避免坏二进制被反复拉起形成崩溃循环。
- 所有权与边界：CLI 拉起的 daemon 不被任何 YCode 组件长期持有——CLI 不保存进程句柄、不在会话结束时停止它；桌面端按既有外部实例语义处理（面板复用、`stopDaemon` 拒绝、登录后的重启逻辑不适用）。桌面 `PhoneConnectService` 不感知本能力；JSVM 不读桌面状态、不向 UI 发布状态。
- 已知竞态与既有姿态一致：CLI 与桌面窗口同时 spawn 的窗口极窄（双方都是探测后 spawn）；daemon 绑定端点时会先确认是否已有存活实例，已存活则拒绝启动，避免两个 daemon 同时操作一台手机或覆盖存活实例的 control 端点。

### 用户夺权与 AI 行为规则

- 桌面/Web 的「正在操作手机」侧边 Tab 关闭即夺权：UI 触发 host 服务方法（见 [`phone-connect-mirror-plugin.md`](./phone-connect-mirror-plugin.md)「AI 操作手机侧边 Tab」），host 校验当前控制权归属确为 `sandbox-<sessionId>` 后，以该 client 名义发 `lease-release`（daemon 无 client 身份认证，租约即时清空），投屏流不断、手机互联面板不受影响。
- 夺权后 AI 的下一步手机操作立即被 daemon 拒绝（无租约 busy → `PHONE_NO_LEASE`）；宿主清空本地租约/句柄/心跳，并给出"控制权已被夺回，不要自动重新获取，先向用户说明并确认"的错误文案。规则：**AI 不得自动重新获取控制权**，必须先向用户报告并经确认（技能文档同步）。
- daemon 被重新拉起（自动拉起路径返回 `"spawned"`）时旧租约必然失效，宿主按同样口径清空本地状态并报 `PHONE_NO_LEASE`。

### Guest API

在 `JSVM` 活实例内提供：

- `devices(): Promise<Array<{ hash: string; name: string; status: "online" | "standby" | "offline"; lastConnectedMs?: number }>>`：查询 daemon 当前设备列表（实时发现与记住设备合并）；`hash` 是 daemon 下发的 16 位小写十六进制设备哈希（用于后续选设备，不暴露 `did`）。`online` 表示当前正常在线；`standby` 表示已记住但当前熄屏未广播，连接时会自动显式唤醒；`offline` 表示确认连不上，不应尝试连接；daemon 重启后仍会返回记住的设备，手机熄屏时不再误报设备消失。`lastConnectedMs` 是 daemon 记忆中该手机最近一次显式连接成功的时间（epoch 毫秒，与通知 `post_time`/`when` 同口径）；只被发现、从未连接成功过的设备与旧版 daemon 的回复缺省该键。模型据此可认出上一次连接过的手机：用户指「上次/之前连的那台」时取该值最大的设备，拿不准时把候选连同该时间报给用户确认。查询设备列表本身不会唤醒手机。
- `Phone` 构造器：`const phone = await new Phone(hash)`。构造器返回可等待对象（thenable）：
  - 设备哈希不存在（从未发现也未记住）→ 拒绝，错误提示设备未找到（`PHONE_DEVICE_NOT_FOUND`）；
  - 记住的设备确认连不上（`status` 为 offline 或 daemon 回复 `device offline`）→ 拒绝，错误提示手机已离线（`PHONE_DEVICE_OFFLINE`），不要自动重试唤醒；
  - 目标为 standby → daemon 在 `mirror-start` 时显式唤醒手机并建立投屏；唤醒被配套软件拒绝时拒绝并提示唤醒失败（`PHONE_WAKE_FAILED`），不自动反复重试；
  - 手机正被其他客户端持有未过期的控制权 → 拒绝，错误提示已被其他客户端控制、需先在桌面手机互联面板释放控制权。占用方为其他 AI 会话（`client` 形如 `sandbox-<sessionId>`）时，错误文案把占用方写成会话引用链接 `[<sessionId>](ycode://session/open?sessionId=<sessionId>)`（按 [`assistant-session-citation.md`](./assistant-session-citation.md) 契约），模型转述时原样保留该 Markdown 链接即可让用户点开对应会话；其他占用方（如 `desktop-host`）仍原样显示 client 标识。`mirror-start` 的 busy 与动作/通知清除的 busy 同一口径；
  - 成功获取控制权后才可调用实例方法。
- 静态方法（挂在 `Phone` 构造器上，不需要 `new Phone`，不需要控制权租约，也不唤醒手机；`stop()` 后仍可调用）：
  - `Phone.listNotifications(filters?)` → `{ notifications: Array<{ package, app_name, key, id, title, text, sub_text, big_text, post_time, when, clearable }>, total: number }`。`filters` 可省略或为对象，键只能是 `package`（包名精确匹配）、`appName`（应用显示名忽略大小写精确匹配）、`content`（忽略大小写匹配标题或正文），给出多键时同时满足；`total` 是筛选前手机通知总数。结果按到达时间从新到旧最多 100 条，每条文本字段截断到 500 字符。
  - `Phone.clearNotifications(options)` → `{ cleared: number, skipped: Array<{ key, package, reason }> }`。`options.scope` 必填：`"key"` 需同时给 `key`（来自列表）且不能给 `package`；`"app"` 需给 `package`（合法包名）且不能给 `key`；`"all"` 两者都不能给。指定 `key` 已不在当前通知中时报 `PHONE_NOTIF_NOT_FOUND`；不可清除的通知（如进行中/前台常驻）只记入 `skipped`（`reason: "ongoing"`），不计入 `cleared`。存在投屏会话时必须由当前控制权持有者发起（否则 `PHONE_BUSY` / `PHONE_NO_LEASE`）；没有投屏会话时不校验租约。
  - 错误映射：`notif_no_listener` → `PHONE_NOTIF_NO_LISTENER`（未开启「通知使用权」）、`notif_unsupported` → `PHONE_NOTIF_UNSUPPORTED`（配套软件版本过旧）、`offline` → `PHONE_DEVICE_OFFLINE`、`not_found` → `PHONE_NOTIF_NOT_FOUND`、`busy` → `PHONE_BUSY` / `PHONE_NO_LEASE`、`notif_denied`/`notif_failed` → `PHONE_COMMAND_FAILED`；非法参数在 guest 与宿主两侧均以 `PHONE_INVALID_ARGUMENT` 拒绝且不发 daemon 请求。
  - `Phone.installServer()` → `{ url }`：按需启动或复用局域网安装服务，返回手机浏览器可访问的安装页地址；不要求租约、不唤醒手机、`stop()` 后仍可调用；安装包缺失或服务启动失败时拒绝并给出明确原因（`PHONE_INSTALL_SERVER_FAILED`）。
- 实例方法（全部返回 Promise）：
  - `movePointer(x, y)` → `{ image, position }`。`position` 是不透明字符串句柄（32 位小写 hex），不暴露坐标；`image` 是带指针叠层的当前画面。
  - `clickPointer(position)` → `{ image, fresh }`。
  - `longPressPointer(position, ms?)` → `{ image, fresh }`；`ms` 缺省由 daemon 决定，显式传入时必须为 `0..=2000` 的整数（0 等同缺省）。
  - `swipe(fromPosition, toPosition, ms?)` → `{ image, fresh }`；两个句柄必须来自同一手机且有效；`ms` 约束同上。
  - `typeText(text)` → `{ image, fresh }`；`text` 必须是非空字符串。
  - `pressKey(key)` → `{ image, fresh }`；白名单：`enter`、`backspace`、`delete`、`dpad-up`、`dpad-down`、`dpad-left`、`dpad-right`、`dpad-center`；越界键名抛错。
  - `nav(which)` → `{ image, fresh }`；白名单：`home`、`back`、`recents`（`recents` 映射 daemon 的 `menu` 导航）。
  - `startApp(pkg)` → `{ image, fresh }`；包名必须是非空字符串。
  - `recentApps()` → `Array<{ name: string; package: string }>`。
  - `screenshot()` → `{ image, fresh }`；无屏障直接经原始画面通道取当前帧。
  - `getSettings()` → `{ "aiTakeover.dimScreen": boolean, "aiTakeover.screenBrightnessPercent": number, "aiTakeover.silenceAllSounds": boolean, "aiTakeover.soundVolumePercent": number, "screensaver.enabled": boolean, "screensaver.brightnessPercent": number, "screensaver.showHint": boolean }`；读取手机配套软件设置文件的完整配置，不缓存。
  - `updateSettings(patch)` → 完整设置对象；`patch` 必须是非 null、非数组的普通对象，只提交给出的键，手机校验键/类型/范围（只允许四个 `aiTakeover.*` 键与三个 `screensaver.*` 键，开关为布尔，百分比为 0～100 整数），失败按 `PHONE_INVALID_ARGUMENT` 返回手机给出的中文原因且不修改设置；设置含义与 AI 接管自动降亮度/静音、屏保行为见 [`phone-connect-ai-takeover.md`](./phone-connect-ai-takeover.md)。
  - `stop()` → `Promise<void>`；幂等，只释放控制权，不断开手机投屏流。
- `image` 是 `TinyImage` 实例（PNG 字节构造，见 [`sandbox-tiny-image.md`](./sandbox-tiny-image.md)）：只读 `width` / `height` / `mimeType` / `byteLength` / `bytes`，可直接作为 `emitImage(image)` 入参，也可调用 `await image.ocr()` / `crop` / `resize`；`width` / `height` 与所有处理坐标均为手机原生显示分辨率（原始画面通道），不是预览编码流分辨率。
- `fresh` 语义：`true` 表示该帧确实达到请求屏障，或对无屏障请求表示采集管线经自检确认处于实时状态（当前画面就是手机最新画面，不要求静屏期间有新帧）；`false` 表示带屏障等待手机新帧超时，返回的是未达到屏障的最新原始帧。采集管线冻结且重建后仍无新帧时不得返回 `fresh: true` 的旧帧：带屏障请求按超时返回 `fresh: false`，无屏障请求返回明确错误（画面采集未恢复），由模型/宿主重试或向用户报告。原始画面不再走视频编解码降级路径，不出现 `"degraded"`。
- 不允许直接以坐标点击：只有先 `movePointer` 得到句柄后，才能以句柄触发点击/长按/滑动。

### 指针句柄（宿主侧）

- 每次成功的 `movePointer(x, y)` 生成随机 16 字节（32 位小写 hex）句柄，绑定 `{ deviceHash, resolution, x, y, expiresAt }`；TTL 60 秒，过期即失效。
- 句柄只在本 `JSVM` 会话内有效；不同手机、不同会话不共享。
- 解析句柄前与动作执行时现查 daemon `status` 的原始显示分辨率 `display.width/height`：
  - 原始显示分辨率变化（与句柄绑定的分辨率不同）时清空本会话全部句柄，旧句柄操作报错提示重新 `movePointer`；仅修改预览编码流分辨率不清空句柄、不改变坐标；
  - 句柄不存在、已过期或绑定设备不匹配同样报错提示重新 `movePointer`。
- `swipe` 要求起点与终点句柄都有效且同设备、同分辨率；执行时 `pointer-move` 把指针移动到终点，再采集结果帧。
- 释放控制权（`stop`、实例销毁、同一会话重新 `new Phone`）时清空全部句柄。

### 动作编排与真新帧

- 需要真新帧的动作统一走「注入输入 → 用 `input` 回复的 `fresh_barrier_90k` → `capture { barrier_90k, pointer: true }`（默认 `timeout_ms=2000`）」，并把 `capture` 的 `fresh` 原样交回。屏障由 daemon 在完成输入注入后向手机原始服务取手机时钟并加稳定余量生成，手机原始服务等待画面帧时间戳达到屏障，因此长按/滑动的屏障覆盖整个手势结束后的新画面；原始画面通道与视频编码流完全独立，调串流参数/清空编码缓冲/隐藏预览都不影响该编排：
  - `clickPointer`：`input { kind: "tap", x, y }`；
  - `longPressPointer`：`input { kind: "long-press", x, y, ms? }`；
  - `swipe`：`input { kind: "swipe", x1, y1, x2, y2, ms? }`，随后 `pointer-move` 到终点；
  - `typeText`：`input { kind: "text", text }`；
  - `pressKey`：`input { kind: "key", code }`（映射见下表）；
  - `nav`：`input { kind: "nav", which }`。
- `startApp(pkg)`：`start-app { package }` 由 daemon 通过配套 APK 在手机当前投屏主画面启动指定应用并等待其回复；失败时以明确错误上抛（配套 APK 未配对/未运行、包名非法、未安装或无启动入口），成功后执行不带屏障的 `capture`（原始画面通道立即取当前帧，`fresh: true`，不等视频关键帧）；返回画面应为目标应用界面。
- `screenshot()`：不带屏障直接 `capture`（并不叠指针句柄之外的新状态；`pointer: true` 使画面保留当前指针位置）。
- `movePointer(x, y)`：先取得原始显示分辨率并校验 `0 <= x < width && 0 <= y < height`，发送 `pointer-move` 后再 `capture { pointer: true }` 得到带叠层画面与句柄；返回值不含 `fresh`。
- 按键映射：`enter=66`、`backspace=67`、`delete=112`、`dpad-up=19`、`dpad-down=20`、`dpad-left=21`、`dpad-right=22`、`dpad-center=23`。

### 控制权租约与生命周期

- `SandboxPhoneHost` 每个 `JSVM` 会话一份（随实例创建/销毁），`client = sandbox-<sessionId>`：
  - `open(hash)`：先用 `devices` 校验哈希存在并解析 `did`/`name`；再发 `mirror-start { peer: "did:<did>" }` 获取租约（同一会话已有租约时先释放旧租约并清空句柄/心跳）。daemon 回复 `busy` 时向上抛控制权被占用的明确错误。`open` 的每个 `await` 之后都检查宿主/尝试是否已失效：若期间发生 `dispose()` 或新的 `open`，立即发一次 `lease-release` 清理可能已获取的租约，不得再写入本地租约或启动心跳；`dispose()` 场景报错「手机控制宿主已销毁…」，被新 `open` 取代时报错「手机控制连接已被新的 Phone 实例取代…」（均为 `PHONE_HOST_DISPOSED`）。旧尝试的清理完成后才执行新尝试的 `mirror-start`。
  - 心跳：持有控制权期间每 10 秒发送 `status`（带 `client`，顺带刷新 daemon 的 `last_seen`）；定时器 `unref`，不阻止进程退出。心跳失败不打断会话（下次动作仍由 daemon 裁定）。若 `status` 回复携带 `control` 且当前 owner 已不是本 client（会话 Stopped、租约过期或被释放），心跳停止并清空本地租约与句柄。
  - `action(token, method, args)`：校验 `token` 匹配当前租约；不匹配或已释放时报错「控制权已释放」。动作全部带 `client` 发送。
  - `stop(token)`：匹配当前租约（或已释放）时发送 `lease-release`（带 `client`），清心跳与句柄；幂等，不断开投屏流。
  - `dispose()`：同步清理定时器/句柄/租约状态，并在存在活动租约时异步发出一次 `lease-release`（不等待网络回复）。
- 释放时机：`stop()`、实例 `dispose()`（实例销毁、reset、堆硬顶、坏 VM、会话关闭 `disposeSandboxSession`）。宿主不替 daemon 判断租约过期；租约 TTL 与 busy 判定仍以 daemon 为准。daemon 会话结束（`Stopped`）时由 daemon 清除租约，宿主心跳观察到后同步收口。
- 分辨率查询：通过 `status` 读取原始显示分辨率 `display.width` / `display.height`；为 0（原始服务探测尚未完成）时每 100ms 重试，默认 5 秒超时，超时抛「等待手机投屏就绪超时」。`open` 成功后不阻塞等待分辨率，首次需要分辨率的动作再解析。
- 重开会话：同一设备存活会话再次 `mirror-start` 幂等复用，不清空当前串流参数、编码流或原始通道；`open` 前先释放旧租约也只改变控制权归属，不重置预览参数。

### 宿主编排接口与 Worker 操作

- 主线程新文件 `sandbox/phone-daemon-client.ts`：独立发现 daemon control 端点并发送一行 JSON 命令（与桌面服务同一端点规则：Windows `%APPDATA%\mcl\mirror-serve\control.json` 的 loopback TCP + token；Unix `~/.config/mcl/mirror-serve/control.sock`）。端点缺失、连接失败或回复不可解析时给出明确错误并提示先在桌面端启动手机互联。同一文件提供 `ensurePhoneDaemonRunning`（「daemon 自动拉起」的默认实现：探测存活/确认无监听 → detached spawn（不预删端点）→ 轮询等待，模块级串行锁与 30 秒失败冷却）。
- 主线程新文件 `sandbox/phone-host-context.ts`：`SandboxPhoneHost` 接口与默认实现（租约、心跳、句柄、动作编排、daemon 自动拉起与单次重试、`dispose`）；`resolvePhoneHost` 可由装配注入。`CreateSandboxPhoneHostOptions.ensureDaemon` 允许测试注入拉起替身。
- Worker 协议操作（粗粒度）：`phone.devices`、`phone.open`、`phone.action`、`phone.stop`、`phone.listNotifications`、`phone.clearNotifications`、`phone.installServer`。主线程 dispatcher 按 `phone.*` 路由到 phone lookup，错误归一保留 `code`（`PHONE_*`）。`phone.action` 方法包含 `getSettings` 与 `updateSettings`：宿主校验租约令牌与 `patch` 形状后向 daemon 发 `get-settings` / `update-settings`，不缓存设置；`settings_invalid` 映射为 `PHONE_INVALID_ARGUMENT`，旧版配套软件或不可达映射为 `PHONE_COMMAND_FAILED`。`SandboxPhoneHost` 另有 `listNotifications(options)` 与 `clearNotifications(options)`，不要求租约令牌，`stop()` 后仍可调用，`dispose()` 后报 `PHONE_HOST_DISPOSED`；向 daemon 发 `list-notifications` / `clear-notifications`（带固定 `client`）。
- guest 安装器 `sandbox/install-sandbox-phone.ts` 安装 `devices` 与 `Phone`；参数形态与键名白名单在 guest 与宿主双侧校验。
- 实例装配：`SandboxInstanceWorkerOptions.phoneHost` 注入；实例 `dispose()` 调用 `phoneHost.dispose()`。实例表按会话创建默认 `SandboxPhoneHost`（或由 `resolvePhoneHost` 注入），创建失败时释放已建宿主。
- 桌面端的手机互联面板与 `PhoneConnectService` 不受本能力影响；JSVM 不调用桌面 `PhoneConnectService` 的 `ensureDaemon`（自行拉起见「daemon 自动拉起」），也不向 UI 发布状态。

## 状态所有者与事件顺序

```mermaid
sequenceDiagram
  participant G as guest JS (Phone)
  participant W as 常驻 Worker
  participant I as 主线程 SandboxInstance
  participant H as SandboxPhoneHost
  participant D as mcl mirror-serve daemon

  G->>W: host.call("phone.open", [hash])
  W->>I: host-call { op: "phone.open", args }
  I->>H: open(hash)
  H->>D: devices
  D-->>H: [{did, hash, name, ...}]
  H->>D: mirror-start { peer:"did:…", client:"sandbox-<sid>" }
  D-->>H: { ok:true }（或 busy + owner）
  H->>H: 生成租约 token、启动 10s 心跳、记住设备/分辨率未知
  H-->>G: { token, hash, name }
  G->>W: movePointer(x, y)
  W->>I: phone.action [token, "movePointer", [x, y]]
  I->>H: action(...)
  H->>D: status（取原始 display 分辨率，必要时重试）
  H->>D: pointer-move { x, y, client }
  H->>D: capture { pointer:true, client }（原始通道）
  H->>H: 生成 32-hex position 句柄（TTL 60s，绑定分辨率）
  H-->>G: { image, position }
  G->>W: clickPointer(position)
  W->>I: phone.action [token, "clickPointer", [position]]
  I->>H: action(...)
  H->>D: status（分辨率变化则清空句柄并报错）
  H->>D: input { kind:"tap", x, y, client }
  D->>D: 原始服务 TIME 取手机时钟（不依赖编码流）
  D-->>H: { fresh_barrier_90k }
  H->>D: capture { barrier_90k, pointer:true, client }（原始通道）
  D-->>H: { png_b64, width, height, fresh }
  H-->>G: { image, fresh }
  G->>W: emitImage(image)
```

| 状态 | 所有者 |
| --- | --- |
| 当前控制权租约、指针位置、原始画面通道/显示尺寸/真新帧屏障、PNG 生成 | daemon（唯一裁定者，视频串流参数不参与原始画面） |
| `client` 字符串、租约 token、心跳定时器、指针句柄表（TTL/分辨率绑定）、动作编排 | 主线程 `SandboxPhoneHost`（每会话一份） |
| daemon 拉起的串行锁、失败冷却时间戳 | `phone-daemon-client` 模块级（每 CLI 进程一份） |
| VM 内 `Phone` 对象、`devices` 函数、图像 base64→字节解码与入参校验 | 常驻 Worker 的 guest 运行时 |
| 手机设置 JSON（七键配置）、AI 接管原始亮度/音量快照与恢复状态 | 手机配套软件「YCode 互联」（唯一所有者；daemon 与沙盒不缓存） |
| 当前通知快照与清除结果 | 手机配套软件通知监听（持有；每次请求实时读取系统通知，daemon 与沙盒不缓存） |
| 图片交付到模型 | 现有 `emitImage` 通道（按 eval 归属收集） |

## 验收场景

1. **设备列表**：`devices()` 返回 `[{hash, name, status}]`，不含 `did`；daemon 重启且手机熄屏不广播 mDNS 时仍返回记住的手机，`status` 为 `standby` 而不是消失；确认连不上时返回 `offline`；查询不触发唤醒；daemon 未运行且无法自动拉起时抛错并提示先在桌面端启动手机互联。daemon 记忆里连接成功过的设备条目带 `lastConnectedMs`（daemon `last_connected_ms` 的透传，重启后保留）；只被发现、从未连接成功过的设备与旧版 daemon 的条目不带该键。
2. **构造与拒绝**：`await new Phone(unknownHash)` 拒绝并提示设备未找到（`PHONE_DEVICE_NOT_FOUND`）；`offline` 设备拒绝并提示手机已离线（`PHONE_DEVICE_OFFLINE`）；`standby` 设备经 daemon 显式唤醒成功后获取控制权，唤醒被拒报 `PHONE_WAKE_FAILED`；目标手机被其他客户端占用时 `await new Phone(hash)` 拒绝并提示被其他客户端控制/桌面面板持有控制权；占用方为其他 AI 会话时提示含该会话的 ycode 会话引用链接（可在正文中点开跳转），占用方为 `desktop-host` 等客户端时保留原标识文本；成功后停止。
3. **指针两步**：`const { image, position } = await phone.movePointer(x, y)` 得到的 `position` 是 32 位 hex；`await phone.clickPointer(position)` 的 daemon 命令顺序为 `status → input(tap) → capture(barrier_90k, pointer:true)`，`capture` 带 `input` 回复的屏障。
3a. **参数上界**：`longPressPointer`/`swipe` 的 `ms > 2000` 在 guest 与宿主两侧都被拒（`PHONE_INVALID_ARGUMENT`），不会发到 daemon；daemon 解码层同样拒绝。
3b. **open/dispose 竞态**：`open(hash)` 等待 `mirror-start` 期间 `dispose()`：`open` 结束前必须释放可能获得的租约，之后不再有心跳续租，本地不保留可用租约。
3c. **会话结束收口**：daemon 因手机断开/锁屏发 `Stopped` 后租约被清除；宿主心跳收到 `status.control` 不再属于本 client 时清空本地租约与句柄，后续动作报「控制权已释放」。
3d. **原始截图/捕获**：真机 `screenshot`/`capture` 经独立原始通道返回原生显示分辨率 PNG，颜色/方向正确，`emitImage` 后模型可看到画面；修改串流分辨率/编码/码率/帧率（含 1fps）、清空编码缓冲或隐藏预览期间仍成功，不报视频缓冲/关键帧错误；改串流分辨率不改变 AI 坐标与旧句柄，只有原始显示分辨率变化才报 `PHONE_RESOLUTION_CHANGED`。
4. **句柄校验**：未知/伪造句柄、过期（超过 60s）、其他手机的句柄、分辨率变化后的旧句柄均被拒绝且不发出 `input`；分辨率变化时清空全部句柄。
5. **滑动**：`swipe(from, to)` 校验两个句柄同设备同分辨率，发送 `input(swipe)`、`pointer-move(to)` 后以屏障采集。
6. **其余动作**：`typeText`/`pressKey`/`nav` 走 `input` + 屏障 `capture`；`pressKey` 越界键名被拒；`startApp` 先 `start-app` 再无屏障 `capture`；`recentApps` 返回 `[{name, package}]`；`screenshot` 直接 `capture`。
7. **租约与心跳**：`open` 使用 `client = sandbox-<sessionId>`；持有期间每 10 秒发 `status`（带 client）；`recent-apps`/`request-idr` 与其余受限命令一样由 daemon 校验 owner；`stop()` 与实例销毁发送 `lease-release` 并清空句柄/心跳，之后旧 token 的动作被拒。
8. **图片交付**：动作返回的 `image` 是 `TinyImage`（属性只读且冻结，`bytes` 为副本），只有显式传给 `emitImage(image)` 时才交付，且按当前 PNG 字节不重编码；不主动发图时动作图片与 OCR 循环结果都不进入模型图片交付；可再对其 `ocr()` / `crop()` / `resize()`，原实例不变。
9. **装配**：未注入 phone host 时调用抛明确错误；实例销毁/reset/会话关闭自动释放租约。
10. **自动拉起**：命令遇到 `PHONE_DAEMON_UNAVAILABLE` 且环境变量存在时，宿主先拉起再重试原命令一次，`devices()` 最终返回设备列表；并发命令共用同一次拉起（串行锁），锁内探测可达时不重复 spawn。`PHONE_DAEMON_PROTOCOL` 不触发拉起；默认拉起命令为 `mcl mirror-serve`（不传宽高，默认 360×800）。
11. **无二进制回退**：`ZCODE_PHONE_CONNECT_BINARY` 缺失时不尝试 spawn，错误与旧版一致（提示在桌面端打开手机互联面板）。
12. **拉起失败冷却**：spawn 失败或端点等待超时时抛出带原因的错误并进入 30 秒冷却；冷却期内的后续命令直接报错且不再 spawn（测试注入 `now` 验证时间推进后恢复尝试）。端点能连上但状态超时/格式异常时只报“服务暂未响应”，不 spawn、不预删端点、不清本地租约，后续命令仍可重试。
12a. **控制面不阻塞**：`capture` 等待原始画面/传输/编码期间，daemon 的 `status` 与 `devices` 仍能快速回复；AI 心跳与状态探测不会把忙碌误判为服务消失。
13. **用户夺权**：host 以 `sandbox-<sessionId>` 名义发 `lease-release` 后，AI 的下一个手机操作立即失败（`PHONE_NO_LEASE`，文案含"不要自动重新获取"），本地租约/句柄/心跳清空，投屏流与会话不中断；技能文档要求模型先报告并经确认再继续。
13a. **设置读写**：`phone.getSettings()` 返回手机完整七项配置；`phone.updateSettings(patch)` 只提交给出的键并返回完整配置；guest/宿主拒绝非对象、数组等非法 `patch`（`PHONE_INVALID_ARGUMENT`）；手机返回 `settings_invalid` 时映射为 `PHONE_INVALID_ARGUMENT` 并保留中文原因；旧版配套软件或不可达映射为 `PHONE_COMMAND_FAILED`；`stop()`、实例销毁、被夺权后调用失败且不发出 daemon 请求；宿主与沙盒不缓存设置（连续调用会再次向 daemon 请求）。AI 接管通知、设置文件校验与恢复时序见 [`phone-connect-ai-takeover.md`](./phone-connect-ai-takeover.md)。
13b. **通知读写**：未打开手机、没有租约时 `Phone.listNotifications()` 与筛选参数（`package`/`appName`/`content` 组合）返回 `{notifications, total}` 且 `total` 为筛选前条数；`appName` 转发为 daemon 的 `app_name`；`Phone.clearNotifications` 三种 `scope` 分别发出 `CLEAR`/`CLEARAPP`/`CLEARALL` 对应命令并返回 `{cleared, skipped}`；guest 与宿主拒绝未知键、非对象、空值、非法包名、key/package 错配与超长 key（`PHONE_INVALID_ARGUMENT`）且不发请求；`notif_no_listener`/`notif_unsupported`/`offline`/`not_found`/`busy` 按映射返回错误码；无会话列表与清除在 `stop()` 后仍可用，有会话清除被他人租约占时返回 `PHONE_BUSY`/`PHONE_NO_LEASE`；不唤醒手机。
13c. **局域网安装服务**：`Phone.installServer()` 返回 `{ url }` 且形如 `http://<IP>:<端口>/phonekeeper/`；`GET /phonekeeper/` 返回含下载按钮与配对深链的 HTML，深链 key 等于身份文件 SHA-256 且 64 位小写 hex；`GET /phonekeeper/download/phonekeeper.apk` 返回安装包字节；其余路径（含 `/`、`/phonekeeper`、`/phonekeeper/download/../x`）均 404；并发调用复用同一服务与地址；安装包缺失时返回明确错误。
14. **静态检查**：`pnpm typecheck`、`pnpm lint`、相关测试与 `pnpm architecture:check --changed` 通过。

## 真机验收清单（待真机安排）

以下项目依赖真实 HyperOS 手机与真机投屏链路，安排真机后逐项验收：

1. **原始通道与串流解耦**：连续执行 `movePointer` 与 `clickPointer`，确认 `input` 回复带数值 `fresh_barrier_90k`、`capture` 返回 `fresh: true`；修改预览分辨率为 360×800 和帧率 1，再切换编码/码率/分辨率并隐藏预览重连，期间 AI 截图/点击继续成功且画面正确，不出现视频未缓冲/等关键帧错误；局域网传输走无损压缩，截图在数秒内返回且原始像素与手机屏幕一致。
2. **默认预览与 1 帧**：连接真机后预览默认实际输出 360×800、自动编码/码率、60fps；调到 1fps 后状态实际帧率为 1、画面可更新；恢复到默认后仍由配套软件采集编码。
3. **动作后画面**：连续点击/滑动后 `capture` 等屏障新帧；静屏无新帧时超时返回最新原始帧并标 `fresh: false`，不得标成 `true`。模拟或真机触发系统移除虚拟显示镜像输出（如小米互联会话结束）后，下一次截图或动作能自动重建采集显示并返回真实当前画面，不需要用户重新授权；恢复失败的无屏障截图返回明确错误，不返回陈旧旧帧冒充 `fresh: true`。
4. **租约与重开保留参数**：桌面面板与 JSVM 同时操作同一台手机，后到方收到 `busy`；AI 重新接管同一设备保留当前串流参数；停止/实例销毁后另一方立即可获取；超过 30 秒无活动按 TTL 过期。
5. **指针与分辨率切换**：真机横竖屏或原始显示分辨率切换后旧 `position` 句柄报 `PHONE_RESOLUTION_CHANGED`，重新 `movePointer` 可恢复；仅改预览编码分辨率不清空句柄；确认 `image` 是 `TinyImage`，直接传入 `emitImage` 后模型能看到带指针叠层的画面，且 `await image.ocr()` 返回原图坐标的识别结果。
