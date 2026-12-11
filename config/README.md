# 内置默认配置

`config/default.json` 是随客户端发布的默认配置，必须保留。Desktop 从打包文件读取，
Web 在构建时导入；远端请求失败或缺少有效字段时使用内置值。

## 帮助配置来源

仅 Desktop 的社群和外部反馈入口请求当前 endpoint 的 `GET /api/v1/client/configs`，
读取 `data.configs.feedbackUrl`：

- `community_urls["zh-CN" | "en-US"]`：只按当前语言回退到内置入口，不跨语言回退。
- `feedback_url`：远端有效地址优先，否则使用内置地址。
- `feedback_use_external_form`：远端布尔值优先，`false` 也是有效覆盖。

请求携带 `app_version` 与 `platform-arch`。成功响应仅做 1 小时内存缓存，
请求使用 `cache: no-store`，失败不缓存。

Web 远控不提供社群和外部反馈入口，不再在浏览器请求该接口；Web 仅保留内置
问题上报、产品建议和文档入口。两条链路的下线边界见
[删除新任务推荐与 Web 远控旧帮助请求](../docs/specs/draft-suggestion-and-web-help-removal.md)。

default.json 为随客户端分发的内置默认配置；历史上曾经 CDN 分发、仅为旧版客户端兼容保留，
现版本无请求或 URL 构造链路，只依赖本目录内置文件，其他字段与既有消费者保持不变。
