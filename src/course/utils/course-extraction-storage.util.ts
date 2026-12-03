import { createHash, randomBytes } from 'crypto';
import { mkdir, readFile, unlink, writeFile } from 'fs/promises';
import { basename, extname, join } from 'path';

export const COURSE_EXTRACTION_STORAGE_ROOT = 'uploads/course-extraction';

function safeExtension(fileName: string, mimeType?: string): string {
  const fromName = extname(fileName || '').toLowerCase();
  if (fromName && fromName.length <= 8) return fromName;
  const mime = String(mimeType || '').toLowerCase();
  if (mime.includes('pdf')) return '.pdf';
  if (mime.includes('wordprocessingml') || mime.includes('msword')) return '.docx';
  return '.bin';
}

/** Persist an upload for the legacy Bull extract path (path in job, not base64). */
export async function storeCourseExtractionUpload(options: {
  tenantId?: number;
  originalName: string;
  mimeType?: string;
  buffer: Buffer;
}): Promise<{ absolutePath: string; relativePath: string; fileName: string }> {
  const tenantSegment =
    options.tenantId != null && Number.isFinite(options.tenantId)
      ? String(Math.trunc(options.tenantId))
      : 'anon';
  const relativeDir = join(COURSE_EXTRACTION_STORAGE_ROOT, tenantSegment);
  const absoluteDir = join(process.cwd(), relativeDir);
  await mkdir(absoluteDir, { recursive: true });

  const stamp = Date.now();
  const hash = createHash('sha1')
    .update(options.buffer.subarray(0, Math.min(options.buffer.length, 64_000)))
    .digest('hex')
    .slice(0, 10);
  const ext = safeExtension(options.originalName, options.mimeType);
  const fileName = `extract-${stamp}-${hash}-${randomBytes(3).toString('hex')}${ext}`;
  const absolutePath = join(absoluteDir, fileName);
  await writeFile(absolutePath, options.buffer);

  return {
    absolutePath,
    relativePath: join(relativeDir, fileName).replace(/\\/g, '/'),
    fileName: basename(options.originalName || fileName),
  };
}

export async function readCourseExtractionUpload(
  relativePath: string,
): Promise<Buffer> {
  const normalized = relativePath.replace(/^[/\\]+/, '');
  if (
    !normalized.startsWith(`${COURSE_EXTRACTION_STORAGE_ROOT}/`) &&
    !normalized.startsWith(`${COURSE_EXTRACTION_STORAGE_ROOT}\\`)
  ) {
    throw new Error('INVALID_EXTRACTION_PATH');
  }
  return readFile(join(process.cwd(), normalized));
}

export async function deleteCourseExtractionUpload(
  relativePath: string,
): Promise<void> {
  try {
    const normalized = relativePath.replace(/^[/\\]+/, '');
    if (!normalized.startsWith(`${COURSE_EXTRACTION_STORAGE_ROOT}/`)) return;
    await unlink(join(process.cwd(), normalized));
  } catch {
    // best-effort cleanup
  }
}
