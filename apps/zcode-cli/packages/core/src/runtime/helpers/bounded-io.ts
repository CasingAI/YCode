/**
 * 有界并发小工具（docs/specs/long-conversation-performance.md）：worker 池
 * 只改读取调度，结果与输入顺序逐项一致；单次调用内同键只执行一次
 * （同 URI／同路径去重），不形成跨调用缓存。
 */
export async function runBoundedIoWorkers<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, concurrency), Math.max(1, items.length)) },
    async () => {
      while (true) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= items.length) {
          return;
        }
        await worker(items[index]!);
      }
    },
  );
  await Promise.all(workers);
}

/**
 * 按键去重后执行有界并发工作：同键只跑一次 worker，结果写入 results（键序
 * 不依赖完成顺序，调用方按原输入顺序回填）。
 */
export async function runKeyedBoundedIo<K, V>(
  keys: readonly K[],
  concurrency: number,
  load: (key: K) => Promise<V>,
): Promise<Map<K, V>> {
  const uniqueKeys: K[] = [];
  const seen = new Set<K>();
  for (const key of keys) {
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    uniqueKeys.push(key);
  }
  const results = new Map<K, V>();
  await runBoundedIoWorkers(uniqueKeys, concurrency, async (key) => {
    results.set(key, await load(key));
  });
  return results;
}
