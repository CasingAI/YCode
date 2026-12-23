# Spec: Web 端任务系统通知与 KeepBrowser 原生通知桥

## 目标

Web 端（桌面浏览器、手机浏览器、KeepBrowser 保活壳）在任务完成 / 失败 / 等待审批 / 等待输入时弹系统通知。触发编排、goal 静默、已读水位、声音各端独立播放已由 `sound-and-notification-settings.md`、`task-notification-goal-iteration.md`、`task-completion-read-watermark.md` 覆盖，本 spec 不动。Web 宿主的弹窗实现目前是最小可用版（`packages/web/src/webTaskNotification.ts:4-34`）：

- 从不索权。`Notification.permission !== "granted"` 时弹窗静默丢弃——用户没在别处授过权就永远看不到弹窗，且没有任何入口能授权。
- 通知无点击行为，`onTaskNotificationClick` 是空转（`packages/web/src/main.tsx:294`）。
- 能力缺失无降级表达：局域网明文地址（`http://IP:端口`，非安全上下文）与 iOS 16.0–16.3 Safari 里 `window.Notification` 整个不存在，弹窗不可用且设置页无任何说明。
- KeepBrowser 的 WebView 不支持 Web Notification，而锁屏、切后台恰恰是最需要通知的保活场景。

本 spec 规定：Web 索权入口与设置行、弹窗条件与点击跳转、能力降级、以及 KeepBrowser 原生通知桥（免索权、按来源白名单、点击回壳定位标签）。

## 产品规则

### A. 设置页「系统通知」行（声音与提醒分区）

1. 设置 → 声音与提醒（`SoundsSectionContent`，双端都渲染）在通知总开关行下方新增「系统通知」行，仅 Web 宿主渲染（桌面走宿主系统通知，无此概念）。复用既有 Switch 与设置页布局（DESIGN.md）。
2. 能力探测唯一入口是 `IPlatformService.getTaskPopupNotificationSupport?(): Promise<"native" | "bridge" | "browser" | "none">`：
   - 未实现该方法的宿主视为 `native`（桌面，行不渲染，现状不变）。
   - `bridge`：KeepBrowser 原生桥（见 C）。
   - `browser`：`window.isSecureContext && "Notification" in window` 成立的标准浏览器。
   - `none`：以上都不满足（局域网 http 明文地址、iOS 16.0–16.3 Safari 等）→ 行不渲染，无弹窗，只保留声音。按能力渲染，不嗅探版本号。
   - Web 宿主启动时完成探测并缓存（bridge 探测异步，见 C6），设置页打开时读缓存值。
3. 开关语义（browser）：
   - 打开：以用户手势调用 `Notification.requestPermission()`。`granted` → 本地偏好置开并生效；`denied` → 偏好不变，行内显示恢复指引（浏览器站点设置改「允许」；iOS 16.4+ 未添加到主屏幕同样落 `denied`，提示补充「iOS 需先将网页添加到主屏幕」）。浏览器对被拒站点不再弹索权框，不得反复调用。
   - 关闭：本地偏好置关，后续弹窗停发；已授予的浏览器权限无法也无需撤销。
   - `permission === "denied"`：开关禁用，只显示恢复指引。
4. 开关语义（bridge）：无索权概念，开关直接生效，缺省为开——KeepBrowser 用户装壳即为保活加通知而来，开箱即弹。Android 系统通知权限被拒时桥静默不弹（Android 行为），页面无感知。
5. 弹窗发送条件（Web 宿主 `showWebTaskNotification` 内统一判断）：
   - 沿用：页面失焦（`document.hasFocus()` 为 false）+ 既有通知总开关（`zcode-notification-enabled`，整链开关，行为不变）+ 本地「系统通知」偏好（缺省值按能力合成：bridge → 开，browser/none → 关）。
   - browser 路径还要求 `Notification.permission === "granted"`；bridge 路径无此要求。
6. 声音不变：sound-only 路径照旧穿透焦点、权限与偏好（声音各端独立播放；系统通知本体保持静音，避免双声）。

### B. 点击跳转（Web）

7. `Notification.onclick` → `window.focus()` + 回传 `onTaskNotificationClick(taskId)`（`createWebPlatform` 保存回调，替换现有空转），跳到对应会话，行为对齐桌面「恢复前台 + 定位任务」。桥路径由壳负责回壳定位标签（见 C5）。

