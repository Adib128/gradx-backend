import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  COURSE_EXTRACTION_STORAGE_ROOT,
  deleteCourseExtractionUpload,
  readCourseExtractionUpload,
  storeCourseExtractionUpload,
} from './course-extraction-storage.util';

describe('course-extraction-storage', () => {
  let cwd: string;
  let tempRoot: string;

  beforeEach(async () => {
    cwd = process.cwd();
    tempRoot = await mkdtemp(join(tmpdir(), 'gradx-extract-'));
    process.chdir(tempRoot);
  });

  afterEach(async () => {
    process.chdir(cwd);
    await rm(tempRoot, { recursive: true, force: true });
  });

  it('stores and reads a file under the extraction root', async () => {
    const stored = await storeCourseExtractionUpload({
      tenantId: 2,
      originalName: 'spec.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-demo'),
    });

    expect(stored.relativePath.startsWith(`${COURSE_EXTRACTION_STORAGE_ROOT}/2/`)).toBe(
      true,
    );
    const read = await readCourseExtractionUpload(stored.relativePath);
    expect(read.toString()).toBe('%PDF-demo');
    await deleteCourseExtractionUpload(stored.relativePath);
  });

  it('rejects paths outside the extraction root', async () => {
    await expect(readCourseExtractionUpload('uploads/other/x.pdf')).rejects.toThrow(
      'INVALID_EXTRACTION_PATH',
    );
  });
});
