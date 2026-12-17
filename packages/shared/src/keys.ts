import type { FileKind } from './types.js';

// ---- DynamoDB keys (Appendix A of the plan) ----

/** Sort key of the single item that holds a job. */
export const JOB_SK = 'META';
/** Partition key of the "recent jobs" GSI. One partition is fine at this scale. */
export const RECENT_JOBS_PK = 'JOBS';
/** Name of the GSI used to list recent jobs. Must match the CDK table definition. */
export const RECENT_JOBS_INDEX = 'gsi1';

export const jobPk = (jobId: string): string => `FILE#${jobId}`;

/** GSI sort key: created time first so the index sorts by time, jobId last to keep it unique. */
export const recentJobsSk = (createdAt: string, jobId: string): string => `${createdAt}#${jobId}`;

// ---- S3 keys ----

export const UPLOADS_PREFIX = 'uploads/';
export const OUTPUTS_PREFIX = 'outputs/';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Makes a user-supplied file name safe to use in an S3 key:
 * drops any folder part, keeps only letters, digits, '.', '-' and '_', and limits the length.
 * Keeps the end of long names so the extension survives.
 */
export function sanitizeFileName(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? '';
  const cleaned = base
    .normalize('NFKD') // splits 'é' into 'e' + a separate accent mark
    .replace(/[̀-ͯ]/g, '') // drops the accent marks
    .replace(/[^\w.-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._-]+/, '')
    .slice(-100);
  return cleaned.length > 0 ? cleaned : 'file';
}

/** `uploads/<jobId>/<sanitized-name>`: the jobId in the key lets the Lambda find the job without a lookup. */
export function buildUploadKey(jobId: string, fileName: string): string {
  return `${UPLOADS_PREFIX}${jobId}/${sanitizeFileName(fileName)}`;
}

/**
 * Reads the jobId back out of an upload key. Returns null for keys that don't follow the
 * `uploads/<uuid>/<name>` pattern (for example files uploaded by hand), so callers can skip them.
 * Expects an already URL-decoded key.
 */
export function parseUploadKey(key: string): { jobId: string; fileName: string } | null {
  if (!key.startsWith(UPLOADS_PREFIX)) return null;
  const parts = key.slice(UPLOADS_PREFIX.length).split('/');
  if (parts.length !== 2) return null;
  const [jobId, fileName] = parts;
  if (!jobId || !fileName || !UUID_RE.test(jobId)) return null;
  return { jobId, fileName };
}

/** Deterministic output key: processing the same job twice overwrites the same object (idempotent). */
export function buildOutputKey(jobId: string, kind: FileKind): string {
  const name = kind === 'image' ? 'thumbnail.png' : 'metadata.json';
  return `${OUTPUTS_PREFIX}${jobId}/${name}`;
}
