import {
  TOPIC_CONTENT_PARTIAL_SAVE_MIN_MS,
  TOPIC_CONTENT_PARTIAL_SAVE_MIN_PERCENT,
} from '../topic-content.constants';

/**
 * Limits how often streaming generation writes partial JSON to Postgres.
 * Always allow the first save; later saves need enough time or percent gain.
 */
export class PartialSaveThrottle {
  private lastSavedAt = 0;
  private lastSavedPercent = -Infinity;

  constructor(
    private readonly minMs = TOPIC_CONTENT_PARTIAL_SAVE_MIN_MS,
    private readonly minPercent = TOPIC_CONTENT_PARTIAL_SAVE_MIN_PERCENT,
  ) {}

  shouldSave(percent?: number): boolean {
    const now = Date.now();
    if (this.lastSavedAt === 0) {
      this.lastSavedAt = now;
      this.lastSavedPercent =
        typeof percent === 'number' && Number.isFinite(percent) ? percent : 0;
      return true;
    }

    const elapsed = now - this.lastSavedAt;
    const gain =
      typeof percent === 'number' && Number.isFinite(percent)
        ? percent - this.lastSavedPercent
        : 0;

    if (elapsed < this.minMs && gain < this.minPercent) {
      return false;
    }

    this.lastSavedAt = now;
    if (typeof percent === 'number' && Number.isFinite(percent)) {
      this.lastSavedPercent = percent;
    }
    return true;
  }
}
