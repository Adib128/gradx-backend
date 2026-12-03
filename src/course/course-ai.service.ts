import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import OpenAI from 'openai';
import Redis from 'ioredis';
import { EXTRACT_COURSE_PROMPT } from './prompts/extract-course.prompt';
import { CLO_ANALYSIS_PROMPT } from './prompts/clo-analysis.prompt';
import { CLO_ANALYSIS_ALL_PROMPT } from './prompts/clo-analysis-all.prompt';
import { inflateRawSync } from 'zlib';
import { createHash } from 'crypto';
import { ErrorMessageKey } from 'src/common/constants/error-message';
import {
  OPENROUTER_MAX_OUTPUT_TOKENS,
  resolveOpenRouterModel,
} from 'src/common/constants/openrouter';
import {
  createChatCompletion,
  streamChatCompletion,
} from 'src/common/helpers/openrouter-chat.helper';
import {
  buildCloAnalysisStreamPrompt,
  type CloAnalysisLanguage,
} from './prompts/clo-analysis-stream.prompt';
import { extractPdfText } from 'src/topic-content/utils/extract-pdf-text.util';
import { extractTextFromWordXml } from './utils/word-document-text.util';
import { applyCourseSpecDocumentFallbacks } from './utils/course-spec-document.util';
import { extractPdfLayoutText } from './utils/pdf-layout-text.util';
import {
  buildCloCodeResolver,
  ensureCloCoverage,
  lexicalMatchClosToTopics,
  readAiCloTopicMappings,
  type MatchableClo,
  type MatchableTopic,
} from './utils/clo-topic-matching.util';
import { buildCourseReportNarrativePrompt } from './prompts/course-report-narrative.prompt';
import type { ReportLanguage } from './utils/course-report-document.util';
import { buildMatchCloTopicsMessage } from './prompts/match-clo-topics.prompt';
import { primitiveText } from './utils/course-spec-fields.util';

/** Keep course-spec text prompts within a safe model context budget. */
const MAX_COURSE_SPEC_TEXT_CHARS = 100_000;

/** Prefer local text extract when the PDF has at least this many characters. */
const MIN_PDF_TEXT_CHARS_FOR_TEXT_PATH = 200;

/** Greedy decoding with a fixed seed so a document gets the same answer on every run. */
const EXTRACTION_SAMPLING = { temperature: 0, top_p: 1, seed: 42 } as const;

/**
 * Cached AI answers are keyed by document content + prompt + model; bump this
 * to discard them after a change the key cannot see.
 */
const EXTRACTION_CACHE_VERSION = 1;
const EXTRACTION_CACHE_TTL_SECONDS = 60 * 60 * 24 * 365;
const EXTRACTION_PROMPT_HASH = createHash('sha256')
  .update(EXTRACT_COURSE_PROMPT)
  .digest('hex');

const CLO_TOPIC_MATCH_CACHE_VERSION = 1;
const CLO_TOPIC_MATCH_ATTEMPTS = 2;

const toMatchableClos = (value: unknown): MatchableClo[] => {
  const seen = new Set<string>();
  const clos: MatchableClo[] = [];
  for (const item of Array.isArray(value) ? value : []) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const code = primitiveText(row.code).trim();
    if (!code || seen.has(code)) continue;
    seen.add(code);
    clos.push({
      code,
      description: (primitiveText(row.description) || primitiveText(row.outcome)).trim(),
      category: primitiveText(row.category).trim(),
      programCLOCode: primitiveText(row.programCLOCode).trim(),
    });
  }
  return clos;
};

const topicTitleOf = (topic: Record<string, unknown>) =>
  (primitiveText(topic.title) || primitiveText(topic.topic)).trim();

@Injectable()
export class CourseAIService implements OnModuleDestroy {
  private readonly logger = new Logger(CourseAIService.name);
  private readonly client: OpenAI;
  private readonly model: string;
  private cache: Redis | null = null;
  private cacheErrorLogged = false;

  constructor(private readonly config: ConfigService) {
    this.client = new OpenAI({
      apiKey: this.config.get<string>('OPENROUTER_API_KEY'),
      baseURL: this.config.get<string>('OPENROUTER_BASE_URL'),
    });
    this.model = resolveOpenRouterModel(
      this.config.get<string>('OPENROUTER_MODEL'),
    );
  }

