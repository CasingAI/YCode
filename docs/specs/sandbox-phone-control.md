# Spec: JSVM 手机控制（Phone / devices）

## 目标

`JSVM` 活实例可以列出局域网发现的小米/HyperOS 手机，并在租约约束下看画面、点按、滑动、输入文本、按键与启动应用。手机控制复用 `mcl mirror-serve` daemon（见 [`phone-connect-mirror-plugin.md`](./phone-connect-mirror-plugin.md) 的「AI 控制协议」），JSVM 不直连手机。daemon 通常由桌面端手机互联面板拉起；服务未运行时，JSVM 宿主可用随包分发的 mcl 二进制自行拉起（见「daemon 自动拉起」），拉起的实例对桌面端而言与用户手工启动的外部实例同语义。

- 手机侧控制权（owner 租约、真新帧屏障、`capture` PNG、指针叠层）由 daemon 唯一裁定。
- 每个 `JSVM` 会话对应一个固定 `client`（`sandbox-<sessionId>`）；主线程宿主维护租约心跳与不透明指针句柄。
- guest 只拿到设备哈希、不透明指针句柄与图片对象；图片对象可直接交给 `emitImage(image)`。

## 产品规则

### 手机端前提（配套 APK）

- 目标手机为小米 HyperOS，需登录与桌面相同的小米账号、开启互联/跨屏协作、与电脑同网。
- 允许在手机上安装配套 APK「YCode 唤醒」（源码 `apps/phonekeeper/`）：首次安装后打开 App 自动检测并引导开启权限；权限齐全后插电息屏自动进入屏保（保持可发现，轻触一下退出屏保、不弹锁屏）、投屏/协同期间系统自动息屏时只点亮屏幕而不重新弹出屏保覆盖界面、投屏结束后恢复插电屏保、未插电息屏自动点亮、重启后保活，后续不再需要 ADB 唤醒手机。配套 APK 同时提供受认证的拉起应用命令（TCP 45879，密钥由桌面身份证书包派生并在首次安装时经 ADB 配对），用于在手机主画面启动任意已安装应用；未配对、未安装或无启动入口时拒绝。
- 配套 APK 只负责保活、点亮屏幕与充电屏保，不解除锁屏；锁屏解锁不考虑。
- `devices()` 为空时提示用户检查网络/同账号/互联开关，并打开「YCode 唤醒」确认所有权限已开启；首次安装仍允许使用一次 ADB。

### daemon 自动拉起（ensure）

- 触发：任意 daemon 命令失败且错误码为 `PHONE_DAEMON_UNAVAILABLE`（端点缺失或连接失败）时，宿主先尝试自动拉起，成功后把原命令重试一次；`PHONE_DAEMON_PROTOCOL`（daemon 已应答但回复异常）不触发拉起，直接上抛。
- 前置条件：环境变量 `ZCODE_PHONE_CONNECT_BINARY`（桌面 main → host → agent 逐层下发，指向随包分发的 mcl）。缺失时不尝试拉起，保持原提示（请先在桌面端打开手机互联面板）。
- 事件顺序（进程内串行锁，并发调用共用一次尝试）：
  1. 锁内先 ping（短超时 `status`）：可达即复用现有实例（含桌面面板或用户手工启动的），不 spawn；
  2. 不可达则清理陈旧端点文件（`control.json`/`control.sock`、`stream.json`）；
  3. detached spawn `mcl mirror-serve --width 1080 --height 2400`（stdio ignore，`unref`）：daemon 是用户级常驻服务，不随 JSVM 会话或 CLI 进程退出而停止；
  4. 轮询 ping 直到端点就绪（默认 10 秒超时、200ms 间隔）。
- 失败语义：spawn 失败（含二进制缺失之外的 ENOENT）或等待超时，抛出带原因的中文错误（仍提示可在桌面端面板手动连接），并进入 30 秒冷却期；冷却期内的后续命令直接报错，不再尝试 spawn，避免坏二进制被反复拉起形成崩溃循环。
- 所有权与边界：CLI 拉起的 daemon 不被任何 YCode 组件长期持有——CLI 不保存进程句柄、不在会话结束时停止它；桌面端按既有外部实例语义处理（面板复用、`stopDaemon` 拒绝、登录后的重启逻辑不适用）。桌面 `PhoneConnectService` 不感知本能力；JSVM 不读桌面状态、不向 UI 发布状态。
- 已知竞态与既有姿态一致：CLI 与桌面窗口同时 spawn 的窗口极窄（双方都是锁内先 ping 再 spawn），后果是 control 端点文件被后写者覆盖（先写者空闲残留至机器重启），不影响租约与会话裁定（daemon 唯一裁定，client 各自带 id）。

