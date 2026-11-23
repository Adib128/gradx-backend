import { ConfigService } from '@nestjs/config';
import { ContentType } from 'generated/prisma/enums';
import OpenAI from 'openai';
import { ContentGenerationJob } from './interfaces/content-generation-job.interface';
import { BadRequestException, Injectable } from '@nestjs/common';
import { ErrorMessageKey } from 'src/common/constants/error-message';
import { OPENROUTER_MAX_OUTPUT_TOKENS } from 'src/common/constants/openrouter';
import { createChatCompletion } from 'src/common/helpers/openrouter-chat.helper';
import { parseJsonObject } from 'src/slide-studio/utils/ndjson-stream.util';
import { LECTURE_PROMPT, QUIZ_PROMPT, LAB_PROMPT } from './prompts';
import { LECTURE_SYSTEM_PROMPT } from './prompts/lecture.prompt';
import {
  SLIDES_SYSTEM_PROMPT,
  SLIDES_PROMPT,
  SLIDES_CLOSING_PROMPT,
  SLIDES_MODULE_PROMPT,
  SLIDES_OPENING_PROMPT,
} from './prompts/slides.prompt';
import {
  LAB_CLOSING_PROMPT,
  LAB_OVERVIEW_PROMPT,
  LAB_PLAN_PROMPT,
  LAB_SECTION_PROMPT,
  LAB_SYSTEM_PROMPT,
} from './prompts/lab.prompt';
import {
  COLLEGE_LAB_CLOSING_PROMPT,
  COLLEGE_LAB_EXERCISES_PROMPT,
  COLLEGE_LAB_OVERVIEW_PROMPT,
  COLLEGE_LAB_SETUP_PROMPT,
  COLLEGE_LAB_SYSTEM,
  COLLEGE_LAB_TASKS_PROMPT,
  COLLEGE_LAB_THEORY_PROMPT,
} from './prompts/college-lab.prompt';
import {
  COLLEGE_TUTORIAL_CONCEPTS_PROMPT,
  COLLEGE_TUTORIAL_OVERVIEW_PROMPT,
  COLLEGE_TUTORIAL_PRACTICE_PROMPT,
  COLLEGE_TUTORIAL_SYSTEM,
  COLLEGE_TUTORIAL_WORKED_PROMPT,
} from './prompts/college-tutorial.prompt';
import type {
  CollegeDocumentJob,
  CollegeDocumentProgress,
} from './interfaces/college-document-job.interface';
import { QUIZ_SYSTEM_PROMPT } from './prompts/quiz.prompt';
import {
  LECTURE_CLOSING_PROMPT,
  LECTURE_MODULE_PROMPT,
  LECTURE_OVERVIEW_PROMPT,
  LECTURE_PLAN_PROMPT,
  LECTURE_STREAM_SYSTEM,
} from './prompts/lecture-stream.prompt';
import {
  compactLectureForSlides,
  normalizeAndPaginateSlideDeck,
  fitSlideDeckToTarget,
  resolveSlideBudget,
  type SlideDeckSlide,
} from './utils/slide-deck.util';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const MAX_REFERENCE_VISION_IMAGES = 4;
const MAX_REFERENCE_VISION_BYTES = 900_000;

type ReferenceVisionImage = {
  mimeType: string;
  base64: string;
  caption: string;
};

type CourseReferenceLike = {
  title?: string | null;
  figures?: Array<{
    caption?: string | null;
    filePath?: string | null;
    mimeType?: string | null;
  }> | null;
};

export type LectureStreamProgress = {
  stage: 'plan' | 'overview' | 'module' | 'assessment' | 'done';
  percent: number;
  moduleIndex?: number;
  moduleCount?: number;
  message: string;
  partial: Record<string, unknown>;
};

type LectureDiagram = {
  title: string;
  mermaid: string;
  explanation: string;
};

/**
 * Keep the diagrams authored during lecture generation as the source of truth
 * for slides. The recursive fallback also supports older lecture payloads
 * whose visual blocks were nested under a slightly different key.
 */
function extractLectureDiagrams(source: unknown): LectureDiagram[] {
  const diagrams: LectureDiagram[] = [];
  const seen = new Set<string>();

  const visit = (value: unknown, depth = 0) => {
    if (!value || depth > 12) return;
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item, depth + 1));
      return;
    }
    if (typeof value !== 'object') return;

    const record = value as Record<string, unknown>;
    const code =
      record.mermaidDiagramCode ??
      record.mermaid ??
      record.diagramCode ??
      (typeof record.diagram === 'string' ? record.diagram : null);
    if (typeof code === 'string' && code.trim()) {
      const mermaid = code.trim();
      const signature = mermaid.replace(/\s+/g, ' ');
      if (!seen.has(signature)) {
        seen.add(signature);
        diagrams.push({
          title: String(
            record.diagramTitle ??
              record.title ??
              record.name ??
              `Lecture diagram ${diagrams.length + 1}`,
          ).trim(),
          mermaid,
          explanation: String(
            record.diagramPedagogicalExplanation ?? record.explanation ?? '',
          ).trim(),
        });
      }
    }

    Object.values(record).forEach((item) => {
      if (item && typeof item === 'object') visit(item, depth + 1);
    });
  };

  visit(source);
  return diagrams;
}

