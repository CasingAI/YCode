# 手机互联 AI 接管与设置

## 目标与范围

常驻手机配套软件统一命名为「YCode 互联」（包名仍是 `com.ycode.phonekeeper`），界面为多级页面：主页显示运行状态与功能入口，权限、AI 接管设置、屏保设置与配对信息各为独立子页。手机应用私有目录保存一份可由 AI 通过沙盒手机控制接口读写的 JSON 设置；当手机控制权属于 AI 会话时，手机自动降低屏幕亮度并把全部声音调到设定值，AI 接管结束或失效后恢复原值。降亮度与静音只改变系统输出，不影响手机画面采集，也不影响以后的内录声音采集。屏保的开关、亮度与提示文字同样由这份设置控制（触发条件见 [`phone-connect-mirror-plugin.md`](./phone-connect-mirror-plugin.md) 充电屏保段）。

范围只覆盖手机配套软件、桌面 `mcl mirror-serve` daemon 与沙盒手机控制接口；不新增虚拟文件系统，不增加桌面面板设置入口，不改变包名、配对密钥派生方式、安装方式与已有命令语义。

## 名称与界面

- 应用显示名、页面标题、通知渠道与通知文案统一为「YCode 互联」；包名、SharedPreferences 配对文件与键、构建产物路径保持不变，升级安装保留配对。
- 界面为深色卡片式多级页面：
  1. 主页：状态卡片（保活服务运行状态、配对状态、当前是否正在 AI 接管及亮度/静音是否生效），下方为四个入口行（权限、AI 接管、屏保、配对），每个入口行显示实时摘要（如权限「6/7 已开启」、屏保「已开启」/「已关闭」），点击进入对应子页。
  2. 「AI 接管」子页：两组图形控件，每组为开关加 0～100% 滑块：
     - 「降低屏幕亮度」：默认开启，0%；
     - 「静音全部声音」：默认开启，0%，明确标注包含闹钟；
     - 卡片说明接管结束自动恢复，且不影响画面采集与声音采集；「恢复默认值」按钮只把四个 `aiTakeover.*` 键写回默认值。
  3. 「屏保」子页：三个图形控件加两个按钮：
     - 「启用屏保」总开关：默认开启，关闭后闲置不再进入屏保；
     - 「屏保亮度」滑块：0～100%，默认 6%；
     - 「显示提示文字」开关：默认开启，开启时屏保在纯黑底上显示一句浅灰「现在处在屏保模式」并每 5 秒随机换位置，关闭时完全纯黑；
     - 「立即预览」按钮直接打开屏保界面（轻触退出）；「恢复默认值」按钮只把三个 `screensaver.*` 键写回默认值。
  4. 「权限」子页：权限检查项包含通知、悬浮窗/后台亮屏、电池优化白名单、小米自启动、后台弹出界面、锁屏显示、修改系统设置（跳转到本应用的 `Settings.ACTION_MANAGE_WRITE_SETTINGS` 页面，返回后自动刷新）；未开启「修改系统设置」时 AI 接管仍会执行静音，只跳过亮度调整，接管中补开权限后立即补上亮度调整。
  5. 「配对」子页：显示是否已由电脑配对与配对说明。首次安装支持经 `ycode-phonekeeper://pair?key=<64位hex>` 深链拉起应用并写入配对密钥（复用现有 64 位小写十六进制校验与保存逻辑，写入后启动保活服务并给出简短提示）；旧的一次性 ADB 写入 intent extra 方式继续兼容。
- 手机端不提供 JSON 文本框，用户只通过上述图形控件操作；外部（AI）修改设置后，各页面自动刷新显示最新值（默认每 1.5 秒刷新），用户正在拖动滑块时不覆盖拖动中的控件显示。
- 修改任一开关或滑块后立即保存设置文件；若当前处于 AI 接管，立即按新设置重算效果（关闭对应开关会立刻恢复该项原值）。

## 设置文件

- 位置：手机应用私有文件目录下的 `phonekeeper-settings.json`，手机应用是唯一所有者；桌面 daemon 与沙盒均不缓存，读到什么就返回什么。
- 默认内容与固定键集合：

