import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

export interface ReportCacheFilter {
  section?: string;
  departement?: string;
  department?: string;
}

export type CourseWarmupHandler = (
  tenantId: number,
  courseId: number,
) => Promise<void>;

const DEFAULT_REPORT_TTL_SECONDS = 1800; // 30 minutes safety net (event-driven invalidation handles freshness)
const WARMUP_DEBOUNCE_MS = 1500;
const REPORT_CACHE_SCHEMA_VERSION = 's2';

@Injectable()
export class ReportsCacheService implements OnModuleDestroy {
  private readonly logger = new Logger(ReportsCacheService.name);
  private redis: Redis | null = null;
  private redisErrorLogged = false;
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly warmupTimers = new Map<string, NodeJS.Timeout>();
  private warmupHandler: CourseWarmupHandler | null = null;

  constructor(private readonly config: ConfigService) {}

  async onModuleDestroy() {
    for (const timer of this.warmupTimers.values()) {
      clearTimeout(timer);
    }
    this.warmupTimers.clear();
    await this.redis?.quit().catch(() => undefined);
  }

  registerWarmupHandler(handler: CourseWarmupHandler) {
    this.warmupHandler = handler;
  }

  private getRedis(): Redis | null {
    if (this.config.get<string>('REPORTS_CACHE_DISABLED') === 'true') {
      return null;
    }
    if (!this.redis) {
      this.redis = new Redis({
        host: this.config.get<string>('REDIS_HOST') ?? 'localhost',
        port: Number(this.config.get<number>('REDIS_PORT') ?? 6379),
        password: this.config.get<string>('REDIS_PASSWORD') || undefined,
        maxRetriesPerRequest: 1,
        commandTimeout: 2000,
      });
      this.redis.on('error', (error: Error) => {
        if (this.redisErrorLogged) return;
        this.redisErrorLogged = true;
        this.logger.warn(`Reports Redis cache unavailable: ${error.message}`);
      });
      this.redis.on('ready', () => {
        this.redisErrorLogged = false;
      });
    }
    return this.redis;
  }

  private tenantVersionKey(tenantId: number) {
    return `reports:tv:${tenantId}`;
  }

  private courseVersionKey(tenantId: number, courseId: number) {
    return `reports:cv:${tenantId}:${courseId}`;
  }

  buildScopeKey(
    reportType: string,
    options?: {
      assessmentId?: number;
      filter?: ReportCacheFilter | null;
      extra?: string;
    },
  ): string {
    const assessmentPart =
      options?.assessmentId != null ? String(options.assessmentId) : 'all';
    const dept =
      options?.filter?.departement?.trim() ||
      options?.filter?.department?.trim() ||
      'all';
    const section = options?.filter?.section?.trim() || 'all';
    const base = `${reportType}:${assessmentPart}:${encodeURIComponent(dept)}:${encodeURIComponent(section)}`;
    return options?.extra ? `${base}:${encodeURIComponent(options.extra)}` : base;
  }

  private async resolveVersion(
    tenantId: number,
    courseId: number,
  ): Promise<string | null> {
    const redis = this.getRedis();
    if (!redis) return null;
    try {
      const [tv, cv] = await redis.mget(
        this.tenantVersionKey(tenantId),
        this.courseVersionKey(tenantId, courseId),
      );
      return `v${tv ?? '0'}-${cv ?? '0'}`;
    } catch {
      return null;
    }
  }

  /**
   * Versioned read-through cache with single-flight deduplication.
   * Fails open to live computation if Redis is unavailable.
   */
  async getOrSet<T>(
    tenantId: number,
    courseId: number,
    scopeKey: string,
    compute: () => Promise<T>,
    ttlSeconds = DEFAULT_REPORT_TTL_SECONDS,
  ): Promise<T> {
    const redis = this.getRedis();
    const version = await this.resolveVersion(tenantId, courseId);
    const cacheKey = version
      ? `reports:${REPORT_CACHE_SCHEMA_VERSION}:${tenantId}:${courseId}:${version}:${scopeKey}`
      : null;

    if (redis && cacheKey) {
      try {
        const cached = await redis.get(cacheKey);
        if (cached != null) {
          return JSON.parse(cached) as T;
        }
      } catch {
        // Fail open to live compute.
      }
    }

    const flightKey =
      cacheKey ?? `live:${tenantId}:${courseId}:${scopeKey}`;
    const existing = this.inFlight.get(flightKey);
    if (existing) {
      return (await existing) as T;
    }

    const promise = (async () => {
      const value = await compute();
      if (redis && cacheKey && value !== undefined) {
        try {
          await redis.set(cacheKey, JSON.stringify(value), 'EX', ttlSeconds);
        } catch {
          // Best-effort write.
        }
      }
      return value;
    })();

    this.inFlight.set(flightKey, promise);
    try {
      return await promise;
    } finally {
      this.inFlight.delete(flightKey);
    }
  }

  async invalidateCourse(
    tenantId: number,
    courseId: number,
    options?: { warm?: boolean },
  ): Promise<void> {
    const redis = this.getRedis();
    if (redis) {
      try {
        await redis.incr(this.courseVersionKey(tenantId, courseId));
      } catch {
        // Fail open.
      }
    }
    if (options?.warm) {
      this.scheduleCourseWarmup(tenantId, courseId);
    }
  }

  async invalidateTenant(tenantId: number): Promise<void> {
    const redis = this.getRedis();
    if (!redis) return;
    try {
      await redis.incr(this.tenantVersionKey(tenantId));
    } catch {
      // Fail open.
    }
  }

  /**
   * Coalesces rapid mutations (e.g. confirming a batch of exam scans) and
   * warms the default course snapshot asynchronously once writes settle.
   */
  scheduleCourseWarmup(tenantId: number, courseId: number): void {
    if (!this.warmupHandler) return;
    const key = `${tenantId}:${courseId}`;
    const prev = this.warmupTimers.get(key);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.warmupTimers.delete(key);
      void this.warmupHandler?.(tenantId, courseId).catch((error: unknown) => {
        this.logger.debug(
          `Course report warm-up skipped for course ${courseId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    }, WARMUP_DEBOUNCE_MS);
    timer.unref?.();
    this.warmupTimers.set(key, timer);
  }
}
