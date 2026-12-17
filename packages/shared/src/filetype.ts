import type { FileKind, JobErrorCode } from './types.js';

/** Default upload limit: 20 MB. Can be overridden with MAX_UPLOAD_BYTES. */
export const DEFAULT_MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

/** How many bytes the Lambda reads from the start of a file (S3 GetObject Range: bytes=0-15). */
export const MAGIC_BYTES_LENGTH = 16;

export type DetectedFileType = 'png' | 'jpeg' | 'pdf';

/** Signatures at the very start of each allowed format. */
const SIGNATURES: ReadonlyArray<{ type: DetectedFileType; bytes: readonly number[] }> = [
  { type: 'png', bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] }, // \x89PNG\r\n\x1a\n
  { type: 'jpeg', bytes: [0xff, 0xd8, 0xff] },
  { type: 'pdf', bytes: [0x25, 0x50, 0x44, 0x46, 0x2d] }, // %PDF-
];

/** Everything the platform accepts, keyed by the declared MIME type. */
export const ALLOWED_FILE_TYPES = {
  'image/png': { kind: 'image', detected: 'png', extensions: ['.png'] },
  'image/jpeg': { kind: 'image', detected: 'jpeg', extensions: ['.jpg', '.jpeg'] },
  'application/pdf': { kind: 'pdf', detected: 'pdf', extensions: ['.pdf'] },
} as const satisfies Record<
  string,
  { kind: FileKind; detected: DetectedFileType; extensions: readonly string[] }
>;

export type AllowedContentType = keyof typeof ALLOWED_FILE_TYPES;
export const ALLOWED_CONTENT_TYPES = Object.keys(ALLOWED_FILE_TYPES) as AllowedContentType[];

export function isAllowedContentType(contentType: string): contentType is AllowedContentType {
  return Object.hasOwn(ALLOWED_FILE_TYPES, contentType);
}

/** Lower-case extension including the dot, or '' when there is none. */
export function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot > 0 ? fileName.slice(dot).toLowerCase() : '';
}

/** Detects the real file type from its first bytes. Returns null for anything that isn't PNG, JPEG or PDF. */
export function detectFileType(bytes: Uint8Array): DetectedFileType | null {
  for (const signature of SIGNATURES) {
    if (bytes.length >= signature.bytes.length && signature.bytes.every((b, i) => bytes[i] === b)) {
      return signature.type;
    }
  }
  return null;
}

export type FileCheck =
  | { ok: true; kind: FileKind; contentType: AllowedContentType }
  | { ok: false; errorCode: JobErrorCode; message: string };

/**
 * Checks what the client SAYS about a file (name, type, size), before any bytes exist.
 * Used by the API when creating a job. Cheap, but trusts the client, so the Lambda checks again.
 */
export function checkDeclaredFile(
  input: { fileName: string; contentType: string; size: number },
  maxBytes: number = DEFAULT_MAX_UPLOAD_BYTES,
): FileCheck {
  if (!isAllowedContentType(input.contentType)) {
    return {
      ok: false,
      errorCode: 'INVALID_FILE_TYPE',
      message: `Content type ${input.contentType} is not allowed`,
    };
  }
  const allowed = ALLOWED_FILE_TYPES[input.contentType];
  if (!(allowed.extensions as readonly string[]).includes(extensionOf(input.fileName))) {
    return {
      ok: false,
      errorCode: 'INVALID_FILE_TYPE',
      message: `Extension does not match ${input.contentType}`,
    };
  }
  if (input.size <= 0) {
    return { ok: false, errorCode: 'EMPTY_FILE', message: 'File is empty' };
  }
  if (input.size > maxBytes) {
    return { ok: false, errorCode: 'FILE_TOO_LARGE', message: `File is larger than ${maxBytes} bytes` };
  }
  return { ok: true, kind: allowed.kind, contentType: input.contentType };
}

/**
 * Checks what the file really IS, after upload: its size in S3 and its first bytes.
 * Used by the Lambda. The magic bytes must match the content type the job was created with.
 */
export function checkUploadedFile(
  input: { contentType: string; size: number; firstBytes: Uint8Array },
  maxBytes: number = DEFAULT_MAX_UPLOAD_BYTES,
): FileCheck {
  if (input.size <= 0) {
    return { ok: false, errorCode: 'EMPTY_FILE', message: 'File is empty' };
  }
  if (input.size > maxBytes) {
    return { ok: false, errorCode: 'FILE_TOO_LARGE', message: `File is larger than ${maxBytes} bytes` };
  }
  if (!isAllowedContentType(input.contentType)) {
    return {
      ok: false,
      errorCode: 'INVALID_FILE_TYPE',
      message: `Content type ${input.contentType} is not allowed`,
    };
  }
  const detected = detectFileType(input.firstBytes);
  const allowed = ALLOWED_FILE_TYPES[input.contentType];
  if (detected !== allowed.detected) {
    return {
      ok: false,
      errorCode: 'INVALID_FILE_TYPE',
      message: `File content is ${detected ?? 'unknown'}, expected ${allowed.detected}`,
    };
  }
  return { ok: true, kind: allowed.kind, contentType: input.contentType };
}
