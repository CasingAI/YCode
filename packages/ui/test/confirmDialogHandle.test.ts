import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { useConfirmDialogStore } from "../src/store/confirmDialogStore.js";

// docs/specs/conversation-edit-undo-confirm.md 规则 9：通用确认支持按句柄定向关闭——
// 仅关掉发起方自己那一单，不误关其他来源正在进行的确认弹窗。

function resetStore() {
  const state = useConfirmDialogStore.getState();
  state.settleChoice("dismiss");
  useConfirmDialogStore.setState({ pendingRequest: undefined });
}

test("句柄定向关闭只结算匹配句柄的一单，不匹配时为 no-op", async () => {
  resetStore();
  const store = useConfirmDialogStore.getState();
  const tracked = store.requestChoiceTracked({ title: "测试" });
  assert.notEqual(tracked.handle, null, "空闲时应分配非空句柄");
  assert.equal(useConfirmDialogStore.getState().pendingRequest?.id, tracked.handle);

  // 伪造一个不存在的句柄：不得关掉当前弹窗、也不得结算它的 Promise。
  store.dismissRequest(tracked.handle! + 100000);
  assert.equal(useConfirmDialogStore.getState().pendingRequest?.id, tracked.handle);
  const raced = await Promise.race([
    tracked.result.then(() => "settled"),
    Promise.resolve("pending"),
  ]);
  assert.equal(raced, "pending", "句柄不匹配时不得结算在途请求");

  // 匹配句柄：按 dismiss 结算并清空在途请求。
  store.dismissRequest(tracked.handle!);
  assert.equal(await tracked.result, "dismiss");
  assert.equal(useConfirmDialogStore.getState().pendingRequest, undefined);
});

test("单例占用时新请求立即 dismiss 且无句柄，旧请求不受影响", async () => {
  resetStore();
  const store = useConfirmDialogStore.getState();
  const first = store.requestChoiceTracked({ title: "第一单" });
  const second = store.requestChoiceTracked({ title: "第二单" });
  assert.equal(second.handle, null, "已被占用时新请求不分配句柄");
  assert.equal(await second.result, "dismiss");
  assert.equal(useConfirmDialogStore.getState().pendingRequest?.id, first.handle);

  // 旧接口在占用时同样立即 dismiss。
  assert.equal(await store.requestChoice({ title: "第三单" }), "dismiss");

  // 定向关闭第一单后，store 应回到空闲，可接受新请求并分配不同的新句柄。
  store.dismissRequest(first.handle!);
  assert.equal(await first.result, "dismiss");
  const third = store.requestChoiceTracked({ title: "第三单" });
  assert.notEqual(third.handle, null);
  assert.notEqual(third.handle, first.handle, "句柄只增不复用");
  store.settleChoice("confirm");
  assert.equal(await third.result, "confirm");
  resetStore();
});

test("跟踪式确认把 confirm 映射为 true、其余为 false", async () => {
  resetStore();
  const store = useConfirmDialogStore.getState();
  const confirmed = store.requestConfirmationTracked({ title: "确认" });
  store.settleConfirmation(true);
  assert.equal(await confirmed.result, true);

  const cancelled = store.requestConfirmationTracked({ title: "取消" });
  store.settleChoice("cancel");
  assert.equal(await cancelled.result, false);
  resetStore();
});

test("源码断言：编辑卡接线使用定向关闭与代际校验", () => {
  const rowView = readFileSync(
    new URL("../src/v4/ConversationRowView.tsx", import.meta.url),
    "utf8",
  );
  // 预览/确认在途反馈走独立展示参数，不污染 submitting 的取消禁用语义。
  assert.match(rowView, /submitPending=\{fileRewindPreviewLoading \|\| pendingSubmit !== null\}/);
  // 同步重入保护与分配代次必须在同一入口最前面。
  assert.match(
    rowView,
    /if \(submitAttemptInFlightRef\.current\) \{\s*return;\s*\}[\s\S]*?activeSubmitAttemptRef\.current = attemptId;/,
  );
  // 确认走带句柄的跟踪式请求，失效时按句柄定向关闭。
  assert.match(rowView, /requestConfirmationTracked\(/);
  assert.match(rowView, /requestChoiceTracked\(/);
  assert.match(rowView, /dismissConfirmRequest\(/);
  // 关闭/卸载/显式取消都汇入同一失效入口。
  assert.match(rowView, /const invalidateSubmitAttempt = useCallback/);
  assert.match(rowView, /if \(!editing\) \{\s*\/\/ 规则 9：编辑卡关闭即令在途提交尝试失效/);
});
