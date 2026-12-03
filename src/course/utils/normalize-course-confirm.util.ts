import {
  MAX_REFERENCE_EXTRACTED_CHARS,
  sanitizeTextForJsonStorage,
  type ReferenceChapter,
} from './extract-reference-document.util';

const REFERENCE_TYPES = new Set([
  'ESSENTIAL',
  'SUPPORTIVE',
  'ELECTRONIC',
  'OTHER',
]);

export function normalizeReferenceType(value: unknown): string {
  const raw = String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
  if (REFERENCE_TYPES.has(raw)) return raw;
  if (raw.includes('ESSENTIAL') || raw.includes('TEXTBOOK') || raw.includes('REQUIRED')) {
    return 'ESSENTIAL';
  }
  if (raw.includes('SUPPORT') || raw.includes('SUPPLEMENT')) return 'SUPPORTIVE';
  if (
    raw.includes('ELECTRON') ||
    raw.includes('ONLINE') ||
    raw.includes('DIGITAL') ||
    raw.includes('WEB')
  ) {
    return 'ELECTRONIC';
  }
  return 'OTHER';
}

function optionalString(value: unknown): string | null {
  const text = String(value ?? '').trim();
  return text || null;
}

function sanitizeReferenceExtractedText(value: unknown): {
  extractedText: string | null;
  truncated: boolean | null;
  characterCount: number | null;
} {
  if (typeof value !== 'string' || !value.trim()) {
    return { extractedText: null, truncated: null, characterCount: null };
  }

  const sanitized = sanitizeTextForJsonStorage(value);
  if (!sanitized) {
    return { extractedText: null, truncated: null, characterCount: null };
  }

  if (sanitized.length <= MAX_REFERENCE_EXTRACTED_CHARS) {
    return {
      extractedText: sanitized,
      truncated: false,
      characterCount: sanitized.length,
    };
  }

  const truncatedText = `${sanitized.slice(0, MAX_REFERENCE_EXTRACTED_CHARS)}\n\n[…truncated for storage limit…]`;
  return {
    extractedText: truncatedText,
    truncated: true,
    characterCount: truncatedText.length,
  };
}

function sanitizeReferenceChapters(value: unknown): {
  chapters: ReferenceChapter[] | null;
  truncated: boolean | null;
  characterCount: number | null;
} {
  if (!Array.isArray(value)) {
    return { chapters: null, truncated: null, characterCount: null };
  }

  let remaining = MAX_REFERENCE_EXTRACTED_CHARS;
  let truncated = false;
  const chapters: ReferenceChapter[] = [];

  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    if (remaining <= 0) {
      truncated = true;
      break;
    }

    const row = item as Record<string, unknown>;
    const name =
      String(row.name ?? '').trim() ||
      `Chapter ${chapters.length + 1}`;
    const content = sanitizeTextForJsonStorage(String(row.content ?? ''));
    if (!content) continue;
    const startPageRaw = Number(row.startPage);
    const endPageRaw = Number(row.endPage);
    const startPage =
      Number.isFinite(startPageRaw) && startPageRaw > 0
        ? Math.round(startPageRaw)
        : null;
    const endPage =
      Number.isFinite(endPageRaw) && endPageRaw > 0
        ? Math.round(endPageRaw)
        : null;

    if (content.length <= remaining) {
      chapters.push({ name, content, startPage, endPage });
      remaining -= content.length;
      continue;
    }

    chapters.push({
      name,
      content: `${content.slice(0, remaining)}\n\n[…truncated for storage limit…]`,
      startPage,
      endPage,
    });
    truncated = true;
    remaining = 0;
  }

  if (chapters.length === 0) {
    return { chapters: null, truncated: null, characterCount: null };
  }

  const characterCount = chapters.reduce(
    (total, chapter) => total + chapter.content.length,
    0,
  );

  return { chapters, truncated, characterCount };
}

