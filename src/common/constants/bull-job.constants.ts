import type { JobsOptions } from 'bullmq';

/** Keep recent successes for debugging without unbounded Redis growth. */
export const BULL_REMOVE_ON_COMPLETE = {
  count: 100,
  age: 24 * 60 * 60,
} as const;

/** Keep more failures a bit longer for ops review. */
export const BULL_REMOVE_ON_FAIL = {
  count: 50,
  age: 7 * 24 * 60 * 60,
} as const;

/** Shared retention defaults for generation queues. */
export const BULL_GENERATION_JOB_RETENTION: Pick<
  JobsOptions,
  'removeOnComplete' | 'removeOnFail'
> = {
  removeOnComplete: BULL_REMOVE_ON_COMPLETE,
  removeOnFail: BULL_REMOVE_ON_FAIL,
};
