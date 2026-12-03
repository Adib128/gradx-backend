/** BullMQ queue for assessment question generation. */
export const ASSESSMENT_QUEUE = 'assessment-generation';

/**
 * Max concurrent assessment-generation jobs on this process.
 * Override with ASSESSMENT_QUEUE_CONCURRENCY (clamped 1–4). Default 2.
 */
export const ASSESSMENT_QUEUE_CONCURRENCY = Math.max(
  1,
  Math.min(4, Number(process.env.ASSESSMENT_QUEUE_CONCURRENCY || 2) || 2),
);

/**
 * Max in-flight LLM calls for questions inside one assessment job.
 * Set to 1 to restore serial generation (kill switch).
 * Override with ASSESSMENT_QUESTION_CONCURRENCY (clamped 1–3). Default 2.
 */
export const ASSESSMENT_QUESTION_CONCURRENCY = Math.max(
  1,
  Math.min(
    3,
    Number(process.env.ASSESSMENT_QUESTION_CONCURRENCY || 2) || 2,
  ),
);