export function normalizeReferencesForStorage(
  references: unknown,
): Array<Record<string, unknown>> {
  if (!Array.isArray(references)) return [];

  const rows: Array<Record<string, unknown>> = [];

  for (const reference of references) {
    if (!reference || typeof reference !== 'object') continue;

    const row = reference as Record<string, unknown>;
    const title = String(row.title ?? '').trim();
    if (!title) continue;

    const sanitizedChapters = sanitizeReferenceChapters(row.chapters);
    const legacyExtracted = sanitizeReferenceExtractedText(row.extractedText);

    // Chapter text is the AI source of truth. Migrate legacy flat blobs on save.
    let chapters = sanitizedChapters.chapters;
    let truncated = sanitizedChapters.truncated;
    let characterCount = sanitizedChapters.characterCount;

    if (!chapters?.length && legacyExtracted.extractedText) {
      chapters = [
        {
          name: 'Document',
          content: legacyExtracted.extractedText,
        },
      ];
      truncated = legacyExtracted.truncated;
      characterCount = legacyExtracted.characterCount;
    }

    rows.push({
      type: normalizeReferenceType(row.type),
      title,
      authors: optionalString(row.authors),
      publisher: optionalString(row.publisher),
      fileName: optionalString(row.fileName),
      filePath: optionalString(row.filePath),
      mimeType: optionalString(row.mimeType),
      fileSize:
        row.fileSize != null && Number.isFinite(Number(row.fileSize))
          ? Math.max(0, Math.round(Number(row.fileSize)))
          : null,
      extractedText: null,
      chapters,
      characterCount,
      truncated,
      extractionMethod:
        row.extractionMethod === 'pdf' || row.extractionMethod === 'docx'
          ? row.extractionMethod
          : null,
      extractedAt: optionalString(row.extractedAt),
      figures: sanitizeReferenceFigures(row.figures),
    });
  }

  return rows;
}

function sanitizeReferenceFigures(value: unknown) {
  if (!Array.isArray(value)) return null;
  const figures: Array<{
    id: string;
    caption: string;
    pageNumber: number;
    filePath: string;
    mimeType: string;
    width: number | null;
    height: number | null;
  }> = [];

  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const id = String(row.id ?? '').trim();
    const caption = String(row.caption ?? '').trim();
    const filePath = String(row.filePath ?? '')
      .replace(/\\/g, '/')
      .trim();
    const mimeType = String(row.mimeType ?? 'image/jpeg').trim();
    const pageNumber = Number(row.pageNumber);
    if (!id || !caption || !filePath || !Number.isFinite(pageNumber)) continue;
    figures.push({
      id,
      caption: caption.slice(0, 220),
      pageNumber: Math.max(1, Math.round(pageNumber)),
      filePath,
      mimeType,
      width:
        row.width != null && Number.isFinite(Number(row.width))
          ? Math.max(1, Math.round(Number(row.width)))
          : null,
      height:
        row.height != null && Number.isFinite(Number(row.height))
          ? Math.max(1, Math.round(Number(row.height)))
          : null,
    });
    if (figures.length >= 48) break;
  }

  return figures.length > 0 ? figures : null;
}

/**
 * Course page payloads must not ship full chapter bodies (often multi‑MB).
 * Keep titles, page ranges, counts, and file metadata for the Topics UI.
 */
