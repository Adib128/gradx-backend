import { createMutex, mapWithConcurrency } from './async-pool.helper';

describe('mapWithConcurrency', () => {
  it('preserves order and respects concurrency', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const started: number[] = [];

    const results = await mapWithConcurrency([10, 20, 30, 40, 50], 2, async (n, index) => {
      started.push(index);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 20));
      inFlight -= 1;
      return n * 2;
    });

    expect(results).toEqual([20, 40, 60, 80, 100]);
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(started).toHaveLength(5);
  });

  it('runs serially when concurrency is 1', async () => {
    const order: number[] = [];
    await mapWithConcurrency([1, 2, 3], 1, async (n) => {
      order.push(n);
      await new Promise((r) => setTimeout(r, 5));
      return n;
    });
    expect(order).toEqual([1, 2, 3]);
  });
});

describe('createMutex', () => {
  it('serializes critical sections', async () => {
    const withLock = createMutex();
    const log: string[] = [];

    await Promise.all([
      withLock(async () => {
        log.push('a-start');
        await new Promise((r) => setTimeout(r, 30));
        log.push('a-end');
      }),
      withLock(async () => {
        log.push('b-start');
        log.push('b-end');
      }),
    ]);

    expect(log).toEqual(['a-start', 'a-end', 'b-start', 'b-end']);
  });
});
