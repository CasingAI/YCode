// ============================================================
// Worker 内「当前正在跑哪条 eval」的归属跟踪
// ============================================================
// 按条终止（用户停止终止前台那条求值）需要知道"此刻执行的 JS 属于哪条
// eval"。归属只在同步窗口内成立，四处 JS 入口负责进出窗口：
//   1. worker-runtime 的 evalCode 同步窗口与结算泵（归属 = 本条 requestId）
//   2. worker-runtime 的定时器触发（归属 = 注册该定时器的 eval）
//   3. fs-host-bridge 的宿主调用结算泵（归属 = 发起调用的 eval）
//   4. fs-callback-implemented 的回调泵（归属 = 注册回调的 eval）
// 中断检查（interruptHandler）按 current 命中"已终止集合"才打断，因此
// 只中断目标 eval；共享 job 队列里搭车的其他 eval 续体不误伤。
//
// 为什么是模块级单例：每个 worker_threads Worker 有独立模块实例，本文件
// 只跑在 Worker 线程内，不存在跨实例串扰；主线程从不 import 它。

const sandboxEvalOwnership: { current: number | undefined } = { current: undefined };

/**
 * 在指定 eval 的归属窗口内同步执行；窗口内发起的宿主调用与定时器都归它，
 * 中断检查也只命中它。所有 JS 入口都是同步区域，prev 恢复即可，无需微任务。
 */
export function withSandboxEvalOwnership<T>(owner: number | undefined, run: () => T): T {
  const previous = sandboxEvalOwnership.current;
  sandboxEvalOwnership.current = owner;
  try {
    return run();
  } finally {
    sandboxEvalOwnership.current = previous;
  }
}

/** 读当前归属（发起宿主调用 / 注册定时器时快照用）；无归属返回 undefined。 */
export function currentSandboxEvalOwner(): number | undefined {
  return sandboxEvalOwnership.current;
}
