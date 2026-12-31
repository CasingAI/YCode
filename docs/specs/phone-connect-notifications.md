# Spec: 手机通知查询与清除（按需拉取）

## 目标与范围

AI 需要在任务中按需查看手机当前挂着的通知，并按条件清除通知（单条、某个应用的全部、全部）。通知只做「用时拉取」，不做订阅或推送，也不经过小米互联的锁屏通知同步（`notifi_trans`）或小米服务器：数据全部在局域网内由配套软件「YCode 互联」提供。

- 配套软件「YCode 互联」新增受认证的通知服务（TCP 45882，同一配对密钥）：基于系统的通知使用权列出当前通知、按通知 key/应用包名/全部清除通知。
- daemon（`mcl mirror-serve`）新增控制命令 `list-notifications` 与 `clear-notifications`，负责定位手机、按包名/应用显示名/通知内容筛选、错误映射与清除时的租约约束。
- 沙盒 `Phone` 新增静态方法 `Phone.listNotifications(filters?)` 与 `Phone.clearNotifications(options)`；列表不需要投屏会话与控制权，清除在没有任何投屏会话时可直接调用、有投屏会话时受控制权租约约束。
- 与小米互联的锁屏通知同步完全独立：不改动该链路的协议、进程与行为，也不依赖小米账号证书包。

## 产品规则

### 读取（list）

- 列表是一次性快照拉取，不订阅、不缓存、不推送；每次调用都向手机现查当前挂着的通知。
- 读取不要求存在投屏会话或控制权租约，也不得唤醒手机：daemon 定位手机的顺序为
  1. 当前投屏会话已连接手机地址；
  2. 实时 mDNS 发现快照中的第一台可用设备；
  3. 记住的设备（按最近使用顺序，最多探测前 4 台）：只对配套端口做 TCP 可达性探测，不发唤醒命令，第一台可达的设备即目标。
  都无法定位时回复 `offline` 错误，不唤醒任何设备。
- 筛选字段可任意组合（AND）：
  - `package`：应用包名，区分大小写精确匹配。
  - `app_name`：应用正式显示名（系统 `PackageManager` 取到的应用标签，取不到时回退为包名），忽略大小写精确匹配。
  - `content`：通知内容，忽略大小写子串匹配；命中标题（`title`）或正文（`text`）任一字段即算命中。
  - 筛选值为空字符串按原样比较（`package` / `app_name` 匹配不到，`content` 命中全部）；不裁剪空白。
- 每条通知返回字段：`package`、`app_name`、`key`（系统通知 key，用于精确清除）、`id`、`title`、`text`、`sub_text`、`big_text`、`post_time`（系统记录的到达时间，毫秒时间戳，应用无法伪造）、`when`（应用声明的展示时间，毫秒时间戳）、`clearable`（系统是否允许清除，前台常驻/进行中通知为 `false`）。
- 文本字段（`title`、`text`、`sub_text`、`big_text`）在手机侧截断到 500 个字符；快照最多保留 100 条，按 `post_time` 从新到旧排序，超出时丢弃最旧的。
- daemon 回复带 `total`：手机快照未筛选前的通知条数（即截断到 100 条后的总数）；`notifications` 为筛选后的数组。筛选在 daemon 完成，手机侧不做筛选。
- 读取不做租约校验：投屏会话运行中其他客户端持有控制权时也可以读取通知。

### 清除（clear）

- 三种范围：
  - `key`：清除单条通知，`key` 必须来自当前通知快照；通知不存在（已清除或已消失）回复 `not_found`。
  - `app`：清除某个 `package` 的全部可清除通知，`package` 必须是合法包名（`[A-Za-z][A-Za-z0-9_.]{0,254}`）。
  - `all`：清除当前全部可清除通知。
- 系统标记不可清除的通知（`clearable=false`，如前台服务常驻、进行中的下载）不会被取消，按条列在回复的 `skipped` 里：`{key, package, reason:"ongoing"}`；`cleared` 为实际发起取消的条数。
- 清除通过系统 `cancelNotification(key)` 发起，该 API 无返回值且异步生效：`cleared` 表示已发起取消的数量，最终结果反映在下一次列表快照里。
- 清除是变更操作：当前存在投屏会话时必须由未过期的控制权租约持有者发起（与 `input` 等命令同一判定；无租约、已过期或 `client` 不匹配回复 `busy` 与当前 `owner`）；不存在任何投屏会话时不校验租约，可直接清除。
- 清除同样不唤醒手机；手机定位顺序与读取一致。

