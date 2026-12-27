# Web 端浏览器兼容基线（Safari/iOS 16.0+）

## 目标

手机远控与 Web 客户端必须能在 iOS 16.0–16.3 的 Safari 上完成启动并进入会话。此前的产物按 Vite 8 默认构建目标 `baseline-widely-available`（`safari16.4` / `ios16.4`）打包，主入口包含 class static blocks（Safari 16.4+ 语法），iOS 16.0–16.3 在解析主 bundle 时直接抛 SyntaxError，页面永远停留在 `index.html` 的静态 loading 壳，且不会显示「Web 启动失败」错误屏（错误屏代码在同一条 bundle 里）。

## 规则

1. **构建目标显式固定，不随 Vite 大版本默认值漂移**。`packages/web/vite.config.ts` 的 `build.target` 必须显式列出浏览器下限：`chrome111`、`edge111`、`firefox114`、`safari16.0`、`ios16.0`。Vite 大版本升级会静默抬高 baseline（8.x 是 Safari 16.4，正是本次事故根因），升级 Vite 时必须复查该值与实际产物。
2. **语法由构建目标转译，运行时方法由兼容层补齐**。esbuild/Rolldown 只按 target 转译语法（class static blocks 等），不会 polyfill 方法调用。Safari 16.4+ 才有的运行时 API（`Array.prototype.toSorted` / `toReversed` / `toSpliced` / `with`）统一走 `packages/web/src/compat/browserCompat.ts` 的特性探测补丁，不要求业务源码回避这些方法。
3. **主线程兼容层必须是主入口的第一个导入**。`packages/web/src/main.tsx` 在所有其他导入之前引入 `compat/browserCompat`，保证 eager 图内任何模块体执行前补丁已生效。
4. **Worker 是独立 JS realm，用构建 banner 覆盖**。主线程的 polyfill 对 `?worker` 产物无效；所有 worker 产物统一注入 `packages/web/vite/workerCompatBanner.ts` 的 IIFE banner（覆盖同一组 API，含 `Promise.withResolvers`、`URL.canParse`、`String.prototype.isWellFormed` / `toWellFormed`、`AbortSignal.any`、`Object.groupBy` / `Map.groupBy`）。banner 源码必须保持 Safari 16.0 可解析的保守语法。
5. **第三方库优先使用其官方 legacy 构建**。pdfjs-dist 5.x 的 modern 与 legacy build 都包含 Safari 16.4+ 才支持的语法与 `Promise.withResolvers`（legacy 只保证到 Safari 16.4），因此必须让它们过打包管线按 target 转译：`packages/ui` 的 pdf-viewer 用 `?worker&url` 引入 legacy worker（打包转译 + banner），主线程由运行时补丁兜底。注意 rolldown 的 `resolve.alias` 字符串是前缀匹配、不支持正则精确匹配裸包名，不要用别名重定向 `pdfjs-dist`。
6. **桌面端分发链路决定手机实际加载的产物**。打包版桌面端在打包时把 `packages/web/dist` 拷入 extraResources `mobile-web`（`packages/desktop/electron-builder.config.js`），运行期不会更新；只有从本仓库以开发态运行的桌面端才直接读 `packages/web/dist`。修改 web 产物后，必须重打包桌面端（或使用开发态桌面端）才会到达手机。
7. **启动失败必须可见，不允许静默停留在 loading 壳**。`index.html` 内联脚本在 JS 入口之前捕获 `error` / `unhandledrejection` 并维护 `window.__ZCODE_BOOT__.stage`；主 bundle 解析失败时错误会被捕获并停留在 `loading` 阶段，bundle 正常执行后由 `main.tsx` 推进到 `modules → connecting → ready/failed`。超过 15 秒未 ready 时在页面上展示诊断面板（构建标记、捕获错误、所处阶段、userAgent 与页面地址），ready 后自动消失。构建标记由 web vite 配置的 `web-build-stamp` 插件注入 `window.__ZCODE_WEB_BUILD__`（version/commit/builtAt），用于确认手机端实际加载的产物版本。诊断脚本自身必须保持保守语法，不依赖构建转译。

   **「loading 且无捕获错误」与「已捕获错误」必须区分文案与动作**。主 bundle 数 MB，经公网隧道/慢网络首次下载普遍超过 15 秒，此时 `loading` 无错误是**仍在下载**的正常形态，不是故障：面板必须显示已等待秒数并引导保持等待，头部不得写「启动遇到问题」。此形态下重试按钮延迟到 90 秒后才出现——重试会让整包下载从头再来，用户在慢链路上反复点击重试只会让页面永远打不开；90 秒仍无进展才叠加「可能加载了过期产物或链路卡住」的提示并恢复重试。已捕获错误（解析失败等）与 `connecting` 阶段维持原有立即展示错误/重试的行为。