### C. KeepBrowser 原生通知桥

8. 按标签注入：androidx.webkit `WebViewCompat.addWebMessageListener`。标签创建时若起始 URL 为 http/https 且带 `token` 查询参数 → 按该 URL 计算来源规则 `scheme://host:port` 只对此来源注入；其余 URL（无 token 的普通网站）不注入，页面探测不到桥。标签内后续导航到其他来源自动失去桥。
9. 消息面（页面 → 壳单向，严格 JSON）：
   - `{ type: "task-notification", payload: TaskNotificationPayload }`：请求弹系统通知；壳侧解析失败即丢弃。
   - `{ type: "probe" }` → 壳经 replyProxy 回 `{ type: "probe-ok", version: 1 }`。页面以收到 probe-ok 确认桥可用；确认前弹窗走标准浏览器路径（WebView 无该 API 自然丢弃，无副作用）。
10. 宿主识别：KeepBrowser 给 WebView UA 追加固定标记 ` KeepBrowser/<version>`，供页面同步初判与诊断展示；能力判定以 probe-ok 为准，不依赖 UA。
11. 壳侧通知工具：新建独立渠道 `task`（IMPORTANCE_DEFAULT，与常驻 `keepalive` 渠道分离）；通知静音（声音由页面播）；3 秒去重窗口，键 `(taskId, status, requestId)`——多标签同开同一工作区只弹一条（桌面 Main 已有同款去重，此为壳侧对应物）。
12. 点击回壳：通知点击 PendingIntent 携带标签标识 → MainActivity（singleTask）`onNewIntent` 定位并展示对应标签；标签已被系统回收或定位失败 → 仅打开应用。常驻保活通知的 ID、渠道、点击行为均不动。
13. 系统通知权限沿用现状：Android 13+ 首启运行时申请；被拒时桥消息 no-op，不提示页面、不回退。

### D. 闲时任务通知放开 Web

14. `useOffPeakTaskNotifications` 的 `enabled: notificationEnabled && isDesktop` 放开为 `notificationEnabled && (isDesktop || 弹窗能力非 none)`——闲时任务完成/失败同样按 A5 条件弹窗，其余闲时行为不变。

## 状态所有者与数据流

```text
SessionsIndexStore 实时帧 → 通知编排（共用，本 spec 不改）
  ├─ sound-only → 页面本地播（不变，穿透开关与权限）
  └─ popup-only（失焦 + 跨端已读水位判定）
       └─ Web 宿主 showWebTaskNotification
            ├─ bridge 已确认 → JSON → 壳：渠道 task、静音、3s 去重、点击带标签 extras
            └─ browser → 偏好 && permission granted → new Notification（onclick 跳转）
```

- 弹窗偏好的页面侧唯一事实是 localStorage `zcode-notification-popup-enabled`（`taskNotificationPreferences.ts` 新增读写 + 非法值回退；读取时按能力合成缺省：bridge → 开、browser/none → 关）。store 只做内存镜像（沿用现有 sound 偏好切片模式），不新增广播同步。
- 浏览器通知权限是浏览器所有的事实，页面每次判断现读 `Notification.permission`，不缓存判定结果之外的状态。
- 桥可用性事实由 Web 宿主启动探测后持有，UI 经 `getTaskPopupNotificationSupport()` 读取。
- 壳侧 3 秒去重表归 KeepAliveService 同进程持有，不持久化。

## 接口

YCode：

- `packages/shared/src/platform.ts`：新增可选方法 `getTaskPopupNotificationSupport()`；`TaskNotificationPayload` 不加字段（桥消息直接复用）。
- `packages/web/src/main.tsx`（`createWebPlatform`）：实现探测（启动缓存）；`onTaskNotificationClick` 保存回调；`showTaskNotification` 路由桥/浏览器。
- `packages/web/src/webTaskNotification.ts`：桥分支、`onclick` 跳转、偏好与能力判定；导出探测函数供宿主启动调用。
- `packages/ui/src/lib/taskNotificationPreferences.ts`：新增偏好读写 + 缺省合成。
- `packages/ui/src/settings/SoundsSectionContent.tsx` + `SettingsPage.tsx`：「系统通知」行（不渲染 / 开关 / 被拒指引 / bridge 直开四态）。
- `packages/ui/src/hooks/useOffPeakTaskNotifications.ts`：enabled 放开 Web。
- i18n：`settings.notification.*` 新增子键（行标题、恢复指引、iOS 主屏提示、bridge 说明），zh-CN 与 en-US 同步（`packages/ui/src/i18n/locales/`）。