function addLectureDiagramsToDeck(
  slides: SlideDeckSlide[],
  sourceLecture: unknown,
  targetSlides: number,
): void {
  const available = extractLectureDiagrams(sourceLecture);
  if (!available.length || !slides.length) return;

  // A 16-slide lecture normally benefits from two diagrams; longer decks can
  // use three. Do not turn a short deck into a gallery.
  const desired = Math.min(
    available.length,
    Math.max(1, Math.min(3, Math.ceil(targetSlides / 8))),
  );
  const chosen = Array.from({ length: desired }, (_, index) => {
    const sourceIndex =
      desired === 1
        ? 0
        : Math.round((index * (available.length - 1)) / (desired - 1));
    return available[sourceIndex];
  });

  const eligible = slides
    .map((slide, index) => ({ slide, index }))
    .filter(({ slide }) => {
      const type = String(slide.type || '').toUpperCase();
      return ![
        'TITLE',
        'SECTION',
        'SECTION_DIVIDER',
        'AGENDA',
        'LEARNING_OUTCOMES',
        'REFERENCES',
      ].includes(type);
    });
  if (!eligible.length) return;

  chosen.forEach((diagram, index) => {
    const position =
      chosen.length === 1
        ? Math.floor(eligible.length / 2)
        : Math.round((index * (eligible.length - 1)) / (chosen.length - 1));
    const target = eligible[position]?.slide;
    if (!target) return;

    target.type = 'DIAGRAM';
    target.layout = 'BULLETS';
    target.diagram = {
      title: diagram.title || `Lecture diagram ${index + 1}`,
      mermaid: diagram.mermaid,
    };
    if (diagram.explanation) {
      target.speakerNotes = [
        String(target.speakerNotes || '').trim(),
        diagram.explanation,
      ]
        .filter(Boolean)
        .join('\n\n');
    }
  });
}

export type SlidesStreamProgress = {
  stage: 'prepare' | 'generate' | 'paginate' | 'done';
  percent: number;
  message: string;
  partial: Record<string, unknown>;
};

export type LabStreamProgress = {
  stage: 'plan' | 'overview' | 'section' | 'closing' | 'done';
  percent: number;
  sectionIndex?: number;
  sectionCount?: number;
  message: string;
  partial: Record<string, unknown>;
};

@Injectable()
export class TopicContentAiService {
  private readonly client: OpenAI;
  private readonly model: string;
  constructor(private readonly config: ConfigService) {
    this.client = new OpenAI({
      apiKey: this.config.get<string>('OPENROUTER_API_KEY'),
      baseURL: this.config.get<string>('OPENROUTER_BASE_URL'),
    });
    this.model = this.config.get<string>('OPENROUTER_MODEL')!;
  }

  async generate(type: ContentType, data: ContentGenerationJob): Promise<any> {
    if (type === 'LECTURE') {
      // Prefer generateLectureStreaming from the processor so progress can stream.
      return this.generateLectureStreaming(data);
    }

    if (type === 'SLIDES') {
      return this.generateSlides(data);
    }

    if (type === 'LAB') {
      return this.generateLabStreaming(data);
    }

    const promptMap: Partial<Record<ContentType, string>> = {
      QUIZ: QUIZ_PROMPT(data),
      LAB: LAB_PROMPT(data),
      LECTURE: LECTURE_PROMPT(data),
    };

    const systemMap: Partial<Record<ContentType, string>> = {
      LECTURE: LECTURE_SYSTEM_PROMPT,
      QUIZ: QUIZ_SYSTEM_PROMPT,
      LAB: LAB_SYSTEM_PROMPT,
    };

    const prompt = promptMap[type];
    if (!prompt)
      throw new BadRequestException(`Content type ${type} not supported yet`);

    return this.chatJson(
      systemMap[type] ??
        'You are an experienced university lecturer. Return valid JSON only.',
      prompt,
    );
  }