  async onModuleDestroy() {
    await this.cache?.quit().catch(() => undefined);
  }

  private getCache(): Redis {
    if (!this.cache) {
      this.cache = new Redis({
        host: this.config.get<string>('REDIS_HOST') ?? 'localhost',
        port: Number(this.config.get<number>('REDIS_PORT') ?? 6379),
        password: this.config.get<string>('REDIS_PASSWORD') || undefined,
        maxRetriesPerRequest: 1,
        commandTimeout: 2000,
      });
      this.cache.on('error', (error: Error) => {
        if (this.cacheErrorLogged) return;
        this.cacheErrorLogged = true;
        this.logger.warn(`Extraction cache unavailable: ${error.message}`);
      });
      this.cache.on('ready', () => {
        this.cacheErrorLogged = false;
      });
    }
    return this.cache;
  }

  /**
   * Returns the parsed AI answer for `content`, reusing the cached answer for
   * identical content so re-uploading a document always yields the same data.
   * Cache failures fall through to a live call; invalid answers are never cached.
   */
  private async cachedAiExtraction(
    kind: string,
    content: string,
    request: () => Promise<string>,
  ): Promise<unknown> {
    const key = `course-extract:v${EXTRACTION_CACHE_VERSION}:${createHash('sha256')
      .update(JSON.stringify([this.model, EXTRACTION_PROMPT_HASH, kind, content]))
      .digest('hex')}`;

    try {
      const cached = await this.getCache().get(key);
      if (cached) {
        this.logger.log(`Course extraction cache hit (${kind})`);
        return JSON.parse(cached) as unknown;
      }
    } catch {
      // cache unavailable → live call
    }

    const parsed: unknown = this.parseResponse(await request());
    try {
      await this.getCache().set(
        key,
        JSON.stringify(parsed),
        'EX',
        EXTRACTION_CACHE_TTL_SECONDS,
      );
    } catch {
      // cache unavailable → answer still returned
    }
    return parsed;
  }

  async extractFromBase64(
    base64: string,
    mimeType?: string,
    filename?: string,
  ): Promise<any> {
    const buffer = Buffer.from(base64, 'base64');
    const normalizedMimeType = (mimeType ?? '').toLowerCase();
    const normalizedFilename = (filename ?? '').toLowerCase();

    if (
      normalizedMimeType.includes(
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ) ||
      normalizedFilename.endsWith('.docx')
    ) {
      return this.extractFromDocxBuffer(buffer);
    }

    if (
      normalizedMimeType.includes('application/pdf') ||
      normalizedFilename.endsWith('.pdf') ||
      !mimeType
    ) {
      return this.extractFromPdfBuffer(buffer, base64);
    }

    throw new BadRequestException(
      ErrorMessageKey.COURSE_EXTRACT_UNSUPPORTED_FILE,
    );
  }

