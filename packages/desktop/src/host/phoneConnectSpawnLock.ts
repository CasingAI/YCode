/**
 * 进程内 spawn 串行锁：多个窗口同时 ensureDaemon 时不各自删端点/起 daemon。
 * 锁按调用顺序排队，持锁任务完成后才放行下一个（与 daemon 的单实例语义对齐）。
 */

let spawnQueue: Promise<void> = Promise.resolve();

export async function runWithSpawnLock<T>(task: () => Promise<T>): Promise<T> {
  const previous = spawnQueue;
  let release!: () => void;
  spawnQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await task();
  } finally {
    release();
  }
}
