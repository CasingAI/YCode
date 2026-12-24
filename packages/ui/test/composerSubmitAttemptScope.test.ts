import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// 源文件在 Windows 工作区是 CRLF，断言统一按 LF 归一化后比较。
const composerSource = readFileSync(
  new URL("../src/v4/ConversationComposer.tsx", import.meta.url),
  "utf8",
).replace(/\r\n/g, "\n");
const paneSource = readFileSync(
  new URL("../src/v4/SessionPane.tsx", import.meta.url),
  "utf8",
).replace(/\r\n/g, "\n");

/** 截出 submit 回调整体：从 useCallback 起点到 `submitRef.current = submit;` 止。 */
function submitBody(): string {
  const start = composerSource.indexOf("const submit = useCallback(");
  const end = composerSource.indexOf("submitRef.current = submit;");
  assert.notEqual(start, -1, "找不到 submit 回调");
  assert.ok(end > start, "找不到 submitRef 赋值锚点");
  return composerSource.slice(start, end);
}

/** 截出某个本地函数的函数体（按花括号配平，与 composerSendClearTiming 同法）。 */
function bodyOf(name: string): string {
  const start = composerSource.indexOf(`const ${name} = () => {`);
  assert.notEqual(start, -1, `找不到 ${name}`);
  let depth = 0;
  for (let index = composerSource.indexOf("{", start); index < composerSource.length; index += 1) {
    const char = composerSource[index];
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return composerSource.slice(start, index + 1);
    }
  }
  throw new Error(`${name} 未闭合`);
}

test("提交闸门按 attempt 归属判定，全局 pending 布尔已删除", () => {
  // 回归点：pendingRef 是跨会话共享的布尔——会话 A 的 ACK 等待会把转圈和闸门
  // 一路带进会话 B，用户在任何会话都发不出消息。闸门必须问「在途 attempt 是不是
  // 当前会话发起的」，而不是「有没有任何在途 attempt」。
  assert.ok(
    composerSource.includes("blockedByInFlightAttempt"),
    "闸门必须按 attempt 归属（blockedByInFlightAttempt）判定",
  );
  assert.equal(
    composerSource.includes("pendingRef"),
    false,
    "pendingRef 布尔已被 attempt 槽位取代，不得残留",
  );
});

test("一次点击登记 attempt 槽位：id + home 会话", () => {
  const submit = submitBody();
  assert.ok(
    submit.includes("const attemptId = ++submitAttemptSeqRef.current;"),
    "每次提交必须取新的 attempt id",
  );
  assert.ok(
    submit.includes("pendingAttemptRef.current = { id: attemptId, homeSessionId: attemptHomeSessionId };"),
    "attempt 槽位必须记录发起会话（homeSessionId）",
  );
  assert.ok(
    submit.includes("const attemptHomeSessionId = sessionId ?? null;"),
    "draft 发起的 attempt home 必须记为 null（promotion 跟随的判定依据）",
  );
});

test("finally 只有仍持有槽位的 attempt 才解除在途态", () => {
  const submit = submitBody();
  const guarded = submit.indexOf("if (pendingAttemptRef.current?.id === attemptId) {");
  assert.notEqual(guarded, -1, "finally 必须校验槽位归属");
  const tail = submit.slice(guarded);
  assert.ok(
    tail.includes("pendingAttemptRef.current = null;") && tail.includes("setPending(false);"),
    "归属校验通过后才能清槽位与转圈",
  );
  // 槽位被新 attempt 顶替后（id 失配），旧 attempt 的 finally 什么都不清——
  // 这正是「迟到收尾不清新会话转圈」的实现点，无需额外分支。
  assert.equal(
    submit.includes("pendingRef.current = false"),
    false,
    "不得存在无归属的全局 pending 解除",
  );
});

