/** BullMQ queue for slides / lab / tutorial / quiz generation. */
export const TOPIC_CONTENT_QUEUE = 'topic-content-generation';

/**
 * Max concurrent topic-content jobs on this process.
 * Override with TOPIC_CONTENT_QUEUE_CONCURRENCY (clamped 1–4). Default 2.
 */
export const TOPIC_CONTENT_QUEUE_CONCURRENCY = Math.max(
  1,
  Math.min(
    4,
    Number(process.env.TOPIC_CONTENT_QUEUE_CONCURRENCY || 2) || 2,
  ),
);

/** Min interval between streaming partial DB upserts. */
export const TOPIC_CONTENT_PARTIAL_SAVE_MIN_MS = Math.max(
  500,
  Number(process.env.TOPIC_CONTENT_PARTIAL_SAVE_MIN_MS || 2000) || 2000,
);

/** Min progress gain (%) between streaming partial DB upserts. */
export const TOPIC_CONTENT_PARTIAL_SAVE_MIN_PERCENT = Math.max(
  1,
  Math.min(
    25,
    Number(process.env.TOPIC_CONTENT_PARTIAL_SAVE_MIN_PERCENT || 5) || 5,
  ),
);