8. **启动引导的探测请求必须有失败边界**。`resolveWebBootstrap` 的 `/api/server-info` 是 best-effort 探测（失败即降级为直接连 WS），它处在 `connecting` 阶段标记之前：请求若挂起（公网隧道回收/中继无响应的典型形态），`await` 永不返回，页面静默停留在 loading 壳且不显示任何错误。探测请求必须带 AbortController 超时，超时并入既有的降级路径；不允许用无超时的 `await fetch` 阻塞启动。超时值只服务失败边界，不用于掩盖连接层同步问题——连接层（WS/WebRTC）的失败语义由其自身的超时与重试所有者负责。
9. **正则是独立于语法的兼容性资产**。构建目标只转译语法，不会降级正则：iOS 16.0–16.3 的 JavaScriptCore 编译不了 lookbehind 断言（Safari 16.4+ 才支持，报 `Invalid regular expression: invalid group specifier name`）与 v flag（Safari 17+）。产物中的正则字面量与 `RegExp(...)` / `new RegExp(...)` 构造调用的静态字面量参数由门禁脚本（`scripts/check-web-browser-target.mjs` 第 3 层，acorn 解析后零误报）拦截，防止任何 chunk（含 worker）回归。源码不得新增依赖 iOS 16.0 缺失正则特性的写法；第三方依赖引入时必须用 `pnpm patch` 做逐条等价改写并在 patch 内注明依据（现有 patch：`@pierre/diffs` 的 `SPLIT_WITH_NEWLINES` 改 `Symbol.split` 实现、`mdast-util-gfm-autolink-literal` 的 email autolink 改捕获组、`remend` 的词间 `~` 转义改捕获组、`monaco-editor` 的 hex 颜色预筛正则改消耗前缀字符）。升级这些包时 pnpm 会因 patch 冲突报错，必须重新做等价改写，不得删除 patch 了事。

## 状态所有者

- 构建目标与 worker banner：`packages/web/vite.config.ts`（唯一所有者；桌面 renderer 与 `packages/ui` 的测试 fixture 不继承该目标）。
- 主线程运行时补丁：`packages/web/src/compat/browserCompat.ts`，仅 Web bundle 引入。
- worker banner 与主线程补丁语义一致，实现各自独立；修改任一侧的 API 覆盖范围时必须同步另一侧。

## 已知限制

- **CSS 侧无完整等价方案**：Tailwind v4 官方基线为 Safari 16.4+，`@property` 在 iOS 16.0–16.3 上被忽略且无法 polyfill；lightningcss 会按 `build.target` 降级可转换的特性（如部分颜色函数），其余视觉细节在旧系统上可能降级。JS 可用性不受影响。
- **Vite dev server 不在基线承诺内**：dev 模式按 esnext 转译依赖，iOS 16.0–16.3 设备联调请走产物链路（桌面托管的静态资源或 relay）。
- monaco ts.worker 的 TS 语言智能在补丁覆盖范围内；若未来引入 banner 未覆盖的 16.0 之后 API，必须同步扩展 banner 与主线程补丁。
- **`@pierre/diffs` 内嵌 shiki 的 JS 正则引擎**会把部分 TextMate 语法（`\z` 锚点等）转译为含 lookbehind 的运行期正则，iOS 16.0–16.3 上对应语言的代码高亮可能失败。这是功能级降级，不阻断启动；长期解是让该依赖使用 oniguruma WASM 引擎。门禁只覆盖静态字面量正则，`RegExp(a + b)` 之类动态拼接的 pattern 无法静态判定。

## 验收场景

1. iOS 16.1 Safari 打开 Web 首页：静态 loading 壳被应用界面替换，不出现「Web 启动失败」。
2. iOS 16.1 Safari 打开任务会话：消息流、输入框、终端面板可渲染与交互。
3. iOS 16.1 Safari 打开包含 PDF 的文件预览：文档可渲染（pdfjs legacy 链路）。
4. 产物门禁（`scripts/check-web-browser-target.mjs`，已接入 `@zcode/web build`）：所有 chunk 可被 esbuild 以 safari16.0 目标解析；产物不含 Safari 16.4+ 才会被保留的语法（如 `static{`）。
5. 主 bundle 解析失败时（如加载到旧产物）：15 秒内 loading 壳上出现诊断面板，展示构建标记与捕获的解析错误；加载成功后面板不出现或自动消失。
6. 桌面端（Electron Chromium）行为不变：无可感知的包体或性能回退。
7. `/api/server-info` 无响应时（隧道挂起形态）：启动不被永久阻塞，探测超时后降级为直接连 WS 并推进到 `connecting` 阶段；连接失败时出现「Web 启动失败」错误屏而非静默 loading。
8. iOS 16.1 Safari 打开含 markdown 消息流、diff 渲染、用量统计的页面：不出现 `Invalid regular expression` 类错误；产物门禁对 lookbehind / v flag 保持零命中。
9. 慢链路（公网隧道）首次加载：15 秒未 ready 且无捕获错误时，面板显示「仍在加载 + 已等待秒数 + 保持等待」提示，头部不写「启动遇到问题」，且不出现重试按钮；ready 后面板自动消失。超过 90 秒仍未 ready 才出现重试按钮与过期产物提示。主 bundle 解析失败（捕获到错误）时不受 90 秒限制，立即展示错误与重试。