KeepBrowser：

- 新增 `TaskNotificationBridge.kt`：WebMessageListener 注入、来源白名单、JSON 解析、probe 回包。
- 新增 `TaskNotifications.kt`：渠道 `task`、静音通知、3 秒去重、点击 extras。
- `KeepAliveWebView.kt` / `TabRegistry.kt`：创建时按起始 URL 决定注入；UA 追加 ` KeepBrowser/<version>`。
- `MainActivity.kt`：`onNewIntent` 按标签 extras 定位展示。
- `README.md`：验收清单补通知桥三条。无新增 Manifest 权限（POST_NOTIFICATIONS 已声明）。

## 实施拆解

阶段一 YCode（可独立合入，无 KeepBrowser 时行为向后兼容）：

1. `getTaskPopupNotificationSupport` 接口 + Web 宿主实现（browser/none 判定，bridge 占位返回 none）。
2. 偏好读写 + store 镜像 + 设置页行 + i18n 中英。
3. `showWebTaskNotification` 补偏好条件 + `onclick` 跳转 + `onTaskNotificationClick` 接线。
4. 闲时通知放开 Web。
5. 单测覆盖：偏好回退与缺省合成、弹窗条件矩阵（能力 × 偏好 × 权限 × 失焦）；`pnpm typecheck`、`pnpm lint`、`pnpm architecture:check --changed`；双端 E2E 场景手测。

阶段二 KeepBrowser（依赖阶段一接口）：

1. 壳侧渠道、通知工具、去重、点击定位标签。
2. 桥注入 + UA 标记 + probe 回包。
3. YCode Web 宿主启用桥探测与路由。
4. `./gradlew assembleDebug`；按验收场景 6–8 实测；README 更新。

## 验收场景

1. 桌面 Chrome 打开 Web 端（https）：设置打开「系统通知」→ 浏览器弹索权 → 允许；切走窗口后任务完成 → 弹静音系统通知 + 响完成音；点通知回页面并跳到对应会话。
2. 索权时选择拒绝：行内出现恢复指引，不重复索权；到浏览器站点设置改回允许后，重开开关即恢复弹窗。
3. 关闭通知总开关或「系统通知」：弹窗停发，声音按各自开关正常；重开恢复。
4. iOS 16.1 Safari / 局域网 http 地址：设置页无「系统通知」行，任务完成只响声音，无报错。
5. 桌面端设置页无此行，桌面通知行为与文案不变。
6. KeepBrowser 打开带 token 的 YCode 地址：全程无索权弹窗；锁屏后任务完成 → 状态栏弹静音通知 → 点通知回壳并定位到该标签；Android 通知权限被拒时通知不出现、页面无异常。
7. KeepBrowser 打开普通网站（无 token）：页面探测不到桥，无弹窗、无报错。
8. KeepBrowser 双标签同开同一工作区：一次终态只弹一条系统通知；两标签各响一次声音（现状行为）。
9. Web 端闲时任务完成：与终态链路同条件弹窗。

## 负面边界

- 不做 Web Push / 服务端推送：页面彻底关闭后不可达仍是边界。KeepBrowser 保活已覆盖「页面挂着」的主场景，真后台推送另立 spec。
- 不改桌面端任何行为、文案与去重；不改 goal 静默、已读水位、按行声音映射。
- 不做浏览器权限的主动撤销（浏览器不提供）；不做 KeepBrowser 内的权限管理 UI（沿用 Android 首启申请）。
- 桥不是通用 RPC：仅 `task-notification` 与 `probe` 两个消息类型，后续扩展另行 spec。
- 多标签同开同一工作区的重复提示音是现状行为，本 spec 只对壳侧弹窗去重，不收敛声音。
- 超省电模式等系统强制关闭 KeepBrowser 导致的漏通知是保活已知局限（KeepBrowser README 已声明），不在此解决。
