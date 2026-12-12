import ts from "typescript";

// 对应 unbounded-history-read-inventory 第 7–10、13、33 项，迁移时逐项移除。
const registered = new Map([
  ["core/src/runtime/methods/stable-fork-boundary.ts", 1],
  ["core/src/runtime/methods/session-title.ts", 2],
  ["core/src/tool/handlers/task-output.ts", 1],
  ["bootstrap/src/zcode-protocol/server-operations.ts", 1],
  ["adapters/src/storage/session-store/history-read-lane-store.ts", 1],
  ["adapters/src/storage/session-store/sqlite-session-store.ts", 1],
]);

export function excessHistoryReads(file, source) {
  if (!source.includes("messages")) return 0;
  let count = 0;
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const target = node.expression;
      if (
        (ts.isPropertyAccessExpression(target) && target.name.text === "messages") ||
        (ts.isElementAccessExpression(target) &&
          ts.isStringLiteralLike(target.argumentExpression) &&
          target.argumentExpression.text === "messages")
      )
        count++;
    }
    ts.forEachChild(node, visit);
  }
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest));
  return Math.max(0, count - (registered.get(file) ?? 0));
}
