import { InjectQueue } from '@nestjs/bullmq';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import type { Response } from 'express';
import { access, mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PrismaService } from 'prisma/prisma.service';
import { GenerateContentDto } from './dto/generate-content.dto';
import { ContentGenerationJob } from './interfaces/content-generation-job.interface';
import type {
  CollegeDocumentJob,
  CollegeDocumentKind,
  CollegeDocumentParams,
} from './interfaces/college-document-job.interface';
import { TopicContentAiService } from './topic-content-ai.service';
import z from 'zod';
import { ReferenceSchema } from 'src/course/schemas/reference.schema';
import { ContentType } from 'generated/prisma/enums';
import { extractPdfDocument } from './utils/extract-pdf-text.util';
import { buildLectureContentFromPdfExtraction } from './utils/pdf-lecture-content.util';
import { ErrorMessageKey } from 'src/common/constants/error-message';
import { generationErrorPayload } from 'src/common/helpers/generation-error.helper';
import { detectContentLanguage } from './utils/content-language.util';
import { withDbRetry } from 'src/common/helpers/db-retry.helper';
import { BULL_GENERATION_JOB_RETENTION } from 'src/common/constants/bull-job.constants';
import { GenerationPlansService } from 'src/generation-plans/generation-plans.service';
import { runWithAiContext } from 'src/common/helpers/openrouter-chat.helper';
import { TOPIC_CONTENT_QUEUE } from './topic-content.constants';
import { PartialSaveThrottle } from './utils/partial-save-throttle.util';

/** Slide decks and lab/tutorial manuals skip the draft/accept review cycle entirely. */
const ALWAYS_ACCEPTED_TYPES = new Set<ContentType>(['SLIDES', 'LAB', 'TUTORIAL']);

function isAlwaysAccepted(type: ContentType) {
  return ALWAYS_ACCEPTED_TYPES.has(type);
}

import { filterFiguresForChapters } from 'src/course/utils/extract-reference-figures.util';

type CourseReference = z.infer<typeof ReferenceSchema>;

/**
 * Keep bibliographic refs; attach selected chapter text for AI (source of truth).
 * Does not flatten chapters into extractedText — prompts resolve from `chapters`.
 */
function applyReferenceDocumentSelection(
  references: CourseReference[],
  useReferenceDocuments?: boolean,
  referenceDocumentIndices?: number[],
  referenceDocumentChapterIndices?: Record<number, number | number[]>,
): CourseReference[] {
  const selectedIndices = new Set(
    (referenceDocumentIndices ?? []).filter(
      (index) => Number.isInteger(index) && index >= 0,
    ),
  );
  const includeBodies =
    Boolean(useReferenceDocuments) && selectedIndices.size > 0;
  const chapterMap = referenceDocumentChapterIndices;
  const chapterMapProvided =
    chapterMap != null && typeof chapterMap === 'object';

  const readChapterSelection = (
    docIndex: number,
  ): number[] | null | undefined => {
    if (!chapterMapProvided || !chapterMap) return undefined;
    if (Object.prototype.hasOwnProperty.call(chapterMap, docIndex)) {
      return normalizeChapterSelection(chapterMap[docIndex]);
    }
    if (Object.prototype.hasOwnProperty.call(chapterMap, String(docIndex))) {
      return normalizeChapterSelection(
        (chapterMap as Record<string, number | number[]>)[String(docIndex)],
      );
    }
    return undefined;
  };

  const clearBody = (reference: CourseReference): CourseReference => ({
    ...reference,
    extractedText: null,
    characterCount: null,
    truncated: null,
    extractionMethod: null,
    extractedAt: null,
    chapters: null,
    figures: null,
  });

  return references.map((reference, index) => {
    if (!(includeBodies && selectedIndices.has(index))) {
      return clearBody(reference);
    }

    const selection = readChapterSelection(index);
    const chapters = Array.isArray(reference.chapters)
      ? reference.chapters
      : [];

    if (chapters.length > 0) {
      let picked = chapters;
      if (selection != null) {
        if (selection.length === 0) return clearBody(reference);
        picked = selection
          .filter((chapterIndex) => chapterIndex < chapters.length)
          .map((chapterIndex) => chapters[chapterIndex]);
      }
      if (picked.length === 0) return clearBody(reference);

      const characterCount = picked.reduce(
        (total, chapter) => total + chapter.content.length,
        0,
      );
      const figures = filterFiguresForChapters(reference.figures, picked);
      return {
        ...reference,
        extractedText: null,
        chapters: picked,
        characterCount,
        figures: figures.length ? figures : null,
      };
    }

    // Legacy flat text only when no chapters exist yet.
    if (selection != null && selection.length === 0) {
      return clearBody(reference);
    }
    const body = String(reference.extractedText || '').trim();
    if (!body) return clearBody(reference);

    return {
      ...reference,
      extractedText: body,
      chapters: null,
      characterCount: body.length,
      figures: Array.isArray(reference.figures) ? reference.figures : null,
    };
  });
}

function normalizeChapterSelection(
  raw: number | number[] | undefined,
): number[] {
  if (Array.isArray(raw)) {
    return raw
      .map((item) => Number(item))
      .filter((item) => Number.isInteger(item) && item >= 0);
  }
  if (raw != null && Number.isInteger(Number(raw))) {
    return [Number(raw)];
  }
  return [];
}

function resolveReviewStatus(
  type: ContentType,
  requested: 'DRAFT' | 'ACCEPTED',
): 'DRAFT' | 'ACCEPTED' {
  return isAlwaysAccepted(type) ? 'ACCEPTED' : requested;
}

