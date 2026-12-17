import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  checkDeclaredFile,
  checkUploadedFile,
  detectFileType,
  extensionOf,
  MAGIC_BYTES_LENGTH,
} from './filetype.js';

/** Reads the first bytes of a test file, like the Lambda does with an S3 range request. */
async function head(name: string): Promise<Uint8Array> {
  const buf = await readFile(new URL(`../../../test-fixtures/${name}`, import.meta.url));
  return buf.subarray(0, MAGIC_BYTES_LENGTH);
}

describe('detectFileType (magic bytes)', () => {
  it.each([
    ['sample.png', 'png'],
    ['sample.jpg', 'jpeg'],
    ['sample.pdf', 'pdf'],
    ['broken.pdf', 'pdf'], // correct header, garbage body: only the worker can tell
    ['fake.png', null], // text file named .png
  ] as const)('%s -> %s', async (file, expected) => {
    expect(detectFileType(await head(file))).toBe(expected);
  });

  it('returns null for too few bytes', () => {
    expect(detectFileType(new Uint8Array([0x89, 0x50]))).toBeNull();
    expect(detectFileType(new Uint8Array())).toBeNull();
  });
});

describe('extensionOf', () => {
  it.each([
    ['photo.PNG', '.png'],
    ['archive.tar.gz', '.gz'],
    ['noext', ''],
    ['.hidden', ''],
  ])('%s -> "%s"', (name, ext) => {
    expect(extensionOf(name)).toBe(ext);
  });
});

describe('checkDeclaredFile (API, before upload)', () => {
  it('accepts a PNG, a JPEG with either extension, and a PDF', () => {
    expect(checkDeclaredFile({ fileName: 'a.png', contentType: 'image/png', size: 10 })).toEqual({
      ok: true,
      kind: 'image',
      contentType: 'image/png',
    });
    expect(checkDeclaredFile({ fileName: 'a.jpeg', contentType: 'image/jpeg', size: 10 }).ok).toBe(true);
    expect(checkDeclaredFile({ fileName: 'a.JPG', contentType: 'image/jpeg', size: 10 }).ok).toBe(true);
    expect(checkDeclaredFile({ fileName: 'a.pdf', contentType: 'application/pdf', size: 10 })).toMatchObject({
      ok: true,
      kind: 'pdf',
    });
  });

  it.each([
    [{ fileName: 'a.gif', contentType: 'image/gif', size: 10 }, 'INVALID_FILE_TYPE'],
    [{ fileName: 'a.pdf', contentType: 'image/png', size: 10 }, 'INVALID_FILE_TYPE'],
    [{ fileName: 'a.png', contentType: 'image/png', size: 0 }, 'EMPTY_FILE'],
    [{ fileName: 'a.png', contentType: 'image/png', size: 101 }, 'FILE_TOO_LARGE'],
  ])('rejects %o with %s', (input, errorCode) => {
    expect(checkDeclaredFile(input, 100)).toMatchObject({ ok: false, errorCode });
  });
});

describe('checkUploadedFile (Lambda, after upload)', () => {
  it('accepts a real PNG declared as image/png', async () => {
    const result = checkUploadedFile({
      contentType: 'image/png',
      size: 1000,
      firstBytes: await head('sample.png'),
    });
    expect(result).toMatchObject({ ok: true, kind: 'image' });
  });

  it('accepts broken.pdf (the worker will fail it later)', async () => {
    const result = checkUploadedFile({
      contentType: 'application/pdf',
      size: 4105,
      firstBytes: await head('broken.pdf'),
    });
    expect(result.ok).toBe(true);
  });

  it('rejects fake.png', async () => {
    const result = checkUploadedFile({
      contentType: 'image/png',
      size: 50,
      firstBytes: await head('fake.png'),
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'INVALID_FILE_TYPE' });
  });

  it('rejects a real PDF declared as a PNG', async () => {
    const result = checkUploadedFile({
      contentType: 'image/png',
      size: 1000,
      firstBytes: await head('sample.pdf'),
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'INVALID_FILE_TYPE' });
  });

  it('rejects empty and oversized files before looking at bytes', async () => {
    const firstBytes = await head('sample.png');
    expect(checkUploadedFile({ contentType: 'image/png', size: 0, firstBytes })).toMatchObject({
      errorCode: 'EMPTY_FILE',
    });
    expect(checkUploadedFile({ contentType: 'image/png', size: 101, firstBytes }, 100)).toMatchObject({
      errorCode: 'FILE_TOO_LARGE',
    });
  });
});