```json
{
  "aiTakeover.dimScreen": true,
  "aiTakeover.screenBrightnessPercent": 0,
  "aiTakeover.silenceAllSounds": true,
  "aiTakeover.soundVolumePercent": 0,
  "screensaver.enabled": true,
  "screensaver.brightnessPercent": 6,
  "screensaver.showHint": true
}
```

- 写入必须先写同目录临时文件再替换正式文件；正式文件缺失、不可解析、包含未知键或任一值类型/范围非法时，读取结果回退为完整的默认配置（不修改原文件，也不抛出到界面）。
- 严格校验规则（用于外部提交的修改与手机界面保存前的自检）：
  - 修改必须是一个 JSON 对象，只允许上述七个键，未知键全部拒绝并列出键名；
  - 开关键（`aiTakeover.dimScreen`、`aiTakeover.silenceAllSounds`、`screensaver.enabled`、`screensaver.showHint`）必须是 JSON 布尔值；
  - 百分比键（`aiTakeover.screenBrightnessPercent`、`aiTakeover.soundVolumePercent`、`screensaver.brightnessPercent`）必须是 0～100 的整数（不允许小数、字符串、null、布尔值或越界）；
  - 多条错误合并为一条中文原因返回，不得部分落盘；全部合法时才写入并返回完整七项配置。
- 开关关闭时对应百分比数值仍保留，下次开启沿用；子页面的「恢复默认值」只把本组键以部分修改方式写回默认值（AI 接管页写四个 `aiTakeover.*`，屏保页写三个 `screensaver.*`）。
- AI 提交的是部分修改：只覆盖给出的键，未给出的键保持原值，返回完整的七项配置；空对象返回当前完整配置。

## AI 接管效果

### 触发与通知

- 仅当投屏会话存活、当前控制权租约持有者是以 `sandbox-` 开头的 AI 会话 client 时视为「AI 接管中」；桌面面板手动控制、无持有者、租约过期或其他 client 都不触发。
- 桌面 daemon 新增独立接管通知线程，是控制权到手机通知的唯一边界：
  - 每秒检查一次控制权归属与当前会话手机地址；
  - 进入 AI 接管时经受配对签名认证的 `AI` 命令通知手机「开始，有效期 30 秒」；接管持续期间每 10 秒续期一次（同样有效期 30 秒）；
  - 归属离开 AI（变回桌面、无人、租约过期、换到另一台手机、`mirror-stop`、会话 `Stopped`）或 daemon 正常退出时通知「结束」；失败时按有界间隔重试直到成功或归属改变；
  - 通知失败不影响投屏控制与 AI 操作；旧版配套软件返回 `ERR invalid` 时视为不支持并停止重试该项；daemon 通知线程在退出前尽力发送结束命令，daemon 崩溃或断网由手机侧 30 秒到期兜底。
- 手机收到「开始」：
  - 先持久化保存接管状态与原始值快照（屏幕亮度值、亮度模式、所有将被修改的声音通道原始音量），再应用设置；
  - 重复收到「开始」只延长到期时间并处理设置变化/权限变化，不覆盖原始快照；
  - 收到「结束」立即恢复并清理状态。
- 手机收到命令时校验配对密钥签名与参数格式；未配对/密钥不匹配返回既有错误码；`AI` 的开关参数只接受 `0`/`1`，有效期为正整数毫秒且上限 300000，非法返回 `ERR invalid`。

### 应用与恢复规则

- 亮度（`aiTakeover.dimScreen`）：
  - 需要系统「修改系统设置」权限（`android.permission.WRITE_SETTINGS`）；无权限时跳过亮度但不影响静音，不报错中断；
  - 把系统亮度模式切换为手动，再按 `round(screenBrightnessPercent * 255 / 100)` 设置 `Settings.System.SCREEN_BRIGHTNESS`（0% 即 0）；
  - 恢复时写回原始亮度值并恢复原始亮度模式；
  - 接管期间补开权限后立即补做亮度调整，仍先使用进入接管时保存的原始快照。
