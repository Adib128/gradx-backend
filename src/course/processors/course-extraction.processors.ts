import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { CourseAIService } from '../course-ai.service';
import { Job } from 'bullmq';
import { runWithAiContext } from 'src/common/helpers/openrouter-chat.helper';
import {
  COURSE_EXTRACTION_QUEUE,
  COURSE_EXTRACTION_QUEUE_CONCURRENCY,
} from '../course.constants';
import {
  deleteCourseExtractionUpload,
  readCourseExtractionUpload,
} from '../utils/course-extraction-storage.util';

export interface CourseExtractionJob {
  /** Relative path under uploads/course-extraction (preferred). */
  filePath?: string;
  /** Legacy Redis payload — still accepted until old jobs drain. */
  base64?: string;
  mimeType: string;
  filename?: string;
  userId?: number;
  tenantId?: number;
}

@Processor(COURSE_EXTRACTION_QUEUE, {
  concurrency: COURSE_EXTRACTION_QUEUE_CONCURRENCY,
  lockDuration: 10 * 60 * 1000,
  stalledInterval: 60 * 1000,
  maxStalledCount: 2,
})
export class CourseProcessors extends WorkerHost {
  private readonly logger = new Logger(CourseProcessors.name);

  constructor(private readonly courseAIService: CourseAIService) {
    super();
    this.logger.log(
      `Course extraction worker concurrency=${COURSE_EXTRACTION_QUEUE_CONCURRENCY}`,
    );
  }

  async process(job: Job<CourseExtractionJob>) {
    await job.updateProgress(10);

    let buffer: Buffer | null = null;
    const filePath = job.data.filePath;

    try {
      if (filePath) {
        buffer = await readCourseExtractionUpload(filePath);
      } else if (job.data.base64) {
        buffer = Buffer.from(job.data.base64, 'base64');
      } else {
        throw new Error('COURSE_EXTRACT_FILE_REQUIRED');
      }

      const base64 = buffer.toString('base64');
      const result = await runWithAiContext(
        {
          userId: job.data.userId,
          tenantId: job.data.tenantId,
          purpose: 'course_extract',
        },
        () =>
          this.courseAIService.extractFromBase64(
            base64,
            job.data.mimeType,
            job.data.filename,
          ),
      );

      await job.updateProgress(100);
      return result;
    } finally {
      if (filePath) {
        await deleteCourseExtractionUpload(filePath);
      }
    }
  }
}
