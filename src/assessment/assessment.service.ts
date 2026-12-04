import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Job, Queue } from 'bullmq';
import { PrismaService } from 'prisma/prisma.service';
import {
  GenerateAssessmentDto,
  ReferenceChapterSelection,
  TopicSource,
} from './dto/generate-assessment.dto';
import { ReferenceVectorService } from 'src/reference-vector/reference-vector.service';
import OpenAI from 'openai';
import { ConfigService } from '@nestjs/config';
import {
  ENHANCE_QUESTION_PROMPT,
  GENERATE_COURSE_PROMPT,
  GENERATE_SINGLE_QUESTION_PROMPT,
} from './prompts/generate-assessment.prompt';
import { CreateAssessmentDto } from './dto/create-assessment.dto';
import { UpdateAssessmentDto } from './dto/update-assessment.dto.ts';
import {
  AddQuestionDto,
  EnhanceQuestionDto,
  ReorderQuestionsDto,
  UpdateQuestionDto,
} from './dto/question.dto';
import { ACTIVE_GENERATION_QUESTION_TYPES } from './config/question-types.config';
import {
  allocateQuestionDifficulties,
  normalizeQuestionDifficulty,
} from './config/difficulty-distribution.config';
import {
  allocateEqualIntegerMarks,
  resolvePositiveTotalMarks,
} from './utils/allocate-question-marks.util';
import {
  assessmentsMatchType,
  computeTypePercentageShares,
} from './utils/redistribute-type-percentages.util';
import { Prisma } from 'generated/prisma/client';
import { requireTenantId } from 'src/common/helpers/require-tenant.helper';
import { ErrorMessageKey } from 'src/common/constants/error-message';
import {
  OPENROUTER_MAX_OUTPUT_TOKENS,
  resolveOpenRouterModel,
} from 'src/common/constants/openrouter';
import { BULL_GENERATION_JOB_RETENTION } from 'src/common/constants/bull-job.constants';
import { createChatCompletion } from 'src/common/helpers/openrouter-chat.helper';
import {
  ASSESSMENT_QUEUE,
  ASSESSMENT_QUESTION_CONCURRENCY,
} from './assessment.constants';
import {
  createMutex,
  mapWithConcurrency,
} from 'src/common/helpers/async-pool.helper';
import { generationErrorPayload } from 'src/common/helpers/generation-error.helper';
import {
  AssessmentGenerationJob,
  AssessmentGenerationProgress,
} from './interfaces/assessment-generation-job.interface';
import {
  chunkSourceText,
  courseSpecificationText,
  referenceChaptersText,
  topicSlidesText,
} from './utils/assessment-source.util';

type TopicSourceMaterial = {
  type: 'SLIDES' | 'REFERENCE' | 'COURSE_SPECIFICATION';
  label: string;
  chunks: string[];
};

/** Jobs queued before per-topic sources existed carry no `source`. */
const topicSourceOf = (
  tg: GenerateAssessmentDto['topicGenerations'][number],
): TopicSource =>
  tg.source ?? { type: 'COURSE_SPECIFICATION', references: [] };

/** A topic is configured once per CLO, so source material is keyed per (topic, CLOs). */
const topicMaterialKey = (tg: { topicId: number; cloIds?: number[] }) =>
  `${tg.topicId}:${[...(tg.cloIds ?? [])].sort((a, b) => a - b).join(',')}`;

const toPrismaJson = (
  value: unknown,
): Prisma.InputJsonValue | typeof Prisma.JsonNull | undefined => {
  if (value === undefined) return undefined;
  if (value === null) return Prisma.JsonNull;
  return value as Prisma.InputJsonValue;
};

/** Question payload used for paper PDFs / version downloads (options + CLO codes). */
const questionPaperInclude = {
  questionOptions: { orderBy: { order: 'asc' as const } },
  questionClos: {
    include: {
      Clo: { select: { id: true, code: true, description: true } },
    },
  },
};

const withPrismaJsonFields = <T extends Record<string, unknown>>(data: T) => {
  if (!('headerConfig' in data) && !('generationConfig' in data)) {
    return data;
  }

  const next: Record<string, unknown> = { ...data };
  if ('headerConfig' in next) {
    next.headerConfig = toPrismaJson(next.headerConfig);
  }
  if ('generationConfig' in next) {
    next.generationConfig = toPrismaJson(next.generationConfig);
  }
  return next as T;
};