type UploadedFileMeta = {
  source: 'upload';
  fileName: string;
  filePath: string;
  size: number;
  mimeType: string;
};

type UploadMaterialType = 'LECTURE' | 'SLIDES' | 'LAB' | 'TUTORIAL';

const DOCUMENT_MIME = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);

const SLIDE_MIME = new Set([
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]);

function isDocumentFile(mimeType: string, originalName: string) {
  const name = originalName.toLowerCase();
  return (
    DOCUMENT_MIME.has(mimeType) ||
    name.endsWith('.pdf') ||
    name.endsWith('.doc') ||
    name.endsWith('.docx')
  );
}

function isSlideFile(mimeType: string, originalName: string) {
  const name = originalName.toLowerCase();
  return (
    SLIDE_MIME.has(mimeType) || name.endsWith('.ppt') || name.endsWith('.pptx')
  );
}

function isPdfFile(mimeType: string, originalName: string) {
  return (
    mimeType === 'application/pdf' ||
    originalName.toLowerCase().endsWith('.pdf')
  );
}

function folderForType(type: UploadMaterialType) {
  if (type === 'SLIDES') return 'slide-uploads';
  if (type === 'LAB') return 'lab-uploads';
  if (type === 'TUTORIAL') return 'tutorial-uploads';
  return 'lecture-uploads';
}

