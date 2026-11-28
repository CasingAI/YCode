/**
 * 受管执行发布闸（docs/specs/resource-manager-process-session-attribution.md）。
 *
 * 能力发布需要两侧同时成立：
 * - lifecycle 负责「后台化是否已经提交」（commitBackground 之后才算正式后台任务）；
 * - run 层负责「真实命令已启动、执行器仍持有自己的 Windows Job、根进程实例标识可确认」。
 *
 * 两边到达顺序不确定：显式后台在 started 事件里立即提交后台化，而作业句柄与实例标识要到
 * spawn 之后才就绪。这个闸把两个信号合成一个事实，早到的一方等待另一方，任一条件缺失就
 * 永久不发布——绝不用「大概可以停」去换一次可能误伤的终止。
 *
 * 只在 Windows 上发布：POSIX 的清理是进程组/PPID 后代 + 信号升级，没有「只属于本次执行」
 * 的等价边界，不能作为终止授权。
 */
import { publishManagedExecution, unpublishManagedExecution } from "./managed-execution-registry.js";
import type { ManagedExecutionRegistration } from "./execution-adapter-types.js";

interface ManagedExecutionPublisherOptions {
  workId: string;
  sessionId: string;
  /** 停止闭包：走既有后台取消路径，只终止本次执行自己的作业。 */
  stop: () => void;
  /** 该执行是否仍在跑且仍可取消；停止前同步调用。 */
  isAlive: () => boolean;
}

/**
 * 创建一个执行级别的发布闸。
 * 返回的 registration 同时交给 lifecycle（调用 publish）与 run 层（调用 arm/dispose）。
 */
export function createManagedExecutionPublisher(
  options: ManagedExecutionPublisherOptions,
): ManagedExecutionRegistration {
  /** run 层确认的根身份；undefined = 不可发布。 */
  let target: { pid: number; instance: string } | undefined;
  /** run 层是否已经给出结论（无论可发布与否）。 */
  let armed = false;
  /** 后台化是否已提交。 */
  let publishRequested = false;
  let published = false;
  let disposed = false;

  const tryPublish = () => {
    if (published || disposed) return;
    if (!armed || !publishRequested || !target) return;
    published = true;
    publishManagedExecution({
      target: {
        sessionId: options.sessionId,
        workId: options.workId,
        pid: target.pid,
        instance: target.instance,
      },
      stop: options.stop,
      isAlive: options.isAlive,
    });
  };

  return {
    workId: options.workId,
    sessionId: options.sessionId,
    stop: options.stop,
    arm(next) {
      if (disposed || armed) return;
      armed = true;
      target = next;
      tryPublish();
    },
    publish() {
      if (disposed || publishRequested) return;
      publishRequested = true;
      tryPublish();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      // 登记簿以 workId 为键；未发布时注销是空操作。
      unpublishManagedExecution(options.workId);
    },
  };
}