test("切到无关会话解除转圈，回到发起会话恢复显示，promotion 跟随不误判", () => {
  // 可见转圈跟随会话切换：切走立即解除（不阻塞新会话），切回且仍在途则恢复，
  // 与闸门一致；draft 首发的 promotion 把作用域切到新建会话，不算无关切换。
  const expected = [
    "if (pendingAttempt.homeSessionId === null) return;",
    "    if (pendingAttempt.homeSessionId === (sessionId ?? null)) {",
    "      setPending(true);",
    "      return;",
    "    }",
    "    setPending(false);",
    "  }, [sessionId]);",
  ].join("\n");
  assert.ok(
    composerSource.includes(expected),
    "必须存在按 sessionId 切换的转圈归属 effect",
  );
});

test("迟到成功不清当前会话编辑器里的新正文", () => {
  const finalize = bodyOf("finalizeSubmittedDraft");
  // 收尾守卫升级为三路判定（快路径 revision / 组合存活 / 组合收尾快照），
  // 但守卫求值仍必须整体先于归属校验与清空。
  const untouchedAt = finalize.indexOf("const untouched =");
  const revisionGuardAt = finalize.indexOf(
    "contentRevisionRef.current === cleanupRevision",
  );
  const releaseAt = finalize.indexOf("suppressDraftPersistRef.current = false;");
  const ownsAt = finalize.indexOf("if (!attemptOwnsCurrentScope()) return;");
  const clearAt = finalize.indexOf('updateComposerContent({ text: "" })');
  assert.notEqual(untouchedAt, -1, "收尾守卫必须保留");
  assert.notEqual(revisionGuardAt, -1, "快路径 revision 比对必须保留");
  assert.ok(revisionGuardAt > untouchedAt, "revision 比对是守卫表达式的一部分");
  assert.notEqual(releaseAt, -1, "草稿在途标记仍必须释放（迟到成功也要解除落盘抑制）");
  assert.notEqual(ownsAt, -1, "清空前必须校验 attempt 归属");
  assert.ok(untouchedAt < ownsAt, "归属校验不得替代收尾守卫（用户敲字判定在前）");
  assert.ok(releaseAt < ownsAt, "在途标记的释放不得被归属校验拦截");
  assert.ok(ownsAt < clearAt, "归属校验必须先于编辑器/草稿清空");
});

test("迟到成功不关当前会话自己打开的确认弹窗", () => {
  const submit = submitBody();
  const guardedClose = [
    "if (attemptOwnsCurrentScope()) {",
    "          onHeldQueueConfirmationRequest?.(null);",
    "        }",
  ].join("\n");
  assert.ok(
    submit.includes(guardedClose),
    "成功路径关闭确认弹窗必须校验 attempt 归属",
  );
});

test("归属判定：draft 发起视为 promotion 跟随", () => {
  const submit = submitBody();
  assert.ok(
    submit.includes(
      "const attemptOwnsCurrentScope = () =>\n        attemptHomeSessionId === null || sessionIdRef.current === attemptHomeSessionId;",
    ),
    "归属判定必须把 draft 发起（home null）视为 promotion 跟随",
  );
});

test("SessionPane 会话切换作废未决确认请求", () => {
  // docs/specs/plan-card-execute.md「会话切换时未决请求作废」：确认的继续闭包经
  // submitRef 晚绑定读取当前作用域，切走后留着弹窗会把旧队列命令发往新会话。
  assert.ok(
    paneSource.includes("heldQueueSendConfirmationRef"),
    "pane 必须经 ref 读取确认控制器（避免弹窗打开触发复位 effect）",
  );
  assert.ok(
    paneSource.includes("controller.request?.cancel();"),
    "切换时必须调用未决请求自带的 cancel 收尾遥测",
  );
  assert.ok(
    paneSource.includes("controller.replace(null);\n  }, [sessionId, workspaceKey, snapshot?.logEpoch]);"),
    "复位 effect 必须按会话/快照代际触发并清空弹窗",
  );
});
