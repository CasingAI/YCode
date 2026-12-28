# 手机端配套软件（YCode 唤醒）

面向小米 HyperOS 的配套 Android 应用（包名 `com.ycode.phonekeeper`）。安装并打开后自动检测所需的系统与小米权限，逐项引导开启；权限齐全后，手机插着电源息屏时会自动进入全屏「YCode 屏保」并保持可被互联服务发现，轻触一下退出屏保回到原界面、不显示锁屏；投屏/协同连接期间小米会自动息屏，此时只唤醒屏幕、不再重新拉起屏保覆盖当前界面；未插电时息屏自动点亮；重启后自动恢复保活服务，后续使用手机互联/AI 控制不需要电脑再通过 ADB 唤醒手机。

- 自动检测项：通知权限、悬浮窗/后台亮屏、电池优化白名单、小米自启动、后台弹出界面、锁屏显示。
- 不做锁屏解锁，不申请设备管理员；仅保持屏幕点亮、充电屏保与服务常驻。
- 只针对小米系统；首次安装 APK 仍需一次 ADB 或系统安装器，装好后不再需要 ADB。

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
