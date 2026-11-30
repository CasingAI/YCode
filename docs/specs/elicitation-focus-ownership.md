# Spec: 询问框焦点所有权

## 目标

询问框（`ElicitationDialog`）在回合运行期间也挂在会话底部 dock。此时会话快照持续更新，询问框的外层组件会不断重渲染。询问框只在用户主动导航时移动焦点，不因外层重渲染而重新聚焦，保证消息区的选中、光标和点击不被询问框打断。

## 产品规则

- 询问框只在两种时刻移动焦点：`activeOptionIndex` 变化，或当前题 `questionIndex` 变化。
- 外层重渲染（快照更新、倒计时刷新、父组件 state 变化）不改变 `activeOptionIndex` 和 `questionIndex`，因此不得移动焦点。
- 焦点落点规则不变：`activeOptionIndex < 0` 时卡片容器获得焦点；`activeOptionIndex` 小于选项数时聚焦对应选项；等于选项数时聚焦自定义回答输入框。
- 焦点落点由 `activeOptionIndex` 与当前题的选项数量两个标量决定，见 `resolveElicitationFocusTarget`。

## 状态所有者与不变式

- `activeOptionIndex` 由 `ElicitationDialogContent` 本地持有，是「焦点在哪个选项上」的唯一所有者。
- `request` 属性每次外层渲染都可能是新对象（`pendingUserInputToElicitationRequest` 不做缓存），`questions` 与 `currentQuestion` 的引用因此不稳定。依赖这两个引用的 effect 会在每次外层渲染后执行。
- 焦点 effect 的依赖只能是稳定标量：`activeOptionIndex`、`questionIndex`。不得依赖 `request`、`questions`、`currentQuestion`。

## 事件顺序

```
用户点击自定义回答输入框
  └─> onFocus → setActiveOptionIndex(选项数)
        └─> 焦点 effect 执行一次 → rAF → 聚焦输入框

流式快照到达
  └─> SessionPane → V4InteractionDialogs 重渲染
        └─> request / questions / currentQuestion 引用变化
              └─> activeOptionIndex、questionIndex 不变
                    └─> 焦点 effect 不执行，焦点留在用户当前操作的位置

用户按 ↓
  └─> moveSelection → setActiveOptionIndex(+1)
        └─> 焦点 effect 执行 → rAF → 聚焦新选项
```

## 接口

- `packages/ui/src/lib/elicitationFocus.ts`
  - `resolveElicitationFocusTarget(activeOptionIndex, optionCount)`：返回 `"option"`、`"customInput"` 或 `null`。
- `packages/ui/src/ElicitationDialog.tsx`
  - 焦点 effect 改用 `resolveElicitationFocusTarget`，依赖数组为 `[activeOptionIndex, questionIndex]`。
- 无协议、持久化或跨模块接口变化。

## 验收场景

1. `activeOptionIndex` 为 `-1` 或题目没有选项时，不指定焦点落点。
2. `activeOptionIndex` 小于选项数时，落点是对应选项。
3. `activeOptionIndex` 等于选项数时，落点是自定义回答输入框。
4. `activeOptionIndex` 超出「选项数 + 1」时，不指定焦点落点。
5. 用户点击自定义回答输入框后，外层组件重渲染不会再次调用 `focus()`；消息区可以正常选中文字。
6. 用户按方向键切换选项后，焦点按原规则移动到新选项。

## 负面边界

- 不改变键盘导航、IME 处理、草稿和 `onRespond` 提交路径。
- 不在 `V4InteractionDialogs` 缓存 `request`：`pending` 本身随每个快照更新，缓存不能消除流式期间的重渲染，焦点问题由焦点 effect 的依赖修复。

## 验证

- 定向回归测试：
  - `TSX_TSCONFIG_PATH=packages/ui/tsconfig.json node --import tsx --test packages/ui/test/elicitationFocusOwnership.test.ts`
- 静态检查：`pnpm typecheck`、`pnpm lint`、`pnpm architecture:check --changed`
- 真实点击与选区行为需要在回合运行期间人工回归：点击输入框后在消息区拖选文字，选区应保留。