### 权限、版本与错误

- 读取与清除都依赖手机系统的「通知使用权」（通知监听服务绑定权限）。未授予或监听服务未连接时手机回复 `ERR no_listener`，daemon 回复 `notif_no_listener`，提示在配套软件里开启第 8 项「通知使用权」。
- 旧版配套软件（没有 45882 服务或协议不认识）：连接 45882 被拒绝或返回 `ERR invalid` 时归类为 `notif_unsupported`，提示更新配套软件。
- 未配对/配对密钥不匹配：手机回复 `ERR unpaired` / `ERR denied`，daemon 回复 `notif_denied`。
- 手机不可达（连接超时/网络不可达）或无法定位手机：`offline`。
- 其他手机侧处理失败：`notif_failed`。
- 配套软件新增服务的启用不需要额外系统权限申请流程：在系统「通知使用权」页面勾选「YCode 互联」后，系统绑定监听服务；配套软件首页权限清单新增第 8 项「通知使用权」，全部权限齐全才显示全部就绪。

### 与小米互联通知同步的关系

- Xiaomi/`notifi_trans` 锁屏通知同步只在息屏时由小米互联推送、没有清除能力，保持原样、互不影响；本能力不读取、不依赖、不修改该链路的任何状态与协议。
- 不做通知订阅/推送/事件流：AI 需要时直接调用列表接口即可，避免额外的状态与并发复杂度。

## 状态所有者与事件顺序

```mermaid
sequenceDiagram
  participant G as guest JS (Phone)
  participant H as SandboxPhoneHost
  participant D as mcl mirror-serve daemon
  participant A as YCode 互联（45882）
  participant S as Android 系统通知使用权

  G->>H: Phone.listNotifications({package?, appName?, content?})
  H->>D: list-notifications（client=sandbox-<sid>）
  D->>D: 定位手机：会话 IP → 实时发现 → 记住设备探测
  D->>A: YCODE1 / CHALLENGE / NOTIF 签名 → LIST
  A->>S: getActiveNotifications()
  S-->>A: StatusBarNotification[]
  A-->>D: NOTIFS <len> + JSON 快照（截断 500 字 / 最多 100 条 / 按 post_time 倒序）
  D->>D: 按 package / app_name / content 筛选，计算 total
  D-->>H: {ok, notifications, total}
  H-->>G: {notifications, total}

  G->>H: Phone.clearNotifications({scope:"key"|"app"|"all", key?, package?})
  H->>D: clear-notifications（client=sandbox-<sid>）
  D->>D: 若有投屏会话：校验租约 owner；无会话不校验
  D->>A: CLEAR <key_hex> / CLEARAPP <pkg> / CLEARALL
  A->>S: cancelNotification(key)（可清除的）
  A-->>D: CLEARED <len> + {cleared, skipped}
  D-->>H: {ok, cleared, skipped}
  H-->>G: {cleared, skipped}
```

| 状态 | 所有者 |
| --- | --- |
| 手机当前通知快照、通知使用权绑定、应用显示名缓存、取消通知的异步执行 | 手机系统 + 配套软件「YCode 互联」（唯一来源；daemon 与沙盒不缓存） |
| 控制命令解码、手机地址定位、筛选、`total`、租约约束、错误映射 | daemon（`mcl mirror-serve`） |
| 配置读取、参数白名单校验、结果形状校验、错误码映射 | 沙盒宿主 `SandboxPhoneHost` 与 guest 运行时 |
| 通知筛选条件与清除范围参数 | 调用方传入，不持久化 |

## 接口契约

### 配套软件通知服务（TCP 45882）

- 握手与 45879 相同：客户端发 `YCODE1 <clientNonce 32hex>\n`，服务端回 `CHALLENGE <serverNonce 32hex>\n`；客户端发 `NOTIF <hmac64hex>\n`，签名载荷为 `"YCODE1\n{clientNonce}\n{serverNonce}\nnotif"`，密钥为配对密钥；成功回 `OK\n`，失败回 `ERR invalid` / `ERR unpaired` / `ERR denied`。
- 认证成功后同一连接可连续发送多条行命令，逐条回复：
  - `LIST\n` → `NOTIFS <byte_len>\n` 紧跟 `byte_len` 字节 UTF-8 JSON：`{"notifications":[{package, app_name, key, id, title, text, sub_text, big_text, post_time, when, clearable}]}`；无监听时 `ERR no_listener`。
  - `CLEAR <key_hex>\n`（key 的 UTF-8 字节十六进制编码，非空且不超过 512 字节）→ `CLEARED <byte_len>\n` + `{"cleared":n,"skipped":[{key,package,reason}]}`；通知不在当前快照时 `ERR not_found`。
  - `CLEARAPP <package>\n`（合法包名）→ `CLEARED <byte_len>\n` + 同上结果。
  - `CLEARALL\n` → `CLEARED <byte_len>\n` + 同上结果。
  - 未知命令、参数个数不对、非法包名/非法 key 编码：`ERR invalid`；未授予通知使用权：`ERR no_listener`；处理异常：`ERR error`。