### 用户夺权与 AI 行为规则

- 桌面/Web 的「正在操作手机」侧边 Tab 关闭即夺权：UI 触发 host 服务方法（见 [`phone-connect-mirror-plugin.md`](./phone-connect-mirror-plugin.md)「AI 操作手机侧边 Tab」），host 校验当前控制权归属确为 `sandbox-<sessionId>` 后，以该 client 名义发 `lease-release`（daemon 无 client 身份认证，租约即时清空），投屏流不断、手机互联面板不受影响。
- 夺权后 AI 的下一步手机操作立即被 daemon 拒绝（无租约 busy → `PHONE_NO_LEASE`）；宿主清空本地租约/句柄/心跳，并给出"控制权已被夺回，不要自动重新获取，先向用户说明并确认"的错误文案。规则：**AI 不得自动重新获取控制权**，必须先向用户报告并经确认（技能文档同步）。
- daemon 被重新拉起（自动拉起路径返回 `"spawned"`）时旧租约必然失效，宿主按同样口径清空本地状态并报 `PHONE_NO_LEASE`。

### Guest API

在 `JSVM` 活实例内提供：

- `devices(): Promise<Array<{ hash: string; name: string }>>`：查询 daemon 当前发现的设备；`hash` 是 daemon 下发的 16 位小写十六进制设备哈希（用于后续选设备，不暴露 `did`）。
- `Phone` 构造器：`const phone = await new Phone(hash)`。构造器返回可等待对象（thenable）：
  - 设备哈希不存在或不在发现列表 → 拒绝，错误提示设备未找到；
  - 手机正被其他客户端持有未过期的控制权 → 拒绝，错误提示已被其他客户端控制、需先在桌面手机互联面板释放控制权；
  - 成功获取控制权后才可调用实例方法。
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
  - `screenshot()` → `{ image, fresh }`；无屏障直接取当前帧。
  - `stop()` → `Promise<void>`；幂等，只释放控制权，不断开手机投屏流。
- `image` 形状：`{ bytes: Uint8Array, mimeType: "image/png", width: number, height: number }`，足以直接作为 `emitImage(image)` 入参。
- `fresh` 语义：`true`（等待到屏障后的真新帧）、`false`（等待超时回退到最新帧）、`"degraded"`（无 PTS 屏障，经 daemon 请求新 IDR 后取帧）。
- 不允许直接以坐标点击：只有先 `movePointer` 得到句柄后，才能以句柄触发点击/长按/滑动。

### 指针句柄（宿主侧）

- 每次成功的 `movePointer(x, y)` 生成随机 16 字节（32 位小写 hex）句柄，绑定 `{ deviceHash, resolution, x, y, expiresAt }`；TTL 60 秒，过期即失效。
- 句柄只在本 `JSVM` 会话内有效；不同手机、不同会话不共享。
- 解析句柄前与动作执行时现查 daemon `status` 的分辨率：
  - 分辨率变化（与句柄绑定的分辨率不同）时清空本会话全部句柄，旧句柄操作报错提示重新 `movePointer`；
  - 句柄不存在、已过期或绑定设备不匹配同样报错提示重新 `movePointer`。
- `swipe` 要求起点与终点句柄都有效且同设备、同分辨率；执行时 `pointer-move` 把指针移动到终点，再采集结果帧。
- 释放控制权（`stop`、实例销毁、同一会话重新 `new Phone`）时清空全部句柄。

### 动作编排与真新帧

- 需要真新帧的动作统一走「注入输入 → 用 `input` 回复的 `fresh_barrier_90k` → `capture { barrier_90k, pointer: true }`（默认 `timeout_ms=2000`）」，并把 `capture` 的 `fresh` 原样交回。屏障在 daemon 完成输入注入**之后**按发送时刻计算，因此长按/滑动的屏障覆盖整个手势结束后的新画面：
  - `clickPointer`：`input { kind: "tap", x, y }`；
  - `longPressPointer`：`input { kind: "long-press", x, y, ms? }`；
  - `swipe`：`input { kind: "swipe", x1, y1, x2, y2, ms? }`，随后 `pointer-move` 到终点；
  - `typeText`：`input { kind: "text", text }`；
  - `pressKey`：`input { kind: "key", code }`（映射见下表）；
  - `nav`：`input { kind: "nav", which }`。