- 声音（`aiTakeover.silenceAllSounds`）：
  - 覆盖普通应用允许修改的全部系统音频流，至少包括：通话、系统、铃声、媒体、闹钟、通知、蓝牙 SCO、强制系统音、拨号按键音、文字朗读、无障碍、语音助手；按各流最大值把 `round(soundVolumePercent * max / 100)` 设置给对应流（默认 0%）；
  - 每个流单独捕获系统异常：系统拒绝修改或设备不存在的流直接跳过；只记录并恢复实际修改成功的流；
  - 原始音量已等于目标值的流不修改也不记录；
  - 恢复只写回快照中实际改过的流，不触碰其他流；
  - 使用 `MODIFY_AUDIO_SETTINGS` 普通权限；通话等受保护流由系统决定是否允许，拒绝时跳过。
- 漂移校正：接管生效期间，保活服务循环检查已生效项是否被系统或其他应用改动（亮度值/模式、声音通道音量），偏离目标值时重新应用。
- 恢复时机：
  - 收到「结束」、30 秒有效期到期（daemon 崩溃、断网或手机休眠超时兜底）、保活服务销毁时立即恢复；
  - 手机服务重启或设备重启后，读取持久化状态：仍有效则继续生效（不覆盖原始快照），已过期则恢复后清理；
  - 接管中用户在手机界面关闭某个开关：立即恢复该项并清理该项快照；重新开启时重新捕获当前值再应用；
  - 恢复动作遇到系统权限被撤销等原因失败时保留待恢复状态并继续重试，直到成功或权限恢复；恢复完成后删除持久化状态。
- 接管持久化状态文件为应用私有目录下的 `phonekeeper-takeover.json`，包含是否生效、到期时间（墙上时钟毫秒）、亮度原始快照与已应用标记、声音各流原始快照与已应用列表；先写临时文件再替换。
- 亮度与声音都是输出/系统设置层，与虚拟显示和投屏视频编码链路解耦：静音只改变扬声器/耳机等输出音量，不影响投屏画面。

## 状态所有者与事件顺序

- daemon 的控制权租约（`ControlState`）是「谁在控制手机」的唯一裁定者；daemon 接管通知线程只根据租约与会话存活状态驱动手机，不保存第二份接管状态。
- 手机「YCode 互联」是设置 JSON、已应用效果、原始快照、到期时间与恢复状态机的唯一所有者；设置文件在手机内原子保存，daemon 与沙盒不缓存。
- 沙盒 `Phone` 的租约令牌、控制权检查由现有宿主逻辑负责；设置读写最终由 daemon 校验租约持有者后转发给手机。

```mermaid
sequenceDiagram
    participant AI as 沙盒 AI 会话
    participant D as 桌面后台服务
    participant P as 手机 YCode 互联
    participant U as 手机界面用户

    AI->>D: mirror-start / 输入与截图（持有租约 client=sandbox-*）
    D->>D: 接管线程发现 owner 为 AI 会话
    D->>P: 签名 AI 开始（ttl=30s）
    P->>P: 先持久化原始亮度/音量快照
    P->>P: 应用降亮度（需权限）与全流静音
    loop 接管持续
        D->>P: 每 10s 签名 AI 续期（ttl=30s）
        P->>P: 检查到期与漂移，必要时重应用
        AI->>D: get-settings / update-settings
        D->>P: 签名 GETSETTINGS / SETSETTINGS
        P-->>D: 完整设置 JSON 或 settings_invalid 原因
        D-->>AI: 设置 JSON 或错误
        U->>P: 修改开关/滑块或恢复默认
        P->>P: 写设置文件并按当前接管重算
    end
    alt 归属离开 AI 或 daemon 正常退出
        D->>P: 签名 AI 结束
    else daemon 崩溃/断网
        P->>P: 30s 到期兜底
    end
    P->>P: 恢复原始亮度与已改声音通道，清理接管状态
```

## 配对协议扩展（TCP 45879）

沿用现有握手（`YCODE1 <nonce>` → `CHALLENGE <server_nonce>`）与 HMAC-SHA256 签名；单行上限从 512 提高到 4096 字节；每条连接仍只处理一条命令。