export function slimReferencesForClient(
  references: unknown,
): Array<Record<string, unknown>> {
  if (!Array.isArray(references)) return [];

  return references
    .filter((reference) => reference && typeof reference === 'object')
    .map((reference) => {
      const row = reference as Record<string, unknown>;
      const chapters = Array.isArray(row.chapters)
        ? row.chapters
            .filter((chapter) => chapter && typeof chapter === 'object')
            .map((chapter) => {
              const item = chapter as Record<string, unknown>;
              const content =
                typeof item.content === 'string' ? item.content : '';
              const storedCount = Number(item.characterCount);
              return {
                name: optionalString(item.name),
                startPage:
                  item.startPage != null && Number.isFinite(Number(item.startPage))
                    ? Math.max(1, Math.round(Number(item.startPage)))
                    : null,
                endPage:
                  item.endPage != null && Number.isFinite(Number(item.endPage))
                    ? Math.max(1, Math.round(Number(item.endPage)))
                    : null,
                characterCount: Number.isFinite(storedCount)
                  ? Math.max(0, Math.round(storedCount))
                  : content.length,
              };
            })
        : null;

      return {
        type: normalizeReferenceType(row.type),
        title: optionalString(row.title),
        authors: optionalString(row.authors),
        publisher: optionalString(row.publisher),
        fileName: optionalString(row.fileName),
        filePath: optionalString(row.filePath),
        mimeType: optionalString(row.mimeType),
        fileSize:
          row.fileSize != null && Number.isFinite(Number(row.fileSize))
            ? Math.max(0, Math.round(Number(row.fileSize)))
            : null,
        extractedText: null,
        chapters,
        characterCount:
          row.characterCount != null && Number.isFinite(Number(row.characterCount))
            ? Math.max(0, Math.round(Number(row.characterCount)))
            : chapters
              ? chapters.reduce(
                  (total, chapter) => total + (chapter.characterCount || 0),
                  0,
                )
              : null,
        truncated: row.truncated === true ? true : row.truncated === false ? false : null,
        extractionMethod:
          row.extractionMethod === 'pdf' || row.extractionMethod === 'docx'
            ? row.extractionMethod
            : null,
        extractedAt: optionalString(row.extractedAt),
        figures: sanitizeReferenceFigures(row.figures),
        /** Signals clients / save merge that chapter bodies were stripped. */
        bodiesOmitted: true,
      };
    })
    .filter((row) => Boolean(row.title));
}

/**
 * Prevent slim findOne payloads from wiping stored chapter text on meta save.
 */
export function mergeReferencesPreservingBodies(
  incoming: unknown,
  existing: unknown,
): unknown {
  if (!Array.isArray(incoming)) return incoming;
  if (!Array.isArray(existing)) return incoming;

  return incoming.map((item, index) => {
    if (!item || typeof item !== 'object') return item;

    const row = { ...(item as Record<string, unknown>) };
    const previous =
      existing[index] && typeof existing[index] === 'object'
        ? (existing[index] as Record<string, unknown>)
        : null;
    const omitBodies = row.bodiesOmitted === true;
    delete row.bodiesOmitted;

    if (!previous) return row;

    const incomingChapters = Array.isArray(row.chapters) ? row.chapters : null;
    const previousChapters = Array.isArray(previous.chapters)
      ? previous.chapters
      : null;

    if (incomingChapters && previousChapters) {
      row.chapters = incomingChapters.map((chapter, chapterIndex) => {
        if (!chapter || typeof chapter !== 'object') return chapter;
        const next = { ...(chapter as Record<string, unknown>) };
        const content =
          typeof next.content === 'string' ? next.content.trim() : '';
        const prior = previousChapters[chapterIndex];
        const priorContent =
          prior &&
          typeof prior === 'object' &&
          typeof (prior as Record<string, unknown>).content === 'string'
            ? String((prior as Record<string, unknown>).content)
            : '';
        if ((!content || omitBodies) && priorContent) {
          next.content = priorContent;
        }
        return next;
      });
    } else if (omitBodies && previousChapters?.length && !incomingChapters?.length) {
      row.chapters = previousChapters;
    }

    const incomingExtracted =
      typeof row.extractedText === 'string' ? row.extractedText.trim() : '';
    const previousExtracted =
      typeof previous.extractedText === 'string' ? previous.extractedText : '';
    if ((!incomingExtracted || omitBodies) && previousExtracted) {
      row.extractedText = previousExtracted;
    }

    return row;
  });
}