- `startApp(pkg)`：`start-app { package }` 由 daemon 通过配套 APK 在手机当前投屏主画面启动指定应用并等待其回复；失败时以明确错误上抛（配套 APK 未配对/未运行、包名非法、未安装或无启动入口），成功后执行不带屏障的 `capture`（daemon 走 `request-idr` 降级路径等待新 IDR，返回 `fresh: "degraded"` 或超时 `false`）；返回画面应为目标应用界面。
- `screenshot()`：不带屏障直接 `capture`（并不叠指针句柄之外的新状态；`pointer: true` 使画面保留当前指针位置）。
- `movePointer(x, y)`：先取得当前分辨率并校验 `0 <= x < width && 0 <= y < height`，发送 `pointer-move` 后再 `capture { pointer: true }` 得到带叠层画面与句柄；返回值不含 `fresh`。
- 按键映射：`enter=66`、`backspace=67`、`delete=112`、`dpad-up=19`、`dpad-down=20`、`dpad-left=21`、`dpad-right=22`、`dpad-center=23`。

### 控制权租约与生命周期

- `SandboxPhoneHost` 每个 `JSVM` 会话一份（随实例创建/销毁），`client = sandbox-<sessionId>`：
  - `open(hash)`：先用 `devices` 校验哈希存在并解析 `did`/`name`；再发 `mirror-start { peer: "did:<did>" }` 获取租约（同一会话已有租约时先释放旧租约并清空句柄/心跳）。daemon 回复 `busy` 时向上抛控制权被占用的明确错误。`open` 的每个 `await` 之后都检查宿主/尝试是否已失效：若期间发生 `dispose()` 或新的 `open`，立即发一次 `lease-release` 清理可能已获取的租约，不得再写入本地租约或启动心跳；`dispose()` 场景报错「手机控制宿主已销毁…」，被新 `open` 取代时报错「手机控制连接已被新的 Phone 实例取代…」（均为 `PHONE_HOST_DISPOSED`）。旧尝试的清理完成后才执行新尝试的 `mirror-start`。
  - 心跳：持有控制权期间每 10 秒发送 `status`（带 `client`，顺带刷新 daemon 的 `last_seen`）；定时器 `unref`，不阻止进程退出。心跳失败不打断会话（下次动作仍由 daemon 裁定）。若 `status` 回复携带 `control` 且当前 owner 已不是本 client（会话 Stopped、租约过期或被释放），心跳停止并清空本地租约与句柄。
  - `action(token, method, args)`：校验 `token` 匹配当前租约；不匹配或已释放时报错「控制权已释放」。动作全部带 `client` 发送。
  - `stop(token)`：匹配当前租约（或已释放）时发送 `lease-release`（带 `client`），清心跳与句柄；幂等，不断开投屏流。
  - `dispose()`：同步清理定时器/句柄/租约状态，并在存在活动租约时异步发出一次 `lease-release`（不等待网络回复）。
- 释放时机：`stop()`、实例 `dispose()`（实例销毁、reset、堆硬顶、坏 VM、会话关闭 `disposeSandboxSession`）。宿主不替 daemon 判断租约过期；租约 TTL 与 busy 判定仍以 daemon 为准。daemon 会话结束（`Stopped`）时由 daemon 清除租约，宿主心跳观察到后同步收口。
- 分辨率查询：通过 `status` 读取 `stream.width` / `stream.height`；为 0（流尚未协商好）时每 100ms 重试，默认 5 秒超时，超时抛「等待手机投屏就绪超时」。`open` 成功后不阻塞等待分辨率，首次需要分辨率的动作再解析。

### 宿主编排接口与 Worker 操作

