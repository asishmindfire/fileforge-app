// Client-side file check (8.2). Same rules as checkDeclaredFile in packages/shared/src/filetype.ts.
// Only a convenience: the API and the Lambda check again, so a modified browser can't skip it.
// (The values are copied, not imported: importing them would bundle the shared package and zod.)

/** Same as DEFAULT_MAX_UPLOAD_BYTES in packages/shared. */
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

const ALLOWED: Record<string, readonly string[]> = {
  'image/png': ['.png'],
  'image/jpeg': ['.jpg', '.jpeg'],
  'application/pdf': ['.pdf'],
};

/** For the file input's `accept` attribute. */
export const ACCEPT = [...Object.keys(ALLOWED), ...Object.values(ALLOWED).flat()].join(',');

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot).toLowerCase() : '';
}

/** Some systems leave File.type empty; fall back to the extension. */
export function contentTypeOf(file: File): string {
  if (file.type) return file.type;
  const ext = extensionOf(file.name);
  return Object.entries(ALLOWED).find(([, exts]) => exts.includes(ext))?.[0] ?? '';
}

/** Returns a message saying why the file can't be uploaded, or null if it's fine. */
export function checkFile(file: File): string | null {
  const type = contentTypeOf(file);
  const exts = ALLOWED[type];
  if (!exts) return `${file.name}: only PNG, JPEG and PDF files are allowed`;
  if (!exts.includes(extensionOf(file.name)))
    return `${file.name}: the extension doesn't match the file type`;
  if (file.size === 0) return `${file.name}: the file is empty`;
  if (file.size > MAX_UPLOAD_BYTES) return `${file.name}: larger than ${formatBytes(MAX_UPLOAD_BYTES)}`;
  return null;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
