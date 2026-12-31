# 手机端配套软件（YCode 互联）

面向小米 HyperOS 的配套 Android 应用（包名 `com.ycode.phonekeeper`）。安装并打开后自动检测所需的系统与小米权限，逐项引导开启；页面为主页加子页：主页显示运行状态与入口，权限、AI 接管、屏保、配对各为独立子页。权限齐全后，按电源键息屏保持熄灭，不会被自动点亮；插电且无操作达到系统屏幕超时后进入「YCode 屏保」：纯黑底、低亮度，默认以浅灰显示一句「现在处在屏保模式」且文字位置每 5 秒随机换一次（可在屏保设置中关闭提示文字得到完全纯黑），轻触任意位置退出回到原界面、不显示锁屏，屏保期间按电源键立即熄屏并保持熄灭，拔电自动退出；屏保设置页可开关屏保、调节亮度、开关提示文字并可「立即预览」；关闭屏保总开关后闲置按系统默认规则息屏；未插电息屏正常休眠；投屏/协同期间不常亮当前应用，远程打开投屏或受控启动应用时显式唤醒，远程取原始画面或建立预览前先退出屏保；重启后自动恢复保活服务。

- 自动检测项：通知权限、悬浮窗/后台亮屏、电池优化白名单、小米自启动、后台弹出界面、锁屏显示、修改系统设置。
- AI 接管效果：当手机控制权属于 AI 会话且投屏会话正在运行时，按设置自动降低屏幕亮度并把全部声音（含闹钟）调到设定值，默认最低亮度、音量 0；AI 接管结束、30 秒无续期、保活服务销毁或重启后自动恢复原亮度与原音量。静音只改输出音量，不影响屏幕采集和后续内录声音。未授予「修改系统设置」时只跳过亮度调整，静音仍生效。
- 设置文件：应用私有目录下的 `phonekeeper-settings.json`，默认 `{"aiTakeover.dimScreen":true,"aiTakeover.screenBrightnessPercent":0,"aiTakeover.silenceAllSounds":true,"aiTakeover.soundVolumePercent":0,"screensaver.enabled":true,"screensaver.brightnessPercent":6,"screensaver.showHint":true}`；修改先写临时文件再替换，缺失或损坏按默认值处理。手机页面只用图形控件修改设置：AI 接管子页两个开关加 0～100% 滑块与恢复默认值，屏保子页总开关、亮度滑块、提示文字开关、「立即预览」与恢复默认值，不提供 JSON 文本框；子页的恢复默认值只重置本组键；外部（AI）通过沙盒手机控制接口读取或提交部分修改，手机是唯一所有者，七个键类型与范围严格校验。
- 受控唤醒与启动应用：保活服务在局域网 TCP 45879 监听，只接受经 HMAC-SHA256 挑战应答认证的请求：`WAKE`（仅熄灭时点亮屏幕并退出屏保，不打开应用、不解锁）、`LAUNCH <package>`（通过系统启动入口在主画面打开指定应用）、`GETSETTINGS` / `SETSETTINGS <hex>`（读取与提交设置 JSON 部分修改）与 `AI <0|1> <ttl_ms>`（AI 接管开始/结束/续期通知）；不提供 shell 或任意命令执行。
- 不做锁屏解锁，不申请设备管理员；只负责服务常驻、显式唤醒、插电闲置超时屏保、设置与 AI 接管效果，不干扰系统锁屏和电源键息屏。
- 只针对小米系统；首次安装 APK 仍需一次 ADB 或系统安装器，装好后不再需要 ADB。
- 配套启动密钥：桌面端用账号身份文件（`%APPDATA%\mcl\identity.json`）的 SHA-256 作为密钥；首次安装后用一次 ADB 写入 APK（64 位小写十六进制）：

```bash
# Git Bash 示例（PowerShell 计算原始文件字节的 SHA-256，避免 sha256sum 在重定向/管道下输出转义前缀）
KEY=$(powershell -NoProfile -Command '(Get-FileHash (Join-Path $env:APPDATA "mcl\identity.json") -Algorithm SHA256).Hash.ToLower()' | tr -d '\r\n')
adb shell am start -S -n com.ycode.phonekeeper/.MainActivity --es pair_key "$KEY"
```

写入成功后「YCode 互联」页面显示「受控启动应用：已由电脑配对」。密钥只保存在 App 私有 SharedPreferences 中；重装 APK 后需要重新执行一次上面的配对命令。升级安装保留配对。服务未配对、包名非法、应用未安装或无启动入口时都会拒绝启动请求并返回明确错误码。

## 构建

需要 Android SDK（build-tools 与 `android-33` 平台）和 JDK（`javac`/`keytool`）：

```bash
bash apps/phonekeeper/build.sh
```

产物在 `apps/phonekeeper/dist/phonekeeper.apk`。SDK 路径默认读取 `ANDROID_HOME` 或 `ANDROID_SDK_ROOT`；也可用 `ANDROID_BUILD_TOOLS`、`ANDROID_PLATFORM` 覆盖。

## 安装

```bash
adb install -r apps/phonekeeper/dist/phonekeeper.apk
```

打开「YCode 互联」，把未开启的权限逐项打开后返回，页面会自动刷新状态。