- 主线程新文件 `sandbox/phone-daemon-client.ts`：独立发现 daemon control 端点并发送一行 JSON 命令（与桌面服务同一端点规则：Windows `%APPDATA%\mcl\mirror-serve\control.json` 的 loopback TCP + token；Unix `~/.config/mcl/mirror-serve/control.sock`）。端点缺失、连接失败或回复不可解析时给出明确错误并提示先在桌面端启动手机互联。同一文件提供 `ensurePhoneDaemonRunning`（「daemon 自动拉起」的默认实现：ping → 清陈旧端点 → detached spawn → 轮询等待，模块级串行锁与 30 秒失败冷却）。
- 主线程新文件 `sandbox/phone-host-context.ts`：`SandboxPhoneHost` 接口与默认实现（租约、心跳、句柄、动作编排、daemon 自动拉起与单次重试、`dispose`）；`resolvePhoneHost` 可由装配注入。`CreateSandboxPhoneHostOptions.ensureDaemon` 允许测试注入拉起替身。
- Worker 协议操作（粗粒度）：`phone.devices`、`phone.open`、`phone.action`、`phone.stop`。主线程 dispatcher 按 `phone.*` 路由到 phone lookup，错误归一保留 `code`（`PHONE_*`）。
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
  H->>D: status（取分辨率，必要时重试）
  H->>D: pointer-move { x, y, client }
  H->>D: capture { pointer:true, client }
  H->>H: 生成 32-hex position 句柄（TTL 60s，绑定分辨率）
  H-->>G: { image, position }
  G->>W: clickPointer(position)
  W->>I: phone.action [token, "clickPointer", [position]]
  I->>H: action(...)
  H->>D: status（分辨率变化则清空句柄并报错）
  H->>D: input { kind:"tap", x, y, client }
  D-->>H: { fresh_barrier_90k }
  H->>D: capture { barrier_90k, pointer:true, client }
  D-->>H: { png_b64, width, height, fresh }
  H-->>G: { image, fresh }
  G->>W: emitImage(image)