  async generateSlides(
    data: ContentGenerationJob,
    onProgress?: (progress: SlidesStreamProgress) => Promise<void> | void,
  ): Promise<Record<string, unknown>> {
    const emit = async (progress: SlidesStreamProgress) => {
      if (onProgress) await onProgress(progress);
    };

    const deckMeta = {
      courseTitle: data.courseTitle,
      topicTitle: data.topicTitle,
      topicNumber: data.topicNumber,
      designTheme: 'UNIVERSITY_ACADEMIC',
      audience: data.audience,
      difficulty: data.difficulty,
    };

    const buildPartial = (
      slides: SlideDeckSlide[],
      streamStatus: string,
      extra: Record<string, unknown> = {},
    ) => ({
      source: 'gradx',
      provider: 'openrouter',
      streamStatus,
      deckMeta,
      totalSlides: slides.length,
      slides: slides.map((slide, index) => ({
        ...slide,
        slideNumber: index + 1,
      })),
      ...extra,
    });

    await emit({
      stage: 'prepare',
      percent: 5,
      message: 'Preparing lecture content for slide design…',
      partial: buildPartial([], 'prepare'),
    });

    const compactLecture = compactLectureForSlides(data.sourceLectureContent);
    const slidesJob: ContentGenerationJob = {
      ...data,
      sourceLectureContent: compactLecture,
    };
    const modules = Array.isArray((compactLecture as any)?.modules)
      ? ((compactLecture as any).modules as Record<string, unknown>[])
      : [];
    const moduleCount = Math.max(1, modules.length);
    const budget = resolveSlideBudget(data.slidesLength, modules.length);

    const accumulated: SlideDeckSlide[] = [];
    const appendSlides = (raw: unknown) => {
      const list = Array.isArray((raw as any)?.slides)
        ? ((raw as any).slides as SlideDeckSlide[])
        : Array.isArray(raw)
          ? (raw as SlideDeckSlide[])
          : [];
      for (const slide of list) {
        if (
          slide &&
          typeof slide === 'object' &&
          String(slide.title || '').trim()
        ) {
          accumulated.push(slide);
        }
      }
    };

    await emit({
      stage: 'generate',
      percent: 12,
      message: `Designing title, outcomes, and agenda (target ${budget.target} slides)…`,
      partial: buildPartial(accumulated, 'generate-opening'),
    });

    const openingRaw = await this.chatJson(
      SLIDES_SYSTEM_PROMPT,
      SLIDES_OPENING_PROMPT(slidesJob, budget.opening),
    );
    appendSlides(openingRaw);
    await emit({
      stage: 'generate',
      percent: 22,
      message: `Opening ready · ${accumulated.length} slides`,
      partial: buildPartial(accumulated, 'opening-done'),
    });

    if (modules.length === 0) {
      // Fallback: one-shot full deck when lecture has no modules
      await emit({
        stage: 'generate',
        percent: 40,
        message: 'Generating full teaching deck…',
        partial: buildPartial(accumulated, 'generate-full'),
      });
      const rawDeck = await this.chatJson(
        SLIDES_SYSTEM_PROMPT,
        SLIDES_PROMPT(slidesJob),
      );
      accumulated.length = 0;
      appendSlides(rawDeck);
    } else {
      for (let i = 0; i < modules.length; i++) {
        const module = modules[i];
        const moduleIndex = i + 1;
        const basePercent = 22 + Math.round((i / moduleCount) * 55);
        await emit({
          stage: 'generate',
          percent: Math.min(basePercent, 78),
          message: `Designing slides for module ${moduleIndex}/${moduleCount}…`,
          partial: buildPartial(accumulated, `module-${moduleIndex}`),
        });

        const moduleRaw = await this.chatJson(
          SLIDES_SYSTEM_PROMPT,
          SLIDES_MODULE_PROMPT(
            slidesJob,
            module,
            moduleIndex,
            moduleCount,
            budget.perModule + (i < budget.remainder ? 1 : 0),
          ),
        );
        appendSlides(moduleRaw);
        await emit({
          stage: 'generate',
          percent: Math.min(basePercent + Math.round(55 / moduleCount), 82),
          message: `Module ${moduleIndex} ready · ${accumulated.length} slides`,
          partial: buildPartial(accumulated, `module-${moduleIndex}-done`),
        });
      }

      await emit({
        stage: 'generate',
        percent: 86,
        message: 'Writing summary and next steps…',
        partial: buildPartial(accumulated, 'generate-closing'),
      });
      const closingRaw = await this.chatJson(
        SLIDES_SYSTEM_PROMPT,
        SLIDES_CLOSING_PROMPT(slidesJob, budget.closing),
      );
      appendSlides(closingRaw);
      await emit({
        stage: 'generate',
        percent: 90,
        message: `Closing ready · ${accumulated.length} slides`,
        partial: buildPartial(accumulated, 'closing-done'),
      });
    }

    await emit({
      stage: 'paginate',
      percent: 94,
      message: 'Applying professional slide pagination…',
      partial: buildPartial(accumulated, 'paginate'),
    });

    const deck = fitSlideDeckToTarget(
      normalizeAndPaginateSlideDeck(
        { deckMeta, slides: accumulated },
        {
          courseTitle: data.courseTitle,
          topicTitle: data.topicTitle,
          topicNumber: data.topicNumber,
        },
      ),
      data.slidesLength ?? budget.target,
    );

    // Guarantee at least one usable instructional diagram even when the model
    // ignores the visual requirement. Keep the syntax deliberately simple so
    // Mermaid can render it consistently in browser, PDF and PowerPoint.
    const deckSlides = Array.isArray(deck.slides) ? deck.slides : [];
    addLectureDiagramsToDeck(
      deckSlides,
      data.sourceLectureContent,
      budget.target,
    );
    const hasDiagram = deckSlides.some(
      (slide) => String(slide?.diagram?.mermaid || '').trim().length > 0,
    );
    if (!hasDiagram) {
      const diagramTarget =
        deckSlides.find(
          (slide) =>
            String(slide.type || '').toUpperCase() === 'CONTENT' &&
            String(slide.layout || '').toUpperCase() !== 'SECTION_DIVIDER',
        ) ||
        deckSlides.find(
          (slide) =>
            !['TITLE', 'SECTION', 'SECTION_DIVIDER'].includes(
              String(slide.type || '').toUpperCase(),
            ),
        );

      if (diagramTarget) {
        const labels = (
          modules.length
            ? modules
                .map((module) => String(module?.title || '').trim())
                .filter(Boolean)
                .slice(0, 5)
            : ['Foundation', 'Method', 'Application']
        ).map((label) =>
          label
            .replace(/["[\]{}<>]/g, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 42),
        );
        const nodes = labels.map(
          (label, index) => `N${index + 1}["${label || `Step ${index + 1}`}"]`,
        );
        const edges = labels
          .slice(0, -1)
          .map((_, index) => `N${index + 1} --> N${index + 2}`);
        diagramTarget.diagram = {
          title: 'Concept progression',
          mermaid: ['flowchart LR', ...nodes, ...edges].join('\n'),
        };
      }
    }

    await emit({
      stage: 'done',
      percent: 100,
      message: `Slide deck ready (${deck.totalSlides} slides)`,
      partial: deck,
    });

    return deck;
  }

  async generateLectureStreaming(
    data: ContentGenerationJob,
    onProgress?: (progress: LectureStreamProgress) => Promise<void> | void,
  ): Promise<Record<string, unknown>> {
    const emit = async (progress: LectureStreamProgress) => {
      if (onProgress) await onProgress(progress);
    };

    await emit({
      stage: 'plan',
      percent: 5,
      message: 'Planning lecture structure…',
      partial: {
        metadata: {
          targetTopic: data.topicTitle,
          noteType: data.courseNoteType,
          audienceTier: data.audience,
          depthProfile: data.contentDepth,
          difficultyLevel: data.difficulty,
          qualityComplianceMode: data.aiQualityMode,
        },
        lectureOverview: null,
        modules: [],
        comprehensiveAssessment: [],
        providedReferences: [],
        streamStatus: 'planning',
      },
    });

    const visionImages = await this.loadReferenceVisionImages(data.references);

    const planRaw = await this.chatJson(
      LECTURE_STREAM_SYSTEM,
      LECTURE_PLAN_PROMPT(data),
      visionImages,
    );
    const planModules = this.normalizePlanModules(planRaw);
    const moduleCount = planModules.length;

    let partial: Record<string, unknown> = {
      metadata: {
        targetTopic: data.topicTitle,
        noteType: data.courseNoteType,
        audienceTier: data.audience,
        depthProfile: data.contentDepth,
        difficultyLevel: data.difficulty,
        qualityComplianceMode: data.aiQualityMode,
      },
      lectureOverview: null,
      modules: [],
      comprehensiveAssessment: [],
      providedReferences: [],
      streamStatus: 'overview',
      plannedModules: planModules,
    };

    await emit({
      stage: 'overview',
      percent: 15,
      moduleCount,
      message: 'Writing lecture overview…',
      partial,
    });

    const overviewRaw = await this.chatJson(
      LECTURE_STREAM_SYSTEM,
      LECTURE_OVERVIEW_PROMPT(data, { modules: planModules }),
      visionImages,
    );

    partial = {
      ...partial,
      metadata: overviewRaw?.metadata ?? partial.metadata,
      lectureOverview: overviewRaw?.lectureOverview ?? null,
      streamStatus: 'modules',
    };

    await emit({
      stage: 'overview',
      percent: 25,
      moduleCount,
      message: 'Overview ready. Generating modules…',
      partial,
    });

    const modules: any[] = [];
    for (let i = 0; i < planModules.length; i++) {
      const planModule = planModules[i];
      const percent = 25 + Math.round(((i + 1) / (moduleCount + 1)) * 60);

      await emit({
        stage: 'module',
        percent: Math.min(percent - 5, 85),
        moduleIndex: planModule.moduleIndex,
        moduleCount,
        message: `Generating module ${planModule.moduleIndex} of ${moduleCount}: ${planModule.title}`,
        partial: {
          ...partial,
          modules: [...modules],
          streamStatus: `module_${planModule.moduleIndex}`,
        },
      });

      const moduleRaw = await this.chatJson(
        LECTURE_STREAM_SYSTEM,
        LECTURE_MODULE_PROMPT(
          data,
          planModule,
          modules.map((m) => String(m?.title ?? '')),
        ),
        visionImages,
      );

      const moduleObj = {
        ...moduleRaw,
        moduleIndex: planModule.moduleIndex,
        title: moduleRaw?.title || planModule.title,
      };
      modules.push(moduleObj);

      partial = {
        ...partial,
        modules: [...modules],
        streamStatus: `module_${planModule.moduleIndex}_done`,
      };

      await emit({
        stage: 'module',
        percent: Math.min(percent, 88),
        moduleIndex: planModule.moduleIndex,
        moduleCount,
        message: `Module ${planModule.moduleIndex} of ${moduleCount} ready`,
        partial,
      });
    }

    await emit({
      stage: 'assessment',
      percent: 92,
      moduleCount,
      message: 'Writing assessment and references…',
      partial: { ...partial, streamStatus: 'assessment' },
    });

    const closingRaw = await this.chatJson(
      LECTURE_STREAM_SYSTEM,
      LECTURE_CLOSING_PROMPT(
        data,
        modules.map((m) => ({
          moduleIndex: Number(m.moduleIndex),
          title: String(m.title ?? ''),
        })),
      ),
      visionImages,
    );

    const finalContent: Record<string, unknown> = {
      ...partial,
      comprehensiveAssessment: closingRaw?.comprehensiveAssessment ?? [],
      providedReferences: closingRaw?.providedReferences ?? [],
      streamStatus: 'done',
    };
    delete finalContent.plannedModules;
    delete finalContent.academicReviewVerification;

    await emit({
      stage: 'done',
      percent: 100,
      moduleCount,
      message: 'Lecture generation complete',
      partial: finalContent,
    });

    return finalContent;
  }

  async generateLabStreaming(
    data: ContentGenerationJob,
    onProgress?: (progress: LabStreamProgress) => Promise<void> | void,
  ): Promise<Record<string, unknown>> {
    const emit = async (progress: LabStreamProgress) => {
      if (onProgress) await onProgress(progress);
    };
    const base = {
      source: 'gradx',
      provider: 'openrouter',
      title: `Lab Manual: ${data.topicTitle}`,
      objective: '',
      estimatedDuration: '',
      prerequisites: [],
      tools: [],
      setupNotes: [],
      sections: [],
      stretchChallenge: '',
      deliverables: [],
      gradingCriteria: [],
      totalPoints: 100,
    };

    await emit({
      stage: 'plan',
      percent: 5,
      message: 'Planning lab activities…',
      partial: { ...base, streamStatus: 'planning' },
    });

    const visionImages = await this.loadReferenceVisionImages(data.references);

    const planRaw = await this.chatJson(
      LAB_SYSTEM_PROMPT,
      LAB_PLAN_PROMPT(data),
      visionImages,
    );
    const rawSections = Array.isArray(planRaw?.sections)
      ? planRaw.sections
      : [];
    const plannedSections = rawSections
      .slice(0, 5)
      .map((section: any, index: number) => ({
        sectionNumber: index + 1,
        title: String(section?.title || `Lab activity ${index + 1}`).trim(),
        cloCode: String(section?.cloCode || '').trim(),
      }))
      .filter((section: { title: string }) => Boolean(section.title));
    if (!plannedSections.length) {
      plannedSections.push(
        { sectionNumber: 1, title: 'Guided implementation', cloCode: '' },
        { sectionNumber: 2, title: 'Verification and analysis', cloCode: '' },
        { sectionNumber: 3, title: 'Applied challenge', cloCode: '' },
      );
    }

    let partial: Record<string, unknown> = {
      ...base,
      title: String(planRaw?.title || base.title),
      streamStatus: 'overview',
    };
    await emit({
      stage: 'overview',
      percent: 15,
      sectionCount: plannedSections.length,
      message: 'Writing objectives and setup…',
      partial,
    });

    const overview = await this.chatJson(
      LAB_SYSTEM_PROMPT,
      LAB_OVERVIEW_PROMPT(data, {
        title: partial.title,
        sections: plannedSections,
      }),
      visionImages,
    );
    partial = {
      ...partial,
      ...overview,
      sections: [],
      streamStatus: 'sections',
    };
    await emit({
      stage: 'overview',
      percent: 25,
      sectionCount: plannedSections.length,
      message: 'Setup ready. Building lab activities…',
      partial,
    });

    const sections: Record<string, unknown>[] = [];
    for (let index = 0; index < plannedSections.length; index += 1) {
      const plan = plannedSections[index];
      const startPercent =
        25 + Math.round((index / plannedSections.length) * 60);
      await emit({
        stage: 'section',
        percent: startPercent,
        sectionIndex: index + 1,
        sectionCount: plannedSections.length,
        message: `Generating activity ${index + 1} of ${plannedSections.length}: ${plan.title}`,
        partial: {
          ...partial,
          sections: [...sections],
          streamStatus: `section_${index + 1}`,
        },
      });

      const generated = await this.chatJson(
        LAB_SYSTEM_PROMPT,
        LAB_SECTION_PROMPT(data, plan),
        visionImages,
      );
      sections.push({
        ...generated,
        sectionNumber: index + 1,
        title: generated?.title || plan.title,
        cloCode: generated?.cloCode || plan.cloCode,
      });
      partial = {
        ...partial,
        sections: [...sections],
        streamStatus: `section_${index + 1}_done`,
      };
      await emit({
        stage: 'section',
        percent: 25 + Math.round(((index + 1) / plannedSections.length) * 60),
        sectionIndex: index + 1,
        sectionCount: plannedSections.length,
        message: `Activity ${index + 1} of ${plannedSections.length} ready`,
        partial,
      });
    }

    await emit({
      stage: 'closing',
      percent: 90,
      sectionCount: plannedSections.length,
      message: 'Creating deliverables and grading rubric…',
      partial: { ...partial, streamStatus: 'closing' },
    });
    const closing = await this.chatJson(
      LAB_SYSTEM_PROMPT,
      LAB_CLOSING_PROMPT(data, plannedSections),
      visionImages,
    );
    const finalContent = {
      ...partial,
      ...closing,
      sections,
      streamStatus: 'done',
    };
    await emit({
      stage: 'done',
      percent: 100,
      sectionCount: plannedSections.length,
      message: 'Lab manual generation complete',
      partial: finalContent,
    });
    return finalContent;
  }

  /**
   * Build the exact system/user prompts that generation would send for this
   * job, without calling the model. Later stages that depend on prior model
   * output use placeholder plan items so reviewers still see the template.
   */
  previewPrompts(data: ContentGenerationJob) {
    const type = String(data.type || 'LECTURE').toUpperCase() as ContentType;
    const model = this.model;

    if (type === 'LECTURE') {
      const placeholderModules = [
        {
          moduleIndex: 1,
          title: '<module title from plan stage>',
        },
        {
          moduleIndex: 2,
          title: '<module title from plan stage>',
        },
        {
          moduleIndex: 3,
          title: '<module title from plan stage>',
        },
      ];

      return {
        type,
        model,
        note: 'Lecture generation sends several sequential chats. Stage 1 (plan) is exact; later stages are filled after the model returns a module plan.',
        prompts: [
          {
            id: 'system',
            role: 'system',
            title: 'System',
            dependent: false,
            content: LECTURE_STREAM_SYSTEM,
          },
          {
            id: 'plan',
            role: 'user',
            title: '1 · Plan modules',
            dependent: false,
            content: LECTURE_PLAN_PROMPT(data),
          },
          {
            id: 'overview',
            role: 'user',
            title: '2 · Overview (after plan)',
            dependent: true,
            content: LECTURE_OVERVIEW_PROMPT(data, {
              modules: placeholderModules,
            }),
          },
          {
            id: 'module',
            role: 'user',
            title: '3 · Each module (repeated per planned module)',
            dependent: true,
            content: LECTURE_MODULE_PROMPT(
              data,
              placeholderModules[0],
              [],
            ),
          },
          {
            id: 'closing',
            role: 'user',
            title: '4 · Assessment & references',
            dependent: true,
            content: LECTURE_CLOSING_PROMPT(data, placeholderModules),
          },
        ],
      };
    }

    if (type === 'SLIDES') {
      const compactLecture = compactLectureForSlides(
        data.sourceLectureContent,
      );
      const slidesJob = {
        ...data,
        sourceLectureContent: compactLecture,
      };
      const modules = Array.isArray((compactLecture as any)?.modules)
        ? ((compactLecture as any).modules as Record<string, unknown>[])
        : [];
      const budget = resolveSlideBudget(data.slidesLength, modules.length);
      const firstModule = modules[0] ?? {
        title: '<module from lecture>',
        moduleIndex: 1,
      };

      const prompts = [
        {
          id: 'system',
          role: 'system',
          title: 'System',
          dependent: false,
          content: SLIDES_SYSTEM_PROMPT,
        },
        {
          id: 'opening',
          role: 'user',
          title: '1 · Opening slides',
          dependent: false,
          content: SLIDES_OPENING_PROMPT(slidesJob, budget.opening),
        },
      ];

      if (modules.length === 0) {
        prompts.push({
          id: 'full',
          role: 'user',
          title: '2 · Full deck (no lecture modules)',
          dependent: false,
          content: SLIDES_PROMPT(slidesJob),
        });
      } else {
        prompts.push({
          id: 'module',
          role: 'user',
          title: '2 · Each lecture module (repeated)',
          dependent: false,
          content: SLIDES_MODULE_PROMPT(
            slidesJob,
            firstModule,
            1,
            Math.max(1, modules.length),
            budget.perModule + (budget.remainder > 0 ? 1 : 0),
          ),
        });
        prompts.push({
          id: 'closing',
          role: 'user',
          title: '3 · Closing slides',
          dependent: false,
          content: SLIDES_CLOSING_PROMPT(slidesJob, budget.closing),
        });
      }

      return {
        type,
        model,
        note: 'Slides prompts are built from the current accepted lecture content.',
        prompts,
      };
    }

    if (type === 'LAB') {
      const placeholderSections = [
        {
          sectionNumber: 1,
          title: '<activity title from plan stage>',
          cloCode: '',
        },
        {
          sectionNumber: 2,
          title: '<activity title from plan stage>',
          cloCode: '',
        },
      ];

      return {
        type,
        model,
        note: 'Lab generation sends sequential chats. Stage 1 (plan) is exact; later stages include the model plan.',
        prompts: [
          {
            id: 'system',
            role: 'system',
            title: 'System',
            dependent: false,
            content: LAB_SYSTEM_PROMPT,
          },
          {
            id: 'plan',
            role: 'user',
            title: '1 · Plan lab activities',
            dependent: false,
            content: LAB_PLAN_PROMPT(data),
          },
          {
            id: 'overview',
            role: 'user',
            title: '2 · Overview & setup (after plan)',
            dependent: true,
            content: LAB_OVERVIEW_PROMPT(data, {
              title: `Lab Manual: ${data.topicTitle}`,
              sections: placeholderSections,
            }),
          },
          {
            id: 'section',
            role: 'user',
            title: '3 · Each activity (repeated)',
            dependent: true,
            content: LAB_SECTION_PROMPT(data, placeholderSections[0]),
          },
          {
            id: 'closing',
            role: 'user',
            title: '4 · Closing / deliverables',
            dependent: true,
            content: LAB_CLOSING_PROMPT(data, placeholderSections),
          },
        ],
      };
    }

    throw new BadRequestException(
      `Prompt preview is not available for type ${type}`,
    );
  }

  private normalizePlanModules(planRaw: any): Array<{
    moduleIndex: number;
    title: string;
  }> {
    const rawModules = Array.isArray(planRaw?.modules) ? planRaw.modules : [];
    let modules = rawModules
      .map((m: any, index: number) => ({
        moduleIndex: Number(m?.moduleIndex) || index + 1,
        title: String(m?.title ?? `Module ${index + 1}`).trim(),
      }))
      .filter((m: { title: string }) => m.title.length > 0);

    if (modules.length === 0) {
      modules = [
        { moduleIndex: 1, title: 'Core Concepts and Definitions' },
        { moduleIndex: 2, title: 'Methods and Worked Applications' },
        { moduleIndex: 3, title: 'Analysis, Edge Cases, and Practice' },
      ];
    }

    const count = Math.min(
      5,
      Math.max(2, Number(planRaw?.moduleCount) || modules.length),
    );
    return modules.slice(0, count).map((m, index) => ({
      moduleIndex: index + 1,
      title: m.title,
    }));
  }

  private async loadReferenceVisionImages(
    references: CourseReferenceLike[] | null | undefined,
  ): Promise<ReferenceVisionImage[]> {
    if (!Array.isArray(references) || references.length === 0) return [];

    const images: ReferenceVisionImage[] = [];
    for (const reference of references) {
      const figures = Array.isArray(reference.figures)
        ? reference.figures
        : [];
      for (const figure of figures) {
        if (images.length >= MAX_REFERENCE_VISION_IMAGES) break;
        const relativePath = String(figure.filePath || '').trim();
        if (!relativePath) continue;
        try {
          const absolutePath = resolve(process.cwd(), relativePath);
          const buffer = await readFile(absolutePath);
          if (!buffer.length || buffer.length > MAX_REFERENCE_VISION_BYTES) {
            continue;
          }
          images.push({
            mimeType: String(figure.mimeType || 'image/jpeg'),
            base64: buffer.toString('base64'),
            caption:
              String(figure.caption || '').trim() ||
              String(reference.title || 'Reference figure'),
          });
        } catch {
          // Missing figure files are non-fatal for generation.
        }
      }
      if (images.length >= MAX_REFERENCE_VISION_IMAGES) break;
    }
    return images;
  }

  private async chatJson(
    system: string,
    prompt: string,
    images: ReferenceVisionImage[] = [],
    options: {
      model?: string | null;
      fallbackModels?: string[];
      maxTokens?: number | null;
      purpose?: string;
    } = {},
  ): Promise<any> {
    const figureNotes =
      images.length > 0
        ? `\n\nAttached figure images (${images.length}):\n${images
            .map((image, index) => `${index + 1}. ${image.caption}`)
            .join('\n')}`
        : '';

    const userContent =
      images.length > 0
        ? ([
            { type: 'text', text: `${prompt}${figureNotes}` },
            ...images.map((image) => ({
              type: 'image_url' as const,
              image_url: {
                url: `data:${image.mimeType};base64,${image.base64}`,
              },
            })),
          ] as OpenAI.Chat.Completions.ChatCompletionContentPart[])
        : `${prompt}${figureNotes}`;

    const primary = options.model || this.model;
    const fallbacks = (options.fallbackModels ?? []).filter(
      (candidate) => candidate && candidate !== primary,
    );
    const maxTokens =
      options.maxTokens && Number.isFinite(options.maxTokens)
        ? Math.max(2048, Math.round(options.maxTokens))
        : OPENROUTER_MAX_OUTPUT_TOKENS;

    const runOnce = async (messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[]) => {
      const response = await createChatCompletion(
        this.client,
        {
          model: primary,
          // OpenRouter routes through this list when the primary model is retired/unavailable.
          ...(fallbacks.length ? { models: [primary, ...fallbacks] } : {}),
          temperature: 0.2,
          max_tokens: maxTokens,
          response_format: { type: 'json_object' },
          messages,
        },
        { purpose: options.purpose || 'topic_content' },
      );
      return response.choices[0]?.message?.content ?? '';
    };

    const first = await runOnce([
      { role: 'system', content: system },
      { role: 'user', content: userContent },
    ]);
    try {
      return this.parseResponse(first);
    } catch {
      // One repair pass: models sometimes truncate or break escapes mid-string.
      const repaired = await runOnce([
        { role: 'system', content: system },
        { role: 'user', content: userContent },
        { role: 'assistant', content: first },
        {
          role: 'user',
          content:
            'Your previous reply was not valid JSON (truncated or broken escapes). Return the SAME content as one complete, valid JSON object only. No markdown fences, no commentary.',
        },
      ]);
      return this.parseResponse(repaired);
    }
  }

  private llmOpts(job: CollegeDocumentJob) {
    // Lab/tutorial stages embed long markdown in JSON strings; under-token
    // ceilings are the usual cause of GENERATION_AI_INVALID_JSON truncation.
    const requested = job.maxTokens;
    const maxTokens =
      requested && Number.isFinite(requested)
        ? Math.max(8192, Math.round(requested))
        : 8192;
    return {
      model: job.model,
      fallbackModels: job.fallbackModels ?? [],
      maxTokens,
      purpose: job.kind === 'TUTORIAL' ? 'topic_tutorial' : 'topic_lab',
    };
  }

  async generateCollegeLabStreaming(
    job: CollegeDocumentJob,
    onProgress?: (progress: CollegeDocumentProgress) => Promise<void> | void,
  ): Promise<Record<string, unknown>> {
    const emit = async (progress: CollegeDocumentProgress) => {
      if (onProgress) await onProgress(progress);
    };
    const opts = this.llmOpts(job);
    let partial: Record<string, unknown> = {
      format: 'college_lab_v1',
      source: 'gradx',
      provider: 'openrouter',
      streamStatus: 'overview',
    };

    await emit({
      stage: 'overview',
      percent: 8,
      message: 'Writing lab information and learning outcomes…',
      partial,
    });
    const overview = await this.chatJson(
      COLLEGE_LAB_SYSTEM,
      COLLEGE_LAB_OVERVIEW_PROMPT(job),
      [],
      opts,
    );
    partial = { ...partial, ...overview, streamStatus: 'theory' };
    await emit({
      stage: 'theory',
      percent: 20,
      message: 'Writing background theory…',
      partial,
    });

    const theory = await this.chatJson(
      COLLEGE_LAB_SYSTEM,
      COLLEGE_LAB_THEORY_PROMPT(job, overview),
      [],
      opts,
    );
    partial = { ...partial, ...theory, streamStatus: 'setup' };
    await emit({
      stage: 'setup',
      percent: 35,
      message: 'Writing setup and procedure…',
      partial,
    });

    const setup = await this.chatJson(
      COLLEGE_LAB_SYSTEM,
      COLLEGE_LAB_SETUP_PROMPT(job, overview),
      [],
      opts,
    );
    partial = { ...partial, ...setup, streamStatus: 'exercises' };
    await emit({
      stage: 'exercises',
      percent: 50,
      message: 'Writing guided exercises…',
      partial,
    });

    const exercises = await this.chatJson(
      COLLEGE_LAB_SYSTEM,
      COLLEGE_LAB_EXERCISES_PROMPT(job, overview),
      [],
      opts,
    );
    partial = { ...partial, ...exercises, streamStatus: 'tasks' };
    await emit({
      stage: 'tasks',
      percent: 68,
      message: 'Writing independent tasks…',
      partial,
    });

    const tasks = await this.chatJson(
      COLLEGE_LAB_SYSTEM,
      COLLEGE_LAB_TASKS_PROMPT(job, overview),
      [],
      opts,
    );
    partial = { ...partial, ...tasks, streamStatus: 'closing' };
    await emit({
      stage: 'closing',
      percent: 82,
      message: 'Writing questions, rubric and references…',
      partial,
    });

    const closing = await this.chatJson(
      COLLEGE_LAB_SYSTEM,
      COLLEGE_LAB_CLOSING_PROMPT(job, { ...overview, ...tasks }),
      [],
      opts,
    );
    const includeSubmission = job.params.includeSubmission !== false;
    const includeRubric = job.params.includeRubric !== false;
    const closingClean = {
      ...(closing && typeof closing === 'object' ? closing : {}),
      includeSubmission,
      includeRubric,
      ...(includeSubmission
        ? {}
        : { submission: null }),
      ...(includeRubric ? {} : { rubric: [] }),
    };
    const finalContent = {
      ...partial,
      ...closingClean,
      format: 'college_lab_v1',
      streamStatus: 'done',
      generatedAt: new Date().toISOString(),
    };
    await emit({
      stage: 'done',
      percent: 100,
      message: 'Lab manual generation complete',
      partial: finalContent,
    });
    return finalContent;
  }

  async generateCollegeTutorialStreaming(
    job: CollegeDocumentJob,
    onProgress?: (progress: CollegeDocumentProgress) => Promise<void> | void,
  ): Promise<Record<string, unknown>> {
    const emit = async (progress: CollegeDocumentProgress) => {
      if (onProgress) await onProgress(progress);
    };
    const opts = this.llmOpts(job);
    let partial: Record<string, unknown> = {
      format: 'college_tutorial_v1',
      source: 'gradx',
      provider: 'openrouter',
      streamStatus: 'overview',
    };

    await emit({
      stage: 'overview',
      percent: 10,
      message: 'Writing tutorial information and outcomes…',
      partial,
    });
    const overview = await this.chatJson(
      COLLEGE_TUTORIAL_SYSTEM,
      COLLEGE_TUTORIAL_OVERVIEW_PROMPT(job),
      [],
      opts,
    );
    partial = { ...partial, ...overview, streamStatus: 'concepts' };
    await emit({
      stage: 'concepts',
      percent: 30,
      message: 'Writing key concepts recap…',
      partial,
    });

    const concepts = await this.chatJson(
      COLLEGE_TUTORIAL_SYSTEM,
      COLLEGE_TUTORIAL_CONCEPTS_PROMPT(job, overview),
      [],
      opts,
    );
    partial = { ...partial, ...concepts, streamStatus: 'worked' };
    await emit({
      stage: 'worked',
      percent: 50,
      message: 'Writing worked example…',
      partial,
    });

    const worked = await this.chatJson(
      COLLEGE_TUTORIAL_SYSTEM,
      COLLEGE_TUTORIAL_WORKED_PROMPT(job, overview),
      [],
      opts,
    );
    partial = { ...partial, ...worked, streamStatus: 'practice' };
    await emit({
      stage: 'practice',
      percent: 75,
      message: 'Writing practice problems…',
      partial,
    });

    const practice = await this.chatJson(
      COLLEGE_TUTORIAL_SYSTEM,
      COLLEGE_TUTORIAL_PRACTICE_PROMPT(job, overview),
      [],
      opts,
    );
    const finalContent = {
      ...partial,
      ...practice,
      format: 'college_tutorial_v1',
      streamStatus: 'done',
      generatedAt: new Date().toISOString(),
    };
    await emit({
      stage: 'done',
      percent: 100,
      message: 'Tutorial generation complete',
      partial: finalContent,
    });
    return finalContent;
  }

  async optimizeCollegeDocument(
    job: CollegeDocumentJob,
    current: Record<string, unknown>,
    instruction: string,
  ): Promise<Record<string, unknown>> {
    const system =
      job.kind === 'TUTORIAL' ? COLLEGE_TUTORIAL_SYSTEM : COLLEGE_LAB_SYSTEM;
    const kindLabel = job.kind === 'TUTORIAL' ? 'tutorial' : 'lab manual';
    const prompt = `You are revising an existing college ${kindLabel} JSON document.
Apply the instructor's optimization request carefully. Keep the same schema/format keys.
Do not drop required sections. Return the FULL updated JSON document only.

Instructor request:
${instruction}

Current document:
${JSON.stringify(current).slice(0, 50000)}
`;
    const updated = await this.chatJson(system, prompt, [], this.llmOpts(job));
    return {
      ...current,
      ...updated,
      format:
        current.format ||
        (job.kind === 'TUTORIAL' ? 'college_tutorial_v1' : 'college_lab_v1'),
      streamStatus: 'done',
      optimizedAt: new Date().toISOString(),
    };
  }

  /**
   * Models write LaTeX inside JSON strings with single backslashes, and
   * `\frac`, `\theta`, `\beta` happen to be the valid JSON escapes `\f`, `\t`
   * and `\b`. Parsing those as-is silently replaces the macro with a control
   * character, so only escapes we actually expect from a model (`\" \\ \/ \n
   * \r \uXXXX`) are preserved and every other backslash is doubled.
   */
  private repairJsonEscapes(input: string): string {
    return input.replace(
      /\\(u[0-9a-fA-F]{4}|[\s\S]|$)/g,
      (match, seq: string) =>
        /^(?:["\\/nr]|u[0-9a-fA-F]{4})$/.test(seq) ? match : `\\\\${seq}`,
    );
  }

  private parseResponse(text: string): any {
    const raw = String(text || '').trim();
    if (!raw) {
      throw new BadRequestException(ErrorMessageKey.GENERATION_AI_INVALID_JSON);
    }

    // Prefer the shared lenient parser (fences, truncation close, trailing commas).
    const lenient = parseJsonObject(raw);
    if (lenient) return lenient;

    const cleaned = this.repairJsonEscapes(
      raw
        .replace(/```json\s*/gi, '')
        .replace(/```\s*/g, '')
        .trim(),
    );
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    const slice =
      start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned;

    try {
      return JSON.parse(slice);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const pos = Number(/position (\d+)/i.exec(message)?.[1] ?? 0);
      console.log(
        'CONTEXT:',
        JSON.stringify(slice.substring(Math.max(0, pos - 50), pos + 50)),
      );
      throw new BadRequestException(ErrorMessageKey.GENERATION_AI_INVALID_JSON);
    }
  }
}
