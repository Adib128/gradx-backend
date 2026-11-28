import { orderQuestionsForSheet } from 'src/grading/answer-sheet-layout';

export const DEFAULT_PASS_RATE_PERCENT = 70;

export type GradeBand = {
  grade: string;
  min: number;
  max: number;
  markRange: string;
  gpa: number;
};

/** Default letter-grade intervals (editable per course via `gradeBands`). */
export const GRADE_BANDS: GradeBand[] = [
  { grade: 'A+', min: 90, max: 100, markRange: '90-100', gpa: 4.0 },
  { grade: 'A', min: 85, max: 89, markRange: '85-89', gpa: 3.75 },
  { grade: 'B+', min: 80, max: 84, markRange: '80-84', gpa: 3.5 },
  { grade: 'B', min: 75, max: 79, markRange: '75-79', gpa: 3.0 },
  { grade: 'C+', min: 70, max: 74, markRange: '70-74', gpa: 2.5 },
  { grade: 'F', min: 0, max: 69, markRange: '0-69', gpa: 0 },
];

export const round1 = (value: number) => Math.round(value * 10) / 10;
export const round2 = (value: number) => Math.round(value * 100) / 100;

export function resolvePassRate(passRate: number | null | undefined) {
  return Number.isFinite(passRate) && (passRate as number) >= 0
    ? (passRate as number)
    : DEFAULT_PASS_RATE_PERCENT;
}

function clampMark(value: number) {
  return Math.min(100, Math.max(0, Math.round(value)));
}

/**
 * Normalize course-stored grade intervals. Falls back to defaults when empty
 * or invalid. Sorted high→low by min; `markRange` is always regenerated.
 */
export function resolveGradeBands(raw: unknown): GradeBand[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return GRADE_BANDS.map((band) => ({ ...band }));
  }

  const parsed: GradeBand[] = [];
  for (const row of raw) {
    if (!row || typeof row !== 'object') continue;
    const record = row as Record<string, unknown>;
    const grade = String(record.grade ?? '').trim();
    const min = Number(record.min);
    const max = Number(record.max);
    const gpa = Number(record.gpa);
    if (!grade || !Number.isFinite(min) || !Number.isFinite(max)) continue;
    const lo = clampMark(Math.min(min, max));
    const hi = clampMark(Math.max(min, max));
    parsed.push({
      grade,
      min: lo,
      max: hi,
      markRange: `${lo}-${hi}`,
      gpa: Number.isFinite(gpa) ? Math.max(0, Math.round(gpa * 100) / 100) : 0,
    });
  }

  if (parsed.length < 2) {
    return GRADE_BANDS.map((band) => ({ ...band }));
  }

  parsed.sort((a, b) => b.min - a.min || b.max - a.max);
  return parsed;
}

/** Persistable copy of grade bands (JSON column). */
export function serializeGradeBands(raw: unknown): GradeBand[] {
  return resolveGradeBands(raw);
}

/** Grades and pass/fail are decided on the course total rounded to the nearest whole mark. */
export function scoreToGradeBand(
  score: number,
  bands: GradeBand[] = GRADE_BANDS,
): GradeBand {
  const list = bands.length > 0 ? bands : GRADE_BANDS;
  const rounded = Math.round(score);
  return (
    list.find((band) => rounded >= band.min && rounded <= band.max) ??
    list[list.length - 1]
  );
}

export function isPassingTotal(total: number, passRatePercent: number) {
  return Math.round(total) >= passRatePercent;
}

export type RosterStudent = { id: number; studentId: string | null };

export const rosterKey = (student: RosterStudent) =>
  student.studentId || `student-${student.id}`;

export type ReportScanRow = {
  id: number;
  assessmentId: number;
  score: number | null;
  maxScore: number | null;
  studentId: number | null;
  matchedStudentCode: string | null;
  detectedStudentId: string | null;
  decodedFormId: number | null;
  questionDetails: unknown;
};

export type SelectedScan = {
  studentKey: string;
  assessmentId: number;
  score: number;
  maxScore: number;
  decodedFormId: number | null;
  questionDetails: Array<Record<string, unknown>>;
};

/**
 * One result per student per assessment. `scans` must be confirmed scans
 * ordered newest-confirmed first; the first scan seen for a student wins.
 * With a roster, scans that do not belong to an enrolled student are dropped.
 */