@Injectable()
export class AssessmentService {
  private readonly client: OpenAI;
  private readonly model: string;

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    @InjectQueue(ASSESSMENT_QUEUE)
    private readonly assessmentQueue: Queue,
    private readonly referenceVectorService: ReferenceVectorService,
  ) {
    this.client = new OpenAI({
      apiKey: this.config.get<string>('OPENROUTER_API_KEY'),
      baseURL: this.config.get<string>('OPENROUTER_BASE_URL'),
    });
    this.model = resolveOpenRouterModel(
      this.config.get<string>('OPENROUTER_MODEL'),
    );
  }

  /**
   * 1. Create Assessment Metadata Shell Only
   */
  async create(tenantId: number, courseId: number, dto: CreateAssessmentDto) {
    const tid = requireTenantId(tenantId);
    const course = await this.prisma.course.findFirst({
      where: { id: courseId, tenantId: tid },
      select: { id: true },
    });
    if (!course) {
      throw new NotFoundException('Course not found');
    }

    return await this.prisma.$transaction(async (tx) => {
      const code = await this.allocateAssessmentCode(tx);
      const created = await tx.assessment.create({
        data: {
          code,
          title: dto.title,
          type: dto.type,
          // Type weight stays fixed on the course plan; individual shares
          // are assigned below so N assessments sum to that type %.
          percentage: null,
          duration: dto.duration,
          totalMarks: dto.totalMarks,
          passMark: dto.passMark,
          numberOfVersions: dto.numberOfVersions,
          paperSize: dto.paperSize,
          answerSheetMode: dto.answerSheetMode,
          showMarksPerQuestion: dto.showMarksPerQuestion,
          includeStudentInfoHeader: dto.includeStudentInfoHeader,
          numberOfStudentIdDigits: dto.numberOfStudentIdDigits,
          studentIdPosition: dto.studentIdPosition,
          includeAssessmentInstructionsSection:
            dto.includeAssessmentInstructionsSection,
          assessmentInstructions: dto.assessmentInstructions,
          includeAssessmentEndSection: dto.includeAssessmentEndSection,
          assessmentEndSection: dto.assessmentEndSection,
          printCloCodeNextToEachQuestion: dto.printCloCodeNextToEachQuestion,
          printDifficultyLabelNextToEachQuestion:
            dto.printDifficultyLabelNextToEachQuestion,
          academicYear: dto.academicYear ?? null,
          semester: dto.semester ?? null,
          headerConfig: toPrismaJson(dto.headerConfig),
          paperStyles: toPrismaJson(dto.paperStyles),
          language: dto.language,
          difficulty: dto.difficulty,
          allowMultipleCorrect: Boolean(dto.allowMultipleCorrect),
          tenantId: tid,
          courseId,
        },
      });
      await this.redistributePercentagesForType(tx, {
        tenantId: tid,
        courseId,
        type: dto.type,
      });
      return tx.assessment.findUniqueOrThrow({ where: { id: created.id } });
    });
  }

  /**
   * Keep course-plan type weight fixed (e.g. Quizzes 30%) and equal-split
   * that weight across every assessment of the type (15/15 → 10/10/10).
   */
  private async redistributePercentagesForType(
    client: Prisma.TransactionClient | PrismaService,
    params: { tenantId: number; courseId: number; type: string },
  ) {
    const course = await client.course.findFirst({
      where: { id: params.courseId, tenantId: params.tenantId },
      select: { assessmentPlan: true },
    });
    const peers = await client.assessment.findMany({
      where: { courseId: params.courseId, tenantId: params.tenantId },
      select: { id: true, type: true },
      orderBy: { id: 'asc' },
    });
    const matchingIds = peers
      .filter((assessment) =>
        assessmentsMatchType(assessment.type, params.type),
      )
      .map((assessment) => assessment.id);
    const shares = computeTypePercentageShares({
      type: params.type,
      assessmentIds: matchingIds,
      assessmentPlan: course?.assessmentPlan,
    });
    for (const share of shares) {
      await client.assessment.update({
        where: { id: share.id },
        data: { percentage: share.percentage },
      });
    }
  }

  /** Preview the next ASM###### code without reserving it. */
  async peekNextAssessmentCode(): Promise<{ code: string }> {
    const code = await this.computeNextAssessmentCode(this.prisma);
    return { code };
  }

  /** Next unique assessment code: ASM + zero-padded auto-increment (letters + digits). */
  private async computeNextAssessmentCode(
    client: Prisma.TransactionClient | typeof this.prisma,
  ): Promise<string> {
    const latest = await client.assessment.findFirst({
      where: { code: { startsWith: 'ASM' } },
      orderBy: { code: 'desc' },
      select: { code: true },
    });
    let next = 1;
    const match = latest?.code?.match(/^ASM(\d+)$/i);
    if (match) {
      next = Number(match[1]) + 1;
    }
    return `ASM${String(next).padStart(6, '0')}`;
  }

  private async allocateAssessmentCode(
    tx: Prisma.TransactionClient,
  ): Promise<string> {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const code = await this.computeNextAssessmentCode(tx);
      const exists = await tx.assessment.findUnique({
        where: { code },
        select: { id: true },
      });
      if (!exists) return code;
    }
    throw new InternalServerErrorException(
      'Could not allocate a unique assessment code',
    );
  }

  /**
   * 2. Orchestrated Generator: enqueue async job and return immediately
   */
  async generate(
    tenantId: number,
    courseId: number,
    assessmentId: number,
    dto: GenerateAssessmentDto,
    userId?: number,
  ) {
    const targetAssessment = await this.prisma.assessment.findFirst({
      where: { id: assessmentId, tenantId, courseId },
    });

    if (!targetAssessment) {
      throw new NotFoundException(ErrorMessageKey.ASSESSMENT_SHELL_NOT_FOUND);
    }

    dto.assessment = {
      ...dto.assessment,
      difficulty:
        targetAssessment.difficulty ||
        dto.assessment?.difficulty ||
        'BALANCED',
      allowMultipleCorrect:
        dto.assessment?.allowMultipleCorrect ??
        targetAssessment.allowMultipleCorrect ??
        false,
    };

    await this.resolveTopicSources(tenantId, courseId, dto);

    const jobPayload: AssessmentGenerationJob = {
      tenantId,
      courseId,
      assessmentId,
      userId,
      dto,
    };

    const job = await this.assessmentQueue.add(
      ASSESSMENT_QUEUE,
      jobPayload,
      {
        attempts: 2,
        ...BULL_GENERATION_JOB_RETENTION,
      },
    );

    return {
      jobId: job.id,
      status: 'processing',
      assessmentId,
      courseId,
    };
  }

  async getGenerateStatus(jobId: string) {
    const job = await this.assessmentQueue.getJob(jobId);

    if (!job) throw new NotFoundException(ErrorMessageKey.GENERATION_JOB_NOT_FOUND);

    const state = await job.getState();
    const failure = generationErrorPayload(
      state === 'failed' ? job.failedReason : null,
      ErrorMessageKey.ASSESSMENT_GENERATE_FAILED,
    );

    return {
      jobId,
      status: state,
      progress: job.progress,
      result: state === 'completed' ? job.returnvalue : null,
      error: failure.error,
      errorKey: failure.errorKey,
    };
  }

  async runGenerationJob(
    data: AssessmentGenerationJob,
    onProgress?: (progress: AssessmentGenerationProgress) => Promise<void> | void,
  ) {
    const expectedQuestionCount = this.countExpectedQuestions(data.dto);
    const append = Boolean(data.dto.append);

    const report = async (progress: AssessmentGenerationProgress) => {
      if (onProgress) await onProgress(progress);
    };

    await report({
      stage: 'preparing',
      percent: 5,
      message: append
        ? 'Preparing to add questions to existing assessment…'
        : 'Preparing assessment context…',
      expectedQuestionCount,
      savedQuestionCount: 0,
    });

    const promptPayload = await this.preparePromptPayload(
      data.dto,
      data.tenantId,
      data.courseId,
    );
    const assessmentMeta = await this.resetAssessmentShell(
      data.tenantId,
      data.courseId,
      data.assessmentId,
      data.dto,
      append,
    );

    const existingQuestions = append
      ? await this.prisma.question.findMany({
          where: { assessmentId: data.assessmentId },
          include: {
            questionOptions: { orderBy: { order: 'asc' } },
            questionClos: {
              include: {
                Clo: { select: { id: true, code: true } },
              },
            },
          },
          orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        })
      : [];

    const units = this.buildGenerationUnits(promptPayload.topicGenerations);
    const difficultyProfile =
      promptPayload.assessment?.difficulty ||
      data.dto.assessment?.difficulty ||
      'BALANCED';
    promptPayload.assessment = {
      ...promptPayload.assessment,
      difficulty: difficultyProfile,
    };
    const allocatedDifficulties = allocateQuestionDifficulties(
      units.length,
      difficultyProfile,
      append ? existingQuestions.map((question) => question.difficulty) : [],
    );
    const unitsWithDifficulty = units.map((unit, index) => ({
      ...unit,
      targetDifficulty: allocatedDifficulties[index] || 'Medium',
    }));
    const assessmentShell = await this.prisma.assessment.findFirst({
      where: { id: data.assessmentId, tenantId: data.tenantId },
      select: { totalMarks: true, headerConfig: true },
    });
    const headerTotalMarks =
      assessmentShell?.headerConfig &&
      typeof assessmentShell.headerConfig === 'object' &&
      !Array.isArray(assessmentShell.headerConfig)
        ? (assessmentShell.headerConfig as Record<string, unknown>).totalMarks
        : undefined;
    const assessmentTotalMarks = resolvePositiveTotalMarks(
      assessmentShell?.totalMarks,
      headerTotalMarks,
      promptPayload.assessment?.totalMarks,
      data.dto.assessment?.totalMarks,
      data.dto.assessment?.headerConfig &&
        typeof data.dto.assessment.headerConfig === 'object'
        ? (data.dto.assessment.headerConfig as Record<string, unknown>)
            .totalMarks
        : undefined,
    );
    // Equal integer marks across the final paper so Σ points === totalMarks.
    // Never trust the model’s "points" (prompt examples used to suggest 5).
    const allocatedMarks = allocateEqualIntegerMarks(
      assessmentTotalMarks,
      existingQuestions.length + unitsWithDifficulty.length,
    );
    const accumulatedQuestions: any[] = existingQuestions.map((question, index) => {
      const cloCodes = (question.questionClos || [])
        .map((link) => String(link.Clo?.code || '').trim())
        .filter(Boolean);
      const points = allocatedMarks[index] ?? question.points ?? 1;
      return {
        id: question.id,
        text: question.text,
        type: question.type,
        explanation: question.explanation,
        points,
        topicId: question.topicId,
        cloCode: cloCodes[0] || null,
        cloCodes,
        clo: cloCodes[0] || null,
        difficulty: question.difficulty,
        questionClos: question.questionClos,
        questionOptions: question.questionOptions,
        options:
          question.questionOptions?.map((opt) => ({
            text: opt.text,
            isCorrect: opt.isCorrect,
            order: opt.order,
          })) ?? [],
      };
    });
    // Keep existing rows aligned when appending into a rebalanced total.
    if (append && existingQuestions.length > 0) {
      await Promise.all(
        existingQuestions.map((question, index) => {
          const points = allocatedMarks[index];
          if (points == null || points === question.points) return null;
          return this.prisma.question.update({
            where: { id: question.id },
            data: { points },
          });
        }),
      );
    }
    const savedQuestionIds: { id: number }[] = existingQuestions.map((q) => ({
      id: q.id,
    }));
    const existingQuestionTexts = accumulatedQuestions.map((q) =>
      String(q?.text || ''),
    );
    const totalUnits = unitsWithDifficulty.length || expectedQuestionCount || 1;
    const baselineCount = accumulatedQuestions.length;
    const generatedSlots: Array<Record<string, unknown> | null> = Array(
      unitsWithDifficulty.length,
    ).fill(null);
    const savedIdSlots: Array<{ id: number } | null> = Array(
      unitsWithDifficulty.length,
    ).fill(null);
    const unitErrors: Array<{ index: number; error: unknown }> = [];
    let finishedCount = 0;
    const withLock = createMutex();

    const partialQuestions = () => [
      ...accumulatedQuestions.slice(0, baselineCount),
      ...generatedSlots.filter(Boolean),
    ];

    await report({
      stage: 'generating',
      percent: 8,
      message: append
        ? `Adding ${totalUnits} question(s)…`
        : `Generating ${totalUnits} question(s)…`,
      expectedQuestionCount: baselineCount + totalUnits,
      savedQuestionCount: baselineCount,
      partial: { questions: partialQuestions() },
    });

    await mapWithConcurrency(
      unitsWithDifficulty,
      ASSESSMENT_QUESTION_CONCURRENCY,
      async (unit, index) => {
        const questionNumber = index + 1;
        let nextQuestion: any = null;
        let lastQuestionError: unknown = null;

        for (let attempt = 1; attempt <= 3; attempt++) {
          let textsForPrompt: string[] = [];
          await withLock(async () => {
            textsForPrompt = [
              ...existingQuestionTexts,
              ...generatedSlots
                .filter(Boolean)
                .map((q) => String((q as { text?: unknown })?.text || '')),
            ];
          });

          try {
            const sourceMaterial = unit.topicGeneration.sourceMaterial as
              | TopicSourceMaterial
              | undefined;
            const sourceChunks = sourceMaterial?.chunks ?? [];
            const aiRawResponse = await this.callAiModelForSingleQuestion({
              assessment: promptPayload.assessment,
              topicGeneration: unit.topicGeneration,
              questionType: unit.questionType,
              questionIndex: questionNumber,
              totalQuestions: totalUnits,
              targetDifficulty: unit.targetDifficulty,
              targetPoints: allocatedMarks[baselineCount + index],
              source: sourceMaterial
                ? {
                    type: sourceMaterial.type,
                    label: sourceMaterial.label,
                    excerpt:
                      sourceChunks.length > 0
                        ? sourceChunks[
                            unit.topicUnitIndex % sourceChunks.length
                          ]
                        : '',
                  }
                : null,
              existingQuestionTexts: textsForPrompt,
            });

            const generatedData = this.parseAiResponse(aiRawResponse);
            nextQuestion = this.extractGeneratedQuestion(generatedData);

            if (nextQuestion && typeof nextQuestion === 'object') {
              break;
            }

            lastQuestionError = ErrorMessageKey.ASSESSMENT_AI_QUESTION_FAILED;
          } catch (error) {
            if (error instanceof ForbiddenException) throw error;
            lastQuestionError = error;
            nextQuestion = null;
          }

          if (attempt < 3) {
            const percent = Math.min(
              92,
              Math.round(8 + ((finishedCount + 0.5) / totalUnits) * 84),
            );
            await report({
              stage: 'generating',
              percent,
              message: `Retrying question ${questionNumber} (attempt ${attempt + 1}/3)…`,
              expectedQuestionCount: baselineCount + totalUnits,
              savedQuestionCount: baselineCount + finishedCount,
              partial: { questions: partialQuestions() },
            });
          }
        }

        if (!nextQuestion || typeof nextQuestion !== 'object') {
          await withLock(async () => {
            unitErrors.push({
              index,
              error:
                lastQuestionError instanceof InternalServerErrorException
                  ? lastQuestionError
                  : ErrorMessageKey.ASSESSMENT_AI_QUESTION_FAILED,
            });
            finishedCount += 1;
          });
          return;
        }

        const targetDifficulty = unit.targetDifficulty || 'Medium';
        const targetPoints = allocatedMarks[baselineCount + index] ?? 1;
        const normalizedQuestion = {
          ...nextQuestion,
          topicId: nextQuestion.topicId ?? unit.topicId,
          type: nextQuestion.type || unit.questionType,
          difficulty: targetDifficulty,
          points: targetPoints,
        };

        // Every question is tied to exactly ONE CLO. Topics are configured per CLO,
        // so the unit normally carries a single CLO and the model's own "cloCode"
        // must never override it. Only a legacy multi-CLO unit lets the model pick,
        // and then only among that unit's CLOs.
        const unitClos: Array<{ id: number | null; code: string }> = (() => {
          const details = Array.isArray(unit.topicGeneration.closDetails)
            ? (unit.topicGeneration.closDetails as any[])
            : [];
          const fromDetails = details
            .map((clo: any) => ({
              id: clo?.id != null ? Number(clo.id) : null,
              code: String(clo?.code || '').trim(),
            }))
            .filter((clo) => clo.code);
          if (fromDetails.length > 0) return fromDetails;
          const codes = Array.isArray(unit.topicGeneration.cloCodes)
            ? (unit.topicGeneration.cloCodes as any[])
                .map((code) => String(code || '').trim())
                .filter(Boolean)
            : [];
          return codes.map((code) => ({ id: null, code }));
        })();
        const requestedCode = String(normalizedQuestion.cloCode ?? '').trim();
        const chosenClo =
          unitClos.length === 1
            ? unitClos[0]
            : (unitClos.find(
                (clo) =>
                  clo.code.toLowerCase() === requestedCode.toLowerCase(),
              ) ?? unitClos[0]);
        const preferredCloCode = chosenClo?.code ?? '';
        const cloCodes = preferredCloCode ? [preferredCloCode] : [];
        const cloIdsForQuestion: number[] =
          chosenClo?.id != null && Number.isFinite(chosenClo.id)
            ? [chosenClo.id]
            : (() => {
                const ids =
                  (unit.topicGeneration.cloIds as number[] | undefined) || [];
                return ids.length > 0 ? [Number(ids[0])] : [];
              })();
        normalizedQuestion.cloCode =
          preferredCloCode || normalizedQuestion.cloCode;

        await withLock(async () => {
          const saved = await this.saveGeneratedQuestion(
            data.tenantId,
            data.courseId,
            data.assessmentId,
            {
              ...normalizedQuestion,
              sortOrder: baselineCount + index + 1,
            },
            cloIdsForQuestion,
            Boolean(promptPayload.assessment?.allowMultipleCorrect),
          );

          const row = {
            ...normalizedQuestion,
            id: saved.id,
            cloCode: preferredCloCode || cloCodes[0] || null,
            cloCodes,
            clo: preferredCloCode || cloCodes[0] || null,
            questionClos: saved.questionClos,
            questionOptions: saved.questionOptions,
            options:
              saved.questionOptions?.map((opt) => ({
                text: opt.text,
                isCorrect: opt.isCorrect,
                order: opt.order,
              })) ??
              normalizedQuestion.options ??
              [],
          };

          generatedSlots[index] = row;
          savedIdSlots[index] = { id: saved.id };
          existingQuestionTexts.push(String(row.text || ''));
          finishedCount += 1;

          const percent = Math.min(
            95,
            Math.round(8 + (finishedCount / totalUnits) * 84),
          );
          await report({
            stage: 'saving',
            percent,
            message: `Question ${questionNumber} of ${totalUnits} ready`,
            expectedQuestionCount: baselineCount + totalUnits,
            savedQuestionCount: baselineCount + finishedCount,
            partial: { questions: partialQuestions() },
          });
        });
      },
    );

    // Rebuild ordered lists for versions / final payload (slot order = unit order).
    const orderedGenerated = generatedSlots.filter(Boolean) as Array<
      Record<string, unknown>
    >;
    accumulatedQuestions.length = baselineCount;
    accumulatedQuestions.push(...orderedGenerated);
    const preexistingIds = existingQuestions.map((q) => ({ id: q.id }));
    savedQuestionIds.length = 0;
    savedQuestionIds.push(
      ...preexistingIds,
      ...(savedIdSlots.filter(Boolean) as Array<{ id: number }>),
    );

    if (unitErrors.length > 0 && orderedGenerated.length === 0) {
      const first = unitErrors[0]?.error;
      if (first instanceof InternalServerErrorException) throw first;
      throw new InternalServerErrorException(
        ErrorMessageKey.ASSESSMENT_AI_QUESTION_FAILED,
      );
    }

    // Final pass: force Σ points === assessment.totalMarks even if the model
    // returned a different mark or a partial path skipped the per-unit override.
    const finalMarkShares = allocateEqualIntegerMarks(
      assessmentTotalMarks,
      accumulatedQuestions.length,
    );
    if (finalMarkShares.length > 0) {
      await Promise.all(
        accumulatedQuestions.map((question, index) => {
          const points = finalMarkShares[index] ?? 1;
          question.points = points;
          if (question?.id == null) return null;
          return this.prisma.question.update({
            where: { id: Number(question.id) },
            data: { points },
          });
        }),
      );
    }

    await report({
      stage: 'saving',
      percent: 96,
      message: 'Building assessment versions…',
      expectedQuestionCount: baselineCount + totalUnits,
      savedQuestionCount: accumulatedQuestions.length,
      partial: { questions: accumulatedQuestions },
    });

    await this.createAssessmentVersionsWithShuffle(
      this.prisma,
      assessmentMeta.id,
      savedQuestionIds,
      assessmentMeta.numberOfVersions,
    );

    if (unitErrors.length > 0) {
      throw new InternalServerErrorException(
        ErrorMessageKey.ASSESSMENT_AI_QUESTION_FAILED,
      );
    }

    const result = await this.getAssessmentWithQuestions(data.assessmentId);

    await report({
      stage: 'complete',
      percent: 100,
      message: append
        ? 'New questions added to assessment'
        : 'Assessment generation complete',
      expectedQuestionCount: baselineCount + totalUnits,
      savedQuestionCount: accumulatedQuestions.length,
      partial: { questions: accumulatedQuestions },
    });

    return result;
  }

  private buildGenerationUnits(
    topicGenerations: Array<{
      topicId: number;
      questionTypes: Array<{ questionType: string; questionTypeNumber: number }>;
      [key: string]: unknown;
    }>,
  ) {
    const units: Array<{
      topicId: number;
      questionType: string;
      topicUnitIndex: number;
      topicGeneration: (typeof topicGenerations)[number];
    }> = [];

    // A topic may appear several times (one entry per CLO), so the source chunk
    // rotation is tracked per topic rather than per entry.
    const topicUnitCounters = new Map<number, number>();
    for (const topicGeneration of topicGenerations) {
      let topicUnitIndex = topicUnitCounters.get(topicGeneration.topicId) ?? 0;
      for (const questionType of topicGeneration.questionTypes || []) {
        const count = Math.max(0, Number(questionType.questionTypeNumber) || 0);
        for (let i = 0; i < count; i++) {
          units.push({
            topicId: topicGeneration.topicId,
            questionType: questionType.questionType,
            topicUnitIndex: topicUnitIndex++,
            topicGeneration,
          });
        }
      }
      topicUnitCounters.set(topicGeneration.topicId, topicUnitIndex);
    }

    return units;
  }

  private async resetAssessmentShell(
    tenantId: number,
    courseId: number,
    assessmentId: number,
    dto: GenerateAssessmentDto,
    append = false,
  ) {
    // Versions are always rebuilt after generation with the full question set.
    await this.prisma.assessmentVersion.deleteMany({ where: { assessmentId } });

    if (!append) {
      await this.prisma.questionClo.deleteMany({
        where: { question: { assessmentId } },
      });
      await this.prisma.assessmentTopic.deleteMany({ where: { assessmentId } });
      await this.prisma.assessmentClo.deleteMany({ where: { assessmentId } });
      await this.prisma.question.deleteMany({ where: { assessmentId } });
    }

    const generationConfig = {
      selectedCloIds: dto.selectedCloIds ?? [],
      topicGenerations: dto.topicGenerations,
      append: Boolean(append),
      updatedAt: new Date().toISOString(),
    };

    const updatedAssessment = await this.prisma.assessment.update({
      where: { id: assessmentId },
      data: withPrismaJsonFields({
        ...dto.assessment,
        generationConfig,
      }) as Prisma.AssessmentUpdateInput,
      select: { id: true, numberOfVersions: true },
    });

    // One topic can be configured once per CLO; its AssessmentTopic row carries
    // the combined question counts.
    const topicShells = new Map<
      number,
      {
        source: ReturnType<typeof topicSourceOf>;
        mcqCount: number;
        trueFalseCount: number;
      }
    >();
    for (const tg of dto.topicGenerations) {
      const countOf = (type: string) =>
        tg.questionTypes
          .filter((config) => config.questionType === type)
          .reduce((total, config) => total + config.questionTypeNumber, 0);
      const shell = topicShells.get(tg.topicId) ?? {
        source: topicSourceOf(tg),
        mcqCount: 0,
        trueFalseCount: 0,
      };
      shell.mcqCount += countOf('MCQ');
      shell.trueFalseCount += countOf('TRUE_FALSE');
      topicShells.set(tg.topicId, shell);
    }

    for (const [topicId, shell] of topicShells) {
      const sourceFields = {
        sourceType: shell.source.type,
        referenceChapters:
          shell.source.type === 'REFERENCE'
            ? (shell.source.references as Prisma.InputJsonValue)
            : Prisma.JsonNull,
        mcqCount: shell.mcqCount,
        trueFalseCount: shell.trueFalseCount,
      };
      await this.prisma.assessmentTopic.upsert({
        where: { assessmentId_topicId: { assessmentId, topicId } },
        create: { assessmentId, topicId, ...sourceFields },
        update: sourceFields,
      });
    }

    const cloIds = Array.from(
      new Set([
        ...(dto.selectedCloIds ?? []),
        ...dto.topicGenerations.flatMap((tg) => tg.cloIds),
      ]),
    ).filter((cloId) => Number.isInteger(cloId) && cloId > 0);
    if (cloIds.length) {
      const existingClos = await this.prisma.clo.findMany({
        where: { id: { in: cloIds }, courseId },
        select: { id: true },
      });
      await this.prisma.assessmentClo.createMany({
        data: existingClos.map((clo) => ({ assessmentId, cloId: clo.id })),
        skipDuplicates: true,
      });
    }

    return updatedAssessment;
  }

  /**
   * Resolve the material each topic's questions are grounded in. Throws before
   * queueing when a chosen source is missing so the teacher sees it immediately.
   */
  private async resolveTopicSources(
    tenantId: number,
    courseId: number,
    dto: GenerateAssessmentDto,
    options: { retrieve?: boolean } = {},
  ): Promise<Map<string, TopicSourceMaterial>> {
    const course = await this.prisma.course.findFirst({
      where: { id: courseId, tenantId },
      select: {
        title: true,
        code: true,
        description: true,
        mainObjective: true,
        level: true,
        references: true,
        topics: {
          select: { id: true, title: true, topicNumber: true },
          orderBy: { topicNumber: 'asc' },
        },
        clos: { select: { id: true, code: true, description: true } },
      },
    });
    if (!course) throw new NotFoundException(ErrorMessageKey.COURSE_NOT_FOUND);

    const slideTopicIds = dto.topicGenerations
      .filter((tg) => topicSourceOf(tg).type === 'SLIDES')
      .map((tg) => tg.topicId);
    const slideContents = slideTopicIds.length
      ? await this.prisma.topicContent.findMany({
          where: {
            courseId,
            topicId: { in: slideTopicIds },
            type: 'SLIDES',
            status: 'COMPLETED',
          },
          select: { topicId: true, content: true },
        })
      : [];

    const materials = new Map<string, TopicSourceMaterial>();
    for (const tg of dto.topicGenerations) {
      const topic = course.topics.find((item) => item.id === tg.topicId);
      if (!topic) {
        throw new BadRequestException(ErrorMessageKey.ASSESSMENT_SOURCE_TOPIC_INVALID);
      }
      const source = topicSourceOf(tg);

      if (source.type === 'SLIDES') {
        const content = slideContents.find((item) => item.topicId === tg.topicId)?.content;
        const slides = content ? await topicSlidesText(content) : [];
        if (slides.length === 0) {
          throw new BadRequestException(
            ErrorMessageKey.ASSESSMENT_SOURCE_SLIDES_UNAVAILABLE,
          );
        }
        materials.set(topicMaterialKey(tg), {
          type: 'SLIDES',
          label: `Slides of topic "${topic.title}"`,
          chunks: chunkSourceText(slides.map((text, index) => `Slide ${index + 1}:\n${text}`)),
        });
        continue;
      }

      if (source.type === 'REFERENCE') {
        const { sections, labels } = referenceChaptersText(
          course.references,
          source.references,
        );
        if (sections.length === 0) {
          throw new BadRequestException(
            ErrorMessageKey.ASSESSMENT_SOURCE_REFERENCE_REQUIRED,
          );
        }
        const retrieved = options.retrieve
          ? await this.retrieveReferenceSections(tenantId, courseId, {
              topicTitle: topic.title,
              clos: course.clos.filter((clo) => tg.cloIds.includes(clo.id)),
              selections: source.references,
              questionCount: tg.questionTypes.reduce(
                (sum, item) => sum + item.questionTypeNumber,
                0,
              ),
            })
          : null;
        materials.set(topicMaterialKey(tg), {
          type: 'REFERENCE',
          label: labels.join('; '),
          chunks: chunkSourceText(retrieved ?? sections),
        });
        continue;
      }

      materials.set(topicMaterialKey(tg), {
        type: 'COURSE_SPECIFICATION',
        label: 'Course specification',
        chunks: [
          courseSpecificationText({
            course,
            topicTitle: topic.title,
            courseTopicTitles: course.topics.map((item) => item.title),
          }),
        ],
      });
    }

    return materials;
  }

  /**
   * Most relevant passages (pgvector cosine search) of the selected chapters,
   * ordered best-first so each question draws on a different strong excerpt.
   * Returns null to fall back to the chapters' full text when the references
   * are not indexed yet (a sync is queued) or the search fails.
   */
  private async retrieveReferenceSections(
    tenantId: number,
    courseId: number,
    input: {
      topicTitle: string;
      clos: { code: string; description: string }[];
      selections: ReferenceChapterSelection[];
      questionCount: number;
    },
  ): Promise<string[] | null> {
    const query = [
      `Topic: ${input.topicTitle}`,
      ...input.clos.map((clo) => `${clo.code}: ${clo.description}`),
    ].join('\n');
    try {
      const result = await this.referenceVectorService.searchReferenceChunks({
        tenantId,
        courseId,
        query,
        selections: input.selections,
        limit: Math.min(60, Math.max(8, input.questionCount * 4)),
      });
      if (!result.ready) {
        await this.referenceVectorService.enqueueCourseSync(courseId, { tenantId });
        return null;
      }
      if (result.chunks.length === 0) return null;
      return result.chunks.map(
        (chunk) =>
          `### ${chunk.referenceTitle || 'Reference'} — ${chunk.chapterName || `Chapter ${chunk.chapterIndex + 1}`}\n${chunk.content.trim()}`,
      );
    } catch (error) {
      console.warn(
        '[assessment] reference vector search failed, using chapter text',
        error instanceof Error ? error.message : error,
      );
      return null;
    }
  }

  private async saveGeneratedQuestion(
    tenantId: number,
    courseId: number,
    assessmentId: number,
    question: any,
    cloIds: number[] = [],
    allowMultipleCorrectMcq = false,
  ) {
    const uniqueCloIds = Array.from(
      new Set(
        (cloIds || [])
          .map((id) => Number(id))
          .filter((id) => Number.isFinite(id) && id > 0),
      ),
    );

    let options = Array.isArray(question.options) ? question.options : [];
    const isMcq = String(question.type || '').toUpperCase() !== 'TRUE_FALSE';
    if (isMcq && !allowMultipleCorrectMcq) {
      let kept = false;
      options = options.map((opt: any) => {
        if (!opt?.isCorrect) return { ...opt, isCorrect: false };
        if (kept) return { ...opt, isCorrect: false };
        kept = true;
        return { ...opt, isCorrect: true };
      });
    }
    const correctLetters = options
      .map((opt: any, index: number) =>
        opt?.isCorrect ? String.fromCharCode(65 + index) : null,
      )
      .filter(Boolean) as string[];
    const allowMultipleCorrect =
      allowMultipleCorrectMcq &&
      (Boolean(question.allowMultipleCorrect) || correctLetters.length > 1);

    return this.prisma.question.create({
      data: {
        text: question.text,
        type: question.type,
        explanation: question.explanation,
        points: (() => {
          const value = Number(question.points);
          return Number.isFinite(value) && value >= 0 ? Math.round(value) : 1;
        })(),
        difficulty: normalizeQuestionDifficulty(question.difficulty),
        sortOrder: Number(question.sortOrder) || 0,
        correctAnswer:
          correctLetters.join(',') || question.correctAnswer || null,
        allowMultipleCorrect,
        assessmentId,
        tenantId,
        courseId,
        topicId: question.topicId,
        questionOptions: {
          create: options.map((opt: any, index: number) => ({
            text: opt.text,
            isCorrect: Boolean(opt.isCorrect),
            order: opt.order ?? index + 1,
          })),
        },
        questionClos: uniqueCloIds.length
          ? {
              create: uniqueCloIds.map((cloId) => ({ cloId })),
            }
          : undefined,
      },
      include: {
        questionOptions: { orderBy: { order: 'asc' } },
        questionClos: {
          include: {
            Clo: { select: { id: true, code: true } },
          },
        },
      },
    });
  }

  private async getAssessmentWithQuestions(assessmentId: number) {
    return this.prisma.assessment.findUnique({
      where: { id: assessmentId },
      include: {
        assessmentTopics: true,
        questions: {
          include: questionPaperInclude,
          orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        },
        assessmentVersions: {
          include: {
            versionQuestions: {
              orderBy: { order: 'asc' },
              include: {
                question: {
                  include: questionPaperInclude,
                },
              },
            },
          },
          orderBy: { id: 'asc' },
        },
      },
    });
  }

  private countExpectedQuestions(dto: GenerateAssessmentDto) {
    return dto.topicGenerations.reduce(
      (total, topic) =>
        total +
        topic.questionTypes.reduce(
          (topicTotal, questionType) =>
            topicTotal + (questionType.questionTypeNumber || 0),
          0,
        ),
      0,
    );
  }

  // =========================================================================
  // PRIVATE HELPER METHODS (Separation of Concerns)
  // =========================================================================

  /**
   * Concern 1: Context Preparation & Data Fetching
   */
  private async preparePromptPayload(
    dto: GenerateAssessmentDto,
    tenantId: number,
    courseId: number,
  ) {
    const sourceMaterials = await this.resolveTopicSources(tenantId, courseId, dto, {
      retrieve: true,
    });
    const enrichedTopics = await Promise.all(
      dto.topicGenerations.map(async (topicGen) => {
        const topic = await this.prisma.topic.findUnique({
          where: { id: topicGen.topicId },
          select: { id: true, title: true, topicNumber: true },
        });

        const cloIds = Array.from(
          new Set(
            (topicGen.cloIds || [])
              .map((id) => Number(id))
              .filter((id) => Number.isInteger(id) && id > 0),
          ),
        );

        const closFromIds =
          cloIds.length > 0
            ? await this.prisma.clo.findMany({
                where: { id: { in: cloIds } },
                select: {
                  id: true,
                  code: true,
                  description: true,
                  category: true,
                },
              })
            : [];

        const codesFromPayload = (topicGen.cloCodes || [])
          .map((code) => String(code || '').trim())
          .filter(Boolean);

        const missingCodes = codesFromPayload.filter(
          (code) =>
            !closFromIds.some(
              (clo) => String(clo.code).trim().toLowerCase() === code.toLowerCase(),
            ),
        );

        const closFromCodes =
          missingCodes.length > 0
            ? await this.prisma.clo.findMany({
                where: {
                  OR: [
                    { code: { in: missingCodes } },
                    { programCLOCode: { in: missingCodes } },
                  ],
                },
                select: {
                  id: true,
                  code: true,
                  description: true,
                  category: true,
                },
              })
            : [];

        const closByKey = new Map<string, (typeof closFromIds)[number]>();
        for (const clo of [...closFromIds, ...closFromCodes]) {
          closByKey.set(String(clo.id), clo);
        }

        // Keep payload code order when possible.
        const orderedClos = [
          ...codesFromPayload
            .map((code) =>
              [...closByKey.values()].find(
                (clo) =>
                  String(clo.code).trim().toLowerCase() === code.toLowerCase(),
              ),
            )
            .filter(Boolean),
          ...[...closByKey.values()].filter(
            (clo) =>
              !codesFromPayload.some(
                (code) =>
                  String(clo.code).trim().toLowerCase() === code.toLowerCase(),
              ),
          ),
        ] as typeof closFromIds;

        // If DB lookup failed, still keep plain codes for prompts + UI badges.
        const closDetails =
          orderedClos.length > 0
            ? orderedClos
            : codesFromPayload.map((code) => ({
                id: null as number | null,
                code,
                description: '',
                category: '',
              }));

        return {
          ...topicGen,
          cloIds: orderedClos.map((clo) => clo.id).filter(Boolean) as number[],
          cloCodes: closDetails.map((clo) => clo.code).filter(Boolean),
          topicTitle: topic?.title ?? 'Unknown Topic',
          topicNumber: topic?.topicNumber ?? 0,
          closDetails,
          sourceMaterial: sourceMaterials.get(topicMaterialKey(topicGen)),
        };
      }),
    );

    return {
      assessment: dto.assessment,
      topicGenerations: enrichedTopics,
    };
  }

  /**
   * Concern 2: External LLM Infrastructure Layer
   */
  private async callAiModel(promptPayload: any): Promise<string> {
    try {
      const response = await createChatCompletion(
        this.client,
        {
          model: this.model,
          max_tokens: OPENROUTER_MAX_OUTPUT_TOKENS,
          messages: [
            {
              role: 'user',
              content: GENERATE_COURSE_PROMPT(promptPayload),
            },
          ],
          response_format: { type: 'json_object' },
        },
        { purpose: 'assessment_generate_batch' },
      );

      return response.choices[0].message.content ?? '{}';
    } catch (error) {
      if (error instanceof HttpException) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (/402|credits|can only afford|max_tokens/i.test(message)) {
        throw new InternalServerErrorException(
          ErrorMessageKey.GENERATION_AI_CREDITS_EXCEEDED,
        );
      }
      throw new InternalServerErrorException(
        ErrorMessageKey.GENERATION_AI_API_FAILED,
      );
    }
  }

  private async callAiModelForSingleQuestion(payload: {
    assessment: any;
    topicGeneration: any;
    questionType: string;
    questionIndex: number;
    totalQuestions: number;
    existingQuestionTexts: string[];
    targetDifficulty: 'Easy' | 'Medium' | 'Hard';
    targetPoints?: number;
    source: { type: string; label: string; excerpt: string } | null;
  }): Promise<string> {
    try {
      const response = await createChatCompletion(
        this.client,
        {
          model: this.model,
          max_tokens: OPENROUTER_MAX_OUTPUT_TOKENS,
          messages: [
            {
              role: 'user',
              content: GENERATE_SINGLE_QUESTION_PROMPT(payload),
            },
          ],
          response_format: { type: 'json_object' },
        },
        { purpose: 'assessment_generate_question' },
      );

      return response.choices[0].message.content ?? '{}';
    } catch (error) {
      if (error instanceof HttpException) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (/402|credits|can only afford|max_tokens/i.test(message)) {
        throw new InternalServerErrorException(
          ErrorMessageKey.GENERATION_AI_CREDITS_EXCEEDED,
        );
      }
      throw new InternalServerErrorException(
        ErrorMessageKey.GENERATION_AI_API_FAILED,
      );
    }
  }

  private parseAiResponse(rawContent: string): any {
    const text = String(rawContent ?? '').trim();
    if (!text) {
      throw new InternalServerErrorException(
        ErrorMessageKey.GENERATION_AI_INVALID_JSON,
      );
    }

    const candidates = new Set<string>();
    candidates.add(text);

    const withoutFences = text
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    if (withoutFences) candidates.add(withoutFences);

    const firstBrace = text.indexOf('{');
    const lastBrace = text.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      candidates.add(text.slice(firstBrace, lastBrace + 1));
    }

    const firstFenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (firstFenceMatch?.[1]?.trim()) {
      candidates.add(firstFenceMatch[1].trim());
    }

    for (const candidate of candidates) {
      const normalized = candidate
        .replace(/^\uFEFF/, '')
        .replace(/,\s*([}\]])/g, '$1');

      try {
        return JSON.parse(normalized);
      } catch {
        // try next candidate
      }
    }

    throw new InternalServerErrorException(
      ErrorMessageKey.GENERATION_AI_INVALID_JSON,
    );
  }

  /** Accept `{ questions: [...] }`, `{ question: {...} }`, or a bare question object. */
  private extractGeneratedQuestion(parsed: any): any | null {
    if (!parsed || typeof parsed !== 'object') return null;

    if (Array.isArray(parsed.questions) && parsed.questions.length > 0) {
      const first = parsed.questions.find(
        (item: unknown) => item && typeof item === 'object',
      );
      if (first) return first;
    }

    if (parsed.question && typeof parsed.question === 'object') {
      return parsed.question;
    }

    if (
      typeof parsed.text === 'string' &&
      parsed.text.trim() &&
      (parsed.type || Array.isArray(parsed.options))
    ) {
      return parsed;
    }

    return null;
  }

  /**
   * Concern 3: Transactional Update/Population
   */
  private async updateAssessmentDataWithAi(
    tenantId: number,
    courseId: number,
    assessmentId: number,
    dto: GenerateAssessmentDto,
    generatedData: any,
    onQuestionSaved?: (
      savedCount: number,
      total: number,
    ) => Promise<void> | void,
  ) {
    if (!Array.isArray(generatedData.questions)) {
      throw new InternalServerErrorException(
        ErrorMessageKey.ASSESSMENT_AI_INVALID_QUESTIONS_PAYLOAD,
      );
    }

    return await this.prisma.$transaction(
      async (tx) => {
        // Step A: Wipe clean potential existing configurations/stale iterations
        await tx.assessmentVersion.deleteMany({ where: { assessmentId } });
        await tx.questionClo.deleteMany({
          where: { question: { assessmentId } },
        });
        await tx.assessmentTopic.deleteMany({ where: { assessmentId } });
        await tx.question.deleteMany({ where: { assessmentId } });

        const updatedAssessment = await tx.assessment.update({
          where: { id: assessmentId },
          data: withPrismaJsonFields({
            ...(dto.assessment as Record<string, unknown>),
          }) as Prisma.AssessmentUpdateInput,
          select: { id: true, numberOfVersions: true },
        });

        // Step B: Bind chosen scope to AssessmentTopics layout
        await tx.assessmentTopic.createMany({
          data: Array.from(
            new Set(dto.topicGenerations.map((tg) => tg.topicId)),
          ).map((topicId) => ({ assessmentId, topicId })),
        });

        // Step C: Save generated questions and concrete configurations
        const savedQuestions: { id: number }[] = [];
        const totalQuestions = generatedData.questions.length;
        const allocatedDifficulties = allocateQuestionDifficulties(
          totalQuestions,
          dto.assessment?.difficulty,
        );

        for (const [index, q] of generatedData.questions.entries()) {
          const options = Array.isArray(q.options) ? q.options : [];
          const correctLetters = options
            .map((opt: any, index: number) =>
              opt?.isCorrect ? String.fromCharCode(65 + index) : null,
            )
            .filter(Boolean) as string[];
          const allowMultipleCorrect =
            Boolean(q.allowMultipleCorrect) || correctLetters.length > 1;
          const question = await tx.question.create({
            data: {
              text: q.text,
              type: q.type,
              explanation: q.explanation,
              points: q.points ?? 1,
              difficulty:
                allocatedDifficulties[index] ||
                normalizeQuestionDifficulty(q.difficulty),
              correctAnswer: correctLetters.join(',') || null,
              allowMultipleCorrect,
              assessmentId,
              tenantId,
              courseId,
              topicId: q.topicId,
              questionOptions: {
                create: options.map((opt: any) => ({
                  text: opt.text,
                  isCorrect: opt.isCorrect,
                  order: opt.order,
                })),
              },
            },
            select: { id: true },
          });

          savedQuestions.push(question);

          if (onQuestionSaved) {
            await onQuestionSaved(savedQuestions.length, totalQuestions);
          }
        }

        await this.createAssessmentVersionsWithShuffle(
          tx,
          updatedAssessment.id,
          savedQuestions,
          updatedAssessment.numberOfVersions,
        );

        // Return fully populated entity
        return tx.assessment.findUnique({
          where: { id: assessmentId },
          include: {
            assessmentTopics: true,
            questions: {
              include: {
                questionOptions: { orderBy: { order: 'asc' } },
              },
              orderBy: { id: 'asc' },
            },
            assessmentVersions: {
              include: {
                versionQuestions: {
                  orderBy: { order: 'asc' },
                  include: {
                    question: {
                      include: questionPaperInclude,
                    },
                  },
                },
              },
              orderBy: { id: 'asc' },
            },
          },
        });
      },
      { maxWait: 10000, timeout: 60000 },
    );
  }

  async update(
    tenantId: number,
    assessmentId: number,
    dto: UpdateAssessmentDto,
  ) {
    const assessment = await this.prisma.assessment.findFirst({
      where: { id: assessmentId, tenantId },
      select: { id: true, courseId: true, type: true },
    });

    if (!assessment) {
      throw new NotFoundException('Assessment not found');
    }

    const {
      topicIds,
      cloIds,
      questions,
      numberOfVersions,
      headerConfig,
      paperStyles,
      percentage: _ignoredPercentage,
      ...assessmentFields
    } = dto;

    const courseId = assessment.courseId;
    const previousType = assessment.type;
    const nextType =
      typeof assessmentFields.type === 'string' && assessmentFields.type.trim()
        ? assessmentFields.type
        : previousType;

    return await this.prisma.$transaction(async (tx) => {
      await tx.assessment.update({
        where: { id: assessmentId },
        data: {
          ...assessmentFields,
          numberOfVersions,
          ...(headerConfig !== undefined
            ? { headerConfig: toPrismaJson(headerConfig) }
            : {}),
          ...(paperStyles !== undefined
            ? { paperStyles: toPrismaJson(paperStyles) }
            : {}),
        },
      });

      if (topicIds) {
        const validTopics =
          topicIds.length > 0
            ? await tx.topic.findMany({
                where: {
                  id: { in: topicIds },
                  courseId,
                },
                select: { id: true },
              })
            : [];
        const validTopicIds = validTopics.map((topic) => topic.id);

        await tx.assessmentTopic.deleteMany({ where: { assessmentId } });

        if (validTopicIds.length) {
          await tx.assessmentTopic.createMany({
            data: validTopicIds.map((topicId) => ({
              assessmentId,
              topicId,
            })),
          });
        }
      }

      if (questions) {
        await tx.assessmentVersion.deleteMany({ where: { assessmentId } });
        await tx.questionClo.deleteMany({
          where: { question: { assessmentId } },
        });
        await tx.question.deleteMany({ where: { assessmentId } });

        const savedQuestions: { id: number }[] = [];

        for (const question of questions) {
          const { questionOptions, ...questionFields } = question;

          const savedQuestion = await tx.question.create({
            data: {
              ...questionFields,
              assessmentId,
              tenantId,
              questionClos: {
                create: (cloIds ?? []).map((cloId) => ({ cloId })),
              },
              questionOptions: {
                create: questionOptions.map((option) => ({
                  text: option.text,
                  isCorrect: option.isCorrect,
                  order: option.order,
                })),
              },
            },
            select: { id: true },
          });

          savedQuestions.push(savedQuestion);
        }

        const updatedAssessment = await tx.assessment.findUnique({
          where: { id: assessmentId },
          select: { numberOfVersions: true },
        });

        await this.createAssessmentVersionsWithShuffle(
          tx,
          assessmentId,
          savedQuestions,
          updatedAssessment?.numberOfVersions ?? 2,
        );
      } else if (numberOfVersions) {
        await this.rebuildAssessmentVersions(tx, assessmentId);
      }

      await this.redistributePercentagesForType(tx, {
        tenantId,
        courseId,
        type: nextType,
      });
      if (!assessmentsMatchType(previousType, nextType)) {
        await this.redistributePercentagesForType(tx, {
          tenantId,
          courseId,
          type: previousType,
        });
      }

      return tx.assessment.findUnique({
        where: { id: assessmentId },
        include: {
          assessmentTopics: true,
          questions: {
            include: {
              questionOptions: { orderBy: { order: 'asc' } },
            },
            orderBy: { id: 'asc' },
          },
          assessmentVersions: {
            include: {
              versionQuestions: {
                orderBy: { order: 'asc' },
                include: {
                  question: {
                    include: {
                      questionOptions: { orderBy: { order: 'asc' } },
                    },
                  },
                },
              },
            },
            orderBy: { id: 'asc' },
          },
        },
      });
    });
  }

  async addQuestion(
    tenantId: number,
    assessmentId: number,
    dto: AddQuestionDto,
  ) {
    const assessment = await this.prisma.assessment.findFirst({
      where: { id: assessmentId, tenantId },
      select: { id: true, courseId: true },
    });

    if (!assessment) {
      throw new NotFoundException('Assessment not found');
    }

    const cloIds = Array.from(new Set(dto.cloIds || []));
    if (cloIds.length === 0) {
      throw new BadRequestException(
        'At least one CLO is required for each question',
      );
    }
    const validClos = await this.prisma.clo.findMany({
      where: { id: { in: cloIds }, courseId: assessment.courseId },
      select: { id: true },
    });
    if (validClos.length !== cloIds.length) {
      throw new BadRequestException(
        'One or more CLO ids do not belong to this course',
      );
    }

    const last = await this.prisma.question.findFirst({
      where: { assessmentId },
      orderBy: [{ sortOrder: 'desc' }, { id: 'desc' }],
      select: { sortOrder: true },
    });
    const nextSortOrder = (last?.sortOrder || 0) + 1;

    const { questionOptions, cloIds: _cloIds, ...questionFields } = dto;
    const correctLetters = (questionOptions ?? [])
      .map((option, index) =>
        option.isCorrect ? String.fromCharCode(65 + index) : null,
      )
      .filter(Boolean) as string[];
    const allowMultipleCorrect =
      Boolean(questionFields.allowMultipleCorrect) || correctLetters.length > 1;
    const correctAnswer =
      correctLetters.join(',') || questionFields.correctAnswer;

    return await this.prisma.$transaction(async (tx) => {
      const question = await tx.question.create({
        data: {
          ...questionFields,
          sortOrder: questionFields.sortOrder || nextSortOrder,
          correctAnswer,
          allowMultipleCorrect,
          assessmentId,
          tenantId,
          courseId: assessment.courseId,
          questionClos: {
            create: cloIds.map((cloId) => ({ cloId })),
          },
          questionOptions: {
            create: (questionOptions || []).map((option) => ({
              text: option.text,
              isCorrect: option.isCorrect,
              order: option.order,
            })),
          },
        },
        include: {
          questionOptions: { orderBy: { order: 'asc' } },
          questionClos: true,
        },
      });

      await this.rebuildAssessmentVersions(tx, assessmentId);

      return question;
    });
  }

  async updateQuestion(
    tenantId: number,
    assessmentId: number,
    questionId: number,
    dto: UpdateQuestionDto,
  ) {
    const question = await this.prisma.question.findFirst({
      where: { id: questionId, assessmentId, tenantId },
      select: { id: true, courseId: true },
    });

    if (!question) {
      throw new NotFoundException('Question not found');
    }

    const { questionOptions, cloIds, ...questionFields } = dto;
    if (cloIds) {
      const uniqueCloIds = Array.from(new Set(cloIds));
      if (uniqueCloIds.length === 0) {
        throw new BadRequestException(
          'At least one CLO is required for each question',
        );
      }
      const validClos = await this.prisma.clo.findMany({
        where: { id: { in: uniqueCloIds }, courseId: question.courseId },
        select: { id: true },
      });
      if (validClos.length !== uniqueCloIds.length) {
        throw new BadRequestException(
          'One or more CLO ids do not belong to this course',
        );
      }
    }
    const correctLetters = (questionOptions ?? [])
      .map((option, index) =>
        option.isCorrect ? String.fromCharCode(65 + index) : null,
      )
      .filter(Boolean) as string[];
    const derived =
      questionOptions != null
        ? {
            correctAnswer:
              correctLetters.join(',') || questionFields.correctAnswer,
            allowMultipleCorrect:
              Boolean(questionFields.allowMultipleCorrect) ||
              correctLetters.length > 1,
          }
        : {};

    return await this.prisma.$transaction(async (tx) => {
      if (cloIds) {
        const uniqueCloIds = Array.from(new Set(cloIds));
        await tx.questionClo.deleteMany({ where: { questionId } });
        if (uniqueCloIds.length) {
          await tx.questionClo.createMany({
            data: uniqueCloIds.map((cloId) => ({ questionId, cloId })),
          });
        }
      }

      if (questionOptions) {
        await tx.questionOption.deleteMany({ where: { questionId } });
      }

      const updatedQuestion = await tx.question.update({
        where: { id: questionId },
        data: {
          ...questionFields,
          ...derived,
          ...(questionOptions
            ? {
                questionOptions: {
                  create: questionOptions.map((option) => ({
                    text: option.text,
                    isCorrect: option.isCorrect,
                    order: option.order,
                  })),
                },
              }
            : {}),
        },
        include: {
          questionOptions: { orderBy: { order: 'asc' } },
          questionClos: true,
        },
      });

      await this.rebuildAssessmentVersions(tx, assessmentId);

      return updatedQuestion;
    });
  }

  async enhanceQuestion(
    tenantId: number,
    assessmentId: number,
    questionId: number,
    dto: EnhanceQuestionDto,
  ) {
    const instruction = String(dto.prompt || '').trim();
    if (!instruction) {
      throw new BadRequestException('Enhancement prompt is required');
    }

    const question = await this.prisma.question.findFirst({
      where: { id: questionId, assessmentId, tenantId },
      include: {
        questionOptions: { orderBy: { order: 'asc' } },
        questionClos: {
          include: { Clo: { select: { id: true, code: true } } },
        },
        topic: { select: { id: true, title: true, topicNumber: true } },
        assessment: {
          select: {
            title: true,
            type: true,
            language: true,
            difficulty: true,
            allowMultipleCorrect: true,
          },
        },
      },
    });

    if (!question) {
      throw new NotFoundException('Question not found');
    }

    const cloCode = String(question.questionClos?.[0]?.Clo?.code || '').trim();
    const currentQuestion = {
      topicId: question.topicId,
      cloCode,
      type: question.type,
      text: question.text,
      explanation: question.explanation,
      points: question.points,
      difficulty: question.difficulty || 'Medium',
      allowMultipleCorrect: question.allowMultipleCorrect,
      options: (question.questionOptions || []).map((option) => ({
        text: option.text,
        isCorrect: option.isCorrect,
        order: option.order,
      })),
    };

    let raw = '{}';
    try {
      const response = await createChatCompletion(
        this.client,
        {
          model: this.model,
          max_tokens: OPENROUTER_MAX_OUTPUT_TOKENS,
          messages: [
            {
              role: 'user',
              content: ENHANCE_QUESTION_PROMPT({
                assessment: question.assessment,
                currentQuestion,
                instruction,
                targetDifficulty: normalizeQuestionDifficulty(question.difficulty),
              }),
            },
          ],
          response_format: { type: 'json_object' },
        },
        { purpose: 'assessment_enhance_question' },
      );
      raw = response.choices[0].message.content ?? '{}';
    } catch (error) {
      if (error instanceof HttpException) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (/402|credits|can only afford|max_tokens/i.test(message)) {
        throw new InternalServerErrorException(
          ErrorMessageKey.GENERATION_AI_CREDITS_EXCEEDED,
        );
      }
      throw new InternalServerErrorException(
        ErrorMessageKey.GENERATION_AI_API_FAILED,
      );
    }

    const generated = this.extractGeneratedQuestion(this.parseAiResponse(raw));
    if (!generated || typeof generated !== 'object') {
      throw new InternalServerErrorException(
        ErrorMessageKey.ASSESSMENT_AI_QUESTION_FAILED,
      );
    }

    const allowMultipleCorrectMcq = Boolean(
      question.assessment?.allowMultipleCorrect,
    );
    let options = Array.isArray(generated.options) ? generated.options : [];
    if (!options.length) {
      options = (question.questionOptions || []).map((option) => ({
        text: option.text,
        isCorrect: option.isCorrect,
        order: option.order,
      }));
    }
    const nextType = String(generated.type || question.type || 'MCQ').toUpperCase();
    if (nextType !== 'TRUE_FALSE' && !allowMultipleCorrectMcq) {
      let kept = false;
      options = options.map((opt: any) => {
        if (!opt?.isCorrect) return { ...opt, isCorrect: false };
        if (kept) return { ...opt, isCorrect: false };
        kept = true;
        return { ...opt, isCorrect: true };
      });
    }
    if (options.length && !options.some((opt: any) => opt?.isCorrect)) {
      options = options.map((opt: any, index: number) => ({
        ...opt,
        isCorrect: index === 0,
      }));
    }
    const correctLetters = options
      .map((opt: any, index: number) =>
        opt?.isCorrect ? String.fromCharCode(65 + index) : null,
      )
      .filter(Boolean) as string[];
    const allowMultipleCorrect =
      allowMultipleCorrectMcq &&
      (Boolean(generated.allowMultipleCorrect) || correctLetters.length > 1);

    return this.prisma.$transaction(async (tx) => {
      await tx.questionOption.deleteMany({ where: { questionId } });
      const updated = await tx.question.update({
        where: { id: questionId },
        data: {
          text: String(generated.text || question.text),
          type: nextType === 'TRUE_FALSE' ? 'TRUE_FALSE' : question.type,
          explanation:
            generated.explanation != null
              ? String(generated.explanation)
              : question.explanation,
          points: Number(generated.points) || question.points,
          difficulty: normalizeQuestionDifficulty(
            generated.difficulty || question.difficulty,
          ),
          correctAnswer: correctLetters.join(',') || question.correctAnswer,
          allowMultipleCorrect,
          questionOptions: {
            create: options.map((opt: any, index: number) => ({
              text: String(opt.text || ''),
              isCorrect: Boolean(opt.isCorrect),
              order: opt.order ?? index + 1,
            })),
          },
        },
        include: {
          questionOptions: { orderBy: { order: 'asc' } },
          questionClos: {
            include: { Clo: { select: { id: true, code: true } } },
          },
          topic: { select: { id: true, title: true, topicNumber: true } },
        },
      });
      await this.rebuildAssessmentVersions(tx, assessmentId);
      return updated;
    });
  }

  async reorderQuestions(
    tenantId: number,
    assessmentId: number,
    dto: ReorderQuestionsDto,
  ) {
    const assessment = await this.prisma.assessment.findFirst({
      where: { id: assessmentId, tenantId },
      select: { id: true },
    });
    if (!assessment) {
      throw new NotFoundException('Assessment not found');
    }

    const uniqueIds = Array.from(
      new Set(
        (dto.questionIds || [])
          .map((id) => Number(id))
          .filter((id) => Number.isFinite(id) && id > 0),
      ),
    );
    const existing = await this.prisma.question.findMany({
      where: { assessmentId, tenantId, id: { in: uniqueIds } },
      select: { id: true },
    });
    if (existing.length !== uniqueIds.length) {
      throw new BadRequestException('One or more questions were not found');
    }

    return this.prisma.$transaction(async (tx) => {
      await Promise.all(
        uniqueIds.map((questionId, index) =>
          tx.question.update({
            where: { id: questionId },
            data: { sortOrder: index + 1 },
          }),
        ),
      );
      await this.rebuildAssessmentVersions(tx, assessmentId);
      return { ok: true, questionIds: uniqueIds };
    });
  }

  async removeQuestion(
    tenantId: number,
    assessmentId: number,
    questionId: number,
  ) {
    const question = await this.prisma.question.findFirst({
      where: { id: questionId, assessmentId, tenantId },
      select: { id: true },
    });

    if (!question) {
      throw new NotFoundException('Question not found');
    }

    return await this.prisma.$transaction(async (tx) => {
      await tx.questionClo.deleteMany({ where: { questionId } });
      await tx.question.delete({ where: { id: questionId } });
      await this.rebuildAssessmentVersions(tx, assessmentId);

      return { id: questionId, deleted: true };
    });
  }

  async createVersionDownloads(tenantId: number, courseId: number) {
    const assessment = await this.getLatestAssessmentWithVersions(
      tenantId,
      courseId,
    );

    if (!assessment.assessmentVersions.length) {
      throw new NotFoundException(
        'No assessment versions found to download. Generate questions first.',
      );
    }

    return this.createAssessmentArchiveDownload(assessment);
  }

  async createVersionDownloadsByAssessmentId(
    tenantId: number,
    assessmentId: number,
  ) {
    const assessment = await this.getAssessmentWithVersionsById(
      tenantId,
      assessmentId,
    );

    if (!assessment.assessmentVersions.length) {
      throw new NotFoundException(
        'No assessment versions found to download. Generate questions first.',
      );
    }

    return this.createAssessmentArchiveDownload(assessment);
  }

  async getVersionDownloadFiles(tenantId: number, courseId: number) {
    const assessment = await this.getLatestAssessmentWithVersions(
      tenantId,
      courseId,
    );

    const baseUrl = `/courses/${courseId}/assessments/generate/ai/downloads`;

    return this.buildVersionDownloadList(assessment, baseUrl);
  }

  async getVersionDownloadFilesByAssessmentId(
    tenantId: number,
    assessmentId: number,
  ) {
    const assessment = await this.getAssessmentWithVersionsById(
      tenantId,
      assessmentId,
    );
    const baseUrl = `/assessments/${assessmentId}/downloads`;

    if (!assessment.assessmentVersions.length) {
      return {
        assessmentId: assessment.id,
        archiveUrl: `${baseUrl}/archive`,
        examFiles: [],
        answerSheetFiles: [],
        message: 'No assessment versions available yet. Generate questions first.',
      };
    }

    return this.buildVersionDownloadList(assessment, baseUrl);
  }

  async createVersionFileDownload(
    tenantId: number,
    courseId: number,
    versionId: number,
    kind: 'exam' | 'answer-sheet',
    format: 'pdf' | 'doc',
  ) {
    const assessment = await this.getLatestAssessmentWithVersions(
      tenantId,
      courseId,
    );

    return this.createVersionFileFromAssessment(
      assessment,
      versionId,
      kind,
      format,
    );
  }

  async createVersionFileDownloadByAssessmentId(
    tenantId: number,
    assessmentId: number,
    versionId: number,
    kind: 'exam' | 'answer-sheet',
    format: 'pdf' | 'doc',
  ) {
    const assessment = await this.getAssessmentWithVersionsById(
      tenantId,
      assessmentId,
    );

    return this.createVersionFileFromAssessment(
      assessment,
      versionId,
      kind,
      format,
    );
  }

  private createVersionFileFromAssessment(
    assessment: any,
    versionId: number,
    kind: 'exam' | 'answer-sheet',
    format: 'pdf' | 'doc',
  ) {
    const version = assessment.assessmentVersions.find(
      (assessmentVersion: any) => assessmentVersion.id === versionId,
    );

    if (!version) {
      throw new NotFoundException('Assessment version not found.');
    }

    const baseName = this.safeFilename(
      `${assessment.title}-${version.versionName}${
        kind === 'answer-sheet' ? '-answers' : ''
      }`,
    );
    const lines =
      kind === 'answer-sheet'
        ? this.buildAnswerSheetDocumentLines(assessment, version)
        : this.buildVersionDocumentLines(assessment, version);

    return {
      filename: `${baseName}.${format}`,
      contentType: format === 'pdf' ? 'application/pdf' : 'application/msword',
      buffer:
        format === 'pdf'
          ? this.createPdfBuffer(lines)
          : kind === 'exam'
            ? this.createExamDocBuffer(assessment, version)
            : this.createDocBuffer(lines),
    };
  }

  async getGenerationTopics(
    tenantId: number,
    courseId: number,
    type?: string,
  ) {
    const course = await this.prisma.course.findFirst({
      where: { id: courseId, tenantId },
      include: {
        assessments: {
          where: type ? { type } : undefined,
          orderBy: { id: 'asc' },
        },
        topics: {
          include: {
            topicClos: {
              include: {
                clo: true,
              },
            },
          },
          orderBy: { topicNumber: 'asc' },
        },
      },
    });

    if (!course) {
      throw new NotFoundException('Course not found');
    }

    return {
      courseId: course.id,
      assessments: course.assessments,
      topics: course.topics.map((topic) => ({
        id: topic.id,
        topicNumber: topic.topicNumber,
        title: topic.title,
        contactHours: topic.contactHours,
        clos: topic.topicClos.map((topicClo) => topicClo.clo),
      })),
      questionTypes: ACTIVE_GENERATION_QUESTION_TYPES,
    };
  }

  private async createAssessmentVersionsWithShuffle(
    tx: any,
    assessmentId: number,
    questions: { id: number; type?: string }[],
    numberOfVersions = 2,
  ): Promise<void> {
    const assessment = await tx.assessment.findUnique({
      where: { id: assessmentId },
      select: { id: true },
    });

    if (!assessment) {
      throw new NotFoundException('Assessment not found');
    }

    if (questions.length === 0) {
      return;
    }

    // Ensure each question has a type so we can keep MCQ / T-F bands.
    const typedQuestions: { id: number; type: string }[] = await (async () => {
      if (questions.every((q) => typeof q.type === 'string' && q.type)) {
        return questions.map((q) => ({
          id: q.id,
          type: String(q.type).toUpperCase(),
        }));
      }
      const rows = await tx.question.findMany({
        where: { id: { in: questions.map((q) => q.id) } },
        select: { id: true, type: true },
      });
      const byId = new Map(rows.map((row: any) => [row.id, row.type]));
      return questions.map((q) => ({
        id: q.id,
        type: String(byId.get(q.id) || 'MCQ').toUpperCase(),
      }));
    })();

    const safeNumberOfVersions = Math.max(1, numberOfVersions ?? 2);
    const versionNames = this.buildAssessmentVersionNames(safeNumberOfVersions);
    const usedOrders: string[] = [];
    // Version A: [MCQ…][TRUE_FALSE…] in paper order. Later versions shuffle
    // inside each band only — never mix types.
    const organized = this.organizeQuestionsByType(typedQuestions);

    for (const versionName of versionNames) {
      const version = await tx.assessmentVersion.create({
        data: {
          versionName,
          assessment: {
            connect: { id: assessment.id },
          },
        },
      });

      const versionIndex = versionNames.indexOf(versionName);
      const orderedQuestions =
        versionIndex === 0
          ? organized
          : this.shuffleQuestionsByTypeDistinctFrom(organized, usedOrders);
      usedOrders.push(orderedQuestions.map((q) => q.id).join('|'));

      if (orderedQuestions.length) {
        await tx.assessmentVersionQuestion.createMany({
          data: orderedQuestions.map((question, index) => ({
            assessmentVersionId: version.id,
            questionId: question.id,
            order: index + 1,
          })),
        });
      }
    }
  }

  /**
   * Persist a new assessment paper version (A→B→C…). Same questions; keeps
   * [MCQ…][TRUE_FALSE…] organization and only shuffles inside each band.
   * Updates `numberOfVersions` to match the stored version count (max 5).
   */
  async addVersion(tenantId: number, assessmentId: number) {
    const tid = requireTenantId(tenantId);
    const MAX_VERSIONS = 5;

    const assessment = await this.prisma.assessment.findFirst({
      where: { id: assessmentId, tenantId: tid },
      include: {
        questions: {
          select: { id: true, type: true },
          orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        },
        assessmentVersions: {
          include: {
            versionQuestions: {
              orderBy: { order: 'asc' },
              select: { questionId: true },
            },
          },
          orderBy: { id: 'asc' },
        },
      },
    });

    if (!assessment) {
      throw new NotFoundException('Assessment not found');
    }
    if (assessment.questions.length === 0) {
      throw new BadRequestException(ErrorMessageKey.ASSESSMENT_NO_QUESTIONS);
    }
    if (assessment.assessmentVersions.length >= MAX_VERSIONS) {
      throw new BadRequestException(
        ErrorMessageKey.ASSESSMENT_VERSIONS_MAX_REACHED,
      );
    }

    const typedQuestions = assessment.questions.map((question) => ({
      id: question.id,
      type: String(question.type || 'MCQ').toUpperCase(),
    }));
    const organized = this.organizeQuestionsByType(typedQuestions);
    const usedOrders = assessment.assessmentVersions.map((version) =>
      version.versionQuestions.map((row) => row.questionId).join('|'),
    );
    const orderedQuestions =
      assessment.assessmentVersions.length === 0
        ? organized
        : this.shuffleQuestionsByTypeDistinctFrom(organized, usedOrders);

    const nextIndex = assessment.assessmentVersions.length;
    const versionName = `Version ${this.getVersionLabel(nextIndex)}`;

    await this.prisma.$transaction(async (tx) => {
      await tx.assessmentVersion.create({
        data: {
          versionName,
          assessmentId,
          versionQuestions: {
            create: orderedQuestions.map((question, index) => ({
              questionId: question.id,
              order: index + 1,
            })),
          },
        },
      });
      await tx.assessment.update({
        where: { id: assessmentId },
        data: { numberOfVersions: nextIndex + 1 },
      });
    });

    return this.findOne(tid, assessmentId);
  }

  private async rebuildAssessmentVersions(tx: any, assessmentId: number) {
    const assessment = await tx.assessment.findUnique({
      where: { id: assessmentId },
      select: {
        numberOfVersions: true,
        questions: {
          select: { id: true, type: true },
          orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        },
      },
    });

    if (!assessment) {
      throw new NotFoundException('Assessment not found');
    }

    await tx.assessmentVersion.deleteMany({ where: { assessmentId } });
    await this.createAssessmentVersionsWithShuffle(
      tx,
      assessmentId,
      assessment.questions,
      assessment.numberOfVersions,
    );
  }

  private buildAssessmentVersionNames(numberOfVersions: number): string[] {
    return Array.from(
      { length: numberOfVersions },
      (_, index) => `Version ${this.getVersionLabel(index)}`,
    );
  }

  private getVersionLabel(index: number): string {
    let label = '';
    let current = index;

    do {
      label = String.fromCharCode(65 + (current % 26)) + label;
      current = Math.floor(current / 26) - 1;
    } while (current >= 0);

    return label;
  }

  private shuffleQuestions<T>(questions: T[]): T[] {
    const shuffled = [...questions];

    for (let index = shuffled.length - 1; index > 0; index--) {
      const swapIndex = Math.floor(Math.random() * (index + 1));
      [shuffled[index], shuffled[swapIndex]] = [
        shuffled[swapIndex],
        shuffled[index],
      ];
    }

    return shuffled;
  }

  private isTrueFalseType(type?: string) {
    const raw = String(type || '').toUpperCase();
    return raw.includes('TRUE') || raw.includes('FALSE') || raw === 'TF';
  }

  /** Paper layout: all MCQs, then all True/False. */
  private organizeQuestionsByType<T extends { type?: string }>(questions: T[]): T[] {
    const mcq = questions.filter((q) => !this.isTrueFalseType(q.type));
    const trueFalse = questions.filter((q) => this.isTrueFalseType(q.type));
    return [...mcq, ...trueFalse];
  }

  /**
   * Keep [MCQ…][TRUE_FALSE…] bands; shuffle order only inside each band.
   * Never returns an order already in `usedOrders` when another is possible.
   */
  private shuffleQuestionsByTypeDistinctFrom<T extends { id: number; type?: string }>(
    questions: T[],
    usedOrders: string[],
  ): T[] {
    const mcq = questions.filter((q) => !this.isTrueFalseType(q.type));
    const trueFalse = questions.filter((q) => this.isTrueFalseType(q.type));
    const organizedKey = [...mcq, ...trueFalse].map((q) => q.id).join('|');
    const blocked = new Set([organizedKey, ...usedOrders]);

    for (let attempt = 0; attempt < 32; attempt += 1) {
      const next = [
        ...(mcq.length < 2 ? mcq : this.shuffleQuestions(mcq)),
        ...(trueFalse.length < 2 ? trueFalse : this.shuffleQuestions(trueFalse)),
      ];
      const key = next.map((q) => q.id).join('|');
      if (!blocked.has(key)) return next;
    }
    if (mcq.length >= 2) {
      return [...mcq.slice(1), mcq[0], ...trueFalse];
    }
    if (trueFalse.length >= 2) {
      return [...mcq, ...trueFalse.slice(1), trueFalse[0]];
    }
    return [...mcq, ...trueFalse];
  }

  /**
   * Per-question points for a version, rescaled so they sum exactly to the
   * assessment's total marks (ratios kept, hundredths go to the largest
   * remainders). Falls back to the stored points when no total is set.
   */
  private versionQuestionPoints(assessment: any, version: any): number[] {
    const questions: any[] = (version?.versionQuestions ?? []).map(
      (versionQuestion: any) => versionQuestion.question,
    );
    const weights = questions.map((question) => {
      const value = Number(question?.points);
      return Number.isFinite(value) && value > 0 ? value : 1;
    });
    const total = [
      assessment?.totalMarks,
      assessment?.headerConfig?.totalMarks,
    ]
      .map((value) => (value === '' || value == null ? NaN : Number(value)))
      .find((value) => Number.isFinite(value) && value > 0);
    if (!total || weights.length === 0) return weights;

    const weightSum = weights.reduce((sum, weight) => sum + weight, 0);
    const totalCents = Math.round(total * 100);
    const exact = weights.map((weight) => (weight / weightSum) * totalCents);
    const cents = exact.map((value) => Math.floor(value));
    let leftover = totalCents - cents.reduce((sum, value) => sum + value, 0);
    const byRemainder = exact
      .map((value, index) => ({ index, remainder: value - Math.floor(value) }))
      .sort((a, b) => b.remainder - a.remainder || a.index - b.index);
    for (const { index } of byRemainder) {
      if (leftover <= 0) break;
      cents[index] += 1;
      leftover -= 1;
    }
    return cents.map((value) => value / 100);
  }

  /** The header's exam-name line always shows the assessment's own name. */
  private headerWithAssessmentName(assessment: any): unknown {
    const headerConfig = assessment?.headerConfig;
    const title = this.pickHeaderText(assessment?.title);
    if (!headerConfig || typeof headerConfig !== 'object' || !title) {
      return headerConfig;
    }
    return { ...(headerConfig as Record<string, unknown>), examName: title };
  }

  private buildVersionDocumentLines(assessment: any, version: any): string[] {
    const headerLines = this.buildAssessmentHeaderLines(
      this.headerWithAssessmentName(assessment),
    );
    const fallbackMeta = headerLines.length
      ? []
      : [
          assessment.title,
          `Course: ${assessment.course?.title ?? 'N/A'}`,
          assessment.duration ? `Duration: ${assessment.duration} minutes` : '',
          assessment.totalMarks ? `Total Marks: ${assessment.totalMarks}` : '',
          '',
        ];

    const lines = [
      ...headerLines,
      ...(headerLines.length ? [] : fallbackMeta),
    ].filter((line, index, all) => {
      if (line !== '') return true;
      return index === 0 || all[index - 1] !== '';
    });

    const points = this.versionQuestionPoints(assessment, version);
    version.versionQuestions.forEach((versionQuestion: any, index: number) => {
      const question = versionQuestion.question;
      lines.push(`${index + 1}. [${points[index]} pts] ${question.text}`);

      question.questionOptions?.forEach((option: any) => {
        lines.push(`   ${option.order}. ${option.text}`);
      });

      lines.push('');
    });

    return lines;
  }

  private pickHeaderText(value: unknown, fallback = '') {
    const next = String(value ?? '').trim();
    return next || fallback;
  }

  private formatExaminationDate(value: unknown) {
    const raw = this.pickHeaderText(value);
    if (!raw) return '';
    const date = new Date(`${raw}T00:00:00`);
    if (Number.isNaN(date.getTime())) return raw;
    const formatted = date.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
    const weekday = date.toLocaleDateString('en-US', { weekday: 'long' });
    return `${formatted} (${weekday}).`;
  }

  private semesterLabel(value: unknown) {
    const raw = this.pickHeaderText(value).toUpperCase();
    if (raw === 'FIRST') return 'First Semester';
    if (raw === 'SECOND') return 'Second Semester';
    if (raw === 'THIRD') return 'Third Semester';
    return this.pickHeaderText(value);
  }

  private hasAssessmentHeader(headerConfig: unknown) {
    if (!headerConfig || typeof headerConfig !== 'object') return false;
    const header = headerConfig as Record<string, unknown>;
    return Boolean(
      this.pickHeaderText(header.universityEn) ||
        this.pickHeaderText(header.universityAr) ||
        this.pickHeaderText(header.examName) ||
        this.pickHeaderText(header.courseName) ||
        this.pickHeaderText(header.facultyEn),
    );
  }

  private buildAssessmentHeaderLines(headerConfig: unknown): string[] {
    if (!this.hasAssessmentHeader(headerConfig)) return [];
    const header = headerConfig as Record<string, unknown>;

    const enLines = [
      header.countryEn,
      header.ministryEn,
      header.universityEn,
      header.facultyEn,
      header.sectionEn,
    ]
      .map((line) => this.pickHeaderText(line))
      .filter(Boolean);

    const arLines = [
      header.countryAr,
      header.ministryAr,
      header.universityAr,
      header.facultyAr,
      header.sectionAr,
    ]
      .map((line) => this.pickHeaderText(line))
      .filter(Boolean);

    const duration = this.pickHeaderText(header.durationMinutes)
      ? `${this.pickHeaderText(header.durationMinutes)} Minutes`
      : '';

    return [
      '================================================================================',
      ...enLines,
      ...arLines,
      '--------------------------------------------------------------------------------',
      this.pickHeaderText(header.academicYear)
        ? `Academic Year ${this.pickHeaderText(header.academicYear)}`
        : '',
      this.semesterLabel(header.semester),
      this.pickHeaderText(header.examName),
      this.pickHeaderText(header.courseName)
        ? `Course Name: ${this.pickHeaderText(header.courseName)}`
        : '',
      this.pickHeaderText(header.courseCode)
        ? `Course Code: ${this.pickHeaderText(header.courseCode)}`
        : '',
      '',
      `Date of Examination: ${this.formatExaminationDate(header.dateOfExamination)}`,
      `Duration: ${duration}`,
      `Time of Examination: ${this.pickHeaderText(header.timeOfExamination)}`,
      `Total Marks: ${this.pickHeaderText(header.totalMarks)}`,
      '',
      "Student's Name: ______________________________",
      'Academic ID: _____________',
      '================================================================================',
      '',
    ].filter((line, index, all) => {
      if (line !== '') return true;
      return index === 0 || all[index - 1] !== '';
    });
  }

  private buildAssessmentHeaderHtml(headerConfig: unknown): string {
    if (!this.hasAssessmentHeader(headerConfig)) return '';
    const header = headerConfig as Record<string, unknown>;
    const escape = (value: unknown) => this.escapeHtml(this.pickHeaderText(value));

    const enLines = [
      header.countryEn,
      header.ministryEn,
      header.universityEn,
      header.facultyEn,
      header.sectionEn,
    ]
      .map((line) => this.pickHeaderText(line))
      .filter(Boolean);

    const arLines = [
      header.countryAr,
      header.ministryAr,
      header.universityAr,
      header.facultyAr,
      header.sectionAr,
    ]
      .map((line) => this.pickHeaderText(line))
      .filter(Boolean);

    const duration = this.pickHeaderText(header.durationMinutes)
      ? `${this.pickHeaderText(header.durationMinutes)} Minutes`
      : '';

    return `
<div style="font-family:'Times New Roman',Times,serif;color:#000;margin-bottom:18px;">
  <div style="border-top:5px double #000;border-bottom:5px double #000;padding:10px 0;">
    <table style="width:100%;border-collapse:collapse;">
      <tr>
        <td style="width:40%;text-align:center;font-weight:700;font-size:14px;line-height:1.3;">
          ${enLines.map((line) => `<div>${escape(line)}</div>`).join('')}
        </td>
        <td style="width:20%;text-align:center;font-weight:700;font-size:18px;">
          ${escape(
            this.pickHeaderText(header.universityEn)
              .split(/\s+/)
              .slice(0, 2)
              .map((part) => part[0] || '')
              .join('')
              .toUpperCase() || 'U',
          )}
        </td>
        <td style="width:40%;text-align:center;font-weight:700;font-size:14px;line-height:1.3;direction:rtl;">
          ${arLines.map((line) => `<div>${escape(line)}</div>`).join('')}
        </td>
      </tr>
    </table>
  </div>
  <div style="text-align:center;padding-top:12px;font-size:16px;line-height:1.35;">
    ${this.pickHeaderText(header.academicYear) ? `<div style="font-weight:700;">Academic Year ${escape(header.academicYear)}</div>` : ''}
    ${this.semesterLabel(header.semester) ? `<div>${escape(this.semesterLabel(header.semester))}</div>` : ''}
    ${this.pickHeaderText(header.examName) ? `<div>${escape(header.examName)}</div>` : ''}
    ${this.pickHeaderText(header.courseName) ? `<div><strong>Course Name:</strong> ${escape(header.courseName)}</div>` : ''}
    ${this.pickHeaderText(header.courseCode) ? `<div><strong>Course Code:</strong> ${escape(header.courseCode)}</div>` : ''}
  </div>
  <table style="width:100%;margin-top:12px;font-size:14px;border-collapse:collapse;">
    <tr>
      <td style="width:58%;padding:3px 6px;"><strong>Date of Examination:</strong> ${escape(this.formatExaminationDate(header.dateOfExamination))}</td>
      <td style="width:42%;padding:3px 6px;"><strong>Duration:</strong> ${escape(duration)}</td>
    </tr>
    <tr>
      <td style="padding:3px 6px;"><strong>Time of Examination:</strong> ${escape(header.timeOfExamination)}</td>
      <td style="padding:3px 6px;"><strong>Total Marks:</strong> ${escape(header.totalMarks)}</td>
    </tr>
    <tr>
      <td style="padding:10px 6px 3px;"><strong>Student's Name:</strong> ______________________________</td>
      <td style="padding:10px 6px 3px;"><strong>Academic ID:</strong> _____________</td>
    </tr>
  </table>
  <div style="margin-top:14px;border-bottom:5px double #1f3b73;"></div>
</div>`;
  }

  private createExamDocBuffer(assessment: any, version: any): Buffer {
    const headerHtml = this.buildAssessmentHeaderHtml(
      this.headerWithAssessmentName(assessment),
    );
    const footerText = this.pickHeaderText(assessment.headerConfig?.footerText);
    const questionLines: string[] = [];

    if (headerHtml) {
      questionLines.push('');
    } else {
      questionLines.push(assessment.title || '');
      questionLines.push(`Course: ${assessment.course?.title ?? 'N/A'}`);
      if (assessment.duration) {
        questionLines.push(`Duration: ${assessment.duration} minutes`);
      }
      if (assessment.totalMarks) {
        questionLines.push(`Total Marks: ${assessment.totalMarks}`);
      }
      questionLines.push('');
    }

    const points = this.versionQuestionPoints(assessment, version);
    version.versionQuestions.forEach((versionQuestion: any, index: number) => {
      const question = versionQuestion.question;
      questionLines.push(
        `${index + 1}. [${points[index]} pts] ${question.text}`,
      );
      question.questionOptions?.forEach((option: any) => {
        questionLines.push(`   ${option.order}. ${option.text}`);
      });
      questionLines.push('');
    });

    const body = questionLines
      .map((line) =>
        line
          ? `<p>${this.escapeHtml(line)}</p>`
          : '<p style="mso-line-height-alt:1pt">&nbsp;</p>',
      )
      .join('');

    const footerHtml = footerText
      ? `<div style="margin-top:28px;padding-top:10px;border-top:1px solid #cbd5e1;font-size:12px;line-height:1.55;color:#334155;white-space:pre-wrap;">${this.escapeHtml(footerText)}</div>`
      : '';

    return Buffer.from(
      `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Assessment Version</title></head><body>${headerHtml}${body}${footerHtml}</body></html>`,
      'utf8',
    );
  }

  private buildAnswerSheetDocumentLines(assessment: any, version: any): string[] {
    const code = String(assessment.code || '').trim();
    const title = String(assessment.title || '').trim();
    const assessmentLabel =
      code && title
        ? title.toUpperCase().startsWith(code.toUpperCase())
          ? title
          : `${code} ${title}`
        : code || title || 'Assessment';
    const courseCode = String(assessment.course?.code || '').trim();
    const courseTitle = String(assessment.course?.title || 'N/A').trim();
    const courseLabel =
      courseCode && courseTitle
        ? `${courseCode} - ${courseTitle}`
        : courseCode || courseTitle;
    const lines = [
      `${assessmentLabel} - Answer Sheet`,
      `${version.versionName}`,
      `Course: ${courseLabel}`,
      '',
    ].filter(Boolean);

    version.versionQuestions.forEach((versionQuestion: any, index: number) => {
      const question = versionQuestion.question;
      const correctOptions =
        question.questionOptions
          ?.filter((option: any) => option.isCorrect)
          .map((option: any) => `${option.order}. ${option.text}`)
          .join('; ') ?? '';

      lines.push(`${index + 1}. ${question.text}`);
      lines.push(
        `Answer: ${correctOptions || question.correctAnswer || 'N/A'}`,
      );

      if (question.explanation) {
        lines.push(`Explanation: ${question.explanation}`);
      }

      lines.push('');
    });

    return lines;
  }

  private createAssessmentArchiveDownload(assessment: any) {
    const files = assessment.assessmentVersions.flatMap((version: any) => {
      const baseName = this.safeFilename(
        `${assessment.title}-${version.versionName}`,
      );
      const lines = this.buildVersionDocumentLines(assessment, version);
      const answerLines = this.buildAnswerSheetDocumentLines(
        assessment,
        version,
      );

      return [
        {
          filename: `exams/${baseName}.pdf`,
          buffer: this.createPdfBuffer(lines),
        },
        {
          filename: `exams/${baseName}.doc`,
          buffer: this.createExamDocBuffer(assessment, version),
        },
        {
          filename: `answer-sheets/${baseName}-answers.pdf`,
          buffer: this.createPdfBuffer(answerLines),
        },
        {
          filename: `answer-sheets/${baseName}-answers.doc`,
          buffer: this.createDocBuffer(answerLines),
        },
      ];
    });

    return {
      filename: `${this.safeFilename(assessment.title)}-versions.zip`,
      contentType: 'application/zip',
      buffer: this.createZipBuffer(files),
    };
  }

  private buildVersionDownloadList(assessment: any, baseUrl: string) {
    return {
      assessmentId: assessment.id,
      archiveUrl: `${baseUrl}/archive`,
      examFiles: assessment.assessmentVersions.flatMap((version: any) =>
        this.buildDownloadFileEntries(
          baseUrl,
          assessment.title,
          version.id,
          version.versionName,
          'exams',
        ),
      ),
      answerSheetFiles: assessment.assessmentVersions.flatMap((version: any) =>
        this.buildDownloadFileEntries(
          baseUrl,
          `${assessment.title} Answers`,
          version.id,
          version.versionName,
          'answer-sheets',
        ),
      ),
    };
  }

  private async getLatestAssessmentWithVersions(
    tenantId: number,
    courseId: number,
  ) {
    const assessment = await this.prisma.assessment.findFirst({
      where: { tenantId, courseId },
      orderBy: { updatedAt: 'desc' },
      include: {
        course: { select: { title: true } },
        questions: { select: { id: true, type: true }, orderBy: { id: 'asc' } },
        assessmentVersions: {
          orderBy: { id: 'asc' },
          include: {
            versionQuestions: {
              orderBy: { order: 'asc' },
              include: {
                question: {
                  include: questionPaperInclude,
                },
              },
            },
          },
        },
      },
    });

    if (!assessment) {
      throw new NotFoundException('Assessment not found for this course.');
    }

    return this.ensureAssessmentHasVersions(assessment);
  }

  private async getAssessmentWithVersionsById(
    tenantId: number,
    assessmentId: number,
  ) {
    const assessment = await this.prisma.assessment.findFirst({
      where: { id: assessmentId, tenantId },
      include: {
        course: { select: { title: true } },
        questions: { select: { id: true, type: true }, orderBy: { id: 'asc' } },
        assessmentVersions: {
          orderBy: { id: 'asc' },
          include: {
            versionQuestions: {
              orderBy: { order: 'asc' },
              include: {
                question: {
                  include: questionPaperInclude,
                },
              },
            },
          },
        },
      },
    });

    if (!assessment) {
      throw new NotFoundException('Assessment not found.');
    }

    return this.ensureAssessmentHasVersions(assessment);
  }

  /**
   * Rebuild shuffled paper versions when questions exist but versions are missing
   * (common after interrupted generation or edit/append flows).
   */
  private async ensureAssessmentHasVersions<
    T extends {
      id: number;
      numberOfVersions?: number | null;
      questions?: { id: number }[];
      assessmentVersions: unknown[];
    },
  >(assessment: T): Promise<T> {
    if (assessment.assessmentVersions.length > 0) {
      return assessment;
    }

    const questionIds =
      assessment.questions?.map((question) => ({ id: question.id })) ?? [];

    if (questionIds.length === 0) {
      return assessment;
    }

    await this.createAssessmentVersionsWithShuffle(
      this.prisma,
      assessment.id,
      questionIds,
      assessment.numberOfVersions ?? 2,
    );

    const refreshed = await this.prisma.assessment.findFirst({
      where: { id: assessment.id },
      include: {
        course: { select: { title: true } },
        questions: { select: { id: true, type: true }, orderBy: { id: 'asc' } },
        assessmentVersions: {
          orderBy: { id: 'asc' },
          include: {
            versionQuestions: {
              orderBy: { order: 'asc' },
              include: {
                question: {
                  include: questionPaperInclude,
                },
              },
            },
          },
        },
      },
    });

    return ((refreshed as unknown) as T) || assessment;
  }

  private buildDownloadFileEntries(
    baseUrl: string,
    title: string,
    versionId: number,
    versionName: string,
    kind: 'exams' | 'answer-sheets',
  ) {
    const baseName = this.safeFilename(`${title}-${versionName}`);

    return [
      {
        filename: `${baseName}.pdf`,
        format: 'pdf',
        url: `${baseUrl}/${kind}/${versionId}/pdf`,
      },
      {
        filename: `${baseName}.doc`,
        format: 'doc',
        url: `${baseUrl}/${kind}/${versionId}/doc`,
      },
    ];
  }

  private createPdfBuffer(lines: string[]): Buffer {
    const wrappedLines = lines.flatMap((line) => this.wrapText(line, 92));
    const pages = this.chunk(wrappedLines, 48);
    const objects: string[] = [];

    objects.push('<< /Type /Catalog /Pages 2 0 R >>');
    objects.push(
      `<< /Type /Pages /Kids [${pages
        .map((_, index) => `${3 + index * 2} 0 R`)
        .join(' ')}] /Count ${pages.length} >>`,
    );

    pages.forEach((pageLines, index) => {
      const pageObjectNumber = 3 + index * 2;
      const contentObjectNumber = pageObjectNumber + 1;
      const content = [
        'BT',
        '/F1 11 Tf',
        '50 780 Td',
        '14 TL',
        ...pageLines.map((line) => `(${this.escapePdfText(line)}) Tj T*`),
        'ET',
      ].join('\n');

      objects.push(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> /Contents ${contentObjectNumber} 0 R >>`,
      );
      objects.push(
        `<< /Length ${Buffer.byteLength(content, 'utf8')} >>\nstream\n${content}\nendstream`,
      );
    });

    let pdf = '%PDF-1.4\n';
    const offsets = [0];

    objects.forEach((object, index) => {
      offsets.push(Buffer.byteLength(pdf, 'utf8'));
      pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    });

    const xrefOffset = Buffer.byteLength(pdf, 'utf8');
    pdf += `xref\n0 ${objects.length + 1}\n`;
    pdf += '0000000000 65535 f \n';
    offsets.slice(1).forEach((offset) => {
      pdf += `${offset.toString().padStart(10, '0')} 00000 n \n`;
    });
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n`;
    pdf += `startxref\n${xrefOffset}\n%%EOF`;

    return Buffer.from(pdf, 'utf8');
  }

  private createDocBuffer(lines: string[]): Buffer {
    const body = lines
      .map((line) =>
        line
          ? `<p>${this.escapeHtml(line)}</p>`
          : '<p style="mso-line-height-alt:1pt">&nbsp;</p>',
      )
      .join('');

    return Buffer.from(
      `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Assessment Version</title></head><body>${body}</body></html>`,
      'utf8',
    );
  }

  private createZipBuffer(
    files: { filename: string; buffer: Buffer }[],
  ): Buffer {
    const localParts: Buffer[] = [];
    const centralParts: Buffer[] = [];
    let offset = 0;

    files.forEach((file) => {
      const name = Buffer.from(file.filename, 'utf8');
      const crc = this.crc32(file.buffer);
      const localHeader = Buffer.alloc(30);

      localHeader.writeUInt32LE(0x04034b50, 0);
      localHeader.writeUInt16LE(20, 4);
      localHeader.writeUInt16LE(0x0800, 6);
      localHeader.writeUInt16LE(0, 8);
      localHeader.writeUInt32LE(0, 10);
      localHeader.writeUInt32LE(crc, 14);
      localHeader.writeUInt32LE(file.buffer.length, 18);
      localHeader.writeUInt32LE(file.buffer.length, 22);
      localHeader.writeUInt16LE(name.length, 26);
      localHeader.writeUInt16LE(0, 28);

      localParts.push(localHeader, name, file.buffer);

      const centralHeader = Buffer.alloc(46);
      centralHeader.writeUInt32LE(0x02014b50, 0);
      centralHeader.writeUInt16LE(20, 4);
      centralHeader.writeUInt16LE(20, 6);
      centralHeader.writeUInt16LE(0x0800, 8);
      centralHeader.writeUInt16LE(0, 10);
      centralHeader.writeUInt32LE(0, 12);
      centralHeader.writeUInt32LE(crc, 16);
      centralHeader.writeUInt32LE(file.buffer.length, 20);
      centralHeader.writeUInt32LE(file.buffer.length, 24);
      centralHeader.writeUInt16LE(name.length, 28);
      centralHeader.writeUInt16LE(0, 30);
      centralHeader.writeUInt16LE(0, 32);
      centralHeader.writeUInt16LE(0, 34);
      centralHeader.writeUInt16LE(0, 36);
      centralHeader.writeUInt32LE(0, 38);
      centralHeader.writeUInt32LE(offset, 42);

      centralParts.push(centralHeader, name);
      offset += localHeader.length + name.length + file.buffer.length;
    });

    const centralSize = centralParts.reduce(
      (sum, part) => sum + part.length,
      0,
    );
    const endRecord = Buffer.alloc(22);

    endRecord.writeUInt32LE(0x06054b50, 0);
    endRecord.writeUInt16LE(0, 4);
    endRecord.writeUInt16LE(0, 6);
    endRecord.writeUInt16LE(files.length, 8);
    endRecord.writeUInt16LE(files.length, 10);
    endRecord.writeUInt32LE(centralSize, 12);
    endRecord.writeUInt32LE(offset, 16);
    endRecord.writeUInt16LE(0, 20);

    return Buffer.concat([...localParts, ...centralParts, endRecord]);
  }

  private crc32(buffer: Buffer): number {
    let crc = 0xffffffff;

    for (const byte of buffer) {
      crc = (crc >>> 8) ^ this.crc32Table[(crc ^ byte) & 0xff];
    }

    return (crc ^ 0xffffffff) >>> 0;
  }

  private readonly crc32Table = Array.from({ length: 256 }, (_, index) => {
    let crc = index;

    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }

    return crc >>> 0;
  });

  private wrapText(text: string, maxLength: number): string[] {
    if (!text) {
      return [''];
    }

    const words = text.split(/\s+/);
    const lines: string[] = [];
    let currentLine = '';

    words.forEach((word) => {
      if (`${currentLine} ${word}`.trim().length > maxLength) {
        lines.push(currentLine);
        currentLine = word;
        return;
      }

      currentLine = `${currentLine} ${word}`.trim();
    });

    if (currentLine) {
      lines.push(currentLine);
    }

    return lines;
  }

  private chunk<T>(items: T[], size: number): T[][] {
    const chunks: T[][] = [];

    for (let index = 0; index < items.length; index += size) {
      chunks.push(items.slice(index, index + size));
    }

    return chunks.length ? chunks : [[]];
  }

  private escapePdfText(text: string): string {
    return text
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');
  }

  private escapeHtml(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  private safeFilename(value: string): string {
    return value
      .trim()
      .replace(/[^a-z0-9]+/gi, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase();
  }

  // =========================================================================
  // CORE FETCH / DATA MANAGEMENT OPERATIONS
  // =========================================================================

  async findOne(tenantId: number, assessmentId: number) {
    const tid = requireTenantId(tenantId);
    const assessment = await this.prisma.assessment.findFirst({
      where: { id: assessmentId, tenantId: tid },
      include: {
        course: {
          select: {
            id: true,
            title: true,
            code: true,
            academicYear: true,
            semester: true,
            _count: { select: { students: true } },
          },
        },
        assessmentTopics: {
          include: {
            topic: {
              include: {
                questions: {
                  where: { assessmentId },
                  include: {
                    questionOptions: { orderBy: { order: 'asc' } },
                  },
                  orderBy: { id: 'asc' },
                },
              },
            },
          },
          orderBy: { topicId: 'asc' },
        },
        assessmentClos: {
          include: {
            clo: { select: { id: true, code: true, description: true } },
          },
        },
        questions: {
          include: questionPaperInclude,
          orderBy: { id: 'asc' },
        },
        assessmentVersions: {
          include: {
            versionQuestions: {
              orderBy: { order: 'asc' },
              include: {
                question: {
                  include: questionPaperInclude,
                },
              },
            },
          },
          orderBy: { id: 'asc' },
        },
      },
    });
    if (!assessment) {
      throw new NotFoundException('Assessment not found');
    }
    return assessment;
  }

  findByTenant(tenantId: number) {
    const tid = requireTenantId(tenantId);
    return this.prisma.assessment.findMany({
      where: { tenantId: tid },
      select: {
        id: true,
        title: true,
        type: true,
        totalMarks: true,
        duration: true,
        tenantId: true,
        isPublished: true,
        numberOfStudentIdDigits: true,
        createdAt: true,
        updatedAt: true,
        generationConfig: true,
        academicYear: true,
        semester: true,
        _count: { select: { questions: true } },
        course: {
          select: {
            id: true,
            title: true,
            code: true,
            tenantId: true,
            academicYear: true,
            semester: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  findAll(tenantId: number, courseId: number) {
    const tid = requireTenantId(tenantId);
    const questionCloInclude = questionPaperInclude;

    return this.prisma.assessment.findMany({
      where: { tenantId: tid, courseId },
      include: {
        questions: {
          include: questionCloInclude,
          orderBy: { id: 'asc' },
        },
        assessmentTopics: {
          include: {
            topic: {
              include: {
                questions: {
                  include: questionCloInclude,
                },
              },
            },
          },
          orderBy: { topicId: 'asc' },
        },
        assessmentVersions: {
          include: {
            versionQuestions: {
              orderBy: { order: 'asc' },
              include: {
                question: {
                  include: questionCloInclude,
                },
              },
            },
          },
          orderBy: { id: 'asc' },
        },
      },
    });
  }

  async remove(tenantId: number, id: number) {
    const tid = requireTenantId(tenantId);
    const assessment = await this.prisma.assessment.findFirst({
      where: { id, tenantId: tid },
    });
    if (!assessment) {
      throw new NotFoundException('Assessment is not found');
    }
    // questions, question_clos and assessment_topic reference assessments
    // without ON DELETE CASCADE, so they must go first.
    return await this.prisma.$transaction(
      async (tx) => {
        const questionIds = (
          await tx.question.findMany({
            where: { assessmentId: id },
            select: { id: true },
          })
        ).map((question) => question.id);
        if (questionIds.length > 0) {
          await tx.questionClo.deleteMany({
            where: { questionId: { in: questionIds } },
          });
          await tx.question.deleteMany({ where: { id: { in: questionIds } } });
        }
        await tx.assessmentTopic.deleteMany({ where: { assessmentId: id } });
        const deleted = await tx.assessment.delete({ where: { id } });
        await this.redistributePercentagesForType(tx, {
          tenantId: tid,
          courseId: assessment.courseId,
          type: assessment.type,
        });
        return deleted;
      },
      { maxWait: 15_000, timeout: 60_000 },
    );
  }
}
