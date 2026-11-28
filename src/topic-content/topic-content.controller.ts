import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Res,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { createReadStream } from 'node:fs';
import { GetUser } from 'src/auth/decorators/get-user.decorator';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { GenerateContentDto } from './dto/generate-content.dto';
import { TopicContentService } from './topic-content.service';

type UploadMaterialParam = 'lecture' | 'slides' | 'lab' | 'tutorial';

function toMaterialType(type: string): 'LECTURE' | 'SLIDES' | 'LAB' | 'TUTORIAL' {
  const normalized = type.toLowerCase();
  if (normalized === 'lecture') return 'LECTURE';
  if (normalized === 'slides' || normalized === 'slide') return 'SLIDES';
  if (normalized === 'lab') return 'LAB';
  if (normalized === 'tutorial') return 'TUTORIAL';
  throw new BadRequestException('type must be lecture, slides, lab, or tutorial');
}

@UseGuards(JwtAuthGuard)
@Controller('topic-contents')
export class TopicContentController {
  constructor(private readonly topicContentService: TopicContentService) {}
  @Post(':topicId/generate')
  generate(
    @GetUser('tenantId') tenantId: number,
    @GetUser('userId') userId: number,
    @Param('topicId', ParseIntPipe) topicId: number,
    @Body() generateContentDto: GenerateContentDto,
  ) {
    return this.topicContentService.generate(
      tenantId,
      topicId,
      generateContentDto,
      userId,
    );
  }

  @Post(':topicId/preview-prompt')
  previewPrompt(
    @GetUser('tenantId') tenantId: number,
    @Param('topicId', ParseIntPipe) topicId: number,
    @Body() generateContentDto: GenerateContentDto,
  ) {
    return this.topicContentService.previewPrompt(
      tenantId,
      topicId,
      generateContentDto,
    );
  }

  @Get('generate/:jobId/status')
  getGenerateStatus(@Param('jobId') jobId: string) {
    return this.topicContentService.getGenerateStatus(jobId);
  }

  @Post('generate/:jobId/cancel')
  cancelGenerate(@Param('jobId') jobId: string) {
    return this.topicContentService.cancelGenerate(jobId);
  }

  @Patch(':topicId/slides')
  updateSlides(
    @GetUser('tenantId') tenantId: number,
    @Param('topicId', ParseIntPipe) topicId: number,
    @Body() body: { content?: Record<string, unknown>; slides?: unknown[] },
  ) {
    return this.topicContentService.updateSlidesDeck(tenantId, topicId, body);
  }

  @Patch(':topicId/lab')
  updateLab(
    @GetUser('tenantId') tenantId: number,
    @Param('topicId', ParseIntPipe) topicId: number,
    @Body() body: { content?: Record<string, unknown> },
  ) {
    return this.topicContentService.updateLabManual(tenantId, topicId, body);
  }

  @Post(':topicId/lab/generate-stream')
  streamLabManual(
    @GetUser('tenantId') tenantId: number,
    @GetUser('userId') userId: number,
    @Param('topicId', ParseIntPipe) topicId: number,
    @Body() body: Record<string, unknown>,
    @Res() res: Response,
  ) {
    return this.topicContentService.streamCollegeDocument(
      tenantId,
      topicId,
      'LAB',
      body || {},
      userId,
      res,
    );
  }

  @Post(':topicId/tutorial/generate-stream')
  streamTutorial(
    @GetUser('tenantId') tenantId: number,
    @GetUser('userId') userId: number,
    @Param('topicId', ParseIntPipe) topicId: number,
    @Body() body: Record<string, unknown>,
    @Res() res: Response,
  ) {
    return this.topicContentService.streamCollegeDocument(
      tenantId,
      topicId,
      'TUTORIAL',
      body || {},
      userId,
      res,
    );
  }

  @Post(':topicId/lab/optimize')
  optimizeLab(
    @GetUser('tenantId') tenantId: number,
    @GetUser('userId') userId: number,
    @Param('topicId', ParseIntPipe) topicId: number,
    @Body()
    body: {
      instruction?: string;
      content?: Record<string, unknown>;
      generationPlanId?: number;
      params?: Record<string, unknown>;
    },
  ) {
    return this.topicContentService.optimizeCollegeDocument(
      tenantId,
      topicId,
      'LAB',
      body || {},
      userId,
    );
  }

  @Post(':topicId/tutorial/optimize')
  optimizeTutorial(
    @GetUser('tenantId') tenantId: number,
    @GetUser('userId') userId: number,
    @Param('topicId', ParseIntPipe) topicId: number,
    @Body()
    body: {
      instruction?: string;
      content?: Record<string, unknown>;
      generationPlanId?: number;
      params?: Record<string, unknown>;
    },
  ) {
    return this.topicContentService.optimizeCollegeDocument(
      tenantId,
      topicId,
      'TUTORIAL',
      body || {},
      userId,
    );
  }

  @Patch(':topicId/tutorial')
  updateTutorial(
    @GetUser('tenantId') tenantId: number,
    @Param('topicId', ParseIntPipe) topicId: number,
    @Body() body: { content?: Record<string, unknown> },
  ) {
    return this.topicContentService.updateCollegeDocument(
      tenantId,
      topicId,
      'TUTORIAL',
      body || {},
    );
  }

