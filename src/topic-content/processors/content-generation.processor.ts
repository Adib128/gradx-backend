import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { TopicContentAiService } from '../topic-content-ai.service';
import { Job } from 'bullmq';
import { ContentGenerationJob } from '../interfaces/content-generation-job.interface';
import { TopicContentService } from '../topic-content.service';
import { ErrorMessageKey } from 'src/common/constants/error-message';
import { runWithAiContext } from 'src/common/helpers/openrouter-chat.helper';
import {
  TOPIC_CONTENT_QUEUE,
  TOPIC_CONTENT_QUEUE_CONCURRENCY,
} from '../topic-content.constants';
import { PartialSaveThrottle } from '../utils/partial-save-throttle.util';

@Processor(TOPIC_CONTENT_QUEUE, {
  concurrency: TOPIC_CONTENT_QUEUE_CONCURRENCY,
  lockDuration: 15 * 60 * 1000,
  stalledInterval: 60 * 1000,
  maxStalledCount: 2,
})
export class ContentGeneratonProcessor extends WorkerHost {
  private readonly logger = new Logger(ContentGeneratonProcessor.name);

  constructor(
    private readonly topicContentAiService: TopicContentAiService,
    private readonly topicContentService: TopicContentService,
  ) {
    super();
    this.logger.log(
      `Topic content worker concurrency=${TOPIC_CONTENT_QUEUE_CONCURRENCY}`,
    );
  }

  private assertNotCancelled(job: Job<ContentGenerationJob>) {
    this.topicContentService.assertGenerationNotCancelled(job.id);
  }

  private async maybeSavePartial(
    throttle: PartialSaveThrottle,
    job: Job<ContentGenerationJob>,
    type: ContentGenerationJob['type'],
    partial: unknown,
    percent?: number,
  ) {
    if (!throttle.shouldSave(percent) || partial == null) return;
    await this.topicContentService.savePartialContent(
      job.data.topicId,
      job.data.courseId,
      job.data.tenantId,
      type,
      partial,
    );
  }

  async process(job: Job<ContentGenerationJob>) {
    const purposeByType: Record<string, string> = {
      SLIDES: 'topic_slides',
      LAB: 'topic_lab',
      TUTORIAL: 'topic_tutorial',
      QUIZ: 'topic_quiz',
    };
    const partialThrottle = new PartialSaveThrottle();

    return runWithAiContext(
      {
        userId: job.data.userId,
        tenantId: job.data.tenantId,
        purpose: purposeByType[job.data.type] || 'topic_content',
      },
      async () => {
        try {
          this.assertNotCancelled(job);

          if (job.data.type === 'SLIDES') {
            const result = await this.topicContentAiService.generateSlides(
              job.data,
              async (progress) => {
                this.assertNotCancelled(job);
                await job.updateProgress({
                  stage: progress.stage,
                  percent: progress.percent,
                  message: progress.message,
                  partial: progress.partial,
                });
                await this.maybeSavePartial(
                  partialThrottle,
                  job,
                  'SLIDES',
                  progress.partial,
                  progress.percent,
                );
              },
            );

            this.assertNotCancelled(job);
            await this.topicContentService.saveContent(
              job.data.topicId,
              job.data.courseId,
              job.data.tenantId,
              'SLIDES',
              result,
            );
            return result;
          }

          if (job.data.type === 'LAB') {
            const result = await this.topicContentAiService.generateLabStreaming(
              job.data,
              async (progress) => {
                this.assertNotCancelled(job);
                await job.updateProgress(progress);
                await this.maybeSavePartial(
                  partialThrottle,
                  job,
                  'LAB',
                  progress.partial,
                  progress.percent,
                );
              },
            );

            this.assertNotCancelled(job);
            await this.topicContentService.saveContent(
              job.data.topicId,
              job.data.courseId,
              job.data.tenantId,
              'LAB',
              result,
              'ACCEPTED',
            );
            return result;
          }

          this.assertNotCancelled(job);
          const result = await this.topicContentAiService.generate(
            job.data.type,
            job.data,
          );
          this.assertNotCancelled(job);
          await this.topicContentService.saveContent(
            job.data.topicId,
            job.data.courseId,
            job.data.tenantId,
            job.data.type,
            result,
          );
          return result;
        } catch (error) {
          if (
            this.topicContentService.isGenerationCancelled(job.id) ||
            String((error as Error)?.message || '')
              .toUpperCase()
              .includes('CANCELLED')
          ) {
            throw new Error(ErrorMessageKey.TOPIC_CONTENT_GENERATION_CANCELLED);
          }
          throw error;
        }
      },
    );
  }
}