| 请求 | 签名内容（HMAC payload） | 成功回复 |
| --- | --- | --- |
| `GETSETTINGS <mac>` | `YCODE1\n{client}\n{server}\ngetsettings` | `SETTINGS <hex>`（完整设置 JSON 的 UTF-8 小写十六进制） |
| `SETSETTINGS <mac> <hex>` | `YCODE1\n{client}\n{server}\nsetsettings\n{hex}` | `SETTINGS <hex>`（合并后的完整设置 JSON 十六进制） |
| `AI <mac> <0\|1> <ttl_ms>` | `YCODE1\n{client}\n{server}\nai\n{0\|1}\n{ttl_ms}` | `OK` |

- 新增错误：
  - `ERR settings_invalid <hex>`：设置 JSON 解析失败、键/类型/范围非法；`<hex>` 是 UTF-8 中文原因的十六进制编码；此时不得修改设置文件。
  - 既有 `ERR invalid`（格式/未知命令/旧版配套软件）、`ERR unpaired`、`ERR denied`、`ERR error` 保持原义。
- `SETSETTINGS` 的 `<hex>` 必须是合法十六进制且解码后为 UTF-8 JSON 对象；解码或校验失败返回 `ERR settings_invalid`，不因内容非法断开连接前不写文件。
- `AI` 命令只更新接管控制器，不写设置文件；命令参数格式非法返回 `ERR invalid`。
- 既有 `WAKE`、`LAUNCH` 命令、签名域与回复保持不变。

## 后台服务与沙盒接口

- daemon 控制命令新增（需存在投屏会话且 `check_owner` 通过，校验失败按既有 `busy` 结构返回）：
  - `{"command":"get-settings","client":...}`：经配对签名向手机发送 `GETSETTINGS`，回复 `{"ok":true,"settings":{...}}`；不缓存。
  - `{"command":"update-settings","client":...,"patch":{...}}`：`patch` 必须是 JSON 对象（否则解码失败）；经 `SETSETTINGS` 提交部分修改，成功回复 `{"ok":true,"settings":{...}}`。
  - 错误回复：手机校验失败 `{"ok":false,"error":"settings_invalid","message":"手机返回的中文原因"}`；旧版配套软件 `{"ok":false,"error":"settings_unsupported","message":"手机上的 YCode 互联版本过旧，请更新配套软件后再读写设置。"}`；手机不可达/未配对/密钥不匹配/签名被拒等 `{"ok":false,"error":"settings_failed","message":"具体原因"}`；无会话沿用 `mirror session is not running`。
- daemon 接管通知：
  - 仅使用 `control` 租约与会话是否存活判断目标状态；AI client 判定为 `client.starts_with("sandbox-")`；
  - 会话开始成功（含复用）时记录当前会话手机 IP 作为通知目标，切换手机时先向旧手机发结束再向新手机发开始；停止/断开/退出发结束；
  - 通知使用独立线程，不持有控制权锁执行网络 IO；失败只忽略/节流重试，不影响控制命令；`ERR invalid`（旧版）按已处理对待，不重试。
- 沙盒 `Phone` 实例方法新增（都返回 Promise，返回完整设置对象）：
  - `getSettings()` → `{ "aiTakeover.dimScreen": boolean, ... }`；
  - `updateSettings(patch)`：`patch` 必须是非 null、非数组的普通对象；否则 `PHONE_INVALID_ARGUMENT`；只提交给出的键；
  - 持有租约检查沿用现有 token 与 daemon `check_owner`；`stop()`/销毁/被夺权后调用报 `PHONE_NO_LEASE`；租约因投屏会话断开失效时报 `PHONE_MIRROR_DROPPED`（语义见 [`sandbox-phone-control.md`](./sandbox-phone-control.md)「用户夺权与 AI 行为规则」）；
  - 手机返回设置格式/取值非法映射为 `PHONE_INVALID_ARGUMENT`（错误文案包含手机返回的中文原因）；旧版配套软件、手机不可达等映射为 `PHONE_COMMAND_FAILED` 并保留明确原因；busy 沿用 `PHONE_BUSY`/`PHONE_NO_LEASE` 语义；
  - 宿主 `phone.action` 新增方法名 `getSettings`、`updateSettings`；结果返回 `{ settings }`，guest 方法解包后直接返回设置对象；
  - guest 与宿主双侧校验参数形状；设置键、类型、范围以手机校验为准；宿主与沙盒不缓存任何设置。

