# Web 端浏览器兼容基线（Safari/iOS 16.0+）

## 目标

手机远控与 Web 客户端必须能在 iOS 16.0–16.3 的 Safari 上完成启动并进入会话。此前的产物按 Vite 8 默认构建目标 `baseline-widely-available`（`safari16.4` / `ios16.4`）打包，主入口包含 class static blocks（Safari 16.4+ 语法），iOS 16.0–16.3 在解析主 bundle 时直接抛 SyntaxError，页面永远停留在 `index.html` 的静态 loading 壳，且不会显示「Web 启动失败」错误屏（错误屏代码在同一条 bundle 里）。

## 规则

1. **构建目标显式固定，不随 Vite 大版本默认值漂移**。`packages/web/vite.config.ts` 的 `build.target` 必须显式列出浏览器下限：`chrome111`、`edge111`、`firefox114`、`safari16.0`、`ios16.0`。Vite 大版本升级会静默抬高 baseline（8.x 是 Safari 16.4，正是本次事故根因），升级 Vite 时必须复查该值与实际产物。
2. **语法由构建目标转译，运行时方法由兼容层补齐**。esbuild/Rolldown 只按 target 转译语法（class static blocks 等），不会 polyfill 方法调用。Safari 16.4+ 才有的运行时 API（`Array.prototype.toSorted` / `toReversed` / `toSpliced` / `with`）统一走 `packages/web/src/compat/browserCompat.ts` 的特性探测补丁，不要求业务源码回避这些方法。
3. **主线程兼容层必须是主入口的第一个导入**。`packages/web/src/main.tsx` 在所有其他导入之前引入 `compat/browserCompat`，保证 eager 图内任何模块体执行前补丁已生效。
4. **Worker 是独立 JS realm，用构建 banner 覆盖**。主线程的 polyfill 对 `?worker` 产物无效；所有 worker 产物统一注入 `packages/web/vite/workerCompatBanner.ts` 的 IIFE banner（覆盖同一组 API，含 `Promise.withResolvers`、`URL.canParse`、`String.prototype.isWellFormed` / `toWellFormed`、`AbortSignal.any`、`Object.groupBy` / `Map.groupBy`）。banner 源码必须保持 Safari 16.0 可解析的保守语法。
5. **第三方库优先使用其官方 legacy 构建**。pdfjs-dist 5.x 的 modern build 使用 `Promise.withResolvers`（Safari 17.4+）：Web 端通过精确别名 `/^pdfjs-dist$/` 把主线程切到 `pdfjs-dist/legacy/build/pdf.mjs`，`packages/ui` 的 pdf-viewer 用 legacy worker 路径。legacy 与 modern 版本号一致，跨端（桌面 Electron 不设别名，继续用 modern）不会出现 worker 版本不匹配。

## 状态所有者

- 构建目标与 worker banner：`packages/web/vite.config.ts`（唯一所有者；桌面 renderer 与 `packages/ui` 的测试 fixture 不继承该目标）。
- 主线程运行时补丁：`packages/web/src/compat/browserCompat.ts`，仅 Web bundle 引入。
- worker banner 与主线程补丁语义一致，实现各自独立；修改任一侧的 API 覆盖范围时必须同步另一侧。

## 已知限制

- **CSS 侧无完整等价方案**：Tailwind v4 官方基线为 Safari 16.4+，`@property` 在 iOS 16.0–16.3 上被忽略且无法 polyfill；lightningcss 会按 `build.target` 降级可转换的特性（如部分颜色函数），其余视觉细节在旧系统上可能降级。JS 可用性不受影响。
- **Vite dev server 不在基线承诺内**：dev 模式按 esnext 转译依赖，iOS 16.0–16.3 设备联调请走产物链路（桌面托管的静态资源或 relay）。
- monaco ts.worker 的 TS 语言智能在补丁覆盖范围内；若未来引入 banner 未覆盖的 16.0 之后 API，必须同步扩展 banner 与主线程补丁。

## 验收场景

1. iOS 16.1 Safari 打开 Web 首页：静态 loading 壳被应用界面替换，不出现「Web 启动失败」。
2. iOS 16.1 Safari 打开任务会话：消息流、输入框、终端面板可渲染与交互。
3. iOS 16.1 Safari 打开包含 PDF 的文件预览：文档可渲染（pdfjs legacy 链路）。
4. 产物扫描：`packages/web/dist/assets` 内不含 Safari 16.0 无法解析的语法（如 `static{`），主入口及其 eager 依赖不含 Safari 16.4+ 独有的运行时方法调用（`toSorted` 等）。
5. 桌面端（Electron Chromium）行为不变：无别名继承、无可感知的包体或性能回退。
