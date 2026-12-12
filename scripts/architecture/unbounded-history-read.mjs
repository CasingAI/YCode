import ts from "typescript";

// 对应 unbounded-history-read-inventory 第 7–10、13、33 项与 E1/E2/E5 事件残留，迁移时逐项移除。
const registered = new Map([
  ["core/src/runtime/methods/stable-fork-boundary.ts", 1],
  ["core/src/runtime/methods/session-title.ts", 2],
  ["core/src/tool/handlers/task-output.ts", 1],
  ["bootstrap/src/zcode-protocol/server-operations.ts", 1],
  ["adapters/src/storage/session-store/history-read-lane-store.ts", 1],
  ["adapters/src/storage/session-store/sqlite-session-store.ts", 1],
]);

// 事件全量残留登记（E1/E2/E5）：每处都是已登记的兼容回落或返回契约全量，
// 新增同形调用须先迁移或在本清单登记并下调对应上限。
const registeredEvents = new Map([
  // readProtocolSessionEvents 缺分页能力时的单次全量回落（一处），
  // 与快照序号路共用该回落口径，不另计。
  ["bootstrap/src/zcode-protocol/server-operations.ts", 2],
  // 冷合并全量快照 loadConversationMemoryEventSnapshot（一处），与水位同快照取数。
  ["bootstrap/src/zcode-protocol/v4-bridge.ts", 1],
  // 增量折叠缺口/缺分页能力时整段重折叠回退（一处）。
  ["core/src/runtime/methods/message-persistence.ts", 1],
]);

// 端口定义与内存实现自身：getEvents 就是端口契约与实现方法，纳入计数只会误报。
const EVENT_STORE_OWN_FILES = new Set([
  "contracts/src/interfaces/session.port.ts",
  "contracts/src/events/in-memory-session-event-store.ts",
]);

function countCalls(file, source, names) {
  if (!source.includes(names[0]) && !names.some((name) => source.includes(name))) return 0;
  let count = 0;
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const target = node.expression;
      if (ts.isPropertyAccessExpression(target) && names.includes(target.name.text)) {
        count++;
      } else if (
        ts.isElementAccessExpression(target) &&
        ts.isStringLiteralLike(target.argumentExpression) &&
        names.includes(target.argumentExpression.text)
      ) {
        count++;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest));
  return count;
}

export function excessHistoryReads(file, source) {
  const count = countCalls(file, source, ["messages"]);
  return Math.max(0, count - (registered.get(file) ?? 0));
}

export function excessEventReads(file, source) {
  if (EVENT_STORE_OWN_FILES.has(file)) return 0;
  const count = countCalls(file, source, ["getEvents"]);
  return Math.max(0, count - (registeredEvents.get(file) ?? 0));
}
