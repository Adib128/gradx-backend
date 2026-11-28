import { Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import type { Response } from 'express';
import { PrismaService } from 'prisma/prisma.service';
import { CourseAIService } from './course-ai.service';
import { ReportsCacheService } from 'src/common/cache/reports-cache.service';
import { Prisma } from 'generated/prisma/client';
import { runWithAiContext } from 'src/common/helpers/openrouter-chat.helper';
import {
  GRADE_BANDS,
  computeCloScores,
  computeStudentTotals,
  isPassingTotal,
  resolveAssessmentMax,
  resolveGradeBands,
  resolvePassRate,
  resolveCourseWeights,
  resolveScopedWeights,
  type AssessmentPlanWeightItem,
  rosterKey,
  round1,
  round2,
  scaleScanScore,
  scoreToGradeBand,
  selectStudentScans,
  type RosterStudent,
  type SelectedScan,
} from './utils/course-report-scoring.util';
import {
  buildAchievementComment,
  cloCategoryGroup,
  filterStudentsByReportFilter,
  normalizeReportLanguage,
  normalizeReportStudentFilter,
  orderSections,
  sectionKeyOf,
  type ReportLanguage,
  type ReportStudentFilter,
} from './utils/course-report-document.util';

const QUESTION_SELECT = {
  id: true,
  type: true,
  points: true,
  topicId: true,
  questionClos: { select: { cloId: true } },
} satisfies Prisma.QuestionSelect;

const CLO_ASSESSMENT_SELECT = {
  id: true,
  title: true,
  type: true,
  totalMarks: true,
  percentage: true,
  questions: { orderBy: { id: 'asc' }, select: QUESTION_SELECT },
  assessmentVersions: {
    orderBy: { id: 'asc' },
    select: {
      versionQuestions: {
        orderBy: { order: 'asc' },
        select: { question: { select: QUESTION_SELECT } },
      },
    },
  },
} satisfies Prisma.AssessmentSelect;

const TOPIC_CLO_SELECT = {
  select: { id: true, topicClos: { select: { cloId: true } } },
} as const;

@Injectable()
export class CourseReportsService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly courseAIService: CourseAIService,
    private readonly reportsCache: ReportsCacheService,
  ) {}

  onModuleInit() {
    this.reportsCache.registerWarmupHandler((tenantId, courseId) =>
      this.warmCourseSnapshot(tenantId, courseId),
    );
  }

  /**
   * Pre-warms the shared raw snapshot + default report views in Redis
   * after grading/workbook writes settle.
   */
  async warmCourseSnapshot(tenantId: number, courseId: number): Promise<void> {
    const [course, assessments] = await Promise.all([
      this.loadCloCourse(tenantId, courseId),
      this.loadCloAssessments(tenantId, courseId),
    ]);
    await this.loadStudentScans(
      tenantId,
      assessments.map((assessment) => assessment.id),
      course.students,
      courseId,
    );
  }

  private formatAssessmentSourcesSummary(
    sources: Array<{
      title: string;
      cloMarks: number;
      questionNumbers: number[];
    }>,
  ) {
    if (!sources.length) {
      return 'Assessment sources for this CLO are not linked yet.';
    }

    const parts = sources.map((source) => {
      const questions = (source.questionNumbers ?? []).filter((n) =>
        Number.isFinite(n),
      );
      if (questions.length === 1) {
        return `Question ${questions[0]} on the ${source.title}`;
      }
      if (questions.length > 1) {
        return `Questions ${questions.join(', ')} on the ${source.title}`;
      }
      return source.title;
    });

    if (parts.length === 1) {
      return `This CLO is primarily assessed by ${parts[0]}.`;
    }

    return `This CLO is assessed by ${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}.`;
  }

  async getOrGenerateAllCloAnalysis(
    tenantId: number,
    courseId: number,
    options: { force?: boolean; userId?: number } = {},
  ) {
    const report = await this.getCloAchievementReport(tenantId, courseId);
    if (!report.rows.length) {
      throw new NotFoundException('No CLO data available for analysis.');
    }

    const closPayload = report.rows.map((row) => ({
      cloId: row.id,
      code: row.code,
      description: row.description,
      achievementRate: row.achievementRate,
      thresholdScore: row.thresholdScore,
      maxScore: row.maxScore,
      studentsMet: row.studentsMet,
      totalStudents: row.totalStudents,
      avgScore: row.avgScore,
      avgScoreLabel: row.avgScoreLabel,
      avgPercent: row.avgPercent,
      achieved: row.achieved,
      statusLabel: row.statusLabel,
      hasGradingData: row.hasGradingData,
      assessmentSourcesSummary: this.formatAssessmentSourcesSummary(
        row.assessmentSources ?? [],
      ),
    }));

    const fingerprint = this.courseAIService.buildCloAnalysisFingerprint(
      report.thresholdPercent,
      closPayload,
    );

    const course = await this.prisma.course.findFirst({
      where: { id: courseId, tenantId },
      select: { cloAnalysisCache: true },
    });

    if (!course) {
      throw new NotFoundException('Course not found.');
    }

    const cached = course.cloAnalysisCache as
      | {
          fingerprint?: string;
          generatedAt?: string;
          overview?: { title: string; paragraphs: string[] };
          analyses?: Array<{
            cloId: number;
            code: string;
            title: string;
            paragraphs: string[];
            highlightPercent: number;
          }>;
        }
      | null;

    if (
      !options.force &&
      cached?.fingerprint === fingerprint &&
      cached.overview &&
      Array.isArray(cached.analyses) &&
      cached.analyses.length > 0
    ) {
      return {
        ...cached,
        cached: true,
        fingerprint,
      };
    }

    const generated = await runWithAiContext(
      {
        userId: options.userId,
        tenantId,
        purpose: 'clo_analysis_all',
      },
      () =>
        this.courseAIService.analyzeAllCloAchievements({
          passRatePercent: report.thresholdPercent,
          clos: closPayload,
        }),
    );

    const result = {
      fingerprint,
      generatedAt: new Date().toISOString(),
      overview: generated.overview,
      analyses: generated.analyses,
      cached: false,
    };

    await this.prisma.course.update({
      where: { id: courseId },
      data: {
        cloAnalysisCache: result as unknown as Prisma.InputJsonValue,
      },
    });

    return result;
  }

  /**
   * Teacher-confirmed scans only, newest confirmation first, reduced to one
   * result per student per assessment.
   */
  private async loadStudentScans(
    tenantId: number,
    assessmentIds: number[],
    roster: RosterStudent[],
    courseId?: number,
  ): Promise<SelectedScan[]> {
    if (assessmentIds.length === 0) return [];
    const fetchRawScans = async () => {
      const scans = await this.prisma.gradingScan.findMany({
        where: {
          tenantId,
          assessmentId: { in: assessmentIds },
          status: 'COMPLETED',
          confirmedAt: { not: null },
        },
        select: {
          id: true,
          assessmentId: true,
          score: true,
          maxScore: true,
          studentId: true,
          matchedStudentCode: true,
          detectedStudentId: true,
          decodedFormId: true,
          questionDetails: true,
        },
        orderBy: [{ confirmedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      });
      return scans
        .filter((scan) => scan.assessmentId != null)
        .map((scan) => ({
          ...scan,
          assessmentId: scan.assessmentId as number,
        }));
    };

    const rawScans =
      courseId != null
        ? await this.reportsCache.getOrSet(
            tenantId,
            courseId,
            `snapshot:raw-scans:${[...assessmentIds].sort((a, b) => a - b).join(',')}`,
            fetchRawScans,
          )
        : await fetchRawScans();

    return selectStudentScans(rawScans, roster);
  }

  private async loadCloCourse(tenantId: number, courseId: number) {
    return this.reportsCache.getOrSet(
      tenantId,
      courseId,
      'snapshot:clo-course',
      async () => {
        const course = await this.prisma.course.findFirst({
          where: { id: courseId, tenantId },
          select: {
            id: true,
            passRate: true,
            gradeBands: true,
            assessmentPlan: true,
            clos: {
              orderBy: { id: 'asc' },
              select: {
                id: true,
                code: true,
                category: true,
                programCLOCode: true,
                description: true,
                assessmentMethods: true,
              },
            },
            students: {
              select: {
                id: true,
                studentId: true,
                name: true,
                section: true,
                departement: true,
              },
              orderBy: { studentId: 'asc' },
            },
            topics: TOPIC_CLO_SELECT,
          },
        });
        if (!course) {
          throw new NotFoundException('Course not found.');
        }
        return course;
      },
    );
  }

  private withFilteredRoster<
    T extends {
      students: Array<{
        id: number;
        studentId: string;
        section?: string | null;
        departement?: string | null;
      }>;
    },
  >(course: T, filter?: ReportStudentFilter | null): T {
    if (!filter) return course;
    return {
      ...course,
      students: filterStudentsByReportFilter(course.students, filter),
    };
  }

  private assessmentPlanItems(
    assessmentPlan: unknown,
  ): AssessmentPlanWeightItem[] | null {
    return Array.isArray(assessmentPlan)
      ? (assessmentPlan as AssessmentPlanWeightItem[])
      : null;
  }

  private loadCloAssessments(tenantId: number, courseId: number, assessmentId?: number) {
    return this.reportsCache.getOrSet(
      tenantId,
      courseId,
      `snapshot:clo-assessments:${assessmentId ?? 'all'}`,
      () =>
        this.prisma.assessment.findMany({
          where: {
            courseId,
            tenantId,
            ...(assessmentId ? { id: assessmentId } : {}),
          },
          select: CLO_ASSESSMENT_SELECT,
        }),
    );
  }

  async getCloAchievementReport(
    tenantId: number,
    courseId: number,
    assessmentId?: number,
    filter?: ReportStudentFilter,
  ) {
    return this.reportsCache.getOrSet(
      tenantId,
      courseId,
      this.reportsCache.buildScopeKey('clo-achievement', {
        assessmentId,
        filter,
      }),
      async () =>
        (await this.buildCloAchievement(tenantId, courseId, assessmentId, filter))
          .report,
    );
  }

  /**
   * Per-student CLO marks behind the achievement report: one row per assessed
   * student with the marks earned in every CLO, plus the per-CLO achievement
   * target and the achieved / not achieved counts (same scope as the report).
   */
  async getCloStudentDetailsReport(
    tenantId: number,
    courseId: number,
    assessmentId?: number,
    filter?: ReportStudentFilter,
  ) {
    return this.reportsCache.getOrSet(
      tenantId,
      courseId,
      this.reportsCache.buildScopeKey('clo-student-details', {
        assessmentId,
        filter,
      }),
      () =>
        this.computeCloStudentDetailsReport(
          tenantId,
          courseId,
          assessmentId,
          filter,
        ),
    );
  }

  private async computeCloStudentDetailsReport(
    tenantId: number,
    courseId: number,
    assessmentId?: number,
    filter?: ReportStudentFilter,
  ) {
    const { report, course, assessedKeys, studentCloScores } =
      await this.buildCloAchievement(tenantId, courseId, assessmentId, filter);

    const clos = report.rows.map((row) => ({
      id: row.id,
      code: row.code,
      maxScore: row.maxScore,
      thresholdScore: row.thresholdScore,
      studentsMet: row.studentsMet,
      studentsNotMet: row.hasGradingData ? row.totalStudents - row.studentsMet : 0,
      totalStudents: row.totalStudents,
      achievementRate: row.achievementRate,
      notAchievedRate:
        row.achievementRate != null ? round2(100 - row.achievementRate) : null,
      hasGradingData: row.hasGradingData,
    }));

    // Rostered students first (by student id), then scanned students that are
    // not enrolled in the course, identified by their scanned ID code.
    const rosterByKey = new Map(
      course.students.map((student) => [rosterKey(student), student]),
    );
    const unmatchedKeys = assessedKeys.filter((key) => !rosterByKey.has(key));
    const knownCodes = unmatchedKeys.filter(
      (key) => !key.startsWith('scan-') && !key.startsWith('student-'),
    );
    const knownStudents = knownCodes.length
      ? await this.prisma.student.findMany({
          where: { studentId: { in: knownCodes } },
          select: { studentId: true, name: true },
        })
      : [];
    const nameByCode = new Map(knownStudents.map((row) => [row.studentId, row.name]));

    const assessed = new Set(assessedKeys);
    const ordered = [
      ...course.students.filter((student) => assessed.has(rosterKey(student))).map((student) => ({
        key: rosterKey(student),
        studentId: student.studentId as string | null,
        name: student.name as string | null,
      })),
      ...[...unmatchedKeys].sort().map((key) => ({
        key,
        studentId: knownCodes.includes(key) ? key : null,
        name: nameByCode.get(key) ?? null,
      })),
    ];
    const students = ordered.map((entry, index) => {
      const scores = clos.map((clo) =>
        round2(studentCloScores.get(clo.id)?.get(entry.key) ?? 0),
      );
      return {
        index: index + 1,
        studentId: entry.studentId,
        name: entry.name,
        scores,
        total: round2(scores.reduce((sum, score) => sum + score, 0)),
      };
    });

    return {
      thresholdPercent: report.thresholdPercent,
      clos,
      students,
      totalMax: round2(clos.reduce((sum, clo) => sum + clo.maxScore, 0)),
      hasGradingData: report.hasGradingData,
    };
  }

  /**
   * Streams (SSE) a plain-text AI analysis of the CLO report in the requested
   * language. Events: `delta` {text}, `done` {text}, `error` {message}.
   */
  async streamCloAnalysis(
    tenantId: number,
    courseId: number,
    options: {
      assessmentId?: number;
      language: 'en' | 'ar';
      userId?: number;
      section?: string;
      departement?: string;
      department?: string;
    },
    res: Response,
  ): Promise<void> {
    const filter = normalizeReportStudentFilter(options);
    // Validate before opening the stream so failures are normal HTTP errors.
    const report = await this.getCloAchievementReport(
      tenantId,
      courseId,
      options.assessmentId,
      filter,
    );
    if (!report.rows.length) {
      throw new NotFoundException('No CLO data available for analysis.');
    }
    const scopeTitle = options.assessmentId
      ? ((
          await this.prisma.assessment.findFirst({
            where: { id: options.assessmentId, courseId, tenantId },
            select: { title: true },
          })
        )?.title ?? null)
      : null;

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof (res as any).flushHeaders === 'function') {
      (res as any).flushHeaders();
    }

    const controller = new AbortController();
    let closed = false;
    res.on('close', () => {
      closed = true;
      controller.abort();
    });
    const emit = (event: string, data: unknown) => {
      if (closed || res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const payload = {
      passRatePercent: report.thresholdPercent,
      scope: scopeTitle
        ? `Only the assessment "${scopeTitle}"`
        : 'All assessments of the course',
      clos: report.rows.map((row) => ({
        code: row.code,
        description: row.description,
        achievementRate: row.achievementRate,
        thresholdScore: row.thresholdScore,
        maxScore: row.maxScore,
        studentsMet: row.studentsMet,
        totalStudents: row.totalStudents,
        avgScoreLabel: row.avgScoreLabel,
        achieved: row.achieved,
        statusLabel: row.statusLabel,
        hasGradingData: row.hasGradingData,
        assessmentSourcesSummary: this.formatAssessmentSourcesSummary(
          row.assessmentSources ?? [],
        ),
      })),
    };

    try {
      const text = await runWithAiContext(
        { userId: options.userId, tenantId, purpose: 'clo_analysis_stream' },
        () =>
          this.courseAIService.streamCloAnalysisText(payload, options.language, {
            signal: controller.signal,
            onDelta: (delta) => emit('delta', { text: delta }),
          }),
      );
      emit('done', { text });
    } catch (error) {
      if (!closed) {
        emit('error', {
          message:
            error instanceof Error ? error.message : 'Failed to generate AI analysis.',
        });
      }
    } finally {
      if (!res.writableEnded) res.end();
    }
  }

  private async buildCloAchievement(
    tenantId: number,
    courseId: number,
    assessmentId?: number,
    filter?: ReportStudentFilter,
  ) {
    const course = this.withFilteredRoster(
      await this.loadCloCourse(tenantId, courseId),
      filter,
    );
    const passRatePercent = resolvePassRate(course.passRate);
    const assessments = await this.loadCloAssessments(tenantId, courseId, assessmentId);
    const plan = this.assessmentPlanItems(course.assessmentPlan);
    const weights = resolveScopedWeights(assessments, assessmentId, plan);
    const scans = await this.loadStudentScans(
      tenantId,
      assessments.map((assessment) => assessment.id),
      course.students,
      courseId,
    );
    // General report (no assessment picked): only assessments that already have
    // confirmed results count. An ungraded assessment would add marks nobody
    // could have earned and drag every CLO towards 0%. Weights are still
    // resolved from the full list so they keep their real course weight.
    const gradedAssessmentIds = new Set(scans.map((scan) => scan.assessmentId));
    const scoringAssessments =
      !assessmentId && gradedAssessmentIds.size > 0
        ? assessments.filter((assessment) => gradedAssessmentIds.has(assessment.id))
        : assessments;
    const { cloTotals, cloSources, studentCloScores } = computeCloScores({
      clos: course.clos,
      topics: course.topics,
      assessments: scoringAssessments,
      weights,
      scans,
    });

    const assessedKeys = Array.from(new Set(scans.map((scan) => scan.studentKey)));
    const totalStudents = assessedKeys.length;

    const rows = course.clos
      .map((clo, index) => {
        const rawMax = cloTotals.get(clo.id) ?? 0;
        const rawThreshold = rawMax * (passRatePercent / 100);
        const maxScore = round2(rawMax);
        const thresholdScore = round2(rawThreshold);
        const scoresMap = studentCloScores.get(clo.id) ?? new Map<string, number>();
        const studentScores = assessedKeys.map((key) => scoresMap.get(key) ?? 0);
        const hasGradingData = totalStudents > 0 && rawMax > 0;

        const avgScore = hasGradingData
          ? round2(studentScores.reduce((sum, score) => sum + score, 0) / totalStudents)
          : null;
        const studentsMet = hasGradingData
          ? studentScores.filter((score) => score + 1e-9 >= rawThreshold).length
          : 0;
        const achievementRate = hasGradingData
          ? round1((studentsMet / totalStudents) * 100)
          : null;
        const achieved = achievementRate != null && achievementRate >= passRatePercent;

        return {
          id: clo.id,
          code: clo.code || `CLO ${index + 1}`,
          programCLOCode: clo.programCLOCode || null,
          category: clo.category || null,
          description: clo.description,
          maxScore,
          thresholdScore,
          thresholdLabel: maxScore > 0 ? `${thresholdScore} / ${maxScore}` : '-',
          avgScore,
          avgScoreLabel:
            avgScore != null && maxScore > 0
              ? `${avgScore} / ${maxScore}`
              : maxScore > 0
                ? `- / ${maxScore}`
                : '-',
          avgPercent:
            avgScore != null && maxScore > 0 ? round1((avgScore / maxScore) * 100) : null,
          achievementRate,
          studentsMet,
          totalStudents,
          achieved,
          statusLabel: !hasGradingData ? '-' : achieved ? 'Achieved' : 'Not achieved',
          assessmentSources: cloSources.get(clo.id) ?? [],
          hasGradingData,
        };
      })
      .filter((row) => !assessmentId || row.maxScore > 0);

    const focusCloId =
      rows
        .filter((row) => row.hasGradingData)
        .sort((a, b) => (a.achievementRate ?? 100) - (b.achievementRate ?? 100))[0]
        ?.id ??
      rows[0]?.id ??
      null;

    return {
      course,
      assessments,
      weights,
      scans,
      cloTotals,
      assessedKeys,
      studentCloScores,
      report: {
        thresholdPercent: passRatePercent,
        rows,
        focusCloId,
        enrolledCount: course.students.length,
        assessedCount: totalStudents,
        hasGradingData: rows.some((row) => row.hasGradingData),
      },
    };
  }

  /**
   * Computed (non-AI) data of the Course Report document: student counts per
   * section (starting / completed), grade distribution per section, CLO
   * achievement per section and the topics no assessment covers.
   * "Completed" = enrolled students graded on every assessment in scope.
   */
  async getCourseReportData(
    tenantId: number,
    courseId: number,
    options: {
      assessmentId?: number;
      language?: ReportLanguage;
      section?: string;
      departement?: string;
      department?: string;
      refresh?: boolean;
    } = {},
  ) {
    const language = options.language ?? 'en';
    const filter = normalizeReportStudentFilter(options);
    if (options.refresh) {
      await this.reportsCache.invalidateCourse(tenantId, courseId);
    }
    return this.reportsCache.getOrSet(
      tenantId,
      courseId,
      this.reportsCache.buildScopeKey('course-report-data', {
        assessmentId: options.assessmentId,
        filter,
        extra: language,
      }),
      () => this.computeCourseReportData(tenantId, courseId, options),
    );
  }

  private async computeCourseReportData(
    tenantId: number,
    courseId: number,
    options: {
      assessmentId?: number;
      language?: ReportLanguage;
      section?: string;
      departement?: string;
      department?: string;
    } = {},
  ) {
    const language = options.language ?? 'en';
    const filter = normalizeReportStudentFilter(options);
    const { course, assessments, weights, scans, cloTotals, assessedKeys, studentCloScores, report } =
      await this.buildCloAchievement(
        tenantId,
        courseId,
        options.assessmentId,
        filter,
      );

    const passRatePercent = report.thresholdPercent;
    const gradeBands = resolveGradeBands(course.gradeBands);

    const sectionByKey = new Map<string, string>();
    for (const student of course.students) {
      sectionByKey.set(rosterKey(student), sectionKeyOf(student.section));
    }
    const sectionOf = (key: string) => sectionByKey.get(key) ?? '';

    const startingKeys =
      course.students.length > 0
        ? course.students.map((student) => rosterKey(student))
        : assessedKeys;

    const assessmentIds = assessments.map((assessment) => assessment.id);
    const gradedByKey = new Map<string, Set<number>>();
    for (const scan of scans) {
      const set = gradedByKey.get(scan.studentKey) ?? new Set<number>();
      set.add(scan.assessmentId);
      gradedByKey.set(scan.studentKey, set);
    }
    const completedKeys =
      assessmentIds.length === 0
        ? []
        : startingKeys.filter((key) => {
            const graded = gradedByKey.get(key);
            return !!graded && assessmentIds.every((id) => graded.has(id));
          });

    const sections = orderSections(startingKeys.map(sectionOf));
    const inSection = (keys: string[], section: string) =>
      keys.filter((key) => sectionOf(key) === section);
    const countBySection = (keys: string[]) =>
      sections.map((section) => ({
        section,
        count: inSection(keys, section).length,
      }));

    const totals = computeStudentTotals(scans, weights);
    const passedCompletedKeys = completedKeys.filter((key) =>
      isPassingTotal(totals.get(key) ?? 0, passRatePercent),
    );
    const percentOf = (count: number, whole: number) =>
      whole > 0 ? round1((count / whole) * 100) : null;

    const gradeDistribution = sections.map((section) => {
      const keys = inSection(completedKeys, section);
      const completed = keys.length;
      const bandCounts = new Map<string, number>(
        gradeBands.map((band) => [band.grade, 0]),
      );
      let passed = 0;
      let totalSum = 0;
      for (const key of keys) {
        const total = totals.get(key) ?? 0;
        totalSum += total;
        const band = scoreToGradeBand(total, gradeBands);
        bandCounts.set(band.grade, (bandCounts.get(band.grade) ?? 0) + 1);
        if (isPassingTotal(total, passRatePercent)) passed += 1;
      }
      const incomplete = inSection(startingKeys, section).length - completed;
      return {
        section,
        completed,
        incomplete,
        averageScore: completed > 0 ? round1(totalSum / completed) : null,
        grades: gradeBands.map((band) => {
          const count = bandCounts.get(band.grade) ?? 0;
          return { grade: band.grade, count, percent: percentOf(count, completed) };
        }),
        passed,
        failed: completed - passed,
        passPercent: percentOf(passed, completed),
        failPercent: percentOf(completed - passed, completed),
      };
    });

    const assessedBySection = (section: string) => inSection(assessedKeys, section);
    const clos = report.rows.map((row) => {
      const rawThreshold = (cloTotals.get(row.id) ?? 0) * (passRatePercent / 100);
      const scoresMap = studentCloScores.get(row.id) ?? new Map<string, number>();
      const actual = sections.map((section) => {
        const keys = assessedBySection(section);
        if (!row.hasGradingData || keys.length === 0) {
          return { section, percent: null as number | null, achieved: null as boolean | null };
        }
        const met = keys.filter(
          (key) => (scoresMap.get(key) ?? 0) + 1e-9 >= rawThreshold,
        ).length;
        const percent = round2((met / keys.length) * 100);
        return { section, percent, achieved: percent >= passRatePercent };
      });
      const methods = Array.from(
        new Set((row.assessmentSources ?? []).map((source) => source.title).filter(Boolean)),
      );
      return {
        id: row.id,
        code: row.code,
        categoryGroup: cloCategoryGroup(row.category),
        category: row.category,
        description: row.description,
        programCLOCode: row.programCLOCode,
        assessmentMethods: methods,
        targetPercent: passRatePercent,
        overallPercent: row.achievementRate,
        actual,
        comment: buildAchievementComment(
          language,
          actual.map((entry) => ({ section: entry.section, achieved: entry.achieved })),
        ),
      };
    });

    const topics = await this.prisma.topic.findMany({
      where: { courseId },
      select: { id: true, topicNumber: true, title: true },
      orderBy: { topicNumber: 'asc' },
    });
    const coveredTopicIds = new Set<number>();
    for (const assessment of assessments) {
      const questions = [
        ...assessment.questions,
        ...assessment.assessmentVersions.flatMap((version) =>
          version.versionQuestions.map((entry) => entry.question),
        ),
      ];
      for (const question of questions) {
        if (question.topicId != null) coveredTopicIds.add(question.topicId);
      }
    }
    if (assessmentIds.length > 0) {
      const links = await this.prisma.assessmentTopic.findMany({
        where: { assessmentId: { in: assessmentIds } },
        select: { topicId: true },
      });
      for (const link of links) coveredTopicIds.add(link.topicId);
    }
    const topicsNotCovered = topics
      .filter((topic) => !coveredTopicIds.has(topic.id))
      .map((topic) => ({
        id: topic.id,
        number: topic.topicNumber,
        title: topic.title,
      }));

    return {
      scope: {
        assessmentId: options.assessmentId ?? null,
        assessmentCount: assessments.length,
      },
      passRatePercent,
      hasGradingData: assessedKeys.length > 0,
      sections,
      students: {
        starting: { total: startingKeys.length, bySection: countBySection(startingKeys) },
        completed: {
          total: passedCompletedKeys.length,
          bySection: countBySection(passedCompletedKeys),
        },
      },
      gradeBands: gradeBands.map((band) => ({ grade: band.grade, markRange: band.markRange })),
      gradeDistribution,
      clos,
      topicsNotCovered,
      topicCount: topics.length,
    };
  }

  /** AI-written sections of the Course Report (grades comment, recommendations, ...). */
  async generateCourseReportNarrative(
    tenantId: number,
    courseId: number,
    options: {
      assessmentId?: number;
      language?: ReportLanguage;
      userId?: number;
      section?: string;
      departement?: string;
      department?: string;
    } = {},
  ) {
    const language = options.language ?? 'en';
    const data = await this.getCourseReportData(tenantId, courseId, {
      assessmentId: options.assessmentId,
      language,
      section: options.section,
      departement: options.departement,
      department: options.department,
    });
    const course = await this.prisma.course.findFirst({
      where: { id: courseId, tenantId },
      select: { title: true, code: true },
    });
    const sectionLabel = (section: string) => section || 'all students';

    const payload = {
      course: { title: course?.title ?? null, code: course?.code ?? null },
      cloAchievementTargetPercent: data.passRatePercent,
      hasGradingData: data.hasGradingData,
      students: {
        starting: data.students.starting.total,
        completed: data.students.completed.total,
        completedBySection: data.students.completed.bySection.map((entry) => ({
          section: sectionLabel(entry.section),
          count: entry.count,
        })),
      },
      gradeDistributionBySection: data.gradeDistribution.map((entry) => ({
        section: sectionLabel(entry.section),
        completedStudents: entry.completed,
        averageScore: entry.averageScore,
        grades: entry.grades.filter((grade) => grade.count > 0),
        passed: entry.passed,
        failed: entry.failed,
      })),
      clos: data.clos.map((clo) => ({
        code: clo.code,
        description: clo.description,
        assessmentMethods: clo.assessmentMethods,
        targetPercent: clo.targetPercent,
        actualBySection: clo.actual.map((entry) => ({
          section: sectionLabel(entry.section),
          percent: entry.percent,
        })),
        comment: clo.comment,
      })),
      topicsNotCovered: data.topicsNotCovered.map((topic) => topic.title),
    };

    return runWithAiContext(
      { userId: options.userId, tenantId, purpose: 'course_report_narrative' },
      () => this.courseAIService.generateCourseReportNarrative(payload, language),
    );
  }

  private courseReportScopeKey(assessmentId?: number) {
    return assessmentId ? String(assessmentId) : 'all';
  }

  async getCourseReportDraft(tenantId: number, courseId: number, assessmentId?: number) {
    const course = await this.prisma.course.findFirst({
      where: { id: courseId, tenantId },
      select: { courseReportDrafts: true },
    });
    if (!course) throw new NotFoundException('Course not found.');
    const drafts = (course.courseReportDrafts ?? {}) as Record<
      string,
      { report?: unknown; updatedAt?: string }
    >;
    const draft = drafts[this.courseReportScopeKey(assessmentId)];
    return draft?.report
      ? { report: draft.report, updatedAt: draft.updatedAt ?? null }
      : { report: null, updatedAt: null };
  }

  async saveCourseReportDraft(
    tenantId: number,
    courseId: number,
    assessmentId: number | undefined,
    report: unknown,
  ) {
    const course = await this.prisma.course.findFirst({
      where: { id: courseId, tenantId },
      select: { courseReportDrafts: true },
    });
    if (!course) throw new NotFoundException('Course not found.');
    const drafts = {
      ...((course.courseReportDrafts ?? {}) as Record<string, unknown>),
    };
    const updatedAt = new Date().toISOString();
    drafts[this.courseReportScopeKey(assessmentId)] = { report, updatedAt };
    await this.prisma.course.update({
      where: { id: courseId },
      data: { courseReportDrafts: drafts as unknown as Prisma.InputJsonValue },
    });
    return { updatedAt };
  }

  async getPloAlignmentReport(
    tenantId: number,
    courseId: number,
    assessmentId?: number,
    filter?: ReportStudentFilter,
  ) {
    return this.reportsCache.getOrSet(
      tenantId,
      courseId,
      this.reportsCache.buildScopeKey('plo-alignment', {
        assessmentId,
        filter,
      }),
      () =>
        this.computePloAlignmentReport(tenantId, courseId, assessmentId, filter),
    );
  }

  private async computePloAlignmentReport(
    tenantId: number,
    courseId: number,
    assessmentId?: number,
    filter?: ReportStudentFilter,
  ) {
    const cloReport = await this.getCloAchievementReport(
      tenantId,
      courseId,
      assessmentId,
      filter,
    );
    const passRatePercent = cloReport.thresholdPercent;

    type CloRow = (typeof cloReport.rows)[number] & {
      programCLOCode?: string | null;
      category?: string | null;
    };

    const cloRows = cloReport.rows as CloRow[];
    const ploToClos = new Map<
      string,
      Array<{
        id: number;
        code: string;
        category: string | null;
        achievementRate: number | null;
        achieved: boolean;
        hasGradingData: boolean;
      }>
    >();

    for (const clo of cloRows) {
      const ploCodes = this.parseProgramCloCodes(clo.programCLOCode);
      for (const ploCode of ploCodes) {
        const list = ploToClos.get(ploCode) ?? [];
        list.push({
          id: clo.id,
          code: clo.code,
          category: clo.category ?? null,
          achievementRate: clo.achievementRate,
          achieved: clo.achieved,
          hasGradingData: clo.hasGradingData,
        });
        ploToClos.set(ploCode, list);
      }
    }

    const ploCodes = Array.from(ploToClos.keys()).sort((a, b) =>
      this.comparePloCodes(a, b),
    );

    const ploRows = ploCodes.map((ploCode) => {
      const mapped = ploToClos.get(ploCode) ?? [];
      const rates = mapped
        .map((clo) => clo.achievementRate)
        .filter((rate): rate is number => rate != null);
      const rate =
        rates.length > 0
          ? round1(rates.reduce((sum, value) => sum + value, 0) / rates.length)
          : null;
      const achieved = rate != null ? rate >= passRatePercent : false;
      const category = this.formatPloCategory(
        mapped.find((clo) => clo.category)?.category ?? null,
        ploCode,
      );

      return {
        code: ploCode,
        category,
        cloCodes: mapped.map((clo) => clo.code),
        closLabel: mapped.map((clo) => clo.code).join(', ') || '—',
        rate,
        achieved,
        statusLabel: achieved ? 'Achieved' : 'Below threshold',
        hasGradingData: rates.length > 0,
      };
    });

    const matrixRows = cloRows.map((clo) => {
      const mappedPlos = new Set(this.parseProgramCloCodes(clo.programCLOCode));
      return {
        cloId: clo.id,
        cloCode: clo.code,
        achievementRate: clo.achievementRate ?? null,
        mappings: ploCodes.map((ploCode) => {
          const mapped = mappedPlos.has(ploCode);
          return {
            ploCode,
            mapped,
            rate: mapped ? (clo.achievementRate ?? null) : null,
          };
        }),
      };
    });

    return {
      thresholdPercent: passRatePercent,
      hasGradingData: cloReport.hasGradingData,
      ploCodes,
      ploRows,
      matrixRows,
    };
  }

  private parseProgramCloCodes(value: string | null | undefined) {
    if (!value) return [] as string[];
    return String(value)
      .split(/[,;/|]+/)
      .map((item) => item.trim().toUpperCase())
      .filter(Boolean);
  }

  private comparePloCodes(a: string, b: string) {
    const rank = (code: string) => {
      const letter = code.charAt(0).toUpperCase();
      const num = Number(code.slice(1)) || 0;
      const letterRank = letter === 'K' ? 0 : letter === 'S' ? 1 : letter === 'V' ? 2 : 3;
      return letterRank * 1000 + num;
    };
    return rank(a) - rank(b) || a.localeCompare(b);
  }

  private formatPloCategory(category: string | null, ploCode: string) {
    const letter = ploCode.trim().charAt(0).toUpperCase();
    if (letter === 'K') return 'Knowledge & Understanding';
    if (letter === 'S') return 'Skills';
    if (letter === 'V') return 'Values';
    const normalized = String(category || '').toUpperCase();
    if (normalized.includes('KNOWLEDGE')) return 'Knowledge & Understanding';
    if (normalized.includes('SKILL')) return 'Skills';
    if (normalized.includes('VALUE')) return 'Values';
    return category || '-';
  }

  private async loadScoreCourse(tenantId: number, courseId: number, assessmentId?: number) {
    return this.reportsCache.getOrSet(
      tenantId,
      courseId,
      `snapshot:score-course:${assessmentId ?? 'all'}`,
      async () => {
        const course = await this.prisma.course.findFirst({
          where: { id: courseId, tenantId },
          select: {
            id: true,
            passRate: true,
            gradeBands: true,
            assessmentPlan: true,
            students: {
              select: {
                id: true,
                studentId: true,
                section: true,
                departement: true,
              },
            },
            assessments: {
              where: assessmentId ? { id: assessmentId } : undefined,
              select: {
                id: true,
                title: true,
                type: true,
                totalMarks: true,
                percentage: true,
              },
            },
          },
        });
        if (!course) {
          throw new NotFoundException('Course not found.');
        }
        return course;
      },
    );
  }

  async getGradeDistributionReport(
    tenantId: number,
    courseId: number,
    assessmentId?: number,
    filter?: ReportStudentFilter,
  ) {
    return this.reportsCache.getOrSet(
      tenantId,
      courseId,
      this.reportsCache.buildScopeKey('grade-distribution', {
        assessmentId,
        filter,
      }),
      () =>
        this.computeGradeDistributionReport(
          tenantId,
          courseId,
          assessmentId,
          filter,
        ),
    );
  }

  private async computeGradeDistributionReport(
    tenantId: number,
    courseId: number,
    assessmentId?: number,
    filter?: ReportStudentFilter,
  ) {
    const course = this.withFilteredRoster(
      await this.loadScoreCourse(tenantId, courseId, assessmentId),
      filter,
    );
    const passMarkThreshold = resolvePassRate(course.passRate);
    const gradeBands = resolveGradeBands(course.gradeBands);
    const plan = this.assessmentPlanItems(course.assessmentPlan);
    const weights = resolveScopedWeights(course.assessments, assessmentId, plan);
    const scans = await this.loadStudentScans(
      tenantId,
      course.assessments.map((assessment) => assessment.id),
      course.students,
      courseId,
    );

    const scores = Array.from(computeStudentTotals(scans, weights).values());
    const gradedCount = scores.length;
    const enrolledCount = course.students.length;
    const percentOf = (count: number) =>
      gradedCount > 0 ? round1((count / gradedCount) * 100) : null;

    const bandCounts = new Map<string, number>(gradeBands.map((band) => [band.grade, 0]));
    for (const score of scores) {
      const band = scoreToGradeBand(score, gradeBands);
      bandCounts.set(band.grade, (bandCounts.get(band.grade) ?? 0) + 1);
    }

    const rows = gradeBands.map((band) => {
      const count = bandCounts.get(band.grade) ?? 0;
      const achieved = band.min >= passMarkThreshold;
      return {
        grade: band.grade,
        markRange: band.markRange,
        count,
        percentOfClass: percentOf(count) ?? 0,
        gpa: band.gpa,
        statusLabel: achieved ? 'Achieved' : 'Not achieved',
        achieved,
      };
    });

    const highestScore = scores.length > 0 ? Math.max(...scores) : null;
    const lowestScore = scores.length > 0 ? Math.min(...scores) : null;
    const averageScore =
      scores.length > 0 ? round1(scores.reduce((sum, score) => sum + score, 0) / scores.length) : null;

    const highestBand = highestScore != null ? scoreToGradeBand(highestScore, gradeBands) : null;
    const lowestBand = lowestScore != null ? scoreToGradeBand(lowestScore, gradeBands) : null;
    const averageBand = averageScore != null ? scoreToGradeBand(averageScore, gradeBands) : null;

    const failingCount = scores.filter((score) => !isPassingTotal(score, passMarkThreshold)).length;
    const failingPercent = percentOf(failingCount);
    const aaCount = (bandCounts.get('A+') ?? 0) + (bandCounts.get('A') ?? 0);
    const bbCount = (bandCounts.get('B+') ?? 0) + (bandCounts.get('B') ?? 0);
    const aaPercent = percentOf(aaCount);
    const bbPercent = percentOf(bbCount);

    const averageGpa =
      gradedCount > 0
        ? round2(rows.reduce((sum, row) => sum + row.count * row.gpa, 0) / gradedCount)
        : 0;

    const focusGrade =
      rows
        .filter((row) => row.count > 0)
        .sort((a, b) => b.count - a.count || b.percentOfClass - a.percentOfClass)[0]
        ?.grade ??
      averageBand?.grade ??
      gradeBands[0]?.grade ??
      GRADE_BANDS[0].grade;

    return {
      passMarkThreshold,
      gradeBands,
      enrolledCount,
      gradedCount,
      hasGradingData: gradedCount > 0,
      kpis: {
        highest: {
          value: highestScore ?? 0,
          subtitle: highestBand ? highestBand.grade : '—',
        },
        lowest: {
          value: lowestScore ?? 0,
          subtitle: lowestBand ? lowestBand.grade : '—',
        },
        average: {
          value: averageScore ?? 0,
          subtitle: averageBand ? `${averageBand.grade} range` : '—',
        },
        failing: {
          value: failingCount,
          subtitle: failingPercent != null ? `${failingPercent}% of class` : '—',
        },
        aa: {
          value: aaCount,
          subtitle: aaPercent != null ? `${aaPercent}% of class` : '—',
        },
        bb: {
          value: bbCount,
          subtitle: bbPercent != null ? `${bbPercent}% of class` : '—',
        },
      },
      rows,
      totalRow: {
        count: gradedCount,
        percentOfClass: gradedCount > 0 ? 100 : 0,
        gpa: averageGpa,
        statusLabel: '—',
      },
      focusGrade,
    };
  }

  async getAssessmentsReport(
    tenantId: number,
    courseId: number,
    assessmentId?: number,
    filter?: ReportStudentFilter,
  ) {
    return this.reportsCache.getOrSet(
      tenantId,
      courseId,
      this.reportsCache.buildScopeKey('assessments', {
        assessmentId,
        filter,
      }),
      () =>
        this.computeAssessmentsReport(tenantId, courseId, assessmentId, filter),
    );
  }

  private async computeAssessmentsReport(
    tenantId: number,
    courseId: number,
    assessmentId?: number,
    filter?: ReportStudentFilter,
  ) {
    const course = this.withFilteredRoster(
      await this.loadScoreCourse(tenantId, courseId, assessmentId),
      filter,
    );
    const scans = await this.loadStudentScans(
      tenantId,
      course.assessments.map((assessment) => assessment.id),
      course.students,
      courseId,
    );

    const orderedAssessments = [...course.assessments].sort((a, b) => {
      const typeDiff = String(a.type || '').localeCompare(String(b.type || ''));
      if (typeDiff !== 0) return typeDiff;
      return (a.title || '').localeCompare(b.title || '');
    });

    const summaries = orderedAssessments.map((assessment) => {
      const assessmentScans = scans.filter((scan) => scan.assessmentId === assessment.id);
      const maxScore = resolveAssessmentMax(
        assessment.totalMarks,
        assessmentScans.map((scan) => scan.maxScore),
      );
      const scores = assessmentScans.map((scan) => scaleScanScore(scan, maxScore));
      return { assessment, maxScore, scores };
    });

    const distributions = summaries
      .map(({ assessment, maxScore, scores }) => {
        if (maxScore <= 0 || scores.length === 0) return null;

        const bands = this.buildAssessmentScoreBands(maxScore);
        const bandCounts = new Map(bands.map((band) => [band.key, 0]));
        for (const score of scores) {
          const band = this.scoreToAssessmentBand(score, bands);
          bandCounts.set(band.key, (bandCounts.get(band.key) ?? 0) + 1);
        }

        const gradedCount = scores.length;
        const rows = bands.map((band) => {
          const count = bandCounts.get(band.key) ?? 0;
          return {
            key: band.key,
            label: band.label,
            count,
            percentOfClass: round1((count / gradedCount) * 100),
          };
        });

        const focusBandKey =
          rows
            .filter((row) => row.count > 0)
            .sort((a, b) => b.count - a.count || b.percentOfClass - a.percentOfClass)[0]
            ?.key ??
          rows[0]?.key ??
          null;

        return {
          assessmentId: assessment.id,
          title: assessment.title || `Assessment ${assessment.id}`,
          type: assessment.type,
          maxScore,
          gradedCount,
          focusBandKey,
          bands: rows,
        };
      })
      .filter((item) => item != null);

    const components = summaries
      .map(({ assessment, maxScore, scores }) => {
        if (maxScore <= 0) return null;
        const averageScore =
          scores.length > 0
            ? round1(scores.reduce((sum, score) => sum + score, 0) / scores.length)
            : null;
        return {
          assessmentId: assessment.id,
          title: assessment.title || `Assessment ${assessment.id}`,
          type: assessment.type,
          label: this.formatAssessmentComponentLabel(assessment.title, assessment.type, maxScore),
          maxScore,
          averageScore,
          averagePercent: averageScore != null ? round1((averageScore / maxScore) * 100) : null,
          gradedCount: scores.length,
          hasGradingData: scores.length > 0,
        };
      })
      .filter((item) => item != null);

    return {
      enrolledCount: course.students.length,
      hasGradingData: distributions.length > 0,
      distributions,
      components,
    };
  }

  async getStudentResultsReport(
    tenantId: number,
    courseId: number,
    assessmentId?: number,
    filter?: ReportStudentFilter,
  ) {
    return this.reportsCache.getOrSet(
      tenantId,
      courseId,
      this.reportsCache.buildScopeKey('student-results', {
        assessmentId,
        filter,
      }),
      () =>
        this.computeStudentResultsReport(
          tenantId,
          courseId,
          assessmentId,
          filter,
        ),
    );
  }

  private async computeStudentResultsReport(
    tenantId: number,
    courseId: number,
    assessmentId?: number,
    filter?: ReportStudentFilter,
  ) {
    const course = this.withFilteredRoster(
      await this.loadCloCourse(tenantId, courseId),
      filter,
    );
    const passRatePercent = resolvePassRate(course.passRate);
    const gradeBands = resolveGradeBands(course.gradeBands);
    const assessments = await this.loadCloAssessments(tenantId, courseId, assessmentId);
    const plan = this.assessmentPlanItems(course.assessmentPlan);

    const orderedAssessments = [...assessments].sort((a, b) => {
      const typeDiff = String(a.type || '').localeCompare(String(b.type || ''));
      if (typeDiff !== 0) return typeDiff;
      return (a.title || '').localeCompare(b.title || '');
    });

    const weights = resolveScopedWeights(orderedAssessments, assessmentId, plan);
    const courseWeights = resolveCourseWeights(orderedAssessments, plan);
    const scans = await this.loadStudentScans(
      tenantId,
      orderedAssessments.map((assessment) => assessment.id),
      course.students,
      courseId,
    );

    const scanByStudent = new Map<string, Map<number, SelectedScan>>();
    for (const scan of scans) {
      const byAssessment = scanByStudent.get(scan.studentKey) ?? new Map<number, SelectedScan>();
      byAssessment.set(scan.assessmentId, scan);
      scanByStudent.set(scan.studentKey, byAssessment);
    }

    const components = orderedAssessments.map((assessment) => {
      const maxScore = resolveAssessmentMax(
        assessment.totalMarks,
        scans
          .filter((scan) => scan.assessmentId === assessment.id)
          .map((scan) => scan.maxScore),
      );
      return {
        assessmentId: assessment.id,
        title: assessment.title || `Assessment ${assessment.id}`,
        type: assessment.type,
        label: this.formatAssessmentComponentLabel(assessment.title, assessment.type, maxScore),
        shortLabel: this.formatAssessmentShortLabel(assessment.title, assessment.type),
        maxScore,
        // Scoring weight (may be 100 when a single assessment is scoped).
        weight: weights.get(assessment.id) ?? 0,
        // Real course / assessment-type weight for the Weight % table (e.g. 15).
        courseWeight: courseWeights.get(assessment.id) ?? 0,
        color: this.assessmentTypeColor(assessment.type),
      };
    });

    const { cloTotals, studentCloScores } = computeCloScores({
      clos: course.clos,
      topics: course.topics,
      assessments: orderedAssessments,
      weights,
      scans,
    });

    const cloColumns = course.clos.map((clo, index) => {
      const rawMax = cloTotals.get(clo.id) ?? 0;
      return {
        id: clo.id,
        code: clo.code || `CLO ${index + 1}`,
        maxScore: round2(rawMax),
        thresholdScore: round2(rawMax * (passRatePercent / 100)),
        color: this.cloDotColor(index),
      };
    });

    const totals = computeStudentTotals(scans, weights);

    const buildRow = (student: { id: number | null; studentId: string; name: string | null }) => {
      const studentScans = scanByStudent.get(student.studentId) ?? new Map<number, SelectedScan>();
      const total = totals.get(student.studentId) ?? null;
      const gradeBand = total != null ? scoreToGradeBand(total, gradeBands) : null;
      return {
        key: student.studentId,
        studentDbId: student.id,
        studentId: student.studentId,
        name: student.name,
        components: components.map((component) => {
          const scan = studentScans.get(component.assessmentId);
          return {
            assessmentId: component.assessmentId,
            score: scan ? round2(scaleScanScore(scan, component.maxScore)) : null,
            maxScore: component.maxScore || scan?.maxScore || 0,
            percent: scan ? round1((scan.score / scan.maxScore) * 100) : null,
          };
        }),
        total,
        grade: gradeBand?.grade ?? null,
        gradeColor: gradeBand ? this.gradeBadgeColor(gradeBand.grade) : null,
        cloAchievements: cloColumns.map((clo) => {
          const earned = studentCloScores.get(clo.id)?.get(student.studentId) ?? 0;
          const rawThreshold = (cloTotals.get(clo.id) ?? 0) * (passRatePercent / 100);
          return {
            cloId: clo.id,
            code: clo.code,
            earned: round2(earned),
            threshold: clo.thresholdScore,
            achieved: total != null && clo.maxScore > 0 && earned + 1e-9 >= rawThreshold,
            color: clo.color,
          };
        }),
        hasGradingData: total != null,
      };
    };

    const roster =
      course.students.length > 0
        ? course.students.map((student) => ({
            id: student.id,
            studentId: rosterKey(student),
            name: student.name || null,
          }))
        : Array.from(scanByStudent.keys())
            .sort()
            .map((key) => ({ id: null, studentId: key, name: null }));

    const allRows = roster.map(buildRow);
    const gradedRows = allRows
      .filter((row) => row.hasGradingData)
      .sort((a, b) => (b.total ?? 0) - (a.total ?? 0));
    const displayRows = gradedRows.length > 0 ? gradedRows : allRows;

    const totalValues = gradedRows.map((row) => row.total as number);
    const average =
      totalValues.length > 0
        ? round1(totalValues.reduce((sum, value) => sum + value, 0) / totalValues.length)
        : null;
    const highest = totalValues.length > 0 ? Math.max(...totalValues) : null;
    const lowest = totalValues.length > 0 ? Math.min(...totalValues) : null;
    const passingCount = totalValues.filter((value) => isPassingTotal(value, passRatePercent)).length;
    const passing =
      totalValues.length > 0 ? round1((passingCount / totalValues.length) * 100) : null;

    // Score distribution chart follows the course letter-grade intervals.
    const distribution = gradeBands.map((band) => {
      const count = totalValues.filter((value) => {
        const rounded = Math.round(value);
        return rounded >= band.min && rounded <= band.max;
      }).length;
      return {
        key: band.grade,
        label: `${band.grade} (${band.markRange})`,
        min: band.min,
        max: band.max,
        count,
        percent: totalValues.length > 0 ? round1((count / totalValues.length) * 100) : 0,
      };
    });

    const focusBandKey =
      [...distribution].sort((a, b) => b.count - a.count)[0]?.key ??
      distribution[distribution.length - 1]?.key ??
      null;

    return {
      passRatePercent,
      gradeBands,
      hasGradingData: gradedRows.length > 0,
      enrolledCount: course.students.length,
      components,
      cloColumns,
      kpis: {
        showing: gradedRows.length || displayRows.length,
        average,
        highest,
        lowest,
        passing,
      },
      rows: displayRows,
      distribution,
      focusBandKey,
    };
  }

  private formatAssessmentShortLabel(
    title: string | null | undefined,
    type: string,
  ) {
    const raw = String(title || '').trim();
    const typeLabel = this.humanizeAssessmentType(type);
    if (!raw) return typeLabel;
    return raw.length > 12 ? `${raw.slice(0, 10).trim()}…` : raw;
  }

  private humanizeAssessmentType(type: string) {
    const raw = String(type || '').trim();
    if (!raw) return 'Assessment';
    const legacy: Record<string, string> = {
      QUIZ: 'Quizzes',
      FINAL_EXAM: 'Final',
      MID_TERM_EXAM: 'Midterm',
      LAB: 'Lab',
      ASSIGNMENT: 'Assign',
      OTHER: 'Assessment',
    };
    const key = raw.toUpperCase().replace(/[\s-]+/g, '_');
    if (legacy[key]) return legacy[key];
    return raw.length > 12 ? `${raw.slice(0, 10).trim()}…` : raw;
  }

  private assessmentTypeColor(type: string) {
    const legacy: Record<string, string> = {
      QUIZ: '#5B3A9E',
      ASSIGNMENT: '#E07A3A',
      OTHER: '#64748B',
      MID_TERM_EXAM: '#3B82F6',
      LAB: '#22C55E',
      FINAL_EXAM: '#A16207',
    };
    const key = String(type || '')
      .toUpperCase()
      .replace(/[\s-]+/g, '_');
    if (legacy[key]) return legacy[key];

    // Stable color from dynamic type string
    const palette = [
      '#5B3A9E',
      '#E07A3A',
      '#3B82F6',
      '#22C55E',
      '#A16207',
      '#0891B2',
      '#DC2626',
      '#4338CA',
    ];
    let hash = 0;
    for (const ch of String(type || '')) {
      hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    }
    return palette[hash % palette.length];
  }

  private cloDotColor(index: number) {
    const colors = [
      '#1D4ED8',
      '#0D9488',
      '#16A34A',
      '#EAB308',
      '#EA580C',
      '#DC2626',
      '#5B3A9E',
      '#0891B2',
    ];
    return colors[index % colors.length];
  }

  private gradeBadgeColor(grade: string) {
    const colors: Record<string, { bg: string; text: string }> = {
      'A+': { bg: '#CCFBF1', text: '#0F766E' },
      A: { bg: '#CFFAFE', text: '#0E7490' },
      'B+': { bg: '#DBEAFE', text: '#1D4ED8' },
      B: { bg: '#E0E7FF', text: '#4338CA' },
      'C+': { bg: '#FEF3C7', text: '#B45309' },
      F: { bg: '#FEE2E2', text: '#B91C1C' },
    };
    return colors[grade] ?? { bg: '#F1F5F9', text: '#475569' };
  }

  private formatAssessmentComponentLabel(
    title: string | null | undefined,
    type: string,
    maxScore: number,
  ) {
    const raw = String(title || '').trim();
    let short = raw || this.humanizeAssessmentType(type);
    if (short.length > 22) {
      short = `${short.slice(0, 18).trim()}…`;
    }

    return `${short} /${maxScore}`;
  }

  /**
   * Point bands for an assessment max score, matching the report UX:
   * <50%, 50–75%, 75–90%, >90%.
   */
  private buildAssessmentScoreBands(maxScore: number) {
    const t1 = Math.max(1, Math.round(maxScore * 0.5));
    const t2 = Math.min(maxScore, Math.max(t1 + 1, Math.round(maxScore * 0.75)));
    const t3 = Math.min(maxScore, Math.max(t2, Math.round(maxScore * 0.9)));

    const bands: Array<{
      key: string;
      label: string;
      min: number;
      max: number;
      mode: 'lt' | 'range' | 'gt';
    }> = [
      {
        key: 'low',
        label: `<${t1}`,
        min: 0,
        max: t1,
        mode: 'lt',
      },
    ];

    if (t1 <= t2 - 1) {
      bands.push({
        key: 'mid',
        label: `${t1}-${t2 - 1}`,
        min: t1,
        max: t2 - 1,
        mode: 'range',
      });
    }

    if (t2 <= t3) {
      bands.push({
        key: 'high',
        label: `${t2}-${t3}`,
        min: t2,
        max: t3,
        mode: 'range',
      });
    }

    if (t3 < maxScore) {
      bands.push({
        key: 'top',
        label: `>${t3}`,
        min: t3,
        max: maxScore,
        mode: 'gt',
      });
    }

    return bands;
  }

  /** Fractional scores between two labelled ranges belong to the lower one (e.g. 14.5 → "10-14"). */
  private scoreToAssessmentBand(
    score: number,
    bands: Array<{
      key: string;
      label: string;
      min: number;
      max: number;
      mode: 'lt' | 'range' | 'gt';
    }>,
  ) {
    for (const [index, band] of bands.entries()) {
      const next = bands[index + 1];
      if (band.mode === 'lt' && score < band.max) return band;
      if (band.mode === 'gt' && score > band.min) return band;
      if (band.mode === 'range' && score >= band.min) {
        const upper = next && next.mode === 'range' ? next.min : band.max;
        if (next && next.mode === 'range' ? score < upper : score <= upper) return band;
      }
    }
    return bands[bands.length - 1];
  }
}
