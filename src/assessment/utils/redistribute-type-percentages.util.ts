import { allocateEqualIntegerMarks } from './allocate-question-marks.util';
import {
  lookupAssessmentPlanWeight,
  type AssessmentPlanWeightItem,
} from 'src/course/utils/course-report-scoring.util';

function normalizeTypeKey(value: unknown) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
}

/**
 * Split a course-plan type weight (e.g. Quizzes 30%) evenly across all
 * assessments of that type so the type total stays fixed.
 */
export function computeTypePercentageShares(params: {
  type: string;
  assessmentIds: number[];
  assessmentPlan: unknown;
}): Array<{ id: number; percentage: number }> {
  const { type, assessmentIds } = params;
  if (assessmentIds.length === 0) return [];

  const plan = Array.isArray(params.assessmentPlan)
    ? (params.assessmentPlan as AssessmentPlanWeightItem[])
    : [];
  const typeWeight = lookupAssessmentPlanWeight({ type }, plan);
  if (typeWeight == null || !(typeWeight > 0)) return [];

  const shares = allocateEqualIntegerMarks(typeWeight, assessmentIds.length);
  return assessmentIds.map((id, index) => ({
    id,
    percentage: shares[index] ?? 0,
  }));
}

export function assessmentsMatchType(
  assessmentType: unknown,
  targetType: unknown,
) {
  const left = normalizeTypeKey(assessmentType);
  const right = normalizeTypeKey(targetType);
  return Boolean(left && right && left === right);
}
