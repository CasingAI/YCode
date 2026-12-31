# Spec: 技能目录三根兼容与优先级

## 目标

用户级与工作区级技能统一支持三种目录名：`.ycode`、`.zcode`、`.agents`，按
`.ycode` > `.zcode` > `.agents` 的顺序发现同名技能。`.ycode` 是 YCode 原生目录，
所有自动写入、导入、复制只落到 `.ycode`；`.zcode` 与 `.agents` 只做只读兼容发现。
本规则是对 [ycode-official-data-isolation.md](ycode-official-data-isolation.md)
“不读取官方数据”的唯一技能发现例外，不影响其他数据隔离。

## 产品规则

1. **目录顺序唯一。** 同层目录优先级固定为 `.ycode` > `.zcode` > `.agents`；
   目录名顺序由共享策略常量唯一提供，CLI、桌面/Web 服务、技能同步不得各自维护。
2. **用户级先于工作区级。** 发现顺序为：
   1. 显式配置根（仅 CLI 支持）
   2. 用户级 `.ycode/skills`、`.zcode/skills`、`.agents/skills`
   3. 工作区当前目录到 Git worktree 根的每一层，每层按 `.ycode`、`.zcode`、`.agents`
      顺序扫描
   4. 已启用插件技能
      同一技能名（按 name 去空白并忽略大小写比较）只激活发现顺序最靠前的一份；
      用户级同名技能遮蔽工作区同名技能，近层工作区遮蔽远层，同层 `.ycode` 遮蔽
      `.zcode`，`.zcode` 遮蔽 `.agents`。
3. **写入只落原生根。** UI“复制到通用目录”、设置同步导入、远端技能同步导入的
   用户级目标固定为 `~/.ycode/skills`，工作区目标固定为
   `<workspace>/.ycode/skills`。即使同名技能来自 `.zcode`/`.agents`，复制或同步后
   的落盘位置也只能是 `.ycode`，不得在旧目录新增或修改文件。
4. **只读兼容边界。** `.zcode`/`.agents` 仅用于读取现有技能和识别同名遮蔽；
   同步候选、远端状态、导入判重都要把三个用户级根视为同一命名空间：高优先级根已
   存在同名技能时，低优先级根不再出现在可选候选，导入也跳过并返回已存在路径。
   用户显式执行的删除、移出通用目录只作用于受控三根内的技能；自动流程不删除、
   不迁移旧根文件。`.zcode`/`.agents` 中的技能可被显式删除，但提示与测试必须确认
   只删目标目录项，且软链只删链接本体。
5. **技能来源展示兼容。** 界面识别原生技能时同时识别 `.ycode/skills` 与
   `.zcode/skills` 路径；`.agents/skills` 仍按既有 provider 过滤规则处理。
6. **不影响其他配置。** 命令、插件、MCP、hooks、配置、AGENTS 指引仍按各自的
   `.ycode` 私有隔离规则与项目协议执行，不因本规则扩大到旧用户目录读取。

## 所有者

- 目录名顺序：`packages/shared/src/skill-scan-policy.ts` 的 `SKILL_ROOT_DIRECTORIES`。
- CLI 发现与按名加载：`apps/zcode-cli/packages/adapters/src/skills/roots.ts`
  与同目录加载流程，按根优先级顺序扫描并取首个同名技能。
- 桌面/Web 发现、提示上下文激活、复制/删除：`packages/services/src/skills/`
  的技能服务；列表稳定按名称排序以保留同名的发现优先级。
- 用户级同步候选与导入判重：`packages/services/src/skill-sync/`。
- 外部 agent 设置同步写入目标：`packages/services/src/settings-sync/`。
- 界面来源过滤：`packages/ui/src/lib/skillSourceFilter.ts`。

## 验收

1. 临时工作区同时存在 `.ycode`、`.zcode`、`.agents` 三个技能根的同一名称技能时，
   CLI 加载与模型提示上下文激活都取 `.ycode` 版本；删除 `.ycode` 版本后依次落到
   `.zcode`、`.agents`。
2. 用户级同名技能遮蔽工作区同名技能；工作区近层遮蔽远层；三根内不同名称技能都
   被发现并列出。
3. 复制到通用目录与设置同步导入只写 `.ycode/skills`，旧根已有同名技能时导入跳过
   并返回旧根路径，不产生重复写入。
4. 用户级同步候选与远端状态对三根去重：`.ycode` 遮蔽 `.zcode`，`.zcode` 遮蔽
   `.agents`；不同名称在三根都存在时都能出现在候选中。
5. 删除/移出通用目录只接受三根内路径，旧根目标显式删除不越界、软链只删链接；
   `.ycode` 之外没有新增写入。
6. 官方数据隔离其他场景不变：除技能发现外不读取官方目录，命令、配置等仍只读
   `.ycode`。