  /**
   * Course specs are typically text-layer PDFs. Prefer local text → JSON
   * (same path as DOCX). Image-only PDFs (scans, screenshots) go to vision:
   * the model reads multi-column pages far more reliably than OCR text,
   * which runs neighbouring columns together.
   */
  private async extractFromPdfBuffer(
    buffer: Buffer,
    base64: string,
  ): Promise<any> {
    let pdfText = '';
    let layoutFailed = false;
    try {
      pdfText = (await extractPdfLayoutText(buffer)).trim();
    } catch (error) {
      layoutFailed = true;
      this.logger.warn(
        `PDF layout text extraction failed; trying plain text/OCR: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    if (layoutFailed) {
      try {
        pdfText = (await extractPdfText(buffer)).trim();
      } catch (error) {
        this.logger.warn(
          `PDF text extraction failed; falling back to vision: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    if (pdfText.length >= MIN_PDF_TEXT_CHARS_FOR_TEXT_PATH) {
      try {
        return await this.extractFromCourseSpecText(pdfText, 'PDF');
      } catch (error) {
        const isInvalidAi =
          error instanceof BadRequestException &&
          (error.getResponse() as { message?: string })?.message ===
            ErrorMessageKey.COURSE_EXTRACT_AI_INVALID_RESPONSE;
        if (!isInvalidAi) throw error;
        this.logger.warn(
          'Text-path course extract returned invalid JSON; retrying with PDF vision.',
        );
      }
    }

    return this.extractFromPdfVisionBase64(base64, pdfText);
  }

  private async extractFromCourseSpecText(
    documentText: string,
    sourceLabel: string,
  ): Promise<any> {
    const truncated =
      documentText.length > MAX_COURSE_SPEC_TEXT_CHARS
        ? `${documentText.slice(0, MAX_COURSE_SPEC_TEXT_CHARS)}\n\n[…truncated…]`
        : documentText;

    const parsed = await this.cachedAiExtraction(
      `text:${sourceLabel}`,
      truncated,
      async () => {
        const response = await createChatCompletion(
          this.client,
          {
            model: this.model,
            max_tokens: OPENROUTER_MAX_OUTPUT_TOKENS,
            ...EXTRACTION_SAMPLING,
            messages: [
              {
                role: 'user',
                content: `${EXTRACT_COURSE_PROMPT}

Extract the course specification from the following ${sourceLabel} text content:

${truncated}`,
              },
            ],
            response_format: { type: 'json_object' },
          },
          { purpose: 'course_extract_text' },
        );
        return response.choices[0]?.message?.content ?? '';
      },
    );

    return this.finalizeCourseExtraction(
      parsed,
      documentText,
      sourceLabel === 'DOCX' ? 'docx' : 'pdf',
    );
  }

  private async finalizeCourseExtraction(
    result: unknown,
    documentText: string,
    source: 'docx' | 'pdf',
  ) {
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      return result;
    }
    return this.ensureTopicCloMapping(
      applyCourseSpecDocumentFallbacks(
        result as Record<string, unknown>,
        documentText,
        { source },
      ),
    );
  }

  /**
   * The CLO–Topic matrix is required: topics the document did not map get
   * their CLOs from the AI matcher. `cloTopicMappingSource` tells the UI
   * whether the matrix came from the document, the matcher, or both.
   */
  async ensureTopicCloMapping(
    result: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const clos = toMatchableClos(result.clos);
    const topics = (Array.isArray(result.topics) ? result.topics : []).filter(
      (topic): topic is Record<string, unknown> =>
        Boolean(topic) && typeof topic === 'object',
    );
    if (clos.length === 0 || topics.length === 0) return result;

    const resolve = buildCloCodeResolver(clos);
    const existing = topics.map((topic) =>
      [
        ...new Set(
          (Array.isArray(topic.mappedClos) ? topic.mappedClos : [])
            .map((item: unknown) =>
              resolve(
                item && typeof item === 'object'
                  ? (item as Record<string, unknown>).code
                  : item,
              ),
            )
            .filter((code): code is string => Boolean(code)),
        ),
      ],
    );
    const emptyCount = existing.filter((codes) => codes.length === 0).length;
    if (emptyCount === 0) {
      return {
        ...result,
        topics: topics.map((topic, i) => ({ ...topic, mappedClos: existing[i] })),
        cloTopicMappingSource: 'document',
      };
    }

    const { mappings, source } = await this.matchClosToTopics(
      clos,
      topics.map((topic) => ({ title: topicTitleOf(topic) })),
    );
    return {
      ...result,
      topics: topics.map((topic, i) => ({
        ...topic,
        mappedClos: existing[i].length > 0 ? existing[i] : mappings[i],
      })),
      cloTopicMappingSource:
        emptyCount < topics.length ? 'mixed' : source,
    };
  }

  /**
   * One CLO code list per topic (same order). Always non-empty per topic:
   * the AI answer is validated against the CLO list and gaps are filled by
   * deterministic vocabulary matching, which also serves as the fallback.
   */
  async matchClosToTopics(
    rawClos: MatchableClo[],
    topics: MatchableTopic[],
  ): Promise<{ mappings: string[][]; source: 'ai' | 'fallback' }> {
    const clos = toMatchableClos(rawClos);
    if (clos.length === 0 || topics.length === 0) {
      return { mappings: topics.map(() => []), source: 'fallback' };
    }

    const fallback = lexicalMatchClosToTopics(clos, topics);
    const message = buildMatchCloTopicsMessage(clos, topics);
    const key = `course-clo-topics:v${CLO_TOPIC_MATCH_CACHE_VERSION}:${createHash('sha256')
      .update(JSON.stringify([this.model, message]))
      .digest('hex')}`;

    const complete = (aiMappings: string[][]) =>
      ensureCloCoverage(
        aiMappings.map((codes, i) => (codes.length > 0 ? codes : fallback[i])),
        clos,
        topics,
      );

    try {
      const cached = await this.getCache().get(key);
      if (cached) {
        return {
          mappings: complete(readAiCloTopicMappings(JSON.parse(cached), clos, topics.length)),
          source: 'ai',
        };
      }
    } catch {
      // cache unavailable → live call
    }

    for (let attempt = 1; attempt <= CLO_TOPIC_MATCH_ATTEMPTS; attempt++) {
      try {
        const response = await createChatCompletion(
          this.client,
          {
            model: this.model,
            max_tokens: 4000,
            ...EXTRACTION_SAMPLING,
            messages: [{ role: 'user', content: message }],
            response_format: { type: 'json_object' },
          },
          { purpose: 'course_clo_topic_matching' },
        );
        const parsed: unknown = this.parseResponse(
          response.choices[0]?.message?.content ?? '',
        );
        const aiMappings = readAiCloTopicMappings(parsed, clos, topics.length);
        const answered = aiMappings.filter((codes) => codes.length > 0).length;
        if (answered < Math.ceil(topics.length / 2)) {
          this.logger.warn(
            `CLO–topic matching attempt ${attempt}: AI mapped only ${answered}/${topics.length} topics`,
          );
          continue;
        }
        try {
          await this.getCache().set(
            key,
            JSON.stringify(parsed),
            'EX',
            EXTRACTION_CACHE_TTL_SECONDS,
          );
        } catch {
          // cache unavailable → answer still returned
        }
        return { mappings: complete(aiMappings), source: 'ai' };
      } catch (error) {
        this.logger.warn(
          `CLO–topic matching attempt ${attempt} failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    this.logger.warn('CLO–topic matching fell back to vocabulary matching.');
    return { mappings: fallback, source: 'fallback' };
  }

  private async extractFromPdfVisionBase64(
    base64: string,
    documentText = '',
  ): Promise<any> {
    const fileHash = createHash('sha256').update(base64).digest('hex');
    const parsed = await this.cachedAiExtraction('vision:PDF', fileHash, async () => {
      const response = await createChatCompletion(
        this.client,
        {
          model: this.model,
          max_tokens: OPENROUTER_MAX_OUTPUT_TOKENS,
          ...EXTRACTION_SAMPLING,
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'image_url',
                  image_url: {
                    url: `data:application/pdf;base64,${base64}`,
                  },
                },
                {
                  type: 'text',
                  text: EXTRACT_COURSE_PROMPT,
                },
              ],
            },
          ],
        },
        { purpose: 'course_extract_vision' },
      );
      return response.choices[0]?.message?.content ?? '';
    });

    return this.finalizeCourseExtraction(parsed, documentText, 'pdf');
  }

  private async extractFromDocxBuffer(buffer: Buffer): Promise<any> {
    const documentXml = this.readZipTextFile(buffer, 'word/document.xml');
    const documentText = extractTextFromWordXml(documentXml);

    if (!documentText.trim()) {
      throw new BadRequestException(ErrorMessageKey.COURSE_EXTRACT_EMPTY_DOCX);
    }

    return this.extractFromCourseSpecText(documentText, 'DOCX');
  }

  private readZipTextFile(buffer: Buffer, filename: string): string {
    const endOfCentralDirectoryOffset = this.findEndOfCentralDirectory(buffer);

    if (endOfCentralDirectoryOffset < 0) {
      throw new BadRequestException(ErrorMessageKey.COURSE_EXTRACT_INVALID_DOCX);
    }

    const totalEntries = buffer.readUInt16LE(endOfCentralDirectoryOffset + 10);
    const centralDirectoryOffset = buffer.readUInt32LE(
      endOfCentralDirectoryOffset + 16,
    );

    let cursor = centralDirectoryOffset;

    for (let index = 0; index < totalEntries; index++) {
      if (buffer.readUInt32LE(cursor) !== 0x02014b50) {
        break;
      }

      const compressionMethod = buffer.readUInt16LE(cursor + 10);
      const compressedSize = buffer.readUInt32LE(cursor + 20);
      const fileNameLength = buffer.readUInt16LE(cursor + 28);
      const extraFieldLength = buffer.readUInt16LE(cursor + 30);
      const fileCommentLength = buffer.readUInt16LE(cursor + 32);
      const localHeaderOffset = buffer.readUInt32LE(cursor + 42);
      const entryName = buffer
        .subarray(cursor + 46, cursor + 46 + fileNameLength)
        .toString('utf8');

      if (entryName === filename) {
        return this.readZipEntryData(
          buffer,
          localHeaderOffset,
          compressedSize,
          compressionMethod,
        ).toString('utf8');
      }

      cursor += 46 + fileNameLength + extraFieldLength + fileCommentLength;
    }

    throw new BadRequestException(ErrorMessageKey.COURSE_EXTRACT_INVALID_DOCX);
  }

  private findEndOfCentralDirectory(buffer: Buffer): number {
    for (let offset = buffer.length - 22; offset >= 0; offset--) {
      if (buffer.readUInt32LE(offset) === 0x06054b50) {
        return offset;
      }
    }

    return -1;
  }

  private readZipEntryData(
    buffer: Buffer,
    localHeaderOffset: number,
    compressedSize: number,
    compressionMethod: number,
  ): Buffer {
    if (buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new BadRequestException(ErrorMessageKey.COURSE_EXTRACT_INVALID_DOCX);
    }

    const fileNameLength = buffer.readUInt16LE(localHeaderOffset + 26);
    const extraFieldLength = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataOffset = localHeaderOffset + 30 + fileNameLength + extraFieldLength;
    const compressedData = buffer.subarray(
      dataOffset,
      dataOffset + compressedSize,
    );

    if (compressionMethod === 0) {
      return compressedData;
    }

    if (compressionMethod === 8) {
      return inflateRawSync(compressedData);
    }

    throw new BadRequestException(ErrorMessageKey.COURSE_EXTRACT_INVALID_DOCX);
  }

  async analyzeCloAchievement(payload: {
    code: string;
    description: string;
    achievementRate: number | null;
    thresholdScore: number;
    maxScore: number;
    studentsMet: number;
    totalStudents: number;
    avgScore: number | null;
    avgScoreLabel?: string;
    achieved: boolean;
    statusLabel: string;
    passRatePercent: number;
    hasGradingData: boolean;
    assessmentSources: Array<{
      title: string;
      cloMarks: number;
      questionNumbers: number[];
    }>;
    assessmentSourcesSummary: string;
  }) {
    const fallback = this.buildCloAnalysisFallback(payload);

    try {
      const response = await createChatCompletion(
      this.client,
      {
        model: this.model,
        max_tokens: OPENROUTER_MAX_OUTPUT_TOKENS,
        messages: [
          {
            role: 'user',
            content: `${CLO_ANALYSIS_PROMPT}

CLO data:
${JSON.stringify(payload, null, 2)}`,
          },
        ],
        response_format: { type: 'json_object' },
      },
      { purpose: 'clo_analysis' },
    );

      const text = response.choices[0]?.message?.content ?? '';
      const parsed = this.parseResponse(text) as {
        title?: string;
        paragraphs?: string[];
        highlightPercent?: number;
      };

      const paragraphs = Array.isArray(parsed.paragraphs)
        ? parsed.paragraphs.map((item) => String(item || '').trim()).filter(Boolean)
        : [];

      if (!parsed.title || paragraphs.length === 0) {
        return fallback;
      }

      return {
        title: String(parsed.title),
        paragraphs: paragraphs.slice(0, 3),
        highlightPercent:
          typeof parsed.highlightPercent === 'number'
            ? parsed.highlightPercent
            : fallback.highlightPercent,
      };
    } catch {
      return fallback;
    }
  }

  async analyzeAllCloAchievements(payload: {
    passRatePercent: number;
    clos: Array<{
      cloId: number;
      code: string;
      description: string;
      achievementRate: number | null;
      thresholdScore: number;
      maxScore: number;
      studentsMet: number;
      totalStudents: number;
      avgScore: number | null;
      avgScoreLabel: string;
      avgPercent: number | null;
      achieved: boolean;
      statusLabel: string;
      hasGradingData: boolean;
      assessmentSourcesSummary: string;
    }>;
  }) {
    const fallback = this.buildAllCloAnalysisFallback(payload);

    try {
      const response = await createChatCompletion(
      this.client,
      {
        model: this.model,
        max_tokens: OPENROUTER_MAX_OUTPUT_TOKENS,
        messages: [
          {
            role: 'user',
            content: `${CLO_ANALYSIS_ALL_PROMPT}

Course CLO achievement data:
${JSON.stringify(payload, null, 2)}`,
          },
        ],
        response_format: { type: 'json_object' },
      },
      { purpose: 'clo_analysis_all' },
    );

      const text = response.choices[0]?.message?.content ?? '';
      const parsed = this.parseResponse(text) as {
        overview?: { title?: string; paragraphs?: string[] };
        analyses?: Array<{
          cloId?: number;
          code?: string;
          title?: string;
          paragraphs?: string[];
          highlightPercent?: number;
        }>;
      };

      const overviewParagraphs = Array.isArray(parsed.overview?.paragraphs)
        ? parsed.overview.paragraphs
            .map((item) => String(item || '').trim())
            .filter(Boolean)
        : [];

      const analyses = payload.clos.map((clo, index) => {
        const match =
          (parsed.analyses ?? []).find((item) => item.cloId === clo.cloId) ??
          (parsed.analyses ?? [])[index];
        const paragraphs = Array.isArray(match?.paragraphs)
          ? match.paragraphs.map((item) => String(item || '').trim()).filter(Boolean)
          : [];
        if (!match?.title || paragraphs.length === 0) {
          return fallback.analyses[index];
        }
        return {
          cloId: clo.cloId,
          code: clo.code,
          title: String(match.title),
          paragraphs: paragraphs.slice(0, 4),
          highlightPercent:
            typeof match.highlightPercent === 'number'
              ? match.highlightPercent
              : clo.achievementRate ?? 0,
        };
      });

      return {
        overview: {
          title:
            String(parsed.overview?.title || '').trim() ||
            fallback.overview.title,
          paragraphs:
            overviewParagraphs.length > 0
              ? overviewParagraphs.slice(0, 4)
              : fallback.overview.paragraphs,
        },
        analyses,
      };
    } catch {
      return fallback;
    }
  }

  /**
   * AI-written sections of the Course Report document. Never throws for model
   * problems: `failed` tells the caller to let the instructor write the texts.
   */
  async generateCourseReportNarrative(
    payload: Record<string, unknown>,
    language: ReportLanguage,
  ): Promise<{
    gradeComment: string;
    recommendations: string;
    overallEvaluation: string;
    improvementPlan: Array<{ recommendation: string; action: string; support: string }>;
    failed: boolean;
  }> {
    const empty = {
      gradeComment: '',
      recommendations: '',
      overallEvaluation: '',
      improvementPlan: [] as Array<{
        recommendation: string;
        action: string;
        support: string;
      }>,
      failed: true,
    };

    try {
      const response = await createChatCompletion(
        this.client,
        {
          model: this.model,
          max_tokens: OPENROUTER_MAX_OUTPUT_TOKENS,
          messages: [
            {
              role: 'user',
              content: `${buildCourseReportNarrativePrompt(language)}

Course report data:
${JSON.stringify(payload, null, 2)}`,
            },
          ],
          response_format: { type: 'json_object' },
        },
        { purpose: 'course_report_narrative' },
      );

      const parsed = this.parseResponse(response.choices[0]?.message?.content ?? '') as {
        gradeComment?: unknown;
        recommendations?: unknown;
        overallEvaluation?: unknown;
        improvementPlan?: unknown;
      };
      const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
      const plan = (Array.isArray(parsed.improvementPlan) ? parsed.improvementPlan : [])
        .map((item) => {
          const row = (item ?? {}) as Record<string, unknown>;
          return {
            recommendation: text(row.recommendation),
            action: text(row.action),
            support: text(row.support),
          };
        })
        .filter((row) => row.recommendation || row.action)
        .slice(0, 6);

      const result = {
        gradeComment: text(parsed.gradeComment),
        recommendations: text(parsed.recommendations),
        overallEvaluation: text(parsed.overallEvaluation),
        improvementPlan: plan,
        failed: false,
      };
      if (!result.gradeComment && !result.recommendations && plan.length === 0) {
        return empty;
      }
      return result;
    } catch (error) {
      this.logger.warn(
        `Course report narrative failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return empty;
    }
  }

  /**
   * Streams a plain-text analysis of the given CLO statistics in `language`.
   * `onDelta` receives every chunk as the model writes it.
   */
  async streamCloAnalysisText(
    payload: Record<string, unknown>,
    language: CloAnalysisLanguage,
    options: { signal?: AbortSignal; onDelta: (delta: string) => void },
  ): Promise<string> {
    const { text } = await streamChatCompletion(
      this.client,
      {
        model: this.model,
        messages: [
          {
            role: 'user',
            content: `${buildCloAnalysisStreamPrompt(language)}

Course CLO achievement data:
${JSON.stringify(payload, null, 2)}`,
          },
        ],
      },
      {
        signal: options.signal,
        context: { purpose: 'clo_analysis_stream' },
        onDelta: (delta) => options.onDelta(delta),
      },
    );
    return text.trim();
  }

  buildCloAnalysisFingerprint(
    passRatePercent: number,
    clos: Array<{
      cloId: number;
      achievementRate: number | null;
      studentsMet: number;
      totalStudents: number;
      avgScore: number | null;
      maxScore: number;
      achieved: boolean;
    }>,
  ) {
    const payload = {
      passRatePercent,
      clos: clos.map((clo) => ({
        cloId: clo.cloId,
        achievementRate: clo.achievementRate,
        studentsMet: clo.studentsMet,
        totalStudents: clo.totalStudents,
        avgScore: clo.avgScore,
        maxScore: clo.maxScore,
        achieved: clo.achieved,
      })),
    };
    return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  }

  private buildAllCloAnalysisFallback(payload: {
    passRatePercent: number;
    clos: Array<{
      cloId: number;
      code: string;
      description: string;
      achievementRate: number | null;
      studentsMet: number;
      totalStudents: number;
      avgScoreLabel: string;
      achieved: boolean;
      statusLabel: string;
      hasGradingData: boolean;
      assessmentSourcesSummary: string;
    }>;
  }) {
    const achievedCount = payload.clos.filter((clo) => clo.achieved).length;
    const weakest = [...payload.clos]
      .filter((clo) => clo.achievementRate != null)
      .sort((a, b) => (a.achievementRate ?? 0) - (b.achievementRate ?? 0))[0];

    return {
      overview: {
        title: 'Course CLO achievement overview',
        paragraphs: [
          `Across ${payload.clos.length} CLOs, ${achievedCount} met the course pass-rate threshold of ${payload.passRatePercent}%, while ${payload.clos.length - achievedCount} remain below target.`,
          weakest
            ? `The lowest achievement rate is CLO ${weakest.code} at ${weakest.achievementRate}%. Prioritize instructional reinforcement for this outcome in the next teaching cycle.`
            : 'Grading coverage is incomplete, so priority actions should start with confirming assessments and CLO mappings.',
        ],
      },
      analyses: payload.clos.map((clo, index) => {
        const analysis = this.buildCloAnalysisFallback({
          code: clo.code,
          description: clo.description,
          achievementRate: clo.achievementRate,
          studentsMet: clo.studentsMet,
          totalStudents: clo.totalStudents,
          achieved: clo.achieved,
          statusLabel: clo.statusLabel,
          hasGradingData: clo.hasGradingData,
          assessmentSourcesSummary: clo.assessmentSourcesSummary,
        });
        return {
          cloId: clo.cloId,
          code: clo.code,
          ...analysis,
          paragraphs: [
            ...analysis.paragraphs,
            `Class average on this outcome is ${payload.clos[index].avgScoreLabel}. Use formative checks aligned to this CLO before the next weighted assessment.`,
          ].slice(0, 3),
        };
      }),
    };
  }

  private buildCloAnalysisFallback(payload: {
    code: string;
    description: string;
    achievementRate: number | null;
    studentsMet: number;
    totalStudents: number;
    achieved: boolean;
    statusLabel: string;
    hasGradingData: boolean;
    assessmentSourcesSummary: string;
  }) {
    const status = payload.achieved ? 'achieved' : 'not achieved';
    const rate =
      payload.achievementRate != null ? String(payload.achievementRate) : '0';
    const description =
      String(payload.description || '').trim() || 'No description available';

    const paragraph1 = payload.hasGradingData
      ? `CLO ${payload.code}, "${description}", was achieved by ${rate}% of students, with ${payload.studentsMet} out of ${payload.totalStudents} students meeting the per-student threshold.`
      : `CLO ${payload.code}, "${description}", does not have confirmed grading data yet, so an achievement rate cannot be computed.`;

    const paragraph2 = payload.hasGradingData
      ? `${payload.assessmentSourcesSummary} A recommended action for the next semester is to reinforce the skills behind this outcome with targeted practice and formative feedback before the next major assessment.`
      : `Link assessment questions to this CLO and confirm grading scans so instructors can monitor achievement against the course pass-rate threshold.`;

    return {
      title: `CLO ${payload.code} analysis — ${status}`,
      paragraphs: [paragraph1, paragraph2],
      highlightPercent: payload.achievementRate ?? 0,
    };
  }

  /**
   * Models often wrap JSON in fences or emit LaTeX-style single backslashes
   * that break strict JSON.parse. Repair and slice to the outermost object.
   */
  private repairJsonEscapes(input: string): string {
    return input.replace(
      /\\(u[0-9a-fA-F]{4}|[\s\S]|$)/g,
      (match, seq: string) =>
        /^(?:["\\/nr]|u[0-9a-fA-F]{4})$/.test(seq) ? match : `\\\\${seq}`,
    );
  }

  private extractJsonObject(text: string): string {
    const cleaned = text
      .replace(/```json\s*/gi, '')
      .replace(/```\s*/g, '')
      .trim();

    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return cleaned.slice(start, end + 1);
    }
    return cleaned;
  }

  private parseResponse(text: string): any {
    const cleaned = this.repairJsonEscapes(this.extractJsonObject(text || ''));

    if (!cleaned) {
      throw new BadRequestException(
        ErrorMessageKey.COURSE_EXTRACT_AI_INVALID_RESPONSE,
      );
    }

    try {
      return JSON.parse(cleaned);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const pos = Number(/position (\d+)/i.exec(message)?.[1] ?? 0);
      this.logger.warn(
        `Course extract JSON parse failed: ${message}; context=${JSON.stringify(
          cleaned.slice(Math.max(0, pos - 60), pos + 60),
        )}`,
      );
      throw new BadRequestException(
        ErrorMessageKey.COURSE_EXTRACT_AI_INVALID_RESPONSE,
      );
    }
  }

  /**
   * Rapid relevance check: is the uploaded file plausibly course-related reference material?
   * Fails closed only when the model explicitly returns isRelevant=false.
   */
  async validateReferenceDocumentRelevance(params: {
    courseTitle: string;
    courseCode?: string;
    courseDescription?: string;
    topicTitles?: string[];
    referenceTitle?: string;
    documentExcerpt: string;
  }): Promise<void> {
    const excerpt = params.documentExcerpt.slice(0, 4000);
    const topics =
      (params.topicTitles ?? [])
        .map((title) => String(title || '').trim())
        .filter(Boolean)
        .slice(0, 12)
        .join('; ') || '(none provided)';

    const response = await createChatCompletion(
      this.client,
      {
      model: this.model,
      max_tokens: 180,
      messages: [
        {
          role: 'user',
          content: `You are a rapid document classifier for academic course authoring.

Course title: ${params.courseTitle || '(unknown)'}
Course code: ${params.courseCode || '(none)'}
Course description: ${String(params.courseDescription || '(none)').slice(0, 600)}
Course topics: ${topics}
Bibliographic reference title: ${params.referenceTitle || '(unknown)'}

Document excerpt:
"""
${excerpt}
"""

Decide whether this uploaded file is plausibly a textbook, course reference, lecture notes, lab manual, or academic material related to the same subject/domain as the course.

Reject clearly unrelated files (wrong domain, invoices, forms, novels, blank scans, random documents).

Reply with JSON only: {"isRelevant": true|false, "reason": "brief reason when false"}`,
        },
      ],
      response_format: { type: 'json_object' },
    },
      { purpose: 'reference_relevance' },
    );

    const text = response.choices[0]?.message?.content ?? '';
    let parsed: { isRelevant?: boolean; reason?: string } = {};
    try {
      parsed = JSON.parse(this.extractJsonObject(text));
    } catch (error) {
      this.logger.warn(
        `Reference relevance check returned unparsable JSON; allowing upload: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return;
    }

    if (parsed.isRelevant === false) {
      const reason = String(parsed.reason || '').trim();
      throw new BadRequestException({
        message: ErrorMessageKey.REFERENCE_DOCUMENT_NOT_RELEVANT,
        messageKey: ErrorMessageKey.REFERENCE_DOCUMENT_NOT_RELEVANT,
        ...(reason && { detail: reason }),
      });
    }
  }
}