  @Post(':topicId/accept')
  acceptContent(
    @GetUser('tenantId') tenantId: number,
    @Param('topicId', ParseIntPipe) topicId: number,
    @Body() body: { type?: string; content?: unknown },
  ) {
    const type = String(body?.type || 'LECTURE').toUpperCase();
    if (!['LECTURE', 'SLIDES', 'LAB', 'QUIZ', 'TUTORIAL'].includes(type)) {
      throw new BadRequestException(
        'type must be LECTURE, SLIDES, LAB, QUIZ, or TUTORIAL',
      );
    }
    return this.topicContentService.acceptContent(
      tenantId,
      topicId,
      type as 'LECTURE' | 'SLIDES' | 'LAB' | 'QUIZ' | 'TUTORIAL',
      body?.content,
    );
  }

  @Post(':topicId/mark-draft')
  markDraft(
    @GetUser('tenantId') tenantId: number,
    @Param('topicId', ParseIntPipe) topicId: number,
    @Body() body: { type?: string },
  ) {
    const type = String(body?.type || 'LECTURE').toUpperCase();
    if (!['LECTURE', 'SLIDES', 'LAB', 'QUIZ', 'TUTORIAL'].includes(type)) {
      throw new BadRequestException(
        'type must be LECTURE, SLIDES, LAB, QUIZ, or TUTORIAL',
      );
    }
    return this.topicContentService.markContentDraft(
      tenantId,
      topicId,
      type as 'LECTURE' | 'SLIDES' | 'LAB' | 'QUIZ' | 'TUTORIAL',
    );
  }

  @Post(':topicId/slide-image')
  @UseInterceptors(FileInterceptor('file'))
  uploadSlideImage(
    @GetUser('tenantId') tenantId: number,
    @Param('topicId', ParseIntPipe) topicId: number,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.topicContentService.uploadSlideImage(tenantId, topicId, file);
  }

  @Post(':topicId/upload-lecture')
  @UseInterceptors(FileInterceptor('file'))
  uploadLecture(
    @GetUser('tenantId') tenantId: number,
    @Param('topicId', ParseIntPipe) topicId: number,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.topicContentService.uploadLecture(tenantId, topicId, file);
  }

  @Post(':topicId/upload/:type')
  @UseInterceptors(FileInterceptor('file'))
  uploadMaterial(
    @GetUser('tenantId') tenantId: number,
    @Param('topicId', ParseIntPipe) topicId: number,
    @Param('type') type: UploadMaterialParam,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.topicContentService.uploadTopicMaterial(
      tenantId,
      topicId,
      toMaterialType(type),
      file,
    );
  }

  @Get(':topicId/lecture-file')
  async getLectureFile(
    @GetUser('tenantId') tenantId: number,
    @Param('topicId', ParseIntPipe) topicId: number,
  ) {
    const { filePath, fileName, mimeType } =
      await this.topicContentService.getLectureFile(tenantId, topicId);

    return new StreamableFile(createReadStream(filePath), {
      type: mimeType,
      disposition: `inline; filename="${fileName}"`,
    });
  }

  @Get(':topicId/slides-file')
  async getSlidesFile(
    @GetUser('tenantId') tenantId: number,
    @Param('topicId', ParseIntPipe) topicId: number,
  ) {
    const { filePath, fileName, mimeType } =
      await this.topicContentService.getSlidesFile(tenantId, topicId);

    const safeName = fileName.replace(/[\\"\r\n]/g, '_');
    const encoded = encodeURIComponent(fileName);

    return new StreamableFile(createReadStream(filePath), {
      type: mimeType || 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      disposition: `attachment; filename="${safeName}"; filename*=UTF-8''${encoded}`,
    });
  }

  @Get(':topicId/lab-file')
  async getLabFile(
    @GetUser('tenantId') tenantId: number,
    @Param('topicId', ParseIntPipe) topicId: number,
  ) {
    const { filePath, fileName, mimeType } =
      await this.topicContentService.getLabFile(tenantId, topicId);

    const safeName = fileName.replace(/[\\"\r\n]/g, '_');
    const encoded = encodeURIComponent(fileName);

    return new StreamableFile(createReadStream(filePath), {
      type: mimeType,
      disposition: `inline; filename="${safeName}"; filename*=UTF-8''${encoded}`,
    });
  }

  @Get(':topicId/tutorial-file')
  async getTutorialFile(
    @GetUser('tenantId') tenantId: number,
    @Param('topicId', ParseIntPipe) topicId: number,
  ) {
    const { filePath, fileName, mimeType } =
      await this.topicContentService.getTutorialFile(tenantId, topicId);

    const safeName = fileName.replace(/[\\"\r\n]/g, '_');
    const encoded = encodeURIComponent(fileName);

    return new StreamableFile(createReadStream(filePath), {
      type: mimeType,
      disposition: `inline; filename="${safeName}"; filename*=UTF-8''${encoded}`,
    });
  }

  @Delete(':topicId/lecture')
  deleteUploadedLecture(
    @GetUser('tenantId') tenantId: number,
    @Param('topicId', ParseIntPipe) topicId: number,
  ) {
    return this.topicContentService.deleteUploadedLecture(tenantId, topicId);
  }

  @Delete(':topicId/:type')
  deleteUploadedMaterial(
    @GetUser('tenantId') tenantId: number,
    @Param('topicId', ParseIntPipe) topicId: number,
    @Param('type') type: UploadMaterialParam,
  ) {
    return this.topicContentService.deleteUploadedMaterial(
      tenantId,
      topicId,
      toMaterialType(type),
    );
  }
}