export function selectStudentScans(
  scans: ReportScanRow[],
  roster: RosterStudent[],
): SelectedScan[] {
  const keyById = new Map(roster.map((student) => [student.id, rosterKey(student)]));
  const rosterKeys = new Set(keyById.values());
  const seen = new Set<string>();
  const selected: SelectedScan[] = [];

  for (const scan of scans) {
    const score = Number(scan.score);
    const maxScore = Number(scan.maxScore);
    if (!Number.isFinite(score) || !Number.isFinite(maxScore) || maxScore <= 0) {
      continue;
    }

    const code = (scan.matchedStudentCode ?? scan.detectedStudentId ?? '').trim();
    let studentKey: string | null = null;
    if (scan.studentId != null && keyById.has(scan.studentId)) {
      studentKey = keyById.get(scan.studentId)!;
    } else if (rosterKeys.size > 0) {
      studentKey = code && rosterKeys.has(code) ? code : null;
    } else {
      studentKey =
        code || (scan.studentId != null ? `student-${scan.studentId}` : `scan-${scan.id}`);
    }
    if (!studentKey) continue;

    const dedupeKey = `${studentKey}|${scan.assessmentId}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    selected.push({
      studentKey,
      assessmentId: scan.assessmentId,
      score,
      maxScore,
      decodedFormId: scan.decodedFormId,
      questionDetails: Array.isArray(scan.questionDetails)
        ? (scan.questionDetails as Array<Record<string, unknown>>)
        : [],
    });
  }

  return selected;
}

/**
 * Assessment maximum shown in reports: the assessment's total marks when set,
 * otherwise the highest scan maximum.
 */
export function resolveAssessmentMax(
  totalMarks: number | null | undefined,
  scanMaxes: number[],
) {
  if (Number.isFinite(totalMarks) && (totalMarks as number) > 0) {
    return totalMarks as number;
  }
  return scanMaxes.length > 0 ? Math.max(...scanMaxes) : 0;
}

/** Scan score re-expressed on the assessment's maximum (e.g. 45/50 → 90/100). */
export function scaleScanScore(scan: SelectedScan, assessmentMax: number) {
  return assessmentMax > 0 ? (scan.score / scan.maxScore) * assessmentMax : scan.score;
}

export type AssessmentPlanWeightItem = {
  type?: string | null;
  title?: string | null;
  activity?: string | null;
  percentage?: number | null;
  score?: number | null;
};

const hasPercentage = (value: unknown): value is number =>
  value != null && Number.isFinite(Number(value)) && Number(value) >= 0;

function normalizeTypeKey(value: unknown) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
}

/** Weight % from the course assessment plan for a given assessment type/title. */
export function lookupAssessmentPlanWeight(
  assessment: { type?: string | null; title?: string | null },
  assessmentPlan?: AssessmentPlanWeightItem[] | null,
): number | null {
  if (!Array.isArray(assessmentPlan) || assessmentPlan.length === 0) return null;

  const typeKey = normalizeTypeKey(assessment.type);
  const titleKey = normalizeTypeKey(assessment.title);

  const planWeight = (item: AssessmentPlanWeightItem) => {
    const raw = item.percentage ?? item.score;
    return hasPercentage(raw) ? Number(raw) : null;
  };

  // Prefer exact type match (dynamic type labels from course-spec).
  if (typeKey) {
    const byType = assessmentPlan.filter(
      (item) => normalizeTypeKey(item.type) === typeKey,
    );
    const weights = byType.map(planWeight).filter((v): v is number => v != null);
    if (weights.length === 1) return weights[0];
    if (weights.length > 1 && new Set(weights).size === 1) return weights[0];
  }

  // Fall back to title / activity match against plan rows.
  if (titleKey) {
    const byTitle = assessmentPlan.find((item) => {
      const planTitle = normalizeTypeKey(item.title || item.activity);
      return (
        planTitle &&
        (planTitle === titleKey ||
          titleKey.includes(planTitle) ||
          planTitle.includes(titleKey))
      );
    });
    const weight = byTitle ? planWeight(byTitle) : null;
    if (weight != null) return weight;
  }

  // Last resort: plan type appears inside assessment title (e.g. "MID 1" vs "Midterm Exam-I").
  if (titleKey || typeKey) {
    for (const item of assessmentPlan) {
      const planType = normalizeTypeKey(item.type || item.title || item.activity);
      if (!planType) continue;
      if (
        (typeKey && (typeKey.includes(planType) || planType.includes(typeKey))) ||
        (titleKey && (titleKey.includes(planType) || planType.includes(titleKey)))
      ) {
        const weight = planWeight(item);
        if (weight != null) return weight;
      }
    }
  }

  return null;
}

/**
 * Explicit `percentage` wins, then assessment-plan type weight. Assessments
 * without either share the weight left over from 100% equally. When explicit
 * weights exceed 100% and every assessment of a type carries the same value,
 * that value is treated as the type's shared weight (two quizzes stored as
 * 10 → 5 each).
 */
export function resolveAssessmentWeights(
  assessments: Array<{
    id: number;
    type: string;
    percentage: number | null;
    title?: string | null;
  }>,
  assessmentPlan?: AssessmentPlanWeightItem[] | null,
) {
  const weights = new Map<number, number>();
  const enriched = assessments.map((assessment) => {
    if (hasPercentage(assessment.percentage)) {
      return { ...assessment, percentage: Number(assessment.percentage) };
    }
    const fromPlan = lookupAssessmentPlanWeight(assessment, assessmentPlan);
    return {
      ...assessment,
      percentage: fromPlan,
    };
  });

  const withPercentage = enriched.filter((a) => hasPercentage(a.percentage));
  const withoutPercentage = enriched.filter((a) => !hasPercentage(a.percentage));

  for (const assessment of withPercentage) {
    weights.set(assessment.id, Number(assessment.percentage));
  }

  if (withoutPercentage.length > 0) {
    const assigned = withPercentage.reduce((sum, a) => sum + Number(a.percentage), 0);
    const share =
      withoutPercentage.length > 0
        ? Math.max(0, 100 - assigned) / withoutPercentage.length
        : 0;
    for (const assessment of withoutPercentage) {
      weights.set(assessment.id, share);
    }
  }

  const totalWeight = Array.from(weights.values()).reduce((sum, value) => sum + value, 0);
  if (totalWeight > 100.01) {
    const byType = new Map<string, typeof enriched>();
    for (const assessment of enriched) {
      const type = String(assessment.type || 'Assessment');
      byType.set(type, [...(byType.get(type) ?? []), assessment]);
    }
    for (const group of byType.values()) {
      if (group.length < 2) continue;
      const explicit = group
        .map((assessment) => weights.get(assessment.id) ?? 0)
        .filter((value) => value > 0);
      if (explicit.length !== group.length) continue;
      if (new Set(explicit).size === 1) {
        for (const assessment of group) {
          weights.set(assessment.id, explicit[0] / group.length);
        }
      }
    }
  }

  return weights;
}

/** Real course weights (assessment % / assessment-plan type %), never forced to 100. */
export function resolveCourseWeights(
  assessments: Array<{
    id: number;
    type: string;
    percentage: number | null;
    title?: string | null;
  }>,
  assessmentPlan?: AssessmentPlanWeightItem[] | null,
) {
  return resolveAssessmentWeights(assessments, assessmentPlan);
}

/**
 * Scoring weights. A single assessment in scope counts for the whole 100% so
 * student totals read as that assessment's percent score. Prefer
 * `resolveCourseWeights` for the Weight % column in reports.
 */
export function resolveScopedWeights(
  assessments: Array<{
    id: number;
    type: string;
    percentage: number | null;
    title?: string | null;
  }>,
  assessmentId?: number,
  assessmentPlan?: AssessmentPlanWeightItem[] | null,
) {
  if (assessmentId) {
    return new Map(assessments.map((assessment) => [assessment.id, 100]));
  }
  return resolveAssessmentWeights(assessments, assessmentPlan);
}

/**
 * Student weighted average out of 100 across graded assessments:
 *   Σ (scan score / scan max × 100 × weight) / Σ weight
 * When all 100% of assessments are graded this equals the full course total;
 * when only a subset is graded (e.g. a 20% mid-term), a 20/20 student scores
 * 100 instead of 20.
 */
export function computeStudentTotals(
  scans: SelectedScan[],
  weights: Map<number, number>,
) {
  const acc = new Map<string, { weightedSum: number; weightSum: number }>();
  for (const scan of scans) {
    const weight = weights.get(scan.assessmentId) ?? 0;
    if (weight <= 0) continue;
    const percent = (scan.score / scan.maxScore) * 100;
    const entry = acc.get(scan.studentKey) ?? { weightedSum: 0, weightSum: 0 };
    entry.weightedSum += percent * weight;
    entry.weightSum += weight;
    acc.set(scan.studentKey, entry);
  }
  return new Map(
    Array.from(acc.entries()).map(([key, { weightedSum, weightSum }]) => [
      key,
      weightSum > 0 ? round1(weightedSum / weightSum) : 0,
    ]),
  );
}

type QuestionRow = {
  id: number;
  type: string | null;
  points: number;
  topicId: number | null;
  questionClos: Array<{ cloId: number }>;
};

export type CloScoringAssessment = {
  id: number;
  title: string;
  questions: QuestionRow[];
  assessmentVersions: Array<{ versionQuestions: Array<{ question: QuestionRow }> }>;
};

type CloQuestion = { id: number; type: string | null; points: number; cloIds: number[] };

export type AssessmentSource = {
  assessmentId: number;
  title: string;
  cloMarks: number;
  questionNumbers: number[];
};

const ASSESSMENT_METHOD_KEYWORDS = [
  'midterm',
  'final',
  'quiz',
  'lab',
  'project',
  'exam',
  'assignment',
];

export function assessmentMatchesMethod(assessmentTitle: string, method: string) {
  const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
  const title = normalize(assessmentTitle);
  const methodText = normalize(method);
  if (!title || !methodText) return false;
  if (title.includes(methodText) || methodText.includes(title)) return true;
  const compactTitle = title.replace(/s$/g, '');
  const compactMethod = methodText.replace(/s$/g, '');
  if (compactTitle.includes(compactMethod) || compactMethod.includes(compactTitle)) {
    return true;
  }
  const titleKeys = ASSESSMENT_METHOD_KEYWORDS.filter((key) => title.includes(key));
  const methodKeys = ASSESSMENT_METHOD_KEYWORDS.filter((key) => methodText.includes(key));
  return titleKeys.some((key) => methodKeys.includes(key));
}

/**
 * Marks earned on one question, in that question's own points.
 *
 * Stored earnedPoints are used as-is when they are already on the question's
 * scale. Otherwise a fully correct answer is worth the question's exact
 * points and a wrong answer is 0. Partial credit keeps the same fraction of
 * those points. No assessment weight and no rescaling to the exam total.
 */
export function earnedQuestionMark(
  detail: { earnedPoints?: unknown; maxPoints?: unknown; isCorrect?: unknown },
  questionPoints: number,
) {
  const points = questionPoints > 0 ? questionPoints : 0;
  if (points <= 0) return 0;

  const earnedPts = Number(detail.earnedPoints);
  const maxPts = Number(detail.maxPoints);
  const hasEarned = Number.isFinite(earnedPts);
  const hasMax = Number.isFinite(maxPts) && maxPts > 0;

  if (hasEarned && (!hasMax || Math.abs(maxPts - points) <= 1e-6)) {
    return Math.max(0, Math.min(points, earnedPts));
  }
  if (hasEarned && hasMax) {
    if (earnedPts <= 0) return 0;
    if (earnedPts + 1e-9 >= maxPts) return points;
    return (earnedPts / maxPts) * points;
  }
  return detail.isCorrect === true ? points : 0;
}

/**
 * CLO marks on the raw question-marks scale (plain sums only).
 *
 * Each question is linked to one CLO. For that CLO:
 *   T = Σ question.points   (exact marks of its questions)
 *   S = Σ earnedQuestionMark (the student's marks on those questions)
 * No assessment-weight scaling, no percent-of-max, no splitting across CLOs.
 * Scans without per-question details contribute nothing on this path.
 * If no question–CLO links exist at all, assessments fall back to CLO
 * assessment-method matching (weight-based).
 */
export function computeCloScores(options: {
  clos: Array<{ id: number; assessmentMethods: string[] }>;
  topics: Array<{ id: number; topicClos: Array<{ cloId: number }> }>;
  assessments: CloScoringAssessment[];
  weights: Map<number, number>;
  scans: SelectedScan[];
}) {
  const courseCloIds = new Set(options.clos.map((clo) => clo.id));
  const topicCloMap = new Map(
    options.topics.map((topic) => [topic.id, topic.topicClos.map((link) => link.cloId)]),
  );
  /** One CLO per question: explicit question link, else the topic's first CLO. */
  const primaryCloId = (row: QuestionRow): number | null => {
    const linked = row.questionClos
      .map((link) => link.cloId)
      .filter((id) => courseCloIds.has(id));
    if (linked.length > 0) return linked[0];
    if (row.topicId == null) return null;
    const fromTopic = (topicCloMap.get(row.topicId) ?? []).filter((id) =>
      courseCloIds.has(id),
    );
    return fromTopic[0] ?? null;
  };
  const toQuestion = (row: QuestionRow): CloQuestion => {
    const cloId = primaryCloId(row);
    return {
      id: row.id,
      type: row.type,
      points: row.points > 0 ? row.points : 1,
      cloIds: cloId != null ? [cloId] : [],
    };
  };

  const cloTotals = new Map<number, number>(options.clos.map((clo) => [clo.id, 0]));
  const cloSources = new Map<number, AssessmentSource[]>(
    options.clos.map((clo) => [clo.id, []]),
  );
  const studentCloScores = new Map<number, Map<string, number>>(
    options.clos.map((clo) => [clo.id, new Map()]),
  );
  const addStudentScore = (cloId: number, studentKey: string, amount: number) => {
    const scores = studentCloScores.get(cloId);
    if (!scores || amount <= 0) return;
    scores.set(studentKey, (scores.get(studentKey) ?? 0) + amount);
  };

  const models = new Map(
    options.assessments.map((assessment) => {
      const versions = assessment.assessmentVersions
        .filter((version) => version.versionQuestions.length > 0)
        .map((version) =>
          orderQuestionsForSheet(version.versionQuestions.map((vq) => toQuestion(vq.question))),
        );
      const master = versions[0] ?? orderQuestionsForSheet(assessment.questions.map(toQuestion));
      const byId = new Map<number, CloQuestion>();
      for (const question of [...master, ...versions.flat()]) byId.set(question.id, question);
      const pointsTotal = master.reduce((sum, question) => sum + question.points, 0);
      return [assessment.id, { assessment, versions, master, byId, pointsTotal }] as const;
    }),
  );

  for (const { assessment, master } of models.values()) {
    const perClo = new Map<number, { marks: number; questionNumbers: number[] }>();
    master.forEach((question, index) => {
      const cloId = question.cloIds[0];
      if (cloId == null || question.points <= 0) return;
      cloTotals.set(cloId, (cloTotals.get(cloId) ?? 0) + question.points);
      const entry = perClo.get(cloId) ?? { marks: 0, questionNumbers: [] };
      entry.marks += question.points;
      entry.questionNumbers.push(index + 1);
      perClo.set(cloId, entry);
    });
    for (const [cloId, info] of perClo.entries()) {
      cloSources.get(cloId)?.push({
        assessmentId: assessment.id,
        title: assessment.title,
        cloMarks: round2(info.marks),
        questionNumbers: info.questionNumbers,
      });
    }
  }

  const usesQuestionLinks = Array.from(cloTotals.values()).some((value) => value > 0);

  if (usesQuestionLinks) {
    for (const scan of options.scans) {
      const model = models.get(scan.assessmentId);
      if (!model || scan.questionDetails.length === 0) continue;

      for (const detail of scan.questionDetails) {
        const questionId = Number(detail.questionId);
        let question = Number.isInteger(questionId) ? model.byId.get(questionId) : undefined;
        if (!question) {
          const versionNumber = Number(detail.versionNumber ?? scan.decodedFormId ?? 1);
          const sheet =
            (Number.isInteger(versionNumber) && versionNumber > 0
              ? model.versions[versionNumber - 1]
              : undefined) ?? model.master;
          question = sheet[Number(detail.question) - 1];
        }
        const cloId = question?.cloIds[0];
        if (cloId == null || !question) continue;

        addStudentScore(cloId, scan.studentKey, earnedQuestionMark(detail, question.points));
      }
    }
  } else {
    for (const { assessment } of models.values()) {
      const weight = options.weights.get(assessment.id) ?? 0;
      if (weight <= 0) continue;
      const matched = options.clos.filter((clo) =>
        (clo.assessmentMethods || []).some((method) =>
          assessmentMatchesMethod(assessment.title, method),
        ),
      );
      if (matched.length === 0) continue;
      const share = weight / matched.length;
      for (const clo of matched) {
        cloTotals.set(clo.id, (cloTotals.get(clo.id) ?? 0) + share);
        cloSources.get(clo.id)?.push({
          assessmentId: assessment.id,
          title: assessment.title,
          cloMarks: round2(share),
          questionNumbers: [],
        });
      }
      for (const scan of options.scans) {
        if (scan.assessmentId !== assessment.id) continue;
        if (scan.questionDetails.length > 0) {
          // Without question–CLO links we cannot attribute raw marks; skip.
          continue;
        }
        const fraction = Math.min(1, Math.max(0, scan.score / scan.maxScore));
        for (const clo of matched) addStudentScore(clo.id, scan.studentKey, share * fraction);
      }
    }
  }

  return { cloTotals, cloSources, studentCloScores };
}