## 验收场景

先补对应自动化测试再实现；桌面/沙盒测试入口以目标包现有测试方式为准，安卓侧实际构建 APK 验证编译。

1. **设置存储与校验**（手机端单元/可验证逻辑及 daemon/沙盒侧）：默认 JSON 七项与取值正确；缺失或损坏回退默认；部分修改只改给出的键并返回完整配置；未知键、非对象、错误类型、小数、越界、非 JSON 全部拒绝且不修改文件；开关关闭保留百分比。
2. **配对协议**：`GETSETTINGS`/`SETSETTINGS`/`AI` 的挑战应答签名正确、mac 错误返回 `ERR denied`、未配对返回 `ERR unpaired`；`settings_invalid` 十六进制原因可解码；旧命令签名与回复不变；超过 4096 字节的行被拒绝。
3. **接管状态机**：租约为 AI 会话且会话存活时发开始并每 10 秒续期；桌面/无租约/租约过期/换手机/`mirror-stop`/`Stopped`/退出时发结束；通知失败有界重试且不影响控制命令；旧版返回 `ERR invalid` 不反复重试；换手机先结束旧手机。
4. **控制命令**：`get-settings`/`update-settings` 编解码、补丁必须为对象；无会话、非 owner 拒绝；手机 `settings_invalid`/`settings_unsupported`/不可达分别映射为规定错误结构；daemon 不缓存结果。
5. **沙盒接口**：`phone.getSettings()` 与 `phone.updateSettings(patch)` 返回完整对象；非对象/数组 patch 在 guest 或宿主被拒为参数错误；手机校验错误映射为 `PHONE_INVALID_ARGUMENT`；旧版/不可达映射为 `PHONE_COMMAND_FAILED`；停止、实例销毁、被夺权后调用失败且不发 daemon 请求；设置参数不写入任何本地缓存。
6. **构建与静态检查**：`bash apps/phonekeeper/build.sh` 成功产物 APK；根目录 `pnpm typecheck`、`pnpm lint`、`pnpm architecture:check --changed` 与相关 Rust/沙盒测试通过。
7. **真机验收清单**（依赖真机时如实记录未执行）：
   - 升级安装保留原配对；应用名、页面、通知改名生效；版本号递增。
   - 主页四个入口进入对应子页；AI 接管与屏保子页图形控件可修改、持久化、「恢复默认值」只重置本组键；外部修改设置后页面自动刷新且不打断滑块拖动；权限子页七项权限可检测并可跳转授权。
   - 屏保子页：关闭总开关后闲置不再进入屏保；「立即预览」直接打开屏保；屏保亮度与提示文字开关生效（开启时浅灰文字每 5 秒随机换位，关闭时纯黑）；轻触任意位置退出。
   - AI 读取与按项修改设置，非法键/类型/范围被拒；桌面手动控制不触发接管。
   - AI 接管后亮度达到设定值、媒体/铃声/通知/闹钟/系统提示音等被设为设定值（默认 0），投屏流截图与操作正常且颜色亮度不受输出静音影响。
   - AI 释放、租约超时、桌面夺权、`mirror-stop`、会话断开、daemon 退出、手机保活服务被杀重启、手机重启、30 秒无续期到期后均恢复原亮度与原音量；接管中在手机界面关闭开关立即恢复对应项；未授予「修改系统设置」时只跳过亮度，补授权后立即补上；接管中调整滑块立即重新应用。

## 非目标

不新增虚拟文件系统或手机端 JSON 文本编辑；不新增桌面面板设置入口；不改变包名、配对方式、已有 `WAKE`/`LAUNCH` 命令语义、视频编码与采集链路；不尝试解锁锁屏、不申请设备管理员；不保证系统拒绝普通应用修改的音频流（如受保护通话流）能被静音。
