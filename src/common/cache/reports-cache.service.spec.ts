import { of } from 'rxjs';
import { lastValueFrom } from 'rxjs';
import type { ConfigService } from '@nestjs/config';
import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { ReportsCacheService } from './reports-cache.service';
import { ReportsCacheInvalidationInterceptor } from './reports-cache-invalidation.interceptor';

function makeFakeRedis() {
  const store = new Map<string, string>();
  return {
    store,
    mget: jest.fn(async (...keys: string[]) => keys.map((k) => store.get(k) ?? null)),
    get: jest.fn(async (key: string) => store.get(key) ?? null),
    set: jest.fn(async (key: string, value: string) => {
      store.set(key, value);
      return 'OK';
    }),
    incr: jest.fn(async (key: string) => {
      const next = Number(store.get(key) ?? '0') + 1;
      store.set(key, String(next));
      return next;
    }),
    quit: jest.fn(async () => 'OK'),
  };
}

function makeService(fakeRedis: ReturnType<typeof makeFakeRedis> | null) {
  const config = {
    get: jest.fn(() => undefined),
  } as unknown as ConfigService;
  const service = new ReportsCacheService(config);
  (service as unknown as { redis: unknown }).redis = fakeRedis;
  return service;
}

describe('ReportsCacheService', () => {
  it('caches computed results and serves hits without recomputing', async () => {
    const fakeRedis = makeFakeRedis();
    const service = makeService(fakeRedis);
    const compute = jest.fn(async () => ({ value: 42 }));

    const first = await service.getOrSet(1, 10, 'clo-achievement:all:all:all', compute);
    const second = await service.getOrSet(1, 10, 'clo-achievement:all:all:all', compute);

    expect(first).toEqual({ value: 42 });
    expect(second).toEqual({ value: 42 });
    expect(compute).toHaveBeenCalledTimes(1);
  });

  it('deduplicates concurrent cold requests via single-flight', async () => {
    const fakeRedis = makeFakeRedis();
    const service = makeService(fakeRedis);
    let resolveCompute!: (val: { ok: boolean }) => void;
    const compute = jest.fn(
      () =>
        new Promise<{ ok: boolean }>((resolve) => {
          resolveCompute = resolve;
        }),
    );

    const p1 = service.getOrSet(1, 10, 'grade-distribution:all:all:all', compute);
    const p2 = service.getOrSet(1, 10, 'grade-distribution:all:all:all', compute);
    await new Promise((resolve) => setImmediate(resolve));
    resolveCompute({ ok: true });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ ok: true });
    expect(r2).toEqual({ ok: true });
    expect(compute).toHaveBeenCalledTimes(1);
  });

  it('invalidates only the target course when invalidateCourse is called', async () => {
    const fakeRedis = makeFakeRedis();
    const service = makeService(fakeRedis);
    let n = 0;
    const computeA = jest.fn(async () => ({ n: ++n }));
    const computeB = jest.fn(async () => ({ course: 'B' }));

    await service.getOrSet(1, 10, 'plo-alignment:all:all:all', computeA);
    await service.getOrSet(1, 20, 'plo-alignment:all:all:all', computeB);

    await service.invalidateCourse(1, 10);

    const refreshedA = await service.getOrSet(1, 10, 'plo-alignment:all:all:all', computeA);
    const stillCachedB = await service.getOrSet(1, 20, 'plo-alignment:all:all:all', computeB);

    expect(refreshedA).toEqual({ n: 2 });
    expect(stillCachedB).toEqual({ course: 'B' });
    expect(computeA).toHaveBeenCalledTimes(2);
    expect(computeB).toHaveBeenCalledTimes(1);
  });

  it('invalidates all tenant courses when invalidateTenant is called', async () => {
    const fakeRedis = makeFakeRedis();
    const service = makeService(fakeRedis);
    const computeA = jest.fn(async () => ({ c: 10 }));
    const computeB = jest.fn(async () => ({ c: 20 }));

    await service.getOrSet(1, 10, 'assessments:all:all:all', computeA);
    await service.getOrSet(1, 20, 'assessments:all:all:all', computeB);

    await service.invalidateTenant(1);

    await service.getOrSet(1, 10, 'assessments:all:all:all', computeA);
    await service.getOrSet(1, 20, 'assessments:all:all:all', computeB);

    expect(computeA).toHaveBeenCalledTimes(2);
    expect(computeB).toHaveBeenCalledTimes(2);
  });

  it('fails open when Redis throws an error', async () => {
    const fakeRedis = makeFakeRedis();
    fakeRedis.mget.mockRejectedValue(new Error('ECONNREFUSED'));
    const service = makeService(fakeRedis);
    const compute = jest.fn(async () => ({ live: true }));

    const result = await service.getOrSet(1, 10, 'student-results:all:all:all', compute);
    expect(result).toEqual({ live: true });
    expect(compute).toHaveBeenCalledTimes(1);
  });
});

describe('ReportsCacheInvalidationInterceptor', () => {
  function mockContext(req: Record<string, unknown>): ExecutionContext {
    return {
      getType: () => 'http',
      switchToHttp: () => ({
        getRequest: () => req,
      }),
    } as unknown as ExecutionContext;
  }

  it('invalidates target course on course mutations and ignores read-only report POSTs', async () => {
    const fakeRedis = makeFakeRedis();
    const cache = makeService(fakeRedis);
    const invalidateCourse = jest.spyOn(cache, 'invalidateCourse');
    const invalidateTenant = jest.spyOn(cache, 'invalidateTenant');
    const interceptor = new ReportsCacheInvalidationInterceptor(cache);
    const next: CallHandler = { handle: () => of({ ok: true }) };

    // Read-only AI report POST should NOT invalidate
    await lastValueFrom(
      interceptor.intercept(
        mockContext({
          method: 'POST',
          originalUrl: '/api/courses/42/reports/clo-analysis',
          user: { tenantId: 7 },
        }),
        next,
      ),
    );
    expect(invalidateCourse).not.toHaveBeenCalled();
    expect(invalidateTenant).not.toHaveBeenCalled();

    // Course patch SHOULD invalidate course 42
    await lastValueFrom(
      interceptor.intercept(
        mockContext({
          method: 'PATCH',
          originalUrl: '/api/courses/42/meta',
          user: { tenantId: 7 },
        }),
        next,
      ),
    );
    expect(invalidateCourse).toHaveBeenCalledWith(7, 42, { warm: false });

    // Grading scan confirmation without courseId in path falls back to tenant invalidation
    await lastValueFrom(
      interceptor.intercept(
        mockContext({
          method: 'POST',
          originalUrl: '/api/grading/scans/99/confirm',
          user: { tenantId: 7 },
        }),
        next,
      ),
    );
    expect(invalidateTenant).toHaveBeenCalledWith(7);
  });
});