- 服务随保活服务启动/停止（与 45879 同生命周期），端口被占用等失败只记录日志并重试，不影响其余服务。

### daemon 控制命令

在既有控制协议上新增：

| command | 参数 | 说明 |
| --- | --- | --- |
| `list-notifications` | `package?` / `app_name?` / `content?`（均可选字符串） | 拉取当前通知快照并筛选。成功 `{ok:true, notifications:[...], total}`；不要求会话与租约，不唤醒手机 |
| `clear-notifications` | `scope`：`"key"` / `"app"` / `"all"`，`scope="key"` 时带 `key`（非空，UTF-8 ≤ 512 字节），`scope="app"` 时带合法 `package` | 清除通知。成功 `{ok:true, cleared, skipped:[{key,package,reason}]}`；有投屏会话时校验 owner（失败回复原有 `busy` 结构），无会话时不校验 |

- 两个命令均可带 `client`（缺省 `"default"`）；`list-notifications` 不因租约拒绝，`clear-notifications` 的 `busy` 回复与 `input` 等命令完全一致。
- 错误回复：`{ok:false, error, message}`，`error` 取值：
  - `notif_unsupported`：旧版配套软件（45882 拒绝连接或返回 `ERR invalid`）
  - `notif_no_listener`：手机未开启通知使用权
  - `notif_denied`：未配对或配对密钥被拒
  - `offline`：无法定位手机或手机不可达
  - `not_found`：清除的 `key` 不在当前通知快照
  - `notif_failed`：其他手机侧失败或返回格式异常
- 输入校验在 daemon 解码层完成：未知筛选字段类型、非法 `scope`、`key`/`package` 缺失或非法时直接拒绝该行命令；`key` 与 `package` 的合法性在 daemon 侧先行校验，因此手机返回的 `ERR invalid` 可安全归类为版本过旧。

### 沙盒 API

- `Phone.listNotifications(filters?)`（静态方法，不需要先 `new Phone`，不依赖租约或投屏会话）：
  - `filters` 可省略或为 `null`；否则必须是普通对象（非数组、非 `null`），只允许 `package`、`appName`、`content` 三个键，每个给出的值必须是非空字符串；未知键、空值或非法类型以 `PHONE_INVALID_ARGUMENT` 拒绝，不发出 daemon 请求。
  - 返回 `{notifications: Array<{package, app_name, key, id, title, text, sub_text, big_text, post_time, when, clearable}>, total: number}`。
- `Phone.clearNotifications(options)`（静态方法，不需要 `new Phone`）：
  - `options` 必须是普通对象，只允许 `scope`、`key`、`package` 三个键；`scope` 白名单 `"key"` / `"app"` / `"all"`。
  - `scope="key"`：`key` 必须是非空字符串且 UTF-8 不超过 512 字节，不允许同时带 `package`；`scope="app"`：`package` 必须匹配 `^[A-Za-z][A-Za-z0-9_.]{0,254}$`，不允许同时带 `key`；`scope="all"`：不允许带 `key` 或 `package`。任何越界都以 `PHONE_INVALID_ARGUMENT` 拒绝且不发出 daemon 请求。
  - 返回 `{cleared: number, skipped: Array<{key, package, reason}>}`。
