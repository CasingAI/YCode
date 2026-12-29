# Spec: 消息外链菜单提供「复制链接」

## 目标

助手消息里的 Markdown 外链（`MessageExternalLink`）在桌面右键与手机长按时弹出上下文菜单，菜单原本只有「打开」与「在浏览器中打开」两项，没有复制链接的入口。用户想复制一个商品/文档地址时只能退而求其次，在手机远控里尤甚（长按只给打开类操作，复制原始 URL 没有路径）。

本 spec 在同一个菜单里增加「复制链接」，不改动既有两项的打开语义。

## 产品规则

- **菜单项**：在既有「打开」「在浏览器中打开」之后用分隔线新增「复制链接」。菜单顺序保持既有两项不变；新增项只负责把链接写入剪贴板，不触发任何打开动作。
- **复制内容**：`MessageExternalLink` 收到的原始 `href`，与点击打开使用的是同一个字符串。不追加标记、不做 URL 规范化、不因打开目标（应用内/系统浏览器）而改变。
- **唯一写入入口**：走 `packages/ui/src/lib/clipboardFeedback.ts` 的 `copyTextToClipboard`（内部调用 `writeTextToClipboard`，见 `docs/specs/clipboard-write.md`）。手机远控经 `http://<局域网IP>:<端口>` 打开属非安全上下文，`navigator.clipboard` 不存在时必须由统一兜底完成复制，不得直连 Clipboard API。
- **可见反馈**：
  - 成功：菜单关闭后弹出 toast「已复制链接」（`chat.message.copyLink.copied`）。成功提示必须在写入 Promise 成功之后触发，写入失败不得出现成功提示。
  - 失败：由 `copyTextToClipboard` 统一弹出 `clipboard.copyFailed` 警告 toast，本入口不重复提示。
- **触屏与桌面共用**：手机长按与桌面右键触发的是同一个 `ContextMenu`，两项新老菜单均按 `ContextMenuItem` 渲染；不新增按设备区分的条件显示。
- **打开逻辑不变**：`handleOpen` 的两项目标解析、Windows Ctrl/Meta 单击、Platform 缺失时的回调转发都保持原样。

## 接口

- 新增 i18n 键（zh-CN 与 en-US 同步）：
  - `chat.message.copyLink`：`复制链接` / `Copy link`
  - `chat.message.copyLink.copied`：`已复制链接` / `Link copied`
- 失败文案复用 `clipboard.copyFailed`。

## 状态所有者与事件顺序

无新增状态。菜单开关由 Radix `ContextMenu` 持有，复制是一次性异步写入：

```
用户右键/长按外链 → ContextMenu 打开
  └─ 点击「复制链接」
       └─ copyTextToClipboard(href, formatMessage, scope)
            ├─ 成功 → 写入完成 → toast(chat.message.copyLink.copied)
            └─ 失败 → logger.warn + toast(clipboard.copyFailed, warning)
```

## 负面边界

- 不外链地址之外的链接类型（工作区文件链接、会话引用芯片）加复制链接菜单项，它们各有自己的菜单。
- 不复制链接文字/Markdown 源码，只复制 `href`。
- 不改变菜单宽度与既有项的图标/文案，不引入「分享」等新动作。

## 验收

1. 浏览器测试渲染带外链的 `MessageResponse`，右键（`contextmenu`）外链：菜单出现「打开」「在浏览器中打开」「复制链接」；点击「复制链接」后剪贴板收到原 `href`，出现「已复制链接」toast，菜单关闭。
2. 模拟 Clipboard API 拒绝且 `execCommand("copy")` 失败时，点击「复制链接」出现 `clipboard.copyFailed` 提示，不出现成功 toast。
3. `pnpm typecheck`、`pnpm lint`、`node scripts/check-clipboard-writes.mjs` 通过。
