export type ElicitationFocusTarget = "option" | "customInput";

/**
 * 询问框的焦点落点只由两个标量决定：当前焦点索引和当前题的选项数量。
 * 原因：request 每次外层渲染都是新对象，按对象引用判断会让流式期间的每次
 * 快照都重新聚焦，抢走用户在消息区的选区和焦点。
 */
export function resolveElicitationFocusTarget(
  activeOptionIndex: number,
  optionCount: number,
): ElicitationFocusTarget | null {
  if (!Number.isInteger(activeOptionIndex) || activeOptionIndex < 0 || optionCount <= 0) {
    return null;
  }
  if (activeOptionIndex < optionCount) return "option";
  if (activeOptionIndex === optionCount) return "customInput";
  return null;
}