- 宿主 `SandboxPhoneHost` 新增 `listNotifications(options)` 与 `clearNotifications(options)`，做与 guest 相同的参数白名单校验（越界抛 `PHONE_INVALID_ARGUMENT`）、把 `appName` 映射为 daemon 的 `app_name`、校验返回形状（格式不对抛 `PHONE_COMMAND_FAILED`）。两个方法不要求租约令牌，也不因本地 `stop()` 失效；宿主 `dispose()` 后拒绝（`PHONE_HOST_DISPOSED`）。
- Worker 协议新增操作 `phone.listNotifications`、`phone.clearNotifications`；guest 通过 `__sandboxPhoneListNotifications` / `__sandboxPhoneClearNotifications` 桥调用。
- 错误码映射：
  - `notif_no_listener` → `PHONE_NOTIF_NO_LISTENER`
  - `notif_unsupported` → `PHONE_NOTIF_UNSUPPORTED`
  - `offline` → `PHONE_DEVICE_OFFLINE`
  - `not_found` → `PHONE_NOTIF_NOT_FOUND`
  - `busy` → 与既有命令一致：其他客户端持有租约 `PHONE_BUSY`；无租约/租约失效 `PHONE_NO_LEASE`（通知清除仅在投屏会话存在时校验租约，会话已断开时不设卡，故不会出现 `PHONE_MIRROR_DROPPED`）
  - `notif_denied` / `notif_failed` → `PHONE_COMMAND_FAILED`

## 验收场景

1. **配套软件编译**：`NotifListenerService`、`NotificationServer`、`AndroidManifest.xml`、`KeepAwakeService`、`MainActivity` 可编译；首页显示第 8 项「通知使用权」，未开启时给出跳转到系统通知使用权设置的入口，全部权限判定包含该项；保活服务启动时同时启动 45882，销毁时同时停止。
2. **notif_client 握手与读取**（Rust 测试，假服务端）：校验 `NOTIF` 签名域为 `notif`；`LIST` 返回的 `NOTIFS <len>` 定长 JSON 体被正确解析；错误行 `ERR no_listener` 归类 `NoListener`、`ERR invalid` 归类 `Unsupported`、`ERR unpaired`/`ERR denied` 归类 `Denied`、`ERR error` 归类 `Failed`；45882 连接被拒绝归类 `Unsupported`、连接超时归类 `Offline`；非法/非对象/缺少 `notifications` 的回复归类 `Failed`。
3. **notif_client 清除**（Rust 测试，假服务端）：`scope=key` 发送 `CLEAR <key 的 UTF-8 十六进制>`（含中文/特殊字符 key 也能还原），`scope=app` 发送 `CLEARAPP <package>`，`scope=all` 发送 `CLEARALL`；`CLEARED <len>` 体解析出 `{cleared, skipped}`；`ERR not_found` 归类 `NotFound`；非法回复归类 `Failed`。
4. **daemon 命令编解码**：`list-notifications`、`clear-notifications` 与既有命令一样可编码后解码往返；非法 `scope`、缺少 `key`/`package`、非法包名、超长 `key`、错误筛选字段类型在解码层被拒绝；`client` 字段与既有命令一致。
5. **daemon 筛选**（纯函数测试）：只有 `package` 时精确匹配；只有 `app_name` 时忽略大小写精确匹配（不匹配子串）；只有 `content` 时忽略大小写匹配 `title` 或 `text`；多个条件同时出现按 AND；`total` 为筛选前条数；未提供条件时原样按手机顺序返回。
6. **daemon 地址定位**（单元测试）：有会话手机地址时优先取会话地址；无会话地址时取实时发现的第一台设备；都无时依次探测记住设备（最多前 4 台），第一台探测可达即选中；都不可达返回未定位。全过程不调用唤醒命令。
7. **daemon 错误映射**（单元测试）：`NotifError` 各分支映射为约定的 `error` 码与中文 `message`；`notif_no_listener` 与 `notif_unsupported` 文案分别提示开启「通知使用权」与更新配套软件。
8. **清除租约约束**（单元测试）：不存在投屏会话时 `clear-notifications` 无租约也可通过；存在投屏会话时，无租约/他人租约/过期租约回复 `busy`（含 `owner`），owner 匹配时通过；`list-notifications` 在他人持有租约时也不因租约被拒。
9. **宿主方法**（TS 测试）：`host.listNotifications({appName})` 发送 `list-notifications` 且带 `client=sandbox-<sid>`、字段映射为 `app_name`；`host.clearNotifications({scope:"key",key})` 等三种范围发送对应命令；无需 `open()` 也可调用；`stop()` 后仍可调用；`dispose()` 后报 `PHONE_HOST_DISPOSED`；非法参数（未知键、非对象、空值、非法 scope、key/package 与 scope 不匹配、非法包名、超长 key）在宿主侧以 `PHONE_INVALID_ARGUMENT` 拒绝且不发出 daemon 请求；格式错误的回复报 `PHONE_COMMAND_FAILED`；错误码按契约映射（`PHONE_NOTIF_NO_LISTENER`、`PHONE_NOTIF_UNSUPPORTED`、`PHONE_DEVICE_OFFLINE`、`PHONE_NOTIF_NOT_FOUND`、`PHONE_BUSY`、`PHONE_NO_LEASE`、`PHONE_COMMAND_FAILED`）。
10. **guest 静态 API**（TS 测试）：`await Phone.listNotifications()`（无参数）与 `await Phone.listNotifications({package, appName, content})` 返回 `{notifications, total}` 且不需要 `new Phone`；`await Phone.clearNotifications({scope:"all"})` 返回 `{cleared, skipped}`；非法参数（非对象、数组、未知键、空字符串、非法 scope、非法包名、key/package 与 scope 不匹配）在 guest 侧以 `PHONE_INVALID_ARGUMENT` 拒绝且不发出 daemon 请求；`stop()` 后仍可调用静态方法。
11. **技能与文档**：`control-phone` 技能与沙盒手机参考文档补充通知查询/清除用法、筛选字段、清除范围、错误码与「读取不唤醒手机、清除有会话时受租约约束」规则；`phone-connect-mirror-plugin.md` 控制协议表新增两条命令；`sandbox-phone-control.md` 的 Guest API、宿主编排接口、状态所有者与验收场景同步更新。
12. **静态检查**：`cargo test -p mc-daemon`、`pnpm typecheck`、`pnpm lint`、`pnpm architecture:check --changed` 通过（配套软件完整构建若被工作区中与本任务无关的未完成改动阻塞，如实记录并以隔离编译验证本任务文件）。

