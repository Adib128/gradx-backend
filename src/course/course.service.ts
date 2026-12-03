import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { CreateCourseDto } from './dto/create-course.dto';
import { UpdateCourseDto } from './dto/update-course.dto';
import { PrismaService } from 'prisma/prisma.service';
import { CourseQueryDto } from './dto/course-query.dto';
import { academicYearMatchValues } from './utils/academic-year.util';

import { paginate } from 'src/common/helpers/paginate.helper';
import { Job, Queue } from 'bullmq';
import { InjectQueue } from '@nestjs/bullmq';
import { ErrorMessageKey } from 'src/common/constants/error-message';
import { BULL_GENERATION_JOB_RETENTION } from 'src/common/constants/bull-job.constants';
import { generationErrorPayload } from 'src/common/helpers/generation-error.helper';
import { COURSE_EXTRACTION_QUEUE } from './course.constants';
import {
  deleteCourseExtractionUpload,
  storeCourseExtractionUpload,
} from './utils/course-extraction-storage.util';
import { GenerationStatus } from 'generated/prisma/enums';
import { Prisma } from 'generated/prisma/client';
import {
  normalizeClosForStorage,
  remapMappedClos,
} from './utils/normalize-clos';
import { requireTenantId } from 'src/common/helpers/require-tenant.helper';
import { CourseAIService } from './course-ai.service';
import type { Response } from 'express';
import { runWithAiContext } from 'src/common/helpers/openrouter-chat.helper';
import {
  mergeReferencesPreservingBodies,
  normalizeReferencesForStorage,
  slimReferencesForClient,
} from './utils/normalize-course-confirm.util';
import { ReferenceVectorService } from 'src/reference-vector/reference-vector.service';
import {
  extractReferenceDocumentText,
  MAX_REFERENCE_UPLOAD_BYTES,
} from './utils/extract-reference-document.util';
import {
  resolveTenantReferenceFilePath,
  storeReferenceDocumentFile,
} from './utils/reference-document-storage.util';
import { extractReferenceFigureAssets } from './utils/extract-reference-figures.util';
import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import {
  mergeAssessmentPlanTiming,
  normalizeFacilityRows,
  pickCourseSpecFields,
  type CourseSpecFields,
} from './utils/course-spec-fields.util';
import { serializeGradeBands } from './utils/course-report-scoring.util';

type ExtractStreamSection = {
  id: string;
  percent: number;
  message: string;
  pick: (result: Record<string, unknown>) => Record<string, unknown>;
};

const EXTRACT_STREAM_SECTIONS: ExtractStreamSection[] = [
  {
    id: 'details',
    percent: 58,
    message: 'Course details prepared',
    pick: (result) => ({
      title: result.title ?? null,
      code: result.code ?? null,
      program: result.program ?? null,
      department: result.department ?? null,
      college: result.college ?? null,
      institution: result.institution ?? null,
      version: result.version ?? null,
      lastRevisionDate: result.lastRevisionDate ?? null,
      description: result.description ?? null,
      creditHours: result.creditHours ?? null,
      creditHoursDetail: result.creditHoursDetail ?? null,
      courseTypeScope: result.courseTypeScope ?? null,
      courseTypeOther: result.courseTypeOther ?? null,
      courseRequirement: result.courseRequirement ?? null,
      level: result.level ?? null,
      passRate: result.passRate ?? null,
      assessmentPassRate: result.assessmentPassRate ?? null,
      teachingMode: result.teachingMode ?? null,
      totalContactHours: result.totalContactHours ?? null,
      lectureHours: result.lectureHours ?? null,
      labHours: result.labHours ?? null,
      fieldHours: result.fieldHours ?? null,
      tutorialHours: result.tutorialHours ?? null,
      otherContactHours: result.otherContactHours ?? null,
      otherContactHoursLabel: result.otherContactHoursLabel ?? null,
    }),
  },
  {
    id: 'teachingModes',
    percent: 66,
    message: 'Teaching modes prepared',
    pick: (result) => ({ teachingModes: result.teachingModes ?? [] }),
  },
  {
    id: 'clos',
    percent: 74,
    message: 'Learning outcomes prepared',
    pick: (result) => ({ clos: result.clos ?? [] }),
  },
  {
    id: 'topics',
    percent: 82,
    message: 'Topics prepared',
    pick: (result) => ({
      topics: result.topics ?? [],
      topicsTotalHours: result.topicsTotalHours ?? null,
    }),
  },
  {
    id: 'assessments',
    percent: 90,
    message: 'Assessments prepared',
    pick: (result) => ({
      assessments: result.assessments ?? [],
      assessmentsTotalPercentage: result.assessmentsTotalPercentage ?? null,
    }),
  },
  {
    id: 'resources',
    percent: 94,
    message: 'Resources & references prepared',
    pick: (result) => ({
      prerequisites: result.prerequisites ?? [],
      coRequisites: result.coRequisites ?? [],
      mainObjective: result.mainObjective ?? null,
      requiredFacilitiesAndEquipment:
        result.requiredFacilitiesAndEquipment ?? [],
      references: result.references ?? [],
    }),
  },
  {
    id: 'quality',
    percent: 97,
    message: 'Course quality & approval prepared',
    pick: (result) => ({
      courseQualityAssessment: result.courseQualityAssessment ?? [],
      approvalCouncil: result.approvalCouncil ?? null,
      approvalReferenceNo: result.approvalReferenceNo ?? null,
      approvalDate: result.approvalDate ?? null,
    }),
  },
];

