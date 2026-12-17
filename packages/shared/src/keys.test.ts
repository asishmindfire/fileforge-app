import { describe, expect, it } from 'vitest';
import { buildOutputKey, buildUploadKey, jobPk, parseUploadKey, sanitizeFileName } from './keys.js';

const JOB_ID = '3f2a1c9e-8b7d-4e6f-9a01-23456789abcd';

describe('sanitizeFileName', () => {
  it('keeps simple names', () => {
    expect(sanitizeFileName('photo.png')).toBe('photo.png');
  });

  it('replaces spaces and special characters', () => {
    expect(sanitizeFileName('My Photo (1).png')).toBe('My_Photo_1_.png');
  });

  it('drops folder parts, including path traversal', () => {
    expect(sanitizeFileName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFileName('C:\\Users\\me\\report.pdf')).toBe('report.pdf');
  });

  it('removes accents', () => {
    expect(sanitizeFileName('résumé.pdf')).toBe('resume.pdf');
  });

  it('keeps the extension of very long names', () => {
    const result = sanitizeFileName(`${'a'.repeat(300)}.pdf`);
    expect(result.length).toBeLessThanOrEqual(100);
    expect(result.endsWith('.pdf')).toBe(true);
  });

  it('never returns an empty name', () => {
    expect(sanitizeFileName('')).toBe('file');
    expect(sanitizeFileName('...')).toBe('file');
  });
});

describe('upload keys', () => {
  it('round-trips the jobId through the key', () => {
    const key = buildUploadKey(JOB_ID, 'My Photo.png');
    expect(key).toBe(`uploads/${JOB_ID}/My_Photo.png`);
    expect(parseUploadKey(key)).toEqual({ jobId: JOB_ID, fileName: 'My_Photo.png' });
  });

  it.each([
    'outputs/3f2a1c9e-8b7d-4e6f-9a01-23456789abcd/x.png',
    'uploads/not-a-uuid/x.png',
    'uploads/3f2a1c9e-8b7d-4e6f-9a01-23456789abcd',
    'uploads/3f2a1c9e-8b7d-4e6f-9a01-23456789abcd/extra/x.png',
    'random.png',
  ])('rejects %s', (key) => {
    expect(parseUploadKey(key)).toBeNull();
  });
});

describe('other keys', () => {
  it('builds deterministic output keys', () => {
    expect(buildOutputKey(JOB_ID, 'image')).toBe(`outputs/${JOB_ID}/thumbnail.png`);
    expect(buildOutputKey(JOB_ID, 'pdf')).toBe(`outputs/${JOB_ID}/metadata.json`);
  });

  it('builds the DynamoDB partition key', () => {
    expect(jobPk(JOB_ID)).toBe(`FILE#${JOB_ID}`);
  });
});
