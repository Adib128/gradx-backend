import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable, tap } from 'rxjs';
import { ReportsCacheService } from './reports-cache.service';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const REPORT_AFFECTING_PREFIXES = [
  '/courses',
  '/grading',
  '/assessments',
  '/clos',
  '/students',
  '/course-answer-sheets',
];

/**
 * Read-only / export / AI-generation POST endpoints that do NOT modify
 * underlying grades, CLOs, questions, or roster data.
 */
const READ_ONLY_POST_PATTERNS = [
  /\/reports\/course-report-narrative\b/,
  /\/reports\/course-report-pdf\b/,
  /\/reports\/course-report-draft\b/,
  /\/reports\/clo-analysis(?:-stream|-all)?\b/,
  /\/workbook\/preview\b/,
  /\/references\/extract-document\b/,
  /\/references\/embeddings\b/,
  /\/courses\/extract\b/,
  /\/grading\/scans\/\d+\/(?:student-info|verify-student-id)\b/,
];

function parsePositiveInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function normalizePath(rawUrl: string): string {
  const withoutQuery = rawUrl.split('?')[0] ?? rawUrl;
  return withoutQuery.replace(/^\/api(?=\/)/, '');
}

function extractCourseId(
  path: string,
  params: Record<string, unknown> | undefined,
  body: Record<string, unknown> | undefined,
  response: unknown,
): number | null {
  const fromCoursePath = path.match(/^\/courses\/(\d+)(?:\/|$)/);
  if (fromCoursePath) {
    return parsePositiveInt(fromCoursePath[1]);
  }
  const fromParams = parsePositiveInt(params?.courseId);
  if (fromParams) return fromParams;

  const fromBody = parsePositiveInt(body?.courseId);
  if (fromBody) return fromBody;

  if (response && typeof response === 'object') {
    const obj = response as Record<string, unknown>;
    const direct = parsePositiveInt(obj.courseId);
    if (direct) return direct;
    if (obj.data && typeof obj.data === 'object') {
      const nested = parsePositiveInt(
        (obj.data as Record<string, unknown>).courseId,
      );
      if (nested) return nested;
    }
  }
  return null;
}

/**
 * Automatically invalidates Redis course report caches on successful mutations
 * without modifying any service business logic.
 */
@Injectable()
export class ReportsCacheInvalidationInterceptor implements NestInterceptor {
  constructor(private readonly reportsCache: ReportsCacheService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const req = context.switchToHttp().getRequest<{
      method?: string;
      originalUrl?: string;
      url?: string;
      params?: Record<string, unknown>;
      body?: Record<string, unknown>;
      user?: { tenantId?: number };
    }>();

    const method = String(req?.method ?? '').toUpperCase();
    if (!MUTATING_METHODS.has(method)) {
      return next.handle();
    }

    const path = normalizePath(req.originalUrl ?? req.url ?? '');
    const affectsReports = REPORT_AFFECTING_PREFIXES.some(
      (prefix) => path === prefix || path.startsWith(`${prefix}/`),
    );
    if (!affectsReports) {
      return next.handle();
    }

    if (READ_ONLY_POST_PATTERNS.some((pattern) => pattern.test(path))) {
      return next.handle();
    }

    return next.handle().pipe(
      tap((response) => {
        const tenantId = parsePositiveInt(req.user?.tenantId);
        if (!tenantId) return;

        const courseId = extractCourseId(path, req.params, req.body, response);
        const shouldWarm =
          path.startsWith('/grading/') || path.includes('/workbook');

        if (courseId) {
          void this.reportsCache.invalidateCourse(tenantId, courseId, {
            warm: shouldWarm,
          });
        } else {
          void this.reportsCache.invalidateTenant(tenantId);
        }
      }),
    );
  }
}