@Injectable()
export class CourseService {
  private readonly logger = new Logger(CourseService.name);

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(COURSE_EXTRACTION_QUEUE)
    private readonly extractionQueue: Queue,
    private readonly courseAIService: CourseAIService,
    private readonly referenceVectorService: ReferenceVectorService,
  ) {}

  async confirmAndSave(tenantId: number, createCourseDto: CreateCourseDto) {
    const {
      clos: rawClos,
      topics: rawTopics,
      assessments = [],
      references,
      prerequisites,
      coRequisites,
      teachingModes,
      requiredFacilitiesAndEquipment,
      title,
      code,
      program,
      description,
      creditHours,
      level,
      passRate,
      assessmentPassRate,
      gradeBands,
      teachingMode,
      totalContactHours,
      lectureHours,
      labHours,
      academicYear,
      semester,
      mainObjective,
    } = createCourseDto;

    await this.assertCourseCodeAvailable(tenantId, code, {
      academicYear,
      semester,
    });

    const { clos, codeRemap } = normalizeClosForStorage(rawClos ?? []);
    const topics = (rawTopics ?? []).map((topic, index) => ({
      topicNumber:
        Number(topic.topicNumber) > 0 ? Number(topic.topicNumber) : index + 1,
      title: String(topic.title ?? '').trim() || `Topic ${index + 1}`,
      contactHours:
        Number(topic.contactHours) > 0 ? Math.round(Number(topic.contactHours)) : 3,
      mappedClos: remapMappedClos(topic.mappedClos, codeRemap),
    }));

    // Ensure unique topic numbers within the course payload.
    const seenTopicNumbers = new Set<number>();
    for (const topic of topics) {
      let nextNumber = topic.topicNumber;
      while (seenTopicNumbers.has(nextNumber)) {
        nextNumber += 1;
      }
      topic.topicNumber = nextNumber;
      seenTopicNumbers.add(nextNumber);
    }

    await this.fillUnmappedTopicClos(clos, topics);

    try {
      const saved = await this.prisma.$transaction(async (tx) => {
        const assessmentPlan = (assessments ?? [])
          .map((assessment) => ({
            title: String(assessment.title ?? '').trim() || null,
            type: assessment.type,
            timing: assessment.timing ?? null,
            percentage:
              assessment.percentage != null &&
              Number.isFinite(Number(assessment.percentage))
                ? Math.round(Number(assessment.percentage))
                : null,
          }))
          .filter((item) => Boolean(item.title && item.type));

        const sanitizedReferences = normalizeReferencesForStorage(references);

        const courseCreateData: Prisma.CourseUncheckedCreateInput = {
          title,
          code: code ?? null,
          program: program ?? null,
          description: description ?? null,
          creditHours: creditHours ?? null,
          level: level ?? null,
          passRate:
            passRate != null && Number.isFinite(Number(passRate))
              ? Math.min(100, Math.max(0, Math.round(Number(passRate))))
              : 70,
          assessmentPassRate:
            assessmentPassRate != null && Number.isFinite(Number(assessmentPassRate))
              ? Math.min(100, Math.max(0, Math.round(Number(assessmentPassRate))))
              : 70,
          ...(gradeBands != null
            ? {
                gradeBands: serializeGradeBands(
                  gradeBands,
                ) as unknown as Prisma.InputJsonValue,
              }
            : {}),
          teachingMode: teachingMode ?? null,
          totalContactHours: totalContactHours ?? null,
          lectureHours: lectureHours ?? null,
          labHours: labHours ?? null,
          academicYear: academicYear ?? null,
          semester: semester ?? null,
          mainObjective: mainObjective ?? null,
          ...pickCourseSpecFields(createCourseDto),
          tenantId,
          prerequisites: prerequisites ?? [],
          coRequisites: coRequisites ?? [],
          teachingModes: (teachingModes ?? []) as Prisma.InputJsonValue,
          requiredFacilitiesAndEquipment:
            (requiredFacilitiesAndEquipment ?? []) as Prisma.InputJsonValue,
          references: sanitizedReferences as Prisma.InputJsonValue,
          assessmentPlan: assessmentPlan as Prisma.InputJsonValue,
        };

        const course = await tx.course.create({
          data: courseCreateData,
        });

        const createdClos = await Promise.all(
          clos.map((clo) =>
            tx.clo.create({
              data: {
                code: clo.code,
                category: clo.category || '',
                programCLOCode: clo.programCLOCode ?? null,
                description: clo.description,
                teachingStrategies: clo.teachingStrategies ?? [],
                assessmentMethods: clo.assessmentMethods ?? [],
                courseId: course.id,
              },
            }),
          ),
        );

        const cloCodeToId = new Map<string, number>(
          createdClos
            .filter((clo) => typeof clo.code === 'string' && clo.code.trim())
            .map((clo) => [clo.code, clo.id]),
        );

        // Create topics first, then one TopicClo batch — fewer Neon round-trips
        // so the interactive transaction stays under timeout on remote DB latency.
        const createdTopics = await Promise.all(
          topics.map(async (topic) => {
            const { mappedClos: _mappedClos, ...topicData } = topic;
            return tx.topic.create({
              data: {
                ...topicData,
                courseId: course.id,
              },
            });
          }),
        );

        const topicCloRows: Array<{ topicId: number; cloId: number }> = [];
        for (let i = 0; i < topics.length; i++) {
          const mappedClosCodes = Array.isArray(topics[i].mappedClos)
            ? topics[i].mappedClos
            : [];
          const topicId = createdTopics[i]?.id;
          if (!topicId || mappedClosCodes.length === 0) continue;

          for (const mappedCode of mappedClosCodes) {
            if (typeof mappedCode !== 'string') continue;
            const cloId = cloCodeToId.get(mappedCode);
            if (typeof cloId === 'number') {
              topicCloRows.push({ topicId, cloId });
            }
          }
        }

        if (topicCloRows.length > 0) {
          const uniqueRows = Array.from(
            new Map(
              topicCloRows.map((row) => [`${row.topicId}:${row.cloId}`, row]),
            ).values(),
          );
          await tx.topicClo.createMany({
            data: uniqueRows,
            skipDuplicates: true,
          });
        }

        // Syllabus only stores assessment type plan metadata on the course.
        // Real Assessment records are created later by the user.

        return {
          ...course,
          topics: createdTopics,
          assessments: [],
          assessmentPlan,
        };
      }, {
        // Neon round-trips often exceed Prisma's default 5s interactive timeout.
        maxWait: 15_000,
        timeout: 60_000,
      });
      await this.referenceVectorService.enqueueCourseSync(saved.id, { tenantId });
      return saved;
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof ConflictException ||
        error instanceof NotFoundException
      ) {
        throw error;
      }

      const anyError = error as {
        name?: string;
        code?: string;
        message?: string;
        meta?: unknown;
        cause?: unknown;
      };
      console.error('[confirmAndSave] failed', {
        name: anyError?.name,
        code: anyError?.code,
        message: anyError?.message?.slice?.(0, 800) ?? String(error),
        meta: anyError?.meta,
        cause: anyError?.cause,
      });

      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === 'P2002') {
          throw new ConflictException(ErrorMessageKey.TOPIC_EXIST);
        }
        // P2028 = interactive transaction expired (latency), not payload validation.
        if (error.code === 'P2028') {
          throw new BadRequestException(ErrorMessageKey.DATABASE_UNAVAILABLE);
        }
        throw new BadRequestException(ErrorMessageKey.VALIDATION_FAILED);
      }

      if (error instanceof Prisma.PrismaClientValidationError) {
        throw new BadRequestException(ErrorMessageKey.VALIDATION_FAILED);
      }

      // Prisma driver adapter (e.g. JSON null bytes / invalid unicode)
      if (
        anyError?.name === 'DriverAdapterError' ||
        /unsupported Unicode|invalid input syntax|\\u0000/i.test(
          String(anyError?.message ?? ''),
        )
      ) {
        throw new BadRequestException(ErrorMessageKey.VALIDATION_FAILED);
      }

      throw new BadRequestException(ErrorMessageKey.COURSE_CONFIRM_FAILED);
    }
  }

  async findAll(tenantId: number, courseQueryDto: CourseQueryDto) {
    const { page, limit, search, academicYear, semester } = courseQueryDto;

    const skip = (page - 1) * limit;

    const where = {
      tenantId,
      ...(search && {
        OR: [
          { title: { contains: search, mode: 'insensitive' as const } },
          { code: { contains: search, mode: 'insensitive' as const } },
        ],
      }),
      ...(academicYear && {
        academicYear: { in: academicYearMatchValues(academicYear) },
      }),
      ...(semester && { semester }),
    };

    const [courses, total] = await Promise.all([
      this.prisma.extended.course.findMany({
        where,
        skip,
        take: limit,
        orderBy: { updatedAt: 'desc' },
        select: {
          id: true,
          title: true,
          code: true,
          program: true,
          creditHours: true,
          totalContactHours: true,
          academicYear: true,
          semester: true,
          updatedAt: true,
          _count: {
            select: {
              students: true,
              assessments: true,
              topics: true,
            },
          },
        },
      }),
      this.prisma.extended.course.count({ where }),
    ]);

    return paginate(courses, total, page, limit);
  }

  async extractFromPdfFile(
    file: Express.Multer.File,
    meta?: { userId?: number; tenantId?: number },
  ) {
    if (!file?.buffer) {
      throw new BadRequestException(ErrorMessageKey.COURSE_EXTRACT_FILE_REQUIRED);
    }

    // Job payload carries a disk path only — never base64 the PDF into Redis.
    const stored = await storeCourseExtractionUpload({
      tenantId: meta?.tenantId,
      originalName: file.originalname || 'course-spec.pdf',
      mimeType: file.mimetype,
      buffer: file.buffer,
    });

    try {
      const job = await this.extractionQueue.add(
        'extract',
        {
          filePath: stored.relativePath,
          mimeType: file.mimetype,
          filename: file.originalname,
          userId: meta?.userId,
          tenantId: meta?.tenantId,
        },
        {
          attempts: 3,
          backoff: {
            type: 'exponential',
            delay: 2000,
          },
          ...BULL_GENERATION_JOB_RETENTION,
        },
      );

      return { jobId: job.id, status: 'processing' };
    } catch {
      await deleteCourseExtractionUpload(stored.relativePath);
      throw new BadRequestException(ErrorMessageKey.GENERATION_QUEUE_UNAVAILABLE);
    }
  }

  /**
   * SSE extraction: progress heartbeats while the model runs, then emit each
   * prepared section (details → resources) with rising percent before `done`.
   */
  async streamExtractFromPdfFile(
    file: Express.Multer.File,
    res: Response,
    meta?: { userId?: number; tenantId?: number },
  ): Promise<void> {
    if (!file?.buffer) {
      throw new BadRequestException(ErrorMessageKey.COURSE_EXTRACT_FILE_REQUIRED);
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof (res as any).flushHeaders === 'function') {
      (res as any).flushHeaders();
    }

    let closed = false;
    const onClose = () => {
      closed = true;
    };
    res.on('close', onClose);

    const emit = (event: string, data: unknown) => {
      if (closed || res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const sleep = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms));

    try {
      emit('progress', {
        percent: 5,
        stage: 'upload',
        message: 'Receiving course specification…',
      });
      await sleep(120);

      emit('progress', {
        percent: 12,
        stage: 'prepare',
        message: 'Reading course specification document…',
      });

      const base64 = file.buffer.toString('base64');
      let analyzePercent = 18;

      emit('progress', {
        percent: analyzePercent,
        stage: 'analyzing',
        message: 'AI is extracting course specification…',
      });

      const heartbeat = setInterval(() => {
        analyzePercent = Math.min(analyzePercent + 2, 52);
        emit('progress', {
          percent: analyzePercent,
          stage: 'analyzing',
          message: 'AI is extracting course specification…',
        });
      }, 1800);

      let result: Record<string, unknown>;
      try {
        result = (await runWithAiContext(
          {
            userId: meta?.userId,
            tenantId: meta?.tenantId,
            purpose: 'course_extract',
          },
          () =>
            this.courseAIService.extractFromBase64(
              base64,
              file.mimetype,
              file.originalname,
            ),
        )) as Record<string, unknown>;
      } finally {
        clearInterval(heartbeat);
      }

      if (closed) return;

      emit('progress', {
        percent: 55,
        stage: 'structuring',
        message: 'Structuring extracted data…',
      });
      await sleep(150);

      for (const section of EXTRACT_STREAM_SECTIONS) {
        if (closed) return;
        const data = section.pick(result);
        emit('field', {
          section: section.id,
          percent: section.percent,
          stage: section.id,
          message: section.message,
          data,
        });
        emit('progress', {
          percent: section.percent,
          stage: section.id,
          message: section.message,
        });
        await sleep(140);
      }

      emit('done', {
        percent: 100,
        stage: 'complete',
        message: 'Extraction complete',
        result,
      });
    } catch (error: unknown) {
      const messageKey =
        (error as { response?: { message?: string }; message?: string })
          ?.response?.message ||
        (error as { message?: string })?.message ||
        ErrorMessageKey.COURSE_EXTRACT_FAILED;
      this.logger.error(
        `Course specification extraction failed: ${String(messageKey)}`,
      );

      emit('error', {
        percent: 100,
        stage: 'failed',
        message: String(messageKey),
        errorKey:
          typeof messageKey === 'string' && messageKey in ErrorMessageKey
            ? messageKey
            : ErrorMessageKey.COURSE_EXTRACT_FAILED,
      });
    } finally {
      res.off('close', onClose);
      if (!res.writableEnded) {
        res.end();
      }
    }
  }

  async getExtractionStatus(jobId: string) {
    const job = await Job.fromId(this.extractionQueue, jobId);

    if (!job) throw new NotFoundException(ErrorMessageKey.GENERATION_JOB_NOT_FOUND);

    const state = await job.getState();
    const failure = generationErrorPayload(
      state === 'failed' ? job.failedReason : null,
      ErrorMessageKey.COURSE_EXTRACT_FAILED,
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

  /**
   * Upload a PDF/DOCX for a bibliography reference: archive the original file
   * under uploads/reference-documents and return chapter-split plain text
   * (AI source of truth) for Course.references JSON. No image blobs.
   */
  async extractReferenceDocument(
    tenantId: number,
    file: Express.Multer.File,
    context?: {
      courseTitle?: string;
      courseCode?: string;
      courseDescription?: string;
      topicTitles?: string[];
      userId?: number;
    },
  ) {
    if (!file?.buffer?.length) {
      throw new BadRequestException(ErrorMessageKey.REFERENCE_FILE_REQUIRED);
    }

    if (file.size > MAX_REFERENCE_UPLOAD_BYTES) {
      throw new BadRequestException(ErrorMessageKey.REFERENCE_FILE_TOO_LARGE);
    }

    let extracted;
    try {
      extracted = await extractReferenceDocumentText({
        buffer: file.buffer,
        fileName: file.originalname || 'document',
        mimeType: file.mimetype,
      });
    } catch (error: unknown) {
      const code = String((error as { message?: string })?.message || '');
      if (code === 'UNSUPPORTED_FILE') {
        throw new BadRequestException(ErrorMessageKey.REFERENCE_FILE_UNSUPPORTED);
      }
      if (code === 'EMPTY_DOCUMENT') {
        throw new BadRequestException(ErrorMessageKey.REFERENCE_FILE_EMPTY);
      }
      this.logger.error(
        `Reference extract failed for ${file.originalname || 'document'}: ${code || error}`,
      );
      throw new BadRequestException({
        message: ErrorMessageKey.REFERENCE_FILE_EXTRACT_FAILED,
        messageKey: ErrorMessageKey.REFERENCE_FILE_EXTRACT_FAILED,
        detail: code && code !== ErrorMessageKey.REFERENCE_FILE_EXTRACT_FAILED
          ? code.slice(0, 240)
          : undefined,
      });
    }

    const courseTitle = String(context?.courseTitle || '').trim();
    const topicTitles = (context?.topicTitles ?? [])
      .map((title) => String(title || '').trim())
      .filter(Boolean);
    const excerpt =
      extracted.chapters
        .map((chapter) => `${chapter.name}\n${chapter.content}`)
        .join('\n')
        .slice(0, 4000) ||
      String(extracted.extractedText || '').slice(0, 4000);

    if (excerpt.trim()) {
      try {
        await runWithAiContext(
          {
            userId: context?.userId,
            tenantId,
            purpose: 'reference_relevance',
          },
          () =>
            this.courseAIService.validateReferenceDocumentRelevance({
              courseTitle: courseTitle || '(not specified)',
              courseCode: String(context?.courseCode || '').trim() || undefined,
              courseDescription:
                String(context?.courseDescription || '').trim() || undefined,
              topicTitles: topicTitles.length ? topicTitles : undefined,
              referenceTitle: extracted.fileName,
              documentExcerpt: excerpt,
            }),
        );
      } catch (error: unknown) {
        if (this.isReferenceNotRelevantError(error)) throw error;
        this.logger.warn(
          `Reference relevance check skipped: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    const safeTenant = requireTenantId(tenantId);
    const stored = await storeReferenceDocumentFile({
      tenantId: safeTenant,
      originalName: file.originalname || 'document',
      buffer: file.buffer,
    });

    let figures: Awaited<ReturnType<typeof extractReferenceFigureAssets>> = [];
    const isPdf =
      String(file.mimetype || '').toLowerCase().includes('pdf') ||
      String(file.originalname || '').toLowerCase().endsWith('.pdf');
    // Figure extract is best-effort; the util caps work on large textbooks to avoid OOM.
    if (isPdf) {
      try {
        figures = await extractReferenceFigureAssets({
          buffer: file.buffer,
          tenantId: safeTenant,
          documentStoredName: stored.storedName,
        });
      } catch {
        figures = [];
      }
    }

    return {
      fileName: extracted.fileName,
      filePath: stored.relativePath,
      mimeType: extracted.mimeType,
      fileSize: extracted.size,
      extractedText: null,
      chapters: extracted.chapters,
      figures,
      characterCount: extracted.characterCount,
      truncated: extracted.truncated,
      extractionMethod: extracted.extractionMethod,
      extractedAt: new Date().toISOString(),
    };
  }

  /**
   * SSE reference extract: stream stages + each chapter as it is prepared.
   */
  async streamExtractReferenceDocument(
    tenantId: number,
    file: Express.Multer.File,
    res: Response,
    context?: {
      courseTitle?: string;
      courseCode?: string;
      courseDescription?: string;
      topicTitles?: string[];
      userId?: number;
    },
  ): Promise<void> {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof (res as any).flushHeaders === 'function') {
      (res as any).flushHeaders();
    }

    let closed = false;
    const onClose = () => {
      closed = true;
    };
    res.on('close', onClose);

    const emit = (event: string, data: unknown) => {
      if (closed || res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const sleep = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms));

    try {
      if (!file?.buffer?.length) {
        throw new BadRequestException(ErrorMessageKey.REFERENCE_FILE_REQUIRED);
      }
      if (file.size > MAX_REFERENCE_UPLOAD_BYTES) {
        throw new BadRequestException(ErrorMessageKey.REFERENCE_FILE_TOO_LARGE);
      }

      emit('progress', {
        percent: 5,
        stage: 'upload',
        message: 'Receiving reference document…',
      });
      await sleep(80);

      emit('progress', {
        percent: 15,
        stage: 'reading',
        message: 'Reading document text…',
      });

      const heartbeat = setInterval(() => {
        emit('progress', {
          percent: 18,
          stage: 'reading',
          message: 'Reading document text…',
        });
      }, 8_000);

      let extracted;
      try {
        extracted = await extractReferenceDocumentText({
          buffer: file.buffer,
          fileName: file.originalname || 'document',
          mimeType: file.mimetype,
        });
      } catch (error: unknown) {
        const code = String((error as { message?: string })?.message || '');
        if (code === 'UNSUPPORTED_FILE') {
          throw new BadRequestException(ErrorMessageKey.REFERENCE_FILE_UNSUPPORTED);
        }
        if (code === 'EMPTY_DOCUMENT') {
          throw new BadRequestException(ErrorMessageKey.REFERENCE_FILE_EMPTY);
        }
        this.logger.error(
          `Reference stream extract failed for ${file.originalname || 'document'}: ${code || error}`,
        );
        throw new BadRequestException({
          message: ErrorMessageKey.REFERENCE_FILE_EXTRACT_FAILED,
          messageKey: ErrorMessageKey.REFERENCE_FILE_EXTRACT_FAILED,
          detail:
            code && code !== ErrorMessageKey.REFERENCE_FILE_EXTRACT_FAILED
              ? code.slice(0, 240)
              : undefined,
        });
      } finally {
        clearInterval(heartbeat);
      }

      if (closed) return;

      emit('progress', {
        percent: 35,
        stage: 'relevance',
        message: 'Checking document relevance…',
      });

      const courseTitle = String(context?.courseTitle || '').trim();
      const topicTitles = (context?.topicTitles ?? [])
        .map((title) => String(title || '').trim())
        .filter(Boolean);
      const excerpt =
        extracted.chapters
          .map((chapter) => `${chapter.name}\n${chapter.content}`)
          .join('\n')
          .slice(0, 4000) ||
        String(extracted.extractedText || '').slice(0, 4000);

      if (excerpt.trim()) {
        try {
          await runWithAiContext(
            {
              userId: context?.userId,
              tenantId,
              purpose: 'reference_relevance',
            },
            () =>
              this.courseAIService.validateReferenceDocumentRelevance({
                courseTitle: courseTitle || '(not specified)',
                courseCode: String(context?.courseCode || '').trim() || undefined,
                courseDescription:
                  String(context?.courseDescription || '').trim() || undefined,
                topicTitles: topicTitles.length ? topicTitles : undefined,
                referenceTitle: extracted.fileName,
                documentExcerpt: excerpt,
              }),
          );
        } catch (error: unknown) {
          if (this.isReferenceNotRelevantError(error)) throw error;
          this.logger.warn(
            `Reference relevance check skipped: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }

      if (closed) return;

      const safeTenant = requireTenantId(tenantId);
      emit('progress', {
        percent: 42,
        stage: 'saving',
        message: 'Saving reference file…',
      });
      const stored = await storeReferenceDocumentFile({
        tenantId: safeTenant,
        originalName: file.originalname || 'document',
        buffer: file.buffer,
      });
      emit('file', {
        percent: 44,
        stage: 'saving',
        message: 'Original document ready',
        fileName: extracted.fileName,
        filePath: stored.relativePath,
        mimeType: extracted.mimeType,
        fileSize: extracted.size,
      });

      const chapters = extracted.chapters;
      const total = Math.max(chapters.length, 1);

      emit('progress', {
        percent: 45,
        stage: 'chapters',
        message: `Preparing ${chapters.length} chapter${chapters.length === 1 ? '' : 's'}…`,
        totalChapters: chapters.length,
      });

      for (let index = 0; index < chapters.length; index++) {
        if (closed) return;
        const chapter = chapters[index];
        const chapterPercent = 45 + Math.round(((index + 1) / total) * 40);
        // Omit full chapter bodies from intermediate SSE events — a textbook
        // can be megabytes of text and aborts the stream on small VMs / proxies.
        // Full chapter content is still included on the final `done` payload.
        emit('chapter', {
          index,
          total,
          name: chapter.name,
          characterCount: chapter.content.length,
          startPage: chapter.startPage ?? null,
          endPage: chapter.endPage ?? null,
          percent: chapterPercent,
          stage: 'chapters',
          message: `Saving chapter ${index + 1} of ${total}…`,
        });
        emit('progress', {
          percent: chapterPercent,
          stage: 'chapters',
          message: `Saving chapter ${index + 1} of ${total}…`,
          chapterIndex: index,
          totalChapters: total,
        });
        await sleep(Math.min(120, Math.max(40, 900 / total)));
      }

      if (closed) return;

      emit('progress', {
        percent: 94,
        stage: 'figures',
        message: 'Extracting figures…',
      });

      let figures: Awaited<ReturnType<typeof extractReferenceFigureAssets>> = [];
      const isPdf =
        String(file.mimetype || '').toLowerCase().includes('pdf') ||
        String(file.originalname || '').toLowerCase().endsWith('.pdf');
      if (isPdf) {
        try {
          figures = await extractReferenceFigureAssets({
            buffer: file.buffer,
            tenantId: safeTenant,
            documentStoredName: stored.storedName,
          });
        } catch {
          figures = [];
        }
      }

      const result = {
        fileName: extracted.fileName,
        filePath: stored.relativePath,
        mimeType: extracted.mimeType,
        fileSize: extracted.size,
        extractedText: null,
        chapters: extracted.chapters,
        figures,
        characterCount: extracted.characterCount,
        truncated: extracted.truncated,
        extractionMethod: extracted.extractionMethod,
        extractedAt: new Date().toISOString(),
      };

      emit('done', {
        percent: 100,
        stage: 'complete',
        message: 'Reference document ready',
        result,
      });
    } catch (error: unknown) {
      let messageKey: string = ErrorMessageKey.REFERENCE_FILE_EXTRACT_FAILED;
      let detail: string | undefined;

      if (
        error &&
        typeof error === 'object' &&
        typeof (error as { getResponse?: () => unknown }).getResponse ===
          'function'
      ) {
        const exceptionResponse = (
          error as { getResponse: () => unknown }
        ).getResponse();
        if (typeof exceptionResponse === 'string') {
          messageKey = exceptionResponse;
        } else if (exceptionResponse && typeof exceptionResponse === 'object') {
          const body = exceptionResponse as Record<string, unknown>;
          if (typeof body.messageKey === 'string') {
            messageKey = body.messageKey;
          } else if (typeof body.message === 'string') {
            messageKey = body.message;
          }
          if (typeof body.detail === 'string') detail = body.detail;
        }
      } else if ((error as { message?: string })?.message) {
        messageKey = String((error as { message: string }).message);
      }

      emit('error', {
        percent: 100,
        stage: 'failed',
        message: messageKey,
        errorKey: messageKey,
        ...(detail && { detail }),
      });
    } finally {
      res.off('close', onClose);
      if (!res.writableEnded) {
        res.end();
      }
    }
  }

  private isReferenceNotRelevantError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const getResponse = (error as { getResponse?: () => unknown }).getResponse;
    if (typeof getResponse !== 'function') return false;
    const body = getResponse.call(error);
    if (typeof body === 'string') {
      return body === ErrorMessageKey.REFERENCE_DOCUMENT_NOT_RELEVANT;
    }
    if (!body || typeof body !== 'object') return false;
    const record = body as Record<string, unknown>;
    return (
      record.messageKey === ErrorMessageKey.REFERENCE_DOCUMENT_NOT_RELEVANT ||
      record.message === ErrorMessageKey.REFERENCE_DOCUMENT_NOT_RELEVANT
    );
  }

  /**
   * Stream a tenant-scoped reference archive file (original PDF/DOCX or figure JPEG).
   */
  async getReferenceArchiveFile(tenantId: number, relativePath: string) {
    const tid = requireTenantId(tenantId);
    let resolved: { absolutePath: string; relativePath: string };
    try {
      resolved = await resolveTenantReferenceFilePath(tid, relativePath);
    } catch (error: unknown) {
      const code = String((error as { message?: string })?.message || '');
      if (code === 'REFERENCE_FILE_FORBIDDEN') {
        throw new BadRequestException(ErrorMessageKey.REFERENCE_FILE_UNSUPPORTED);
      }
      throw new NotFoundException(ErrorMessageKey.REFERENCE_FILE_REQUIRED);
    }

    const lower = resolved.relativePath.toLowerCase();
    let mimeType = lower.endsWith('.pdf')
      ? 'application/pdf'
      : lower.endsWith('.docx')
        ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        : lower.endsWith('.jpg') || lower.endsWith('.jpeg')
          ? 'image/jpeg'
          : lower.endsWith('.png')
            ? 'image/png'
            : 'application/octet-stream';

    // Older uploads truncated the filename and dropped ".pdf"; sniff magic bytes.
    if (mimeType === 'application/octet-stream') {
      try {
        const handle = await open(resolved.absolutePath, 'r');
        try {
          const header = Buffer.alloc(8);
          const { bytesRead } = await handle.read(header, 0, 8, 0);
          const head = header.subarray(0, bytesRead).toString('utf8');
          if (head.startsWith('%PDF')) mimeType = 'application/pdf';
          else if (header[0] === 0x50 && header[1] === 0x4b) {
            mimeType =
              'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
          }
        } finally {
          await handle.close();
        }
      } catch {
        /* keep octet-stream */
      }
    }

    const fileName = basename(resolved.relativePath);
    return {
      filePath: resolved.absolutePath,
      fileName: mimeType === 'application/pdf' && !fileName.toLowerCase().endsWith('.pdf')
        ? `${fileName}.pdf`
        : fileName,
      mimeType,
    };
  }

  async getCourseReferenceDocumentFile(
    tenantId: number,
    courseId: number,
    referenceIndex: number,
  ) {
    const tid = requireTenantId(tenantId);
    const course = await this.prisma.course.findFirst({
      where: { id: courseId, tenantId: tid, deletedAt: null },
      select: { references: true },
    });
    if (!course) {
      throw new NotFoundException(ErrorMessageKey.COURSE_NOT_FOUND);
    }

    const references = Array.isArray(course.references)
      ? (course.references as Array<Record<string, unknown>>)
      : [];
    const reference = references[referenceIndex];
    if (!reference) {
      throw new NotFoundException(ErrorMessageKey.REFERENCE_FILE_REQUIRED);
    }

    const relativePath = String(reference.filePath || '').trim();
    if (!relativePath) {
      throw new NotFoundException(ErrorMessageKey.REFERENCE_FILE_REQUIRED);
    }

    return this.getReferenceArchiveFile(tid, relativePath);
  }

  async findOne(tenantId: number, id: number, includes?: string[]) {
    const tid = requireTenantId(tenantId);
    const requested = new Set(
      (includes && includes.length > 0 ? includes : ['topics']).map((value) =>
        value.trim().toLowerCase(),
      ),
    );
    const includeAll = requested.has('all');

    const include: Prisma.CourseInclude = {
      _count: {
        select: {
          students: true,
          assessments: true,
          topics: true,
          clos: true,
        },
      },
    };

    if (includeAll || requested.has('clos')) {
      include.clos = true;
    }

    if (includeAll || requested.has('students')) {
      include.students = true;
    }

    if (includeAll || requested.has('assessments')) {
      include.assessments = {
        where: { tenantId: tid },
        orderBy: { createdAt: 'desc' },
        // Lightweight signals for course coverage without loading full question trees.
        include: {
          _count: {
            select: {
              questions: true,
              assessmentTopics: true,
              assessmentVersions: true,
            },
          },
        },
      };
    }

    if (includeAll || requested.has('topics')) {
      include.topics = {
        include: {
          topicContents: {
            where: {
              status: GenerationStatus.COMPLETED,
            },
            select: {
              id: true,
              type: true,
              status: true,
              reviewStatus: true,
              content: true,
              createdAt: true,
            },
          },
          topicClos: {
            include: {
              clo: true,
            },
          },
        },
      };
    }

    // Base client + explicit soft-delete filter: the extended client's include
    // type is too deep for tsc to compare against Prisma.CourseInclude.
    const course = await this.prisma.course.findFirst({
      where: { id, tenantId: tid, deletedAt: null },
      include,
    });

    if (!course) {
      throw new ConflictException(ErrorMessageKey.COURSE_NOT_FOUND);
    }

    // Topics / overview never need multi‑MB chapter bodies; strip them here.
    // Full text is available from getReferences().
    return {
      ...course,
      references: slimReferencesForClient(course.references),
    };
  }

  /** Full Course.references JSON including chapter bodies (for References tab). */
  async getReferences(tenantId: number, id: number) {
    const tid = requireTenantId(tenantId);
    const course = await this.prisma.course.findFirst({
      where: { id, tenantId: tid, deletedAt: null },
      select: { id: true, references: true },
    });
    if (!course) {
      throw new ConflictException(ErrorMessageKey.COURSE_NOT_FOUND);
    }
    return {
      courseId: course.id,
      references: Array.isArray(course.references) ? course.references : [],
    };
  }

  async update(tenantId: number, id: number, updateCourseDto: UpdateCourseDto) {
    const existing = await this.findCourse(tenantId, id);

    const {
      title, code, program, description, creditHours, level, passRate,
      assessmentPassRate,
      gradeBands,
      teachingMode, teachingModes, totalContactHours, lectureHours, labHours,
      academicYear, semester,
      prerequisites, coRequisites, mainObjective, requiredFacilitiesAndEquipment, references,
    } = updateCourseDto;

    if (
      code !== undefined ||
      academicYear !== undefined ||
      semester !== undefined
    ) {
      await this.assertCourseCodeAvailable(
        tenantId,
        code !== undefined ? code : existing.code,
        {
          excludeCourseId: id,
          academicYear:
            academicYear !== undefined ? academicYear : existing.academicYear,
          semester: semester !== undefined ? semester : existing.semester,
        },
      );
    }

    const updated = await this.prisma.course.update({
      where: { id },
      data: {
        ...(title !== undefined && { title }),
        ...(code !== undefined && { code }),
        ...(program !== undefined && { program }),
        ...(description !== undefined && { description }),
        ...(creditHours !== undefined && { creditHours }),
        ...(level !== undefined && { level }),
        ...(passRate !== undefined &&
          passRate !== null &&
          Number.isFinite(Number(passRate)) && {
            passRate: Math.min(100, Math.max(0, Math.round(Number(passRate)))),
          }),
        ...(assessmentPassRate !== undefined &&
          assessmentPassRate !== null &&
          Number.isFinite(Number(assessmentPassRate)) && {
            assessmentPassRate: Math.min(
              100,
              Math.max(0, Math.round(Number(assessmentPassRate))),
            ),
          }),
        ...(gradeBands !== undefined && {
          gradeBands:
            gradeBands == null
              ? Prisma.JsonNull
              : (serializeGradeBands(gradeBands) as unknown as Prisma.InputJsonValue),
        }),
        ...(teachingMode !== undefined && { teachingMode }),
        ...(teachingModes !== undefined && { teachingModes: teachingModes as unknown as Prisma.InputJsonValue }),
        ...(totalContactHours !== undefined && { totalContactHours }),
        ...(lectureHours !== undefined && { lectureHours }),
        ...(labHours !== undefined && { labHours }),
        ...(academicYear !== undefined && { academicYear }),
        ...(semester !== undefined && { semester }),
        ...(prerequisites !== undefined && { prerequisites }),
        ...(coRequisites !== undefined && { coRequisites }),
        ...(mainObjective !== undefined && { mainObjective }),
        ...(requiredFacilitiesAndEquipment !== undefined && {
          requiredFacilitiesAndEquipment: requiredFacilitiesAndEquipment as unknown as Prisma.InputJsonValue,
        }),
        ...(references !== undefined && {
          references: normalizeReferencesForStorage(
            mergeReferencesPreservingBodies(references, existing.references),
          ) as Prisma.InputJsonValue,
        }),
        ...pickCourseSpecFields(updateCourseDto),
      },
    });
    if (references !== undefined) {
      await this.referenceVectorService.enqueueCourseSync(id, { tenantId });
    }
    return updated;
  }

  /**
   * Save syllabus builder data.
   * First save writes syllabusData; later saves merge into the same JSON.
   * Course scalars/JSON are patched in place. CLOs and topics are never rewritten.
   */
  async saveSyllabus(
    tenantId: number,
    id: number,
    body: Record<string, unknown>,
  ) {
    const course = await this.findCourse(tenantId, id);

    const existingSyllabus =
      course.syllabusData &&
      typeof course.syllabusData === 'object' &&
      !Array.isArray(course.syllabusData)
        ? (course.syllabusData as Record<string, unknown>)
        : {};

    const incomingSyllabusRaw = body.syllabusData;
    const incomingSyllabus =
      incomingSyllabusRaw &&
      typeof incomingSyllabusRaw === 'object' &&
      !Array.isArray(incomingSyllabusRaw)
        ? (incomingSyllabusRaw as Record<string, unknown>)
        : {};

    const syllabusData = {
      ...existingSyllabus,
      ...incomingSyllabus,
    } as Prisma.InputJsonValue;

    const optionalNumber = (value: unknown) => {
      if (value === undefined) return undefined;
      if (value === null || value === '') return null;
      const parsed = Number(value);
      return Number.isFinite(parsed) ? Math.round(parsed) : null;
    };

    const optionalStringList = (value: unknown) => {
      if (value === undefined) return undefined;
      if (Array.isArray(value)) {
        return value.map((item) => String(item ?? '').trim()).filter(Boolean);
      }
      if (typeof value === 'string') {
        return value
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);
      }
      return [];
    };

    const title =
      typeof body.title === 'string' && body.title.trim()
        ? body.title.trim()
        : undefined;

    if (
      body.code !== undefined ||
      body.academicYear !== undefined ||
      body.semester !== undefined
    ) {
      await this.assertCourseCodeAvailable(
        tenantId,
        body.code !== undefined ? String(body.code ?? '') : course.code,
        {
          excludeCourseId: id,
          academicYear:
            body.academicYear !== undefined
              ? (String(body.academicYear ?? '').trim() || null)
              : course.academicYear,
          semester:
            body.semester !== undefined
              ? (String(body.semester ?? '').trim() || null)
              : course.semester,
        },
      );
    }

    const updated = await this.prisma.course.update({
      where: { id },
      data: {
        syllabusData,
        ...(title !== undefined && { title }),
        ...(body.code !== undefined && {
          code: String(body.code ?? '').trim() || null,
        }),
        ...(body.program !== undefined && {
          program: String(body.program ?? '').trim() || null,
        }),
        ...(body.description !== undefined && {
          description: String(body.description ?? '').trim() || null,
        }),
        ...(body.creditHours !== undefined && {
          creditHours: optionalNumber(body.creditHours),
        }),
        ...(body.level !== undefined && {
          level: String(body.level ?? '').trim() || null,
        }),
        ...(body.academicYear !== undefined && {
          academicYear: String(body.academicYear ?? '').trim() || null,
        }),
        ...(body.semester !== undefined && {
          semester: String(body.semester ?? '').trim() || null,
        }),
        ...(body.totalContactHours !== undefined && {
          totalContactHours: optionalNumber(body.totalContactHours),
        }),
        ...(body.lectureHours !== undefined && {
          lectureHours: optionalNumber(body.lectureHours),
        }),
        ...(body.labHours !== undefined && {
          labHours: optionalNumber(body.labHours),
        }),
        ...(body.prerequisites !== undefined && {
          prerequisites: optionalStringList(body.prerequisites) ?? [],
        }),
        ...(body.coRequisites !== undefined && {
          coRequisites: optionalStringList(body.coRequisites) ?? [],
        }),
        ...(body.teachingModes !== undefined && {
          teachingModes: (Array.isArray(body.teachingModes)
            ? body.teachingModes
            : []) as Prisma.InputJsonValue,
        }),
        ...(body.requiredFacilitiesAndEquipment !== undefined && {
          requiredFacilitiesAndEquipment: normalizeFacilityRows(
            body.requiredFacilitiesAndEquipment,
          ) as Prisma.InputJsonValue,
        }),
        ...(body.references !== undefined && {
          references: normalizeReferencesForStorage(
            mergeReferencesPreservingBodies(body.references, course.references),
          ) as Prisma.InputJsonValue,
        }),
        ...(body.assessmentPlan !== undefined && {
          assessmentPlan: mergeAssessmentPlanTiming(
            Array.isArray(body.assessmentPlan) ? body.assessmentPlan : [],
            course.assessmentPlan,
          ) as Prisma.InputJsonValue,
        }),
        ...pickCourseSpecFields(body),
      },
    });
    if (body.references !== undefined) {
      await this.referenceVectorService.enqueueCourseSync(id, { tenantId });
    }
    return updated;
  }

  /** Update only meta fields — safe shorthand used by the Course Details edit modal. */
  async updateMeta(
    tenantId: number,
    id: number,
    body: {
      title?: string;
      code?: string;
      program?: string;
      description?: string;
      creditHours?: number | null;
      level?: string;
      passRate?: number | null;
      assessmentPassRate?: number | null;
      gradeBands?: Array<{
        grade: string;
        min: number;
        max: number;
        gpa?: number;
        markRange?: string;
      }> | null;
      totalContactHours?: number | null;
      lectureHours?: number | null;
      labHours?: number | null;
      academicYear?: string | null;
      semester?: string | null;
      prerequisites?: string[];
      coRequisites?: string[];
      mainObjective?: string | null;
      teachingModes?: Array<{ modeOfInstruction: string; contactHours?: number | null; percentage?: number | null }>;
      requiredFacilitiesAndEquipment?: Array<{ item: string; resources?: string | null }>;
      references?: unknown;
    } & CourseSpecFields,
  ) {
    const existing = await this.findCourse(tenantId, id);
    if (
      body.code !== undefined ||
      body.academicYear !== undefined ||
      body.semester !== undefined
    ) {
      await this.assertCourseCodeAvailable(
        tenantId,
        body.code !== undefined ? body.code : existing.code,
        {
          excludeCourseId: id,
          academicYear:
            body.academicYear !== undefined
              ? body.academicYear
              : existing.academicYear,
          semester:
            body.semester !== undefined ? body.semester : existing.semester,
        },
      );
    }
    const passRate =
      body.passRate === null || body.passRate === undefined
        ? undefined
        : Math.min(100, Math.max(0, Math.round(Number(body.passRate))));
    const assessmentPassRate =
      body.assessmentPassRate === null || body.assessmentPassRate === undefined
        ? undefined
        : Math.min(100, Math.max(0, Math.round(Number(body.assessmentPassRate))));

    const updated = await this.prisma.course.update({
      where: { id },
      data: {
        ...(body.title !== undefined && { title: body.title }),
        ...(body.code !== undefined && { code: body.code }),
        ...(body.program !== undefined && { program: body.program }),
        ...(body.description !== undefined && { description: body.description }),
        ...(body.creditHours !== undefined && { creditHours: body.creditHours }),
        ...(body.level !== undefined && { level: body.level }),
        ...(passRate !== undefined && Number.isFinite(passRate) && { passRate }),
        ...(assessmentPassRate !== undefined &&
          Number.isFinite(assessmentPassRate) && { assessmentPassRate }),
        ...(body.gradeBands !== undefined && {
          gradeBands:
            body.gradeBands == null
              ? Prisma.JsonNull
              : (serializeGradeBands(
                  body.gradeBands,
                ) as unknown as Prisma.InputJsonValue),
        }),
        ...(body.totalContactHours !== undefined && { totalContactHours: body.totalContactHours }),
        ...(body.lectureHours !== undefined && { lectureHours: body.lectureHours }),
        ...(body.labHours !== undefined && { labHours: body.labHours }),
        ...(body.academicYear !== undefined && {
          academicYear:
            body.academicYear === null || String(body.academicYear).trim() === ''
              ? null
              : String(body.academicYear).trim(),
        }),
        ...(body.semester !== undefined && {
          semester:
            body.semester === null || String(body.semester).trim() === ''
              ? null
              : String(body.semester).trim().toUpperCase(),
        }),
        ...(body.prerequisites !== undefined && { prerequisites: body.prerequisites }),
        ...(body.coRequisites !== undefined && { coRequisites: body.coRequisites }),
        ...(body.mainObjective !== undefined && {
          mainObjective:
            body.mainObjective === null || String(body.mainObjective).trim() === ''
              ? null
              : String(body.mainObjective).trim(),
        }),
        ...(body.teachingModes !== undefined && {
          teachingModes: body.teachingModes as unknown as Prisma.InputJsonValue,
        }),
        ...(body.requiredFacilitiesAndEquipment !== undefined && {
          requiredFacilitiesAndEquipment: normalizeFacilityRows(
            body.requiredFacilitiesAndEquipment,
          ) as Prisma.InputJsonValue,
        }),
        ...(body.references !== undefined && {
          references: normalizeReferencesForStorage(
            mergeReferencesPreservingBodies(
              body.references,
              existing.references,
            ),
          ) as Prisma.InputJsonValue,
        }),
        ...pickCourseSpecFields(body),
      },
    });
    if (body.references !== undefined) {
      await this.referenceVectorService.enqueueCourseSync(id, { tenantId });
    }
    return updated;
  }

  async remove(tenantId: number, id: number) {
    await this.findCourse(tenantId, id);
    return await this.prisma.extended.course.delete({
      where: { id },
    });
  }

  /**
   * Every topic must be linked to at least one CLO: topics saved without a
   * valid mapping get the CLOs chosen by the AI matcher.
   */
  private async fillUnmappedTopicClos(
    clos: Array<{ code: string; description?: string | null; category?: string | null }>,
    topics: Array<{ title: string; mappedClos: string[] }>,
  ) {
    const cloCodes = new Set(clos.map((clo) => clo.code).filter(Boolean));
    if (cloCodes.size === 0 || topics.length === 0) return;

    for (const topic of topics) {
      topic.mappedClos = [...new Set(topic.mappedClos.filter((code) => cloCodes.has(code)))];
    }
    if (topics.every((topic) => topic.mappedClos.length > 0)) return;

    const { mappings } = await this.courseAIService.matchClosToTopics(
      clos.map((clo) => ({
        code: clo.code,
        description: clo.description,
        category: clo.category,
      })),
      topics.map((topic) => ({ title: topic.title })),
    );
    topics.forEach((topic, index) => {
      if (topic.mappedClos.length === 0) topic.mappedClos = mappings[index] ?? [];
    });
  }

  /**
   * Course codes may repeat across offerings. A conflict is only when another
   * active course in the same tenant has the same code, academic year, and
   * semester. Empty / null codes are skipped.
   */
  private async assertCourseCodeAvailable(
    tenantId: number,
    code: string | null | undefined,
    options?: {
      excludeCourseId?: number;
      academicYear?: string | null;
      semester?: string | null;
    },
  ) {
    const normalized = String(code ?? '').trim();
    if (!normalized) return;

    const yearRaw = String(options?.academicYear ?? '').trim();
    const semesterRaw = String(options?.semester ?? '').trim().toUpperCase();

    const existing = await this.prisma.course.findFirst({
      where: {
        tenantId,
        deletedAt: null,
        code: { equals: normalized, mode: 'insensitive' },
        academicYear: yearRaw ? { in: academicYearMatchValues(yearRaw) } : null,
        semester: semesterRaw
          ? { equals: semesterRaw, mode: 'insensitive' }
          : null,
        ...(options?.excludeCourseId != null
          ? { id: { not: options.excludeCourseId } }
          : {}),
      },
      select: { id: true },
    });

    if (existing) {
      throw new ConflictException(ErrorMessageKey.COURSE_CODE_EXIST);
    }
  }

  private async findCourse(tenantId: number, id: number) {
    const tid = requireTenantId(tenantId);
    const course = await this.prisma.extended.course.findFirst({
      where: { id, tenantId: tid },
    });
    if (!course) {
      throw new NotFoundException(ErrorMessageKey.COURSE_NOT_FOUND);
    }
    return course;
  }
}