```

| 状态 | 所有者 |
| --- | --- |
| 当前控制权租约、指针位置、真新帧屏障、PNG 生成 | daemon（唯一裁定者） |
| `client` 字符串、租约 token、心跳定时器、指针句柄表（TTL/分辨率绑定）、动作编排 | 主线程 `SandboxPhoneHost`（每会话一份） |
| daemon 拉起的串行锁、失败冷却时间戳 | `phone-daemon-client` 模块级（每 CLI 进程一份） |
| VM 内 `Phone` 对象、`devices` 函数、图像 base64→字节解码与入参校验 | 常驻 Worker 的 guest 运行时 |
| 图片交付到模型 | 现有 `emitImage` 通道（按 eval 归属收集） |

## 验收场景

1. **设备列表**：`devices()` 返回 `[{hash, name}]`，不含 `did`；daemon 未运行且无法自动拉起时抛错并提示先在桌面端启动手机互联。
2. **构造与拒绝**：`await new Phone(unknownHash)` 拒绝并提示设备未找到；目标手机被其他客户端占用时 `await new Phone(hash)` 拒绝并提示被其他客户端控制/桌面面板持有控制权；成功后停止。
3. **指针两步**：`const { image, position } = await phone.movePointer(x, y)` 得到的 `position` 是 32 位 hex；`await phone.clickPointer(position)` 的 daemon 命令顺序为 `status → input(tap) → capture(barrier_90k, pointer:true)`，`capture` 带 `input` 回复的屏障。
3a. **参数上界**：`longPressPointer`/`swipe` 的 `ms > 2000` 在 guest 与宿主两侧都被拒（`PHONE_INVALID_ARGUMENT`），不会发到 daemon；daemon 解码层同样拒绝。
3b. **open/dispose 竞态**：`open(hash)` 等待 `mirror-start` 期间 `dispose()`：`open` 结束前必须释放可能获得的租约，之后不再有心跳续租，本地不保留可用租约。
3c. **会话结束收口**：daemon 因手机断开/锁屏发 `Stopped` 后租约被清除；宿主心跳收到 `status.control` 不再属于本 client 时清空本地租约与句柄，后续动作报「控制权已释放」。
3d. **HEVC 截图/捕获**：未安装 HEVC 扩展的 Windows 上，真机 HEVC 流的 `screenshot`/`capture` 返回正确尺寸 PNG，`emitImage` 后模型可看到画面（不报 `cannot create the screenshot decoder`）。
4. **句柄校验**：未知/伪造句柄、过期（超过 60s）、其他手机的句柄、分辨率变化后的旧句柄均被拒绝且不发出 `input`；分辨率变化时清空全部句柄。
5. **滑动**：`swipe(from, to)` 校验两个句柄同设备同分辨率，发送 `input(swipe)`、`pointer-move(to)` 后以屏障采集。
6. **其余动作**：`typeText`/`pressKey`/`nav` 走 `input` + 屏障 `capture`；`pressKey` 越界键名被拒；`startApp` 先 `start-app` 再无屏障 `capture`；`recentApps` 返回 `[{name, package}]`；`screenshot` 直接 `capture`。
7. **租约与心跳**：`open` 使用 `client = sandbox-<sessionId>`；持有期间每 10 秒发 `status`（带 client）；`recent-apps`/`request-idr` 与其余受限命令一样由 daemon 校验 owner；`stop()` 与实例销毁发送 `lease-release` 并清空句柄/心跳，之后旧 token 的动作被拒。
8. **图片交付**：动作返回的 `image` 直接传给 `emitImage(image)`，eval 结果携带对应 PNG 图片块。
9. **装配**：未注入 phone host 时调用抛明确错误；实例销毁/reset/会话关闭自动释放租约。
10. **自动拉起**：命令遇到 `PHONE_DAEMON_UNAVAILABLE` 且环境变量存在时，宿主先拉起再重试原命令一次，`devices()` 最终返回设备列表；并发命令共用同一次拉起（串行锁），锁内 ping 可达时不重复 spawn。`PHONE_DAEMON_PROTOCOL` 不触发拉起。
11. **无二进制回退**：`ZCODE_PHONE_CONNECT_BINARY` 缺失时不尝试 spawn，错误与旧版一致（提示在桌面端打开手机互联面板）。
12. **拉起失败冷却**：spawn 失败或端点等待超时时抛出带原因的错误并进入 30 秒冷却；冷却期内的后续命令直接报错且不再 spawn（测试注入 `now` 验证时间推进后恢复尝试）。
13. **用户夺权**：host 以 `sandbox-<sessionId>` 名义发 `lease-release` 后，AI 的下一个手机操作立即失败（`PHONE_NO_LEASE`，文案含"不要自动重新获取"），本地租约/句柄/心跳清空，投屏流与会话不中断；技能文档要求模型先报告并经确认再继续。
14. **静态检查**：`pnpm typecheck`、`pnpm lint`、相关测试与 `pnpm architecture:check --changed` 通过。

## 真机验收清单（待真机安排）

以下项目依赖真实 HyperOS 手机与真机投屏链路，安排真机后逐项验收：

1. **PTS 实际存在性**：连续执行 `movePointer` 与 `clickPointer`，确认 `input` 回复带数值 `fresh_barrier_90k`，且 `capture` 返回 `fresh: true`；若稳定落到 `fresh: "degraded"`，检查手机编码流是否确实携带 PTS、daemon 偏移窗口是否有样本，不要以 `degraded` 视为通过。
2. **`settle_margin_ms` 标定**：录制连续点击的 `input` 发送时刻、`fresh_barrier_90k`、`capture` 返回帧 `pts_90k` 与等待耗时分布；按「屏障后首帧」分布调整 daemon 默认 `settle_margin_ms`（当前 250ms），确认正常网络下既不吃进输入前旧帧，也不让固定延迟明显拖慢画面。
3. **弱网积压注入**：用限速/延迟链路与大 GOP 场景在输入到达前制造多帧积压，确认 `capture { barrier_90k }` 跳过 `pts < barrier` 的旧帧、返回屏障后的新帧，不出现「点完看到旧画面」；静屏无新帧时超时返回 `fresh: false`，不得标成 `true`。
4. **租约抢占与释放**：桌面手机互联面板与 JSVM 同时操作同一台手机，后到方收到 `busy` 并显示当前 owner（`desktop-host` 或 `sandbox-<sessionId>`）；持有方超过 10 秒仍保持租约，停止/实例销毁/reset/会话关闭后另一方立即可获取；超过 30 秒无活动后租约按 TTL 过期可重新获取。
5. **指针与分辨率切换**：真机横竖屏或投屏分辨率切换后，旧 `position` 句柄报 `PHONE_RESOLUTION_CHANGED`，重新 `movePointer` 可恢复；确认 `image` 直接传入 `emitImage` 后模型能看到带指针叠层的画面。
