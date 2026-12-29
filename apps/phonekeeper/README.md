# 手机端配套软件（YCode 唤醒）

面向小米 HyperOS 的配套 Android 应用（包名 `com.ycode.phonekeeper`）。安装并打开后自动检测所需的系统与小米权限，逐项引导开启；权限齐全后，按电源键息屏保持熄灭，不会被自动点亮；插电且无操作达到系统屏幕超时后进入低亮度纯黑「YCode 屏保」，时间与提示缓慢移动避免 OLED 烧屏，轻触退出回到原界面、不显示锁屏，屏保期间按电源键立即熄屏并保持熄灭，拔电自动退出；未插电息屏正常休眠；投屏/协同期间不常亮当前应用，远程打开投屏或受控启动应用时显式唤醒，远程取原始画面或建立预览前先退出屏保；重启后自动恢复保活服务。

- 自动检测项：通知权限、悬浮窗/后台亮屏、电池优化白名单、小米自启动、后台弹出界面、锁屏显示。
- 受控唤醒与启动应用：保活服务在局域网 TCP 45879 监听，只接受经 HMAC-SHA256 挑战应答认证的 `WAKE`（仅熄灭时点亮屏幕并退出屏保，不打开应用、不解锁）与 `LAUNCH <package>`（通过系统启动入口在主画面打开指定应用）请求；不提供 shell 或任意命令执行。
- 不做锁屏解锁，不申请设备管理员；只负责服务常驻、显式唤醒与插电闲置超时屏保，不干扰系统锁屏和电源键息屏。
- 只针对小米系统；首次安装 APK 仍需一次 ADB 或系统安装器，装好后不再需要 ADB。
- 配套启动密钥：桌面端用账号身份文件（`%APPDATA%\mcl\identity.json`）的 SHA-256 作为密钥；首次安装后用一次 ADB 写入 APK（64 位小写十六进制）：

```bash
# Git Bash 示例（PowerShell 计算原始文件字节的 SHA-256，避免 sha256sum 在重定向/管道下输出转义前缀）
KEY=$(powershell -NoProfile -Command '(Get-FileHash (Join-Path $env:APPDATA "mcl\identity.json") -Algorithm SHA256).Hash.ToLower()' | tr -d '\r\n')
adb shell am start -S -n com.ycode.phonekeeper/.MainActivity --es pair_key "$KEY"
```

写入成功后「YCode 唤醒」页面显示「受控启动应用：已由电脑配对」。密钥只保存在 App 私有 SharedPreferences 中；重装 APK 后需要重新执行一次上面的配对命令。服务未配对、包名非法、应用未安装或无启动入口时都会拒绝启动请求并返回明确错误码。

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

打开「YCode 唤醒」，把未开启的权限逐项打开后返回，页面会自动刷新状态。
