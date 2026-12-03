/**
 * Split `totalMarks` across `count` questions as equal integers that sum
 * exactly to totalMarks (largest-remainder on the leftover).
 *
 * Examples:
 *   30 marks / 30 questions → [1,1,…,1]
 *   20 marks / 10 questions → [2,2,…,2]
 *   20 marks / 7 questions  → six 3s and one 2
 */
export function allocateEqualIntegerMarks(
  totalMarks: unknown,
  count: number,
): number[] {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  if (n <= 0) return [];

  const total = Math.round(Number(totalMarks));
  if (!Number.isFinite(total) || total <= 0) {
    return Array.from({ length: n }, () => 1);
  }

  const safeTotal = Math.max(0, total);
  const base = Math.floor(safeTotal / n);
  const remainder = safeTotal % n;

  return Array.from({ length: n }, (_, index) => base + (index < remainder ? 1 : 0));
}

/** First positive numeric totalMarks from assessment / header / DTO fields. */
export function resolvePositiveTotalMarks(
  ...candidates: unknown[]
): number | undefined {
  for (const candidate of candidates) {
    if (candidate == null || candidate === '') continue;
    const value = Number(candidate);
    if (Number.isFinite(value) && value > 0) return Math.round(value);
  }
  return undefined;
}
