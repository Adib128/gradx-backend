/** BullMQ queue for legacy (non-SSE) course specification extraction. */
export const COURSE_EXTRACTION_QUEUE = 'course-extraction';

/**
 * Max concurrent legacy extract jobs on this process.
 * Override with COURSE_EXTRACTION_QUEUE_CONCURRENCY (clamped 1–2). Default 1.
 */
export const COURSE_EXTRACTION_QUEUE_CONCURRENCY = Math.max(
  1,
  Math.min(
    2,
    Number(process.env.COURSE_EXTRACTION_QUEUE_CONCURRENCY || 1) || 1,
  ),
);