@Injectable()
export class TopicContentService {
  private readonly logger = new Logger(TopicContentService.name);
  private readonly cancelledGenerationJobs = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(TOPIC_CONTENT_QUEUE)
    private readonly contentQueue: Queue,
    private readonly topicContentAiService: TopicContentAiService,
    private readonly generationPlans: GenerationPlansService,
  ) {}

  async generate(
    tenantId: number,
    topicId: number,
    generationContentDto: GenerateContentDto,
    userId?: number,
  ) {
    const contentGeneration = await this.buildGenerationJob(
      tenantId,
      topicId,
      generationContentDto,
      userId,
    );

    const job = await this.contentQueue.add(
      TOPIC_CONTENT_QUEUE,
      contentGeneration,
      {
        attempts: 3,
        ...BULL_GENERATION_JOB_RETENTION,
      },
    );

    return { jobId: job.id, status: 'processing' };
  }

  async previewPrompt(
    tenantId: number,
    topicId: number,
    generationContentDto: GenerateContentDto,
  ) {
    const contentGeneration = await this.buildGenerationJob(
      tenantId,
      topicId,
      generationContentDto,
    );

    return this.topicContentAiService.previewPrompts(contentGeneration);
  }

  private async buildGenerationJob(
    tenantId: number,
    topicId: number,
    generationContentDto: GenerateContentDto,
    userId?: number,
  ): Promise<ContentGenerationJob> {
    const topic = await this.prisma.topic.findFirst({
      where: { id: topicId, course: { tenantId } },
      include: {
        course: {
          include: {
            clos: true,
          },
        },
        topicContents: {
          where: {
            type: 'LECTURE',
            status: 'COMPLETED',
          },
          orderBy: { updatedAt: 'desc' },
          take: 1,
        },
      },
    });

    if (!topic) {
      throw new NotFoundException(ErrorMessageKey.TOPIC_NOT_FOUND);
    }

    // Optional uploaded/legacy lecture notes used as context for slides/lab.
    const lectureContent = topic.topicContents[0];

    const cloDescriptions = topic.course.clos.map((clo) => clo.description);
    const requestedLanguage = generationContentDto.contentLanguage;
    const detectedLanguage: 'ar' | 'en' =
      requestedLanguage === 'ar' || requestedLanguage === 'en'
        ? requestedLanguage
        : detectContentLanguage(
            topic.title,
            topic.course.title,
            topic.course.description,
            ...cloDescriptions,
          );

    const courseReferences = z
      .array(ReferenceSchema)
      .parse(topic.course.references ?? []);
    const rawUseReferenceDocuments = (
      generationContentDto as {
        useReferenceDocuments?: boolean;
      }
    ).useReferenceDocuments;
    const rawReferenceDocumentIndices = (
      generationContentDto as {
        referenceDocumentIndices?: number[];
      }
    ).referenceDocumentIndices;
    const rawReferenceDocumentChapterIndices = (
      generationContentDto as {
        referenceDocumentChapterIndices?: Record<number, number | number[]>;
      }
    ).referenceDocumentChapterIndices;
    const useReferenceDocuments = Boolean(rawUseReferenceDocuments);
    const referenceDocumentIndices = Array.isArray(rawReferenceDocumentIndices)
      ? rawReferenceDocumentIndices.filter(
          (index) => Number.isInteger(index) && index >= 0,
        )
      : [];
    const referenceDocumentChapterIndices =
      rawReferenceDocumentChapterIndices &&
      typeof rawReferenceDocumentChapterIndices === 'object'
        ? Object.fromEntries(
            Object.entries(rawReferenceDocumentChapterIndices)
              .map(([key, value]) => {
                const docIndex = Number(key);
                if (!Number.isInteger(docIndex) || docIndex < 0) return null;

                if (Array.isArray(value)) {
                  const indices = value
                    .map((item) => Number(item))
                    .filter((item) => Number.isInteger(item) && item >= 0);
                  // Keep empty arrays — they mean "no chapters selected".
                  return [docIndex, indices] as const;
                }

                const single = Number(value);
                if (!Number.isInteger(single) || single < 0) return null;
                return [docIndex, [single]] as const;
              })
              .filter(Boolean) as Array<[number, number[]]>,
          )
        : undefined;
    const references = applyReferenceDocumentSelection(
      courseReferences,
      useReferenceDocuments,
      referenceDocumentIndices,
      referenceDocumentChapterIndices,
    );

    return {
      ...(generationContentDto as unknown as ContentGenerationJob),
      tenantId,
      userId,
      topicId: topic.id,
      topicNumber: topic.topicNumber,
      contentId: topic.id,
      topicTitle: topic.title,
      courseId: topic.course.id,
      courseTitle: topic.course.title ?? '',
      courseDescription: topic.course.description ?? '',
      contentLanguage: detectedLanguage,
      slidesLength:
        typeof generationContentDto.slidesLength === 'string'
          ? generationContentDto.slidesLength
          : undefined,
      clos: topic.course.clos.map((clo) => ({
        code: clo.code,
        category: clo.category,
        programCLOCode: clo.programCLOCode,
        description: clo.description,
        teachingStrategies: clo.teachingStrategies,
        assessmentMethods: clo.assessmentMethods,
        courseId: clo.courseId,
      })),
      references,
      useReferenceDocuments,
      referenceDocumentIndices,
      referenceDocumentChapterIndices,
      sourceLectureContentId: lectureContent?.id,
      sourceLectureContent: lectureContent?.content,
    };
  }

  async getGenerateStatus(jobId: string) {
    const job = await this.contentQueue.getJob(jobId);

    if (!job)
      throw new NotFoundException(ErrorMessageKey.GENERATION_JOB_NOT_FOUND);

    const state = await job.getState();
    const cancelled =
      this.isGenerationCancelled(jobId) ||
      (state === 'failed' &&
        String(job.failedReason || '')
          .toUpperCase()
          .includes('CANCELLED'));

    const failure = generationErrorPayload(
      state === 'failed' ? job.failedReason : null,
      cancelled
        ? ErrorMessageKey.TOPIC_CONTENT_GENERATION_CANCELLED
        : ErrorMessageKey.TOPIC_CONTENT_GENERATE_FAILED,
    );

    return {
      jobId,
      status: cancelled && state === 'failed' ? 'cancelled' : state,
      progress: job.progress,
      result: state === 'completed' ? job.returnvalue : null,
      error: failure.error,
      errorKey: failure.errorKey,
      cancelled,
    };
  }

  isGenerationCancelled(jobId: string | number | undefined | null): boolean {
    if (jobId == null) return false;
    return this.cancelledGenerationJobs.has(String(jobId));
  }

  assertGenerationNotCancelled(jobId: string | number | undefined | null) {
    if (this.isGenerationCancelled(jobId)) {
      throw new BadRequestException(
        ErrorMessageKey.TOPIC_CONTENT_GENERATION_CANCELLED,
      );
    }
  }

  async cancelGenerate(jobId: string) {
    const job = await this.contentQueue.getJob(jobId);
    if (!job)
      throw new NotFoundException(ErrorMessageKey.GENERATION_JOB_NOT_FOUND);

    const state = await job.getState();
    if (state === 'completed') {
      return {
        jobId,
        status: state,
        cancelled: false,
        message: 'Generation already completed',
      };
    }

    this.cancelledGenerationJobs.add(String(jobId));

    try {
      const previous =
        job.progress && typeof job.progress === 'object'
          ? (job.progress as Record<string, unknown>)
          : {};
      await job.updateProgress({
        ...previous,
        cancelled: true,
        message: 'Cancelled by user',
      });
    } catch {
      /* progress update is best-effort while cancelling */
    }

    if (state === 'waiting' || state === 'delayed' || state === 'prioritized') {
      try {
        await job.remove();
      } catch {
        /* ignore */
      }
    } else if (state === 'active') {
      try {
        await job.moveToFailed(
          new Error(ErrorMessageKey.TOPIC_CONTENT_GENERATION_CANCELLED),
          '0',
          true,
        );
      } catch {
        /* worker will stop at next cancellation check */
      }
    } else if (state === 'failed') {
      /* already failed — treat as cancelled if we marked the set */
    }

    // Drop the cancel flag later so memory does not grow forever
    setTimeout(
      () => this.cancelledGenerationJobs.delete(String(jobId)),
      30 * 60 * 1000,
    );

    return {
      jobId,
      status: 'cancelled',
      cancelled: true,
    };
  }

  private parseUploadedFileMeta(content: unknown): UploadedFileMeta | null {
    if (!content || typeof content !== 'object') return null;
    const data = content as Record<string, unknown>;

    const readMeta = (
      meta: Record<string, unknown>,
    ): UploadedFileMeta | null => {
      if (
        meta.source !== 'upload' ||
        typeof meta.fileName !== 'string' ||
        typeof meta.filePath !== 'string'
      ) {
        return null;
      }

      return {
        source: 'upload',
        fileName: meta.fileName,
        filePath: meta.filePath,
        size: typeof meta.size === 'number' ? meta.size : 0,
        mimeType:
          typeof meta.mimeType === 'string'
            ? meta.mimeType
            : 'application/octet-stream',
      };
    };

    const direct = readMeta(data);
    if (direct) return direct;

    if (data.metadata && typeof data.metadata === 'object') {
      return readMeta(data.metadata as Record<string, unknown>);
    }

    return null;
  }

  /** @deprecated use parseUploadedFileMeta */
  private parseUploadedLectureMeta(content: unknown): UploadedFileMeta | null {
    return this.parseUploadedFileMeta(content);
  }

  async uploadLecture(
    tenantId: number,
    topicId: number,
    file: Express.Multer.File,
  ) {
    return this.uploadTopicMaterial(tenantId, topicId, 'LECTURE', file);
  }

  async uploadSlideImage(
    tenantId: number,
    topicId: number,
    file: Express.Multer.File,
  ) {
    if (!file) throw new BadRequestException('Image file is required.');
    if (!file.mimetype?.toLowerCase().startsWith('image/')) {
      throw new BadRequestException('File must be an image.');
    }
    if (file.size > 3 * 1024 * 1024) {
      throw new BadRequestException('Image must be smaller than 3 MB.');
    }

    const topic = await this.prisma.topic.findFirst({
      where: { id: topicId, course: { tenantId } },
      select: { id: true },
    });
    if (!topic) throw new NotFoundException(ErrorMessageKey.TOPIC_NOT_FOUND);

    const extensionByMime: Record<string, string> = {
      'image/png': 'png',
      'image/jpeg': 'jpg',
      'image/webp': 'webp',
      'image/gif': 'gif',
      'image/svg+xml': 'svg',
    };
    const extension = extensionByMime[file.mimetype.toLowerCase()];
    if (!extension) {
      throw new BadRequestException(
        'Image must be PNG, JPEG, WebP, GIF, or SVG.',
      );
    }

    const relativeDir = join('slide-images', String(tenantId), String(topicId));
    const uploadDir = join(process.cwd(), 'public', relativeDir);
    await mkdir(uploadDir, { recursive: true });
    const fileName = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}.${extension}`;
    await writeFile(join(uploadDir, fileName), file.buffer);

    return {
      url: `/${relativeDir.replaceAll('\\', '/')}/${fileName}`,
      fileName: file.originalname,
      mimeType: file.mimetype,
      size: file.size,
    };
  }

  async uploadTopicMaterial(
    tenantId: number,
    topicId: number,
    type: UploadMaterialType,
    file: Express.Multer.File,
  ) {
    if (!file) {
      throw new BadRequestException(`${type} file is required.`);
    }

    const mimeType = file.mimetype?.toLowerCase() ?? '';
    const originalName = file.originalname ?? 'upload';

    if (type === 'SLIDES') {
      if (!isSlideFile(mimeType, originalName)) {
        throw new BadRequestException(
          'Slides must be a PowerPoint file (.ppt or .pptx).',
        );
      }
    } else if (!isDocumentFile(mimeType, originalName)) {
      const label =
        type === 'LAB'
          ? 'Lab manual'
          : type === 'TUTORIAL'
            ? 'Tutorial'
            : 'Lecture';
      throw new BadRequestException(
        `${label} must be a Word or PDF file (.doc, .docx, .pdf).`,
      );
    }

    const topic = await this.prisma.topic.findFirst({
      where: { id: topicId, course: { tenantId } },
      include: {
        topicContents: {
          where: { type },
          take: 1,
        },
      },
    });

    if (!topic) {
      throw new NotFoundException('Topic not found');
    }

    const existingMeta =
      this.parseUploadedFileMeta(topic.topicContents[0]?.content) ||
      (type === 'SLIDES'
        ? this.parseSkyworkSlidesMeta(topic.topicContents[0]?.content)
        : null);

    if (existingMeta?.filePath) {
      try {
        await unlink(join(process.cwd(), existingMeta.filePath));
      } catch {
        // Ignore missing files on disk.
      }
    }

    const folder = folderForType(type);
    const uploadDir = join(process.cwd(), 'tmp', folder, String(tenantId));
    await mkdir(uploadDir, { recursive: true });

    const safeName = originalName.replace(/[^\w.\-() ]+/g, '-');
    const storedFileName = `topic-${topicId}-${type.toLowerCase()}-${Date.now()}-${safeName}`;
    const relativePath = join('tmp', folder, String(tenantId), storedFileName);
    const absolutePath = join(process.cwd(), relativePath);

    await writeFile(absolutePath, file.buffer);

    // PDF lectures: extract text for downstream AI use. Word/PPT uploads are stored as files.
    if (type === 'LECTURE' && isPdfFile(mimeType, originalName)) {
      const extraction = await extractPdfDocument(file.buffer);
      if (!extraction.text || extraction.nonEmptyPageCount === 0) {
        try {
          await unlink(absolutePath);
        } catch {
          // Ignore cleanup errors.
        }
        throw new BadRequestException(
          extraction.warnings.length > 0
            ? `PDF text extraction failed: ${extraction.warnings.join(' ')}`
            : 'PDF does not contain readable text. Upload a text-based PDF or a clearer scan.',
        );
      }

      const content = buildLectureContentFromPdfExtraction({
        topicTitle: topic.title,
        fileName: originalName,
        filePath: relativePath,
        size: file.size,
        extraction,
      });

      this.logger.log(
        `Uploaded lecture extracted for topic ${topicId}: method=${extraction.method}, pages=${extraction.pageCount}, characters=${extraction.characterCount}`,
      );

      return this.saveContent(
        topicId,
        topic.courseId,
        tenantId,
        'LECTURE',
        content,
      );
    }

    const content: UploadedFileMeta & {
      uploadedAt: string;
      materialType: UploadMaterialType;
    } = {
      source: 'upload',
      fileName: originalName,
      filePath: relativePath,
      size: file.size,
      mimeType: mimeType || 'application/octet-stream',
      uploadedAt: new Date().toISOString(),
      materialType: type,
    };

    return this.saveContent(topicId, topic.courseId, tenantId, type, content);
  }

  async getLectureFile(tenantId: number, topicId: number) {
    return this.getUploadedMaterialFile(tenantId, topicId, 'LECTURE');
  }

  async getLabFile(tenantId: number, topicId: number) {
    return this.getUploadedMaterialFile(tenantId, topicId, 'LAB');
  }

  async getTutorialFile(tenantId: number, topicId: number) {
    return this.getUploadedMaterialFile(tenantId, topicId, 'TUTORIAL');
  }

  private async getUploadedMaterialFile(
    tenantId: number,
    topicId: number,
    type: UploadMaterialType,
  ) {
    const topic = await this.prisma.topic.findFirst({
      where: { id: topicId, course: { tenantId } },
      include: {
        topicContents: {
          where: { type, status: 'COMPLETED' },
          take: 1,
        },
      },
    });

    if (!topic) {
      throw new NotFoundException('Topic not found');
    }

    let meta: { fileName: string; filePath: string; mimeType: string } | null =
      this.parseUploadedFileMeta(topic.topicContents[0]?.content);

    if (!meta && type === 'SLIDES') {
      meta = this.parseSkyworkSlidesMeta(topic.topicContents[0]?.content);
    }

    if (!meta) {
      throw new NotFoundException(
        `Uploaded ${type.toLowerCase()} file not found`,
      );
    }

    const absolutePath = join(process.cwd(), meta.filePath);
    try {
      await access(absolutePath);
    } catch {
      // Common when the file was uploaded on another machine that shares Neon
      // (metadata exists, binary does not). Force a clear 404 so the UI can
      // ask the teacher to re-upload instead of failing inside createReadStream.
      throw new NotFoundException(
        `Uploaded ${type.toLowerCase()} file is missing on this server. Please upload it again.`,
      );
    }

    return {
      filePath: absolutePath,
      fileName: meta.fileName,
      mimeType: meta.mimeType,
    };
  }

  async deleteUploadedLecture(tenantId: number, topicId: number) {
    return this.deleteUploadedMaterial(tenantId, topicId, 'LECTURE');
  }

  async deleteUploadedMaterial(
    tenantId: number,
    topicId: number,
    type: UploadMaterialType,
  ) {
    const topic = await this.prisma.topic.findFirst({
      where: { id: topicId, course: { tenantId } },
      include: {
        topicContents: {
          where: { type },
          take: 1,
        },
      },
    });

    if (!topic) {
      throw new NotFoundException('Topic not found');
    }

    const meta =
      this.parseUploadedFileMeta(topic.topicContents[0]?.content) ||
      (type === 'SLIDES'
        ? this.parseSkyworkSlidesMeta(topic.topicContents[0]?.content)
        : null);

    if (!meta) {
      throw new NotFoundException(
        `Uploaded ${type.toLowerCase()} file not found`,
      );
    }

    try {
      await unlink(join(process.cwd(), meta.filePath));
    } catch {
      // Ignore missing files on disk.
    }

    await this.prisma.topicContent.delete({
      where: { topicId_type: { topicId, type } },
    });

    return { success: true };
  }

  private parseSkyworkSlidesMeta(content: unknown): {
    source: 'skywork';
    fileName: string;
    filePath: string;
    mimeType: string;
  } | null {
    if (!content || typeof content !== 'object') return null;
    const data = content as Record<string, unknown>;
    if (
      data.source !== 'skywork' ||
      typeof data.fileName !== 'string' ||
      typeof data.filePath !== 'string'
    ) {
      return null;
    }

    return {
      source: 'skywork',
      fileName: data.fileName,
      filePath: data.filePath,
      mimeType:
        typeof data.mimeType === 'string'
          ? data.mimeType
          : 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    };
  }

  async getSlidesMeta(tenantId: number, topicId: number) {
    const topic = await this.prisma.topic.findFirst({
      where: { id: topicId, course: { tenantId } },
      include: {
        topicContents: {
          where: { type: 'SLIDES' },
          take: 1,
        },
      },
    });

    if (!topic?.topicContents?.[0]) return null;
    return (
      this.parseSkyworkSlidesMeta(topic.topicContents[0].content) ||
      this.parseUploadedFileMeta(topic.topicContents[0].content)
    );
  }

  async getSlidesFile(tenantId: number, topicId: number) {
    return this.getUploadedMaterialFile(tenantId, topicId, 'SLIDES');
  }

  async savePartialContent(
    topicId: number,
    courseId: number,
    tenantId: number,
    type: ContentType,
    content: any,
  ) {
    const review = resolveReviewStatus(type, 'DRAFT');
    return await this.prisma.topicContent.upsert({
      where: { topicId_type: { topicId, type } },
      create: {
        topicId,
        courseId,
        tenantId,
        type,
        status: 'PROCESSING',
        reviewStatus: review,
        content,
      },
      update: {
        status: 'PROCESSING',
        reviewStatus: review,
        content,
      },
    });
  }

  async saveContent(
    topicId: number,
    courseId: number,
    tenantId: number,
    type: ContentType,
    content: any,
    reviewStatus: 'DRAFT' | 'ACCEPTED' = 'DRAFT',
  ) {
    const review = resolveReviewStatus(type, reviewStatus);
    return await withDbRetry(() =>
      this.prisma.topicContent.upsert({
        where: { topicId_type: { topicId, type } },
        create: {
          topicId,
          courseId,
          tenantId,
          type,
          status: 'COMPLETED',
          reviewStatus: review,
          content,
        },
        update: {
          status: 'COMPLETED',
          reviewStatus: review,
          content,
        },
      }),
    );
  }

  async acceptContent(
    tenantId: number,
    topicId: number,
    type: ContentType,
    content?: unknown,
  ) {
    // Single scoped write on the happy path; the tenant check rides along in
    // the filter so accepting never needs a second round trip.
    const updated = await withDbRetry(() =>
      this.prisma.topicContent.updateMany({
        where: { topicId, type, course: { tenantId } },
        data: {
          status: 'COMPLETED',
          reviewStatus: 'ACCEPTED',
          ...(content != null ? { content: content as any } : {}),
        },
      }),
    );

    if (updated.count > 0) {
      return { topicId, type, reviewStatus: 'ACCEPTED' as const };
    }

    const topic = await withDbRetry(() =>
      this.prisma.topic.findFirst({
        where: { id: topicId, course: { tenantId } },
        select: { id: true, courseId: true },
      }),
    );

    if (!topic) {
      throw new NotFoundException(ErrorMessageKey.TOPIC_NOT_FOUND);
    }
    if (content == null) {
      throw new BadRequestException('No content to accept');
    }

    await this.saveContent(
      topicId,
      topic.courseId,
      tenantId,
      type,
      content,
      'ACCEPTED',
    );
    return { topicId, type, reviewStatus: 'ACCEPTED' as const };
  }

  async markContentDraft(tenantId: number, topicId: number, type: ContentType) {
    if (isAlwaysAccepted(type)) {
      return { topicId, type, reviewStatus: 'ACCEPTED' as const };
    }

    const updated = await withDbRetry(() =>
      this.prisma.topicContent.updateMany({
        where: { topicId, type, course: { tenantId } },
        data: { reviewStatus: 'DRAFT' },
      }),
    );

    if (updated.count === 0) {
      throw new NotFoundException('Topic content not found');
    }

    return { topicId, type, reviewStatus: 'DRAFT' as const };
  }

  async updateSlidesDeck(
    tenantId: number,
    topicId: number,
    body: { content?: Record<string, unknown>; slides?: unknown[] },
  ) {
    const topic = await this.prisma.topic.findFirst({
      where: { id: topicId, course: { tenantId } },
      include: {
        topicContents: {
          where: { type: 'SLIDES' },
          orderBy: { updatedAt: 'desc' },
          take: 1,
        },
      },
    });

    if (!topic) {
      throw new NotFoundException(ErrorMessageKey.TOPIC_NOT_FOUND);
    }

    const existingRow = topic.topicContents[0];
    const existing = existingRow?.content;
    const existingObj =
      existing && typeof existing === 'object' && !Array.isArray(existing)
        ? (existing as Record<string, unknown>)
        : {};

    const incomingSlides = Array.isArray(body?.slides)
      ? body.slides
      : Array.isArray(body?.content?.slides)
        ? (body.content.slides as unknown[])
        : null;

    if (!incomingSlides) {
      throw new BadRequestException('slides array is required');
    }

    const normalizedSlides = incomingSlides.map((slide, index) => {
      const item =
        slide && typeof slide === 'object'
          ? (slide as Record<string, unknown>)
          : {};
      return {
        ...item,
        slideNumber: index + 1,
      };
    });

    const previousFile =
      this.parseUploadedFileMeta(existing) ||
      this.parseSkyworkSlidesMeta(existing);

    // Saving an editable deck replaces any uploaded/Skywork file meta so the
    // studio and topics list treat it as GradX JSON (not download-only).
    const {
      fileName: _fileName,
      filePath: _filePath,
      mimeType: _mimeType,
      size: _size,
      uploadedAt: _uploadedAt,
      materialType: _materialType,
      ...existingWithoutFile
    } = existingObj;

    const contentPayload = {
      ...existingWithoutFile,
      ...(body.content && typeof body.content === 'object' ? body.content : {}),
      source: 'gradx',
      provider:
        typeof existingWithoutFile.provider === 'string' &&
        existingWithoutFile.provider !== 'skywork'
          ? existingWithoutFile.provider
          : 'openrouter',
      slides: normalizedSlides,
      totalSlides: normalizedSlides.length,
      editedAt: new Date().toISOString(),
    };

    const saved = await this.saveContent(
      topicId,
      topic.courseId,
      tenantId,
      'SLIDES',
      contentPayload,
      'ACCEPTED',
    );

    if (previousFile?.filePath) {
      try {
        await unlink(join(process.cwd(), previousFile.filePath));
      } catch {
        // Ignore missing files on disk.
      }
    }

    return saved;
  }

  private async buildCollegeDocumentJob(
    tenantId: number,
    topicId: number,
    kind: CollegeDocumentKind,
    body: Record<string, unknown>,
    userId?: number,
  ): Promise<CollegeDocumentJob> {
    const topic = await this.prisma.topic.findFirst({
      where: { id: topicId, course: { tenantId } },
      include: {
        course: { include: { clos: true } },
        topicClos: { include: { clo: true } },
        topicContents: {
          where: {
            type: { in: ['SLIDES', 'LECTURE'] },
            status: 'COMPLETED',
          },
          orderBy: { updatedAt: 'desc' },
        },
      },
    });
    if (!topic) throw new NotFoundException(ErrorMessageKey.TOPIC_NOT_FOUND);

    const slides = topic.topicContents.find((row) => row.type === 'SLIDES');
    const lecture = topic.topicContents.find((row) => row.type === 'LECTURE');
    const sourceRow = slides?.content ? slides : lecture?.content ? lecture : null;
    const sourceType: CollegeDocumentJob['sourceType'] = slides?.content
      ? 'SLIDES'
      : lecture?.content
        ? 'LECTURE'
        : 'NONE';
    if (sourceType === 'NONE') {
      throw new BadRequestException(
        'Generate slide content (or a lecture) for this topic before creating a lab manual or tutorial.',
      );
    }

    const linkedCloCodes = topic.topicClos
      .map((row) => String(row.clo?.code || '').trim())
      .filter(Boolean);
    const mappedClos = topic.course.clos.map((clo) => ({
      code: clo.code,
      category: clo.category,
      programCLOCode: clo.programCLOCode,
      description: clo.description,
      teachingStrategies: clo.teachingStrategies,
      assessmentMethods: clo.assessmentMethods,
      courseId: clo.courseId,
    }));
    const paramsBody =
      body.params && typeof body.params === 'object'
        ? (body.params as Record<string, unknown>)
        : body;
    const language =
      paramsBody.contentLanguage === 'ar' || paramsBody.contentLanguage === 'en'
        ? paramsBody.contentLanguage
        : detectContentLanguage(
            topic.title,
            topic.course.title,
            topic.course.description,
          );

    const params: CollegeDocumentParams = {
      documentNo: Math.max(
        1,
        Number(paramsBody.documentNo ?? topic.topicNumber) || topic.topicNumber || 1,
      ),
      title: String(paramsBody.title || topic.title).trim(),
      courseCode: String(paramsBody.courseCode || topic.course.code || '').trim(),
      courseName: String(
        paramsBody.courseName || topic.course.title || '',
      ).trim(),
      semester: String(
        paramsBody.semester ||
          [topic.course.semester, topic.course.academicYear]
            .filter(Boolean)
            .join(' ') ||
          '',
      ).trim(),
      instructor: String(paramsBody.instructor || '').trim(),
      section: String(paramsBody.section || '').trim(),
      duration: String(
        paramsBody.duration ||
          (kind === 'TUTORIAL'
            ? '50 minutes (1 contact hour)'
            : '100 minutes (2 contact hours)'),
      ).trim(),
      relatedLecture: String(
        paramsBody.relatedLecture ||
          `Topic ${topic.topicNumber}: ${topic.title}`,
      ).trim(),
      prerequisites: String(paramsBody.prerequisites || '').trim(),
      toolsOrMaterials: String(
        paramsBody.toolsOrMaterials ||
          (kind === 'TUTORIAL'
            ? 'Calculator, formula sheet; no electronic devices'
            : 'Lab PC, required software as specified by the instructor'),
      ).trim(),
      totalMarks: Math.max(1, Number(paramsBody.totalMarks) || 10),
      guidedCount: Math.min(
        8,
        Math.max(2, Number(paramsBody.guidedCount) || (kind === 'LAB' ? 4 : 1)),
      ),
      taskOrProblemCount: Math.min(
        10,
        Math.max(
          2,
          Number(paramsBody.taskOrProblemCount) || (kind === 'LAB' ? 2 : 5),
        ),
      ),
      questionCount: Math.min(
        8,
        Math.max(3, Number(paramsBody.questionCount) || 5),
      ),
      contentLanguage: language,
      includeSubmission: paramsBody.includeSubmission !== false,
      includeRubric: paramsBody.includeRubric !== false,
    };

    const planId =
      body.generationPlanId != null ? Number(body.generationPlanId) : null;
    const resolved = await this.generationPlans.resolveModels(
      Number.isFinite(planId) ? planId : null,
    );
    const writer = resolved.models.writer ?? resolved.models.default;

    const references = z
      .array(ReferenceSchema)
      .parse(topic.course.references ?? []);

    return {
      tenantId,
      userId,
      topicId,
      courseId: topic.courseId,
      kind,
      topicTitle: topic.title,
      topicNumber: topic.topicNumber,
      courseTitle: topic.course.title,
      courseDescription: topic.course.description || '',
      clos: mappedClos,
      targetedCloIds: linkedCloCodes.length
        ? linkedCloCodes
        : mappedClos.map((clo) => clo.code),
      references,
      sourceContent: sourceRow?.content ?? {},
      sourceType,
      params,
      generationPlanId: resolved.planId,
      generationPlanCode: resolved.code,
      model: writer?.model || null,
      fallbackModels: writer?.fallbackModels ?? [],
      maxTokens: writer?.maxTokens ?? 8192,
    };
  }

  private writeSse(res: Response, event: string, data: unknown) {
    if (res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  async streamCollegeDocument(
    tenantId: number,
    topicId: number,
    kind: CollegeDocumentKind,
    body: Record<string, unknown>,
    userId: number,
    res: Response,
  ) {
    const job = await this.buildCollegeDocumentJob(
      tenantId,
      topicId,
      kind,
      body,
      userId,
    );

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const abort = new AbortController();
    let finished = false;
    res.on('close', () => {
      if (!finished) abort.abort();
    });
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, 15000);

    this.writeSse(res, 'session', {
      kind,
      generationPlanId: job.generationPlanId,
      generationPlanCode: job.generationPlanCode,
    });

    try {
      const contentType: ContentType = kind === 'TUTORIAL' ? 'TUTORIAL' : 'LAB';
      const run =
        kind === 'TUTORIAL'
          ? this.topicContentAiService.generateCollegeTutorialStreaming.bind(
              this.topicContentAiService,
            )
          : this.topicContentAiService.generateCollegeLabStreaming.bind(
              this.topicContentAiService,
            );

      const partialThrottle = new PartialSaveThrottle();
      const result = await runWithAiContext(
        {
          userId,
          tenantId,
          purpose: kind === 'TUTORIAL' ? 'topic_tutorial' : 'topic_lab',
          generationPlanCode: job.generationPlanCode,
        },
        () =>
          run(job, async (progress) => {
            if (abort.signal.aborted) return;
            this.writeSse(res, 'progress', progress);
            if (
              progress.partial &&
              partialThrottle.shouldSave(progress.percent)
            ) {
              await this.savePartialContent(
                topicId,
                job.courseId,
                tenantId,
                contentType,
                progress.partial,
              );
            }
          }),
      );

      await this.saveContent(
        topicId,
        job.courseId,
        tenantId,
        contentType,
        result,
        'ACCEPTED',
      );
      this.writeSse(res, 'done', { content: result });
      this.writeSse(res, 'end', { status: 'completed' });
    } catch (error) {
      if (!abort.signal.aborted) {
        const payload = generationErrorPayload(error);
        this.logger.error(
          `College ${kind} generation failed for topic ${topicId}`,
          error instanceof Error ? error.stack : error,
        );
        this.writeSse(res, 'error', payload);
      }
    } finally {
      finished = true;
      clearInterval(heartbeat);
      if (!res.writableEnded) res.end();
    }
  }

  async optimizeCollegeDocument(
    tenantId: number,
    topicId: number,
    kind: CollegeDocumentKind,
    body: { instruction?: string; content?: Record<string, unknown>; generationPlanId?: number; params?: Record<string, unknown> },
    userId: number,
  ) {
    const instruction = String(body?.instruction || '').trim();
    if (!instruction) {
      throw new BadRequestException('optimization instruction is required');
    }
    const job = await this.buildCollegeDocumentJob(
      tenantId,
      topicId,
      kind,
      {
        params: body.params,
        generationPlanId: body.generationPlanId,
      },
      userId,
    );
    const contentType: ContentType = kind === 'TUTORIAL' ? 'TUTORIAL' : 'LAB';
    const existing = await this.prisma.topicContent.findFirst({
      where: { topicId, courseId: job.courseId, tenantId, type: contentType },
      orderBy: { updatedAt: 'desc' },
    });
    const current =
      body.content && typeof body.content === 'object'
        ? body.content
        : existing?.content &&
            typeof existing.content === 'object' &&
            !Array.isArray(existing.content)
          ? (existing.content as Record<string, unknown>)
          : null;
    if (!current) {
      throw new BadRequestException('Generate the document before optimizing it.');
    }

    const updated = await runWithAiContext(
      {
        userId,
        tenantId,
        purpose: kind === 'TUTORIAL' ? 'topic_tutorial' : 'topic_lab',
        generationPlanCode: job.generationPlanCode,
      },
      () =>
        this.topicContentAiService.optimizeCollegeDocument(
          job,
          current,
          instruction,
        ),
    );
    return this.saveContent(
      topicId,
      job.courseId,
      tenantId,
      contentType,
      updated,
      'ACCEPTED',
    );
  }

  async updateCollegeDocument(
    tenantId: number,
    topicId: number,
    kind: CollegeDocumentKind,
    body: { content?: Record<string, unknown> },
  ) {
    const contentType: ContentType = kind === 'TUTORIAL' ? 'TUTORIAL' : 'LAB';
    const topic = await this.prisma.topic.findFirst({
      where: { id: topicId, course: { tenantId } },
      include: {
        topicContents: {
          where: { type: contentType },
          orderBy: { updatedAt: 'desc' },
          take: 1,
        },
      },
    });
    if (!topic) throw new NotFoundException(ErrorMessageKey.TOPIC_NOT_FOUND);

    const existingRow = topic.topicContents[0];
    const existing = existingRow?.content;
    const existingObj =
      existing && typeof existing === 'object' && !Array.isArray(existing)
        ? (existing as Record<string, unknown>)
        : {};
    const incoming =
      body?.content && typeof body.content === 'object' ? body.content : body;
    if (!incoming || typeof incoming !== 'object') {
      throw new BadRequestException('document content is required');
    }
    return this.saveContent(
      topicId,
      topic.courseId,
      tenantId,
      contentType,
      {
        ...existingObj,
        ...incoming,
        source: existingObj.source || 'gradx',
        provider: existingObj.provider || 'openrouter',
        editedAt: new Date().toISOString(),
      },
      'ACCEPTED',
    );
  }

  async updateLabManual(
    tenantId: number,
    topicId: number,
    body: { content?: Record<string, unknown> },
  ) {
    const topic = await this.prisma.topic.findFirst({
      where: { id: topicId, course: { tenantId } },
      include: {
        topicContents: {
          where: { type: 'LAB' },
          orderBy: { updatedAt: 'desc' },
          take: 1,
        },
      },
    });

    if (!topic) {
      throw new NotFoundException(ErrorMessageKey.TOPIC_NOT_FOUND);
    }

    const existingRow = topic.topicContents[0];
    const existing = existingRow?.content;
    const existingObj =
      existing && typeof existing === 'object' && !Array.isArray(existing)
        ? (existing as Record<string, unknown>)
        : {};

    const incoming =
      body?.content && typeof body.content === 'object' ? body.content : body;

    if (!incoming || typeof incoming !== 'object') {
      throw new BadRequestException('lab content is required');
    }

    const contentPayload = {
      ...existingObj,
      ...incoming,
      source: existingObj.source || 'gradx',
      provider: existingObj.provider || 'openrouter',
      editedAt: new Date().toISOString(),
    };

    return this.saveContent(
      topicId,
      topic.courseId,
      tenantId,
      'LAB',
      contentPayload,
      'ACCEPTED',
    );
  }
}
