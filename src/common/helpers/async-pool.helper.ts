/**
 * Run `worker` over `items` with at most `concurrency` in flight.
 * Results preserve input order. Rejects if any worker throws (after others
 * already started may still finish — callers that need soft-fail should catch
 * inside `worker`).
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  const results = new Array<R>(items.length);
  let next = 0;

  const runWorker = async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => runWorker()),
  );
  return results;
}

/** Simple promise-chain mutex for serializing critical sections. */
export function createMutex() {
  let tail: Promise<void> = Promise.resolve();

  return async function withLock<T>(fn: () => Promise<T> | T): Promise<T> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = tail;
    tail = gate;
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  };
}