## 真机验收清单（待真机安排）

以下项目依赖真实 HyperOS 手机与配套软件安装，安排真机后逐项验收：

1. **权限引导**：安装新版「YCode 互联」后首页出现第 8 项「通知使用权」，未开启时点「去开启」跳到系统通知使用权页面；勾选「YCode 互联」返回首页显示已开启，其他权限齐全时全部就绪。未开启时调用 `Phone.listNotifications()` 得到 `PHONE_NOTIF_NO_LISTENER` 且提示文案指向该权限。
2. **列表字段**：给手机发几条不同应用的通知（含带大文本的通知），`Phone.listNotifications()` 返回的包名、应用显示名、标题/正文、`post_time`（与到达时刻一致）、`when`、`clearable` 正确；按 `package`、`appName`（大小写不同也能匹配）、`content`（标题或正文片段）分别与组合筛选结果正确，`total` 为筛选前条数。
3. **不唤醒**：手机息屏且不投屏、上次连接过该手机时，调用 `Phone.listNotifications()` 不点亮屏幕即可返回当前通知（或返回空列表但屏幕不亮）；从未连接且手机未广播时返回 `PHONE_DEVICE_OFFLINE` 且不唤醒。
4. **清除范围**：`clearNotifications({scope:"key"})` 清除指定一条后下一次列表不再出现该条；再次清除同一个 key 返回 `PHONE_NOTIF_NOT_FOUND`；`scope:"app"` 只清掉该应用的普通通知；`scope:"all"` 清掉所有可清除通知，前台常驻/进行中通知保留并出现在 `skipped`（`reason:"ongoing"`）。
5. **租约约束**：桌面面板正在投屏/持有控制权时，未持有租约的会话调用 `Phone.clearNotifications` 得到 `PHONE_BUSY`/`PHONE_NO_LEASE`；`Phone.listNotifications` 不受影响仍可读取；通过 `new Phone(hash)` 获取控制权后清除成功；未投屏、无控制权时直接清除成功。
6. **旧版兼容**：在旧版配套软件（无 45882 服务）上调用通知接口返回 `PHONE_NOTIF_UNSUPPORTED` 并提示更新配套软件，不影响投屏、设置等其他功能。

## 非目标

- 不做通知订阅、推送、事件流或后台定时同步。
- 不走小米互联的锁屏通知同步（`notifi_trans`），不调用小米服务器，不依赖小米账号证书包。
- 不修改通知内容、不点击通知、不展开通知操作按钮，不读取通知里的图片/富文本/内联回复能力。
- 不提供通知设置的读写（通知渠道开关、免打扰等）。
- 不保证清除全部成功：系统不允许清除的通知只在 `skipped` 中报告，不尝试绕过的其他手段。
