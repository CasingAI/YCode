# Spec：删除新任务推荐与 Web 远控旧帮助请求

## 背景与决策

- 新任务输入框下方的推荐下线：编程模式的远端场景推荐按钮、办公模式的内置
  推荐列表与轮换全部删除。桌面与 Web 远控的所有新任务页不再展示推荐，
  也不再为此读取 `/api/v1/client/scenes`。
- Web 远控的社群与外部反馈入口下线：普通远控页面不提供这两个入口，共享
  界面挂载不再为了判断社群入口是否存在而在浏览器请求
  `/api/v1/client/configs`。仅 Desktop 保留社群与外部反馈，经宿主读取
  帮助配置。

## 产品规则

1. 新任务页无推荐区域：`SessionPane` 不再挂载推荐容器，不留空位；手动
   输入、草稿恢复与发送行为不变。
2. Web 平台不实现 `openFeedback` / `openCommunity` / `canOpenCommunity`。
   共享命令中心与设置帮助菜单按平台能力条件注册或渲染对应入口，Web 不
   显示社群与外部反馈命令；内置问题上报、产品建议和文档入口保留。
3. Desktop 帮助不变：桌面命令、IPC、帮助配置读取与回退逻辑保留。
4. 设置页删除「主动任务推荐」入口与专属写入路径。
   `AppSettings.proactiveSuggestionsEnabled` 仅作存量兼容：旧设置文件可
   正常读取，历史值不再产生任何效果，不主动清洗用户文件。
5. 推荐专属的插件引用解析（`plugins/resolveSuggestedReference`）整链
   删除；通用插件目录 `getPluginReferenceCatalog`、插件安装与启停保留。

## 状态所有者与接口

- 平台能力所有者：`IPlatformService`（`packages/shared/src/platform.ts`）。
  `openFeedback` / `openCommunity` / `canOpenCommunity` 为可选方法，仅
  Desktop 平台实现；共享 UI 以能力是否存在判断入口可见性，不对无能力
  平台发起社群可用性检查。
- 推荐数据链删除：推荐容器、远端场景适配、内置推荐语料与轮换、插件
  提示流程、预填与点击埋点一并删除。`ClientScenesService` 与
  `useClientScenesResource` 保留（「自动化」页模板目录仍用）。

```text
Web 远控挂载 → 社群入口检查 → 浏览器 GET /client/configs            删除
桌面 / Web 新任务 → 读取推荐 → 宿主 GET /client/scenes               删除
打开自动化模板 → ClientScenesService → 宿主 GET /client/scenes       保留
使用插件市场排序 → ClientConfigService → 宿主 GET /client/configs    保留
```

## 失败语义

无新增失败语义。删除后不存在推荐加载失败、浏览器帮助配置请求失败等
分支；Desktop 帮助配置的失败回退保持不变。

## 迁移边界

- 不改远控连接与会话同步（`desktop-continuous` / `web-remote-replayable`
  语义不变）、分享登录、支付和 Provider 协议。
- `/client/configs` 仍被 Desktop 帮助与插件市场排序使用，不删除接口；
  `/client/scenes` 仍被自动化模板使用，不删除共享服务。

## 验收场景

1. Web 远控挂载、切换语言、打开命令中心及设置帮助菜单时，无社群与
   外部反馈入口，浏览器不发送帮助配置请求。
2. Desktop 与 Web 新建任务时，编程与办公两种模式均无推荐；旧设置为
   `true` 也不会恢复；不触发 `clientScenesService.list`。
3. 进入自动化模板页仍可加载模板；手动输入与提交正常；Desktop 帮助
   菜单、外部反馈与社群入口不受影响。
