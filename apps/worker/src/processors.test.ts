import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { processImage, processPdf, THUMBNAIL_WIDTH } from './processors.js';

const fixture = (name: string) => readFile(new URL(`../../../test-fixtures/${name}`, import.meta.url));

describe('processImage', () => {
  it('sample.png (800x600) -> 256x192 PNG thumbnail', async () => {
    const out = await processImage(await fixture('sample.png'));

    expect(out.contentType).toBe('image/png');
    expect(out.result).toEqual({
      kind: 'image',
      width: 800,
      height: 600,
      format: 'png',
      thumbnailWidth: 256,
      thumbnailHeight: 192,
    });
    const thumb = await sharp(out.body).metadata();
    expect(thumb.format).toBe('png');
    expect(thumb.width).toBeLessThanOrEqual(THUMBNAIL_WIDTH);
  });

  it('sample.jpg (1200x800) -> PNG thumbnail, original format kept in the result', async () => {
    const out = await processImage(await fixture('sample.jpg'));
    expect(out.result).toMatchObject({ format: 'jpeg', width: 1200, thumbnailWidth: 256 });
    expect((await sharp(out.body).metadata()).format).toBe('png');
  });

  it('does not enlarge small images', async () => {
    const small = await sharp({ create: { width: 100, height: 50, channels: 3, background: '#336699' } })
      .png()
      .toBuffer();
    const out = await processImage(small);
    expect(out.result).toMatchObject({ thumbnailWidth: 100, thumbnailHeight: 50 });
  });

  it('throws for something that is not an image', async () => {
    await expect(processImage(await fixture('fake.png'))).rejects.toThrow();
  });
});

describe('processPdf', () => {
  it('sample.pdf -> 3 pages and its metadata', async () => {
    const out = await processPdf(await fixture('sample.pdf'));

    expect(out.contentType).toBe('application/json');
    expect(out.result).toEqual({
      kind: 'pdf',
      pageCount: 3,
      title: 'FileForge sample',
      author: 'FileForge test suite',
      subject: 'Fixture for PDF metadata extraction',
      creator: 'scripts/generate-fixtures.ts',
      producer: 'pdf-lib',
      creationDate: '2026-01-01T00:00:00.000Z',
      modificationDate: '2026-01-02T00:00:00.000Z',
    });
    // The file written to S3 is the same result as JSON.
    expect(JSON.parse(out.body.toString('utf8'))).toEqual(out.result);
  });

  it('broken.pdf throws (correct header, garbage body)', async () => {
    await expect(processPdf(await fixture('broken.pdf'))).rejects.toThrow();
  });
});
