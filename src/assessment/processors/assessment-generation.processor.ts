import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { AssessmentService } from '../assessment.service';
import {
  AssessmentGenerationJob,
  AssessmentGenerationProgress,
} from '../interfaces/assessment-generation-job.interface';
import { runWithAiContext } from 'src/common/helpers/openrouter-chat.helper';
import {
  ASSESSMENT_QUEUE,
  ASSESSMENT_QUEUE_CONCURRENCY,
} from '../assessment.constants';

@Processor(ASSESSMENT_QUEUE, {
  concurrency: ASSESSMENT_QUEUE_CONCURRENCY,
  lockDuration: 15 * 60 * 1000,
  stalledInterval: 60 * 1000,
  maxStalledCount: 2,
})
export class AssessmentGenerationProcessor extends WorkerHost {
  private readonly logger = new Logger(AssessmentGenerationProcessor.name);

  constructor(private readonly assessmentService: AssessmentService) {
    super();
    this.logger.log(
      `Assessment generation worker concurrency=${ASSESSMENT_QUEUE_CONCURRENCY}`,
    );
  }

  async process(job: Job<AssessmentGenerationJob>) {
    return runWithAiContext(
      {
        userId: job.data.userId,
        tenantId: job.data.tenantId,
        purpose: 'assessment_generate',
      },
      () =>
        this.assessmentService.runGenerationJob(
          job.data,
          async (progress: AssessmentGenerationProgress) => {
            await job.updateProgress(progress);
          },
        ),
    );
  }
}
