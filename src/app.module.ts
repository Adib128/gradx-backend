import { Module } from '@nestjs/common';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './auth/auth.module';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { GlobalExceptionFilter } from './common/filters/http-exception.filter';
import { ZodValidationPipe } from 'nestjs-zod';
import { ResponseInterceptor } from './common/interceptors/response.interceptor';
import { StudentModule } from './student/student.module';
import { CourseModule } from './course/course.module';
import { BullModule } from '@nestjs/bullmq';
import { TopicContentModule } from './topic-content/topic-content.module';
import { SlideStudioModule } from './slide-studio/slide-studio.module';
import { AssessmentModule } from './assessment/assessment.module';
import { CloModule } from './clo/clo.module';
import { GradingModule } from './grading/grading.module';
import { CourseAnswerSheetModule } from './course-answer-sheet/course-answer-sheet.module';
import { UniversityModule } from './university/university.module';
import { AdminModule } from './admin/admin.module';
import { PackageModule } from './package/package.module';
import { AiUsageModule } from './ai-usage/ai-usage.module';
import { GenerationPlansModule } from './generation-plans/generation-plans.module';
import { TenantBrandingModule } from './tenant-branding/tenant-branding.module';
import { ReportsCacheModule } from './common/cache/reports-cache.module';
import { ReportsCacheInvalidationInterceptor } from './common/cache/reports-cache-invalidation.interceptor';

@Module({
  imports: [
    PrismaModule,
    ReportsCacheModule,
    AiUsageModule,
    AuthModule,
    ConfigModule.forRoot({ isGlobal: true }),
    StudentModule,
    CourseModule,
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        connection: {
          host: config.get<string>('REDIS_HOST'),
          port: config.get<number>('REDIS_PORT'),
          password: config.get<string>('REDIS_PASSWORD') || undefined,
        },
      }),
    }),
    TopicContentModule,
    SlideStudioModule,
    AssessmentModule,
    CloModule,
    GradingModule,
    CourseAnswerSheetModule,
    UniversityModule,
    AdminModule,
    PackageModule,
    GenerationPlansModule,
    TenantBrandingModule,
  ],
  providers: [
    {
      provide: APP_FILTER,
      useClass: GlobalExceptionFilter,
    },
    {
      provide: APP_PIPE,
      useClass: ZodValidationPipe,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: ResponseInterceptor,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: ReportsCacheInvalidationInterceptor,
    },
  ],
})
export class AppModule {}
